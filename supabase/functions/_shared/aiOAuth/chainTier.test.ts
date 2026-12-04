import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  callOAuthTier,
  clearOAuthTierCatalogCache,
  isActiveOAuthTierModel,
  isOAuthTierModel,
  OAUTH_CATALOG_CACHE_TTL_MS,
} from "./chainTier.ts";
import { defaultCredentialDeps, type CredentialDeps } from "./credentials.ts";
import { defaultPiCallDeps, type PiCallDeps } from "./piCall.ts";

const MODEL_ID = "anthropic/claude-sonnet-4.5";

/** An admin client that only answers the credential read. */
function fakeAdmin(credentials: Record<string, unknown>) {
  return {
    rpc(name: string) {
      if (name === "get_ai_oauth_credentials") {
        const response = Promise.resolve({ data: { ...credentials, status: "connected" }, error: null });
        return Object.assign(response, { abortSignal: () => response });
      }
      return Promise.resolve({ data: null, error: null });
    },
    from() {
      throw new Error("a tier must not read a table");
    },
  };
}

/** The OpenRouter credential: a permanent key, no refresh token. */
function openRouterCredentialDeps(): CredentialDeps {
  return {
    ...defaultCredentialDeps(
      fakeAdmin({ access: "sk-or-v1-key", refresh: "", expires: 8_640_000_000_000_000 }) as never,
    ),
    now: () => 5_000,
    sleep: async () => {},
  };
}

interface Captured {
  provider: string;
  modelId: string;
  apiKey: string;
}

function capturePi(): { pi: PiCallDeps; captured: Captured } {
  const captured: Captured = { provider: "", modelId: "", apiKey: "" };
  const pi: PiCallDeps = {
    getModel: (provider, modelId) => {
      captured.provider = provider;
      captured.modelId = modelId;
      return { provider, id: modelId };
    },
    complete: async (_model, _context, options) => {
      captured.apiKey = options.apiKey;
      return {
        content: [{ type: "text", text: "ok" }],
        stopReason: "stop",
        usage: { input: 1, output: 1, totalTokens: 2 },
      };
    },
  };
  return { pi, captured };
}

Deno.test("an openrouter tier calls pi-ai's openrouter provider with the stored key", async () => {
  const { pi, captured } = capturePi();

  const outcome = await callOAuthTier(
    undefined,
    { provider: "openrouter", model: MODEL_ID },
    { messages: [{ role: "user", content: "hi" }] },
    5_000,
    {
      credentials: openRouterCredentialDeps(),
      pi,
      enabled: async () => true,
      providerActive: async () => true,
    },
  );

  assert("response" in outcome, `the tier must answer, got ${JSON.stringify(outcome)}`);
  assertEquals(captured.provider, "openrouter");
  assertEquals(captured.modelId, MODEL_ID);
  // The stored OpenRouter key IS the api key pi-ai sends.
  assertEquals(captured.apiKey, "sk-or-v1-key");
});

Deno.test("pi-ai knows the openrouter models a tier may name", () => {
  assertEquals(isOAuthTierModel("openrouter", MODEL_ID), true);
  assertEquals(isOAuthTierModel("openrouter", "not-a-model"), false);
  assert(defaultPiCallDeps().getModel("openrouter", MODEL_ID) !== undefined);
});

Deno.test("a provider without a client is refused before anything else happens", async () => {
  const outcome = await callOAuthTier(
    undefined,
    { provider: "bedrock", model: "claude-4" },
    { messages: [{ role: "user", content: "hi" }] },
    5_000,
    { enabled: async () => true, providerActive: async () => true },
  );

  assertEquals(outcome, { error: "oauth_unsupported_provider" });
});

Deno.test("curated MiniMax and Z.ai models are accepted as OAuth tier models", () => {
  assertEquals(isOAuthTierModel("zai", "glm-4.6"), true);
  assertEquals(isOAuthTierModel("minimax", "MiniMax-M3.1-Flash"), true);
  assertEquals(isOAuthTierModel("zai", "not-a-model"), false);
});

Deno.test("callOAuthTier preserves sanitized error detail on 422 response_invalid", async () => {
  const secret = "secret-kimi-token";
  const outcome = await callOAuthTier(
    undefined,
    { provider: "openrouter", model: MODEL_ID },
    { messages: [{ role: "user", content: "hi" }] },
    5_000,
    {
      credentials: {
        ...defaultCredentialDeps(
          fakeAdmin({ access: secret, refresh: "", expires: 8_640_000_000_000_000 }) as never,
        ),
        now: () => 5_000,
        sleep: async () => {},
      },
      pi: {
        getModel: (provider, modelId) => ({ provider, id: modelId }),
        complete: async () => ({
          content: [{ type: "text", text: "" }],
          stopReason: "stop",
          usage: { input: 1, output: 0, totalTokens: 1 },
        }),
      },
      enabled: async () => true,
      providerActive: async () => true,
    },
  );

  assertEquals("error" in outcome, true);
  if ("error" in outcome) {
    assertEquals(outcome.error, "oauth_response_invalid");
    assert(outcome.detail?.includes("empty text output"));
    assertEquals(outcome.upstreamStatus, 200);
    assert(!outcome.detail?.includes(secret));
  }
});

Deno.test("callOAuthTier returns oauth_model_unsupported for unlisted models and allows synced ai_models oauth rows", async () => {
  clearOAuthTierCatalogCache();
  const adminWithModel = (models: Array<{ model_id: string; name?: string; context_limit?: number }>) => ({
    from(table: string) {
      if (table === "ai_providers") {
        return {
          select: () => ({
            eq: () => {
              const q = {
                abortSignal: () => q,
                maybeSingle: async () => ({ data: { id: "prov-zai" }, error: null }),
              };
              return q;
            },
          }),
        };
      }
      if (table === "ai_models") {
        return {
          select: () => {
            const q = {
              eq: () => q,
              abortSignal: () => q,
              then: (resolve: (v: { data: unknown[]; error: null }) => void) => resolve({ data: models, error: null }),
            };
            return q;
          },
        };
      }
      if (table === "system_settings") {
        return {
          select: () => ({
            eq: () => {
              const q = {
                abortSignal: () => q,
                maybeSingle: async () => ({ data: { value: { at: "2026-12-01T00:00:00.000Z" } }, error: null }),
              };
              return q;
            },
          }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  });

  const unsupported = await callOAuthTier(
    adminWithModel([{ model_id: "glm-4.7" }]) as never,
    { provider: "zai", model: "nonexistent-zai-model" },
    { messages: [{ role: "user", content: "hi" }] },
    5_000,
    { enabled: async () => true, providerActive: async () => true },
  );
  assertEquals(unsupported, { error: "oauth_model_unsupported" });

  // Synced model reaches credential gate (does not fail with oauth_model_unsupported).
  const allowed = await callOAuthTier(
    adminWithModel([{ model_id: "glm-4.7", context_limit: 128_000 }]) as never,
    { provider: "zai", model: "glm-4.7" },
    { messages: [{ role: "user", content: "hi" }] },
    5_000,
    { enabled: async () => false, providerActive: async () => true },
  );
  assertEquals(allowed, { error: "oauth_disabled" });
});

Deno.test("catalogue read failures and timeouts surface as read errors, never as model rejection", async () => {
  clearOAuthTierCatalogCache();
  const failingCatalogAdmin = (mode: "error" | "stalled") => ({
    from(table: string) {
      if (table === "ai_providers") {
        return {
          select: () => ({
            eq: () => {
              const q = {
                abortSignal: () => q,
                maybeSingle: async () => ({ data: { id: "prov-kimi" }, error: null }),
              };
              return q;
            },
          }),
        };
      }
      if (table === "ai_models") {
        const q = {
          select: () => q,
          eq: () => q,
          abortSignal: () => q,
          maybeSingle: () =>
            mode === "error"
              ? Promise.resolve({ data: null, error: { message: "db error" } })
              : new Promise(() => {}),
          then: (resolve: (v: { data: null; error: { message: string } }) => void) =>
            mode === "error" ? resolve({ data: null, error: { message: "db error" } }) : undefined,
        };
        return q;
      }
      if (table === "system_settings") {
        return {
          select: () => ({
            eq: () => {
              const q = {
                abortSignal: () => q,
                maybeSingle: async () => ({ data: null, error: null }),
              };
              return q;
            },
          }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  });

  await assertRejects(
    () => isActiveOAuthTierModel(failingCatalogAdmin("error") as never, "moonshot", "kimi-k2-live"),
    Error,
    "AI model catalog read failed",
  );

  const tierReadFailed = await callOAuthTier(
    failingCatalogAdmin("error") as never,
    { provider: "moonshot", model: "kimi-k2-live" },
    { messages: [{ role: "user", content: "hi" }] },
    5_000,
    { enabled: async () => true, providerActive: async () => true },
  );
  assertEquals(tierReadFailed, { error: "oauth_configuration_read_failed" });

  const tierTimedOut = await callOAuthTier(
    failingCatalogAdmin("stalled") as never,
    { provider: "moonshot", model: "kimi-k2-live" },
    { messages: [{ role: "user", content: "hi" }] },
    15,
    { enabled: async () => true, providerActive: async () => true },
  );
  assertEquals(tierTimedOut, { error: "oauth_request_timeout" });
});

Deno.test("callOAuthTier resolves unsynced curated fallback models matching the picker, preserves upstream 422s, and sanitizes exception tokens", async () => {
  clearOAuthTierCatalogCache();
  const unsyncedAdmin = {
    from(table: string) {
      if (table === "ai_providers") {
        return {
          select: () => ({
            eq: () => {
              const q = { abortSignal: () => q, maybeSingle: async () => ({ data: { id: "prov-zai" }, error: null }) };
              return q;
            },
          }),
        };
      }
      if (table === "ai_models") {
        const q = {
          select: () => q,
          eq: () => q,
          abortSignal: () => q,
          then: (resolve: (v: { data: unknown[]; error: null }) => void) => resolve({ data: [], error: null }),
        };
        return q;
      }
      if (table === "system_settings") {
        return {
          select: () => ({
            eq: () => {
              const q = { abortSignal: () => q, maybeSingle: async () => ({ data: null, error: null }) };
              return q;
            },
          }),
        };
      }
      throw new Error(`unexpected ${table}`);
    },
  };

  // Unsynced Z.ai curated fallback model `glm-4.7` passes model gate and reaches credential check.
  const fallbackAllowed = await callOAuthTier(
    unsyncedAdmin as never,
    { provider: "zai", model: "glm-4.7" },
    { messages: [{ role: "user", content: "hi" }] },
    5_000,
    { enabled: async () => false, providerActive: async () => true },
  );
  assertEquals(fallbackAllowed, { error: "oauth_disabled" });

  // Raw exception carrying a Bearer token must be redacted before entering attempt detail.
  const secretBearer = ["sk", "ant", "secret", "token", "value", "123"].join("-");
  let getModelCalls = 0;
  const thrownOutcome = await callOAuthTier(
    undefined,
    { provider: "openrouter", model: MODEL_ID },
    { messages: [{ role: "user", content: "hi" }] },
    5_000,
    {
      credentials: openRouterCredentialDeps(),
      pi: {
        getModel: (provider, modelId) => {
          getModelCalls++;
          if (getModelCalls > 1) {
            throw new Error(`boom with Bearer ${secretBearer}`);
          }
          return { provider, id: modelId };
        },
        complete: async () => ({
          content: [{ type: "text", text: "ok" }],
          stopReason: "stop",
          usage: { input: 1, output: 1, totalTokens: 2 },
        }),
      },
      enabled: async () => true,
      providerActive: async () => true,
    },
  );
  assertEquals("error" in thrownOutcome, true);
  if ("error" in thrownOutcome) {
    assertEquals(thrownOutcome.error, "refresh_failed");
    assert(!thrownOutcome.detail?.includes(secretBearer));
    assert(thrownOutcome.detail?.includes("[REDACTED]"));
  }

  // Upstream HTTP 422 without x-oauth-local-refusal must stay an HTTP Response, not a local refusal.
  const upstream422Outcome = await callOAuthTier(
    undefined,
    { provider: "openrouter", model: MODEL_ID },
    { messages: [{ role: "user", content: "hi" }] },
    5_000,
    {
      credentials: openRouterCredentialDeps(),
      pi: {
        getModel: (provider, modelId) => ({ provider, id: modelId }),
        complete: async () => {
          const { UpstreamHttpError } = await import("./piCall.ts");
          throw new UpstreamHttpError(422, "unprocessable_entity", "invalid prompt");
        },
      },
      enabled: async () => true,
      providerActive: async () => true,
    },
  );
  assertEquals("response" in upstream422Outcome, true);
  if ("response" in upstream422Outcome) {
    assertEquals(upstream422Outcome.response.status, 422);
  }
});

type MockOAuthRow = { model_id: string; is_active?: boolean; metadata?: Record<string, unknown> };

function mockOAuthCatalogAdmin(options: {
  rowsByProvider?: Record<string, MockOAuthRow[]> | ((providerCode: string) => MockOAuthRow[]);
  syncedAtByProvider?: Record<string, string | null>;
  failProviders?: Set<string>;
  stallProviders?: Set<string>;
  onModelRead?: (providerCode: string) => void;
}) {
  return {
    from(table: string) {
      const eqFilters: Record<string, string> = {};
      if (table === "ai_providers") {
        const q = {
          select: () => q,
          eq: (col: string, val: string) => {
            eqFilters[col] = val;
            return q;
          },
          abortSignal: () => q,
          maybeSingle: async () => ({
            data: { id: `prov-${eqFilters.provider_code ?? "unknown"}` },
            error: null,
          }),
        };
        return q;
      }
      if (table === "ai_models") {
        const q = {
          select: () => q,
          eq: (col: string, val: string) => {
            eqFilters[col] = val;
            return q;
          },
          abortSignal: () => q,
          then: (
            resolve: (v: { data: unknown[] | null; error: { message: string } | null }) => void,
          ) => {
            const providerCode = String(eqFilters.provider_id ?? "").replace(/^prov-/, "");
            options.onModelRead?.(providerCode);
            if (options.stallProviders?.has(providerCode)) return;
            if (options.failProviders?.has(providerCode)) {
              return resolve({ data: null, error: { message: `${providerCode} read failed` } });
            }
            const rows = typeof options.rowsByProvider === "function"
              ? options.rowsByProvider(providerCode)
              : (options.rowsByProvider?.[providerCode] ?? []);
            return resolve({ data: rows, error: null });
          },
        };
        return q;
      }
      if (table === "system_settings") {
        const q = {
          select: () => q,
          eq: (col: string, val: string) => {
            eqFilters[col] = val;
            return q;
          },
          abortSignal: () => q,
          maybeSingle: async () => {
            const key = eqFilters.key ?? "";
            const match = /^model_catalog_synced_at_(.+)_oauth$/.exec(key);
            const providerCode = match?.[1] ?? "";
            const at = options.syncedAtByProvider?.[providerCode] ?? null;
            return { data: at ? { value: { at } } : null, error: null };
          },
        };
        return q;
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
}

Deno.test("Issue #615 (Note 5b): isActiveOAuthTierModel and callOAuthTier enforce ai_models.is_active monotonically for built-in and curated models", async () => {
  const cases: Array<{ provider: string; model: string }> = [
    { provider: "claude", model: "claude-sonnet-4-5" },
    { provider: "openrouter", model: MODEL_ID },
    { provider: "openai", model: "gpt-5.4-codex" },
    { provider: "zai", model: "glm-4.6" },
    { provider: "minimax", model: "MiniMax-M3.1-Flash" },
  ];

  for (const { provider, model } of cases) {
    clearOAuthTierCatalogCache();
    let credentialReads = 0;
    const deactivatedAdmin = mockOAuthCatalogAdmin({
      rowsByProvider: {
        [provider]: [{ model_id: model, is_active: false }],
      },
      syncedAtByProvider: { [provider]: "2026-12-01T00:00:00.000Z" },
    });

    assertEquals(await isActiveOAuthTierModel(deactivatedAdmin as never, provider, model), false);
    const deactivatedOutcome = await callOAuthTier(
      deactivatedAdmin as never,
      { provider, model },
      { messages: [{ role: "user", content: "hi" }] },
      5_000,
      {
        enabled: async () => {
          credentialReads++;
          return true;
        },
        providerActive: async () => true,
      },
    );
    assertEquals(deactivatedOutcome, { error: "oauth_model_unsupported" });
    assertEquals(credentialReads, 0, `${provider}/${model} deactivated in ai_models must stop before credential checks`);

    clearOAuthTierCatalogCache();
    const activeAdmin = mockOAuthCatalogAdmin({
      rowsByProvider: {
        [provider]: [{ model_id: model, is_active: true }],
      },
      syncedAtByProvider: { [provider]: "2026-12-01T00:00:00.000Z" },
    });
    assertEquals(await isActiveOAuthTierModel(activeAdmin as never, provider, model), true);
    const activeOutcome = await callOAuthTier(
      activeAdmin as never,
      { provider, model },
      { messages: [{ role: "user", content: "hi" }] },
      5_000,
      { enabled: async () => false, providerActive: async () => true },
    );
    assertEquals(activeOutcome, { error: "oauth_disabled" });
  }
});

Deno.test("Issue #615 (Note 5b): OAuth catalogue cache is TTL-bounded, respects tier deadlines, and never blocks unrelated providers", async () => {
  clearOAuthTierCatalogCache();
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    let claudeActive = true;
    const readsByProvider: Record<string, number> = {};
    const failProviders = new Set<string>(["zai"]);
    const stallProviders = new Set<string>(["moonshot"]);
    const dynamicAdmin = mockOAuthCatalogAdmin({
      rowsByProvider: (providerCode) =>
        providerCode === "claude" ? [{ model_id: "claude-sonnet-4-5", is_active: claudeActive }] : [],
      failProviders,
      stallProviders,
      onModelRead: (providerCode) => {
        readsByProvider[providerCode] = (readsByProvider[providerCode] ?? 0) + 1;
      },
      syncedAtByProvider: { claude: "2026-12-01T00:00:00.000Z" },
    });

    // 1. First read populates Claude cache; second read within TTL reuses cache without hitting DB.
    assertEquals(await isActiveOAuthTierModel(dynamicAdmin as never, "claude", "claude-sonnet-4-5"), true);
    assertEquals(
      await callOAuthTier(
        dynamicAdmin as never,
        { provider: "claude", model: "claude-sonnet-4-5" },
        { messages: [{ role: "user", content: "hi" }] },
        5_000,
        { enabled: async () => false, providerActive: async () => true },
      ),
      { error: "oauth_disabled" },
    );
    assertEquals(readsByProvider.claude, 1);

    // 2. Failing zai and stalled moonshot respect deadlines, never poison cache, and never block Claude.
    await assertRejects(
      () => isActiveOAuthTierModel(dynamicAdmin as never, "zai", "glm-4.6"),
      Error,
      "AI model catalog read failed",
    );
    const stalledOutcome = await callOAuthTier(
      dynamicAdmin as never,
      { provider: "moonshot", model: "kimi-k2-live" },
      { messages: [{ role: "user", content: "hi" }] },
      15,
      { enabled: async () => true, providerActive: async () => true },
    );
    assertEquals(stalledOutcome, { error: "oauth_request_timeout" });
    assertEquals(await isActiveOAuthTierModel(dynamicAdmin as never, "claude", "claude-sonnet-4-5"), true);
    assertEquals(readsByProvider.claude, 1);

    // 3. Failed/stalled providers were NOT cached, so recovery succeeds immediately without waiting for TTL.
    failProviders.delete("zai");
    assertEquals(await isActiveOAuthTierModel(dynamicAdmin as never, "zai", "glm-4.6"), true);
    assertEquals(readsByProvider.zai, 2);

    // 4. Advancing clock past OAUTH_CATALOG_CACHE_TTL_MS expires Claude's cache and picks up admin deactivation.
    claudeActive = false;
    now += OAUTH_CATALOG_CACHE_TTL_MS - 1;
    assertEquals(await isActiveOAuthTierModel(dynamicAdmin as never, "claude", "claude-sonnet-4-5"), true);
    assertEquals(readsByProvider.claude, 1);
    now += 1;
    assertEquals(await isActiveOAuthTierModel(dynamicAdmin as never, "claude", "claude-sonnet-4-5"), false);
    assertEquals(readsByProvider.claude, 2);
  } finally {
    Date.now = realNow;
    clearOAuthTierCatalogCache();
  }
});
