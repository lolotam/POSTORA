import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { AiOAuthError, AiOAuthStorageError } from "./errors.ts";
import {
  defaultCredentialDeps,
  forceRefreshOAuthCredential,
  getFreshOAuthCredential,
  isReauthRefreshError,
  type CredentialDeps,
} from "./credentials.ts";
import { isAiProviderOAuthEnabled } from "./flag.ts";

interface MemRow {
  credentials: Record<string, unknown> | null;
  status: string;
  revision: number;
  lockUntil: number | null;
  /** The current lease token; cleared by completion, failure and login saves. */
  leaseToken: string | null;
  /** The system_settings row the flag test reads, if any. */
  settingsRow?: unknown;
}

interface FakeResult {
  admin: {
    rpc(name: string, args: Record<string, unknown>): Promise<{ data: unknown; error: null }>;
    from(table: string): unknown;
  };
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  row: MemRow;
}

/** In-memory rpc backing store so a second caller sees what the winner saved. */
function fakeAdmin(
  initial: Partial<MemRow> = {},
  now: () => number = () => 0,
  expectedUserId = "user-1",
): FakeResult {
  const row: MemRow = {
    credentials: null,
    status: "connected",
    revision: 1,
    lockUntil: null,
    leaseToken: null,
    ...initial,
  };
  let leases = 0;
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const admin = {
    rpc(name: string, args: Record<string, unknown>) {
      calls.push({ name, args });
      const nowMs = now();
      switch (name) {
        case "get_ai_oauth_credentials": {
          if (row.credentials === null) return Promise.resolve({ data: null, error: null });
          return Promise.resolve({
            data: { ...row.credentials, status: row.status },
            error: null,
          });
        }
        case "get_user_ai_oauth_credentials": {
          if (args.p_user_id !== expectedUserId || row.credentials === null) {
            return Promise.resolve({ data: null, error: null });
          }
          return Promise.resolve({
            data: { ...row.credentials, status: row.status, revision: row.revision },
            error: null,
          });
        }
        case "claim_ai_oauth_refresh": {
          if (row.credentials !== null && (row.lockUntil === null || row.lockUntil < nowMs)) {
            row.lockUntil = nowMs + Number(args.p_lease_seconds) * 1000;
            row.leaseToken = `lease-${++leases}`;
            return Promise.resolve({ data: row.leaseToken, error: null });
          }
          return Promise.resolve({ data: null, error: null });
        }
        case "claim_user_ai_oauth_refresh": {
          if (
            args.p_user_id === expectedUserId &&
            row.credentials !== null &&
            (row.leaseToken === args.p_lease_token || row.lockUntil === null || row.lockUntil < nowMs)
          ) {
            row.lockUntil = nowMs + Number(args.p_lease_seconds) * 1000;
            row.leaseToken = String(args.p_lease_token);
            return Promise.resolve({ data: true, error: null });
          }
          return Promise.resolve({ data: false, error: null });
        }
        case "complete_ai_oauth_refresh": {
          if (row.credentials === null || row.leaseToken !== args.p_lease_token) {
            return Promise.resolve({ data: false, error: null });
          }
          row.credentials = { ...(args.p_credentials as Record<string, unknown>) };
          row.status = "connected";
          row.lockUntil = null;
          row.leaseToken = null;
          return Promise.resolve({ data: true, error: null });
        }
        case "complete_user_ai_oauth_refresh": {
          if (
            args.p_user_id !== expectedUserId ||
            row.credentials === null ||
            row.status !== "connected" ||
            row.leaseToken !== args.p_lease_token
          ) {
            return Promise.resolve({ data: false, error: null });
          }
          row.credentials = { ...(args.p_credentials as Record<string, unknown>) };
          row.status = "connected";
          row.revision += 1;
          row.lockUntil = null;
          row.leaseToken = null;
          return Promise.resolve({ data: true, error: null });
        }
        case "release_ai_oauth_refresh":
        case "fail_ai_oauth_refresh": {
          if (row.leaseToken !== args.p_lease_token) return Promise.resolve({ data: false, error: null });
          row.lockUntil = null;
          row.leaseToken = null;
          if (args.p_reauth === true) row.status = "reauth_required";
          return Promise.resolve({ data: true, error: null });
        }
        case "release_user_ai_oauth_refresh":
        case "fail_user_ai_oauth_refresh": {
          if (args.p_user_id !== expectedUserId || row.leaseToken !== args.p_lease_token) {
            return Promise.resolve({ data: false, error: null });
          }
          row.lockUntil = null;
          row.leaseToken = null;
          if (args.p_reauth === true) row.status = "reauth_required";
          return Promise.resolve({ data: true, error: null });
        }
        default:
          return Promise.resolve({ data: null, error: null });
      }
    },
    from(table: string) {
      assertEquals(table, "system_settings");
      return {
        select() {
          return {
            eq(_column: string, _key: string) {
              return this;
            },
            maybeSingle: async () => ({ data: row.settingsRow ?? null, error: null }),
          };
        },
      };
    },
  };
  return { admin: admin as FakeResult["admin"], calls, row };
}

function testDeps(
  fake: FakeResult,
  overrides: Partial<Pick<CredentialDeps, "refresh" | "getApiKey" | "sleep">> = {},
): CredentialDeps {
  return {
    admin: { ...fake.admin, rpc: (name: string, args: Record<string, unknown>) => {
      const promise = fake.admin.rpc(name, args);
      return Object.assign(promise, { abortSignal: () => promise });
    } } as never,
    refresh:
      overrides.refresh ??
      (async (_provider, refreshToken) => ({
        access: `fresh-access-for-${refreshToken}`,
        refresh: ["rotated", "refresh"].join("-"),
        expires: 10_000,
      })),
    getApiKey: overrides.getApiKey ?? ((_provider, creds) => `api-key-from-${creds.access}`),
    now: () => 5_000,
    sleep: overrides.sleep ?? (async () => {}),
  };
}

Deno.test("fresh credential returns api key without refresh", async () => {
  const fake = fakeAdmin({
    credentials: { access: ["a"].join(""), refresh: ["r"].join(""), expires: 605_000 }, // expires - 60s > now(5000)
  });
  let refreshCalls = 0;
  const deps = testDeps(fake, {
    refresh: async () => {
      refreshCalls++;
      throw new Error("must not refresh");
    },
  });

  const { apiKey } = await getFreshOAuthCredential(deps, "anthropic");
  assertEquals(apiKey, "api-key-from-a");
  assertEquals(refreshCalls, 0);
  assertEquals(fake.calls.filter((c) => c.name === "claim_ai_oauth_refresh").length, 0);
});

Deno.test("an openrouter credential is returned as is, with no refresh call", async () => {
  const fake = fakeAdmin({
    // OpenRouter's key is permanent: no refresh token, no expiry in sight.
    credentials: { access: ["sk", "or", "v1", "secret"].join("-"), refresh: "", expires: 8_640_000_000_000_000 },
  });
  let refreshCalls = 0;
  const deps: CredentialDeps = {
    ...defaultCredentialDeps(fake.admin as never),
    now: () => 5_000,
    sleep: async () => {},
    refresh: async () => {
      refreshCalls++;
      throw new Error("must not refresh");
    },
  };

  const { apiKey } = await getFreshOAuthCredential(deps, "openrouter");

  assertEquals(apiKey, ["sk", "or", "v1", "secret"].join("-"), "the stored key is the api key");
  assertEquals(refreshCalls, 0);
  assertEquals(fake.calls.filter((c) => c.name === "claim_ai_oauth_refresh").length, 0);
});

Deno.test("openrouter has no refresh path, so a refresh is refused instead of guessed", async () => {
  const deps = defaultCredentialDeps(fakeAdmin().admin as never);
  const error = await assertRejects(() => deps.refresh("openrouter", "any-token"), AiOAuthError);
  assertEquals(error.code, "oauth_unsupported_provider");
});

Deno.test("expired credential with lease won refreshes once and saves rotated refresh token", async () => {
  const fake = fakeAdmin({
    credentials: { access: ["a"].join(""), refresh: ["old", "refresh"].join("-"), expires: 5_000 }, // not fresh
  });
  const deps = testDeps(fake);

  const { apiKey } = await getFreshOAuthCredential(deps, "anthropic");

  assertEquals(apiKey, "api-key-from-fresh-access-for-old-refresh");
  assertEquals(fake.row.credentials?.refresh, ["rotated", "refresh"].join("-"));
  assertEquals(fake.row.lockUntil, null, "completion clears the lease");
  assertEquals(fake.row.leaseToken, null);
});

Deno.test("expired credential with lease lost waits and returns the token saved by the winner", async () => {
  const fake = fakeAdmin({
    credentials: { access: ["a"].join(""), refresh: ["old", "refresh"].join("-"), expires: 5_000 },
    lockUntil: 5_400, // winner holds the lease past now(5000)
  });
  const sleeps: Array<number> = [];
  let reads = 0;
  const deps = testDeps(fake, {
    refresh: async () => {
      throw new Error("the lease loser must not refresh");
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      reads++;
      if (reads >= 2) {
        // The winner completed its refresh while we waited.
        fake.row.credentials = { access: ["winner", "access"].join("-"), refresh: ["winner", "refresh"].join("-"), expires: 900_000 };
        fake.row.lockUntil = null;
      }
    },
  });

  const { apiKey } = await getFreshOAuthCredential(deps, "openai-codex");

  assertEquals(apiKey, "api-key-from-winner-access");
  assertEquals(sleeps.length, 2, "one wait per re-read before the winner's save appeared");
  assertEquals(
    fake.calls.filter((c) => c.name === "complete_ai_oauth_refresh").length,
    0,
  );
});

Deno.test("lease never released throws refresh_failed after 4 re-reads", async () => {
  const fake = fakeAdmin({
    credentials: { access: ["a"].join(""), refresh: ["old", "refresh"].join("-"), expires: 5_000 },
    lockUntil: 999_999, // never expires within the test's clock
  });
  const sleeps: Array<number> = [];
  const deps = testDeps(fake, { sleep: async (ms) => void sleeps.push(ms) });

  const error = await assertRejects(
    () => getFreshOAuthCredential(deps, "anthropic"),
    AiOAuthError,
  );
  assertEquals(error.code, "refresh_failed");
  assertEquals(sleeps.length, 4);
  assertEquals(sleeps, [750, 750, 750, 750]);
});

Deno.test("lease won after another worker rotated the token returns the saved token without refreshing", async () => {
  const fake = fakeAdmin({
    credentials: { access: ["a"].join(""), refresh: ["spent", "refresh"].join("-"), expires: 5_000 },
  });
  const rpc = fake.admin.rpc.bind(fake.admin);
  fake.admin.rpc = (name, args) => {
    if (name === "claim_ai_oauth_refresh") {
      // The previous lease holder saved its rotation between our read and our lease.
      fake.row.credentials = { access: ["rotated", "access"].join("-"), refresh: ["next", "refresh"].join("-"), expires: 900_000 };
    }
    return rpc(name, args);
  };
  const deps = testDeps(fake, {
    refresh: async () => {
      throw new Error("must not spend the already-rotated refresh token");
    },
  });

  const { apiKey } = await getFreshOAuthCredential(deps, "anthropic");

  assertEquals(apiKey, "api-key-from-rotated-access");
  assertEquals(fake.row.credentials?.refresh, ["next", "refresh"].join("-"));
});

Deno.test("refresh failure stores a fixed message, never the token endpoint body", async () => {
  const fake = fakeAdmin({
    credentials: { access: ["a"].join(""), refresh: ["r"].join(""), expires: 5_000 },
  });
  const deps = testDeps(fake, {
    refresh: async () => {
      throw new Error(["status 503: {\"echo\":\"sk", "ant", "ort01", "secret\"}"].join("-"));
    },
  });

  const error = await assertRejects(() => getFreshOAuthCredential(deps, "anthropic"), AiOAuthError);
  assertEquals(error.code, "refresh_failed");
  const fail = fake.calls.find((c) => c.name === "fail_ai_oauth_refresh");
  assert(fail !== undefined);
  assert(!String(fail.args.p_error).includes(["sk", "ant"].join("-")), "stored error must not quote the response body");
  assert(!error.message.includes(["sk", "ant"].join("-")), "thrown error must not quote the response body");
  assertEquals(fail.args.p_reauth, false);
});

Deno.test("refresh 400 marks reauth_required and throws reauth_required", async () => {
  const fake = fakeAdmin({
    credentials: { access: ["a"].join(""), refresh: ["revoked"].join(""), expires: 5_000 },
  });
  const deps = testDeps(fake, {
    refresh: async () => {
      throw new Error('HTTP request failed. status=400; url=https://x/token; body={"error":"invalid_grant"}');
    },
  });

  const error = await assertRejects(() => getFreshOAuthCredential(deps, "anthropic"), AiOAuthError);
  assertEquals(error.code, "reauth_required");
  const fail = fake.calls.find((c) => c.name === "fail_ai_oauth_refresh");
  assert(fail !== undefined);
  assertEquals(fail.args.p_reauth, true);
  assertEquals(fake.row.status, "reauth_required");
});

Deno.test("a 503 whose body quotes status=400 stays retryable and the next call refreshes", async () => {
  const fake = fakeAdmin({ credentials: { access: ["a"].join(""), refresh: ["r"].join(""), expires: 5_000 } });
  let attempts = 0;
  const deps = testDeps(fake, {
    refresh: async () => {
      if (++attempts === 1) {
        throw new Error(
          "Anthropic token refresh request failed. url=https://x/token; details=Error: HTTP request failed. status=503; url=https://x/token; body=retry: status=400; invalid_grant",
        );
      }
      return { access: ["second", "access"].join("-"), refresh: ["rotated"].join(""), expires: 900_000 };
    },
  });

  const first = await assertRejects(() => getFreshOAuthCredential(deps, "anthropic"), AiOAuthError);
  assertEquals(first.code, "refresh_failed");
  assertEquals(fake.row.status, "connected");

  assertEquals(await getFreshOAuthCredential(deps, "anthropic"), {
    apiKey: ["api", "key", "from", "second", "access"].join("-"),
    revision: null,
  });
});

Deno.test("a revoked refresh whose lease was replaced meanwhile is not reported as reauth_required", async () => {
  const fake = fakeAdmin({ credentials: { access: ["a"].join(""), refresh: ["revoked"].join(""), expires: 5_000 } });
  const deps = testDeps(fake, {
    refresh: async () => {
      fake.row.leaseToken = null; // admin reconnected while the provider answered
      throw new Error('HTTP request failed. status=400; url=https://x/token; body={"error":"invalid_grant"}');
    },
  });

  const error = await assertRejects(() => getFreshOAuthCredential(deps, "anthropic"), AiOAuthError);
  assertEquals(error.code, "lease_lost");
  assertEquals(fake.row.status, "connected");
});

Deno.test("a revoked refresh whose failure cannot be recorded is not reported as reauth_required", async () => {
  const fake = fakeAdmin({ credentials: { access: ["a"].join(""), refresh: ["revoked"].join(""), expires: 5_000 } });
  const storeRpc = fake.admin.rpc.bind(fake.admin);
  const admin = {
    ...fake.admin,
    rpc: (name: string, args: Record<string, unknown>) =>
      name === "fail_ai_oauth_refresh"
        ? Promise.resolve({ data: null, error: { message: "connection reset" } })
        : storeRpc(name, args),
  };
  const deps = {
    ...testDeps(fake, {
      refresh: async () => {
        throw new Error('HTTP request failed. status=400; url=https://x/token; body={"error":"invalid_grant"}');
      },
    }),
    admin: admin as never,
  };

  const error = await assertRejects(() => getFreshOAuthCredential(deps, "anthropic"), AiOAuthError);
  assertEquals(error.code, "refresh_failed");
  assertEquals(fake.row.status, "connected");
});

Deno.test("a disconnect during the refresh is not undone by the refresh completing", async () => {
  const fake = fakeAdmin({ credentials: { access: ["a"].join(""), refresh: ["r"].join(""), expires: 5_000 } });
  const deps = testDeps(fake, {
    refresh: async () => {
      fake.row.credentials = null; // admin pressed Disconnect while the provider answered
      fake.row.leaseToken = null;
      return { access: ["late", "access"].join("-"), refresh: ["late", "refresh"].join("-"), expires: 900_000 };
    },
  });

  const error = await assertRejects(() => getFreshOAuthCredential(deps, "anthropic"), AiOAuthError);

  assertEquals(error.code, "lease_lost");
  assertEquals(fake.row.credentials, null, "the deleted connection must stay deleted");
});

Deno.test("a reconnect during the refresh keeps the new login's credentials", async () => {
  const fake = fakeAdmin({ credentials: { access: ["a"].join(""), refresh: ["r"].join(""), expires: 5_000 } });
  const deps = testDeps(fake, {
    refresh: async () => {
      // A fresh login saved new credentials, which voids the lease.
      fake.row.credentials = { access: ["login", "access"].join("-"), refresh: ["login", "refresh"].join("-"), expires: 900_000 };
      fake.row.leaseToken = null;
      fake.row.lockUntil = null;
      return { access: ["late", "access"].join("-"), refresh: ["late", "refresh"].join("-"), expires: 900_000 };
    },
  });

  await assertRejects(() => getFreshOAuthCredential(deps, "anthropic"), AiOAuthError);

  assertEquals(fake.row.credentials?.refresh, ["login", "refresh"].join("-"));
  assertEquals(fake.row.status, "connected", "a stale refresh must not mark the new login failed");
});

Deno.test("missing row throws not_connected", async () => {
  const fake = fakeAdmin();
  const deps = testDeps(fake, {
    refresh: async () => {
      throw new Error("must not refresh");
    },
  });
  const error = await assertRejects(() => getFreshOAuthCredential(deps, "anthropic"), AiOAuthError);
  assertEquals(error.code, "not_connected");
});

Deno.test("status reauth_required throws reauth_required without refresh", async () => {
  const fake = fakeAdmin({
    credentials: { access: ["a"].join(""), refresh: ["r"].join(""), expires: 900_000 },
    status: "reauth_required",
  });
  const deps = testDeps(fake, {
    refresh: async () => {
      throw new Error("must not refresh");
    },
  });
  const error = await assertRejects(() => getFreshOAuthCredential(deps, "anthropic"), AiOAuthError);
  assertEquals(error.code, "reauth_required");
});

Deno.test("isReauthRefreshError asks for a re-login only on a 400/401 invalid_grant", () => {
  const cases: Array<[string, boolean]> = [
    ['HTTP request failed. status=400; url=https://x/token; body={"error":"invalid_grant"}', true],
    ['OpenAI Codex token refresh failed (401): {"error":"invalid_grant"}', true],
    ["OpenAI Codex token refresh failed (400): invalid_grant", true],
    ["HTTP request failed. status=401; url=https://x/token; body=", false],
    ['HTTP request failed. status=400; url=https://x/token; body={"error":"invalid_request"}', false],
    ['HTTP request failed. status=401; url=https://x/token; body={"error":"invalid_client"}', false],
    ["OpenAI Codex token refresh failed (401): Unauthorized", false],
    ['HTTP request failed. status=503; url=https://x/token; body={"error":"invalid_grant"}', false],
    [
      'Anthropic token refresh request failed. url=https://x/token; details=Error: HTTP request failed. status=400; url=https://x/token; body={"error":"invalid_grant"}; stack=Error',
      true,
    ],
    [
      'Anthropic token refresh request failed. url=https://x/token; details=Error: HTTP request failed. status=503; url=https://x/token; body=upstream said status=400; invalid_grant',
      false,
    ],
    ['OpenAI Codex token refresh failed (503): status=400; {"error":"invalid_grant"}', false],
    ['OpenAI Codex token refresh error: token refresh failed (401): invalid_grant', false],
    [
      'HTTP request failed. status=400; url=https://x/token; body={"error":"invalid_request","error_description":"not invalid_grant"}',
      false,
    ],
    ['OpenAI Codex token refresh failed (401): {"error":"invalid_client","hint":"invalid_grant"}', false],
    ['HTTP request failed. status=400; url=https://x/token; body={"details":{"error":"invalid_grant"}}', false],
    ['OpenAI Codex token refresh failed (400): {"details":{"error":"invalid_grant"},"error":"invalid_request"}', false],
    ['HTTP request failed. status=503; url=https://x/token; body={"retry_after":400}', false],
    ["OpenAI Codex token refresh failed (503): retry in 401 ms", false],
    ["OpenAI Codex token refresh error: network timeout", false],
    ["HTTP request failed. status=4003; url=https://x/token; body=", false],
  ];
  for (const [message, expected] of cases) {
    assertEquals(isReauthRefreshError(message), expected, `message: ${message}`);
  }
});

Deno.test("isAiProviderOAuthEnabled is true only for jsonb true", async () => {
  const cases: Array<[unknown, boolean]> = [
    [true, true],
    ["true", false],
    [false, false],
  ];
  for (const [value, expected] of cases) {
    const fake = fakeAdmin();
    fake.row.settingsRow = { value };
    assertEquals(await isAiProviderOAuthEnabled(fake.admin as never), expected, `value: ${value}`);
  }
  const missing = fakeAdmin(); // settingsRow left null
  assertEquals(await isAiProviderOAuthEnabled(missing.admin as never), false);
});

Deno.test("defaultCredentialDeps wires pi-ai and exposes the full dep surface", async () => {
  const deps = defaultCredentialDeps({} as never);
  assertEquals(typeof deps.now(), "number");
  assertEquals(typeof deps.refresh, "function");
  assertEquals(typeof deps.getApiKey, "function");
  await deps.sleep(0);
});

for (const failedRpc of ['get_ai_oauth_credentials', 'claim_ai_oauth_refresh', 'complete_ai_oauth_refresh', 'fail_ai_oauth_refresh']) {
  Deno.test(`round5 ${failedRpc} outage preserves local storage error`, async () => {
    const calls: string[] = [];
    const admin = createClient('https://database.example.test', ["fixture"].join(""), { global: { fetch: (async (url) => {
      const name = String(url).split('/').pop()!;
      calls.push(name);
      const data = name === failedRpc ? { message: 'storage unavailable' }
        : name === 'get_ai_oauth_credentials' ? { access: ["a"].join(""), refresh: ["r"].join(""), expires: 0, status: 'connected' }
        : name === 'claim_ai_oauth_refresh' ? crypto.randomUUID() : true;
      return new Response(JSON.stringify(data), { status: name === failedRpc ? 503 : 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch } });
    const deps = { ...defaultCredentialDeps(admin), refresh: async () => {
      if (failedRpc === 'fail_ai_oauth_refresh') throw new Error('provider offline');
      return { access: ["new"].join(""), refresh: ["rotated"].join(""), expires: Date.now() + 3600000 };
    } };
    await assertRejects(() => getFreshOAuthCredential(deps, 'anthropic'), AiOAuthStorageError);
    if (failedRpc === 'complete_ai_oauth_refresh') assertEquals(calls.includes('fail_ai_oauth_refresh'), false);
  });
}
Deno.test('round5 target abort cancels credential read before refresh can start', async () => {
  const controller = new AbortController();
  let aborted = false;
  let refreshed = false;
  const admin = createClient('https://database.example.test', ["fixture"].join(""), { global: { fetch: ((_url, init) => {
    controller.abort();
    aborted = init?.signal?.aborted === true;
    return Promise.reject(new DOMException('cancelled', 'AbortError'));
  }) as typeof fetch } });
  const deps = { ...defaultCredentialDeps(admin), refresh: async () => { refreshed = true; return { access: ["new"].join(""), refresh: ["rotated"].join(""), expires: 0 }; } };
  await assertRejects(() => getFreshOAuthCredential(deps, 'anthropic', controller.signal));
  assertEquals(aborted, true);
  assertEquals(refreshed, false);
});

for (const abortAt of ["claim_ai_oauth_refresh", "post-claim-read"]) {
  Deno.test(`pre-rotation cancellation at ${abortAt} releases the known lease`, async () => {
    const controller = new AbortController();
    const fake = fakeAdmin({ credentials: { access: ["old"].join(""), refresh: ["unused"].join(""), expires: 0 } });
    const rpc = fake.admin.rpc.bind(fake.admin);
    let reads = 0;
    fake.admin.rpc = async (name, args) => {
      const response = await rpc(name, args);
      if (name === "get_ai_oauth_credentials") reads++;
      if (name === abortAt || abortAt === "post-claim-read" && reads === 2) controller.abort();
      return response;
    };
    let rotations = 0;
    const deps = testDeps(fake, { refresh: async () => { rotations++; return { access: ["new"].join(""), refresh: ["next"].join(""), expires: 900000 }; } });
    await assertRejects(() => getFreshOAuthCredential(deps, "anthropic", controller.signal));
    assertEquals(rotations, 0);
    assertEquals(fake.row.leaseToken, null);
    assertEquals(fake.row.lockUntil, null);
    assertEquals(fake.calls.filter(c => c.name === "release_ai_oauth_refresh").length, 1);
    assertEquals(fake.row.status, "connected");
  });
}


Deno.test('a committed refresh claim with a lost response is recovered using the same caller token', async () => {
  let storedToken: string | null = null;
  let claims = 0;
  let reads = 0;
  const admin = createClient('https://database.example.test', crypto.randomUUID(), { global: { fetch: (async (input, init) => {
    const rpc = String(input).split('/').pop();
    const args = JSON.parse(String(init?.body));
    if (rpc === 'get_ai_oauth_credentials') {
      reads++;
      return Response.json({ access: crypto.randomUUID(), refresh: crypto.randomUUID(), expires: 0, status: 'connected' });
    }
    if (rpc === 'claim_ai_oauth_refresh') {
      claims++;
      assert(typeof args.p_lease_token === 'string', 'caller must know the committed token');
      if (claims === 1) { storedToken = args.p_lease_token; throw new TypeError('response lost after commit'); }
      assertEquals(args.p_lease_token, storedToken);
      return Response.json(storedToken);
    }
    assertEquals(args.p_lease_token, storedToken);
    if (rpc === 'complete_ai_oauth_refresh') storedToken = null;
    return Response.json(true);
  }) as typeof fetch } });
  const deps = { ...defaultCredentialDeps(admin), refresh: async () => ({ access: ["recovered"].join(""), refresh: crypto.randomUUID(), expires: Date.now() + 3600000 }),
    getApiKey: (_provider: unknown, creds: Record<string, unknown>) => String(creds.access) };
  assertEquals(await getFreshOAuthCredential(deps, 'anthropic'), {
    apiKey: ["recovered"].join(""),
    revision: null,
  });
  assertEquals(claims, 2);
  assertEquals(reads, 2);
  assertEquals(storedToken, null);
});

Deno.test("refresh failure redacts short opaque credentials from stored last_refresh_error and thrown diagnostic", async () => {
  const shortCred = "abc123";
  const fake = fakeAdmin({
    credentials: {
      access: "access-1",
      refresh: shortCred,
      expires: 5_000,
      location: { organizationId: "o1", projectId: "p1", apiKeyId: "key999" },
    },
  });
  const deps = testDeps(fake, {
    refresh: async () => {
      throw new AiOAuthError("refresh_failed", `upstream rejected ${shortCred} and key999`);
    },
  });

  const err = await assertRejects(() => getFreshOAuthCredential(deps, "zai-coding"), AiOAuthError);
  assertEquals(err.code, "refresh_failed");
  assertEquals(err.message.includes(shortCred), false);
  assertEquals(err.message.includes("key999"), false);
  const fail = fake.calls.find((c) => c.name === "fail_ai_oauth_refresh");
  assert(fail !== undefined);
  assertEquals(String(fail.args.p_error).includes(shortCred), false);
  assertEquals(String(fail.args.p_error).includes("key999"), false);
  assert(String(fail.args.p_error).includes("[REDACTED]"));
});

Deno.test("user scope dispatches to user RPCs with p_user_id and returns revision", async () => {
  const fake = fakeAdmin({
    credentials: { access: "user-access-1", refresh: "user-refresh-1", expires: 605_000 },
    revision: 4,
  });
  const deps: CredentialDeps = {
    ...testDeps(fake, {
      refresh: async () => {
        throw new Error("must not refresh fresh user credential");
      },
    }),
    scope: { kind: "user", userId: "user-1" },
  };

  const result = await getFreshOAuthCredential(deps, "anthropic");
  assertEquals(result, { apiKey: "api-key-from-user-access-1", revision: 4 });
  assertEquals(fake.calls.map((c) => c.name), ["get_user_ai_oauth_credentials"]);
  assertEquals(fake.calls[0].args.p_user_id, "user-1");

  // Another user's scope sees nothing and never reads user-1's row.
  const otherDeps: CredentialDeps = { ...deps, scope: { kind: "user", userId: "user-2" } };
  const err = await assertRejects(() => getFreshOAuthCredential(otherDeps, "anthropic"), AiOAuthError);
  assertEquals(err.code, "not_connected");
});

Deno.test("user scope expired credential uses user refresh RPCs and bumps revision", async () => {
  const fake = fakeAdmin({
    credentials: { access: "old-u", refresh: "old-u-r", expires: 5_000 },
    revision: 2,
  });
  const deps: CredentialDeps = {
    ...testDeps(fake),
    scope: { kind: "user", userId: "user-1" },
  };

  const result = await getFreshOAuthCredential(deps, "openai-codex");
  assertEquals(result, { apiKey: "api-key-from-fresh-access-for-old-u-r", revision: 3 });
  assertEquals(fake.row.revision, 3);
  assertEquals(
    fake.calls.map((c) => c.name),
    [
      "get_user_ai_oauth_credentials",
      "claim_user_ai_oauth_refresh",
      "get_user_ai_oauth_credentials",
      "complete_user_ai_oauth_refresh",
      "get_user_ai_oauth_credentials",
    ],
  );
  assert(fake.calls.every((c) => c.args.p_user_id === "user-1"));
});

Deno.test("user scope refresh failure and pre-rotation cancel use fail/release user RPCs", async () => {
  const failFake = fakeAdmin({
    credentials: { access: "old-u", refresh: "old-u-r", expires: 5_000 },
    revision: 1,
  });
  const failDeps: CredentialDeps = {
    ...testDeps(failFake, {
      refresh: async () => {
        throw new Error('HTTP request failed. status=400; url=https://x/token; body={"error":"invalid_grant"}');
      },
    }),
    scope: { kind: "user", userId: "user-1" },
  };
  const failErr = await assertRejects(() => getFreshOAuthCredential(failDeps, "anthropic"), AiOAuthError);
  assertEquals(failErr.code, "reauth_required");
  assertEquals(failFake.row.status, "reauth_required");
  const failCall = failFake.calls.find((c) => c.name === "fail_user_ai_oauth_refresh");
  assert(failCall !== undefined);
  assertEquals(failCall.args.p_user_id, "user-1");

  const controller = new AbortController();
  const cancelFake = fakeAdmin({
    credentials: { access: "old-u", refresh: "old-u-r", expires: 5_000 },
    revision: 1,
  });
  const baseRpc = cancelFake.admin.rpc.bind(cancelFake.admin);
  cancelFake.admin.rpc = async (name, args) => {
    const res = await baseRpc(name, args);
    if (name === "claim_user_ai_oauth_refresh") controller.abort();
    return res;
  };
  const cancelDeps: CredentialDeps = {
    ...testDeps(cancelFake, {
      refresh: async () => {
        throw new Error("must not rotate after abort");
      },
    }),
    scope: { kind: "user", userId: "user-1" },
  };
  await assertRejects(() => getFreshOAuthCredential(cancelDeps, "anthropic", controller.signal));
  const releaseCall = cancelFake.calls.find((c) => c.name === "release_user_ai_oauth_refresh");
  assert(releaseCall !== undefined);
  assertEquals(releaseCall.args.p_user_id, "user-1");
});

Deno.test("forceRefreshOAuthCredential handles stale vs rotated revision, reauth_required, and non-refreshable openrouter", async () => {
  // 1. OpenRouter is non-refreshable and touches no RPCs.
  const orFake = fakeAdmin({
    credentials: { access: "sk-or-1", refresh: "", expires: 8_640_000_000_000_000 },
    revision: 1,
  });
  const orDeps: CredentialDeps = {
    ...testDeps(orFake, {
      refresh: async () => {
        throw new Error("must not refresh openrouter");
      },
    }),
    scope: { kind: "user", userId: "user-1" },
  };
  assertEquals(await forceRefreshOAuthCredential(orDeps, "openrouter", 1), {
    refreshed: false,
    nonRefreshable: true,
  });
  assertEquals(orFake.calls.length, 0);

  // 2. Stored revision already newer than staleRevision returns newer credential without refreshing.
  const rotatedFake = fakeAdmin({
    credentials: { access: "newer-access", refresh: "newer-refresh", expires: 900_000 },
    revision: 5,
  });
  let refreshCalls = 0;
  const rotatedDeps: CredentialDeps = {
    ...testDeps(rotatedFake, {
      refresh: async () => {
        refreshCalls++;
        throw new Error("must not refresh when revision already rotated");
      },
    }),
    scope: { kind: "user", userId: "user-1" },
  };
  assertEquals(await forceRefreshOAuthCredential(rotatedDeps, "anthropic", 4), {
    refreshed: true,
    apiKey: "api-key-from-newer-access",
    revision: 5,
  });
  assertEquals(refreshCalls, 0);
  assertEquals(rotatedFake.calls.map((c) => c.name), ["get_user_ai_oauth_credentials"]);

  // 3. Matching staleRevision refreshes under lease even when expires is still in the future, reading back monotonic revision.
  const staleFake = fakeAdmin({
    credentials: { access: "revoked-access", refresh: "live-refresh", expires: 900_000 },
    revision: 3,
  });
  const baseStaleRpc = staleFake.admin.rpc.bind(staleFake.admin);
  staleFake.admin.rpc = async (name, args) => {
    const res = await baseStaleRpc(name, args);
    if (name === "complete_user_ai_oauth_refresh" && res.data === true) {
      staleFake.row.revision = 11;
    }
    return res;
  };
  const staleDeps: CredentialDeps = {
    ...testDeps(staleFake),
    scope: { kind: "user", userId: "user-1" },
  };
  assertEquals(await forceRefreshOAuthCredential(staleDeps, "anthropic", 3), {
    refreshed: true,
    apiKey: "api-key-from-fresh-access-for-live-refresh",
    revision: 11,
  });
  assertEquals(staleFake.row.revision, 11);

  // 4. Post-claim revision bump releases the lease and returns the newer credential.
  const postClaimFake = fakeAdmin({
    credentials: { access: "old-access", refresh: "old-refresh", expires: 900_000 },
    revision: 7,
  });
  const basePostClaimRpc = postClaimFake.admin.rpc.bind(postClaimFake.admin);
  postClaimFake.admin.rpc = (name, args) => {
    if (name === "claim_user_ai_oauth_refresh") {
      postClaimFake.row.credentials = { access: "winner-access", refresh: "winner-refresh", expires: 900_000 };
      postClaimFake.row.revision = 8;
    }
    return basePostClaimRpc(name, args);
  };
  const postClaimDeps: CredentialDeps = {
    ...testDeps(postClaimFake, {
      refresh: async () => {
        throw new Error("must not refresh after post-claim revision bump");
      },
    }),
    scope: { kind: "user", userId: "user-1" },
  };
  assertEquals(await forceRefreshOAuthCredential(postClaimDeps, "anthropic", 7), {
    refreshed: true,
    apiKey: "api-key-from-winner-access",
    revision: 8,
  });
  assertEquals(postClaimFake.calls.filter((c) => c.name === "release_user_ai_oauth_refresh").length, 1);

  // 5. Refresh invalid_grant marks reauth_required and returns { refreshed: false, reauthRequired: true }.
  const revokedFake = fakeAdmin({
    credentials: { access: "bad-access", refresh: "revoked-refresh", expires: 900_000 },
    revision: 2,
  });
  const revokedDeps: CredentialDeps = {
    ...testDeps(revokedFake, {
      refresh: async () => {
        throw new Error('HTTP request failed. status=400; url=https://x/token; body={"error":"invalid_grant"}');
      },
    }),
    scope: { kind: "user", userId: "user-1" },
  };
  assertEquals(await forceRefreshOAuthCredential(revokedDeps, "anthropic", 2), {
    refreshed: false,
    reauthRequired: true,
  });
  assertEquals(revokedFake.row.status, "reauth_required");

  // 6. Already reauth_required returns { refreshed: false, reauthRequired: true } without refreshing.
  assertEquals(await forceRefreshOAuthCredential(revokedDeps, "anthropic", 2), {
    refreshed: false,
    reauthRequired: true,
  });

  // 7. Lost lease waits for winner to bump revision and returns the rotated credential.
  const loserFake = fakeAdmin({
    credentials: { access: "old-access", refresh: "old-refresh", expires: 900_000 },
    revision: 10,
    lockUntil: 5_400,
  });
  let waits = 0;
  const loserDeps: CredentialDeps = {
    ...testDeps(loserFake, {
      refresh: async () => {
        throw new Error("lease loser must not refresh");
      },
      sleep: async () => {
        waits++;
        if (waits === 2) {
          loserFake.row.credentials = { access: "winner-2", refresh: "winner-2-r", expires: 900_000 };
          loserFake.row.revision = 11;
          loserFake.row.lockUntil = null;
        }
      },
    }),
    scope: { kind: "user", userId: "user-1" },
  };
  assertEquals(await forceRefreshOAuthCredential(loserDeps, "openai-codex", 10), {
    refreshed: true,
    apiKey: "api-key-from-winner-2",
    revision: 11,
  });
});

Deno.test("PRRT_kwDOTBx00c7A_YKB: post-save concurrent login returns paired key+revision, and transient post-save read failure drops revision", async () => {
  // 1. Concurrent login lands between complete_user_ai_oauth_refresh and post-save reread:
  //    both apiKey and revision must come from the replacement login snapshot.
  for (const mode of ["proactive", "forced"] as const) {
    const fake = fakeAdmin({
      credentials: { access: "expired-access", refresh: "old-refresh", expires: mode === "proactive" ? 5_000 : 900_000 },
      revision: 3,
    });
    const baseRpc = fake.admin.rpc.bind(fake.admin);
    let saveDone = false;
    fake.admin.rpc = async (name, args) => {
      if (name === "get_user_ai_oauth_credentials" && saveDone) {
        fake.row.credentials = { access: "new-login-access", refresh: "new-login-refresh", expires: 900_000 };
        fake.row.revision = 42;
      }
      const res = await baseRpc(name, args);
      if (name === "complete_user_ai_oauth_refresh" && res.data === true) {
        saveDone = true;
      }
      return res;
    };
    const deps: CredentialDeps = {
      ...testDeps(fake),
      scope: { kind: "user", userId: "user-1" },
    };

    const result = mode === "proactive"
      ? await getFreshOAuthCredential(deps, "anthropic")
      : await forceRefreshOAuthCredential(deps, "anthropic", 3);
    assertEquals(result, {
      ...(mode === "forced" ? { refreshed: true } : {}),
      apiKey: "api-key-from-new-login-access",
      revision: 42,
    });
  }

  // 2. Post-save get_user_ai_oauth_credentials error never pairs rotated key with an
  //    unverified revision and never calls fail_user_ai_oauth_refresh on the settled lease.
  const transientFake = fakeAdmin({
    credentials: { access: "expired-access", refresh: "old-refresh", expires: 5_000 },
    revision: 3,
  });
  const baseTransientRpc = transientFake.admin.rpc.bind(transientFake.admin);
  let transientSaved = false;
  let transientReadFailed = false;
  transientFake.admin.rpc = async (name, args) => {
    if (name === "get_user_ai_oauth_credentials" && transientSaved && !transientReadFailed) {
      transientReadFailed = true;
      return { data: null, error: { message: "transient post-save error" } } as unknown as { data: unknown; error: null };
    }
    const res = await baseTransientRpc(name, args);
    if (name === "complete_user_ai_oauth_refresh" && res.data === true) {
      transientSaved = true;
    }
    return res;
  };
  const transientDeps: CredentialDeps = {
    ...testDeps(transientFake),
    scope: { kind: "user", userId: "user-1" },
  };
  assertEquals(await getFreshOAuthCredential(transientDeps, "anthropic"), {
    apiKey: "api-key-from-fresh-access-for-old-refresh",
    revision: null,
  });
  assertEquals(transientFake.calls.filter((c) => c.name === "fail_user_ai_oauth_refresh").length, 0);
  assertEquals(transientFake.row.status, "connected");
});

Deno.test("PRRT_kwDOTBx00c7A_YJ9: complete, fail, release, and post-save reread settle through settlementAdmin when request admin aborts", async () => {
  const fake = fakeAdmin({
    credentials: { access: "expired-access", refresh: "old-refresh", expires: 5_000 },
    revision: 7,
  });
  const primaryCalls: string[] = [];
  const settlementCalls: string[] = [];
  let rotationStarted = false;

  const requestAdmin = {
    rpc(name: string, args: Record<string, unknown>) {
      primaryCalls.push(name);
      if (rotationStarted) {
        const aborted = Promise.reject(new DOMException("request aborted", "AbortError"));
        return Object.assign(aborted, { abortSignal: () => aborted });
      }
      const p = fake.admin.rpc(name, args);
      return Object.assign(p, { abortSignal: () => p });
    },
    from: fake.admin.from.bind(fake.admin),
  };

  const settlementAdmin = {
    rpc(name: string, args: Record<string, unknown>) {
      settlementCalls.push(name);
      const p = fake.admin.rpc(name, args);
      return Object.assign(p, { abortSignal: () => p });
    },
    from: fake.admin.from.bind(fake.admin),
  };

  const deps: CredentialDeps = {
    admin: requestAdmin as never,
    settlementAdmin: settlementAdmin as never,
    scope: { kind: "user", userId: "user-1" },
    refresh: async (_provider, refreshToken) => {
      rotationStarted = true;
      return {
        access: `rotated-access-from-${refreshToken}`,
        refresh: "rotated-refresh-2",
        expires: 900_000,
      };
    },
    getApiKey: (_provider, creds) => `api-key-from-${creds.access}`,
    now: () => 5_000,
    sleep: async () => {},
  };

  const result = await getFreshOAuthCredential(deps, "anthropic");
  assertEquals(result, {
    apiKey: "api-key-from-rotated-access-from-old-refresh",
    revision: 8,
  });
  assertEquals(primaryCalls, ["get_user_ai_oauth_credentials", "claim_user_ai_oauth_refresh", "get_user_ai_oauth_credentials"]);
  assertEquals(settlementCalls, ["complete_user_ai_oauth_refresh", "get_user_ai_oauth_credentials"]);
});
