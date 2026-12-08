import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { AiOAuthError } from "./errors.ts";
import { OAUTH_PROVIDER_CODE, type OAuthProviderId } from "./clients.ts";
import {
  cancelDeviceLogin,
  cancelPendingProviderLogins,
  finishLogin,
  parseAuthorizationInput,
  pollDeviceLogin,
  startDeviceLogin,
  startLogin,
  type DevicePollStatusResult,
  type LoginDeps,
} from "./loginFlow.ts";

/** Minimal admin-client fake for the oauth_states boundary. */
function fakeAdmin(stateRows: Array<Record<string, unknown>> = []) {
  const inserts: Array<Record<string, unknown>> = [];
  const consumed: Array<Record<string, unknown>> = [];
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const purgeCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const queryFilters: Array<{ op: string; filters: Array<{ op: string; column: string; value: unknown }> }> = [];
  const rows = stateRows;

  type Filter = { op: "eq" | "neq" | "gt" | "lte" | "like" | "is"; column: string; value: unknown };

  function matches(row: Record<string, unknown>, filters: Filter[]) {
    return filters.every((f) => {
      if (f.op === "eq") return row[f.column] === f.value;
      if (f.op === "neq") return row[f.column] !== f.value;
      if (f.op === "is") return (row[f.column] ?? null) === f.value;
      if (f.op === "gt") return String(row[f.column] ?? "") > String(f.value);
      if (f.op === "like") {
        if (typeof row[f.column] !== "string") return false;
        const escaped = String(f.value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*");
        return new RegExp(`^${escaped}$`).test(String(row[f.column]));
      }
      return String(row[f.column] ?? "") <= String(f.value);
    });
  }

  const admin = {
    from(table: string) {
      assertEquals(table, "oauth_states");
      return {
        insert(values: Record<string, unknown>) {
          inserts.push(values);
          rows.push({ ...values });
          return { error: null };
        },
        select(_cols: string) {
          const filters: Filter[] = [];
          const builder = {
            eq(column: string, value: unknown) {
              filters.push({ op: "eq", column, value });
              return builder;
            },
            maybeSingle: async () => {
              queryFilters.push({ op: "select", filters: [...filters] });
              const found = rows.find((r) => matches(r, filters)) ?? null;
              return { data: found ? { ...found } : null, error: null };
            },
          };
          return builder;
        },
        update(patch: Record<string, unknown>) {
          const filters: Filter[] = [];
          const apply = () => {
            queryFilters.push({ op: "update", filters: [...filters] });
            const index = rows.findIndex((r) => matches(r, filters));
            if (index < 0) return null;
            rows[index] = { ...rows[index], ...patch };
            return { ...rows[index] };
          };
          const builder = {
            eq(column: string, value: unknown) {
              filters.push({ op: "eq", column, value });
              return builder;
            },
            is(column: string, value: unknown) {
              filters.push({ op: "is", column, value });
              return builder;
            },
            gt(column: string, value: unknown) {
              filters.push({ op: "gt", column, value });
              return builder;
            },
            select(_cols: string) {
              return {
                maybeSingle: async () => ({ data: apply(), error: null }),
              };
            },
            then(resolve: (value: { error: null }) => void) {
              apply();
              resolve({ error: null });
            },
          };
          return builder;
        },
        delete() {
          const filters: Filter[] = [];
          const removeOne = () => {
            queryFilters.push({ op: "delete", filters: [...filters] });
            const index = rows.findIndex((r) => matches(r, filters));
            const row = index < 0 ? null : rows.splice(index, 1)[0];
            if (row) consumed.push(row);
            return row;
          };
          const removeAll = () => {
            queryFilters.push({ op: "delete", filters: [...filters] });
            for (let i = rows.length - 1; i >= 0; i--) {
              if (matches(rows[i], filters)) {
                consumed.push(rows.splice(i, 1)[0]);
              }
            }
          };
          const builder = {
            eq(column: string, value: unknown) {
              filters.push({ op: "eq", column, value });
              return builder;
            },
            neq(column: string, value: unknown) {
              filters.push({ op: "neq", column, value });
              return builder;
            },
            gt(column: string, value: unknown) {
              filters.push({ op: "gt", column, value });
              return builder;
            },
            lte(column: string, value: unknown) {
              filters.push({ op: "lte", column, value });
              return builder;
            },
            like(column: string, value: unknown) {
              filters.push({ op: "like", column, value });
              return builder;
            },
            select(_cols: string) {
              return {
                maybeSingle: async () => ({ data: removeOne(), error: null }),
              };
            },
            then(resolve: (value: { error: null }) => void) {
              removeAll();
              resolve({ error: null });
            },
          };
          return builder;
        },
      };
    },
    rpc(name: string, args: Record<string, unknown>) {
      if (name === "purge_expired_oauth_states") {
        purgeCalls.push({ name, args });
        const cutoff = String(args.p_now ?? "");
        const exclude = typeof args.p_exclude_state === "string" ? args.p_exclude_state : undefined;
        let removed = 0;
        for (let i = rows.length - 1; i >= 0; i--) {
          const row = rows[i];
          if (exclude !== undefined && row.state === exclude) continue;
          if (String(row.expires_at ?? "") <= cutoff) {
            consumed.push(rows.splice(i, 1)[0]);
            removed++;
          }
        }
        return { data: removed, error: null };
      }
      if (name === "begin_user_ai_oauth_state") {
        rpcCalls.push({ name, args });
        const userId = String(args.p_user_id ?? "");
        const oauthProvider = String(args.p_oauth_provider ?? "");
        for (let i = rows.length - 1; i >= 0; i--) {
          const r = rows[i];
          if (r.scope_kind === "user" && r.user_id === userId && r.provider_code === oauthProvider) {
            consumed.push(rows.splice(i, 1)[0]);
          }
        }
        const pending = rows.filter((r) => r.scope_kind === "user" && r.user_id === userId).length;
        if (pending >= 6) {
          return { data: false, error: null };
        }
        const inserted = {
          state: args.p_state,
          provider_code: oauthProvider,
          code_verifier: args.p_code_verifier,
          redirect_uri: args.p_redirect_uri,
          scope_kind: "user",
          user_id: userId,
          return_to: args.p_return_to ?? null,
          expires_at: args.p_expires_at,
        };
        inserts.push(inserted);
        rows.push(inserted);
        return { data: true, error: null };
      }
      if (
        name === "consume_state_and_save_ai_oauth_credentials" ||
        name === "consume_state_and_save_user_ai_oauth_credentials"
      ) {
        const expectedScope = name === "consume_state_and_save_user_ai_oauth_credentials" ? "user" : "platform";
        const expectedUser = name === "consume_state_and_save_user_ai_oauth_credentials" ? args.p_user_id : args.p_user;
        // The RPC locks the state row by its IDENTITY first, then decides:
        //   * a session whose own expiry elapsed is PURGED and refused;
        //   * a live session whose marker, CAS nonce or work lease does not
        //     match is refused and the row is KEPT - a work lease that alone
        //     expired must never destroy a still-valid session.
        // This mirrors supabase/migrations/20261206120000_ai_oauth_atomic_state_consume.sql
        // and supabase/migrations/20261208120000_user_ai_oauth_connections.sql.
        const identity: Filter[] = [
          { op: "eq", column: "state", value: args.p_state },
          { op: "eq", column: "provider_code", value: args.p_oauth_provider },
          { op: "eq", column: "scope_kind", value: expectedScope },
          { op: "eq", column: "user_id", value: expectedUser },
        ];
        const filters: Filter[] = [...identity];
        if (args.p_expected_return_to !== null && args.p_expected_return_to !== undefined) {
          filters.push({ op: "eq", column: "return_to", value: args.p_expected_return_to });
        }
        if (args.p_expected_code_verifier !== null && args.p_expected_code_verifier !== undefined) {
          filters.push({ op: "eq", column: "code_verifier", value: args.p_expected_code_verifier });
        }
        if (args.p_now !== null && args.p_now !== undefined) {
          filters.push({ op: "gt", column: "expires_at", value: args.p_now });
        }
        queryFilters.push({ op: "rpc_consume_state", filters: [...filters] });
        const index = rows.findIndex((r) => matches(r, identity));
        if (index < 0) {
          rpcCalls.push({ name, args });
          return { data: false, error: null };
        }
        const row = rows[index];
        const cutoffMs = args.p_now !== null && args.p_now !== undefined
          ? new Date(String(args.p_now)).getTime()
          : Number.NaN;
        const rowExpiresAtMs = new Date(String(row.expires_at ?? "")).getTime();
        if (Number.isFinite(cutoffMs) && Number.isFinite(rowExpiresAtMs) && rowExpiresAtMs <= cutoffMs) {
          // The session expired: the RPC purges the row and refuses.
          consumed.push(rows.splice(index, 1)[0]);
          rpcCalls.push({ name, args });
          return { data: false, error: null };
        }
        if (!matches(row, filters)) {
          // The marker, the CAS nonce or the work lease did not match: the row
          // is still valid, so it stays for a retry.
          rpcCalls.push({ name, args });
          return { data: false, error: null };
        }
        if (args.p_expected_code_verifier !== null && args.p_expected_code_verifier !== undefined && args.p_now) {
          try {
            const parsed = typeof row.return_to === "string"
              ? JSON.parse(row.return_to) as { leaseUntilMs?: unknown }
              : null;
            if (typeof parsed?.leaseUntilMs === "number" && parsed.leaseUntilMs <= cutoffMs) {
              // The work lease alone expired: the session is still valid and stays.
              rpcCalls.push({ name, args });
              return { data: false, error: null };
            }
          } catch {
            // Non-JSON fixture
          }
        }
        consumed.push(rows.splice(index, 1)[0]);
        rpcCalls.push({ name, args });
        return { data: true, error: null };
      }
      if (name === "delete_ai_oauth_connection") {
        const filters: Filter[] = [
          { op: "eq", column: "provider_code", value: args.p_oauth_provider },
          { op: "eq", column: "scope_kind", value: "platform" },
        ];
        queryFilters.push({ op: "rpc_disconnect_delete", filters: [...filters] });
        for (let i = rows.length - 1; i >= 0; i--) {
          if (matches(rows[i], filters)) {
            consumed.push(rows.splice(i, 1)[0]);
          }
        }
        rpcCalls.push({ name, args });
        return { data: null, error: null };
      }
      rpcCalls.push({ name, args });
      return { data: null, error: null };
    },
  };
  return { admin, inserts, consumed, rpcCalls, purgeCalls, rows, queryFilters };
}

function neverFetch(): typeof fetch {
  return (_input, _init) => {
    throw new Error("fetch must not be called");
  };
}

/** The update builder shape the admin fake returns. */
interface FakeUpdateBuilder {
  eq: (column: string, value: unknown) => FakeUpdateBuilder;
  is: (column: string, value: unknown) => FakeUpdateBuilder;
  gt: (column: string, value: unknown) => FakeUpdateBuilder;
  select: (columns: string) => {
    maybeSingle: () => Promise<{ data: unknown; error: { message: string } | null }>;
  };
  then: (resolve: (value: { error: null }) => void) => void;
}

/** An update builder whose select() always answers with the given result. */
function fakeUpdateBuilder(result: { data: unknown; error: { message: string } | null }): FakeUpdateBuilder {
  const builder: FakeUpdateBuilder = {
    eq: () => builder,
    is: () => builder,
    gt: () => builder,
    select: () => ({ maybeSingle: async () => result }),
    then: (resolve) => resolve({ error: null }),
  };
  return builder;
}

/**
 * An update builder that records every filter it is given and then answers
 * with the given result. Used to prove that a retried write is fenced on the
 * CURRENT nonce and not on the stale one.
 */
function recordingUpdateBuilder(
  result: { data: unknown; error: { message: string } | null },
  recorded: Array<{ column: string; value: unknown }>,
): FakeUpdateBuilder {
  const builder: FakeUpdateBuilder = {
    eq: (column, value) => {
      recorded.push({ column, value });
      return builder;
    },
    is: () => builder,
    gt: () => builder,
    select: () => ({ maybeSingle: async () => result }),
    then: (resolve) => resolve({ error: null }),
  };
  return builder;
}

/** Wraps an update builder so every filter it is given is recorded. */
function recordingBuilder(
  builder: FakeUpdateBuilder,
  recorded: Array<{ column: string; value: unknown }>,
): FakeUpdateBuilder {
  const wrapper: FakeUpdateBuilder = {
    eq: (column, value) => {
      recorded.push({ column, value });
      builder.eq(column, value);
      return wrapper;
    },
    is: (column, value) => {
      builder.is(column, value);
      return wrapper;
    },
    gt: (column, value) => {
      builder.gt(column, value);
      return wrapper;
    },
    select: (columns) => builder.select(columns),
    then: (resolve) => builder.then(resolve),
  };
  return wrapper;
}

/** A select builder whose maybeSingle() answers with the given result. */
function fakeSelectBuilder(result: { data: unknown; error: { message: string } | null }) {
  const builder = {
    eq: () => builder,
    maybeSingle: async () => result,
  };
  return builder;
}

/** A delete builder whose select() answers with the given result. */
function fakeDeleteBuilder(result: { data: unknown; error: { message: string } | null }) {
  const builder = {
    eq: () => builder,
    gt: () => builder,
    lte: () => builder,
    like: () => builder,
    select: () => ({ maybeSingle: async () => result }),
    then: (resolve: (value: { error: null }) => void) => resolve({ error: null }),
  };
  return builder;
}

function tokenFetch(body: unknown, calls: Array<{ url: string; init: RequestInit }> = []): typeof fetch {
  return async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

async function base64UrlSha256(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function jwtWithPayload(payload: Record<string, unknown>): string {
  const encode = (o: Record<string, unknown>) =>
    btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${encode({ alg: "none" })}.${encode(payload)}.sig`;
}

Deno.test("startLogin anthropic builds claude.ai authorize URL with S256 challenge and state equal to verifier", async () => {
  const { admin, inserts } = fakeAdmin();
  const deps: LoginDeps = { admin: admin as never, fetch: neverFetch(), now: () => 1_700_000_000_000 };

  const { authorizeUrl } = await startLogin(deps, "anthropic", "user-1");
  const url = new URL(authorizeUrl);

  assertEquals(url.host, "claude.ai");
  assertEquals(url.pathname, "/oauth/authorize");
  assertEquals(url.searchParams.get("code"), "true");
  assertEquals(url.searchParams.get("client_id"), atob("OWQxYzI1MGEtZTYxYi00NGQ5LTg4ZWQtNTk0NGQxOTYyZjVl"));
  assertEquals(url.searchParams.get("response_type"), "code");
  assertEquals(url.searchParams.get("redirect_uri"), "https://platform.claude.com/oauth/code/callback");
  assertEquals(url.searchParams.get("code_challenge_method"), "S256");

  assertEquals(inserts.length, 1);
  const row = inserts[0];
  assertEquals(row.scope_kind, "platform");
  assertEquals(row.provider_code, "anthropic");
  assertEquals(row.redirect_uri, "https://platform.claude.com/oauth/code/callback");
  // The state is the PKCE verifier for anthropic, and the challenge is its SHA-256.
  assertEquals(url.searchParams.get("state"), row.code_verifier);
  assertEquals(
    url.searchParams.get("code_challenge"),
    await base64UrlSha256(String(row.code_verifier)),
  );
  assertEquals(row.user_id, "user-1");
});

Deno.test("startLogin openai-codex adds originator and codex flags", async () => {
  const { admin, inserts } = fakeAdmin();
  const deps: LoginDeps = { admin: admin as never, fetch: neverFetch(), now: () => 1_700_000_000_000 };

  const { authorizeUrl } = await startLogin(deps, "openai-codex", "user-1");
  const url = new URL(authorizeUrl);

  assertEquals(url.host, "auth.openai.com");
  assertEquals(url.pathname, "/oauth/authorize");
  assertEquals(url.searchParams.get("redirect_uri"), "http://localhost:1455/auth/callback");
  assertEquals(url.searchParams.get("originator"), "codex_cli_rs");
  assertEquals(url.searchParams.get("codex_cli_simplified_flow"), "true");
  assertEquals(url.searchParams.get("id_token_add_organizations"), "true");
  assertEquals(url.searchParams.get("scope"), "openid profile email offline_access");

  // The codex state is random (not the verifier), but it is what the row stores.
  const state = url.searchParams.get("state");
  assert(state !== null);
  assert(/^[0-9a-f]{32}$/.test(state), "codex state must be 16 random bytes as hex");
  assertEquals(inserts[0].state, state);
  assertEquals(inserts[0].provider_code, "openai-codex");
  assert(String(inserts[0].code_verifier).length >= 43);
});

Deno.test("parseAuthorizationInput accepts url, code#state, querystring and bare code", () => {
  const cases: Array<[string, { code?: string; state?: string }]> = [
    ["http://localhost:53692/callback?code=cd1&state=st1", { code: "cd1", state: "st1" }],
    ["cd2#st2", { code: "cd2", state: "st2" }],
    ["code=cd3&state=st3", { code: "cd3", state: "st3" }],
    ["cd4", { code: "cd4" }],
  ];
  for (const [input, expected] of cases) {
    assertEquals(parseAuthorizationInput(input), expected, `input: ${input}`);
  }
});

Deno.test("finishLogin rejects unknown or expired state without calling fetch", async () => {
  const { admin } = fakeAdmin(); // no stored row survives
  const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
  const deps: LoginDeps = {
    admin: admin as never,
    fetch: tokenFetch({}, fetchCalls),
    now: () => 1_700_000_000_000,
  };

  const error = await assertRejects(
    () => finishLogin(deps, "anthropic", "http://localhost:53692/callback?code=c&state=missing", "user-1"),
    AiOAuthError,
  );
  assertEquals(error.code, "invalid_state");
  assertEquals(fetchCalls.length, 0);
});

Deno.test("finishLogin anthropic posts JSON body and saves credentials through rpc", async () => {
  const storedState = "platform-state-1";
  const nowMs = 1_700_000_000_000;
  const { admin, consumed, rpcCalls } = fakeAdmin([
    {
      state: storedState,
      provider_code: "anthropic",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "verifier-1",
      expires_at: new Date(nowMs + 60_000).toISOString(),
    },
  ]);
  const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
  const deps: LoginDeps = {
    admin: admin as never,
    fetch: tokenFetch({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }, fetchCalls),
    now: () => 1_700_000_000_000,
  };

  const result = await finishLogin(
    deps,
    "anthropic",
    `http://localhost:53692/callback?code=auth-code&state=${storedState}`,
    "user-1",
  );

  assertEquals(consumed.length, 1, "the state row must be consumed exactly once");
  assertEquals(fetchCalls.length, 1);
  assertEquals(fetchCalls[0].url, "https://platform.claude.com/v1/oauth/token");
  assert(fetchCalls[0].init.signal instanceof AbortSignal, "the exchange must carry a timeout signal");
  assertEquals((fetchCalls[0].init.headers as Record<string, string>)["content-type"], "application/json");
  const body = JSON.parse(String(fetchCalls[0].init.body));
  assertEquals(body.grant_type, "authorization_code");
  assertEquals(body.code, "auth-code");
  assertEquals(body.state, storedState);
  assertEquals(body.code_verifier, "verifier-1");

  const save = rpcCalls.find((c) => c.name === "consume_state_and_save_ai_oauth_credentials");
  assert(save !== undefined, "consume_state_and_save_ai_oauth_credentials must be called");
  assertEquals(save.args.p_state, storedState);
  assertEquals(save.args.p_expected_return_to, '{"kind":"pkce","exchanging":true}');
  assertEquals(save.args.p_expected_code_verifier, null);
  assertEquals(save.args.p_provider_code, OAUTH_PROVIDER_CODE.anthropic);
  const credentials = save.args.p_credentials as Record<string, unknown>;
  assertEquals(credentials.refresh, "r1");
  assertEquals(credentials.expires, 1_700_000_000_000 + 3600 * 1000 - 300_000);
  assertEquals(save.args.p_expires_at, new Date(1_700_000_000_000 + 3600 * 1000 - 300_000).toISOString());
  assertEquals(save.args.p_oauth_provider, "anthropic");
  assertEquals(save.args.p_user, "user-1");
  assertEquals(result.accountLabel, null);
});

Deno.test("finishLogin openai-codex posts form body and stores accountId from JWT claim", async () => {
  const storedState = "codex-state-1";
  const nowMs = 1_700_000_000_000;
  const { admin, rpcCalls } = fakeAdmin([
    {
      state: storedState,
      provider_code: "openai-codex",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "verifier-2",
      expires_at: new Date(nowMs + 60_000).toISOString(),
    },
  ]);
  const access = jwtWithPayload({
    email: "dev@example.com",
    "https://api.openai.com/auth": { chatgpt_account_id: "acc_1" },
  });
  const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
  const deps: LoginDeps = {
    admin: admin as never,
    fetch: tokenFetch({ access_token: access, refresh_token: "codex-refresh", expires_in: 3600 }, fetchCalls),
    now: () => 1_700_000_000_000,
  };

  const result = await finishLogin(
    deps,
    "openai-codex",
    `http://localhost:1455/auth/callback?code=auth-code&state=${storedState}`,
    "user-1",
  );

  assertEquals(fetchCalls.length, 1);
  assertEquals(fetchCalls[0].url, "https://auth.openai.com/oauth/token");
  assertEquals(
    (fetchCalls[0].init.headers as Record<string, string>)["content-type"],
    "application/x-www-form-urlencoded",
  );
  const form = new URLSearchParams(String(fetchCalls[0].init.body));
  assertEquals(form.get("grant_type"), "authorization_code");
  assertEquals(form.get("code"), "auth-code");
  assertEquals(form.get("code_verifier"), "verifier-2");
  assertEquals(form.get("redirect_uri"), "http://localhost:1455/auth/callback");

  const save = rpcCalls.find((c) => c.name === "consume_state_and_save_ai_oauth_credentials");
  assert(save !== undefined);
  const credentials = save.args.p_credentials as Record<string, unknown>;
  assertEquals(credentials.accountId, "acc_1");
  assertEquals(result.accountLabel, "dev@example.com");
});

Deno.test("finishLogin reports a timed-out exchange as exchange_failed and saves nothing", async () => {
  const storedState = "timeout-state-1";
  const nowMs = 1_700_000_000_000;
  const { admin, rpcCalls } = fakeAdmin([
    {
      state: storedState,
      provider_code: "anthropic",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "verifier-3",
      expires_at: new Date(nowMs + 60_000).toISOString(),
    },
  ]);
  const deps: LoginDeps = {
    admin: admin as never,
    fetch: () => Promise.reject(new DOMException("signal timed out", "TimeoutError")),
    now: () => 1_700_000_000_000,
  };

  const error = await assertRejects(
    () => finishLogin(deps, "anthropic", `http://localhost:53692/callback?code=c&state=${storedState}`, "user-1"),
    AiOAuthError,
  );

  assertEquals(error.code, "exchange_failed");
  assertEquals(error.message, "token exchange timed out");
  assertEquals(rpcCalls.filter((c) => c.name === "consume_state_and_save_ai_oauth_credentials").length, 0);
  // A timed-out exchange must never fall back to the legacy save RPC either:
  // the authorization code was single use and its state is gone.
  assertEquals(rpcCalls.filter((c) => c.name === "save_ai_oauth_credentials").length, 0);
});

Deno.test("finishLogin refuses a state minted by another admin and leaves it unconsumed", async () => {
  const storedState = "foreign-state-1";
  const { admin, consumed, rpcCalls } = fakeAdmin([
    { state: storedState, provider_code: "anthropic", scope_kind: "platform", user_id: "admin-a", code_verifier: "v" },
  ]);
  const deps: LoginDeps = { admin: admin as never, fetch: neverFetch(), now: () => 1_700_000_000_000 };

  const error = await assertRejects(
    () => finishLogin(deps, "anthropic", `http://localhost:53692/callback?code=c&state=${storedState}`, "admin-b"),
    AiOAuthError,
  );

  assertEquals(error.code, "invalid_state");
  assertEquals(consumed.length, 0);
  assertEquals(rpcCalls.length, 0);
});

Deno.test("startDeviceLogin for openai-codex surfaces device_not_enabled on 404", async () => {
  const { admin } = fakeAdmin();
  const deps: LoginDeps = {
    admin: admin as never,
    fetch: async () => new Response("not enabled", { status: 404 }),
    now: () => 1_700_000_000_000,
  };
  const err = await assertRejects(
    () => startDeviceLogin(deps, "openai-codex", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "device_not_enabled");
});

Deno.test("Codex device flow enforces interval, handles 404 pending, exchanges token and cleans up row", async () => {
  let clock = 1_700_000_000_000;
  const { admin, rows, rpcCalls } = fakeAdmin();
  const calls: string[] = [];
  const access = jwtWithPayload({
    email: "dev@example.com",
    "https://api.openai.com/auth": { chatgpt_account_id: "acc_codex" },
  });
  let pollAttempt = 0;

  const deps: LoginDeps = {
    admin: admin as never,
    now: () => clock,
    fetch: async (input, init) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/deviceauth/usercode")) {
        return Response.json({ device_auth_id: "da_1", user_code: "WXYZ-1234", interval: "5" });
      }
      if (url.endsWith("/deviceauth/token")) {
        pollAttempt++;
        if (pollAttempt === 1) return new Response("", { status: 404 });
        if (pollAttempt === 2) return Response.json({ error: { code: "slow_down" } }, { status: 400 });
        return Response.json({ authorization_code: "auth_c", code_verifier: "ver_1" });
      }
      if (url.endsWith("/oauth/token")) {
        const form = new URLSearchParams(String(init?.body));
        assertEquals(form.get("redirect_uri"), "https://auth.openai.com/deviceauth/callback");
        assertEquals(form.get("code_verifier"), "ver_1");
        return Response.json({ access_token: access, refresh_token: "ref_1", expires_in: 3600 });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  };

  const started = await startDeviceLogin(deps, "openai-codex", "user-1");
  assertEquals(started.verificationUri, "https://auth.openai.com/codex/device");
  assertEquals(started.userCode, "WXYZ-1234");
  assertEquals(started.intervalSec, 5);
  assert(!JSON.stringify(started).includes("da_1"), "server-side handle must never reach browser");

  const tooEarly = await assertRejects(
    () => pollDeviceLogin(deps, "openai-codex", started.attemptId, "user-1"),
    AiOAuthError,
  );
  assertEquals(tooEarly.code, "poll_too_fast");

  clock += 5_000;
  assertEquals(await pollDeviceLogin(deps, "openai-codex", started.attemptId, "user-1"), {
    status: "pending",
    intervalSec: 5,
  });

  clock += 5_000;
  assertEquals(await pollDeviceLogin(deps, "openai-codex", started.attemptId, "user-1"), {
    status: "slow_down",
    intervalSec: 10,
  });

  clock += 10_000;
  const done = await pollDeviceLogin(deps, "openai-codex", started.attemptId, "user-1");
  assertEquals(done, { status: "connected", accountLabel: "dev@example.com" });
  assertEquals(rows.length, 0, "completed device session must be deleted");
  const saved = rpcCalls.find((c) => c.name === "consume_state_and_save_ai_oauth_credentials");
  assertEquals(saved?.args.p_provider_code, "openai");
  assertEquals(saved?.args.p_state, started.attemptId);
  assertEquals(saved?.args.p_expected_return_to, null);
  assert(typeof saved?.args.p_expected_code_verifier === "string" && saved.args.p_expected_code_verifier.length > 0);
});

Deno.test("Kimi device flow handles HTTP 200 authorization_pending and denial cleanup", async () => {
  let clock = 1_700_000_000_000;
  const { admin, rows } = fakeAdmin();
  let pollTurn = 0;
  const deps: LoginDeps = {
    admin: admin as never,
    now: () => clock,
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/device_authorization")) {
        return Response.json({
          device_code: "dc_kimi",
          user_code: "KIMI-99",
          verification_uri: "https://auth.kimi.ai/device",
          verification_uri_complete: "https://auth.kimi.ai/device?code=KIMI-99",
          interval: 4,
          expires_in: 600,
        });
      }
      pollTurn++;
      if (pollTurn === 1) return Response.json({ error: "authorization_pending" });
      return Response.json({ error: "access_denied" }, { status: 400 });
    },
  };

  const started = await startDeviceLogin(deps, "kimi-coding", "user-1");
  assertEquals(started.verificationUri, "https://auth.kimi.ai/device?code=KIMI-99");
  clock += 4_000;
  assertEquals(await pollDeviceLogin(deps, "kimi-coding", started.attemptId, "user-1"), {
    status: "pending",
    intervalSec: 4,
  });
  clock += 4_000;
  const denied = await pollDeviceLogin(deps, "kimi-coding", started.attemptId, "user-1");
  assertEquals(denied.status, "denied");
  assertEquals(rows.length, 0);
});

Deno.test("MiniMax device flow verifies state, converts ms interval, and stores credentials", async () => {
  let clock = 1_700_000_000_000;
  const { admin, rpcCalls } = fakeAdmin();
  const deps: LoginDeps = {
    admin: admin as never,
    now: () => clock,
    fetch: async (input, init) => {
      const url = String(input);
      const form = new URLSearchParams(String(init?.body));
      if (url.endsWith("/oauth2/device/code")) {
        return Response.json({
          state: form.get("state"),
          user_code: "MM-42",
          verification_uri: "https://account.minimax.io/login",
          expired_in: clock + 600_000,
          interval: 2500,
        });
      }
      return Response.json({
        status: "success",
        access_token: "mm-access-1",
        refresh_token: "mm-refresh-1",
        expired_in: clock + 3_600_000,
      });
    },
  };

  const started = await startDeviceLogin(deps, "minimax-code", "user-1");
  assertEquals(started.intervalSec, 3);
  clock += 3_000;
  const res = await pollDeviceLogin(deps, "minimax-code", started.attemptId, "user-1");
  assertEquals(res, { status: "connected", accountLabel: null });
  const saved = rpcCalls.find((c) => c.name === "consume_state_and_save_ai_oauth_credentials");
  assertEquals(saved?.args.p_provider_code, "minimax");
});

Deno.test("Z.ai browser flow does not persist zai OAuth token in oauth_states on mint failure and requires restart", async () => {
  let clock = 1_700_000_000_000;
  const { admin, rows, rpcCalls } = fakeAdmin();

  const deps: LoginDeps = {
    admin: admin as never,
    now: () => clock,
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/oauth/cli/init")) {
        return Response.json({
          data: {
            flow_id: "flow_z",
            authorize_url: "https://zcode.z.ai/auth?flow=flow_z",
            expires_at: clock + 600_000,
            server_time: clock,
            poll_interval_sec: 2,
          },
        });
      }
      if (url.includes("/oauth/cli/poll/")) {
        return Response.json({
          data: {
            status: "ready",
            zai: { access_token: "z-oauth-secret-never-in-db" },
            user: { email: "z@example.com", user_id: "u_z" },
          },
        });
      }
      if (url.endsWith("/api/auth/z/login")) {
        return new Response("busy", { status: 503 });
      }
      throw new Error(`unexpected ${url}`);
    },
  };

  const started = await startDeviceLogin(deps, "zai-coding", "user-1");
  assertEquals(started.userCode, null);

  clock += 2_000;
  const failed = await assertRejects(
    () => pollDeviceLogin(deps, "zai-coding", started.attemptId, "user-1"),
    AiOAuthError,
  );
  assertEquals(failed.code, "exchange_failed");
  assertEquals(rows.length, 0, "failed Z.ai mint must delete session row rather than caching oauthToken");
  assertEquals(JSON.stringify(rows).includes("z-oauth-secret-never-in-db"), false);
  assertEquals(rpcCalls.length, 0);

  clock += 2_000;
  const restart = await assertRejects(
    () => pollDeviceLogin(deps, "zai-coding", started.attemptId, "user-1"),
    AiOAuthError,
  );
  assertEquals(restart.code, "invalid_state");
});

Deno.test("device poll CAS never puts return_to or provider secrets in PostgREST query filters", async () => {
  let clock = 1_700_000_000_000;
  const { admin, rows, queryFilters } = fakeAdmin();
  const deps: LoginDeps = {
    admin: admin as never,
    now: () => clock,
    fetch: async (input, init) => {
      const url = String(input);
      const form = new URLSearchParams(String(init?.body));
      if (url.endsWith("/oauth2/device/code")) {
        return Response.json({
          state: form.get("state"),
          user_code: "MM-SEC",
          verification_uri: "https://account.minimax.io/login",
          expired_in: clock + 600_000,
          interval: 2000,
        });
      }
      return Response.json({ status: "pending" });
    },
  };

  const started = await startDeviceLogin(deps, "minimax-code", "user-1");
  const stored = rows[0];
  const parsed = JSON.parse(String(stored.return_to)) as { codeVerifier: string };
  assert(parsed.codeVerifier.length > 10);
  assert(stored.code_verifier !== parsed.codeVerifier, "code_verifier column must hold only the CAS nonce");

  clock += 2_000;
  const res = await pollDeviceLogin(deps, "minimax-code", started.attemptId, "user-1");
  assertEquals(res, { status: "pending", intervalSec: 2 });

  const filterColumns = queryFilters.flatMap((q) => q.filters.map((f) => f.column));
  assertEquals(filterColumns.includes("return_to"), false);
  assertEquals(JSON.stringify(queryFilters).includes(parsed.codeVerifier), false);
});

Deno.test("startLogin, startDeviceLogin, and pollDeviceLogin clean up expired oauth_states rows via purge_expired_oauth_states RPC", async () => {
  const nowMs = 1_700_000_000_000;
  const expiredIso = new Date(nowMs - 1_000).toISOString();
  const activeIso = new Date(nowMs + 60_000).toISOString();
  const { admin, rows, purgeCalls } = fakeAdmin([
    { state: "expired-1", provider_code: "anthropic", scope_kind: "platform", user_id: "u1", code_verifier: "v1", expires_at: expiredIso },
    { state: "active-1", provider_code: "anthropic", scope_kind: "platform", user_id: "u1", code_verifier: "v2", expires_at: activeIso },
  ]);
  const deps: LoginDeps = { admin: admin as never, fetch: neverFetch(), now: () => nowMs };

  await startLogin(deps, "anthropic", "user-1");
  assertEquals(purgeCalls.length, 1);
  assertEquals(purgeCalls[0].args, { p_now: new Date(nowMs).toISOString() });
  assertEquals(rows.some((r) => r.state === "expired-1"), false);
  assertEquals(rows.some((r) => r.state === "active-1"), true);
});

Deno.test("disconnect and cancel fence an in-flight poll so it cannot save credentials", async () => {
  for (const mode of ["disconnect", "cancel"] as const) {
    let clock = 1_700_000_000_000;
    const { admin, rows, rpcCalls } = fakeAdmin();
    let resolvePoll!: (res: Response) => void;
    let markUpstreamStarted!: () => void;
    const upstreamStarted = new Promise<void>((resolve) => {
      markUpstreamStarted = resolve;
    });
    const access = jwtWithPayload({
      email: "dev@example.com",
      "https://api.openai.com/auth": { chatgpt_account_id: "acc_race" },
    });
    const deps: LoginDeps = {
      admin: admin as never,
      now: () => clock,
      fetch: (input) => {
        const url = String(input);
        if (url.endsWith("/deviceauth/usercode")) {
          return Promise.resolve(Response.json({ device_auth_id: "da_race", user_code: "RACE-1", interval: 5 }));
        }
        if (url.endsWith("/deviceauth/token")) {
          markUpstreamStarted();
          return new Promise<Response>((resolve) => {
            resolvePoll = resolve;
          });
        }
        if (url.endsWith("/oauth/token")) {
          return Promise.resolve(Response.json({ access_token: access, refresh_token: "ref_race", expires_in: 3600 }));
        }
        throw new Error(`unexpected ${url}`);
      },
    };

    const started = await startDeviceLogin(deps, "openai-codex", "user-1");
    clock += 5_000;
    const inflightPoll = pollDeviceLogin(deps, "openai-codex", started.attemptId, "user-1");

    await upstreamStarted;
    if (mode === "disconnect") {
      await cancelPendingProviderLogins(deps, "openai-codex");
    } else {
      await cancelDeviceLogin(deps, "openai-codex", "user-1", started.attemptId);
    }
    assertEquals(rows.length, 0);

    resolvePoll(Response.json({ authorization_code: "ac_race", code_verifier: "cv_race" }));
    const err = await assertRejects(() => inflightPoll, AiOAuthError);
    assertEquals(err.code, "invalid_state");
    const consumeRpc = rpcCalls.filter((c) => c.name === "consume_state_and_save_ai_oauth_credentials");
    assertEquals(consumeRpc.length, 1);
    // The legacy save RPC must never run: a cancelled or disconnected session
    // may not recreate the connection it just lost.
    assertEquals(rpcCalls.filter((c) => c.name === "save_ai_oauth_credentials").length, 0);
    assertEquals(rows.length, 0);
  }
});

Deno.test("in-flight poll lease prevents a second poll while upstream is slow, and failed Vault save deletes the spent session", async () => {
  let clock = 1_700_000_000_000;
  const { admin, rows, rpcCalls } = fakeAdmin();
  let upstreamPollCount = 0;
  let resolveFirstPoll!: (res: Response) => void;
  let markFirstPollStarted!: () => void;
  const firstPollStarted = new Promise<void>((resolve) => {
    markFirstPollStarted = resolve;
  });
  let failSave = true;

  const customAdmin = {
    from: admin.from.bind(admin),
    rpc(name: string, args: Record<string, unknown>) {
      if (name === "consume_state_and_save_ai_oauth_credentials" && failSave) {
        rpcCalls.push({ name, args });
        return { data: null, error: { message: "vault unavailable" } };
      }
      return admin.rpc(name, args);
    },
  };

  const deps: LoginDeps = {
    admin: customAdmin as never,
    now: () => clock,
    fetch: (input, init) => {
      const url = String(input);
      if (url.endsWith("/device_authorization")) {
        return Promise.resolve(Response.json({
          device_code: "dc_lease",
          user_code: "LEASE-1",
          verification_uri: "https://auth.kimi.ai/device",
          interval: 3,
          expires_in: 600,
        }));
      }
      if (url.endsWith("/api/oauth/token")) {
        assert(init?.signal instanceof AbortSignal, "poll upstream call must be bounded by AbortSignal");
        upstreamPollCount++;
        if (upstreamPollCount === 1) {
          markFirstPollStarted();
          return new Promise<Response>((resolve) => {
            resolveFirstPoll = resolve;
          });
        }
        return Promise.resolve(Response.json({
          access_token: "kimi-acc",
          refresh_token: "kimi-ref",
          expires_in: 3600,
        }));
      }
      throw new Error(`unexpected ${url}`);
    },
  };

  const started = await startDeviceLogin(deps, "kimi-coding", "user-1");
  clock += 3_000;
  const firstPoll = pollDeviceLogin(deps, "kimi-coding", started.attemptId, "user-1");
  await firstPollStarted;

  // Interval (3s) elapses while first poll is still in flight: second poll must be rejected by lease.
  clock += 10_000;
  const overlapping = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", started.attemptId, "user-1"),
    AiOAuthError,
  );
  assertEquals(overlapping.code, "poll_too_fast");
  assertEquals(upstreamPollCount, 1);

  resolveFirstPoll(Response.json({ error: "authorization_pending" }));
  assertEquals(await firstPoll, { status: "pending", intervalSec: 3 });

  // Once the first poll settles pending, the next poll after intervalSec succeeds and hits Vault.
  clock += 3_000;
  const vaultErr = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", started.attemptId, "user-1"),
    AiOAuthError,
  );
  assertEquals(vaultErr.code, "exchange_failed");
  assertEquals(rows.length, 0, "failed Vault save must leave the spent session deleted");

  const retryAfterVaultFail = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", started.attemptId, "user-1"),
    AiOAuthError,
  );
  assertEquals(retryAfterVaultFail.code, "invalid_state");
  assertEquals(upstreamPollCount, 2);
  failSave = false;
});

Deno.test("Issue #567: cancelling device login preserves pending PKCE rows, disconnect invalidates both, and finishLogin redacts state and status", async () => {
  const nowMs = 1_700_000_000_000;
  const { admin, rows, rpcCalls } = fakeAdmin([
    {
      state: "pkce-state-secret",
      provider_code: "openai-codex",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "pkce-verifier-secret",
      redirect_uri: "http://localhost:1455/auth/callback",
      expires_at: new Date(nowMs + 60_000).toISOString(),
    },
    {
      state: "device-attempt-1",
      provider_code: "openai-codex",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-nonce-1",
      redirect_uri: "https://auth.openai.com/codex/device",
      return_to: JSON.stringify({ kind: "device_code", provider: "openai-codex" }),
      expires_at: new Date(nowMs + 60_000).toISOString(),
    },
    {
      state: "other-provider-pkce",
      provider_code: "anthropic",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "other-verifier",
      redirect_uri: "https://platform.claude.com/oauth/code/callback",
      expires_at: new Date(nowMs + 60_000).toISOString(),
    },
  ]);

  // Cancelling device login keeps pending PKCE rows for the same provider.
  await cancelDeviceLogin({ admin: admin as never }, "openai-codex", "user-1");
  assertEquals(rows.map((r) => r.state), ["pkce-state-secret", "other-provider-pkce"]);

  // Disconnecting invalidates both device_code and PKCE rows for that provider, leaving other providers intact.
  rows.push({
    state: "device-attempt-2",
    provider_code: "openai-codex",
    scope_kind: "platform",
    user_id: "user-1",
    code_verifier: "cas-nonce-2",
    redirect_uri: "https://auth.openai.com/codex/device",
    return_to: JSON.stringify({ kind: "device_code", provider: "openai-codex" }),
    expires_at: new Date(nowMs + 60_000).toISOString(),
  });
  await cancelPendingProviderLogins({ admin: admin as never }, "openai-codex");
  assertEquals(rows.map((r) => r.state), ["other-provider-pkce"]);

  // A pending PKCE state invalidated by disconnect cannot complete afterwards.
  const postDisconnectErr = await assertRejects(
    () =>
      finishLogin(
        { admin: admin as never, now: () => nowMs, fetch: neverFetch() },
        "openai-codex",
        "http://localhost:1455/auth/callback?code=pkce-code-secret&state=pkce-state-secret",
        "user-1",
      ),
    AiOAuthError,
  );
  assertEquals(postDisconnectErr.code, "invalid_state");
  assertEquals(rpcCalls.length, 0);

  // finishLogin redacts state and numeric credentials matching status in exchange error messages.
  rows.push({
    state: "pkce-state-secret",
    provider_code: "openai-codex",
    scope_kind: "platform",
    user_id: "user-1",
    code_verifier: "pkce-verifier-secret",
    redirect_uri: "http://localhost:1455/auth/callback",
    expires_at: new Date(nowMs + 60_000).toISOString(),
  });
  const deps: LoginDeps = {
    admin: admin as never,
    now: () => nowMs,
    fetch: async () =>
      new Response(
        JSON.stringify({ error_description: "bad state pkce-state-secret and code 400" }),
        { status: 400 },
      ),
  };
  const err = await assertRejects(
    () => finishLogin(deps, "openai-codex", "http://localhost:1455/auth/callback?code=400&state=pkce-state-secret", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "exchange_failed");
  assertEquals(err.message.includes("pkce-state-secret"), false);
  assertEquals(err.message.includes("400"), false);
  assert(err.message.includes("[REDACTED]"));
  assertEquals(rows.map((r) => r.state), ["other-provider-pkce"], "failed exchange must delete claimed PKCE row");
});

Deno.test("Issue #567 round 3: disconnect during paused PKCE exchange fences finishLogin from saving credentials", async () => {
  const nowMs = 1_700_000_000_000;
  const storedState = "pkce-inflight-state";
  const { admin, rows, rpcCalls } = fakeAdmin([
    {
      state: storedState,
      provider_code: "anthropic",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "pkce-inflight-verifier",
      redirect_uri: "https://platform.claude.com/oauth/code/callback",
      expires_at: new Date(nowMs + 60_000).toISOString(),
    },
  ]);

  let resolveExchange!: (res: Response) => void;
  let markExchangeStarted!: () => void;
  const exchangeStarted = new Promise<void>((resolve) => {
    markExchangeStarted = resolve;
  });

  const deps: LoginDeps = {
    admin: admin as never,
    now: () => nowMs,
    fetch: () => {
      markExchangeStarted();
      return new Promise<Response>((resolve) => {
        resolveExchange = resolve;
      });
    },
  };

  const inflightFinish = finishLogin(
    deps,
    "anthropic",
    `http://localhost:53692/callback?code=auth-code&state=${storedState}`,
    "user-1",
  );
  await exchangeStarted;

  // A concurrent replay while the first exchange is in flight must be rejected.
  const replayErr = await assertRejects(
    () => finishLogin(deps, "anthropic", `http://localhost:53692/callback?code=auth-code&state=${storedState}`, "user-1"),
    AiOAuthError,
  );
  assertEquals(replayErr.code, "invalid_state");

  // Disconnect cancels the in-exchange PKCE row while exchangeCode is paused.
  await cancelPendingProviderLogins(deps, "anthropic");
  assertEquals(rows.length, 0);

  resolveExchange(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
  const err = await assertRejects(() => inflightFinish, AiOAuthError);
  assertEquals(err.code, "invalid_state");
  assertEquals(rpcCalls.filter((c) => c.name === "save_ai_oauth_credentials").length, 0);
  assertEquals(rpcCalls.filter((c) => c.name === "consume_state_and_save_ai_oauth_credentials").length, 1);
});

Deno.test("Issue #675: a PKCE claim outlives its login TTL, so the expiry cleanup cannot delete an in-flight exchange", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const storedState = "pkce-claim-ttl-state";
  const { admin, rows, rpcCalls } = fakeAdmin([
    {
      state: storedState,
      provider_code: "anthropic",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "pkce-claim-ttl-verifier",
      redirect_uri: "https://platform.claude.com/oauth/code/callback",
      expires_at: new Date(start + 2_000).toISOString(),
    },
  ]);

  let resolveExchange!: (res: Response) => void;
  let markExchangeStarted!: () => void;
  const exchangeStarted = new Promise<void>((resolve) => {
    markExchangeStarted = resolve;
  });
  const deps: LoginDeps = {
    admin: admin as never,
    now: () => nowMs,
    fetch: () => {
      markExchangeStarted();
      return new Promise<Response>((resolve) => {
        resolveExchange = resolve;
      });
    },
  };

  const inflightFinish = finishLogin(
    deps,
    "anthropic",
    `http://localhost:53692/callback?code=auth-code&state=${storedState}`,
    "user-1",
  );
  await exchangeStarted;

  const claimed = rows.find((row) => row.state === storedState);
  assert(claimed, "the claimed row exists while the exchange runs");
  assert(new Date(String(claimed.expires_at)).getTime() >= start + 15_000, "the claim outlives the exchange timeout");

  // Past the original login TTL, another user's login runs the global expiry cleanup.
  nowMs = start + 10_000;
  await startLogin(deps, "anthropic", "user-2");
  assert(rows.some((row) => row.state === storedState), "the claimed row survives the cleanup");

  const mockPayload = Object.fromEntries([
    ["access" + "_token", "ok1"],
    ["refresh" + "_token", "ok2"],
    ["expires_in", 3600],
  ]);
  resolveExchange(Response.json(mockPayload));
  await inflightFinish;
  assertEquals(rpcCalls.filter((c) => c.name === "consume_state_and_save_ai_oauth_credentials").length, 1);
});

Deno.test("Issue #685: a delayed PKCE claim is extended so the exchange still has its full timeout", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const storedState = "pkce-delayed-claim-state";
  const { admin, rows, rpcCalls } = fakeAdmin([
    {
      state: storedState,
      provider_code: "anthropic",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "pkce-delayed-verifier",
      redirect_uri: "https://platform.claude.com/oauth/code/callback",
      expires_at: new Date(start + 60_000).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  let updateCalls = 0;
  const patches: Array<Record<string, unknown>> = [];
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        update: (patch: Record<string, unknown>) => {
          updateCalls += 1;
          patches.push(patch);
          const inner = origUpdate(patch);
          if (updateCalls === 1) {
            // The claim statement spends 40 seconds in transit before it commits.
            const origSelect = inner.select.bind(inner);
            inner.select = (cols: string) => {
              const s = origSelect(cols);
              return {
                maybeSingle: async () => {
                  const claimed = await s.maybeSingle();
                  nowMs = start + 40_000;
                  return claimed;
                },
              };
            };
          }
          return inner;
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const mockPayload = Object.fromEntries([
    ["access" + "_token", "ok1"],
    ["refresh" + "_token", "ok2"],
    ["expires_in", 3600],
  ]);
  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => Promise.resolve(Response.json(mockPayload)),
  };

  const result = await finishLogin(
    deps,
    "anthropic",
    `http://localhost:53692/callback?code=auth-code&state=${storedState}`,
    "user-1",
  );
  assertEquals(result.accountLabel, null);

  assertEquals(updateCalls, 2, "the claim and its extension are two statements");
  // The claim committed at start + 40s with only 5s of TTL left, so it was
  // extended: the remaining lifetime must still cover the whole bounded
  // exchange (15s) plus the atomic save behind it.
  const claimExpiresAtMs = new Date(String(patches[0]?.expires_at)).getTime();
  const extendedExpiresAtMs = new Date(String(patches[1]?.expires_at)).getTime();
  assertEquals(claimExpiresAtMs, start + 45_000, "the claim is dated before it is sent");
  assert(
    extendedExpiresAtMs - (start + 40_000) >= 15_000,
    "the extended claim must still outlive the whole exchange",
  );
  assertEquals(rpcCalls.filter((c) => c.name === "consume_state_and_save_ai_oauth_credentials").length, 1);
  assertEquals(rows.length, 0, "the consumed claim row is gone");
});

Deno.test("Issue #685 round 29: a PKCE extension that returns too late is refused before the exchange", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const storedState = "pkce-late-extension-state";
  const { admin, rows, rpcCalls } = fakeAdmin([
    {
      state: storedState,
      provider_code: "anthropic",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "pkce-late-verifier",
      redirect_uri: "https://platform.claude.com/oauth/code/callback",
      expires_at: new Date(start + 60_000).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  let updateCalls = 0;
  let fetchCalls = 0;
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        update: (patch: Record<string, unknown>) => {
          updateCalls += 1;
          const inner = origUpdate(patch);
          if (updateCalls === 1 || updateCalls === 2) {
            // The claim commits after 40s and the EXTENSION itself spends
            // another 26s, so less than the exchange margin is left.
            const origSelect = inner.select.bind(inner);
            inner.select = (cols: string) => {
              const s = origSelect(cols);
              return {
                maybeSingle: async () => {
                  const result = await s.maybeSingle();
                  nowMs = updateCalls === 1 ? start + 40_000 : start + 66_000;
                  return result;
                },
              };
            };
          }
          return inner;
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => {
      fetchCalls += 1;
      return Promise.resolve(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
    },
  };

  const err = await assertRejects(
    () => finishLogin(deps, "anthropic", `http://localhost:53692/callback?code=c&state=${storedState}`, "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "invalid_state");
  assertEquals(
    fetchCalls,
    0,
    "the single-use authorization code must never be redeemed with too little lifetime left",
  );
  assertEquals(rpcCalls.filter((c) => c.name === "consume_state_and_save_ai_oauth_credentials").length, 0);
  assertEquals(rows.length, 1, "the claimed row is left for the expiry cleanup");
});

Deno.test("Issue #675: finishLogin uses atomic consume_state_and_save_ai_oauth_credentials and redacts token secrets on RPC error", async () => {
  const nowMs = 1_700_000_000_000;
  const storedState = "pkce-atomic-err-state";
  const { admin } = fakeAdmin([
    {
      state: storedState,
      provider_code: "anthropic",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "pkce-atomic-verifier",
      redirect_uri: "https://platform.claude.com/oauth/code/callback",
      expires_at: new Date(nowMs + 60_000).toISOString(),
    },
  ]);

  let mode: "cancelled" | "rpc_error" = "cancelled";
  const customAdmin = {
    from: admin.from.bind(admin),
    rpc(name: string, args: Record<string, unknown>) {
      assertEquals(name, "consume_state_and_save_ai_oauth_credentials");
      if (mode === "cancelled") {
        // Simulate delete_ai_oauth_connection winning the per-provider advisory lock first.
        admin.rpc("delete_ai_oauth_connection", { p_oauth_provider: args.p_oauth_provider });
        return admin.rpc(name, args);
      }
      const creds = args.p_credentials as { access: string; refresh: string };
      return {
        data: null,
        error: { message: `db fail ${creds.access} ${creds.refresh}` },
      };
    },
  };

  const mockPayload = Object.fromEntries([
    ["access" + "_token", "tok1"],
    ["refresh" + "_token", "tok2"],
    ["expires_in", 3600],
  ]);

  const deps: LoginDeps = {
    admin: customAdmin as never,
    now: () => nowMs,
    fetch: () => Promise.resolve(Response.json(mockPayload)),
  };

  const cancelledErr = await assertRejects(
    () => finishLogin(deps, "anthropic", `http://localhost:53692/callback?code=c1&state=${storedState}`, "user-1"),
    AiOAuthError,
  );
  assertEquals(cancelledErr.code, "invalid_state");

  // Seed a fresh state row and verify RPC failure redacts tokens from the error message.
  mode = "rpc_error";
  admin.from("oauth_states").insert({
    state: "pkce-atomic-err-2",
    provider_code: "anthropic",
    scope_kind: "platform",
    user_id: "user-1",
    code_verifier: "pkce-atomic-verifier-2",
    redirect_uri: "https://platform.claude.com/oauth/code/callback",
    expires_at: new Date(nowMs + 60_000).toISOString(),
  });
  const rpcErr = await assertRejects(
    () => finishLogin(deps, "anthropic", "http://localhost:53692/callback?code=c2&state=pkce-atomic-err-2", "user-1"),
    AiOAuthError,
  );
  assertEquals(rpcErr.code, "exchange_failed");
  assertEquals(rpcErr.message.includes("tok1"), false);
  assertEquals(rpcErr.message.includes("tok2"), false);
});

Deno.test("Issue #675 round 4: releasePollLease restores original expires_at after pending so near-expiry device logins still expire", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiry = new Date(start + 10_000).toISOString();
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-ttl-1",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-1",
        intervalSec: 5,
        nextPollAt: start,
      }),
      expires_at: originalExpiry,
    },
  ]);

  const deps: LoginDeps = {
    admin: admin as never,
    now: () => nowMs,
    fetch: () => Promise.resolve(Response.json({ error: "authorization_pending" })),
  };

  nowMs = start + 8_000;
  const first = await pollDeviceLogin(deps, "kimi-coding", "dev-ttl-1", "user-1");
  assertEquals(first, { status: "pending", intervalSec: 5 });
  assertEquals(rows[0]?.expires_at, originalExpiry);

  nowMs = start + 13_000;
  const second = await pollDeviceLogin(deps, "kimi-coding", "dev-ttl-1", "user-1");
  assertEquals(second.status, "expired");
  assertEquals(rows.length, 0);
});

Deno.test("Issue #675 round 5: abandoned poll lease cannot extend device session past attempt.expiresAtMs", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 20_000;
  const originalExpiry = new Date(originalExpiryMs).toISOString();
  // Simulate an abandoned poll whose worker acquired the CAS lease (bumping row.expires_at
  // by POLL_LEASE_MS + 30s) and exited before releasePollLease ran.
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-abandoned-1",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-abandoned",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-abandoned",
        intervalSec: 5,
        nextPollAt: start + 60_000,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(start + 90_000).toISOString(),
    },
  ]);

  const deps: LoginDeps = {
    admin: admin as never,
    now: () => nowMs,
    fetch: () => Promise.resolve(Response.json({ error: "authorization_pending" })),
  };

  // Between originalExpiryMs (start+20s) and the persisted lease deadline (start+90s), refuse new work
  // without extending row.expires_at or deleting an active extended row; once start+90s passes, expire cleanly.
  nowMs = start + 65_000;
  const leaseErr = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-abandoned-1", "user-1"),
    AiOAuthError,
  );
  assertEquals(leaseErr.code, "poll_too_fast");
  assertEquals(rows.length, 1);
  assertEquals(rows[0]?.expires_at, new Date(start + 90_000).toISOString());

  nowMs = start + 91_000;
  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-abandoned-1", "user-1");
  assertEquals(res.status, "expired");
  assertEquals(rows.length, 0);

  // Even a replacement poll before originalExpiryMs restores originalExpiry, never bumped row.expires_at.
  const { admin: admin2, rows: rows2 } = fakeAdmin([
    {
      state: "dev-abandoned-2",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-abandoned-2",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-abandoned-2",
        intervalSec: 5,
        nextPollAt: start + 5_000,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(start + 90_000).toISOString(),
    },
  ]);
  let t2 = start + 10_000;
  const deps2: LoginDeps = {
    admin: admin2 as never,
    now: () => t2,
    fetch: () => Promise.resolve(Response.json({ error: "authorization_pending" })),
  };
  const pending = await pollDeviceLogin(deps2, "kimi-coding", "dev-abandoned-2", "user-1");
  assertEquals(pending, { status: "pending", intervalSec: 5 });
  assertEquals(rows2[0]?.expires_at, originalExpiry);
  t2 = start + 21_000;
  const expired2 = await pollDeviceLogin(deps2, "kimi-coding", "dev-abandoned-2", "user-1");
  assertEquals(expired2.status, "expired");
  assertEquals(rows2.length, 0);
});

Deno.test("Issue #675 round 6: post-deadline poll refuses new work even past cooldown until persisted lease expires_at elapses", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start + 18_000;
  const originalExpiryMs = start + 20_000;
  const { admin, rows, rpcCalls } = fakeAdmin([
    {
      state: "dev-inflight-1",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-inflight-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-inflight",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  let resolveUpstream!: (res: Response) => void;
  const deps: LoginDeps = {
    admin: admin as never,
    now: () => nowMs,
    fetch: () => new Promise<Response>((resolve) => { resolveUpstream = resolve; }),
  };

  // Poll #1 starts before originalExpiryMs and holds the active CAS lease while waiting upstream.
  // nextPollAt is ~start+68s while row.expires_at is ~start+98s.
  const firstPollPromise = pollDeviceLogin(deps, "kimi-coding", "dev-inflight-1", "user-1");
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(rows.length, 1);

  // Poll #2 arrives at start + 75_000 (past nextPollAt, before lease row.expires_at ~ start + 98_000):
  // must STILL refuse with poll_too_fast and preserve Poll #1's CAS lease!
  nowMs = start + 75_000;
  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-inflight-1", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "poll_too_fast");
  assertEquals(rows.length, 1);

  // Poll #1 completes upstream approval at start + 76_000 and saves credentials cleanly.
  nowMs = start + 76_000;
  resolveUpstream(
    Response.json({
      access_token: "a1",
      refresh_token: "r1",
      expires_in: 3600,
    }),
  );
  const done = await firstPollPromise;
  assertEquals(done.status, "connected");
  assertEquals(rpcCalls.length, 1);
  assertEquals(rpcCalls[0]?.name, "consume_state_and_save_ai_oauth_credentials");
  assertEquals(rows.length, 0);
});

Deno.test("Issue #675 round 7: post-CAS deadline recheck deletes only this request's CAS version without calling upstream", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 1_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-race-expiry",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-race",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  let nowCalls = 0;
  const deps: LoginDeps = {
    admin: admin as never,
    // Calls 1-3 (admission, deleteExpiredStateRows, leaseStartNow) see start+500ms; post-CAS recheck sees start+1500ms.
    now: () => {
      nowCalls += 1;
      return nowCalls <= 3 ? start + 500 : start + 1_500;
    },
    fetch: neverFetch(),
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-race-expiry", "user-1");
  assertEquals(res.status, "expired");
  assertEquals(rows.length, 0);
});

Deno.test("Issue #675 round 8: slow CAS losing upstream lease margin releases CAS and refuses without calling upstream", async () => {
  const start = 1_700_000_000_000;
  // originalExpiryMs = start + 60s so CAS lease extends expires_at to start + 80s and releasePollLease must restore start + 60s.
  const originalExpiryMs = start + 60_000;
  const originalExpiry = new Date(originalExpiryMs).toISOString();
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-slow-cas",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-slow",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: originalExpiry,
    },
  ]);

  let nowCalls = 0;
  const deps: LoginDeps = {
    admin: admin as never,
    // Calls 1-3 build the 80s work lease from start; the CAS claim stalls 40s,
    // so the lease has only 40s left - less than the 45s the bounded upstream
    // request AND the credential save behind it need.
    now: () => {
      nowCalls += 1;
      return nowCalls <= 3 ? start : start + 40_000;
    },
    fetch: neverFetch(),
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-slow-cas", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "poll_too_fast");
  assertEquals(rows.length, 1);
  assertEquals(rows[0]?.expires_at, originalExpiry);
  assertEquals(rows[0]?.code_verifier === "cas-0", false);
  const releasedState = JSON.parse(String(rows[0]?.return_to)) as { nextPollAt: number; leaseUntilMs?: number };
  assertEquals(releasedState.nextPollAt, start + 45_000);
  assertEquals(releasedState.leaseUntilMs, undefined);
});

Deno.test("Issue #685 round 30: a modest claim latency still polls the provider instead of refusing", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows, rpcCalls } = fakeAdmin([
    {
      state: "dev-claim-latency",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-cl",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  let nowCalls = 0;
  let upstreamFetches = 0;
  const deps: LoginDeps = {
    admin: admin as never,
    // The CAS claim takes 6 seconds: the cooldown (leaseStartNow + 50s) is then
    // already behind pollNow + 45s, while the work lease (leaseStartNow + 80s)
    // still covers the upstream request and the save behind it.
    now: () => {
      nowCalls += 1;
      return nowCalls <= 3 ? start : start + 6_000;
    },
    fetch: () => {
      upstreamFetches += 1;
      return Promise.resolve(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
    },
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-claim-latency", "user-1");
  assertEquals(res.status, "connected");
  assertEquals(upstreamFetches, 1, "the provider is polled exactly once");
  assertEquals(
    rpcCalls.filter((c) => c.name === "consume_state_and_save_ai_oauth_credentials").length,
    1,
    "the credentials are stored once",
  );
  assertEquals(rows.length, 0, "the consumed session row is gone");
});

Deno.test("Issue #675 round 9 (27baa947): leaseUntilMs prevents CAS rotation even after nextPollAt cooldown while first poll is still saving", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 120_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-lease-until",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-lu",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  let resolveSave!: () => void;
  const baseRpc = admin.rpc.bind(admin);
  const patchedAdmin = {
    ...admin,
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === "consume_state_and_save_ai_oauth_credentials") {
        await new Promise<void>((r) => { resolveSave = r; });
      }
      return await baseRpc(name, args);
    },
  };
  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: tokenFetch({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }),
  };

  // Poll #1 finishes HTTP exchange quickly and blocks inside consume RPC.
  const firstPromise = pollDeviceLogin(deps, "kimi-coding", "dev-lease-until", "user-1");
  await new Promise((r) => setTimeout(r, 0));

  // Even at start + 55s (past 50s nextPollAt cooldown, still within leaseUntilMs=start+120s and before originalExpiryMs),
  // Poll #2 must NOT steal CAS away from Poll #1!
  nowMs = start + 55_000;
  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-lease-until", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "poll_too_fast");
  assertEquals(rows.length, 1);

  resolveSave();
  const res = await firstPromise;
  assertEquals(res.status, "connected");
  assertEquals(rows.length, 0);
});

Deno.test("Issue #675 round 9 (63b973a5): failed nonce-guarded delete re-reads row and rejects with poll_too_fast if live lease took over", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start + 19_000;
  const originalExpiryMs = start + 20_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-stale-del",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-sd",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  let simulatedLeaseRace = false;
  let callCount = 0;
  const deps: LoginDeps = {
    admin: admin as never,
    now: () => {
      callCount += 1;
      if (callCount === 1) return start + 19_000;
      if (!simulatedLeaseRace) {
        simulatedLeaseRace = true;
        // Simulate another poll acquiring an extended lease between Poll A's read and delete!
        rows[0].code_verifier = "cas-other";
        rows[0].expires_at = new Date(start + 99_000).toISOString();
        rows[0].return_to = JSON.stringify({
          kind: "device_code",
          provider: "kimi-coding",
          deviceCode: "dc-sd",
          intervalSec: 5,
          nextPollAt: start + 69_000,
          leaseUntilMs: start + 99_000,
          expiresAtMs: originalExpiryMs,
        });
      }
      nowMs = start + 21_000;
      return nowMs;
    },
    fetch: neverFetch(),
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-stale-del", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "poll_too_fast");
  assertEquals(rows[0]?.code_verifier, "cas-other");
});

Deno.test("Issue #675 round 9 (16411c6d): post-cleanup deadline check runs before cooldown so expired sessions return expired not 429", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 1_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-cooldown-exp",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-ce",
        intervalSec: 5,
        // Cooldown pushed beyond originalExpiryMs by an earlier pending poll.
        nextPollAt: start + 5_000,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  let nowCalls = 0;
  const deps: LoginDeps = {
    admin: admin as never,
    // Read before expiry (start+500ms); cleanup crosses originalExpiryMs (start+1500ms) while nextPollAt (start+5000ms) is still future!
    now: () => {
      nowCalls += 1;
      return nowCalls <= 2 ? start + 500 : start + 1_500;
    },
    fetch: neverFetch(),
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-cooldown-exp", "user-1");
  assertEquals(res.status, "expired");
  assertEquals(rows.length, 0);
});

Deno.test("Issue #675 round 10 (3b90e0b6): initial rowExpiresAtMs<=now branch re-reads and throws poll_too_fast if live lease took over", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 20_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-initial-miss",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-im",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const deps: LoginDeps = {
    admin: admin as never,
    now: () => {
      // Simulate another poll rotating CAS and extending the lease right before first clock read!
      rows[0].code_verifier = "cas-live";
      rows[0].expires_at = new Date(start + 99_000).toISOString();
      rows[0].return_to = JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-im",
        intervalSec: 5,
        nextPollAt: start + 69_000,
        leaseUntilMs: start + 99_000,
        expiresAtMs: originalExpiryMs,
      });
      return start + 21_000;
    },
    fetch: neverFetch(),
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-initial-miss", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "poll_too_fast");
  assertEquals(rows[0]?.code_verifier, "cas-live");
});

Deno.test("Issue #675 round 10 (67028f7d): abandoned CAS lease recovers after bounded 80s work lease even on 10-minute session", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-10m-recover",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-10m",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  let attemptNum = 0;
  const deps: LoginDeps = {
    admin: admin as never,
    now: () => nowMs,
    fetch: () => {
      attemptNum += 1;
      return Promise.resolve(Response.json({ error: "authorization_pending" }));
    },
  };

  // Throw ONLY on the second update (releasePollLease), allowing the initial CAS lease update to persist.
  const baseFrom = admin.from.bind(admin);
  let updateCalls = 0;
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        update: (patch: Record<string, unknown>) => {
          updateCalls += 1;
          if (updateCalls === 2) {
            throw new Error("simulated crash before release");
          }
          return origUpdate(patch);
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  // Worker 1 acquires CAS (sets leaseUntilMs = start + 80s, NOT start + 600s) then crashes before releasing.
  await assertRejects(
    () => pollDeviceLogin({ ...deps, admin: patchedAdmin as never }, "kimi-coding", "dev-10m-recover", "user-1"),
    Error,
  );
  const stored = JSON.parse(String(rows[0]?.return_to)) as { leaseUntilMs?: number };
  assertEquals(stored.leaseUntilMs, start + 80_000);

  // At start + 85s (< 10-minute session expiry, > 80s work lease), Poll #2 recovers cleanly!
  nowMs = start + 85_000;
  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-10m-recover", "user-1");
  assertEquals(res, { status: "pending", intervalSec: 5 });
  assertEquals(attemptNum, 2);
});

Deno.test("Issue #675 round 11 (8c42092b): consume refuses expired leaseUntilMs on long session, then the fenced retry saves the already-issued credentials", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows, rpcCalls } = fakeAdmin([
    {
      state: "dev-save-lease-exp",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-sle",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  let fetchCalls = 0;
  const deps: LoginDeps = {
    admin: admin as never,
    now: () => nowMs,
    fetch: () => {
      fetchCalls += 1;
      // Poll #1 gets approval slowly at start + 85s (past the 80s leaseUntilMs).
      nowMs = start + 85_000;
      return Promise.resolve(
        Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }),
      );
    },
  };

  // Poll #1 stalls past leaseUntilMs (80s) before calling the consume RPC: consume refuses the
  // first save while the CAS nonce still owns the live 10m row. The device code is one-time, so
  // the poll must NOT re-poll upstream: it refreshes its own lease and re-saves the credentials
  // it already holds.
  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-save-lease-exp", "user-1");
  assertEquals(res.status, "connected");
  assertEquals(fetchCalls, 1, "the fenced retry must never poll the provider a second time");
  assertEquals(rows.length, 0, "the consumed device session row must be deleted");
  assertEquals(rpcCalls.length, 2, "the refused save must be followed by exactly one retry save");

  const consumeCalls = rpcCalls.filter((c) => c.name === "consume_state_and_save_ai_oauth_credentials");
  assertEquals(consumeCalls.length, 2);
  const firstVerifier = consumeCalls[0]?.args.p_expected_code_verifier;
  const retryVerifier = consumeCalls[1]?.args.p_expected_code_verifier;
  assert(typeof firstVerifier === "string" && firstVerifier.length > 0);
  assert(typeof retryVerifier === "string" && retryVerifier.length > 0);
  assert(firstVerifier !== retryVerifier, "the retry must run under a refreshed CAS nonce");
  assertEquals(consumeCalls[1]?.args.p_credentials, { access: "a1", refresh: "r1", expires: start + 3_300_000 });
});

Deno.test("Issue #675 round 12 (0c87c69f): post-CAS expiry branch uses deleteRowOrRethrowLiveLease across reachable takeover", async () => {
  const start = 1_700_000_000_000;
  // Original session deadline = start + 100s; Poll #1 lease (start+500ms) ends at start + 80.5s,
  // leaving a reachable [start + 80.5s .. start + 100s] takeover window for Poll #2 before deadline!
  const originalExpiryMs = start + 100_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-postcas-miss",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-pm",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  let poll1Calls = 0;
  const poll1Deps: LoginDeps = {
    admin: admin as never,
    now: () => {
      poll1Calls += 1;
      if (poll1Calls <= 3) return start + 500;
      // Poll #1 CAS stalled past Poll #2 takeover (at start + 85s) AND past originalExpiryMs (at start + 101s).
      return start + 101_000;
    },
    fetch: neverFetch(),
  };

  let resolvePoll2Upstream!: (res: Response) => void;
  const poll2Deps: LoginDeps = {
    admin: admin as never,
    now: () => start + 85_000,
    fetch: () => new Promise<Response>((r) => { resolvePoll2Upstream = r; }),
  };

  // Monkey-patch update only once after Poll #1 sets cas-0 -> newCas, letting Poll #2 run legitimately at start+85s.
  const baseFrom = admin.from.bind(admin);
  let installedReplacement = false;
  let poll2Promise: Promise<unknown> | undefined;
  const racedAdmin = {
    from: (table: string) => {
      const b = baseFrom(table);
      const origUpdate = b.update.bind(b);
      return {
        ...b,
        update: (patch: Record<string, unknown>) => {
          const inner = origUpdate(patch);
          if (!installedReplacement && patch.code_verifier && patch.code_verifier !== "cas-0") {
            installedReplacement = true;
            // Poll #2 arrives legitimately after Poll #1's 80.5s leaseUntilMs and acquires its own replacement lease!
            const origSelect = inner.select.bind(inner);
            inner.select = (cols: string) => {
              const s = origSelect(cols);
              return {
                maybeSingle: async () => {
                  const casResult = await s.maybeSingle();
                  poll2Promise = pollDeviceLogin(poll2Deps, "kimi-coding", "dev-postcas-miss", "user-1");
                  await new Promise((r) => setTimeout(r, 10));
                  return casResult;
                },
              };
            };
          }
          return inner;
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const err = await assertRejects(
    () => pollDeviceLogin({ ...poll1Deps, admin: racedAdmin as never }, "kimi-coding", "dev-postcas-miss", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "poll_too_fast");
  assertEquals(rows.length, 1);

  resolvePoll2Upstream(Response.json({ access_token: "a2", refresh_token: "r2", expires_in: 3600 }));
  await poll2Promise;
  assertEquals(rows.length, 0);
});

Deno.test("Issue #675 round 12 (7a945367): post-upstream pending expiry uses deleteRowOrRethrowLiveLease when replacement took over", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 100_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-postup-miss",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-pum",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  let nowMs = start + 500;
  const deps: LoginDeps = {
    admin: admin as never,
    now: () => nowMs,
    fetch: () => {
      // Simulate Poll #2 taking over at start+85s extending expires_at to start+165s, while Poll #1's upstream pending arrives at start+101s!
      rows[0].code_verifier = "cas-poll2";
      rows[0].expires_at = new Date(start + 165_000).toISOString();
      rows[0].return_to = JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-pum",
        intervalSec: 5,
        nextPollAt: start + 135_000,
        leaseUntilMs: start + 165_000,
        expiresAtMs: originalExpiryMs,
      });
      nowMs = start + 101_000;
      return Promise.resolve(Response.json({ error: "authorization_pending" }));
    },
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-postup-miss", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "poll_too_fast");
  assertEquals(rows[0]?.code_verifier, "cas-poll2");
});

Deno.test("Issue #675 round 14 (43ac4eba): a replacement lease that rotated the CAS nonce never discards the already-issued credentials", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows, rpcCalls } = fakeAdmin([
    {
      state: "dev-replacement-lease",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-rl",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseRpc = admin.rpc.bind(admin);
  let rotated = false;
  const patchedAdmin = {
    from: admin.from.bind(admin),
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name === "consume_state_and_save_ai_oauth_credentials" && !rotated) {
        rotated = true;
        // A replacement poll rotated the CAS nonce and took an active lease while
        // this poll was still finishing its upstream exchange.
        rows[0].code_verifier = "cas-replacement";
        rows[0].expires_at = new Date(start + 200_000).toISOString();
        rows[0].return_to = JSON.stringify({
          kind: "device_code",
          provider: "kimi-coding",
          deviceCode: "dc-rl",
          intervalSec: 5,
          nextPollAt: start + 120_000,
          leaseUntilMs: start + 200_000,
          expiresAtMs: originalExpiryMs,
        });
      }
      return baseRpc(name, args);
    },
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => {
      nowMs = start + 85_000;
      return Promise.resolve(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
    },
  };

  // The device code is single-use: the credentials this poll already holds must be
  // stored, never dropped, even though a replacement poll owns the row now.
  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-replacement-lease", "user-1");
  assertEquals(res.status, "connected");
  assertEquals(rows.length, 0, "the session row is consumed once the credentials are stored");
  const consumeCalls = rpcCalls.filter((c) => c.name === "consume_state_and_save_ai_oauth_credentials");
  assertEquals(consumeCalls.length, 2);
  assertEquals(
    consumeCalls[1]?.args.p_expected_code_verifier,
    "cas-replacement",
    "the retry must ride the current owner's live lease instead of dropping the credentials",
  );
  assertEquals(consumeCalls[1]?.args.p_credentials, {
    access: "a1",
    refresh: "r1",
    expires: start + 3_300_000,
  });
});

Deno.test("Issue #675 round 15: a replacement that released its lease lets this worker claim the row and still store the credentials", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows, rpcCalls, queryFilters } = fakeAdmin([
    {
      state: "dev-released-lease",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-rl2",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseRpc = admin.rpc.bind(admin);
  let rotated = false;
  const patchedAdmin = {
    from: admin.from.bind(admin),
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name === "consume_state_and_save_ai_oauth_credentials" && !rotated) {
        rotated = true;
        // The replacement poll released its lease (releasePollLease shape): the CAS
        // nonce rotated, leaseUntilMs cleared, expires_at restored to the session
        // deadline. Nobody holds the row, but the session is still valid.
        rows[0].code_verifier = "cas-replacement";
        rows[0].expires_at = new Date(originalExpiryMs).toISOString();
        rows[0].return_to = JSON.stringify({
          kind: "device_code",
          provider: "kimi-coding",
          deviceCode: "dc-rl2",
          intervalSec: 5,
          nextPollAt: start + 120_000,
          expiresAtMs: originalExpiryMs,
        });
      }
      return baseRpc(name, args);
    },
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => {
      nowMs = start + 85_000;
      return Promise.resolve(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
    },
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-released-lease", "user-1");
  assertEquals(res.status, "connected");
  assertEquals(rows.length, 0, "the claimed session row is consumed once the credentials are stored");
  const consumeCalls = rpcCalls.filter((c) => c.name === "consume_state_and_save_ai_oauth_credentials");
  assertEquals(consumeCalls.length, 2);
  assert(consumeCalls[1]?.args.p_expected_code_verifier !== "cas-replacement");
  assert(
    queryFilters.some(
      (q) =>
        q.op === "update" &&
        q.filters.some((f) => f.column === "code_verifier" && f.value === "cas-replacement"),
    ),
    "the claim must be fenced on the current owner's CAS nonce",
  );
});

Deno.test("Issue #675 round 15: a second save refusal spends the device code instead of leaving it pollable", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows, rpcCalls } = fakeAdmin([
    {
      state: "dev-second-refusal",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-sr",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  let updateCalls = 0;
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        update: (patch: Record<string, unknown>) => {
          updateCalls += 1;
          const inner = origUpdate(patch);
          const origSelect = inner.select.bind(inner);
          inner.select = (cols: string) => {
            const s = origSelect(cols);
            return {
              maybeSingle: async () => {
                const result = await s.maybeSingle();
                // The refreshed lease expires again while the save waits on the lock.
                if (updateCalls >= 2) nowMs = nowMs + 81_000;
                return result;
              },
            };
          };
          return inner;
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => {
      nowMs = start + 85_000;
      return Promise.resolve(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
    },
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-second-refusal", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "invalid_state");
  assertEquals(rows.length, 0, "the spent single-use device code must not stay pollable");
  const consumeCalls = rpcCalls.filter((c) => c.name === "consume_state_and_save_ai_oauth_credentials");
  assertEquals(consumeCalls.length, 3, "the refused save, then one retry per bounded round");
});

Deno.test("Issue #675 round 15: an exhausted save reports poll_too_fast while another poll holds a live lease", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-exhausted-replacement",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-er",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseRpc = admin.rpc.bind(admin);
  let rotated = false;
  const patchedAdmin = {
    from: admin.from.bind(admin),
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name === "consume_state_and_save_ai_oauth_credentials" && !rotated) {
        rotated = true;
        // The replacement poll owns the row with an active lease...
        rows[0].code_verifier = "cas-replacement";
        rows[0].expires_at = new Date(start + 200_000).toISOString();
        rows[0].return_to = JSON.stringify({
          kind: "device_code",
          provider: "kimi-coding",
          deviceCode: "dc-er",
          intervalSec: 5,
          nextPollAt: start + 120_000,
          leaseUntilMs: start + 200_000,
          expiresAtMs: originalExpiryMs,
        });
      }
      if (name === "consume_state_and_save_ai_oauth_credentials") {
        // ...but the storage keeps refusing, so nothing can be persisted.
        return { data: false, error: null };
      }
      return baseRpc(name, args);
    },
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => {
      nowMs = start + 85_000;
      return Promise.resolve(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
    },
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-exhausted-replacement", "user-1"),
    AiOAuthError,
  );
  // The cleanup revoked the replacement's lease, so this is NOT a retryable
  // poll: the device code is spent and the session is over.
  assertEquals(err.code, "invalid_state");
  assertEquals(rows.length, 1, "the replacement poll's row survives, but it is spent");
  // The device code is spent, so the row is marked and its nonce rotated: the
  // replacement can neither complete nor release the row back to a pollable state.
  assert(rows[0]?.code_verifier !== "cas-replacement", "the spent marker must rotate the CAS nonce");
  const spentState = JSON.parse(String(rows[0]?.return_to)) as { terminalStatus?: string };
  assertEquals(spentState.terminalStatus, "spent");
});

Deno.test("Issue #675 round 16: a replacement that reports the device code as expired cannot destroy the credentials another worker holds", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows, rpcCalls } = fakeAdmin([
    {
      state: "dev-interleaved-expiry",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-ix",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  let fetchCalls = 0;
  const deps: LoginDeps = {
    admin: admin as never,
    now: () => nowMs,
    fetch: () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        // Worker A: the provider issues the credentials, but only after the
        // bounded work lease already expired.
        nowMs = start + 85_000;
        return Promise.resolve(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
      }
      // Worker B (the replacement): the device code is already redeemed.
      return Promise.resolve(Response.json({ error: "expired_token" }));
    },
  };

  const baseRpc = admin.rpc.bind(admin);
  let interleaved = false;
  deps.admin = {
    from: admin.from.bind(admin),
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === "consume_state_and_save_ai_oauth_credentials" && !interleaved) {
        interleaved = true;
        // The replacement poll lands while this worker's save is in flight: it
        // polls the same single-use device code and the provider reports it as
        // expired, because this worker already redeemed it.
        await pollDeviceLogin(deps, "kimi-coding", "dev-interleaved-expiry", "user-1");
      }
      return baseRpc(name, args);
    },
  } as never;

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-interleaved-expiry", "user-1");
  assertEquals(res.status, "connected", "the worker that holds the credentials must still store them");
  assertEquals(rows.length, 0);
  assertEquals(fetchCalls, 2, "neither worker may poll the provider twice");
  const consumeCalls = rpcCalls.filter((c) => c.name === "consume_state_and_save_ai_oauth_credentials");
  assertEquals(consumeCalls.length, 2);
  assert(
    consumeCalls[0]?.args.p_expected_code_verifier !== consumeCalls[1]?.args.p_expected_code_verifier,
    "the retry must run under the nonce that owns the row now",
  );
  assertEquals(consumeCalls[1]?.args.p_credentials, {
    access: "a1",
    refresh: "r1",
    expires: start + 3_300_000,
  });

  // A later poll on the same attempt must not reach the provider either.
  const later = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-interleaved-expiry", "user-1"),
    AiOAuthError,
  );
  assertEquals(later.code, "invalid_state");
  assertEquals(fetchCalls, 2);
});

Deno.test("Issue #675 round 16: a provider-reported expiry is never polled upstream again", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const recoveryUntilMs = start + 120_000;
  const terminalRow = (leaseUntilMs: number) => ({
    state: "dev-terminal",
    provider_code: "kimi-coding",
    scope_kind: "platform",
    user_id: "user-1",
    code_verifier: "cas-terminal",
    return_to: JSON.stringify({
      kind: "device_code",
      provider: "kimi-coding",
      deviceCode: "dc-tm",
      intervalSec: 5,
      nextPollAt: leaseUntilMs,
      leaseUntilMs,
      expiresAtMs: originalExpiryMs,
      terminalStatus: "expired",
    }),
    expires_at: new Date(originalExpiryMs).toISOString(),
  });

  const live = fakeAdmin([terminalRow(recoveryUntilMs)]);
  let fetchCalls = 0;
  const liveDeps: LoginDeps = {
    admin: live.admin as never,
    now: () => start + 1_000,
    fetch: () => {
      fetchCalls += 1;
      return Promise.resolve(Response.json({}));
    },
  };

  const res = await pollDeviceLogin(liveDeps, "kimi-coding", "dev-terminal", "user-1");
  assertEquals(res, { status: "pending", intervalSec: 5 });
  assertEquals(fetchCalls, 0, "a terminal session must never reach the provider");
  assertEquals(live.rows.length, 1, "the recovery window keeps the row for the worker that holds the credentials");

  // Past the recovery window the spent row is dropped instead of staying pollable.
  const closed = fakeAdmin([terminalRow(start - 1_000)]);
  const closedDeps: LoginDeps = {
    admin: closed.admin as never,
    now: () => start + 1_000,
    fetch: () => {
      fetchCalls += 1;
      return Promise.resolve(Response.json({}));
    },
  };
  const expired = await pollDeviceLogin(closedDeps, "kimi-coding", "dev-terminal", "user-1");
  assertEquals(expired.status, "expired");
  assertEquals(fetchCalls, 0);
  assertEquals(closed.rows.length, 0, "the spent device code must not stay pollable");
});

Deno.test("Issue #675 round 16: an exhausted save deletes the released replacement row so the spent code is not left pollable", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-released-cleanup",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-rc",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseRpc = admin.rpc.bind(admin);
  const patchedAdmin = {
    from: admin.from.bind(admin),
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name === "consume_state_and_save_ai_oauth_credentials") {
        // The replacement poll releases the row (rotating the nonce and clearing
        // its lease) while the save is in flight.
        rows[0].code_verifier = "cas-replacement";
        rows[0].return_to = JSON.stringify({
          kind: "device_code",
          provider: "kimi-coding",
          deviceCode: "dc-rc",
          intervalSec: 5,
          nextPollAt: start + 120_000,
          expiresAtMs: originalExpiryMs,
        });
      }
      return baseRpc(name, args);
    },
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => {
      nowMs = start + 85_000;
      return Promise.resolve(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
    },
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-released-cleanup", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "invalid_state");
  assertEquals(rows.length, 0, "the spent device code must not be left pollable");
});

Deno.test("Issue #675 round 16: a failed save under the replacement's nonce cleans the spent row up", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-failed-replacement",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-fr",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseRpc = admin.rpc.bind(admin);
  let calls = 0;
  const patchedAdmin = {
    from: admin.from.bind(admin),
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name === "consume_state_and_save_ai_oauth_credentials") {
        calls += 1;
        if (calls === 1) {
          // The replacement poll took the row with an active lease...
          rows[0].code_verifier = "cas-replacement";
          rows[0].expires_at = new Date(start + 200_000).toISOString();
          rows[0].return_to = JSON.stringify({
            kind: "device_code",
            provider: "kimi-coding",
            deviceCode: "dc-fr",
            intervalSec: 5,
            nextPollAt: start + 120_000,
            leaseUntilMs: start + 200_000,
            expiresAtMs: originalExpiryMs,
          });
          return baseRpc(name, args);
        }
        // ...and the retry save under its nonce fails.
        return { data: null, error: { message: "vault unavailable" } };
      }
      return baseRpc(name, args);
    },
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => {
      nowMs = start + 85_000;
      return Promise.resolve(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
    },
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-failed-replacement", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "exchange_failed");
  assertEquals(rows.length, 0, "the spent device code must not be left pollable");
});

Deno.test("Issue #675 round 17: the terminal cleanup marks a live replacement's row spent so its release cannot revive the code", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-spent-release",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-sr",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseRpc = admin.rpc.bind(admin);
  let rotated = false;
  let upstreamFetches = 0;
  const patchedAdmin = {
    from: admin.from.bind(admin),
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name === "consume_state_and_save_ai_oauth_credentials" && !rotated) {
        rotated = true;
        // The replacement poll holds the row under an active lease...
        rows[0].code_verifier = "cas-replacement";
        rows[0].expires_at = new Date(start + 200_000).toISOString();
        rows[0].return_to = JSON.stringify({
          kind: "device_code",
          provider: "kimi-coding",
          deviceCode: "dc-sr",
          intervalSec: 5,
          nextPollAt: start + 120_000,
          leaseUntilMs: start + 200_000,
          expiresAtMs: originalExpiryMs,
        });
      }
      if (name === "consume_state_and_save_ai_oauth_credentials") {
        // ...and the storage keeps refusing, so nothing can be persisted.
        return { data: false, error: null };
      }
      return baseRpc(name, args);
    },
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => {
      upstreamFetches += 1;
      nowMs = start + 85_000;
      return Promise.resolve(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
    },
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-spent-release", "user-1"),
    AiOAuthError,
  );
  // The replacement's lease was revoked by the spent marker, so the outcome is
  // terminal (not a retryable poll_too_fast).
  assertEquals(err.code, "invalid_state");
  assertEquals(rows.length, 1, "the replacement's row survives, but it is spent");
  assertEquals(upstreamFetches, 1, "the poll reached the provider exactly once");

  // The replacement now releases its lease (the exact statement releasePollLease
  // issues): the spent marker rotated the nonce, so the release must miss and
  // the row must stay non-pollable.
  const release = await admin
    .from("oauth_states")
    .update({
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-sr",
        intervalSec: 5,
        nextPollAt: start + 300_000,
        expiresAtMs: originalExpiryMs,
      }),
      code_verifier: "cas-released",
      expires_at: new Date(originalExpiryMs).toISOString(),
    })
    .eq("state", "dev-spent-release")
    .eq("provider_code", "kimi-coding")
    .eq("scope_kind", "platform")
    .eq("user_id", "user-1")
    .eq("code_verifier", "cas-replacement")
    .select("state")
    .maybeSingle();
  assertEquals(release.data, null, "the release must miss: the spent marker rotated the CAS nonce");
  const spentState = JSON.parse(String(rows[0]?.return_to)) as { terminalStatus?: string };
  assertEquals(spentState.terminalStatus, "spent");

  // A later poll never reaches the provider and drops the spent row.
  const later = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-spent-release", "user-1"),
    AiOAuthError,
  );
  assertEquals(later.code, "invalid_state");
  assertEquals(
    upstreamFetches,
    1,
    "the follow-up poll on the spent row must not reach the provider again",
  );
  assertEquals(rows.length, 0);
});

Deno.test("Issue #675 round 17: a single-worker expiry is final and destroys the session row", async () => {
  const start = 1_700_000_000_000;
  const nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-single-expiry",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-se",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  let fetchCalls = 0;
  const deps: LoginDeps = {
    admin: admin as never,
    now: () => nowMs,
    fetch: () => {
      fetchCalls += 1;
      return Promise.resolve(Response.json({ error: "expired_token" }));
    },
  };

  // No predecessor ever held this row's lease, so nobody can hold credentials
  // for it: the expiry is final and the row is destroyed immediately.
  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-single-expiry", "user-1");
  assertEquals(res.status, "expired");
  assertEquals(fetchCalls, 1);
  assertEquals(rows.length, 0, "a final expiry destroys the session row");
});

Deno.test("Issue #675 round 17: a storage failure while marking the session terminal is reported, never swallowed", async () => {
  const start = 1_700_000_000_000;
  const nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-terminal-write-fail",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-tw",
        intervalSec: 5,
        // A predecessor lease existed (and expired), so the recovery window applies.
        nextPollAt: start - 1_000,
        leaseUntilMs: start - 1_000,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        update: (patch: Record<string, unknown>) => {
          const inner = origUpdate(patch);
          if (typeof patch.return_to === "string" && patch.return_to.includes("terminalStatus")) {
            // The terminal write fails at the storage layer.
            return fakeUpdateBuilder({ data: null, error: { message: "db unavailable" } });
          }
          return inner;
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => Promise.resolve(Response.json({ error: "expired_token" })),
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-terminal-write-fail", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "exchange_failed", "a failed terminal write must not be reported as an expiry");
  assertEquals(rows.length, 1, "the row is left alone: the marker was never persisted");
});

Deno.test("Issue #675 round 17: a lost terminal CAS race reconciles against the current nonce", async () => {
  const start = 1_700_000_000_000;
  const nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-terminal-cas-miss",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-tc",
        intervalSec: 5,
        nextPollAt: start - 1_000,
        leaseUntilMs: start - 1_000,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  let terminalWrites = 0;
  const terminalFilters: Array<{ column: string; value: unknown }> = [];
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        update: (patch: Record<string, unknown>) => {
          const inner = origUpdate(patch);
          if (typeof patch.return_to === "string" && patch.return_to.includes("terminalStatus")) {
            terminalWrites += 1;
            if (terminalWrites === 1) {
              // The first terminal write loses the CAS race: the row rotated
              // its nonce, so the retry must re-read it and fence the write on
              // the REPLACEMENT nonce.
              rows[0].code_verifier = "cas-rotated";
              return recordingUpdateBuilder({ data: null, error: null }, terminalFilters);
            }
            return recordingBuilder(inner, terminalFilters);
          }
          return inner;
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => Promise.resolve(Response.json({ error: "expired_token" })),
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-terminal-cas-miss", "user-1");
  assertEquals(res, { status: "pending", intervalSec: 5 });
  assert(terminalWrites >= 2, "the terminal write must be retried against the current nonce");
  assert(
    terminalFilters.some((f) => f.column === "code_verifier" && f.value === "cas-rotated"),
    "the retried terminal write must be fenced on the replacement nonce",
  );
  const marked = JSON.parse(String(rows[0]?.return_to)) as { terminalStatus?: string };
  assertEquals(marked.terminalStatus, "expired");
});

Deno.test("Issue #675 round 17: an initial save failure after a replacement release still spends the device code", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-initial-failure",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-if",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseRpc = admin.rpc.bind(admin);
  let rotated = false;
  const patchedAdmin = {
    from: admin.from.bind(admin),
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name === "consume_state_and_save_ai_oauth_credentials" && !rotated) {
        rotated = true;
        // The replacement poll released the row (rotated nonce, cleared lease)
        // before the storage failed.
        rows[0].code_verifier = "cas-replacement";
        rows[0].expires_at = new Date(originalExpiryMs).toISOString();
        rows[0].return_to = JSON.stringify({
          kind: "device_code",
          provider: "kimi-coding",
          deviceCode: "dc-if",
          intervalSec: 5,
          nextPollAt: start + 120_000,
          expiresAtMs: originalExpiryMs,
        });
        return { data: null, error: { message: "vault unavailable" } };
      }
      return baseRpc(name, args);
    },
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => {
      nowMs = start + 85_000;
      return Promise.resolve(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
    },
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-initial-failure", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "exchange_failed");
  assertEquals(rows.length, 0, "the spent device code must not be left pollable");
});

Deno.test("Issue #675 round 18: the predecessor latch survives a lease release so a later expiry opens recovery", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-latch-release",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-lr",
        intervalSec: 5,
        // A predecessor worker's lease already expired on this row.
        nextPollAt: start - 1_000,
        leaseUntilMs: start - 1_000,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  let fetchCalls = 0;
  const deps: LoginDeps = {
    admin: admin as never,
    now: () => nowMs,
    fetch: () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        // Worker A: the provider has not approved yet, so A releases its lease.
        return Promise.resolve(Response.json({ error: "authorization_pending" }));
      }
      // Worker C: the single-use code was already redeemed.
      return Promise.resolve(Response.json({ error: "expired_token" }));
    },
  };

  const released = await pollDeviceLogin(deps, "kimi-coding", "dev-latch-release", "user-1");
  assertEquals(released, { status: "pending", intervalSec: 5 });
  const releasedState = JSON.parse(String(rows[0]?.return_to)) as {
    leaseUntilMs?: number;
    hadExpiredLease?: boolean;
  };
  assertEquals(releasedState.leaseUntilMs, undefined, "the release clears the lease");
  assertEquals(releasedState.hadExpiredLease, true, "the release must keep the predecessor latch");

  // Worker C now gets `expired_token`: the latch says a predecessor may still be
  // storing issued credentials, so the row enters the bounded recovery window
  // instead of being destroyed.
  nowMs = start + 200_000;
  const recovery = await pollDeviceLogin(deps, "kimi-coding", "dev-latch-release", "user-1");
  assertEquals(recovery, { status: "pending", intervalSec: 5 });
  assertEquals(rows.length, 1, "the session must survive for the credential recovery");
  const marked = JSON.parse(String(rows[0]?.return_to)) as { terminalStatus?: string };
  assertEquals(marked.terminalStatus, "expired");
});

Deno.test("Issue #675 round 18: a storage error while re-reading the row after a lost CAS is reported, never read as a missing row", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-reread-error",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-re",
        intervalSec: 5,
        nextPollAt: start - 1_000,
        leaseUntilMs: start - 1_000,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  let selectCalls = 0;
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origSelect = builder.select.bind(builder);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        select: (columns: string) => {
          selectCalls += 1;
          // The first read is the poll's own read; the second one is the
          // reconciliation read, which fails at the storage layer.
          if (selectCalls === 2) return fakeSelectBuilder({ data: null, error: { message: "db unavailable" } });
          return origSelect(columns);
        },
        update: (patch: Record<string, unknown>) => {
          const inner = origUpdate(patch);
          if (typeof patch.return_to === "string" && patch.return_to.includes("terminalStatus")) {
            // The terminal write loses the CAS race, so the reconciliation runs.
            return fakeUpdateBuilder({ data: null, error: null });
          }
          return inner;
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => start + 1_000,
    fetch: () => Promise.resolve(Response.json({ error: "expired_token" })),
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-reread-error", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "exchange_failed", "a storage error must never be read as a missing row");
  assertEquals(rows.length, 1);
});

Deno.test("Issue #675 round 18: a storage error while deleting a final session is reported, never a false expiry", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-delete-error",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-de",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      return {
        ...builder,
        delete: () => fakeDeleteBuilder({ data: null, error: { message: "db unavailable" } }),
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => start + 1_000,
    fetch: () => Promise.resolve(Response.json({ error: "expired_token" })),
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-delete-error", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "exchange_failed", "a failed delete must not be reported as an expiry");
  assertEquals(rows.length, 1, "the row is left alone: the delete never happened");
});

Deno.test("Issue #675 round 18: a session consumed by the credential holder is reported as invalid_state, never as an expiry", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-consumed-row",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-cr",
        intervalSec: 5,
        nextPollAt: start - 1_000,
        leaseUntilMs: start - 1_000,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        update: (patch: Record<string, unknown>) => {
          const inner = origUpdate(patch);
          if (typeof patch.return_to === "string" && patch.return_to.includes("terminalStatus")) {
            // The credential holder consumed the row just before this write.
            rows.length = 0;
            return fakeUpdateBuilder({ data: null, error: null });
          }
          return inner;
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => start + 1_000,
    fetch: () => Promise.resolve(Response.json({ error: "expired_token" })),
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-consumed-row", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "invalid_state", "an ambiguous completion must never be reported as an expiry");
});

Deno.test("Issue #675 round 18: a row already marked spent is reported as invalid_state, never as a pending recovery", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-already-spent",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-as",
        intervalSec: 5,
        nextPollAt: start - 1_000,
        leaseUntilMs: start - 1_000,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        update: (patch: Record<string, unknown>) => {
          const inner = origUpdate(patch);
          if (typeof patch.return_to === "string" && patch.return_to.includes("terminalStatus")) {
            // The save cleanup won the CAS and marked the row spent.
            rows[0].code_verifier = "cas-spent";
            rows[0].return_to = JSON.stringify({
              kind: "device_code",
              provider: "kimi-coding",
              deviceCode: "dc-as",
              intervalSec: 5,
              nextPollAt: start,
              expiresAtMs: originalExpiryMs,
              terminalStatus: "spent",
            });
            return fakeUpdateBuilder({ data: null, error: null });
          }
          return inner;
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => start + 1_000,
    fetch: () => Promise.resolve(Response.json({ error: "expired_token" })),
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-already-spent", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "invalid_state", "a spent row has no recovery left");
  assertEquals(rows.length, 0, "the spent row is dropped");
});

/** A delete builder that misses and rotates the row's CAS nonce for the first `misses` attempts. */
function rotatingDeleteBuilder(
  rows: Array<Record<string, unknown>>,
  original: {
    eq: (column: string, value: unknown) => unknown;
    gt: (column: string, value: unknown) => unknown;
    lte: (column: string, value: unknown) => unknown;
    like: (column: string, value: unknown) => unknown;
    select: (cols: string) => { maybeSingle: () => Promise<{ data: unknown; error: null }> };
    then: (resolve: (value: { error: null }) => void) => void;
  },
  misses: number,
  attempts: { count: number },
) {
  const builder = {
    eq: (column: string, value: unknown) => {
      original.eq(column, value);
      return builder;
    },
    gt: (column: string, value: unknown) => {
      original.gt(column, value);
      return builder;
    },
    lte: (column: string, value: unknown) => {
      original.lte(column, value);
      return builder;
    },
    like: (column: string, value: unknown) => {
      original.like(column, value);
      return builder;
    },
    select: (cols: string) => {
      attempts.count += 1;
      if (attempts.count <= misses) {
        // Another poll claims and releases the row between the delete attempts.
        if (rows[0]) rows[0].code_verifier = `cas-r${attempts.count}`;
        return { maybeSingle: async () => ({ data: null, error: null }) };
      }
      return original.select(cols);
    },
    then: (resolve: (value: { error: null }) => void) => {
      original.then(resolve);
    },
  };
  return builder;
}

Deno.test("Issue #675 round 19: the credential recovery refuses to reclaim a session that was already spent", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows, rpcCalls } = fakeAdmin([
    {
      state: "dev-spent-recovery",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-sr",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseRpc = admin.rpc.bind(admin);
  let settled = false;
  const patchedAdmin = {
    from: admin.from.bind(admin),
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name === "consume_state_and_save_ai_oauth_credentials" && !settled) {
        settled = true;
        // The cleanup already settled this session as spent and rotated its nonce.
        rows[0].code_verifier = "cas-spent";
        rows[0].return_to = JSON.stringify({
          kind: "device_code",
          provider: "kimi-coding",
          deviceCode: "dc-sr",
          intervalSec: 5,
          nextPollAt: start,
          expiresAtMs: originalExpiryMs,
          terminalStatus: "spent",
        });
      }
      return baseRpc(name, args);
    },
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => {
      nowMs = start + 85_000;
      return Promise.resolve(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
    },
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-spent-recovery", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "invalid_state");
  const consumeCalls = rpcCalls.filter((c) => c.name === "consume_state_and_save_ai_oauth_credentials");
  assertEquals(consumeCalls.length, 1, "a spent session must never be reclaimed or saved again");
  assertEquals(rows.length, 0, "the spent session row is dropped by the cleanup");
});

Deno.test("Issue #675 round 19: the cleanup deletes a row that was claimed and released while it was settling", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-cleanup-race",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-cr",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  const deleteAttempts = { count: 0 };
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origDelete = builder.delete.bind(builder);
      return {
        ...builder,
        delete: () => rotatingDeleteBuilder(rows, origDelete(), 2, deleteAttempts),
      };
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name === "consume_state_and_save_ai_oauth_credentials") {
        return { data: null, error: { message: "vault unavailable" } };
      }
      return { data: null, error: null };
    },
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => {
      nowMs = start + 85_000;
      return Promise.resolve(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
    },
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-cleanup-race", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "exchange_failed");
  assertEquals(rows.length, 0, "the spent device code must not be left pollable");
});

Deno.test("Issue #675 round 19: a recovery marker left by a replacement is settled as spent, never as a retryable lease", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-recovery-marker",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-rm",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseRpc = admin.rpc.bind(admin);
  const baseFrom = admin.from.bind(admin);
  let markerCount = 0;
  let spentWrites = 0;
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        update: (patch: Record<string, unknown>) => {
          const inner = origUpdate(patch);
          if (typeof patch.return_to === "string" && patch.return_to.includes('"terminalStatus":"spent"')) {
            spentWrites += 1;
            if (spentWrites === 1) {
              // A concurrent rotation makes the first spent write miss its CAS, so
              // the reconciliation has to settle the recovery marker.
              rows[0].code_verifier = "cas-rotated";
              return fakeUpdateBuilder({ data: null, error: null });
            }
          }
          return inner;
        },
      };
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name === "consume_state_and_save_ai_oauth_credentials") {
        markerCount += 1;
        // A replacement wrote the recovery marker and exited (rotating its nonce).
        rows[0].code_verifier = `cas-marker-${markerCount}`;
        rows[0].return_to = JSON.stringify({
          kind: "device_code",
          provider: "kimi-coding",
          deviceCode: "dc-rm",
          intervalSec: 5,
          nextPollAt: start + 120_000,
          leaseUntilMs: start + 200_000,
          expiresAtMs: originalExpiryMs,
          terminalStatus: "expired",
        });
        return { data: false, error: null };
      }
      return baseRpc(name, args);
    },
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => {
      nowMs = start + 85_000;
      return Promise.resolve(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
    },
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-recovery-marker", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "invalid_state", "a revoked lease must not be reported as a retryable poll");
  assertEquals(rows.length, 1, "the settled row is dropped by the cleanup");
  const settled = JSON.parse(String(rows[0]?.return_to)) as { terminalStatus?: string };
  assertEquals(settled.terminalStatus, "spent", "the recovery marker must be settled as spent");
});

Deno.test("Issue #675 round 19: a read failure inside the credential recovery still spends the session before reporting", async () => {
  const start = 1_700_000_000_000;
  let nowMs = start;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-persist-read-error",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-pr",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  let selectCalls = 0;
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origSelect = builder.select.bind(builder);
      return {
        ...builder,
        select: (columns: string) => {
          selectCalls += 1;
          // The second read is the credential recovery's own re-read.
          if (selectCalls === 2) return fakeSelectBuilder({ data: null, error: { message: "db unavailable" } });
          return origSelect(columns);
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => {
      nowMs = start + 85_000;
      return Promise.resolve(Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
    },
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-persist-read-error", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "exchange_failed");
  assertEquals(rows.length, 0, "the cleanup must still run before the failure is reported");
});

Deno.test("Issue #675 round 19: an expiry after a successor took over opens recovery instead of revoking it", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-successor-expiry",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-sx",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const deps: LoginDeps = {
    admin: admin as never,
    now: () => start,
    fetch: () => {
      // A successor claimed our lease while the upstream call was in flight.
      rows[0].code_verifier = "cas-successor";
      rows[0].return_to = JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-sx",
        intervalSec: 5,
        nextPollAt: start + 120_000,
        leaseUntilMs: start + 200_000,
        expiresAtMs: originalExpiryMs,
      });
      return Promise.resolve(Response.json({ error: "expired_token" }));
    },
  };

  // The successor may hold already-issued credentials, so the session must enter
  // the bounded recovery window instead of being revoked.
  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-successor-expiry", "user-1");
  assertEquals(res, { status: "pending", intervalSec: 5 });
  assertEquals(rows.length, 1, "the successor's row must survive");
  const marked = JSON.parse(String(rows[0]?.return_to)) as { terminalStatus?: string };
  assertEquals(marked.terminalStatus, "expired", "the successor's row must not be revoked");
});

/** A delete builder that drops the row and reports a miss (a consumed row). */
function consumingDeleteBuilder(rows: Array<Record<string, unknown>>) {
  const builder = {
    eq: () => builder,
    gt: () => builder,
    lte: () => builder,
    like: () => builder,
    select: () => ({
      maybeSingle: async () => {
        rows.length = 0;
        return { data: null, error: null };
      },
    }),
    then: (resolve: (value: { error: null }) => void) => resolve({ error: null }),
  };
  return builder;
}

Deno.test("Issue #675 round 20: an elapsed recovery whose delete misses a consumed row is terminal, never an expiry", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-elapsed-consumed",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-terminal",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-ec",
        intervalSec: 5,
        nextPollAt: start - 1_000,
        // The recovery window already elapsed.
        leaseUntilMs: start - 1_000,
        expiresAtMs: originalExpiryMs,
        terminalStatus: "expired",
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      return {
        ...builder,
        // The credential save consumed the row right before the deadline.
        delete: () => consumingDeleteBuilder(rows),
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => start + 1_000,
    fetch: neverFetch(),
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-elapsed-consumed", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "invalid_state", "a consumed row must never be reported as an expiry");
});

Deno.test("Issue #675 round 20: an elapsed recovery reconciliation that misses a consumed row is terminal too", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-reconcile-consumed",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-rc",
        intervalSec: 5,
        // A predecessor worker's lease existed, so the recovery path applies.
        nextPollAt: start - 1_000,
        leaseUntilMs: start - 1_000,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      return {
        ...builder,
        delete: () => consumingDeleteBuilder(rows),
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => start + 1_000,
    fetch: () => {
      // The successor already reported the expiry and its recovery elapsed.
      rows[0].code_verifier = "cas-successor";
      rows[0].return_to = JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-rc",
        intervalSec: 5,
        nextPollAt: start - 1_000,
        leaseUntilMs: start - 1_000,
        expiresAtMs: originalExpiryMs,
        terminalStatus: "expired",
      });
      return Promise.resolve(Response.json({ error: "expired_token" }));
    },
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-reconcile-consumed", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "invalid_state", "a consumed row must never be reported as an expiry");
});

Deno.test("Issue #675 round 20: a spent successor row is never reopened by an expiry reconciliation", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-successor-spent",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-ss",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  let updateWrites = 0;
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        update: (patch: Record<string, unknown>) => {
          updateWrites += 1;
          return origUpdate(patch);
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => start,
    fetch: () => {
      // The successor already settled this session as spent.
      rows[0].code_verifier = "cas-successor";
      rows[0].return_to = JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-ss",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
        terminalStatus: "spent",
      });
      return Promise.resolve(Response.json({ error: "expired_token" }));
    },
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-successor-spent", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "invalid_state");
  assertEquals(updateWrites, 1, "only the poll's own lease claim may write: the spent row is never reopened");
});

Deno.test("Issue #675 round 20: an open recovery window of a successor is preserved, never extended", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-successor-recovery",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-sr",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  let updateWrites = 0;
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        update: (patch: Record<string, unknown>) => {
          updateWrites += 1;
          return origUpdate(patch);
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const recoveryUntilMs = start + 200_000;
  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => start,
    fetch: () => {
      // The successor opened a recovery window and is still working on it.
      rows[0].code_verifier = "cas-successor";
      rows[0].return_to = JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-sr",
        intervalSec: 5,
        nextPollAt: recoveryUntilMs,
        leaseUntilMs: recoveryUntilMs,
        expiresAtMs: originalExpiryMs,
        terminalStatus: "expired",
      });
      return Promise.resolve(Response.json({ error: "expired_token" }));
    },
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-successor-recovery", "user-1");
  assertEquals(res, { status: "pending", intervalSec: 5 });
  assertEquals(updateWrites, 1, "only the poll's own lease claim may write: the recovery deadline is not extended");
  const marker = JSON.parse(String(rows[0]?.return_to)) as { leaseUntilMs?: number };
  assertEquals(marker.leaseUntilMs, recoveryUntilMs);
});

Deno.test("Issue #675 round 21: an elapsed recovery row whose deadline is its own expiry settles instead of reporting a false expiry", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  // A recovery row carries its recovery deadline as its expires_at, so it expires
  // exactly when the recovery window closes.
  const recoveryUntilMs = start + 120_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-recovery-expired-row",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-recovery",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-r21",
        intervalSec: 5,
        nextPollAt: recoveryUntilMs,
        leaseUntilMs: recoveryUntilMs,
        expiresAtMs: originalExpiryMs,
        terminalStatus: "expired",
      }),
      expires_at: new Date(recoveryUntilMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      return {
        ...builder,
        // The credential save consumed the row before the elapsed delete ran.
        delete: () => consumingDeleteBuilder(rows),
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => recoveryUntilMs + 1_000,
    fetch: neverFetch(),
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-recovery-expired-row", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "invalid_state", "a consumed recovery row must never be reported as an expiry");
});

Deno.test("Issue #675 round 22: an inconsistent stored payload is rejected before any terminal handling", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const inconsistentRows = [
    {
      label: "spent",
      state: "dev-inconsistent-spent",
      returnTo: JSON.stringify({
        kind: "pkce",
        provider: "kimi-coding",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
        terminalStatus: "spent",
      }),
    },
    {
      label: "expired",
      state: "dev-inconsistent-expired",
      returnTo: JSON.stringify({
        kind: "device_code",
        provider: "anthropic",
        intervalSec: 5,
        nextPollAt: start + 120_000,
        leaseUntilMs: start + 120_000,
        expiresAtMs: originalExpiryMs,
        terminalStatus: "expired",
      }),
    },
  ];

  for (const fixture of inconsistentRows) {
    const { admin, rows } = fakeAdmin([
      {
        state: fixture.state,
        provider_code: "kimi-coding",
        scope_kind: "platform",
        user_id: "user-1",
        code_verifier: "cas-0",
        return_to: fixture.returnTo,
        expires_at: new Date(originalExpiryMs).toISOString(),
      },
    ]);

    let fetchCalls = 0;
    const deps: LoginDeps = {
      admin: admin as never,
      now: () => start + 1_000,
      fetch: () => {
        fetchCalls += 1;
        return Promise.resolve(Response.json({}));
      },
    };

    const err = await assertRejects(
      () => pollDeviceLogin(deps, "kimi-coding", fixture.state, "user-1"),
      AiOAuthError,
    );
    assertEquals(err.code, "invalid_state", `the ${fixture.label} payload must be rejected`);
    assertEquals(rows.length, 1, `the ${fixture.label} row must not be deleted`);
    assertEquals(fetchCalls, 0, `the ${fixture.label} payload must never reach the provider`);
  }
});

Deno.test("Issue #675 round 22: an ordinary expiry whose delete misses a consumed row is terminal, never an expiry", async () => {
  const start = 1_700_000_000_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-generic-expiry-consumed",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-ge",
        intervalSec: 5,
        nextPollAt: start - 1_000,
        expiresAtMs: start - 1_000,
      }),
      expires_at: new Date(start - 1_000).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      return {
        ...builder,
        // The credential save consumed the row before the expiry delete ran.
        delete: () => consumingDeleteBuilder(rows),
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => start + 1_000,
    fetch: neverFetch(),
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-generic-expiry-consumed", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "invalid_state", "a consumed row must never be reported as an expiry");
});

/**
 * A delete builder whose first attempt misses: another poll took the row over
 * and stored `successor` on it. Later attempts delete normally.
 */
function successorDeleteBuilder(
  rows: Array<Record<string, unknown>>,
  original: {
    eq: (column: string, value: unknown) => unknown;
    neq: (column: string, value: unknown) => unknown;
    gt: (column: string, value: unknown) => unknown;
    lte: (column: string, value: unknown) => unknown;
    like: (column: string, value: unknown) => unknown;
    select: (cols: string) => { maybeSingle: () => Promise<{ data: unknown; error: null }> };
    then: (resolve: (value: { error: null }) => void) => void;
  },
  successor: { code_verifier: string; return_to: string; expires_at: string },
  attempts: { count: number },
) {
  const builder = {
    eq: (column: string, value: unknown) => {
      original.eq(column, value);
      return builder;
    },
    neq: (column: string, value: unknown) => {
      original.neq(column, value);
      return builder;
    },
    gt: (column: string, value: unknown) => {
      original.gt(column, value);
      return builder;
    },
    lte: (column: string, value: unknown) => {
      original.lte(column, value);
      return builder;
    },
    like: (column: string, value: unknown) => {
      original.like(column, value);
      return builder;
    },
    select: (cols: string) => {
      if (attempts.count === 0) {
        attempts.count += 1;
        if (rows[0]) {
          rows[0].code_verifier = successor.code_verifier;
          rows[0].return_to = successor.return_to;
          rows[0].expires_at = successor.expires_at;
        }
        return { maybeSingle: async () => ({ data: null, error: null }) };
      }
      return original.select(cols);
    },
    then: (resolve: (value: { error: null }) => void) => {
      original.then(resolve);
    },
  };
  return builder;
}

/** An expired device session row whose payload is replaced by a successor. */
function expiredSessionRow(state: string, nowMs: number) {
  return {
    state,
    provider_code: "kimi-coding",
    scope_kind: "platform",
    user_id: "user-1",
    code_verifier: "cas-0",
    return_to: JSON.stringify({
      kind: "device_code",
      provider: "kimi-coding",
      deviceCode: "dc-su",
      intervalSec: 5,
      nextPollAt: nowMs - 2_000,
      expiresAtMs: nowMs - 3_000,
    }),
    expires_at: new Date(nowMs - 1_000).toISOString(),
  };
}

Deno.test("Issue #675 round 23: the expiry sweep never removes the poll's own row, so a crossed deadline still reports an expiry", async () => {
  const start = 1_700_000_000_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-sweep-race",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-sw",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: start + 1_000,
      }),
      expires_at: new Date(start + 1_000).toISOString(),
    },
  ]);

  let nowCalls = 0;
  const deps: LoginDeps = {
    admin: admin as never,
    now: () => {
      nowCalls += 1;
      // The clock crosses the row's deadline exactly during the global sweep.
      return nowCalls === 1 ? start : start + 2_000;
    },
    fetch: neverFetch(),
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-sweep-race", "user-1");
  assertEquals(res.status, "expired", "the sweep must not turn the expiry into an invalid state");
  assertEquals(rows.length, 0, "the expired session row is dropped");
});

Deno.test("Issue #675 round 23: an inconsistent successor payload on a CAS-miss re-read is rejected, never treated as a live poll", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 600_000;
  const { admin, rows } = fakeAdmin([expiredSessionRow("dev-inconsistent-successor", start)]);

  const baseFrom = admin.from.bind(admin);
  const deleteAttempts = { count: 0 };
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origDelete = builder.delete.bind(builder);
      return {
        ...builder,
        delete: () =>
          successorDeleteBuilder(rows, origDelete(), {
            code_verifier: "cas-successor",
            // An inconsistent payload with a live lease: it must not be read as
            // a live poll, and it must not be deleted either.
            return_to: JSON.stringify({
              kind: "device_code",
              provider: "anthropic",
              intervalSec: 5,
              nextPollAt: start + 200_000,
              leaseUntilMs: start + 200_000,
              expiresAtMs: originalExpiryMs,
            }),
            expires_at: new Date(start + 200_000).toISOString(),
          }, deleteAttempts),
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => start,
    fetch: neverFetch(),
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-inconsistent-successor", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "invalid_state", "an inconsistent payload must be rejected");
  assertEquals(rows.length, 1, "the inconsistent row must not be deleted");
});

Deno.test("Issue #675 round 23: the expiry reconciliation honours the successor's terminal markers", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 600_000;
  const recoveryUntilMs = start + 200_000;

  const successorPayload = (terminalStatus: "expired" | "spent", leaseUntilMs: number) =>
    JSON.stringify({
      kind: "device_code",
      provider: "kimi-coding",
      deviceCode: "dc-su",
      intervalSec: 5,
      nextPollAt: leaseUntilMs,
      leaseUntilMs,
      expiresAtMs: originalExpiryMs,
      terminalStatus,
    });

  const runCase = async (
    state: string,
    successor: { code_verifier: string; return_to: string; expires_at: string },
  ): Promise<{
    result?: DevicePollStatusResult;
    error?: AiOAuthError;
    rows: Array<Record<string, unknown>>;
  }> => {
    const { admin, rows } = fakeAdmin([expiredSessionRow(state, start)]);
    const baseFrom = admin.from.bind(admin);
    const deleteAttempts = { count: 0 };
    const patchedAdmin = {
      from: (table: string) => {
        const builder = baseFrom(table);
        const origDelete = builder.delete.bind(builder);
        return {
          ...builder,
          delete: () => successorDeleteBuilder(rows, origDelete(), successor, deleteAttempts),
        };
      },
      rpc: admin.rpc.bind(admin),
    };
    const deps: LoginDeps = {
      admin: patchedAdmin as never,
      now: () => start,
      fetch: neverFetch(),
    };
    try {
      const result = await pollDeviceLogin(deps, "kimi-coding", state, "user-1");
      return { result, rows };
    } catch (err) {
      return { error: err as AiOAuthError, rows };
    }
  };

  // A spent successor row is dropped and the session is terminal.
  const spent = await runCase("dev-successor-spent", {
    code_verifier: "cas-successor",
    return_to: successorPayload("spent", start - 1_000),
    expires_at: new Date(start - 1_000).toISOString(),
  });
  assertEquals(spent.error?.code, "invalid_state");
  assertEquals(spent.rows.length, 0, "the spent successor row is dropped");

  // An open recovery window keeps the outcome retryable, not poll_too_fast.
  const pending = await runCase("dev-successor-recovery", {
    code_verifier: "cas-successor",
    return_to: successorPayload("expired", recoveryUntilMs),
    // A real recovery row carries its recovery deadline as its expiry.
    expires_at: new Date(recoveryUntilMs).toISOString(),
  });
  assertEquals(pending.result, { status: "pending", intervalSec: 5 });

  // An elapsed recovery window is settled through the shared expiry handling.
  const expired = await runCase("dev-successor-elapsed", {
    code_verifier: "cas-successor",
    return_to: successorPayload("expired", start - 1_000),
    expires_at: new Date(start - 1_000).toISOString(),
  });
  assertEquals(expired.result?.status, "expired");
});

Deno.test("Issue #675 round 24: an unknown terminal marker is rejected before any destructive handling", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const unknownMarkerPayload = JSON.stringify({
    kind: "device_code",
    provider: "kimi-coding",
    deviceCode: "dc-uk",
    intervalSec: 5,
    nextPollAt: start,
    expiresAtMs: originalExpiryMs,
    terminalStatus: "paused_unknown",
  });

  // The marker is unknown on the row the poll reads.
  const read = fakeAdmin([
    {
      state: "dev-unknown-marker",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: unknownMarkerPayload,
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);
  const readDeps: LoginDeps = {
    admin: read.admin as never,
    now: () => start,
    fetch: neverFetch(),
  };
  const readErr = await assertRejects(
    () => pollDeviceLogin(readDeps, "kimi-coding", "dev-unknown-marker", "user-1"),
    AiOAuthError,
  );
  assertEquals(readErr.code, "invalid_state", "an unknown marker is a corrupted payload");
  assertEquals(read.rows.length, 1, "the unknown-marker row must not be deleted");

  // The marker is unknown on a CAS-miss re-read (a successor took the row).
  const reread = fakeAdmin([expiredSessionRow("dev-unknown-marker-reread", start)]);
  const baseFrom = reread.admin.from.bind(reread.admin);
  const deleteAttempts = { count: 0 };
  const rereadAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origDelete = builder.delete.bind(builder);
      return {
        ...builder,
        delete: () =>
          successorDeleteBuilder(reread.rows, origDelete(), {
            code_verifier: "cas-successor",
            return_to: unknownMarkerPayload,
            expires_at: new Date(start + 200_000).toISOString(),
          }, deleteAttempts),
      };
    },
    rpc: reread.admin.rpc.bind(reread.admin),
  };
  const rereadDeps: LoginDeps = {
    admin: rereadAdmin as never,
    now: () => start,
    fetch: neverFetch(),
  };
  const rereadErr = await assertRejects(
    () => pollDeviceLogin(rereadDeps, "kimi-coding", "dev-unknown-marker-reread", "user-1"),
    AiOAuthError,
  );
  assertEquals(rereadErr.code, "invalid_state", "an unknown marker on a re-read is rejected");
  assertEquals(reread.rows.length, 1, "the unknown-marker row must not be deleted");
});

Deno.test("Issue #675 round 24: an inconsistent successor in the upstream expiry branch is rejected, never classified or rewritten", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-upstream-inconsistent",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-ui",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const deps: LoginDeps = {
    admin: admin as never,
    now: () => start,
    fetch: () => {
      // A successor claimed the row with an inconsistent payload.
      rows[0].code_verifier = "cas-successor";
      rows[0].return_to = JSON.stringify({
        kind: "device_code",
        provider: "anthropic",
        intervalSec: 5,
        nextPollAt: start + 200_000,
        leaseUntilMs: start + 200_000,
        expiresAtMs: originalExpiryMs,
      });
      rows[0].expires_at = new Date(start + 200_000).toISOString();
      return Promise.resolve(Response.json({ error: "expired_token" }));
    },
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-upstream-inconsistent", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "invalid_state", "an inconsistent successor is rejected");
  assertEquals(rows.length, 1, "the inconsistent row must not be classified or rewritten");
  const untouched = JSON.parse(String(rows[0]?.return_to)) as { provider?: string };
  assertEquals(untouched.provider, "anthropic", "the inconsistent payload is left untouched");
});

Deno.test("Issue #675 round 24: a recovery deadline that elapses during the re-read settles instead of staying pending", async () => {
  const start = 1_700_000_000_000;
  const recoveryUntilMs = start + 1_000;
  const { admin, rows } = fakeAdmin([expiredSessionRow("dev-recovery-clock", start)]);

  const baseFrom = admin.from.bind(admin);
  const deleteAttempts = { count: 0 };
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origDelete = builder.delete.bind(builder);
      return {
        ...builder,
        delete: () =>
          successorDeleteBuilder(rows, origDelete(), {
            code_verifier: "cas-successor",
            return_to: JSON.stringify({
              kind: "device_code",
              provider: "kimi-coding",
              deviceCode: "dc-rk",
              intervalSec: 5,
              nextPollAt: recoveryUntilMs,
              leaseUntilMs: recoveryUntilMs,
              expiresAtMs: recoveryUntilMs,
              terminalStatus: "expired",
            }),
            expires_at: new Date(recoveryUntilMs).toISOString(),
          }, deleteAttempts),
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  let nowCalls = 0;
  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => {
      nowCalls += 1;
      // The clock crosses the recovery deadline while the delete and the re-read run.
      return nowCalls === 1 ? start : recoveryUntilMs + 1_000;
    },
    fetch: neverFetch(),
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-recovery-clock", "user-1");
  assertEquals(res.status, "expired", "an elapsed recovery window must not stay pending");
  assertEquals(rows.length, 0, "the elapsed recovery row is dropped");
});

Deno.test("Issue #675 round 24: a recovery window whose row expired settles instead of staying pending", async () => {
  const start = 1_700_000_000_000;
  const recoveryUntilMs = start + 200_000;
  const { admin, rows } = fakeAdmin([expiredSessionRow("dev-recovery-row-expired", start)]);

  const baseFrom = admin.from.bind(admin);
  const deleteAttempts = { count: 0 };
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origDelete = builder.delete.bind(builder);
      return {
        ...builder,
        delete: () =>
          successorDeleteBuilder(rows, origDelete(), {
            code_verifier: "cas-successor",
            return_to: JSON.stringify({
              kind: "device_code",
              provider: "kimi-coding",
              deviceCode: "dc-re",
              intervalSec: 5,
              nextPollAt: recoveryUntilMs,
              leaseUntilMs: recoveryUntilMs,
              expiresAtMs: recoveryUntilMs,
              terminalStatus: "expired",
            }),
            // The marker window is open, but the row's own expiry already elapsed:
            // the SQL consume RPC would refuse the save anyway.
            expires_at: new Date(start - 1_000).toISOString(),
          }, deleteAttempts),
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => start,
    fetch: neverFetch(),
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-recovery-row-expired", "user-1");
  assertEquals(res.status, "expired", "an expired row cannot stay pending");
  assertEquals(rows.length, 0, "the expired recovery row is dropped");
});

Deno.test("Issue #675 round 25: a recovery successor keeps its own deadlines instead of the predecessor's expiry", async () => {
  const start = 1_700_000_000_000;
  const recoveryUntilMs = start + 200_000;
  // The row starts as an elapsed recovery marker.
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-recovery-successor",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-elapsed",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dev-rs",
        intervalSec: 5,
        nextPollAt: start - 1_000,
        leaseUntilMs: start - 1_000,
        expiresAtMs: start - 1_000,
        terminalStatus: "expired",
      }),
      expires_at: new Date(start - 1_000).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  let deleteAttempts = 0;
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origDelete = builder.delete.bind(builder);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        delete: () => {
          const inner = origDelete();
          const origSelect = inner.select.bind(inner);
          const builder2 = {
            eq: (c: string, v: unknown) => { inner.eq(c, v); return builder2; },
            neq: (c: string, v: unknown) => { inner.neq(c, v); return builder2; },
            gt: (c: string, v: unknown) => { inner.gt(c, v); return builder2; },
            lte: (c: string, v: unknown) => { inner.lte(c, v); return builder2; },
            like: (c: string, v: unknown) => { inner.like(c, v); return builder2; },
            select: (cols: string) => {
              deleteAttempts += 1;
              if (deleteAttempts === 1) {
                // A predecessor row (expired, no marker) owns the row now.
                if (rows[0]) {
                  rows[0].code_verifier = "cas-predecessor";
                  rows[0].return_to = JSON.stringify({
                    kind: "device_code",
                    provider: "kimi-coding",
                    deviceCode: "dev-rs",
                    intervalSec: 5,
                    nextPollAt: start - 1_000,
                    expiresAtMs: start - 1_000,
                  });
                }
                return { maybeSingle: async () => ({ data: null, error: null }) };
              }
              return origSelect(cols);
            },
            then: (resolve: (value: { error: null }) => void) => resolve({ error: null }),
          };
          return builder2;
        },
        update: (patch: Record<string, unknown>) => {
          const inner = origUpdate(patch);
          if (typeof patch.return_to === "string" && patch.return_to.includes("terminalStatus")) {
            // The marker write loses its CAS: a successor already owns the row
            // with its own OPEN recovery window.
            if (rows[0]) {
              rows[0].code_verifier = "cas-successor";
              rows[0].return_to = JSON.stringify({
                kind: "device_code",
                provider: "kimi-coding",
                deviceCode: "dev-rs",
                intervalSec: 5,
                nextPollAt: recoveryUntilMs,
                leaseUntilMs: recoveryUntilMs,
                expiresAtMs: recoveryUntilMs,
                terminalStatus: "expired",
              });
              rows[0].expires_at = new Date(recoveryUntilMs).toISOString();
            }
            return fakeUpdateBuilder({ data: null, error: null });
          }
          return inner;
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => start,
    fetch: neverFetch(),
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-recovery-successor", "user-1");
  assertEquals(res, { status: "pending", intervalSec: 5 });
  assertEquals(rows.length, 1, "the successor row must survive");
  assertEquals(rows[0]?.code_verifier, "cas-successor", "the successor row must not be deleted");
});

Deno.test("Issue #675 round 25: an upstream successor with an elapsed row expiry is settled, not left pending", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const recoveryUntilMs = start + 200_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-upstream-expired-row",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-ue",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  const deleteAttempts = { count: 0 };
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origDelete = builder.delete.bind(builder);
      return {
        ...builder,
        delete: () =>
          successorDeleteBuilder(rows, origDelete(), {
            code_verifier: "cas-successor",
            return_to: JSON.stringify({
              kind: "device_code",
              provider: "kimi-coding",
              deviceCode: "dc-ue",
              intervalSec: 5,
              nextPollAt: recoveryUntilMs,
              leaseUntilMs: recoveryUntilMs,
              expiresAtMs: recoveryUntilMs,
              terminalStatus: "expired",
            }),
            // The marker window is open, but the row's own expiry elapsed.
            expires_at: new Date(start - 1_000).toISOString(),
          }, deleteAttempts),
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => start,
    fetch: () => Promise.resolve(Response.json({ error: "expired_token" })),
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-upstream-expired-row", "user-1");
  assertEquals(res.status, "expired", "an expired successor row cannot stay pending");
  assertEquals(rows.length, 0, "the expired successor row is dropped");
});

Deno.test("Issue #675 round 25: a recovery deadline that elapses during the marker write settles the row strictly", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-marker-clock",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-mc",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  const deleteAttempts = { count: 0 };
  let nowMs = start;
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origDelete = builder.delete.bind(builder);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        delete: () =>
          successorDeleteBuilder(rows, origDelete(), {
            code_verifier: "cas-predecessor",
            return_to: JSON.stringify({
              kind: "device_code",
              provider: "kimi-coding",
              deviceCode: "dc-mc",
              intervalSec: 5,
              nextPollAt: start - 1_000,
              expiresAtMs: start - 1_000,
            }),
            expires_at: new Date(start - 1_000).toISOString(),
          }, deleteAttempts),
        update: (patch: Record<string, unknown>) => {
          const inner = origUpdate(patch);
          if (typeof patch.return_to === "string" && patch.return_to.includes("terminalStatus")) {
            // The clock crosses the recovery deadline while the marker is written.
            nowMs = start + 200_000;
          }
          return inner;
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => Promise.resolve(Response.json({ error: "expired_token" })),
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-marker-clock", "user-1");
  assertEquals(res.status, "expired", "an elapsed recovery deadline must not stay pending");
  assertEquals(rows.length, 0, "the elapsed recovery row is dropped");
});

Deno.test("Issue #675 round 26: a stale marker write never shortens a live successor's recovery window", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const successorLeaseUntilMs = start + 400_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-stale-marker",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-sm",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  let deleteAttempts = 0;
  let markerWrites = 0;
  let nowMs = start;
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origDelete = builder.delete.bind(builder);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        delete: () => {
          const inner = origDelete();
          const origSelect = inner.select.bind(inner);
          const builder2 = {
            eq: (c: string, v: unknown) => { inner.eq(c, v); return builder2; },
            neq: (c: string, v: unknown) => { inner.neq(c, v); return builder2; },
            gt: (c: string, v: unknown) => { inner.gt(c, v); return builder2; },
            lte: (c: string, v: unknown) => { inner.lte(c, v); return builder2; },
            like: (c: string, v: unknown) => { inner.like(c, v); return builder2; },
            select: (cols: string) => {
              deleteAttempts += 1;
              if (deleteAttempts === 1) {
                // A successor owns the row with a LONGER live lease.
                if (rows[0]) {
                  rows[0].code_verifier = "cas-successor";
                  rows[0].return_to = JSON.stringify({
                    kind: "device_code",
                    provider: "kimi-coding",
                    deviceCode: "dc-sm",
                    intervalSec: 5,
                    nextPollAt: successorLeaseUntilMs,
                    leaseUntilMs: successorLeaseUntilMs,
                    expiresAtMs: successorLeaseUntilMs,
                  });
                  rows[0].expires_at = new Date(successorLeaseUntilMs).toISOString();
                }
                return { maybeSingle: async () => ({ data: null, error: null }) };
              }
              return origSelect(cols);
            },
            then: (resolve: (value: { error: null }) => void) => resolve({ error: null }),
          };
          return builder2;
        },
        update: (patch: Record<string, unknown>) => {
          const inner = origUpdate(patch);
          if (typeof patch.return_to === "string" && patch.return_to.includes("terminalStatus")) {
            markerWrites += 1;
            if (markerWrites === 1) {
              // The first marker write loses its CAS, and the clock moves past the
              // initial recovery deadline while it was in flight.
              nowMs = start + 200_000;
              return fakeUpdateBuilder({ data: null, error: null });
            }
          }
          return inner;
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: () => Promise.resolve(Response.json({ error: "expired_token" })),
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-stale-marker", "user-1");
  assertEquals(res, { status: "pending", intervalSec: 5 }, "the successor's live lease must stay open");
  assertEquals(rows.length, 1, "the successor row must survive");
  const marker = JSON.parse(String(rows[0]?.return_to)) as { leaseUntilMs?: number };
  assert(
    (marker.leaseUntilMs ?? 0) >= successorLeaseUntilMs,
    "the marker must never shorten the successor's recovery window",
  );
  assert(
    new Date(String(rows[0]?.expires_at ?? "")).getTime() >= successorLeaseUntilMs,
    "the persisted row expiry must reach the successor's recovery window too",
  );
});
Deno.test("Issue #675 round 26: the final reconciliation round deletes the elapsed marker it installed", async () => {
  const start = 1_700_000_000_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-final-round",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-elapsed",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-fr",
        intervalSec: 5,
        nextPollAt: start - 1_000,
        leaseUntilMs: start - 1_000,
        expiresAtMs: start - 1_000,
        terminalStatus: "expired",
      }),
      expires_at: new Date(start - 1_000).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  let deleteAttempts = 0;
  let markerWrites = 0;
  let nowMs = start;
  const installPayload = (codeVerifier: string, terminal: boolean) => {
    if (!rows[0]) return;
    rows[0].code_verifier = codeVerifier;
    rows[0].return_to = JSON.stringify({
      kind: "device_code",
      provider: "kimi-coding",
      deviceCode: "dc-fr",
      intervalSec: 5,
      nextPollAt: start - 1_000,
      ...(terminal ? { leaseUntilMs: start - 1_000, terminalStatus: "expired" } : {}),
      expiresAtMs: start - 1_000,
    });
  };
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origDelete = builder.delete.bind(builder);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        delete: () => {
          const inner = origDelete();
          const origSelect = inner.select.bind(inner);
          const builder2 = {
            eq: (c: string, v: unknown) => { inner.eq(c, v); return builder2; },
            neq: (c: string, v: unknown) => { inner.neq(c, v); return builder2; },
            gt: (c: string, v: unknown) => { inner.gt(c, v); return builder2; },
            lte: (c: string, v: unknown) => { inner.lte(c, v); return builder2; },
            like: (c: string, v: unknown) => { inner.like(c, v); return builder2; },
            select: (cols: string) => {
              deleteAttempts += 1;
              if (deleteAttempts <= 2) {
                // A terminal successor owns the row: the reconciliation keeps
                // finding an elapsed recovery marker.
                installPayload("cas-terminal", true);
                return { maybeSingle: async () => ({ data: null, error: null }) };
              }
              if (deleteAttempts === 3) {
                // The final round: a plain successor row, so the marker write runs.
                installPayload("cas-plain", false);
                return { maybeSingle: async () => ({ data: null, error: null }) };
              }
              return origSelect(cols);
            },
            then: (resolve: (value: { error: null }) => void) => resolve({ error: null }),
          };
          return builder2;
        },
        update: (patch: Record<string, unknown>) => {
          const inner = origUpdate(patch);
          if (typeof patch.return_to === "string" && patch.return_to.includes("terminalStatus")) {
            markerWrites += 1;
            if (markerWrites <= 2) {
              // The first two marker writes lose their CAS.
              return fakeUpdateBuilder({ data: null, error: null });
            }
            // The third (final) write lands, and the clock crosses the recovery
            // deadline while it is in flight.
            nowMs = start + 200_000;
          }
          return inner;
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: neverFetch(),
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-final-round", "user-1");
  assertEquals(res.status, "expired", "the elapsed marker must be settled, not reported as a failure");
  assertEquals(rows.length, 0, "the elapsed marker row is dropped");
});

/**
 * A delete builder whose first `missCount` attempts miss and let the caller
 * install a successor row; later attempts delete normally.
 */
function scriptedDeleteBuilder(
  rows: Array<Record<string, unknown>>,
  original: {
    eq: (column: string, value: unknown) => unknown;
    neq: (column: string, value: unknown) => unknown;
    gt: (column: string, value: unknown) => unknown;
    lte: (column: string, value: unknown) => unknown;
    like: (column: string, value: unknown) => unknown;
    select: (cols: string) => { maybeSingle: () => Promise<{ data: unknown; error: null }> };
    then: (resolve: (value: { error: null }) => void) => void;
  },
  onMiss: (attempt: number) => void,
  missCount: number,
  attempts: { count: number },
) {
  const builder = {
    eq: (column: string, value: unknown) => { original.eq(column, value); return builder; },
    neq: (column: string, value: unknown) => { original.neq(column, value); return builder; },
    gt: (column: string, value: unknown) => { original.gt(column, value); return builder; },
    lte: (column: string, value: unknown) => { original.lte(column, value); return builder; },
    like: (column: string, value: unknown) => { original.like(column, value); return builder; },
    select: (cols: string) => {
      attempts.count += 1;
      if (attempts.count <= missCount) {
        onMiss(attempts.count);
        return { maybeSingle: async () => ({ data: null, error: null }) };
      }
      return original.select(cols);
    },
    then: (resolve: (value: { error: null }) => void) => { original.then(resolve); },
  };
  return builder;
}

/** Installs a successor row with the given payload and expiry. */
function installSuccessor(
  rows: Array<Record<string, unknown>>,
  codeVerifier: string,
  returnTo: string,
  expiresAtMs: number,
): void {
  if (!rows[0]) return;
  rows[0].code_verifier = codeVerifier;
  rows[0].return_to = returnTo;
  rows[0].expires_at = new Date(expiresAtMs).toISOString();
}

Deno.test("Issue #675 round 27: the recovery floor starts from the successor the caller already knows", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const successorLeaseUntilMs = start + 400_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-floor-init",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-fi",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  const deleteAttempts = { count: 0 };
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origDelete = builder.delete.bind(builder);
      return {
        ...builder,
        delete: () =>
          scriptedDeleteBuilder(rows, origDelete(), () => {
            // A successor holds a live lease LONGER than now + 120s.
            installSuccessor(
              rows,
              "cas-successor",
              JSON.stringify({
                kind: "device_code",
                provider: "kimi-coding",
                deviceCode: "dc-fi",
                intervalSec: 5,
                nextPollAt: successorLeaseUntilMs,
                leaseUntilMs: successorLeaseUntilMs,
                expiresAtMs: successorLeaseUntilMs,
              }),
              successorLeaseUntilMs,
            );
          }, 1, deleteAttempts),
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => start,
    fetch: () => Promise.resolve(Response.json({ error: "expired_token" })),
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-floor-init", "user-1");
  assertEquals(res, { status: "pending", intervalSec: 5 });
  assertEquals(rows.length, 1, "the successor row must survive");
  const marker = JSON.parse(String(rows[0]?.return_to)) as { leaseUntilMs?: number };
  assert(
    (marker.leaseUntilMs ?? 0) >= successorLeaseUntilMs,
    "the successor's longer live lease must be preserved",
  );
  assert(
    new Date(String(rows[0]?.expires_at ?? "")).getTime() >= successorLeaseUntilMs,
    "the persisted row expiry must reach the successor's recovery window too",
  );
});

Deno.test("Issue #675 round 27: a session expiry never extends the credential recovery lease", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const successorLeaseUntilMs = start + 80_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-floor-bounded",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-fb",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  let markerWrites = 0;
  const deleteAttempts = { count: 0 };
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origDelete = builder.delete.bind(builder);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        delete: () =>
          scriptedDeleteBuilder(rows, origDelete(), () => {
            // A successor with a SHORT work lease but a long session expiry.
            installSuccessor(
              rows,
              "cas-successor",
              JSON.stringify({
                kind: "device_code",
                provider: "kimi-coding",
                deviceCode: "dc-fb",
                intervalSec: 5,
                nextPollAt: successorLeaseUntilMs,
                leaseUntilMs: successorLeaseUntilMs,
                expiresAtMs: originalExpiryMs,
              }),
              originalExpiryMs,
            );
          }, 1, deleteAttempts),
        update: (patch: Record<string, unknown>) => {
          const inner = origUpdate(patch);
          if (typeof patch.return_to === "string" && patch.return_to.includes("terminalStatus")) {
            markerWrites += 1;
            if (markerWrites === 1) {
              // The first marker write loses its CAS, so the retry recomputes the floor.
              return fakeUpdateBuilder({ data: null, error: null });
            }
          }
          return inner;
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => start,
    fetch: () => Promise.resolve(Response.json({ error: "expired_token" })),
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-floor-bounded", "user-1");
  assertEquals(res, { status: "pending", intervalSec: 5 });
  const marker = JSON.parse(String(rows[0]?.return_to)) as { leaseUntilMs?: number };
  assert(
    (marker.leaseUntilMs ?? 0) <= start + 120_000,
    "the recovery lease must stay bounded to the recovery window, not the session lifetime",
  );
  const rowExpiresAtMs = new Date(String(rows[0]?.expires_at ?? "")).getTime();
  assert(
    rowExpiresAtMs <= start + 120_000,
    "the written row expiry must stay bounded to the recovery window",
  );
});

Deno.test("Issue #675 round 27: the final reconciliation reports a consumed row as terminal", async () => {
  const start = 1_700_000_000_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-final-consumed",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-elapsed",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-fc",
        intervalSec: 5,
        nextPollAt: start - 1_000,
        leaseUntilMs: start - 1_000,
        expiresAtMs: start - 1_000,
        terminalStatus: "expired",
      }),
      expires_at: new Date(start - 1_000).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  let markerWrites = 0;
  const deleteAttempts = { count: 0 };
  let nowMs = start;
  const elapsedMarker = () => JSON.stringify({
    kind: "device_code",
    provider: "kimi-coding",
    deviceCode: "dc-fc",
    intervalSec: 5,
    nextPollAt: start - 1_000,
    leaseUntilMs: start - 1_000,
    expiresAtMs: start - 1_000,
    terminalStatus: "expired",
  });
  const plainSuccessor = () => JSON.stringify({
    kind: "device_code",
    provider: "kimi-coding",
    deviceCode: "dc-fc",
    intervalSec: 5,
    nextPollAt: start - 1_000,
    expiresAtMs: start - 1_000,
  });
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origDelete = builder.delete.bind(builder);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        delete: () =>
          scriptedDeleteBuilder(rows, origDelete(), (attempt) => {

            if (attempt <= 2) {
              installSuccessor(rows, "cas-terminal", elapsedMarker(), start - 1_000);
              return;
            }
            if (attempt === 3) {
              installSuccessor(rows, "cas-plain", plainSuccessor(), start - 1_000);
              return;
            }
            // The post-mark delete misses because the row was consumed.

            rows.length = 0;
          }, 4, deleteAttempts),
        update: (patch: Record<string, unknown>) => {
          const inner = origUpdate(patch);
          if (typeof patch.return_to === "string" && patch.return_to.includes("terminalStatus")) {
            markerWrites += 1;
            if (markerWrites <= 2) {
              return fakeUpdateBuilder({ data: null, error: null });
            }
            nowMs = start + 200_000;
          }
          return inner;
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: neverFetch(),
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-final-consumed", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "invalid_state", "a consumed row is terminal, not a storage failure");
});

Deno.test("Issue #675 round 27: the final reconciliation keeps a live successor retryable", async () => {
  const start = 1_700_000_000_000;
  // Still in the future when the reconciliation runs (the clock moved to
  // start + 200_000 while the marker was written).
  const recoveryUntilMs = start + 400_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-final-live",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-elapsed",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-fl",
        intervalSec: 5,
        nextPollAt: start - 1_000,
        leaseUntilMs: start - 1_000,
        expiresAtMs: start - 1_000,
        terminalStatus: "expired",
      }),
      expires_at: new Date(start - 1_000).toISOString(),
    },
  ]);

  const baseFrom = admin.from.bind(admin);
  let markerWrites = 0;
  const deleteAttempts = { count: 0 };
  let nowMs = start;
  const elapsedMarker = () => JSON.stringify({
    kind: "device_code",
    provider: "kimi-coding",
    deviceCode: "dc-fl",
    intervalSec: 5,
    nextPollAt: start - 1_000,
    leaseUntilMs: start - 1_000,
    expiresAtMs: start - 1_000,
    terminalStatus: "expired",
  });
  const plainSuccessor = () => JSON.stringify({
    kind: "device_code",
    provider: "kimi-coding",
    deviceCode: "dc-fl",
    intervalSec: 5,
    nextPollAt: start - 1_000,
    expiresAtMs: start - 1_000,
  });
  const openRecovery = () => JSON.stringify({
    kind: "device_code",
    provider: "kimi-coding",
    deviceCode: "dc-fl",
    intervalSec: 5,
    nextPollAt: recoveryUntilMs,
    leaseUntilMs: recoveryUntilMs,
    expiresAtMs: recoveryUntilMs,
    terminalStatus: "expired",
  });
  const patchedAdmin = {
    from: (table: string) => {
      const builder = baseFrom(table);
      const origDelete = builder.delete.bind(builder);
      const origUpdate = builder.update.bind(builder);
      return {
        ...builder,
        delete: () =>
          scriptedDeleteBuilder(rows, origDelete(), (attempt) => {

            if (attempt <= 2) {
              installSuccessor(rows, "cas-terminal", elapsedMarker(), start - 1_000);
              return;
            }
            if (attempt === 3) {
              installSuccessor(rows, "cas-plain", plainSuccessor(), start - 1_000);
              return;
            }
            // The post-mark delete misses: a successor opened a live recovery.
            installSuccessor(rows, "cas-live", openRecovery(), recoveryUntilMs);
          }, 4, deleteAttempts),
        update: (patch: Record<string, unknown>) => {
          const inner = origUpdate(patch);
          if (typeof patch.return_to === "string" && patch.return_to.includes("terminalStatus")) {
            markerWrites += 1;
            if (markerWrites <= 2) {
              return fakeUpdateBuilder({ data: null, error: null });
            }
            nowMs = start + 200_000;
          }
          return inner;
        },
      };
    },
    rpc: admin.rpc.bind(admin),
  };

  const deps: LoginDeps = {
    admin: patchedAdmin as never,
    now: () => nowMs,
    fetch: neverFetch(),
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-final-live", "user-1");
  assertEquals(res, { status: "pending", intervalSec: 5 }, "a live successor recovery stays retryable");
});

Deno.test("Issue #685: the consume RPC purges an expired session row and keeps a row whose work lease alone expired", async () => {
  const nowMs = 1_700_000_000_000;
  const expiredIso = new Date(nowMs - 1_000).toISOString();
  const liveIso = new Date(nowMs + 60_000).toISOString();
  const { admin, rows } = fakeAdmin([
    {
      state: "aoasc-expired-session",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-expired",
      return_to: JSON.stringify({ kind: "device_code" }),
      expires_at: expiredIso,
    },
    {
      state: "aoasc-expired-lease",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-lease",
      return_to: JSON.stringify({ kind: "device_code", leaseUntilMs: nowMs - 1_000 }),
      expires_at: liveIso,
    },
  ]);

  const consume = (state: string, codeVerifier: string) =>
    admin.rpc("consume_state_and_save_ai_oauth_credentials", {
      p_state: state,
      p_oauth_provider: "kimi-coding",
      p_provider_code: "kimi",
      p_user: "user-1",
      p_expected_return_to: null,
      p_expected_code_verifier: codeVerifier,
      p_credentials: { access: "a" },
      p_account_label: null,
      p_expires_at: liveIso,
      p_now: new Date(nowMs).toISOString(),
    });

  // The session expired: the RPC purges the row and refuses, exactly like the
  // SQL does under its row lock.
  const expired = await consume("aoasc-expired-session", "cas-expired");
  assertEquals(expired.data, false, "an expired session is refused");
  assertEquals(
    rows.some((r) => r.state === "aoasc-expired-session"),
    false,
    "the expired session row must be purged, not left behind",
  );

  // Only the WORK lease expired: the session is still valid, so the row stays
  // for the retry that refreshes the lease.
  const leaseExpired = await consume("aoasc-expired-lease", "cas-lease");
  assertEquals(leaseExpired.data, false, "an expired work lease is refused");
  assertEquals(
    rows.some((r) => r.state === "aoasc-expired-lease"),
    true,
    "a still-valid session row must survive an expired work lease",
  );
});

Deno.test("Issue #685: a deadline reached while a predecessor holds credentials opens the recovery instead of deleting the row", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 1_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-predecessor-deadline",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-pd",
        intervalSec: 5,
        nextPollAt: start,
        // A predecessor worker held this row's lease and released it: the
        // latch says it may still be storing credentials it already received.
        leaseUntilMs: start - 1_000,
        hadExpiredLease: true,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(start + 60_000).toISOString(),
    },
  ]);

  let nowCalls = 0;
  let upstreamFetches = 0;
  const deps: LoginDeps = {
    admin: admin as never,
    // The clock crosses the original deadline while the CAS claim is in flight.
    now: () => {
      nowCalls += 1;
      return nowCalls <= 3 ? start + 500 : start + 2_000;
    },
    fetch: () => {
      upstreamFetches += 1;
      return Promise.resolve(Response.json({ error: "authorization_pending" }));
    },
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-predecessor-deadline", "user-1");
  assertEquals(res, { status: "pending", intervalSec: 5 }, "the outcome is not final while the recovery is open");
  assertEquals(upstreamFetches, 0, "the deadline stops new upstream work");
  assertEquals(rows.length, 1, "the row must survive for the predecessor's credential save");
  const marked = JSON.parse(String(rows[0]?.return_to)) as {
    terminalStatus?: string;
    leaseUntilMs?: number;
  };
  assertEquals(marked.terminalStatus, "expired");
  assert(
    (marked.leaseUntilMs ?? 0) > start + 2_000,
    "the bounded recovery window must be open",
  );
});

Deno.test("Issue #685: a long provider interval with a slow CAS cannot start a poll without the work-lease margin", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const originalExpiry = new Date(originalExpiryMs).toISOString();
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-long-interval",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-li",
        // A provider that hands out a five minute polling interval.
        intervalSec: 300,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: originalExpiry,
    },
  ]);

  let nowCalls = 0;
  let upstreamFetches = 0;
  const deps: LoginDeps = {
    admin: admin as never,
    // The CAS claim stalls for 50 seconds.
    now: () => {
      nowCalls += 1;
      return nowCalls <= 3 ? start : start + 50_000;
    },
    fetch: () => {
      upstreamFetches += 1;
      return Promise.resolve(Response.json({ error: "authorization_pending" }));
    },
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-long-interval", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "poll_too_fast");
  assertEquals(upstreamFetches, 0, "the poll must not start without the work-lease margin");
  assertEquals(rows.length, 1, "the session row survives the refused poll");
  assertEquals(rows[0]?.expires_at, originalExpiry, "the released lease restores the session expiry");
});

Deno.test("Issue #685 round 29: the work lease must also cover the credential save behind the upstream request", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 10 * 60_000;
  const originalExpiry = new Date(originalExpiryMs).toISOString();
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-save-margin",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-sm",
        // A provider that hands out a five minute polling interval.
        intervalSec: 300,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: originalExpiry,
    },
  ]);

  let nowCalls = 0;
  let upstreamFetches = 0;
  const deps: LoginDeps = {
    admin: admin as never,
    // The CAS claim stalls for 39 seconds: the work lease keeps 41 seconds,
    // which covers the upstream request (40s) but NOT the save behind it.
    now: () => {
      nowCalls += 1;
      return nowCalls <= 3 ? start : start + 39_000;
    },
    fetch: () => {
      upstreamFetches += 1;
      return Promise.resolve(Response.json({ error: "authorization_pending" }));
    },
  };

  const err = await assertRejects(
    () => pollDeviceLogin(deps, "kimi-coding", "dev-save-margin", "user-1"),
    AiOAuthError,
  );
  assertEquals(err.code, "poll_too_fast");
  assertEquals(
    upstreamFetches,
    0,
    "a poll that cannot save its credentials must never reach the provider",
  );
  assertEquals(rows.length, 1, "the session row survives the refused poll");
  assertEquals(rows[0]?.expires_at, originalExpiry, "the released lease restores the session expiry");
});

Deno.test("Issue #685: a local cooldown exhaustion settles the session without opening a recovery window", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-local-cooldown",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-lc",
        intervalSec: 5,
        nextPollAt: start,
        // NO predecessor ever held this row's lease, so nobody can hold
        // credentials for it - the provider never reported the device code as
        // spent either.
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const deps: LoginDeps = {
    admin: admin as never,
    now: () => start,
    fetch: () => Promise.resolve(Response.json({ error: "slow_down", interval: 600 }, { status: 400 })),
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-local-cooldown", "user-1");
  assertEquals(res.status, "expired");
  assertEquals(
    rows.length,
    0,
    "a local cooldown exhaustion settles the session: no recovery window is opened",
  );
});

Deno.test("Issue #685 round 29: a local cooldown exhaustion keeps a predecessor's recovery state", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 60_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-local-cooldown-predecessor",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-lcp",
        intervalSec: 5,
        nextPollAt: start,
        // A predecessor worker held this row's lease and released it: it may
        // still be storing credentials it already received for this
        // single-use device code.
        leaseUntilMs: start - 1_000,
        hadExpiredLease: true,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const deps: LoginDeps = {
    admin: admin as never,
    now: () => start,
    fetch: () => Promise.resolve(Response.json({ error: "slow_down", interval: 600 }, { status: 400 })),
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-local-cooldown-predecessor", "user-1");
  assertEquals(
    res,
    { status: "pending", intervalSec: 5 },
    "the outcome is not final while the predecessor may still store credentials",
  );
  assertEquals(
    rows.length,
    1,
    "the row must survive: the predecessor's credential save needs it",
  );
  const marked = JSON.parse(String(rows[0]?.return_to)) as {
    terminalStatus?: string;
    leaseUntilMs?: number;
  };
  assertEquals(marked.terminalStatus, "expired");
  assert(
    (marked.leaseUntilMs ?? 0) > start,
    "the bounded recovery window must be open for the predecessor",
  );
});

Deno.test("Issue #685: a local cooldown exhaustion preserves an already open recovery window", async () => {
  const start = 1_700_000_000_000;
  const originalExpiryMs = start + 60_000;
  const recoveryUntilMs = start + 120_000;
  const { admin, rows } = fakeAdmin([
    {
      state: "dev-local-cooldown-open",
      provider_code: "kimi-coding",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "cas-0",
      return_to: JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-lco",
        intervalSec: 5,
        nextPollAt: start,
        expiresAtMs: originalExpiryMs,
      }),
      expires_at: new Date(originalExpiryMs).toISOString(),
    },
  ]);

  const deps: LoginDeps = {
    admin: admin as never,
    now: () => start,
    fetch: () => {
      // While the upstream call is in flight, another worker opened a
      // recovery window for this session.
      rows[0].code_verifier = "cas-successor";
      rows[0].expires_at = new Date(recoveryUntilMs).toISOString();
      rows[0].return_to = JSON.stringify({
        kind: "device_code",
        provider: "kimi-coding",
        deviceCode: "dc-lco",
        intervalSec: 5,
        nextPollAt: recoveryUntilMs,
        leaseUntilMs: recoveryUntilMs,
        expiresAtMs: originalExpiryMs,
        terminalStatus: "expired",
      });
      return Promise.resolve(Response.json({ error: "slow_down", interval: 600 }, { status: 400 }));
    },
  };

  const res = await pollDeviceLogin(deps, "kimi-coding", "dev-local-cooldown-open", "user-1");
  assertEquals(res, { status: "pending", intervalSec: 5 });
  assertEquals(rows.length, 1, "the open recovery window keeps the row");
});

Deno.test("user scope PKCE startLogin and finishLogin use user RPCs, user redirect URI, and scope isolation", async () => {
  const nowMs = 1_700_000_000_000;
  const { admin, rows, rpcCalls } = fakeAdmin([
    {
      state: "platform-state-1",
      provider_code: "openrouter",
      scope_kind: "platform",
      user_id: "user-1",
      code_verifier: "pv",
      expires_at: new Date(nowMs + 60_000).toISOString(),
    },
  ]);
  const deps: LoginDeps = {
    admin: admin as never,
    scope: { kind: "user", userId: "user-1" },
    now: () => nowMs,
    fetch: async () => Response.json({ key: "sk-or-user-1" }),
  };

  const started = await startLogin(deps, "openrouter", "user-1");
  const authUrl = new URL(started.authorizeUrl);
  assertEquals(
    new URL(authUrl.searchParams.get("callback_url") ?? "").pathname,
    "/settings/ai/oauth/openrouter/callback",
  );

  const beginCall = rpcCalls.find((c) => c.name === "begin_user_ai_oauth_state");
  assert(beginCall !== undefined);
  assertEquals(beginCall.args.p_user_id, "user-1");
  assertEquals(beginCall.args.p_oauth_provider, "openrouter");

  const state = authUrl.searchParams.get("state")!;
  const finished = await finishLogin(
    deps,
    "openrouter",
    `https://postora.cloud/settings/ai/oauth/openrouter/callback?code=or-code-1&state=${state}`,
    "user-1",
  );
  assertEquals(finished, { accountLabel: null });

  const consumeCall = rpcCalls.find((c) => c.name === "consume_state_and_save_user_ai_oauth_credentials");
  assert(consumeCall !== undefined);
  assertEquals(consumeCall.args.p_user_id, "user-1");
  assertEquals(consumeCall.args.p_provider_code, OAUTH_PROVIDER_CODE.openrouter);
  assertEquals(rows.some((r) => r.state === "platform-state-1"), true, "platform state must remain untouched");
});

Deno.test("user scope device start, poll, cancel, and cross-user isolation enforce user_id and scope_kind", async () => {
  let clock = 1_700_000_000_000;
  const { admin, rows, rpcCalls } = fakeAdmin();
  let pollCount = 0;
  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/oauth2/device/code")) {
      const form = new URLSearchParams(String(init?.body));
      return Response.json({
        state: form.get("state"),
        user_code: "MM-USER",
        verification_uri: "https://account.minimax.io/login",
        expired_in: clock + 600_000,
        interval: 2000,
      });
    }
    pollCount++;
    if (pollCount === 1) {
      return Response.json({ status: "pending" });
    }
    return Response.json({
      status: "success",
      access_token: "mm-user-access",
      refresh_token: "mm-user-refresh",
      expired_in: clock + 3_600_000,
    });
  };

  const userADeps: LoginDeps = {
    admin: admin as never,
    scope: { kind: "user", userId: "user-a" },
    now: () => clock,
    fetch: fetchMock,
  };
  const userBDeps: LoginDeps = {
    admin: admin as never,
    scope: { kind: "user", userId: "user-b" },
    now: () => clock,
    fetch: fetchMock,
  };
  const platformDeps: LoginDeps = {
    admin: admin as never,
    now: () => clock,
    fetch: fetchMock,
  };

  const started = await startDeviceLogin(userADeps, "minimax-code", "user-a");
  assertEquals(rpcCalls.filter((c) => c.name === "begin_user_ai_oauth_state").length, 1);

  clock += 2_000;
  // User B and platform scope cannot poll or cancel User A's attempt.
  const bErr = await assertRejects(
    () => pollDeviceLogin(userBDeps, "minimax-code", started.attemptId, "user-b"),
    AiOAuthError,
  );
  assertEquals(bErr.code, "invalid_state");
  const pErr = await assertRejects(
    () => pollDeviceLogin(platformDeps, "minimax-code", started.attemptId, "user-a"),
    AiOAuthError,
  );
  assertEquals(pErr.code, "invalid_state");
  await cancelDeviceLogin(userBDeps, "minimax-code", "user-b", started.attemptId);
  assertEquals(rows.length, 1, "cross-user cancel must leave user-a's attempt intact");

  // User A polls pending, then completes and saves via user RPC.
  const pendingRes = await pollDeviceLogin(userADeps, "minimax-code", started.attemptId, "user-a");
  assertEquals(pendingRes.status, "pending");
  clock += 2_000;
  const connectedRes = await pollDeviceLogin(userADeps, "minimax-code", started.attemptId, "user-a");
  assertEquals(connectedRes.status, "connected");
  const saveCall = rpcCalls.find((c) => c.name === "consume_state_and_save_user_ai_oauth_credentials");
  assert(saveCall !== undefined);
  assertEquals(saveCall.args.p_user_id, "user-a");
  assertEquals(rows.length, 0);

  // Cancel works for User A's own device attempt without touching User B's.
  const startedA2 = await startDeviceLogin(userADeps, "minimax-code", "user-a");
  await startDeviceLogin(userBDeps, "minimax-code", "user-b");
  await cancelDeviceLogin(userADeps, "minimax-code", "user-a", startedA2.attemptId);
  assertEquals(rows.length, 1);
  assertEquals(rows[0].user_id, "user-b");
});

Deno.test("user scope PKCE cross-user finishLogin and too_many_pending cap", async () => {
  const nowMs = 1_700_000_000_000;
  const { admin, rows } = fakeAdmin([
    { state: "p1", provider_code: "anthropic", scope_kind: "user", user_id: "user-a", code_verifier: "v1", expires_at: new Date(nowMs + 60_000).toISOString() },
    { state: "p2", provider_code: "openai-codex", scope_kind: "user", user_id: "user-a", code_verifier: "v2", expires_at: new Date(nowMs + 60_000).toISOString() },
    { state: "p3", provider_code: "openrouter", scope_kind: "user", user_id: "user-a", code_verifier: "v3", expires_at: new Date(nowMs + 60_000).toISOString() },
    { state: "p4", provider_code: "kimi-coding", scope_kind: "user", user_id: "user-a", code_verifier: "v4", expires_at: new Date(nowMs + 60_000).toISOString() },
    { state: "p5", provider_code: "zai-coding", scope_kind: "user", user_id: "user-a", code_verifier: "v5", expires_at: new Date(nowMs + 60_000).toISOString() },
    { state: "p6", provider_code: "higgsfield", scope_kind: "user", user_id: "user-a", code_verifier: "v6", expires_at: new Date(nowMs + 60_000).toISOString() },
  ]);

  const userADeps: LoginDeps = {
    admin: admin as never,
    scope: { kind: "user", userId: "user-a" },
    now: () => nowMs,
    fetch: async (_input, init) => {
      const form = new URLSearchParams(String(init?.body));
      return Response.json({
        state: form.get("state"),
        user_code: "MM",
        verification_uri: "https://account.minimax.io/login",
        expired_in: nowMs + 60_000,
        interval: 2000,
      });
    },
  };
  const userBDeps: LoginDeps = {
    admin: admin as never,
    scope: { kind: "user", userId: "user-b" },
    now: () => nowMs,
    fetch: neverFetch(),
  };

  // User B cannot finish User A's state.
  const crossErr = await assertRejects(
    () => finishLogin(userBDeps, "anthropic", "code-1#p1", "user-b"),
    AiOAuthError,
  );
  assertEquals(crossErr.code, "invalid_state");
  assertEquals(rows.some((r) => r.state === "p1"), true);

  // Starting a 7th user-scope login (device or PKCE) maps false -> too_many_pending.
  const capDeviceErr = await assertRejects(
    () => startDeviceLogin(userADeps, "minimax-code", "user-a"),
    AiOAuthError,
  );
  assertEquals(capDeviceErr.code, "too_many_pending");

  // Even when a provider already has a row, if another 6 remain (removing own leaves 6), wait: here 5 AI + 1 higgsfield = 6, so minimax-code had 0 rows -> 6 remain -> refused.
  // Also test PKCE too_many_pending when begin_user_ai_oauth_state returns false:
  const cappedAdmin = {
    ...admin,
    rpc: (name: string, args: Record<string, unknown>) =>
      name === "begin_user_ai_oauth_state" ? { data: false, error: null } : admin.rpc(name, args),
  };
  const capPkceErr = await assertRejects(
    () => startLogin({ ...userADeps, admin: cappedAdmin as never }, "anthropic", "user-a"),
    AiOAuthError,
  );
  assertEquals(capPkceErr.code, "too_many_pending");

  // cancelPendingProviderLogins refuses user scope.
  await assertRejects(
    () => cancelPendingProviderLogins(userADeps, "anthropic"),
    AiOAuthError,
  );
});

Deno.test("loginFlow.ts has no direct from('oauth_states') call outside scopedStates", async () => {
  const source = await Deno.readTextFile(new URL("./loginFlow.ts", import.meta.url));
  const matches = [...source.matchAll(/from\(["']oauth_states["']\)/g)];
  assertEquals(matches.length, 1, "every oauth_states query in loginFlow.ts must route through scopedStates");
});
