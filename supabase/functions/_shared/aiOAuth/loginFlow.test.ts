import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { AiOAuthError } from "./errors.ts";
import { OAUTH_PROVIDER_CODE, type OAuthProviderId } from "./clients.ts";
import {
  finishLogin,
  parseAuthorizationInput,
  pollDeviceLogin,
  startDeviceLogin,
  startLogin,
  type LoginDeps,
} from "./loginFlow.ts";

/** Minimal admin-client fake for the oauth_states boundary. */
function fakeAdmin(stateRows: Array<Record<string, unknown>> = []) {
  const inserts: Array<Record<string, unknown>> = [];
  const consumed: Array<Record<string, unknown>> = [];
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const rows = stateRows;

  function matches(row: Record<string, unknown>, filters: Array<[string, unknown]>) {
    return filters.every(([c, v]) => row[c] === v);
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
          const filters: Array<[string, unknown]> = [];
          const builder = {
            eq(column: string, value: unknown) {
              filters.push([column, value]);
              return builder;
            },
            maybeSingle: async () => {
              const found = rows.find((r) => matches(r, filters)) ?? null;
              return { data: found ? { ...found } : null, error: null };
            },
          };
          return builder;
        },
        update(patch: Record<string, unknown>) {
          const filters: Array<[string, unknown]> = [];
          const apply = () => {
            const index = rows.findIndex((r) => matches(r, filters));
            if (index < 0) return null;
            rows[index] = { ...rows[index], ...patch };
            return { ...rows[index] };
          };
          const builder = {
            eq(column: string, value: unknown) {
              filters.push([column, value]);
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
          const filters: Array<[string, unknown]> = [];
          const remove = () => {
            const index = rows.findIndex((r) => matches(r, filters));
            const row = index < 0 ? null : rows.splice(index, 1)[0];
            if (row) consumed.push(row);
            return row;
          };
          const builder = {
            eq(column: string, value: unknown) {
              filters.push([column, value]);
              return builder;
            },
            gt() {
              return builder;
            },
            select(_cols: string) {
              return {
                maybeSingle: async () => ({ data: remove(), error: null }),
              };
            },
            then(resolve: (value: { error: null }) => void) {
              remove();
              resolve({ error: null });
            },
          };
          return builder;
        },
      };
    },
    rpc(name: string, args: Record<string, unknown>) {
      rpcCalls.push({ name, args });
      return { error: null };
    },
  };
  return { admin, inserts, consumed, rpcCalls, rows };
}

function neverFetch(): typeof fetch {
  return (_input, _init) => {
    throw new Error("fetch must not be called");
  };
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
  const { admin, consumed, rpcCalls } = fakeAdmin([
    { state: storedState, provider_code: "anthropic", scope_kind: "platform", user_id: "user-1", code_verifier: "verifier-1" },
  ]);
  const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
  const deps: LoginDeps = {
    admin: admin as never,
    fetch: tokenFetch({ access_token: "sk-ant-oat-test", refresh_token: "refresh-new", expires_in: 3600 }, fetchCalls),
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

  const save = rpcCalls.find((c) => c.name === "save_ai_oauth_credentials");
  assert(save !== undefined, "save_ai_oauth_credentials must be called");
  assertEquals(save.args.p_provider_code, OAUTH_PROVIDER_CODE.anthropic);
  const credentials = save.args.p_credentials as Record<string, unknown>;
  assertEquals(credentials.refresh, "refresh-new");
  assertEquals(credentials.expires, 1_700_000_000_000 + 3600 * 1000 - 300_000);
  assertEquals(save.args.p_expires_at, new Date(1_700_000_000_000 + 3600 * 1000 - 300_000).toISOString());
  assertEquals(save.args.p_oauth_provider, "anthropic");
  assertEquals(save.args.p_user, "user-1");
  assertEquals(result.accountLabel, null);
});

Deno.test("finishLogin openai-codex posts form body and stores accountId from JWT claim", async () => {
  const storedState = "codex-state-1";
  const { admin, rpcCalls } = fakeAdmin([
    { state: storedState, provider_code: "openai-codex", scope_kind: "platform", user_id: "user-1", code_verifier: "verifier-2" },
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

  const save = rpcCalls.find((c) => c.name === "save_ai_oauth_credentials");
  assert(save !== undefined);
  const credentials = save.args.p_credentials as Record<string, unknown>;
  assertEquals(credentials.accountId, "acc_1");
  assertEquals(result.accountLabel, "dev@example.com");
});

Deno.test("finishLogin reports a timed-out exchange as exchange_failed and saves nothing", async () => {
  const storedState = "timeout-state-1";
  const { admin, rpcCalls } = fakeAdmin([
    { state: storedState, provider_code: "anthropic", scope_kind: "platform", user_id: "user-1", code_verifier: "verifier-3" },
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
  const saved = rpcCalls.find((c) => c.name === "save_ai_oauth_credentials");
  assertEquals(saved?.args.p_provider_code, "openai");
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
  const saved = rpcCalls.find((c) => c.name === "save_ai_oauth_credentials");
  assertEquals(saved?.args.p_provider_code, "minimax");
});

Deno.test("Z.ai browser flow caches zai OAuth token across project-token retries and saves location", async () => {
  let clock = 1_700_000_000_000;
  const { admin, rpcCalls } = fakeAdmin();
  let pollCalls = 0;
  let tokenFailOnce = true;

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
        pollCalls++;
        return Response.json({
          data: {
            status: "ready",
            zai: { access_token: "z-oauth-refresh-1" },
            user: { email: "z@example.com", user_id: "u_z" },
          },
        });
      }
      if (url.endsWith("/api/auth/z/login")) {
        if (tokenFailOnce) {
          tokenFailOnce = false;
          return new Response("busy", { status: 503 });
        }
        return Response.json({ data: { access_token: "z-business-1" } });
      }
      if (url.endsWith("/getCustomerInfo")) {
        return Response.json({
          data: {
            organizations: [{
              organizationId: "org_1",
              organizationName: "默认机构",
              projects: [{ projectId: "proj_1", projectName: "默认项目" }],
            }],
          },
        });
      }
      if (url.endsWith("/api_keys")) {
        return Response.json({ data: [{ name: "postora-coding-plan", apiKey: "ak_1" }] });
      }
      if (url.endsWith("/access_tokens")) {
        return Response.json({
          data: {
            enable: true,
            tokenType: "Bearer",
            accessToken: "z-project-access-1",
            expiresAt: Math.floor((clock + 3_600_000) / 1000),
            expiresIn: 3600,
          },
        });
      }
      throw new Error(`unexpected ${url}`);
    },
  };

  const started = await startDeviceLogin(deps, "zai-coding", "user-1");
  assertEquals(started.userCode, null);

  clock += 2_000;
  // First poll sees ready, caches finalizedZaiOAuth when /login returns 503.
  assertEquals(await pollDeviceLogin(deps, "zai-coding", started.attemptId, "user-1"), {
    status: "pending",
    intervalSec: 2,
  });

  clock += 2_000;
  // Second poll skips /poll/ and completes project token exchange cleanly.
  const connected = await pollDeviceLogin(deps, "zai-coding", started.attemptId, "user-1");
  assertEquals(connected, { status: "connected", accountLabel: "z@example.com" });
  assertEquals(pollCalls, 1);
  const saved = rpcCalls.find((c) => c.name === "save_ai_oauth_credentials");
  assertEquals(saved?.args.p_provider_code, "zai");
  assertEquals((saved?.args.p_credentials as { location?: unknown }).location, {
    organizationId: "org_1",
    projectId: "proj_1",
    apiKeyId: "ak_1",
  });
});
