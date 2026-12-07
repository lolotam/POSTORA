import { assert, assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { AiOAuthError } from "../_shared/aiOAuth/errors.ts";
import { handle, type HandlerDeps } from "./handler.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";

function baseDeps(overrides: Partial<HandlerDeps> = {}): HandlerDeps {
  return {
    isAdmin: async () => true,
    oauthEnabled: async () => true,
    listModels: (oauthProvider: string) =>
      oauthProvider === "anthropic"
        ? ["claude-sonnet-4-5", "claude-opus-5"]
        : oauthProvider === "openrouter"
          ? ["anthropic/claude-sonnet-4.5"]
          : ["gpt-5.2-codex"],
    providerInfo: async (providerCode) => ({
      name: providerCode === "claude" ? "Anthropic API" : providerCode === "openrouter" ? "OpenRouter" : "OpenAI API",
      active: providerCode === "claude",
    }),
    providerHasApiKey: async () => true,
    statuses: async () => [
      {
        oauth_provider: "anthropic",
        provider_code: "claude",
        status: "connected",
        account_label: "me@example.com",
        expires_at: "2026-12-01T00:00:00.000Z",
      },
    ],
    start: async () => ({ authorizeUrl: "https://claude.ai/oauth/authorize?x=1" }),
    finish: async () => ({ accountLabel: "me@example.com" }),
    disconnect: async () => {},
    test: async () => ({ ok: true, latency_ms: 123 }),
    logRefusal: async () => {},
    ...overrides,
  };
}

async function callHandler(body: unknown, deps: HandlerDeps, userId: string = USER_ID) {
  const request = new Request("https://example.com/functions/v1/ai-provider-auth", {
    method: "POST",
    headers: { authorization: "Bearer jwt" },
    body: JSON.stringify(body),
  });
  const handlerBody = await request.json();
  return handle(handlerBody, { userId }, deps);
}

Deno.test("non-admin gets 403 and a refusal log row", async () => {
  const refusals: Array<{ action: string; reason: string; userId: string | null }> = [];
  const response = await callHandler({ action: "capabilities" }, baseDeps({
    isAdmin: async () => false,
    logRefusal: async (details) => {
      refusals.push(details);
    },
  }));
  assertEquals(response.status, 403);
  assertEquals(refusals.length, 1);
  assertEquals(refusals[0].action, "capabilities");
  assertEquals(refusals[0].reason, "not_admin");
});

Deno.test("invalid body gets 400", async () => {
  const cases: unknown[] = [
    {},
    { action: "unknown-action" },
    { action: "finish", oauth_provider: "anthropic" }, // pasted missing
    { action: "test", oauth_provider: "anthropic", model_id: "" }, // empty model id
    "not-an-object",
  ];
  for (const body of cases) {
    const response = await callHandler(body, baseDeps());
    assertEquals(response.status, 400, `body: ${JSON.stringify(body)}`);
  }
});

Deno.test("start with flag off returns 409 oauth_disabled", async () => {
  const refusals: Array<{ action: string; reason: string }> = [];
  const response = await callHandler(
    { action: "start", oauth_provider: "anthropic" },
    baseDeps({ oauthEnabled: async () => false, logRefusal: async (d) => { refusals.push(d); } }),
  );
  assertEquals(response.status, 409);
  const body = await response.json();
  assertEquals(body.error, "oauth_disabled");
  assertEquals(refusals[0]?.reason, "oauth_disabled");
});

Deno.test("start answers the authorize URL and the flow the browser needs", async () => {
  const cases: Array<[string, string]> = [
    ["openrouter", "pkce_callback"],
    ["anthropic", "pkce_paste"],
  ];
  for (const [oauthProvider, flow] of cases) {
    const response = await callHandler(
      { action: "start", oauth_provider: oauthProvider },
      baseDeps({ start: async () => ({ authorizeUrl: "https://provider.test/auth?x=1" }) }),
    );
    assertEquals(response.status, 200);
    const body = await response.json();
    assertEquals(body.authorize_url, "https://provider.test/auth?x=1");
    assertEquals(body.flow, flow);
  }
});

Deno.test("capabilities lists every provider with a client, keeps legacy flow compatible, and never includes token fields", async () => {
  const legacyResponse = await callHandler({ action: "capabilities" }, baseDeps());
  assertEquals(legacyResponse.status, 200);
  const legacyBody = await legacyResponse.json();
  const legacyCodex = legacyBody.providers.find((p: { oauth_provider: string }) => p.oauth_provider === "openai-codex");
  assertEquals(legacyCodex.flow, "pkce_paste", "older clients without supports_device_code must still receive pkce_paste for Codex");
  assertEquals(legacyCodex.preferred_flow, "device_code");

  const response = await callHandler({ action: "capabilities", supports_device_code: true }, baseDeps());
  assertEquals(response.status, 200);
  const body = await response.json();
  assertEquals(body.enabled, true);
  const ids = body.providers.map((p: { oauth_provider: string }) => p.oauth_provider);
  assertEquals(ids, ["anthropic", "openai-codex", "openrouter", "kimi-coding", "minimax-code", "zai-coding"]);
  assert(!ids.includes("github-copilot"), "a provider without a client has no sign-in we could drive");
  const text = JSON.stringify(body);
  assert(!/refresh|access|sk-ant/.test(text), "no token-shaped field may appear");
  const anthropic = body.providers[0];
  assertEquals(anthropic.provider_code, "claude");
  assertEquals(anthropic.name, "Anthropic API");
  assertEquals(anthropic.active, true);
  assertEquals(anthropic.flow, "pkce_paste");
  const codex = body.providers.find((p: { oauth_provider: string }) => p.oauth_provider === "openai-codex");
  assertEquals(codex.active, false, "a provider the admin switched off is reported inactive");
  assertEquals(codex.flow, "device_code");
  assertEquals(codex.supports_paste_fallback, true);
  assertEquals(anthropic.status, "connected");
  assertEquals(anthropic.account_label, "me@example.com");
  assertEquals(anthropic.models, ["claude-sonnet-4-5", "claude-opus-5"]);
  const openai = body.providers[1];
  assertEquals(openai.provider_code, "openai");
  assertEquals(openai.status, "not_connected");
  const openrouter = body.providers[2];
  assertEquals(openrouter.provider_code, "openrouter");
  assertEquals(openrouter.name, "OpenRouter");
  assertEquals(openrouter.flow, "pkce_callback");
  assertEquals(openrouter.models, ["anthropic/claude-sonnet-4.5"]);
  const kimi = body.providers.find((p: { oauth_provider: string }) => p.oauth_provider === "kimi-coding");
  assertEquals(kimi.provider_code, "moonshot");
  assertEquals(kimi.flow, "device_code");
  const minimax = body.providers.find((p: { oauth_provider: string }) => p.oauth_provider === "minimax-code");
  assertEquals(minimax.provider_code, "minimax");
  assertEquals(minimax.flow, "device_code");
  const zai = body.providers.find((p: { oauth_provider: string }) => p.oauth_provider === "zai-coding");
  assertEquals(zai.provider_code, "zai");
  assertEquals(zai.flow, "device_code");
});

Deno.test("capabilities works while the flag is off", async () => {
  const response = await callHandler(
    { action: "capabilities" },
    baseDeps({ oauthEnabled: async () => false }),
  );
  assertEquals(response.status, 200);
  const body = await response.json();
  assertEquals(body.enabled, false);
  assertEquals(body.providers.length, 6);
});

Deno.test("capabilities report whether the provider also carries an API key", async () => {
  const response = await callHandler({ action: "capabilities" }, baseDeps({
    providerHasApiKey: async (providerCode) => providerCode === "claude",
  }));
  assertEquals(response.status, 200);
  const body = await response.json();
  const anthropic = body.providers.find((p: { provider_code: string }) => p.provider_code === "claude");
  const openai = body.providers.find((p: { provider_code: string }) => p.provider_code === "openai");
  assertEquals(anthropic.has_api_key, true);
  assertEquals(openai.has_api_key, false);
});

Deno.test("a failed key read leaves the key status unknown", async () => {
  const response = await callHandler({ action: "capabilities" }, baseDeps({
    providerHasApiKey: async () => {
      throw new Error("provider_api_keys unreadable");
    },
  }));
  assertEquals(response.status, 200);
  const body = await response.json();
  for (const provider of body.providers) {
    assertEquals(provider.has_api_key, null, "an unreadable key table is not a missing key");
  }
});

Deno.test("a refused finish answers 400 with its code and logs only the code", async () => {
  const refusals: Array<{ action: string; reason: string; userId: string | null }> = [];
  const response = await callHandler(
    { action: "finish", oauth_provider: "anthropic", pasted: "http://localhost:53692/callback?code=x&state=y" },
    baseDeps({
      finish: async () => {
        throw new AiOAuthError("invalid_state", "login state is unknown, expired or already used");
      },
      logRefusal: async (details) => {
        refusals.push(details);
      },
    }),
  );
  assertEquals(response.status, 400);
  const body = await response.json();
  assertEquals(body.error, "invalid_state");
  assertEquals(refusals, [{ action: "finish", reason: "invalid_state", userId: USER_ID }]);
});

Deno.test("finish returns the connected account label", async () => {
  let finishArgs: { provider: string; pasted: string; userId: string } | null = null;
  const response = await callHandler(
    { action: "finish", oauth_provider: "openai-codex", pasted: "code#state" },
    baseDeps({
      finish: async (provider, pasted, userId) => {
        finishArgs = { provider, pasted, userId };
        return { accountLabel: "dev@example.com" };
      },
    }),
  );
  assertEquals(finishArgs, { provider: "openai-codex", pasted: "code#state", userId: USER_ID });
  assertEquals(response.status, 200);
  const body = await response.json();
  assertEquals(body.status, "connected");
  assertEquals(body.account_label, "dev@example.com");
});

Deno.test("disconnect calls delete and works regardless of the flag", async () => {
  let deleted = "";
  const response = await callHandler(
    { action: "disconnect", oauth_provider: "anthropic" },
    baseDeps({
      oauthEnabled: async () => false,
      disconnect: async (provider) => {
        deleted = provider;
      },
    }),
  );
  assertEquals(response.status, 200);
  const body = await response.json();
  assertEquals(body.status, "not_connected");
  assertEquals(deleted, "anthropic");
});

Deno.test("sync_models refuses a non-admin with 403 and a refusal log row", async () => {
  const refusals: Array<{ action: string; reason: string; userId: string | null }> = [];
  const response = await callHandler({ action: "sync_models", oauth_provider: "anthropic" }, baseDeps({
    isAdmin: async () => false,
    logRefusal: async (details) => {
      refusals.push(details);
    },
  }));
  assertEquals(response.status, 403);
  assertEquals((await response.json()).error, "not_admin");
  assertEquals(refusals, [{ action: "sync_models", reason: "not_admin", userId: USER_ID }]);
});

Deno.test("sync_models refuses a provider the admin switched off with 409 provider_inactive", async () => {
  const refusals: Array<{ action: string; reason: string; userId: string | null }> = [];
  const response = await callHandler({ action: "sync_models", oauth_provider: "anthropic" }, baseDeps({
    providerInfo: async (providerCode) => ({
      name: "Anthropic API",
      active: providerCode !== "claude",
    }),
    logRefusal: async (details) => {
      refusals.push(details);
    },
  }));
  assertEquals(response.status, 409);
  assertEquals((await response.json()).error, "provider_inactive");
  assertEquals(refusals, [{ action: "sync_models", reason: "provider_inactive", userId: USER_ID }]);
});

Deno.test("sync_models refuses a provider that is not connected with 409 not_connected", async () => {
  const refusals: Array<{ action: string; reason: string; userId: string | null }> = [];
  const response = await callHandler({ action: "sync_models", oauth_provider: "openai-codex" }, baseDeps({
    logRefusal: async (details) => {
      refusals.push(details);
    },
  }));
  assertEquals(response.status, 409);
  assertEquals((await response.json()).error, "not_connected");
  assertEquals(refusals, [{ action: "sync_models", reason: "not_connected", userId: USER_ID }]);
});

Deno.test("sync_models answers with the synced catalogue and carries a read problem as a warning", async () => {
  const response = await callHandler({ action: "sync_models", oauth_provider: "anthropic" }, baseDeps({
    listModelsWithStatus: async () => ({
      models: ["claude-sonnet-4-5", "claude-opus-5"],
      syncedAt: "2026-12-01T00:00:00.000Z",
      error: null,
      warning: "Invalid model catalogue response",
    }),
  }));
  assertEquals(response.status, 200);
  // A catalogue that was written is not a failure: the read problem travels
  // as a warning, and the error stays empty.
  assertEquals(await response.json(), {
    models: 2,
    synced_at: "2026-12-01T00:00:00.000Z",
    error: null,
    warning: "Invalid model catalogue response",
  });
});

Deno.test("sync_models answers a failed listing with its stable code and no provider output", async () => {
  const response = await callHandler({ action: "sync_models", oauth_provider: "anthropic" }, baseDeps({
    listModelsWithStatus: async () => {
      throw new AiOAuthError("refresh_failed", "the stored token expired at 12:00");
    },
  }));
  assertEquals(response.status, 200);
  const body = await response.json();
  assertEquals(body.error, "refresh_failed");
  assertEquals(body.models, 0);
});

Deno.test("test returns ok and latency when the provider answers", async () => {
  const response = await callHandler(
    { action: "test", oauth_provider: "anthropic", model_id: "claude-sonnet-4-5" },
    baseDeps({ test: async () => ({ ok: true, latency_ms: 456 }) }),
  );
  assertEquals(response.status, 200);
  const body = await response.json();
  assertEquals(body.ok, true);
  assertEquals(body.latency_ms, 456);
});

Deno.test("start_device returns attempt_id, verification_uri, user_code, and interval", async () => {
  const response = await callHandler(
    { action: "start_device", oauth_provider: "openai-codex" },
    baseDeps({
      startDevice: async () => ({
        attemptId: "attempt-1",
        verificationUri: "https://auth.openai.com/codex/device",
        userCode: "ABCD-1234",
        intervalSec: 5,
        expiresAt: "2026-12-01T00:15:00.000Z",
      }),
    }),
  );
  assertEquals(response.status, 200);
  const body = await response.json();
  assertEquals(body, {
    attempt_id: "attempt-1",
    verification_uri: "https://auth.openai.com/codex/device",
    user_code: "ABCD-1234",
    interval_sec: 5,
    expires_at: "2026-12-01T00:15:00.000Z",
  });
});

Deno.test("start_device maps device_not_enabled to 400 and poll maps poll_too_fast to 429 with refusal logs", async () => {
  const refusals: Array<{ action: string; reason: string; userId: string | null }> = [];
  const notEnabled = await callHandler(
    { action: "start_device", oauth_provider: "openai-codex" },
    baseDeps({
      startDevice: async () => {
        throw new AiOAuthError("device_not_enabled", "disabled in ChatGPT settings");
      },
      logRefusal: async (details) => {
        refusals.push(details);
      },
    }),
  );
  assertEquals(notEnabled.status, 400);
  assertEquals((await notEnabled.json()).error, "device_not_enabled");

  const tooFast = await callHandler(
    { action: "poll", oauth_provider: "kimi-coding", attempt_id: "attempt-1" },
    baseDeps({
      pollDevice: async () => {
        throw new AiOAuthError("poll_too_fast", "slow down");
      },
      logRefusal: async (details) => {
        refusals.push(details);
      },
    }),
  );
  assertEquals(tooFast.status, 429);
  assertEquals((await tooFast.json()).error, "poll_too_fast");
  assertEquals(refusals, [
    { action: "start_device", reason: "device_not_enabled", userId: USER_ID },
    { action: "poll", reason: "poll_too_fast", userId: USER_ID },
  ]);
});

Deno.test("poll logs expired and denied outcomes via logRefusal before returning status", async () => {
  for (const status of ["expired", "denied"] as const) {
    const refusals: Array<{ action: string; reason: string; userId: string | null }> = [];
    const response = await callHandler(
      { action: "poll", oauth_provider: "openai-codex", attempt_id: "attempt-secret-id" },
      baseDeps({
        pollDevice: async () => ({ status, message: `Device login ${status}` }),
        logRefusal: async (details) => {
          refusals.push(details);
        },
      }),
    );
    assertEquals(response.status, 200);
    assertEquals(await response.json(), { status, message: `Device login ${status}` });
    assertEquals(refusals, [{ action: "poll", reason: status, userId: USER_ID }]);
  }
});

Deno.test("poll returns connected and triggers onConnected model sync without failing on sync error", async () => {
  let synced = "";
  const response = await callHandler(
    { action: "poll", oauth_provider: "kimi-coding", attempt_id: "attempt-1" },
    baseDeps({
      pollDevice: async () => ({ status: "connected", accountLabel: null }),
      onConnected: async (p) => {
        synced = p;
        throw new Error("listing unavailable");
      },
    }),
  );
  assertEquals(response.status, 200);
  assertEquals(synced, "kimi-coding");
  assertEquals(await response.json(), { status: "connected", account_label: null });
});

Deno.test("capabilities keeps cached models and surfaces models_error when live listing fails", async () => {
  const response = await callHandler(
    { action: "capabilities" },
    baseDeps({
      listModelsWithStatus: async (oauthProvider) => ({
        models: oauthProvider === "anthropic" ? ["claude-sonnet-4-5"] : [],
        syncedAt: "2026-12-01T00:00:00.000Z",
        error: oauthProvider === "anthropic" ? "HTTP 401" : null,
      }),
    }),
  );
  assertEquals(response.status, 200);
  const body = await response.json();
  const anthropic = body.providers.find((p: { oauth_provider: string }) => p.oauth_provider === "anthropic");
  assertEquals(anthropic.models, ["claude-sonnet-4-5"]);
  assertEquals(anthropic.models_error, "HTTP 401");
  assertEquals(anthropic.models_synced_at, "2026-12-01T00:00:00.000Z");
});

Deno.test("capabilities with flag off disables live refresh and forces connected=false to listModelsWithStatus", async () => {
  const seenCalls: Array<{ provider: string; connected: boolean; forceRefresh: boolean }> = [];
  const response = await callHandler(
    { action: "capabilities", refresh_models: true },
    baseDeps({
      oauthEnabled: async () => false,
      listModelsWithStatus: async (oauthProvider, connected, forceRefresh) => {
        seenCalls.push({ provider: oauthProvider, connected, forceRefresh: forceRefresh === true });
        return {
          models: oauthProvider === "anthropic" ? ["claude-cached-1"] : [],
          syncedAt: "2026-12-01T00:00:00.000Z",
          error: null,
        };
      },
    }),
  );
  assertEquals(response.status, 200);
  const body = await response.json();
  assertEquals(body.enabled, false);
  assertEquals(seenCalls.length, 6);
  for (const call of seenCalls) {
    assertEquals(call.connected, false, `${call.provider} must not run live listing when flag is off`);
    assertEquals(call.forceRefresh, false, `${call.provider} must not force refresh when flag is off`);
  }
  const anthropic = body.providers.find((p: { oauth_provider: string }) => p.oauth_provider === "anthropic");
  assertEquals(anthropic.status, "connected");
  assertEquals(anthropic.models, ["claude-cached-1"]);
});

Deno.test("capabilities skips live refresh for inactive providers and redacts unexpected model-list exceptions", async () => {
  const seen: Array<{ provider: string; connected: boolean; forceRefresh: boolean }> = [];
  const response = await callHandler(
    { action: "capabilities", refresh_models: true },
    baseDeps({
      statuses: async () => [
        {
          oauth_provider: "anthropic",
          provider_code: "claude",
          status: "connected",
          account_label: "a@b.com",
          expires_at: null,
        },
        {
          oauth_provider: "openai-codex",
          provider_code: "openai",
          status: "connected",
          account_label: "c@d.com",
          expires_at: null,
        },
      ],
      providerInfo: async (code) => ({ name: code, active: code === "claude" }),
      listModelsWithStatus: async (oauthProvider, connected, forceRefresh) => {
        seen.push({ provider: oauthProvider, connected, forceRefresh: forceRefresh === true });
        if (oauthProvider === "anthropic") {
          throw new Error("Bearer secret-token-leaked-in-exception");
        }
        return { models: ["cached-codex"], syncedAt: null, error: null };
      },
    }),
  );
  assertEquals(response.status, 200);
  const body = await response.json();
  const codexCall = seen.find((c) => c.provider === "openai-codex");
  assertEquals(codexCall?.connected, false, "inactive connected provider must not refresh credentials");
  assertEquals(codexCall?.forceRefresh, false);
  const claude = body.providers.find((p: { oauth_provider: string }) => p.oauth_provider === "anthropic");
  assertEquals(claude.models_error, "model_list_failed");
  assert(!JSON.stringify(body).includes("secret-token-leaked-in-exception"));
});

Deno.test("cancel_device forwards attempt_id, login does not block on slow model sync, and terminal poll does not stall on slow audit log", async () => {
  const cancelled: Array<{ provider: string; attemptId: string | undefined; userId: string }> = [];
  const cancelRes = await callHandler(
    { action: "cancel_device", oauth_provider: "openai-codex", attempt_id: "att-cancel-1" },
    baseDeps({
      cancelDevice: async (provider, attemptId, userId) => {
        cancelled.push({ provider, attemptId, userId });
      },
    }),
  );
  assertEquals(cancelRes.status, 200);
  assertEquals(await cancelRes.json(), { status: "cancelled" });
  assertEquals(cancelled, [{ provider: "openai-codex", attemptId: "att-cancel-1", userId: USER_ID }]);

  const scheduled: Promise<unknown>[] = [];
  const hangingPoll = await Promise.race([
    callHandler(
      { action: "poll", oauth_provider: "kimi-coding", attempt_id: "att-1" },
      baseDeps({
        pollDevice: async () => ({ status: "connected", accountLabel: "u" }),
        onConnected: () => new Promise<void>(() => {}),
        scheduleBackground: (work) => {
          scheduled.push(work);
        },
      }),
    ),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 150)),
  ]);
  assert(hangingPoll !== null, "poll connected must return immediately without waiting on onConnected");
  assertEquals(hangingPoll.status, 200);
  assertEquals(scheduled.length, 1);

  const terminalPoll = await Promise.race([
    callHandler(
      { action: "poll", oauth_provider: "kimi-coding", attempt_id: "att-2" },
      baseDeps({
        pollDevice: async () => ({ status: "expired", message: "Expired" }),
        logRefusal: () => new Promise<void>(() => {}),
      }),
    ),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 600)),
  ]);
  assert(terminalPoll !== null, "terminal poll must not stall when audit log hangs");
  assertEquals(terminalPoll.status, 200);
  assertEquals(await terminalPoll.json(), { status: "expired", message: "Expired" });
});
