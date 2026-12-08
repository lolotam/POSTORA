import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { FakeTime } from "https://deno.land/std@0.208.0/testing/time.ts";
import { planCatalogSync } from "../modelCatalogSync.ts";
import { supportsAgentApiTools } from "../agentRecovery.ts";
import {
  clearUserProviderModelsCache,
  CODEX_CLIENT_VERSION,
  fallbackOAuthModels,
  listLiveOAuthModels,
  listOAuthModelsWithStatus,
  listUserProviderModels,
  MINIMAX_FALLBACK_MODELS,
  OAUTH_MODEL_CACHE_TTL_MS,
  resolveOAuthModelsForTest,
  resolveOAuthModelTemplate,
  toMappedOAuthCatalog,
  ZAI_FALLBACK_MODELS,
} from "./models.ts";

function fakeJwt(payload: Record<string, unknown>): string {
  const encode = (o: Record<string, unknown>) =>
    btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${encode({ alg: "none" })}.${encode(payload)}.sig`;
}

Deno.test("listLiveOAuthModels sends Codex originator, client_version, and ChatGPT-Account-ID and excludes hidden models", async () => {
  let capturedUrl = "";
  let capturedHeaders = new Headers();
  const token = fakeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_42" } });

  const result = await listLiveOAuthModels(
    "openai-codex",
    token,
    async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = new Headers(init?.headers);
      return Response.json({
        models: [
          { slug: "hidden-exp", display_name: "Hidden", visibility: "hide", priority: 1 },
          { slug: "hidden-none", display_name: "None", visibility: "none", priority: 1 },
          { slug: "gpt-5.4-codex", display_name: "GPT-5.4 Codex", visibility: "list", priority: 2, context_window: 272000 },
          { slug: "gpt-5.3-codex", display_name: "GPT-5.3 Codex", visibility: "list", priority: 1 },
        ],
      });
    },
  );

  assertEquals(capturedUrl, `https://chatgpt.com/backend-api/codex/models?client_version=${CODEX_CLIENT_VERSION}`);
  assertEquals(capturedHeaders.get("originator"), "codex_cli_rs");
  assertEquals(capturedHeaders.get("chatgpt-account-id"), "acct_42");
  assertEquals(capturedHeaders.get("authorization"), `Bearer ${token}`);
  assertEquals(result.source, "live");
  assertEquals(result.error, null);
  assertEquals(result.models.map((m) => m.id), ["gpt-5.3-codex", "gpt-5.4-codex"]);
  assertEquals(result.models[1].contextWindow, 272000);
});

Deno.test("listLiveOAuthModels sends Claude Code headers and Bearer token", async () => {
  let capturedHeaders = new Headers();
  const result = await listLiveOAuthModels(
    "anthropic",
    "ant-tok",
    async (_input, init) => {
      capturedHeaders = new Headers(init?.headers);
      return Response.json({
        data: [
          { id: "claude-opus-4-6", display_name: "Claude Opus 4.6" },
          { id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" },
        ],
      });
    },
  );

  assertEquals(capturedHeaders.get("authorization"), "Bearer ant-tok");
  assertEquals(capturedHeaders.get("anthropic-version"), "2023-06-01");
  assertEquals(capturedHeaders.get("anthropic-beta"), "claude-code-20250219,oauth-2025-04-20");
  assertEquals(capturedHeaders.get("x-app"), "cli");
  assertEquals(result.models.map((m) => m.id), ["claude-opus-4-6", "claude-sonnet-4-6"]);
});

Deno.test("listLiveOAuthModels queries Kimi coding models and filters non-chat models", async () => {
  const result = await listLiveOAuthModels(
    "kimi-coding",
    "kimi-tok",
    async (input) => {
      assertEquals(String(input), "https://api.kimi.ai/coding/v1/models");
      return Response.json({
        data: [
          { id: "kimi-for-coding", type: "chat" },
          { id: "kimi-k2-embed", type: "embedding" },
          { id: "jev-judge", type: "evaluation" },
        ],
      });
    },
  );
  assertEquals(result.models.map((m) => m.id), ["kimi-for-coding"]);
});

Deno.test("MiniMax and Z.ai fall back to curated models cleanly when /models rejects", async () => {
  const mm = await listLiveOAuthModels("minimax-code", "mm-tok", async () => new Response("no", { status: 404 }));
  assertEquals(mm.source, "fallback");
  assertEquals(mm.error, null);
  assertEquals(mm.models.map((m) => m.id), MINIMAX_FALLBACK_MODELS.map((m) => m.id));

  const zai = await listLiveOAuthModels("zai-coding", "zai-tok", async () => new Response("no", { status: 404 }));
  assertEquals(zai.source, "fallback");
  assertEquals(zai.error, null);
  assertEquals(zai.models.map((m) => m.id), ZAI_FALLBACK_MODELS.map((m) => m.id));
});

Deno.test("live listing failure redacts token and does not throw", async () => {
  const token = "ant-tok";
  const res = await listLiveOAuthModels(
    "anthropic",
    token,
    async () => new Response(`rejected token ${token}`, { status: 401 }),
  );
  assertEquals(res.models, []);
  assert(res.error !== null && res.error.includes("401"));
  assert(!res.error?.includes(token));
});

Deno.test("resolveOAuthModelTemplate builds clean provider defaults without copying list[0] caps", () => {
  const codex = resolveOAuthModelTemplate("openai-codex", "gpt-5.4-codex-live");
  assertEquals(codex.id, "gpt-5.4-codex-live");
  assertEquals(codex.api, "openai-codex-responses");

  const claude = resolveOAuthModelTemplate("anthropic", "claude-future-9", { contextWindow: 300_000 });
  assertEquals(claude.id, "claude-future-9");
  assertEquals(claude.api, "anthropic-messages");
  assertEquals(claude.maxTokens, 16_384);
  assertEquals(claude.contextWindow, 300_000);
  assertEquals(claude.reasoning, false);

  const openrouter = resolveOAuthModelTemplate("openrouter", "custom/unseen-model");
  assertEquals(openrouter.maxTokens, 16_384);
  assertEquals(openrouter.input, ["text", "image"]);

  const kimi = resolveOAuthModelTemplate("kimi-coding", "kimi-for-coding");
  assertEquals(kimi.baseUrl, "https://api.kimi.ai/coding/v1");

  assertEquals(fallbackOAuthModels("zai-coding").length, ZAI_FALLBACK_MODELS.length);
});

function fakeCatalogAdmin(initial: {
  providerId?: string;
  models?: Array<{
    id?: string;
    model_id: string;
    name?: string;
    capabilities?: string[];
    context_limit?: number | null;
    metadata?: Record<string, unknown> | null;
    is_active?: boolean;
    auth_method?: string;
  }>;
  syncedAt?: string | null;
  upsertError?: { message: string; code?: string } | null;
  failModelReadOnCall?: number;
} = {}) {
  const providerId = initial.providerId ?? "prov-1";
  const syncedModels = (initial.models ?? []).map((m, idx) => ({
    id: m.id ?? `row-${idx + 1}`,
    name: m.name ?? m.model_id,
    description: null as string | null,
    capabilities: m.capabilities ?? ["chat"],
    context_limit: m.context_limit ?? null,
    cost_per_1m_input_tokens: null as number | null,
    cost_per_1m_output_tokens: null as number | null,
    metadata: m.metadata ?? ({} as Record<string, unknown>),
    is_active: m.is_active ?? true,
    ...m,
  }));
  let syncedAt = initial.syncedAt ?? null;
  let syncWrites = 0;
  let modelReadCalls = 0;

  function queryChain<T>(resolveValue: () => T) {
    const chain = {
      eq: () => chain,
      is: () => chain,
      like: () => chain,
      select: () => chain,
      abortSignal: () => chain,
      maybeSingle: async () => resolveValue(),
      then: (resolve: (v: T) => void) => resolve(resolveValue()),
    };
    return chain;
  }

  const admin = {
    from(table: string) {
      if (table === "ai_providers") {
        return {
          select: () => queryChain(() => ({ data: { id: providerId, provider_code: "minimax", api_key_env_var: "MINIMAX_API_KEY" }, error: null })),
        };
      }
      if (table === "ai_models") {
        return {
          select: () =>
            queryChain(() => {
              modelReadCalls++;
              if (initial.failModelReadOnCall !== undefined && modelReadCalls >= initial.failModelReadOnCall) {
                return { data: null, error: { message: "catalog read failed" } };
              }
              return { data: syncedModels.map((m) => ({ ...m })), error: null };
            }),
          upsert: (
            rows: Array<{
              id?: string;
              model_id: string;
              name?: string;
              capabilities?: string[];
              metadata?: Record<string, unknown> | null;
              is_active?: boolean;
            }>,
            opts?: { onConflict?: string; ignoreDuplicates?: boolean },
          ) => {
            const run = () => {
              if (initial.upsertError) {
                return { data: null, error: initial.upsertError };
              }
              syncWrites++;
              const inserted: Array<{ id: string }> = [];
              for (const row of rows) {
                const idx = syncedModels.findIndex((m) => m.model_id === row.model_id);
                if (idx >= 0) {
                  if (!opts?.ignoreDuplicates) {
                    syncedModels[idx] = { ...syncedModels[idx], ...row };
                  }
                } else {
                  const id = row.id ?? `row-${syncedModels.length + 1}`;
                  syncedModels.push({
                    id,
                    name: row.name ?? row.model_id,
                    description: null,
                    capabilities: row.capabilities ?? ["chat"],
                    context_limit: null,
                    cost_per_1m_input_tokens: null,
                    cost_per_1m_output_tokens: null,
                    metadata: row.metadata ?? {},
                    is_active: row.is_active ?? true,
                    ...row,
                  });
                  inserted.push({ id });
                }
              }
              return { data: inserted, error: null };
            };
            return queryChain(run);
          },
          update: (patch: Record<string, unknown>) => {
            const filters: Array<{ col: string; val: unknown }> = [];
            const chain = {
              eq: (col: string, val: unknown) => {
                filters.push({ col, val });
                return chain;
              },
              is: (col: string, val: unknown) => {
                filters.push({ col, val });
                return chain;
              },
              select: () => chain,
              abortSignal: () => chain,
              then: (resolve: (v: { data: Array<{ id: string }> | null; error: null }) => void) => {
                syncWrites++;
                const idx = syncedModels.findIndex((m) =>
                  filters.every((f) => (m as Record<string, unknown>)[f.col] === f.val),
                );
                if (idx < 0) return resolve({ data: [], error: null });
                syncedModels[idx] = { ...syncedModels[idx], ...patch };
                return resolve({ data: [{ id: syncedModels[idx].id }], error: null });
              },
            };
            return chain;
          },
        };
      }
      if (table === "system_settings") {
        return {
          select: (cols: string) =>
            queryChain(() =>
              cols.includes("key")
                ? { data: syncedAt ? [{ key: "model_catalog_synced_at_zai_oauth", value: { at: syncedAt } }] : [], error: null }
                : { data: syncedAt ? { value: { at: syncedAt } } : null, error: null },
            ),
          upsert: (row: { value?: { at?: string } }) =>
            queryChain(() => {
              if (row?.value?.at) syncedAt = row.value.at;
              return { data: null, error: null };
            }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  };

  return { admin, getSyncWrites: () => syncWrites };
}

Deno.test("listOAuthModelsWithStatus returns cached/fallback when disconnected without refreshing tokens or writing catalogue", async () => {
  const { admin, getSyncWrites } = fakeCatalogAdmin({
    models: [{ model_id: "glm-4.7-live" }],
    syncedAt: "2026-11-01T00:00:00.000Z",
  });
  let tokenCalls = 0;
  let fetchCalls = 0;
  const snap = await listOAuthModelsWithStatus(
    {
      admin: admin as never,
      getAccessToken: async () => {
        tokenCalls++;
        return "tok";
      },
      fetchImpl: async () => {
        fetchCalls++;
        return Response.json({});
      },
    },
    "zai-coding",
    false,
    true,
  );
  assertEquals(snap.models, ["glm-4.7-live"]);
  assertEquals(tokenCalls, 0);
  assertEquals(fetchCalls, 0);
  assertEquals(getSyncWrites(), 0);
});

Deno.test("listOAuthModelsWithStatus never overwrites existing synced catalogue when MiniMax/Z.ai falls back", async () => {
  const { admin, getSyncWrites } = fakeCatalogAdmin({
    models: [{ model_id: "MiniMax-Live-Real" }],
    syncedAt: "2026-11-01T00:00:00.000Z", // stale
  });
  const snap = await listOAuthModelsWithStatus(
    {
      admin: admin as never,
      getAccessToken: async () => "mm-tok",
      fetchImpl: async () => new Response("no", { status: 404 }),
      nowMs: () => Date.parse("2026-12-01T00:00:00.000Z"),
    },
    "minimax-code",
    true,
    true,
  );
  assertEquals(snap.models, ["MiniMax-Live-Real"]);
  assertEquals(getSyncWrites(), 0, "fallback list must never overwrite an existing synced catalogue");
});

Deno.test("listOAuthModelsWithStatus seeds fallback when nothing was ever synced", async () => {
  const { admin, getSyncWrites } = fakeCatalogAdmin({ models: [], syncedAt: null });
  const snap = await listOAuthModelsWithStatus(
    {
      admin: admin as never,
      getAccessToken: async () => "zai-tok",
      fetchImpl: async () => new Response("no", { status: 404 }),
      nowMs: () => Date.parse("2026-12-01T00:00:00.000Z"),
    },
    "zai-coding",
    true,
    false,
  );
  assertEquals(snap.models, ZAI_FALLBACK_MODELS.map((m) => m.id));
  assertEquals(getSyncWrites(), 1, "initial empty catalogue should be seeded with fallback once");
});

Deno.test("listOAuthModelsWithStatus preserves previous snapshot and reports error when catalogue persistence fails", async () => {
  const previousSyncedAt = "2026-11-01T00:00:00.000Z";
  const { admin } = fakeCatalogAdmin({
    models: [{ model_id: "persisted-kimi-model" }],
    syncedAt: previousSyncedAt,
    upsertError: { message: "db write failed" },
  });

  const snap = await listOAuthModelsWithStatus(
    {
      admin: admin as never,
      getAccessToken: async () => "kimi-tok",
      fetchImpl: async () => Response.json({ data: [{ id: "unpersisted-new-model", type: "chat" }] }),
      nowMs: () => Date.parse("2026-12-01T00:00:00.000Z"),
    },
    "kimi-coding",
    true,
    true,
  );

  assertEquals(snap.models, ["persisted-kimi-model"]);
  assertEquals(snap.syncedAt, previousSyncedAt);
  assert(snap.error !== null && snap.error.length > 0, "catalogue persistence failure must surface as models_error");

  const emptyAdmin = fakeCatalogAdmin({
    models: [],
    syncedAt: null,
    upsertError: { message: "duplicate key value violates unique constraint \"ai_models_provider_id_model_id_key\"", code: "23505" },
  }).admin;

  const emptySnap = await listOAuthModelsWithStatus(
    {
      admin: emptyAdmin as never,
      getAccessToken: async () => "kimi-tok",
      fetchImpl: async () => Response.json({ data: [{ id: "unpersisted-new-model", type: "chat" }] }),
      nowMs: () => Date.parse("2026-12-01T00:00:00.000Z"),
    },
    "kimi-coding",
    true,
    true,
  );

  assertEquals(emptySnap.models, []);
  assertEquals(emptySnap.syncedAt, null);
  assert(emptySnap.error !== null && emptySnap.error.includes("contract migration"));
});

Deno.test("null entries are skipped without discarding valid models, boundary-spanning tokens are redacted before truncation, and stamp failure re-reads fresh rows", async () => {
  const secretToken = ["sk", "ant", "secret", "boundary", "token", "999"].join("-");
  const prefix = "x".repeat(165);
  const boundaryErr = await listLiveOAuthModels(
    "anthropic",
    secretToken,
    async () => new Response(`${prefix}${secretToken}`, { status: 500 }),
  );
  assertEquals(boundaryErr.error?.includes("sk-ant-secret"), false);
  assertEquals(boundaryErr.error?.includes("[REDACTED]"), true);

  const kimiWithNull = await listLiveOAuthModels(
    "kimi-coding",
    "kimi-tok",
    async () => Response.json({ data: [null, "bad", { id: "kimi-for-coding", type: "chat" }] }),
  );
  assertEquals(kimiWithNull.models.map((m) => m.id), ["kimi-for-coding"]);

  const anthropicWithNull = await listLiveOAuthModels(
    "anthropic",
    "ant-tok",
    async () => Response.json({ data: [null, { id: "claude-sonnet-4-6" }] }),
  );
  assertEquals(anthropicWithNull.models.map((m) => m.id), ["claude-sonnet-4-6"]);
  assertEquals(anthropicWithNull.source, "fallback");
  assertEquals(anthropicWithNull.partial, true);
  assertEquals(anthropicWithNull.error, "Invalid model catalogue response");

  // Stamp write failure after ai_models commit must return the freshly persisted rows, not the deactivated old row.
  const syncedRows: Array<{
    id?: string;
    model_id: string;
    name?: string;
    description?: string | null;
    capabilities?: string[];
    context_limit?: number | null;
    cost_per_1m_input_tokens?: number | null;
    cost_per_1m_output_tokens?: number | null;
    metadata?: Record<string, unknown> | null;
    is_active?: boolean;
  }> = [{
    id: "m-old",
    model_id: "old-kimi",
    name: "old-kimi",
    description: null,
    capabilities: ["chat"],
    context_limit: null,
    cost_per_1m_input_tokens: null,
    cost_per_1m_output_tokens: null,
    metadata: {},
    is_active: true,
  }];
  const stampFailingAdmin = {
    from(table: string) {
      if (table === "ai_providers") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { id: "p-kimi", provider_code: "moonshot", api_key_env_var: "MOONSHOT_API_KEY" }, error: null }),
            }),
          }),
        };
      }
      if (table === "ai_models") {
        return {
          select: () => {
            const chain = {
              eq: () => chain,
              abortSignal: () => chain,
              then: (resolve: (v: { data: unknown[]; error: null }) => void) => resolve({ data: [...syncedRows], error: null }),
            };
            return chain;
          },
          upsert: (
            rows: Array<{ id?: string; model_id: string; is_active?: boolean }>,
            opts?: { ignoreDuplicates?: boolean },
          ) => {
            const chain = {
              select: () => chain,
              abortSignal: () => chain,
              then: (resolve: (v: { data: Array<{ id: string }>; error: null }) => void) => {
                const inserted: Array<{ id: string }> = [];
                for (const row of rows) {
                  const idx = syncedRows.findIndex((m) => m.model_id === row.model_id);
                  if (idx >= 0) {
                    if (!opts?.ignoreDuplicates) syncedRows[idx] = { ...syncedRows[idx], ...row };
                  } else {
                    const id = row.id ?? `row-${syncedRows.length + 1}`;
                    syncedRows.push({ ...row, id });
                    inserted.push({ id });
                  }
                }
                return resolve({ data: inserted, error: null });
              },
            };
            return chain;
          },
          update: (patch: Record<string, unknown>) => {
            const filters: Array<{ col: string; val: unknown }> = [];
            const chain = {
              eq: (col: string, val: unknown) => {
                filters.push({ col, val });
                return chain;
              },
              is: (col: string, val: unknown) => {
                filters.push({ col, val });
                return chain;
              },
              select: () => chain,
              abortSignal: () => chain,
              then: (resolve: (v: { data: Array<{ id: string }>; error: null }) => void) => {
                const idx = syncedRows.findIndex((m) =>
                  filters.every((f) => (m as Record<string, unknown>)[f.col] === f.val),
                );
                if (idx < 0) return resolve({ data: [], error: null });
                syncedRows[idx] = { ...syncedRows[idx], ...patch };
                return resolve({ data: [{ id: syncedRows[idx].id ?? "m-updated" }], error: null });
              },
            };
            return chain;
          },
        };
      }
      if (table === "system_settings") {
        return {
          select: () => {
            const chain = {
              eq: () => chain,
              like: () => chain,
              abortSignal: () => chain,
              maybeSingle: async () => ({ data: { value: { at: "2026-11-01T00:00:00.000Z" } }, error: null }),
              then: (resolve: (v: { data: unknown[]; error: null }) => void) => resolve({ data: [], error: null }),
            };
            return chain;
          },
          upsert: () => {
            const chain = {
              abortSignal: () => chain,
              then: (resolve: (v: { error: { message: string } }) => void) =>
                resolve({ error: { message: "stamp write failed" } }),
            };
            return chain;
          },
        };
      }
      throw new Error(`unexpected ${table}`);
    },
  };

  const snap = await listOAuthModelsWithStatus(
    {
      admin: stampFailingAdmin as never,
      getAccessToken: async () => "kimi-tok",
      fetchImpl: async () => Response.json({ data: [{ id: "new-kimi", type: "chat" }] }),
      nowMs: () => Date.parse("2026-12-01T00:00:00.000Z"),
    },
    "kimi-coding",
    true,
    true,
  );
  assertEquals(snap.models, ["new-kimi"]);
  assertEquals(snap.syncedAt, "2026-11-01T00:00:00.000Z");
  assert(snap.error !== null && snap.error.length > 0);
});

Deno.test("listLiveOAuthModels keeps text-only chat models when supported_parameters omits tools and records toolCalling metadata", async () => {
  const res = await listLiveOAuthModels(
    "kimi-coding",
    "kimi-tok",
    async () =>
      Response.json({
        data: [
          { id: "kimi-text-only", type: "chat", supported_parameters: ["temperature", "max_tokens"] },
          { id: "kimi-with-tools", type: "chat", supported_parameters: ["temperature", "tools"] },
          { id: "kimi-embed", type: "embedding", supported_parameters: ["dimensions"] },
        ],
      }),
  );
  assertEquals(res.error, null);
  assertEquals(res.models.map((m) => m.id), ["kimi-text-only", "kimi-with-tools"]);
  assertEquals(res.models[0].toolCalling, false);
  assertEquals(res.models[1].toolCalling, true);

  const catalog = toMappedOAuthCatalog(res.models);
  assertEquals(catalog.models[0].metadata, {
    supported_parameters: ["temperature", "max_tokens"],
  });
  assertEquals(catalog.models[1].metadata, {
    supported_parameters: ["temperature", "tools"],
    tool_calling: true,
  });

  // Text-only metadata must NOT lock `tool_calling: false`: routing sees no `"tools"`,
  // and a later live sync that adds `"tools"` re-enables `tool_calling: true`.
  const firstRow = {
    ...catalog.models[0],
    id: "row-kimi-text",
    is_active: true,
  };
  assertEquals(supportsAgentApiTools(firstRow), false);

  const upgradedCatalog = toMappedOAuthCatalog([
    { id: "kimi-text-only", name: "kimi-text-only", description: null, contextWindow: null, supportedParameters: ["temperature", "tools"], toolCalling: true },
  ]);
  const upgradePlan = planCatalogSync([firstRow], upgradedCatalog, new Set());
  assertEquals(upgradePlan.updates[0]?.metadata, {
    supported_parameters: ["temperature", "tools"],
    tool_calling: true,
  });
  assertEquals(supportsAgentApiTools(upgradePlan.updates[0]!), true);

  // Removing `"tools"` in a later sync clears `tool_calling: true` without locking `false`.
  const downgradedCatalog = toMappedOAuthCatalog([
    { id: "kimi-text-only", name: "kimi-text-only", description: null, contextWindow: null, supportedParameters: ["temperature"], toolCalling: false },
  ]);
  const downgradePlan = planCatalogSync(
    [{ ...upgradePlan.updates[0]!, id: "row-kimi-text", is_active: true }],
    downgradedCatalog,
    new Set(),
  );
  assertEquals(downgradePlan.updates[0]?.metadata, {
    supported_parameters: ["temperature"],
  });
  assertEquals(supportsAgentApiTools(downgradePlan.updates[0]!), false);
});

Deno.test("MiniMax and Z.ai surface auth and outage errors while suppressing only unsupported /models statuses", async () => {
  const mmTestToken = "mm-tok";
  const mm401 = await listLiveOAuthModels(
    "minimax-code",
    mmTestToken,
    async () => new Response(`unauthorized ${mmTestToken}`, { status: 401 }),
  );
  assertEquals(mm401.source, "fallback");
  assertEquals(mm401.models.map((m) => m.id), MINIMAX_FALLBACK_MODELS.map((m) => m.id));
  assert(mm401.error !== null && mm401.error.includes("401"));
  assert(!mm401.error.includes(mmTestToken));

  const zai503 = await listLiveOAuthModels(
    "zai-coding",
    "za-tok",
    async () => new Response("service unavailable", { status: 503 }),
  );
  assertEquals(zai503.source, "fallback");
  assertEquals(zai503.models.map((m) => m.id), ZAI_FALLBACK_MODELS.map((m) => m.id));
  assert(zai503.error !== null && zai503.error.includes("503"));

  const zaiTimeout = await listLiveOAuthModels(
    "zai-coding",
    "za-tok",
    async () => {
      throw new DOMException("The operation timed out", "TimeoutError");
    },
  );
  assertEquals(zaiTimeout.source, "fallback");
  assert(zaiTimeout.error !== null && zaiTimeout.error.includes("timed out"));

  const mm405 = await listLiveOAuthModels("minimax-code", "mm-tok", async () => new Response("no", { status: 405 }));
  assertEquals(mm405.source, "fallback");
  assertEquals(mm405.error, null);

  // On an unsynced catalogue, a 401 must surface the error and NOT stamp syncedAt.
  const { admin, getSyncWrites } = fakeCatalogAdmin({ models: [], syncedAt: null });
  const snap = await listOAuthModelsWithStatus(
    {
      admin: admin as never,
      getAccessToken: async () => "za-tok",
      fetchImpl: async () => new Response("invalid token", { status: 401 }),
      nowMs: () => Date.parse("2026-12-01T00:00:00.000Z"),
    },
    "zai-coding",
    true,
    false,
  );
  assertEquals(snap.models, ZAI_FALLBACK_MODELS.map((m) => m.id));
  assertEquals(snap.syncedAt, null);
  assert(snap.error !== null && snap.error.includes("401"));
  assertEquals(getSyncWrites(), 0);
});

Deno.test("listLiveOAuthModels distinguishes HTTP 200 error envelopes and non-catalogue bodies from genuine empty lists", async () => {
  const mmBaseRespErr = await listLiveOAuthModels(
    "minimax-code",
    "mm-tok",
    async () => Response.json({ base_resp: { status_code: 1004, status_msg: "unauthorized" } }),
  );
  assertEquals(mmBaseRespErr.source, "fallback");
  assert(mmBaseRespErr.error !== null && mmBaseRespErr.error.includes("1004"));

  const mmNonCatalogue = await listLiveOAuthModels(
    "minimax-code",
    "mm-tok",
    async () => Response.json({ status: "unexpected" }),
  );
  assertEquals(mmNonCatalogue.source, "fallback");
  assert(mmNonCatalogue.error !== null);

  const zaiEmptyList = await listLiveOAuthModels(
    "zai-coding",
    "za-tok",
    async () => Response.json({ data: [] }),
  );
  assertEquals(zaiEmptyList.source, "fallback");
  assertEquals(zaiEmptyList.error, null);

  const mmNonChatOnly = await listLiveOAuthModels(
    "minimax-code",
    "mm-tok",
    async () => Response.json({ data: [{ id: "mm-embed", type: "embedding" }] }),
  );
  assertEquals(mmNonChatOnly.source, "fallback");
  assertEquals(mmNonChatOnly.error, null);

  const mmMalformedEntries = await listLiveOAuthModels(
    "minimax-code",
    "mm-tok",
    async () => Response.json({ data: [null, {}] }),
  );
  assertEquals(mmMalformedEntries.source, "fallback");
  assert(mmMalformedEntries.error !== null);

  const { admin: unsyncedAdmin, getSyncWrites } = fakeCatalogAdmin({ models: [], syncedAt: null });
  const malformedSnap = await listOAuthModelsWithStatus(
    {
      admin: unsyncedAdmin as never,
      getAccessToken: async () => "za-tok",
      fetchImpl: async () => Response.json({ data: [null, {}] }),
      nowMs: () => Date.parse("2026-12-01T00:00:00.000Z"),
    },
    "zai-coding",
    true,
    false,
  );
  assertEquals(malformedSnap.syncedAt, null);
  assert(malformedSnap.error !== null);
  assertEquals(getSyncWrites(), 0);

  const kimiMalformed = await listLiveOAuthModels(
    "kimi-coding",
    "km-tok",
    async () => Response.json({ data: [null, {}] }),
  );
  assertEquals(kimiMalformed.source, "fallback");
  assertEquals(kimiMalformed.models, []);
  assert(kimiMalformed.error !== null);

  const kimiEnvelopeErr = await listLiveOAuthModels(
    "kimi-coding",
    "km-tok",
    async () => Response.json({ error: { message: "unauthorized" } }),
  );
  assertEquals(kimiEnvelopeErr.source, "fallback");
  assertEquals(kimiEnvelopeErr.models, []);
  assert(kimiEnvelopeErr.error !== null && kimiEnvelopeErr.error.includes("unauthorized"));
});

Deno.test("partial malformed compatible catalogues preserve usable models with error and suppress sync/deactivation", async () => {
  const partialLive = await listLiveOAuthModels(
    "zai-coding",
    "za-tok",
    async () => Response.json({ data: [{ id: "glm-4.7" }, { display_name: "GLM 4.6" }] }),
  );
  assertEquals(partialLive.source, "fallback");
  assertEquals(partialLive.models.map((m) => m.id), ["glm-4.7"]);
  assertEquals(partialLive.error, "Invalid model catalogue response");

  const previousSyncedAt = "2026-11-01T00:00:00.000Z";
  const { admin, getSyncWrites } = fakeCatalogAdmin({
    models: [{ model_id: "glm-4.6" }],
    syncedAt: previousSyncedAt,
  });
  const snap = await listOAuthModelsWithStatus(
    {
      admin: admin as never,
      getAccessToken: async () => "za-tok",
      fetchImpl: async () => Response.json({ data: [{ id: "glm-4.7" }, { display_name: "GLM 4.6" }] }),
      nowMs: () => Date.parse("2026-12-01T00:00:00.000Z"),
    },
    "zai-coding",
    true,
    true,
  );
  assertEquals(snap.models, ["glm-4.6"]);
  assertEquals(snap.syncedAt, previousSyncedAt);
  assertEquals(snap.error, "Invalid model catalogue response");
  assertEquals(getSyncWrites(), 0);
});

Deno.test("empty-normalized compatible IDs flag invalid catalogue instead of clean empty fallback", async () => {
  for (const badEntry of [{ id: "models/" }, { id: "   ", name: "GLM 4.6" }]) {
    const live = await listLiveOAuthModels(
      "zai-coding",
      "za-tok",
      async () => Response.json({ data: [badEntry] }),
    );
    assertEquals(live.source, "fallback");
    assertEquals(live.models.map((m) => m.id), ZAI_FALLBACK_MODELS.map((m) => m.id));
    assertEquals(live.error, "Invalid model catalogue response");

    const { admin, getSyncWrites } = fakeCatalogAdmin({ models: [], syncedAt: null });
    const snap = await listOAuthModelsWithStatus(
      {
        admin: admin as never,
        getAccessToken: async () => "za-tok",
        fetchImpl: async () => Response.json({ data: [badEntry] }),
        nowMs: () => Date.parse("2026-12-01T00:00:00.000Z"),
      },
      "zai-coding",
      true,
      false,
    );
    assertEquals(snap.syncedAt, null);
    assertEquals(snap.error, "Invalid model catalogue response");
    assertEquals(getSyncWrites(), 0);
  }
});

Deno.test("fetchJsonModels handles 404 body read timeouts, empty 200 fallback, and safe invalid-JSON errors", async () => {
  const timedOut404Res = new Response("not found", { status: 404 });
  Object.defineProperty(timedOut404Res, "text", {
    value: () => Promise.reject(new DOMException("The operation timed out", "TimeoutError")),
  });
  const timedOut404 = await listLiveOAuthModels(
    "minimax-code",
    "mm-tok",
    async () => timedOut404Res,
  );
  assertEquals(timedOut404.source, "fallback");
  assert(timedOut404.error !== null && timedOut404.error.includes("timed out"));

  for (const emptyBody of ["", "   \n"]) {
    const empty200 = await listLiveOAuthModels(
      "zai-coding",
      "za-tok",
      async () => new Response(emptyBody, { status: 200 }),
    );
    assertEquals(empty200.source, "fallback");
    assertEquals(empty200.error, null);
    assertEquals(empty200.models.map((m) => m.id), ZAI_FALLBACK_MODELS.map((m) => m.id));
  }

  const malformed200 = await listLiveOAuthModels(
    "minimax-code",
    "mm-tok",
    async () => new Response('{"secret":"mm-tok", broken', { status: 200 }),
  );
  assertEquals(malformed200.source, "fallback");
  assertEquals(malformed200.error, "Invalid model catalogue JSON");
});

Deno.test("Issue #597: disconnected 404/405/501 response streams stay on the error fallback path without stamping sync", async () => {
  for (const status of [404, 405, 501] as const) {
    const brokenUnsupportedRes = () => {
      const res = new Response("not found", { status });
      Object.defineProperty(res, "text", {
        value: () => Promise.reject(new TypeError("stream disconnected")),
      });
      return res;
    };

    const live = await listLiveOAuthModels("zai-coding", "za-tok", async () => brokenUnsupportedRes());
    assertEquals(live.source, "fallback");
    assert(live.error !== null && live.error.includes("stream disconnected"));
    assertEquals(live.partial, undefined);

    const { admin, getSyncWrites } = fakeCatalogAdmin({ models: [], syncedAt: null });
    const snap = await listOAuthModelsWithStatus(
      {
        admin: admin as never,
        getAccessToken: async () => "za-tok",
        fetchImpl: async () => brokenUnsupportedRes(),
        nowMs: () => Date.parse("2026-12-01T00:00:00.000Z"),
      },
      "zai-coding",
      true,
      false,
    );
    assertEquals(snap.syncedAt, null);
    assert(snap.error !== null && snap.error.includes("stream disconnected"));
    assertEquals(getSyncWrites(), 0);
  }
});

Deno.test("Issue #597: Test allowlist accepts validated partial discovery models without treating them as synced", async () => {
  // Kimi (no curated fallback): status advertises valid model despite unrelated malformed entry.
  const { admin: kimiAdmin, getSyncWrites: getKimiSyncWrites } = fakeCatalogAdmin({ models: [], syncedAt: null });
  const kimiSnap = await listOAuthModelsWithStatus(
    {
      admin: kimiAdmin as never,
      getAccessToken: async () => "km-tok",
      fetchImpl: async () => Response.json({ data: [{ id: "kimi-for-coding", type: "chat" }, { display_name: "bad" }] }),
      nowMs: () => Date.parse("2026-12-01T00:00:00.000Z"),
    },
    "kimi-coding",
    true,
    false,
  );
  assertEquals(kimiSnap.models, ["kimi-for-coding"]);
  assertEquals(kimiSnap.syncedAt, null);
  assertEquals(getKimiSyncWrites(), 0);

  const kimiAllowed = await resolveOAuthModelsForTest(
    kimiAdmin as never,
    "kimi-coding",
    "kimi-for-coding",
    {
      apiKey: "km-tok",
      fetchImpl: async () => Response.json({ data: [{ id: "kimi-for-coding", type: "chat" }, { display_name: "bad" }] }),
    },
  );
  assertEquals(kimiAllowed.map((m) => m.id), ["kimi-for-coding"]);

  // Z.ai (curated fallback exists): newly listed partial model absent from curated fallback is also testable.
  const { admin: zaiAdmin } = fakeCatalogAdmin({ models: [{ model_id: "glm-4.6" }], syncedAt: "2026-11-01T00:00:00.000Z" });
  const zaiPartialAllowed = await resolveOAuthModelsForTest(
    zaiAdmin as never,
    "zai-coding",
    "glm-5-new",
    {
      apiKey: "za-tok",
      fetchImpl: async () => Response.json({ data: [{ id: "glm-5-new" }, { display_name: "broken" }] }),
    },
  );
  assertEquals(zaiPartialAllowed.map((m) => m.id), ["glm-5-new"]);

  // Outage fallback (non-partial) must NOT override an existing synced catalogue for Test.
  const zaiOutageAllowed = await resolveOAuthModelsForTest(
    zaiAdmin as never,
    "zai-coding",
    "glm-4.7",
    {
      apiKey: "za-tok",
      fetchImpl: async () => new Response("unauthorized", { status: 401 }),
    },
  );
  assertEquals(zaiOutageAllowed.map((m) => m.id), ["glm-4.6"]);
});

Deno.test("Issue #597 round 2: a deactivated catalogue row is never re-offered by Test, and a failed catalogue read rejects", async () => {
  // 1. A deactivated dynamic model is refused before discovery can re-offer it.
  const { admin: kimiAdmin } = fakeCatalogAdmin({
    models: [{ model_id: "kimi-for-coding", is_active: false }],
    syncedAt: "2026-12-01T00:00:00.000Z",
  });
  let kimiDiscoveryCalls = 0;
  const kimiAllowed = await resolveOAuthModelsForTest(
    kimiAdmin as never,
    "kimi-coding",
    "kimi-for-coding",
    {
      apiKey: "km-tok",
      fetchImpl: async () => {
        kimiDiscoveryCalls++;
        return Response.json({ data: [{ id: "kimi-for-coding", type: "chat" }] });
      },
    },
  );
  assertEquals(kimiAllowed.map((m) => m.id), []);
  assertEquals(kimiDiscoveryCalls, 0);

  // 2. A deactivated built-in/curated model (Z.ai glm-4.7) is refused the same way.
  const { admin: zaiAdmin } = fakeCatalogAdmin({
    models: [{ model_id: "glm-4.7", is_active: false }],
    syncedAt: "2026-12-01T00:00:00.000Z",
  });
  const zaiAllowed = await resolveOAuthModelsForTest(zaiAdmin as never, "zai-coding", "glm-4.7", {
    apiKey: "za-tok",
    fetchImpl: async () => Response.json({ data: [{ id: "glm-4.7" }] }),
  });
  assertEquals(zaiAllowed.map((m) => m.id), []);

  // 3. Discovery for an unpersisted id never re-offers a deactivated id (partial path).
  const partial = await resolveOAuthModelsForTest(zaiAdmin as never, "zai-coding", "glm-5-new", {
    apiKey: "za-tok",
    fetchImpl: async () =>
      Response.json({ data: [{ id: "glm-5-new" }, { id: "glm-4.7" }, { display_name: "broken" }] }),
  });
  assertEquals(partial.map((m) => m.id), ["glm-5-new"]);

  // 4. Same for a fully valid live listing (source: "live").
  const { admin: kimiLiveAdmin } = fakeCatalogAdmin({
    models: [{ model_id: "kimi-retired", is_active: false }],
    syncedAt: "2026-12-01T00:00:00.000Z",
  });
  const live = await resolveOAuthModelsForTest(kimiLiveAdmin as never, "kimi-coding", "kimi-for-coding", {
    apiKey: "km-tok",
    fetchImpl: async () =>
      Response.json({
        data: [{ id: "kimi-for-coding", type: "chat" }, { id: "kimi-retired", type: "chat" }],
      }),
  });
  assertEquals(live.map((m) => m.id), ["kimi-for-coding"]);

  // 5. A failed catalogue read must not look like an empty one: it rejects and
  // never falls back to curated or live models.
  const failingAdmin = {
    from(table: string) {
      const value = table === "ai_providers"
        ? { data: { id: "prov-1", provider_code: "moonshot" }, error: null }
        : { data: null, error: { message: "catalog read failed" } };
      const chain = {
        eq: () => chain,
        abortSignal: () => chain,
        maybeSingle: async () => value,
        then: (resolve: (v: typeof value) => void) => resolve(value),
      };
      return { select: () => chain };
    },
  };
  let fallbackDiscoveryCalls = 0;
  await assertRejects(
    () =>
      resolveOAuthModelsForTest(failingAdmin as never, "kimi-coding", "kimi-for-coding", {
        apiKey: "km-tok",
        fetchImpl: async () => {
          fallbackDiscoveryCalls++;
          return Response.json({ data: [{ id: "kimi-for-coding", type: "chat" }] });
        },
      }),
    Error,
    "OAuth model catalog read failed",
  );
  assertEquals(fallbackDiscoveryCalls, 0);
});

Deno.test("Issue #597 round 3: listOAuthModelsWithStatus enforces monotonic inactive filtering and fails closed on catalogue read errors", async () => {
  const nowMs = () => Date.parse("2026-12-01T00:00:00.000Z");

  // 1. All-inactive rows (with and without syncedAt) never fall back to curated defaults on disconnected or outage/404 paths.
  for (const syncedAt of ["2026-11-01T00:00:00.000Z", null]) {
    const { admin, getSyncWrites } = fakeCatalogAdmin({
      models: [{ model_id: "glm-4.7", is_active: false }],
      syncedAt,
    });
    const disconnected = await listOAuthModelsWithStatus(
      { admin: admin as never, getAccessToken: async () => "za-tok", nowMs },
      "zai-coding",
      false,
    );
    assertEquals(disconnected.models, []);
    assertEquals(disconnected.error, null);

    const outage = await listOAuthModelsWithStatus(
      {
        admin: admin as never,
        getAccessToken: async () => "za-tok",
        fetchImpl: async () => new Response("no", { status: 404 }),
        nowMs,
      },
      "zai-coding",
      true,
      true,
    );
    assertEquals(outage.models, []);
    assertEquals(getSyncWrites(), 0);
  }

  // 1b. Fresh all-inactive synced catalogue returns [] without calling the provider again.
  const { admin: freshEmptyAdmin } = fakeCatalogAdmin({
    models: [{ model_id: "glm-4.7", is_active: false }],
    syncedAt: "2026-11-30T23:55:00.000Z",
  });
  let freshFetchCalls = 0;
  const freshSnap = await listOAuthModelsWithStatus(
    {
      admin: freshEmptyAdmin as never,
      getAccessToken: async () => "za-tok",
      fetchImpl: async () => {
        freshFetchCalls++;
        return Response.json({ data: [{ id: "glm-4.7" }] });
      },
      nowMs,
    },
    "zai-coding",
    true,
    false,
  );
  assertEquals(freshSnap, { models: [], syncedAt: "2026-11-30T23:55:00.000Z", error: null });
  assertEquals(freshFetchCalls, 0);

  // 2. Partial live response excludes deactivated IDs and keeps active/unpersisted valid IDs.
  const { admin: partialAdmin, getSyncWrites: getPartialWrites } = fakeCatalogAdmin({
    models: [{ model_id: "glm-4.7", is_active: false }],
    syncedAt: "2026-11-01T00:00:00.000Z",
  });
  const partialSnap = await listOAuthModelsWithStatus(
    {
      admin: partialAdmin as never,
      getAccessToken: async () => "za-tok",
      fetchImpl: async () =>
        Response.json({ data: [{ id: "glm-4.7" }, { id: "glm-5-new" }, { display_name: "bad" }] }),
      nowMs,
    },
    "zai-coding",
    true,
    true,
  );
  assertEquals(partialSnap.models, ["glm-5-new"]);
  assertEquals(getPartialWrites(), 0);

  // 3. Full live response keeps admin-deactivated rows hidden, while sync_deactivated rows reactivate.
  const { admin: liveAdmin } = fakeCatalogAdmin({
    models: [
      { model_id: "glm-4.7", is_active: false, metadata: {} },
      { model_id: "glm-4.5", is_active: false, metadata: { sync_deactivated: true } },
    ],
    syncedAt: "2026-11-01T00:00:00.000Z",
  });
  const liveSnap = await listOAuthModelsWithStatus(
    {
      admin: liveAdmin as never,
      getAccessToken: async () => "za-tok",
      fetchImpl: async () =>
        Response.json({ data: [{ id: "glm-4.7" }, { id: "glm-4.5" }, { id: "glm-5-new" }] }),
      nowMs,
    },
    "zai-coding",
    true,
    true,
  );
  assertEquals(liveSnap.models, ["glm-4.5", "glm-5-new"]);

  // 4. Initial catalogue read failure fails closed without calling provider or curated fallback.
  const { admin: initialFailAdmin } = fakeCatalogAdmin({ failModelReadOnCall: 1 });
  let initialFailFetchCalls = 0;
  const initialFailSnap = await listOAuthModelsWithStatus(
    {
      admin: initialFailAdmin as never,
      getAccessToken: async () => "za-tok",
      fetchImpl: async () => {
        initialFailFetchCalls++;
        return Response.json({ data: [{ id: "glm-4.7" }] });
      },
      nowMs,
    },
    "zai-coding",
    true,
    true,
  );
  assertEquals(initialFailSnap, { models: [], syncedAt: null, error: "model_catalog_read_failed" });
  assertEquals(initialFailFetchCalls, 0);

  // 5. Post-sync re-read failure never filters with a stale pre-sync inactiveSet snapshot.
  const { admin: postSyncFailAdmin } = fakeCatalogAdmin({
    models: [{ model_id: "glm-4.6", is_active: true }],
    syncedAt: "2026-11-01T00:00:00.000Z",
    failModelReadOnCall: 3, // 1: initial read, 2: runCatalogSync read, 3: post-sync re-read
  });
  const postSyncFailSnap = await listOAuthModelsWithStatus(
    {
      admin: postSyncFailAdmin as never,
      getAccessToken: async () => "za-tok",
      fetchImpl: async () => Response.json({ data: [{ id: "glm-4.7" }, { id: "glm-5-new" }] }),
      nowMs,
    },
    "zai-coding",
    true,
    true,
  );
  assertEquals(postSyncFailSnap.models, []);
  assertEquals(postSyncFailSnap.error, "model_catalog_read_failed");
  assert(postSyncFailSnap.syncedAt !== null);
});

Deno.test("Issue #615 (nCb0): failed recovery reread after sync-stamp write failure fails closed without serving pre-sync snapshot", async () => {
  const syncedRows: Array<{
    id?: string;
    model_id: string;
    name?: string;
    description?: string | null;
    capabilities?: string[];
    context_limit?: number | null;
    cost_per_1m_input_tokens?: number | null;
    cost_per_1m_output_tokens?: number | null;
    metadata?: Record<string, unknown> | null;
    is_active?: boolean;
  }> = [{
    id: "m-old",
    model_id: "old-kimi",
    name: "old-kimi",
    description: null,
    capabilities: ["chat"],
    context_limit: null,
    cost_per_1m_input_tokens: null,
    cost_per_1m_output_tokens: null,
    metadata: {},
    is_active: true,
  }];
  let modelReads = 0;
  let modelWrites = 0;
  const stampAndRereadFailAdmin = {
    from(table: string) {
      if (table === "ai_providers") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { id: "p-kimi", provider_code: "moonshot", api_key_env_var: "MOONSHOT_API_KEY" }, error: null }),
            }),
          }),
        };
      }
      if (table === "ai_models") {
        return {
          select: () => {
            const chain = {
              eq: () => chain,
              abortSignal: () => chain,
              then: (resolve: (v: { data: unknown[] | null; error: { message: string } | null }) => void) => {
                modelReads++;
                // 1: initial read, 2: runCatalogSync read, 3: recovery reread after stamp failure.
                if (modelReads >= 3) {
                  return resolve({ data: null, error: { message: "catalog reread failed" } });
                }
                return resolve({ data: [...syncedRows], error: null });
              },
            };
            return chain;
          },
          upsert: (
            rows: Array<{ id?: string; model_id: string; is_active?: boolean }>,
            opts?: { ignoreDuplicates?: boolean },
          ) => {
            const chain = {
              select: () => chain,
              abortSignal: () => chain,
              then: (resolve: (v: { data: Array<{ id: string }>; error: null }) => void) => {
                modelWrites++;
                const inserted: Array<{ id: string }> = [];
                for (const row of rows) {
                  const idx = syncedRows.findIndex((m) => m.model_id === row.model_id);
                  if (idx >= 0) {
                    if (!opts?.ignoreDuplicates) syncedRows[idx] = { ...syncedRows[idx], ...row };
                  } else {
                    const id = row.id ?? `row-${syncedRows.length + 1}`;
                    syncedRows.push({ ...row, id });
                    inserted.push({ id });
                  }
                }
                return resolve({ data: inserted, error: null });
              },
            };
            return chain;
          },
          update: (patch: Record<string, unknown>) => {
            const filters: Array<{ col: string; val: unknown }> = [];
            const chain = {
              eq: (col: string, val: unknown) => {
                filters.push({ col, val });
                return chain;
              },
              is: (col: string, val: unknown) => {
                filters.push({ col, val });
                return chain;
              },
              select: () => chain,
              abortSignal: () => chain,
              then: (resolve: (v: { data: Array<{ id: string }>; error: null }) => void) => {
                modelWrites++;
                const idx = syncedRows.findIndex((m) =>
                  filters.every((f) => (m as Record<string, unknown>)[f.col] === f.val),
                );
                if (idx < 0) return resolve({ data: [], error: null });
                syncedRows[idx] = { ...syncedRows[idx], ...patch };
                return resolve({ data: [{ id: syncedRows[idx].id ?? "m-updated" }], error: null });
              },
            };
            return chain;
          },
        };
      }
      if (table === "system_settings") {
        return {
          select: () => {
            const chain = {
              eq: () => chain,
              like: () => chain,
              abortSignal: () => chain,
              maybeSingle: async () => ({ data: { value: { at: "2026-11-01T00:00:00.000Z" } }, error: null }),
              then: (resolve: (v: { data: unknown[]; error: null }) => void) => resolve({ data: [], error: null }),
            };
            return chain;
          },
          upsert: () => {
            const chain = {
              abortSignal: () => chain,
              then: (resolve: (v: { error: { message: string } }) => void) =>
                resolve({ error: { message: "stamp write failed" } }),
            };
            return chain;
          },
        };
      }
      throw new Error(`unexpected ${table}`);
    },
  };

  const snap = await listOAuthModelsWithStatus(
    {
      admin: stampAndRereadFailAdmin as never,
      getAccessToken: async () => "kimi-tok",
      fetchImpl: async () => Response.json({ data: [{ id: "new-kimi", type: "chat" }] }),
      nowMs: () => Date.parse("2026-12-01T00:00:00.000Z"),
    },
    "kimi-coding",
    true,
    true,
  );
  assertEquals(modelWrites, 2);
  assertEquals(modelReads, 3);
  assertEquals(snap, {
    models: [],
    syncedAt: null,
    error: "model_catalog_read_failed",
  });
});

Deno.test("PRRT_kwDOTBx00c6_tDMR: a malformed catalogue is refused as a whole, and a partly readable one is synced additively", async () => {
  const codexToken = fakeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_42" } });
  const cases = [
    {
      provider: "openai-codex" as const,
      token: codexToken,
      mixedPayload: { models: [null, { display_name: "missing slug" }, { slug: "gpt-5.4-codex", visibility: "list" }] },
      allBadPayload: { models: [null, { slug: "   " }] },
      validId: "gpt-5.4-codex",
      existingId: "gpt-5.3-codex",
      deactivatedId: "gpt-5.2-codex",
      // The Codex catalogue is read in part: the readable models are synced
      // additively, so a newly published model reaches the picker instead of
      // the whole catalogue being frozen at the models it already had.
      mixedSource: "fallback" as const,
      mixedError: "Invalid model catalogue response" as string | null,
      // The catalogue was written, so the read problem travels as a warning.
      mixedWarning: "Invalid model catalogue response" as string | null,
      mixedIncomplete: true as boolean | undefined,
      syncsCatalogue: true,
    },
    {
      provider: "anthropic" as const,
      token: "ant-tok",
      mixedPayload: { data: ["bad", { display_name: "missing id" }, { id: "claude-sonnet-4-6" }] },
      allBadPayload: { data: [null, { id: "   " }] },
      validId: "claude-sonnet-4-6",
      existingId: "claude-opus-4-6",
      deactivatedId: "claude-haiku-4-5",
      // The Anthropic catalogue is refused as a whole: it is read in full or
      // not at all, so a malformed payload never reaches the catalogue.
      mixedSource: "fallback" as const,
      mixedError: "Invalid model catalogue response" as string | null,
      mixedWarning: null as string | null,
      mixedIncomplete: undefined as boolean | undefined,
      syncsCatalogue: false,
    },
  ];

  for (const c of cases) {
    const partialRes = await listLiveOAuthModels(c.provider, c.token, async () => Response.json(c.mixedPayload));
    assertEquals(partialRes.source, c.mixedSource, c.provider);
    assertEquals(partialRes.partial, c.mixedSource === "fallback" ? true : undefined, c.provider);
    assertEquals(partialRes.error, c.mixedError, c.provider);
    assertEquals(partialRes.incomplete, c.mixedIncomplete, c.provider);
    assertEquals(partialRes.models.map((m) => m.id), [c.validId], c.provider);

    const emptyPartial = await listLiveOAuthModels(c.provider, c.token, async () => Response.json(c.allBadPayload));
    assertEquals(emptyPartial.source, "fallback", c.provider);
    assertEquals(emptyPartial.partial, undefined, c.provider);
    assertEquals(emptyPartial.error, "Invalid model catalogue response", c.provider);
    assertEquals(emptyPartial.models, [], c.provider);

    const { admin, getSyncWrites } = fakeCatalogAdmin({
      models: [
        { model_id: c.existingId, is_active: true },
        { model_id: c.deactivatedId, is_active: false, metadata: { sync_deactivated: true } },
      ],
      syncedAt: "2026-11-01T00:00:00.000Z",
    });
    const snap = await listOAuthModelsWithStatus(
      {
        admin: admin as never,
        getAccessToken: async () => c.token,
        fetchImpl: async () => Response.json(c.mixedPayload),
        nowMs: () => Date.parse("2026-12-01T00:00:00.000Z"),
      },
      c.provider,
      true,
      true,
    );
    // A catalogue that was written is not a failure: the read problem travels
    // as a warning, and the error stays empty. A client that reads it as an
    // error throws on a sync that did happen.
    assertEquals(snap.error, c.syncsCatalogue ? null : c.mixedError, c.provider);
    assertEquals(snap.warning ?? null, c.syncsCatalogue ? c.mixedWarning : null, c.provider);
    if (c.syncsCatalogue) {
      // A partly read catalogue is written additively: the models it names are
      // added and refreshed, and nothing is retired on the strength of an entry
      // the parser could not read.
      assertEquals(getSyncWrites() > 0, true, `${c.provider}: a partly read catalogue is synced`);
    } else {
      assertEquals(snap.models, [c.existingId], `${c.provider}: preserves existing synced catalogue`);
      assertEquals(getSyncWrites(), 0, `${c.provider}: partial malformed payload must not write catalogue`);
    }

    const testAllowed = await resolveOAuthModelsForTest(
      admin as never,
      c.provider,
      c.validId,
      { apiKey: c.token, fetchImpl: async () => Response.json(c.mixedPayload) },
    );
    // The catalogue the admin may test against holds the usable model, and
    // never a row the admin deactivated.
    assertEquals(testAllowed.map((m) => m.id).includes(c.validId), true, `${c.provider}: Test allows usable partial model`);
    assertEquals(testAllowed.map((m) => m.id).includes(c.deactivatedId), false, `${c.provider}: Test never allows a deactivated model`);
  }
});

Deno.test("listUserProviderModels returns live or fallback models and memoizes for 15 minutes per user/provider/revision", async () => {
  clearUserProviderModelsCache();
  const time = new FakeTime();
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls++;
    return Response.json({
      data: [{ id: `model-rev-${calls}`, type: "chat" }],
    });
  };
  try {
    const first = await listUserProviderModels("kimi-coding", "tok-1", fetchImpl, undefined, {
      userId: "user-1",
      revisionOrUpdatedAt: 1,
    });
    assertEquals(first.source, "live");
    assertEquals(first.models.map((m) => m.id), ["model-rev-1"]);
    assertEquals(calls, 1);

    // Within 15 minutes with same cacheKey -> cache hit, no network call.
    time.tick(OAUTH_MODEL_CACHE_TTL_MS - 1000);
    const hit = await listUserProviderModels("kimi-coding", "tok-1", fetchImpl, undefined, {
      userId: "user-1",
      revisionOrUpdatedAt: 1,
    });
    assertEquals(hit.models.map((m) => m.id), ["model-rev-1"]);
    assertEquals(calls, 1);

    // Different revision invalidates immediately.
    const revBump = await listUserProviderModels("kimi-coding", "tok-1", fetchImpl, undefined, {
      userId: "user-1",
      revisionOrUpdatedAt: 2,
    });
    assertEquals(revBump.models.map((m) => m.id), ["model-rev-2"]);
    assertEquals(calls, 2);

    // Different user does not share cache.
    const otherUser = await listUserProviderModels("kimi-coding", "tok-2", fetchImpl, undefined, {
      userId: "user-2",
      revisionOrUpdatedAt: 2,
    });
    assertEquals(otherUser.models.map((m) => m.id), ["model-rev-3"]);
    assertEquals(calls, 3);

    // After 15 minutes TTL expires -> re-fetches.
    time.tick(OAUTH_MODEL_CACHE_TTL_MS + 1);
    const expired = await listUserProviderModels("kimi-coding", "tok-1", fetchImpl, undefined, {
      userId: "user-1",
      revisionOrUpdatedAt: 2,
    });
    assertEquals(expired.models.map((m) => m.id), ["model-rev-4"]);
    assertEquals(calls, 4);

    // Fallback when live endpoint fails.
    const fallback = await listUserProviderModels(
      "zai-coding",
      "tok-z",
      async () => new Response("err", { status: 500 }),
    );
    assertEquals(fallback.source, "fallback");
    assertEquals(fallback.models.map((m) => m.id), ZAI_FALLBACK_MODELS.map((m) => m.id));
  } finally {
    time.restore();
    clearUserProviderModelsCache();
  }
});
