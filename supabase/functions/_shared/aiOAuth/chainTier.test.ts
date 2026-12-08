import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { stub } from "https://deno.land/std@0.208.0/testing/mock.ts";
import { FakeTime } from "https://deno.land/std@0.208.0/testing/time.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { fetchCategoryAiSettings } from "../ai-fallback.ts";
import { runUserOverrideAction } from "../../ai-config/userOverrideActions.ts";
import {
  callOAuthTier,
  clearOAuthTierCatalogCache,
  isActiveOAuthTierModel,
  isOAuthTierModel,
  OAUTH_CATALOG_CACHE_TTL_MS,
  OAUTH_CATALOG_READ_TIMEOUT_MS,
} from "./chainTier.ts";
import { clearProviderEndpointCache } from "../providerEndpoint.ts";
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
                maybeSingle: async () => ({ data: { value: { at: new Date(Date.now()).toISOString() } }, error: null }),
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
      syncedAtByProvider: { [provider]: new Date(Date.now()).toISOString() },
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
      syncedAtByProvider: { [provider]: new Date(Date.now()).toISOString() },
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
      syncedAtByProvider: { claude: new Date(Date.now()).toISOString() },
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

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 40; index++) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Builds a catalogue mock admin where `readSyncedOAuthModels` can ignore AbortSignal
 * (to prove `withDeadline` enforces the local cap even on unabortable adapters),
 * resolve/reject on demand, or fail with a DB error.
 */
function controllableCatalogAdmin(
  onModelsQuery: (
    providerCode: string,
    callIndex: number,
  ) => Promise<{ data: MockOAuthRow[] | null; error: { message: string } | null }>,
  options: {
    onProviderQuery?: (providerCode: string) => Promise<{ data: { id: string } | null; error: { message: string } | null }> | null;
    onStampQuery?: (providerCode: string) => Promise<{ data: { value: { at: string } } | null; error: { message: string } | null }> | null;
  } = {},
) {
  let callIndex = 0;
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
          maybeSingle: () => {
            const custom = options.onProviderQuery?.(eqFilters.provider_code ?? "");
            return custom ?? Promise.resolve({
              data: { id: `prov-${eqFilters.provider_code ?? "unknown"}` },
              error: null,
            });
          },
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
          // Intentionally ignore abortSignal so tests verify withDeadline local timeout enforcement.
          abortSignal: () => q,
          then: (
            resolve: (v: { data: MockOAuthRow[] | null; error: { message: string } | null }) => void,
            reject?: (reason?: unknown) => void,
          ) => {
            const providerCode = String(eqFilters.provider_id ?? "").replace(/^prov-/, "");
            return onModelsQuery(providerCode, ++callIndex).then(resolve, reject);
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
          maybeSingle: () => {
            const match = /^model_catalog_synced_at_(.+)_oauth$/.exec(eqFilters.key ?? "");
            const providerCode = match?.[1] ?? "";
            const custom = options.onStampQuery?.(providerCode);
            return custom ?? Promise.resolve({
              data: { value: { at: new Date(Date.now()).toISOString() } },
              error: null,
            });
          },
        };
        return q;
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
}

Deno.test("PRRT_kwDOTBx00c6_rhg9: FakeTime bounds readSyncedOAuthModels at 2_500ms with and without parent signal and across success, DB error, and abort", async () => {
  clearOAuthTierCatalogCache();

  for (const hasParentSignal of [false, true]) {
    const time = new FakeTime();
    try {
      clearOAuthTierCatalogCache();
      const parent = hasParentSignal ? new AbortController() : undefined;
      let settled = false;
      const stalledAdmin = controllableCatalogAdmin(() => new Promise(() => {}));
      const checkPromise = isActiveOAuthTierModel(
        stalledAdmin as never,
        "moonshot",
        "kimi-k2-live",
        parent?.signal,
      ).then(
        () => ({ ok: true as const }),
        (error) => ({ ok: false as const, error }),
      ).finally(() => {
        settled = true;
      });

      await flushMicrotasks();
      time.tick(OAUTH_CATALOG_READ_TIMEOUT_MS - 1);
      await flushMicrotasks();
      assertEquals(settled, false, `must stay pending before ${OAUTH_CATALOG_READ_TIMEOUT_MS}ms (hasParent=${hasParentSignal})`);

      time.tick(1);
      await flushMicrotasks();
      const outcome = await checkPromise;
      assertEquals(outcome.ok, false);
      if (!outcome.ok) {
        assertEquals((outcome.error as Error).message, "AI model catalog read failed");
      }
    } finally {
      clearOAuthTierCatalogCache();
      time.restore();
    }
  }

  // Provider and sync stamp stalls are also bounded by the 2_500ms local deadline.
  for (const stalledStep of ["provider", "stamp"] as const) {
    const time = new FakeTime();
    try {
      clearOAuthTierCatalogCache();
      const admin = controllableCatalogAdmin(
        async () => ({ data: [{ model_id: "kimi-k2-live", is_active: true }], error: null }),
        {
          onProviderQuery: stalledStep === "provider" ? () => new Promise(() => {}) : undefined,
          onStampQuery: stalledStep === "stamp" ? () => new Promise(() => {}) : undefined,
        },
      );
      const pending = isActiveOAuthTierModel(admin as never, "moonshot", "kimi-k2-live").catch((e) => e);
      await flushMicrotasks();
      time.tick(OAUTH_CATALOG_READ_TIMEOUT_MS);
      const result = await pending;
      assert(result instanceof Error && result.message === "AI model catalog read failed", `${stalledStep} stall must fail at 2_500ms`);
    } finally {
      clearOAuthTierCatalogCache();
      time.restore();
    }
  }

  // FakeTime coverage for success, DB error, and early parent abort + recovery after non-cached failure.
  const time = new FakeTime();
  try {
    clearOAuthTierCatalogCache();
    let mode: "error" | "abort" | "success" = "error";
    const dynamicAdmin = controllableCatalogAdmin(() => {
      if (mode === "error") return Promise.resolve({ data: null, error: { message: "db outage" } });
      if (mode === "abort") return new Promise(() => {});
      return Promise.resolve({ data: [{ model_id: "kimi-k2-live", is_active: true }], error: null });
    });

    await assertRejects(
      () => isActiveOAuthTierModel(dynamicAdmin as never, "moonshot", "kimi-k2-live"),
      Error,
      "AI model catalog read failed",
    );

    mode = "abort";
    const parentController = new AbortController();
    const abortReason = new DOMException("Caller cancelled early", "AbortError");
    const abortedPromise = isActiveOAuthTierModel(
      dynamicAdmin as never,
      "moonshot",
      "kimi-k2-live",
      parentController.signal,
    );
    await flushMicrotasks();
    time.tick(200);
    parentController.abort(abortReason);
    const caught = await abortedPromise.catch((err) => err);
    assertEquals(caught, abortReason, "early parent abort must preserve cancellation reason");

    // Non-cached failures must allow an immediate fresh successful read.
    mode = "success";
    assertEquals(await isActiveOAuthTierModel(dynamicAdmin as never, "moonshot", "kimi-k2-live"), true);
  } finally {
    clearOAuthTierCatalogCache();
    time.restore();
  }
});

Deno.test("PRRT_kwDOTBx00c6_rhg9: callOAuthTier distinguishes local 2_500ms read failure, parent abort, 15ms tier cap, and subtracts read time from tier budget", async () => {
  clearOAuthTierCatalogCache();

  // 1. Existing 15ms tier deadline stays bounded by 15ms (real clock) and returns oauth_request_timeout.
  const stalledAdmin = controllableCatalogAdmin(() => new Promise(() => {}));
  const started = Date.now();
  const shortOutcome = await callOAuthTier(
    stalledAdmin as never,
    { provider: "moonshot", model: "kimi-k2-live" },
    { messages: [{ role: "user", content: "hi" }] },
    15,
    { enabled: async () => true, providerActive: async () => true },
  );
  assertEquals(shortOutcome, { error: "oauth_request_timeout" });
  assert(Date.now() - started < 500, "15ms tier deadline must not wait for 2_500ms catalog cap");

  // 2. Under FakeTime with explicit parent AbortController, verify 2_500ms local cap vs early parent abort.
  const time = new FakeTime();
  try {
    clearOAuthTierCatalogCache();
    const parentForCap = new AbortController();
    const localCapPromise = callOAuthTier(
      stalledAdmin as never,
      { provider: "moonshot", model: "kimi-k2-live" },
      { messages: [{ role: "user", content: "hi" }] },
      5_000,
      { enabled: async () => true, providerActive: async () => true },
      parentForCap.signal,
    );
    await flushMicrotasks();
    time.tick(OAUTH_CATALOG_READ_TIMEOUT_MS);
    assertEquals(await localCapPromise, { error: "oauth_configuration_read_failed" });

    // Early parent abort before 2_500ms returns oauth_request_timeout.
    const parentForAbort = new AbortController();
    const abortPromise = callOAuthTier(
      stalledAdmin as never,
      { provider: "moonshot", model: "kimi-k2-live" },
      { messages: [{ role: "user", content: "hi" }] },
      5_000,
      { enabled: async () => true, providerActive: async () => true },
      parentForAbort.signal,
    );
    await flushMicrotasks();
    time.tick(300);
    parentForAbort.abort(new DOMException("Client disconnected", "AbortError"));
    assertEquals(await abortPromise, { error: "oauth_request_timeout" });

    // 3. Catalogue read duration is subtracted from the same tier budget for credential resolution.
    clearOAuthTierCatalogCache();
    const slowCatalogAdmin = controllableCatalogAdmin(() =>
      new Promise((resolve) => {
        setTimeout(() => resolve({ data: [{ model_id: "kimi-k2-live", is_active: true }], error: null }), 1_200);
      })
    );
    let credTimeoutSettled = false;
    const budgetParent = new AbortController();
    const budgetPromise = callOAuthTier(
      slowCatalogAdmin as never,
      { provider: "moonshot", model: "kimi-k2-live" },
      { messages: [{ role: "user", content: "hi" }] },
      3_000,
      {
        enabled: () => new Promise(() => {}),
        providerActive: async () => true,
      },
      budgetParent.signal,
    ).finally(() => {
      credTimeoutSettled = true;
    });
    await flushMicrotasks();
    time.tick(1_200);
    await flushMicrotasks();
    // Remaining budget after 1_200ms catalogue read is 1_800ms.
    time.tick(1_799);
    await flushMicrotasks();
    assertEquals(credTimeoutSettled, false);
    time.tick(1);
    assertEquals(await budgetPromise, { error: "refresh_timeout" });
  } finally {
    clearOAuthTierCatalogCache();
    time.restore();
  }
});

Deno.test("PRRT_kwDOTBx00c6_rhg9: fetchCategoryAiSettings and runUserOverrideAction fall back to hardcoded floor at 2_500ms while HTTP cancellation aborts without CAS write", async () => {
  clearOAuthTierCatalogCache();
  const previousGoogleEnv = Deno.env.get("GOOGLE_AI_STUDIO_KEY");
  Deno.env.delete("GOOGLE_AI_STUDIO_KEY");
  const time = new FakeTime();
  try {
    const actor = "55555555-5555-4555-8555-555555555551";
    const userId = "55555555-5555-4555-8555-555555555552";
    const settingsRows = [
      { key: "default_ai_model_chat", value: { provider_code: "claude", model_id: "claude-sonnet-4-5" } },
      { key: "default_ai_model_caption", value: { provider_code: "openai", model_id: "gpt-5.4", auth_method: "oauth" } },
      { key: "default_ai_model_caption_fallback", value: { provider_code: "openai", model_id: "gpt-5.4", auth_method: "oauth" } },
      { key: "default_ai_model_caption_fallback_2", value: { provider_code: "zai", model_id: "glm-live-only", auth_method: "oauth" } },
      { key: "default_ai_model_hashtags", value: { provider_code: "claude", model_id: "claude-sonnet-4-5", auth_method: "oauth" } },
    ];
    const stalledCatalogAdmin = controllableCatalogAdmin(() => new Promise(() => {}));
    const categoryPromise = fetchCategoryAiSettings(stalledCatalogAdmin as never, "caption", settingsRows);
    await flushMicrotasks();
    time.tick(OAUTH_CATALOG_READ_TIMEOUT_MS);
    const categorySettings = await categoryPromise;
    assertEquals(categorySettings.lastResortProvider, "google");
    assertEquals(categorySettings.lastResortModel, "gemini-3-flash-preview");
    assertEquals(categorySettings.lastResortAuthMethod, undefined);

    // End-to-end runUserOverrideAction: stalled OAuth third-tier catalogue hits 2_500ms local cap,
    // keeps hardcoded floor for supportsOutputCap, and completes CAS write when floor is available.
    const makeOverrideAdmin = (floorAvailable: boolean, onWrite: () => void) => {
      const pendingAbortSignals: Array<() => void> = [];
      let reachedZaiCatalog = false;
      const admin = createClient("https://fixture.invalid", crypto.randomUUID(), {
        global: {
          fetch: (async (input, init) => {
            const url = new URL(String(input));
            const table = url.pathname.split("/").at(-1);
            if (table === "user_roles") return Response.json({ role: "admin" });
            if (table === "system_logs") return Response.json(null);
            if (table === "write_ai_model_override") {
              onWrite();
              return Response.json(true);
            }
            if (table === "system_settings") {
              if (url.searchParams.get("select") === "value") return Response.json({ value: true });
              if (url.searchParams.has("or")) return Response.json(settingsRows.filter((r) => r.key.includes("chat")));
              const keyFilter = url.searchParams.get("key") ?? "";
              if (keyFilter.includes("default_ai_model_")) {
                return Response.json(settingsRows.filter((r) => keyFilter.includes(r.key)));
              }
              return Response.json([
                "feature_ai_text_auth_lists",
                "feature_ai_provider_oauth",
                "feature_ai_category_text_ladders",
              ].map((key) => ({ key, value: true })));
            }
            if (table === "ai_providers") {
              const providers = [
                { id: "claude", provider_code: "claude", name: "Claude", is_active: true },
                { id: "openai", provider_code: "openai", name: "OpenAI", is_active: true },
                { id: "google", provider_code: "google", name: "Google", is_active: true },
                { id: "zai", provider_code: "zai", name: "Z.ai", is_active: true },
              ];
              const eqCode = url.searchParams.get("provider_code")?.replace(/^eq\./, "");
              return Response.json(eqCode ? providers.find((p) => p.provider_code === eqCode) ?? null : providers);
            }
            if (table === "provider_api_keys") {
              return Response.json(
                !floorAvailable && url.searchParams.get("provider_code") === "eq.gemini"
                  ? null
                  : { api_key: crypto.randomUUID() },
              );
            }
            if (table === "user_ai_model_overrides") return Response.json([]);
            if (table === "user_ai_routing_preferences") return Response.json([]);
            if (table === "app_settings") return Response.json({ value: false });
            if (table === "user_feature_overrides") return Response.json(null);
            if (table === "get_ai_oauth_statuses") {
              return Response.json([
                { provider_code: "claude", status: "connected" },
                { provider_code: "openai", status: "connected" },
                { provider_code: "zai", status: "connected" },
              ]);
            }
            if (table === "ai_models") {
              if (url.searchParams.get("provider_id") === "eq.zai") {
                reachedZaiCatalog = true;
                return new Promise((_resolve, reject) => {
                  const rejectOnAbort = () => reject(init?.signal?.reason ?? new Error("aborted"));
                  pendingAbortSignals.push(rejectOnAbort);
                  init?.signal?.addEventListener("abort", rejectOnAbort, { once: true });
                });
              }
              return Response.json(
                Number(url.searchParams.get("offset")) === 0
                  ? [
                    { id: "m-claude", provider_id: "claude", model_id: "claude-sonnet-4-5", name: "Claude", is_active: true, capabilities: ["chat"], auth_method: "oauth" },
                    { id: "m-openai", provider_id: "openai", model_id: "gpt-5.4", name: "OpenAI", is_active: true, capabilities: ["chat"], auth_method: "oauth" },
                    { id: "m-floor", provider_id: "google", model_id: "gemini-3-flash-preview", name: "Floor", is_active: true, capabilities: ["chat"], auth_method: "api_key" },
                  ]
                  : [],
              );
            }
            throw new Error(`unexpected table ${table}`);
          }) as typeof fetch,
        },
      });
      return {
        admin,
        hasReachedZaiCatalog: () => reachedZaiCatalog,
        settlePending: () => pendingAbortSignals.forEach((fn) => fn()),
      };
    };

    const waitUntilReached = async (check: () => boolean) => {
      for (let i = 0; i < 500 && !check(); i++) await Promise.resolve();
      assert(check(), "expected runUserOverrideAction to reach zai OAuth catalogue read");
    };

    // With caption=[openai oauth, openai oauth, zai oauth(stalled)] and an expired override,
    // supportsOutputCap relies specifically on the hardcoded Google floor recovered after 2_500ms.
    const overrideValue = {
      provider_code: "openai",
      model_id: "gpt-5.4",
      auth_method: "oauth" as const,
      expires_at: "2000-01-01T00:00:00Z",
      reason: null,
    };
    for (const floorAvailable of [true, false]) {
      clearOAuthTierCatalogCache();
      let writes = 0;
      const { admin: overrideAdmin, hasReachedZaiCatalog, settlePending } = makeOverrideAdmin(floorAvailable, () => { writes++; });
      const reqController = new AbortController();
      const overridePromise = runUserOverrideAction({ user_id: userId, expected: null, value: overrideValue }, overrideAdmin, actor, reqController.signal);
      await waitUntilReached(hasReachedZaiCatalog);
      await flushMicrotasks();
      time.tick(OAUTH_CATALOG_READ_TIMEOUT_MS);
      const res = await overridePromise;
      settlePending();
      assertEquals(res.status, floorAvailable ? 200 : 409);
      assertEquals(await res.json(), floorAvailable ? { success: true } : { error: "ai_output_cap_unsupported" });
      assertEquals(writes, floorAvailable ? 1 : 0);
    }

    // HTTP cancellation before 2_500ms stops validation and skips write_ai_model_override.
    clearOAuthTierCatalogCache();
    let cancelledWrites = 0;
    const { admin: cancelAdmin, hasReachedZaiCatalog: reachedCancel, settlePending: settleCancel } = makeOverrideAdmin(true, () => { cancelledWrites++; });
    const httpController = new AbortController();
    const cancelPromise = runUserOverrideAction({ user_id: userId, expected: null, value: overrideValue }, cancelAdmin, actor, httpController.signal);
    await waitUntilReached(reachedCancel);
    await flushMicrotasks();
    time.tick(500);
    httpController.abort(new DOMException("HTTP connection closed", "AbortError"));
    const cancelRes = await cancelPromise;
    settleCancel();
    assertEquals(cancelRes.status, 503);
    assertEquals(await cancelRes.json(), { error: "configuration_read_or_write_failed" });
    assertEquals(cancelledWrites, 0);
  } finally {
    if (previousGoogleEnv !== undefined) Deno.env.set("GOOGLE_AI_STUDIO_KEY", previousGoogleEnv);
    clearOAuthTierCatalogCache();
    time.restore();
  }
});

Deno.test("PRRT_kwDOTBx00c6_rhhC: readSeq fences stale active reads, clear-in-flight, TTL expiry, independent caller aborts, and newer-read failures", async () => {
  clearOAuthTierCatalogCache();

  // 1. Older active read vs newer inactive read finishing first: both see inactive and cache stays inactive.
  {
    clearOAuthTierCatalogCache();
    const older = deferred<{ data: MockOAuthRow[]; error: null }>();
    const newer = deferred<{ data: MockOAuthRow[]; error: null }>();
    let reads = 0;
    const admin = controllableCatalogAdmin((_code, idx) => {
      reads = idx;
      return idx === 1 ? older.promise : newer.promise;
    });

    const olderCall = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5");
    await flushMicrotasks();
    const newerCall = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5");
    await flushMicrotasks();

    newer.resolve({ data: [{ model_id: "claude-sonnet-4-5", is_active: false }], error: null });
    assertEquals(await newerCall, false);

    older.resolve({ data: [{ model_id: "claude-sonnet-4-5", is_active: true }], error: null });
    assertEquals(await olderCall, false);
    assertEquals(await isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5"), false);
    assertEquals(reads, 2, "subsequent call must hit inactive cache without a third DB read");
  }

  // 2. clearOAuthTierCatalogCache() while reading: pre-clear snapshot fails as read error and never populates cache.
  {
    clearOAuthTierCatalogCache();
    const inFlight = deferred<{ data: MockOAuthRow[]; error: null }>();
    let reads = 0;
    const admin = controllableCatalogAdmin((_code, idx) => {
      reads = idx;
      return idx === 1
        ? inFlight.promise
        : Promise.resolve({ data: [{ model_id: "claude-sonnet-4-5", is_active: false }], error: null });
    });

    const preClearCall = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5");
    await flushMicrotasks();
    clearOAuthTierCatalogCache();
    assertEquals(await isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5"), false);

    inFlight.resolve({ data: [{ model_id: "claude-sonnet-4-5", is_active: true }], error: null });
    await assertRejects(() => preClearCall, Error, "AI model catalog read failed");
    assertEquals(await isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5"), false);
    assertEquals(reads, 2);
  }

  // 3. Expired TTL when older read finishes: fails as read error and does not resurrect stale active snapshot.
  {
    clearOAuthTierCatalogCache();
    const time = new FakeTime();
    try {
      const older = deferred<{ data: MockOAuthRow[]; error: null }>();
      const newer = deferred<{ data: MockOAuthRow[]; error: null }>();
      let reads = 0;
      const admin = controllableCatalogAdmin((_code, idx) => {
        reads = idx;
        return idx === 1 ? older.promise : newer.promise;
      });

      const olderCall = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5");
      await flushMicrotasks();
      const newerCall = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5");
      await flushMicrotasks();

      newer.resolve({ data: [{ model_id: "claude-sonnet-4-5", is_active: false }], error: null });
      assertEquals(await newerCall, false);

      time.tick(OAUTH_CATALOG_CACHE_TTL_MS);
      older.resolve({ data: [{ model_id: "claude-sonnet-4-5", is_active: true }], error: null });
      await assertRejects(() => olderCall, Error, "AI model catalog read failed");
      assertEquals(reads, 2);
    } finally {
      clearOAuthTierCatalogCache();
      time.restore();
    }
  }

  // 4. Independent caller signals: one caller aborting does not cancel its peer.
  {
    clearOAuthTierCatalogCache();
    const first = deferred<{ data: MockOAuthRow[]; error: null }>();
    const second = deferred<{ data: MockOAuthRow[]; error: null }>();
    const admin = controllableCatalogAdmin((_code, idx) => (idx === 1 ? first.promise : second.promise));
    const c1 = new AbortController();
    const c2 = new AbortController();

    const call1 = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5", c1.signal);
    const call2 = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5", c2.signal);
    await flushMicrotasks();

    c1.abort(new DOMException("First caller aborted", "AbortError"));
    await assertRejects(() => call1, DOMException, "First caller aborted");

    second.resolve({ data: [{ model_id: "claude-sonnet-4-5", is_active: true }], error: null });
    assertEquals(await call2, true);
    first.resolve({ data: [{ model_id: "claude-sonnet-4-5", is_active: true }], error: null });
  }

  // 5. Newer read failing while older succeeds: failed read does not block or taint older read.
  {
    clearOAuthTierCatalogCache();
    const older = deferred<{ data: MockOAuthRow[]; error: null }>();
    const newer = deferred<{ data: null; error: { message: string } }>();
    let reads = 0;
    const admin = controllableCatalogAdmin((_code, idx) => {
      reads = idx;
      return idx === 1 ? older.promise : newer.promise;
    });

    const olderCall = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5");
    await flushMicrotasks();
    const newerCall = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5");
    await flushMicrotasks();

    newer.resolve({ data: null, error: { message: "transient failure" } });
    await assertRejects(() => newerCall, Error, "AI model catalog read failed");

    older.resolve({ data: [{ model_id: "claude-sonnet-4-5", is_active: true }], error: null });
    assertEquals(await olderCall, true);
    assertEquals(await isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5"), true);
    assertEquals(reads, 2);
  }
});

Deno.test("PRRT_kwDOTBx00c6_tDL2: cache sequencing orders on ai_models observation so stalled fetchSyncedProviderId cannot leak pre-disable snapshot", async () => {
  clearOAuthTierCatalogCache();

  // 1. Call A stalls in fetchSyncedProviderId (ai_providers); Call B overtakes it, observes
  //    pre-disable ai_models (is_active: true), and stalls in system_settings.
  //    Admin disables the model; Call A finishes ai_providers, observes post-disable ai_models
  //    (is_active: false), and populates cache. When Call B finally settles with the pre-disable
  //    snapshot, it must return false and never overwrite the post-disable cache.
  {
    clearOAuthTierCatalogCache();
    const providerA = deferred<{ data: { id: string } | null; error: null }>();
    const stampB = deferred<{ data: { value: { at: string } } | null; error: null }>();
    let providerCalls = 0;
    let stampCalls = 0;
    let currentActive = true;

    const admin = controllableCatalogAdmin(
      async () => ({ data: [{ model_id: "claude-sonnet-4-5", is_active: currentActive }], error: null }),
      {
        onProviderQuery: () => {
          providerCalls++;
          return providerCalls === 1
            ? providerA.promise
            : Promise.resolve({ data: { id: "prov-claude" }, error: null });
        },
        onStampQuery: () => {
          stampCalls++;
          return stampCalls === 1
            ? stampB.promise
            : Promise.resolve({ data: { value: { at: new Date(Date.now()).toISOString() } }, error: null });
        },
      },
    );

    const callA = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5");
    await flushMicrotasks();
    const callB = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5");
    await flushMicrotasks();

    // Disable happens after Call B already observed ai_models=true, before Call A observes ai_models.
    currentActive = false;
    providerA.resolve({ data: { id: "prov-claude" }, error: null });
    assertEquals(await callA, false, "post-disable observation must return false");

    stampB.resolve({ data: { value: { at: new Date(Date.now()).toISOString() } }, error: null });
    assertEquals(await callB, false, "pre-disable snapshot from overtaken Call B must see post-disable cache");
    assertEquals(await isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5"), false);
  }

  // 2. Stub Date.now independently of setTimeout so the 2_500ms read deadline stays untriggered:
  //    (a) at TTL - 1, overtaken Call B reads the newer cached disabled snapshot (false);
  //    (b) at TTL, overtaken Call B rejects with "AI model catalog read failed" when stampB settles inside the deadline.
  for (const scenario of [
    { deltaMs: OAUTH_CATALOG_CACHE_TTL_MS - 1, expectedFalse: true },
    { deltaMs: OAUTH_CATALOG_CACHE_TTL_MS, expectedFalse: false },
  ]) {
    clearOAuthTierCatalogCache();
    let now = 1_000_000;
    const dateStub = stub(Date, "now", () => now);
    try {
      const providerA = deferred<{ data: { id: string } | null; error: null }>();
      const stampB = deferred<{ data: { value: { at: string } } | null; error: null }>();
      let providerCalls = 0;
      let stampCalls = 0;
      let currentActive = true;

      const admin = controllableCatalogAdmin(
        async () => ({ data: [{ model_id: "claude-sonnet-4-5", is_active: currentActive }], error: null }),
        {
          onProviderQuery: () => {
            providerCalls++;
            return providerCalls === 1
              ? providerA.promise
              : Promise.resolve({ data: { id: "prov-claude" }, error: null });
          },
          onStampQuery: () => {
            stampCalls++;
            return stampCalls === 1
              ? stampB.promise
              : Promise.resolve({ data: { value: { at: new Date(now).toISOString() } }, error: null });
          },
        },
      );

      const callA = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5");
      await flushMicrotasks();
      const callB = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5");
      await flushMicrotasks();

      currentActive = false;
      providerA.resolve({ data: { id: "prov-claude" }, error: null });
      assertEquals(await callA, false);

      now += scenario.deltaMs;
      stampB.resolve({ data: { value: { at: new Date(now).toISOString() } }, error: null });
      if (scenario.expectedFalse) {
        assertEquals(await callB, false);
      } else {
        await assertRejects(() => callB, Error, "AI model catalog read failed");
      }
    } finally {
      clearOAuthTierCatalogCache();
      dateStub.restore();
    }
  }

  // 3. Independent caller AbortSignals remain isolated when stalled in fetchSyncedProviderId.
  {
    clearOAuthTierCatalogCache();
    const provider1 = deferred<{ data: { id: string } | null; error: null }>();
    const provider2 = deferred<{ data: { id: string } | null; error: null }>();
    let providerCalls = 0;
    const admin = controllableCatalogAdmin(
      async () => ({ data: [{ model_id: "claude-sonnet-4-5", is_active: true }], error: null }),
      {
        onProviderQuery: () => {
          providerCalls++;
          return providerCalls === 1 ? provider1.promise : provider2.promise;
        },
      },
    );
    const c1 = new AbortController();
    const c2 = new AbortController();
    const call1 = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5", c1.signal);
    const call2 = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5", c2.signal);
    await flushMicrotasks();

    c1.abort(new DOMException("Caller 1 cancelled", "AbortError"));
    await assertRejects(() => call1, DOMException, "Caller 1 cancelled");

    provider2.resolve({ data: { id: "prov-claude" }, error: null });
    assertEquals(await call2, true);
    provider1.resolve({ data: { id: "prov-claude" }, error: null });
  }
});

Deno.test("PRRT_kwDOTBx00c6_vvDT: null-provider misses keep request-start sequence and preserve bundled fallback", async () => {
  // (a) Delayed null-provider miss overtaken by a newer configured read caching a disabled row:
  //     both calls return false and the cache stays disabled.
  {
    clearOAuthTierCatalogCache();
    const providerMiss = deferred<{ data: { id: string } | null; error: null }>();
    let providerCalls = 0;
    let modelReads = 0;
    const admin = controllableCatalogAdmin(
      async () => {
        modelReads++;
        return { data: [{ model_id: "claude-sonnet-4-5", is_active: false }], error: null };
      },
      {
        onProviderQuery: () => {
          providerCalls++;
          return providerCalls === 1
            ? providerMiss.promise
            : Promise.resolve({ data: { id: "prov-claude" }, error: null });
        },
      },
    );

    const delayedMissCall = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5");
    await flushMicrotasks();
    const configuredCall = isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5");
    assertEquals(await configuredCall, false);

    providerMiss.resolve({ data: null, error: null });
    assertEquals(await delayedMissCall, false, "overtaken null-provider miss must not resurrect bundled fallback");
    assertEquals(await isActiveOAuthTierModel(admin as never, "claude", "claude-sonnet-4-5"), false);
    assertEquals(modelReads, 1, "disabled snapshot must remain cached without re-reading ai_models");
  }

  // (b) Ordinary null-provider miss after clearOAuthTierCatalogCache preserves bundled-fallback behavior.
  {
    clearOAuthTierCatalogCache();
    let modelReads = 0;
    const missingProviderAdmin = controllableCatalogAdmin(
      async () => {
        modelReads++;
        return { data: [], error: null };
      },
      { onProviderQuery: () => Promise.resolve({ data: null, error: null }) },
    );

    assertEquals(await isActiveOAuthTierModel(missingProviderAdmin as never, "claude", "claude-sonnet-4-5"), true);
    assertEquals(await isActiveOAuthTierModel(missingProviderAdmin as never, "claude", "not-a-bundled-model"), false);
    assertEquals(modelReads, 0, "null provider must short-circuit before reading ai_models");
  }
});

Deno.test("user-scope callOAuthTier reads user flags, drops Codex output caps, skips tools before I/O, and never touches platform tables", async () => {
  const userId = "user-oauth-1";
  const makeUserAdmin = (opts: {
    flagValue?: unknown;
    override?: Record<string, unknown> | null;
    allowList?: unknown;
    failTable?: string;
    credData?: Record<string, unknown>;
    refreshData?: { access: string; refresh: string; expires: number };
  }) => {
    const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const tablesRead: string[] = [];
    return {
      rpcCalls,
      tablesRead,
      admin: {
        from(table: string) {
          tablesRead.push(table);
          if (table === "ai_providers" || table === "ai_models" || table === "system_settings") {
            throw new Error(`user scope must not read platform table ${table}`);
          }
          let eqKey: unknown;
          const q = {
            select: () => q,
            eq: (col: string, val: unknown) => {
              if (col === "key") eqKey = val;
              return q;
            },
            abortSignal: () => q,
            maybeSingle: async () => {
              if (opts.failTable === table) return { data: null, error: { message: "db error" } };
              if (table === "app_settings") {
                if (eqKey === "feature_user_ai_oauth") return { data: { value: opts.flagValue ?? true }, error: null };
                if (eqKey === "user_ai_oauth_providers") {
                  return {
                    data: {
                      value: opts.allowList ?? ["anthropic", "openai-codex", "openrouter", "kimi-coding", "minimax-code", "zai-coding"],
                    },
                    error: null,
                  };
                }
              }
              if (table === "user_feature_overrides") {
                return { data: opts.override ?? null, error: null };
              }
              return { data: null, error: null };
            },
          };
          return q;
        },
        rpc(name: string, args: Record<string, unknown>) {
          rpcCalls.push({ name, args });
          if (name === "get_user_ai_oauth_credentials") {
            const res = Promise.resolve({
              data: opts.credData ?? {
                status: "connected",
                access: "user-tok-1",
                refresh: "user-ref-1",
                expires: Date.now() + 600_000,
                revision: 4,
              },
              error: null,
            });
            return Object.assign(res, { abortSignal: () => res });
          }
          if (name === "claim_user_ai_oauth_refresh") {
            const res = Promise.resolve({ data: true, error: null });
            return Object.assign(res, { abortSignal: () => res });
          }
          if (name === "complete_user_ai_oauth_refresh") {
            const res = Promise.resolve({ data: true, error: null });
            return Object.assign(res, { abortSignal: () => res });
          }
          const res = Promise.resolve({ data: null, error: null });
          return Object.assign(res, { abortSignal: () => res });
        },
      },
    };
  };

  // 1. Tool-bearing request refuses before any DB read or credential fetch.
  const toolFake = makeUserAdmin({});
  const toolOutcome = await callOAuthTier(
    toolFake.admin as never,
    { provider: "claude", model: "claude-sonnet-4-5" },
    {
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "ping", description: "p", parameters: { type: "object", properties: {} } } }],
    },
    5_000,
    { scope: { kind: "user", userId } },
  );
  assertEquals(toolOutcome, { error: "oauth_tools_unsupported" });
  assertEquals(toolFake.tablesRead, []);
  assertEquals(toolFake.rpcCalls, []);

  // 2. DB read failure on app_settings or user_feature_overrides throws (Rule 3).
  for (const failTable of ["app_settings", "user_feature_overrides"]) {
    const failing = makeUserAdmin({ failTable });
    await assertRejects(
      () =>
        callOAuthTier(
          failing.admin as never,
          { provider: "claude", model: "claude-sonnet-4-5" },
          { messages: [{ role: "user", content: "hi" }] },
          5_000,
          { scope: { kind: "user", userId } },
        ),
      Error,
    );
  }

  // 3. Invalid model id rejected; provider removed from allow-list returns oauth_provider_disabled.
  const invalidModel = await callOAuthTier(
    makeUserAdmin({}).admin as never,
    { provider: "claude", model: "bad model with spaces" },
    { messages: [{ role: "user", content: "hi" }] },
    5_000,
    { scope: { kind: "user", userId } },
  );
  assertEquals(invalidModel, { error: "oauth_model_unsupported" });

  const disallowed = await callOAuthTier(
    makeUserAdmin({ allowList: ["openrouter"] }).admin as never,
    { provider: "claude", model: "claude-sonnet-4-5" },
    { messages: [{ role: "user", content: "hi" }] },
    5_000,
    { scope: { kind: "user", userId } },
  );
  assertEquals(disallowed, { error: "oauth_provider_disabled" });

  // 4. User openai-codex drops max_tokens & max_completion_tokens and succeeds with live model ID.
  let seenCodexMaxTokens: number | undefined;
  let seenCodexModel = "";
  const codexOutcome = await callOAuthTier(
    makeUserAdmin({ flagValue: "true" }).admin as never,
    { provider: "openai", model: "gpt-5.4-codex-live" },
    { messages: [{ role: "user", content: "hi" }], max_tokens: 500, max_completion_tokens: 400 },
    5_000,
    {
      scope: { kind: "user", userId },
      pi: {
        getModel: (p, m) => ({ provider: p, id: m }),
        complete: async (model, _ctx, opts) => {
          seenCodexModel = (model as { id: string }).id;
          seenCodexMaxTokens = opts.maxTokens;
          return { content: [{ type: "text", text: "ok" }], stopReason: "stop", usage: { input: 1, output: 1, totalTokens: 2 } };
        },
      },
    },
  );
  assert("response" in codexOutcome);
  assertEquals(seenCodexModel, "gpt-5.4-codex-live");
  assertEquals(seenCodexMaxTokens, undefined);
});

Deno.test("user-scope callOAuthTier refreshes once on 401/403 and returns oauth_credential_rejected with revision if still rejected", async () => {
  const userId = "user-oauth-retry";
  let storedRev = 7;
  let storedAccess = "stale-tok";
  let refreshCount = 0;
  const credDeps: CredentialDeps = {
    admin: {
      rpc(name: string) {
        if (name === "get_user_ai_oauth_credentials") {
          const res = Promise.resolve({
            data: { status: "connected", access: storedAccess, refresh: "ref-tok", expires: Date.now() + 600_000, revision: storedRev },
            error: null,
          });
          return Object.assign(res, { abortSignal: () => res });
        }
        if (name === "claim_user_ai_oauth_refresh" || name === "complete_user_ai_oauth_refresh") {
          if (name === "complete_user_ai_oauth_refresh") storedRev += 1;
          const res = Promise.resolve({ data: true, error: null });
          return Object.assign(res, { abortSignal: () => res });
        }
        const res = Promise.resolve({ data: null, error: null });
        return Object.assign(res, { abortSignal: () => res });
      },
    } as never,
    scope: { kind: "user", userId },
    refresh: async () => {
      refreshCount++;
      storedAccess = "fresh-tok";
      return { access: "fresh-tok", refresh: "ref-tok-2", expires: Date.now() + 600_000 };
    },
    getApiKey: (_p, creds) => String(creds.access),
    now: () => Date.now(),
    sleep: async () => {},
  };

  // Case A: 401 -> forceRefresh succeeds -> retry returns 200.
  const keysSeen: string[] = [];
  const recovered = await callOAuthTier(
    undefined,
    { provider: "claude", model: "claude-sonnet-4-5" },
    { messages: [{ role: "user", content: "hi" }] },
    5_000,
    {
      scope: { kind: "user", userId },
      enabled: async () => true,
      providerActive: async () => true,
      credentials: credDeps,
      pi: {
        getModel: (p, m) => ({ provider: p, id: m }),
        complete: async (_m, _c, opts) => {
          keysSeen.push(opts.apiKey);
          if (opts.apiKey === "stale-tok") {
            return { content: [], stopReason: "error", errorMessage: "HTTP status=401 unauthorized" };
          }
          return { content: [{ type: "text", text: "recovered" }], stopReason: "stop", usage: { input: 1, output: 1, totalTokens: 2 } };
        },
      },
    },
  );
  assert("response" in recovered);
  assertEquals(keysSeen, ["stale-tok", "fresh-tok"]);
  assertEquals(refreshCount, 1);

  // Case B: retry still returns 403 -> oauth_credential_rejected with bumped revision 8.
  const stillRejected = await callOAuthTier(
    undefined,
    { provider: "claude", model: "claude-sonnet-4-5" },
    { messages: [{ role: "user", content: "hi" }] },
    5_000,
    {
      scope: { kind: "user", userId },
      enabled: async () => true,
      providerActive: async () => true,
      credentials: credDeps,
      pi: {
        getModel: (p, m) => ({ provider: p, id: m }),
        complete: async () => ({ content: [], stopReason: "error", errorMessage: "HTTP status=403 forbidden" }),
      },
    },
  );
  assertEquals(stillRejected, {
    error: "oauth_credential_rejected",
    upstreamStatus: 403,
    credentialRevision: 9,
  });
  clearProviderEndpointCache();
});
