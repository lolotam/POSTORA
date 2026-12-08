import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { USER_OAUTH_PROVIDERS, type UserOAuthProviderId } from "../_shared/aiOAuth/clients.ts";
import { AiOAuthError } from "../_shared/aiOAuth/errors.ts";
import {
  createUserAuthRateLimiter,
  type HandlerDeps,
  handleUserAiProviderAuth,
  type UserOAuthStatusRow,
} from "./handler.ts";

const VERIFIED_USER = "11111111-1111-4111-8111-111111111111";

function createFixture(overrides: Partial<HandlerDeps> = {}) {
  let currentNow = Date.UTC(2026, 11, 8, 12, 0, 0);
  const refusals: Array<{
    action: string;
    reason: string;
    userId: string | null;
    oauthProvider?: string;
    status: number;
    detail?: string;
  }> = [];
  const calls: Array<{ op: string; args: unknown[] }> = [];

  const defaultRow: UserOAuthStatusRow = {
    oauth_provider: "anthropic",
    provider_code: "claude",
    status: "connected",
    account_label: "user@example.com",
    expires_at: "2027-01-01T00:00:00.000Z",
    revision: 3,
    connected_at: "2026-12-08T00:00:00.000Z",
    updated_at: "2026-12-08T00:00:00.000Z",
  };

  const deps: HandlerDeps = {
    serviceRoleKey: "service-role-secret",
    anonClient: (authorization) => ({
      auth: {
        getUser: () =>
          Promise.resolve(
            authorization === "Bearer valid-jwt"
              ? { data: { user: { id: VERIFIED_USER } }, error: null }
              : { data: { user: null }, error: { message: "bad jwt" } },
          ),
      },
    }),
    now: () => currentNow,
    rateLimit: createUserAuthRateLimiter(),
    readPolicy: async (userId) => {
      calls.push({ op: "readPolicy", args: [userId] });
      return { enabled: true, allowedProviders: [...USER_OAUTH_PROVIDERS] };
    },
    statuses: async (userId) => {
      calls.push({ op: "statuses", args: [userId] });
      return [defaultRow];
    },
    start: async (provider, userId) => {
      calls.push({ op: "start", args: [provider, userId] });
      return { authorizeUrl: `https://auth.example/${provider}` };
    },
    finish: async (provider, pasted, userId) => {
      calls.push({ op: "finish", args: [provider, pasted, userId] });
      return { accountLabel: "user@example.com" };
    },
    startDevice: async (provider, userId) => {
      calls.push({ op: "startDevice", args: [provider, userId] });
      return {
        attemptId: "attempt-1",
        verificationUri: "https://verify.example/device",
        userCode: "ABCD-EFGH",
        intervalSec: 5,
        expiresAt: "2026-12-08T12:15:00.000Z",
      };
    },
    pollDevice: async (provider, attemptId, userId) => {
      calls.push({ op: "pollDevice", args: [provider, attemptId, userId] });
      return { status: "pending", intervalSec: 5 };
    },
    cancelDevice: async (provider, attemptId, userId) => {
      calls.push({ op: "cancelDevice", args: [provider, attemptId, userId] });
    },
    disconnect: async (provider, userId) => {
      calls.push({ op: "disconnect", args: [provider, userId] });
      return true;
    },
    testConnection: async (provider, userId, modelId) => {
      calls.push({ op: "testConnection", args: [provider, userId, modelId] });
      return { ok: true, model: modelId ?? "claude-sonnet-4-5" };
    },
    listModels: async (provider, userId, revision) => {
      calls.push({ op: "listModels", args: [provider, userId, revision] });
      return {
        models: [{ id: "m-1", name: "Model 1", description: null, contextWindow: 128_000 }],
        source: "live",
      };
    },
    logRefusal: async (details) => {
      refusals.push(details);
    },
    ...overrides,
  };

  const run = (body: unknown, token = "valid-jwt", method = "POST") =>
    handleUserAiProviderAuth(
      new Request("https://edge.invalid/functions/v1/user-ai-provider-auth", {
        method,
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      }),
      deps,
      () => Promise.resolve(body),
    );

  return {
    deps,
    refusals,
    calls,
    run,
    advanceMs: (ms: number) => {
      currentNow += ms;
    },
  };
}

Deno.test("auth refuses missing, invalid, and service-role tokens before body parsing and logs refusal", async () => {
  for (const [token, expectedStatus, expectedReason] of [
    ["", 401, "unauthenticated"],
    ["bad-jwt", 401, "unauthenticated"],
    ["service-role-secret", 403, "service_role_token"],
  ] as const) {
    const f = createFixture();
    let bodyParsed = false;
    const res = await handleUserAiProviderAuth(
      new Request("https://edge.invalid/functions/v1/user-ai-provider-auth", {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      }),
      f.deps,
      () => {
        bodyParsed = true;
        return Promise.resolve({ action: "capabilities" });
      },
    );
    assertEquals(res.status, expectedStatus);
    assertEquals(res.body, { error: expectedReason });
    assertEquals(bodyParsed, false);
    assertEquals(f.calls, []);
    assertEquals(f.refusals.length, 1);
    assertEquals(f.refusals[0].reason, expectedReason);
    assert(!JSON.stringify(f.refusals).includes("service-role-secret"));
  }
});

Deno.test("xai and unknown providers are refused before any database call without logging untrusted provider string", async () => {
  const f = createFixture();
  const res = await f.run({ action: "start", oauth_provider: "xai", user_id: "attacker" });
  assertEquals(res.status, 400);
  assertEquals(res.body, { error: "unknown_provider" });
  assertEquals(f.calls, []);
  assertEquals(f.refusals.length, 1);
  assertEquals(f.refusals[0].reason, "unknown_provider");
  assertEquals(f.refusals[0].oauthProvider, undefined);
});

Deno.test("body user_id is ignored across every action and verified JWT userId is enforced", async () => {
  const f = createFixture();
  await f.run({ action: "capabilities", user_id: "attacker" });
  await f.run({ action: "start", oauth_provider: "anthropic", user_id: "attacker" });
  await f.run({ action: "finish", oauth_provider: "anthropic", pasted: "code#state", user_id: "attacker" });
  await f.run({ action: "start_device", oauth_provider: "openai-codex", user_id: "attacker" });
  await f.run({ action: "poll", oauth_provider: "openai-codex", attempt: "att-1", user_id: "attacker" });
  await f.run({ action: "cancel_device", oauth_provider: "openai-codex", attempt: "att-1", user_id: "attacker" });
  await f.run({ action: "test", oauth_provider: "anthropic", user_id: "attacker" });
  await f.run({ action: "list_models", oauth_provider: "anthropic", user_id: "attacker" });
  await f.run({ action: "disconnect", oauth_provider: "anthropic", user_id: "attacker" });

  assert(!JSON.stringify(f.calls).includes("attacker"));
  assert(f.calls.every((c) => c.args.includes(VERIFIED_USER)));
});

Deno.test("capabilities exposes all 6 providers with supports_tools, fallback_flow, and connection without secrets", async () => {
  const f = createFixture();
  const res = await f.run({ action: "capabilities" });
  assertEquals(res.status, 200);
  const body = res.body as {
    enabled: boolean;
    providers: Array<{
      oauth_provider: UserOAuthProviderId;
      provider_code: string;
      flow: string;
      fallback_flow: string | null;
      enabled: boolean;
      supports_tools: boolean;
      connection: Record<string, unknown> | null;
    }>;
  };
  assertEquals(body.enabled, true);
  assertEquals(body.providers.map((p) => p.oauth_provider), [...USER_OAUTH_PROVIDERS]);
  const openrouter = body.providers.find((p) => p.oauth_provider === "openrouter")!;
  assertEquals(openrouter.supports_tools, true);
  assertEquals(openrouter.flow, "pkce_callback");
  const codex = body.providers.find((p) => p.oauth_provider === "openai-codex")!;
  assertEquals(codex.supports_tools, false);
  assertEquals(codex.fallback_flow, "pkce_paste");
  const anthropic = body.providers.find((p) => p.oauth_provider === "anthropic")!;
  assertEquals(anthropic.supports_tools, false);
  assertEquals(anthropic.connection, {
    status: "connected",
    account_label: "user@example.com",
    expires_at: "2027-01-01T00:00:00.000Z",
    connected_at: "2026-12-08T00:00:00.000Z",
  });
  assert(!JSON.stringify(body).includes("revision"));
  assert(!JSON.stringify(body).includes("credentials_secret_id"));
});

Deno.test("flag/status read failures return 503 with refusal log, never empty or disconnected", async () => {
  const flagFail = createFixture({
    readPolicy: async () => {
      throw new Error("db timeout");
    },
  });
  const r1 = await flagFail.run({ action: "capabilities" });
  assertEquals(r1, { status: 503, body: { error: "flag_read_failed" } });
  assertEquals(flagFail.refusals[0].reason, "flag_read_failed");

  const statusFail = createFixture({
    statuses: async () => {
      throw new Error("db timeout");
    },
  });
  const r2 = await statusFail.run({ action: "capabilities" });
  assertEquals(r2, { status: 503, body: { error: "status_read_failed" } });
  assertEquals(statusFail.refusals[0].reason, "status_read_failed");
});

Deno.test("flags gate start/finish/start_device/poll while disconnect, cancel_device, and capabilities ignore flags", async () => {
  const off = createFixture({
    readPolicy: async () => ({ enabled: false, allowedProviders: [...USER_OAUTH_PROVIDERS] }),
  });
  for (const body of [
    { action: "start", oauth_provider: "anthropic" },
    { action: "finish", oauth_provider: "anthropic", pasted: "code#state" },
    { action: "start_device", oauth_provider: "openai-codex" },
    { action: "poll", oauth_provider: "openai-codex", attempt: "att-1" },
  ]) {
    const res = await off.run(body);
    assertEquals(res, { status: 409, body: { error: "flag_off" } });
  }
  assertEquals((await off.run({ action: "disconnect", oauth_provider: "anthropic" })).status, 200);
  assertEquals((await off.run({ action: "cancel_device", oauth_provider: "openai-codex", attempt: "a" })).status, 200);
  assertEquals((await off.run({ action: "capabilities" })).status, 200);

  const blocked = createFixture({
    readPolicy: async () => ({ enabled: true, allowedProviders: ["openrouter"] }),
  });
  const res = await blocked.run({ action: "start", oauth_provider: "anthropic" });
  assertEquals(res, { status: 409, body: { error: "provider_disabled" } });
  assertEquals(blocked.refusals.at(-1)?.reason, "provider_disabled");
});

Deno.test("poll maps poll_too_fast to slow_down, connected returns connection, and expired/denied log refusals", async () => {
  const slow = createFixture({
    pollDevice: async () => {
      throw new AiOAuthError("poll_too_fast", "wait 5s");
    },
  });
  assertEquals(await slow.run({ action: "poll", oauth_provider: "openai-codex", attempt: "a1" }), {
    status: 200,
    body: { status: "slow_down" },
  });

  const ok = createFixture({
    pollDevice: async () => ({ status: "connected", accountLabel: "user@example.com" }),
  });
  const connected = await ok.run({ action: "poll", oauth_provider: "anthropic".replace("anthropic", "openai-codex"), attempt: "a1" });
  assertEquals(connected.status, 200);
  assertEquals((connected.body as { status: string }).status, "connected");

  const expired = createFixture({
    pollDevice: async () => ({ status: "expired", message: "Device login expired" }),
  });
  const expRes = await expired.run({ action: "poll", oauth_provider: "kimi-coding", attempt: "a1" });
  assertEquals(expRes.status, 200);
  assertEquals((expRes.body as { status: string }).status, "expired");
  assertEquals(expired.refusals[0].reason, "state_expired");
});

Deno.test("rate limiting enforces 10/10m for start/finish/start_device/test, 20/10m for list_models, and unlimited for capabilities/disconnect/cancel_device", async () => {
  const f = createFixture();
  for (let i = 0; i < 10; i++) {
    assertEquals((await f.run({ action: "start", oauth_provider: "anthropic" })).status, 200);
  }
  const limited = await f.run({ action: "start", oauth_provider: "anthropic" });
  assertEquals(limited, { status: 429, body: { error: "rate_limited" } });
  assertEquals(f.refusals.at(-1)?.reason, "rate_limited");

  for (let i = 0; i < 20; i++) {
    assertEquals((await f.run({ action: "list_models", oauth_provider: "anthropic" })).status, 200);
  }
  assertEquals((await f.run({ action: "list_models", oauth_provider: "anthropic" })).status, 429);

  // Unlimited actions still succeed after rate limits above
  for (let i = 0; i < 25; i++) {
    assertEquals((await f.run({ action: "capabilities" })).status, 200);
    assertEquals((await f.run({ action: "disconnect", oauth_provider: "anthropic" })).status, 200);
    assertEquals((await f.run({ action: "cancel_device", oauth_provider: "openai-codex" })).status, 200);
  }

  f.advanceMs(10 * 60_000 + 1);
  assertEquals((await f.run({ action: "start", oauth_provider: "anthropic" })).status, 200);
});

Deno.test("canary redaction: secrets, codes, verifiers, and state in errors never appear in logs or response bodies", async () => {
  const canaryCode = "canary-auth-code-9911";
  const canaryVerifier = "canary-verifier-8822";
  const canaryState = "canary-state-7733";
  const canaryToken = ["sk", "ant", "canary", "secret", "token", "6644"].join("-");
  const pasted = `https://example.invalid/cb?code=${canaryCode}&state=${canaryState}&code_verifier=${canaryVerifier}&access_token=${canaryToken}`;

  const f = createFixture({
    finish: async () => {
      throw new AiOAuthError(
        "exchange_failed",
        `upstream rejected code=${canaryCode} state=${canaryState} code_verifier=${canaryVerifier} Bearer ${canaryToken}`,
      );
    },
  });

  const res = await f.run({ action: "finish", oauth_provider: "anthropic", pasted });
  assertEquals(res.status, 400);
  assertEquals(res.body, { error: "exchange_failed" });

  const combined = JSON.stringify([res, f.refusals]);
  for (const canary of [canaryCode, canaryVerifier, canaryState, canaryToken]) {
    assert(!combined.includes(canary), `canary ${canary} leaked in response or logs`);
  }
});

Deno.test("test and list_models failures write refusal log rows with sanitized errors", async () => {
  const connectedStatuses = async () => [{
    oauth_provider: "openrouter",
    provider_code: "openrouter",
    status: "connected",
    account_label: "user@example.com",
    expires_at: null,
    revision: 2,
    connected_at: "2026-12-08T00:00:00Z",
    updated_at: "2026-12-08T00:00:00Z",
  }];

  const listFailureFixture = createFixture({
    statuses: connectedStatuses,
    listModels: async () => {
      throw new Error("upstream /models returned 502 Bearer secret-token-abc");
    },
  });
  const listRes = await listFailureFixture.run({ action: "list_models", oauth_provider: "openrouter" });
  assertEquals(listRes.status, 503);
  assertEquals(listRes.body, { error: "exchange_failed" });
  assertEquals(listFailureFixture.refusals.at(-1)?.action, "list_models");
  assertEquals(listFailureFixture.refusals.at(-1)?.reason, "exchange_failed");

  const testFailureFixture = createFixture({
    statuses: connectedStatuses,
    testConnection: async () => {
      throw new AiOAuthError("reauth_required", "stored token expired");
    },
  });
  const testRes = await testFailureFixture.run({ action: "test", oauth_provider: "openrouter" });
  assertEquals(testRes.status, 409);
  assertEquals(testRes.body, { error: "not_connected" });
  assertEquals(testFailureFixture.refusals.at(-1)?.action, "test");
  assertEquals(testFailureFixture.refusals.at(-1)?.reason, "not_connected");
});
