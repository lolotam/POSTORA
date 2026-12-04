import { assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { createHealthRunPorts } from "../ai-provider-health/deps.ts";
import { runCatalogSync } from "../_shared/modelCatalogSyncRun.ts";
import { toMappedOAuthCatalog } from "../_shared/aiOAuth/models.ts";
import { ProviderConfigurationError } from "../_shared/providerEndpoint.ts";
import { toggleAiModel } from "./toggleModel.ts";

Deno.env.set("SUPABASE_URL", "https://database.example.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", crypto.randomUUID());
Deno.env.set("SUPABASE_ANON_KEY", crypto.randomUUID());
const { handleAiConfigRequest } = await import("./handler.ts");

const adminUserId = crypto.randomUUID();
const encode = (body: unknown) =>
  btoa(JSON.stringify(body)).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
const authToken = [
  encode({ alg: "HS256", typ: "JWT" }),
  encode({ sub: adminUserId, exp: 4_000_000_000 }),
  encode(crypto.randomUUID()),
].join(".");

interface StoredModelRow {
  id: string;
  provider_id: string;
  model_id: string;
  name: string;
  description: string | null;
  is_active: boolean;
  capabilities: string[];
  context_limit: number | null;
  cost_per_1m_input_tokens: number | null;
  cost_per_1m_output_tokens: number | null;
  metadata: Record<string, unknown> | null;
  auth_method: "api_key" | "oauth";
  updated_at: string;
}

const MODEL_ROW_ID = "11111111-1111-4111-8111-111111111111";
const MISSING_MODEL_ID = "00000000-0000-0000-0000-000000000000";

function createCatalogHttpClient(options: {
  models: StoredModelRow[];
  providerCode?: string;
  isAdmin?: boolean;
  failModelRead?: boolean;
  failModelWrite?: boolean;
  failSystemLogWrite?: "error" | "throw";
  onBeforeModelUpdate?: (attempt: number) => void;
}) {
  const providerCode = options.providerCode ?? "zai";
  let updateAttempt = 0;
  let aiModelQueries = 0;
  const systemLogs: Array<Record<string, unknown>> = [];

  const dbFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const table = url.pathname.split("/").at(-1);
    if (table === "user") return Response.json({ id: adminUserId, email: "admin@example.test" });
    if (table === "user_roles") {
      return Response.json(options.isAdmin === false ? [] : [{ role: "admin" }]);
    }
    if (table === "system_logs") {
      if (options.failSystemLogWrite === "throw") {
        throw new Error("system_logs transport failed");
      }
      if (options.failSystemLogWrite === "error") {
        return new Response(JSON.stringify({ message: "system_logs insert failed" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      const parsed = JSON.parse(String(init?.body ?? "{}"));
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      systemLogs.push(...rows);
      return Response.json(rows);
    }
    if (url.pathname.endsWith("/get_ai_oauth_credentials")) {
      return Response.json({
        access: "za-tok",
        refresh: "za-ref",
        expires: Date.now() + 3_600_000,
        status: "connected",
      });
    }
    if (table === "ai_providers") {
      return Response.json({
        id: `prov-${providerCode}`,
        provider_code: providerCode,
        api_key_env_var: "ZAI_API_KEY",
        is_active: true,
      });
    }
    if (table === "system_settings") {
      if (url.searchParams.get("on_conflict")) return Response.json([]);
      const keyFilter = url.searchParams.get("key") ?? "";
      if (keyFilter.startsWith("like.")) return Response.json([]);
      return Response.json([]);
    }
    if (table === "ai_models") {
      aiModelQueries++;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url.searchParams.get("on_conflict")) {
        const rows = JSON.parse(String(init?.body ?? "[]")) as Array<Partial<StoredModelRow>>;
        const inserted: Array<{ id: string }> = [];
        for (const row of rows) {
          const idx = options.models.findIndex(
            (m) => m.model_id === row.model_id && m.auth_method === (row.auth_method ?? "api_key"),
          );
          const nextUpdatedAt = row.updated_at ?? new Date(Date.now() + 1000).toISOString();
          if (idx >= 0) {
            options.models[idx] = { ...options.models[idx], ...row, updated_at: nextUpdatedAt } as StoredModelRow;
          } else {
            const id = row.id ?? crypto.randomUUID();
            options.models.push({
              id,
              provider_id: row.provider_id ?? `prov-${providerCode}`,
              model_id: row.model_id ?? "",
              name: row.name ?? row.model_id ?? "",
              description: row.description ?? null,
              is_active: row.is_active ?? true,
              capabilities: row.capabilities ?? ["chat"],
              context_limit: row.context_limit ?? null,
              cost_per_1m_input_tokens: row.cost_per_1m_input_tokens ?? null,
              cost_per_1m_output_tokens: row.cost_per_1m_output_tokens ?? null,
              metadata: (row.metadata as Record<string, unknown> | null) ?? {},
              auth_method: (row.auth_method as "api_key" | "oauth") ?? "api_key",
              updated_at: nextUpdatedAt,
            });
            inserted.push({ id });
          }
        }
        return Response.json(inserted);
      }
      if (method === "PATCH") {
        updateAttempt++;
        options.onBeforeModelUpdate?.(updateAttempt);
        if (options.failModelWrite) {
          return new Response(JSON.stringify({ message: "write failed" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        const idFilter = url.searchParams.get("id")?.replace(/^eq\./, "");
        const activeFilter = url.searchParams.get("is_active")?.replace(/^eq\./, "");
        const updatedAtFilter = url.searchParams.get("updated_at")?.replace(/^eq\./, "");
        const patch = JSON.parse(String(init?.body ?? "{}")) as Partial<StoredModelRow>;
        const idx = options.models.findIndex((m) => {
          if (idFilter !== undefined && m.id !== idFilter) return false;
          if (activeFilter !== undefined && String(m.is_active) !== activeFilter) return false;
          if (updatedAtFilter !== undefined && m.updated_at !== updatedAtFilter) return false;
          return true;
        });
        if (idx < 0) return Response.json([]);
        options.models[idx] = { ...options.models[idx], ...patch };
        return Response.json([{ id: options.models[idx].id }]);
      }
      if (options.failModelRead) {
        return new Response(JSON.stringify({ message: "db timeout" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      const idFilter = url.searchParams.get("id")?.replace(/^eq\./, "");
      const authFilter = url.searchParams.get("auth_method")?.replace(/^eq\./, "");
      const filtered = options.models.filter((m) => {
        if (idFilter !== undefined && m.id !== idFilter) return false;
        if (authFilter !== undefined && m.auth_method !== authFilter) return false;
        return true;
      });
      return Response.json(filtered);
    }
    throw new Error(`unexpected table ${table}`);
  };

  const client = createClient("https://database.example.test", crypto.randomUUID(), {
    global: { fetch: dbFetch },
  });
  return { client, dbFetch, systemLogs, getAiModelQueries: () => aiModelQueries };
}

function makeModelRow(overrides: Partial<StoredModelRow> = {}): StoredModelRow {
  return {
    id: MODEL_ROW_ID,
    provider_id: "prov-zai",
    model_id: "glm-4.5",
    name: "GLM 4.5",
    description: null,
    is_active: false,
    capabilities: ["chat"],
    context_limit: 128_000,
    cost_per_1m_input_tokens: null,
    cost_per_1m_output_tokens: null,
    metadata: { sync_deactivated: true, tags: ["fast"] },
    auth_method: "oauth",
    updated_at: "2026-12-04T10:00:00.000Z",
    ...overrides,
  };
}

Deno.test("PRRT_kwDOTBx00c6_tDMX: toggleAiModel validates strict UUIDs, logs refusals cleanly, handles 404/DB errors, and clears sync_deactivated", async () => {
  const rows = [makeModelRow()];
  const { client, systemLogs, getAiModelQueries } = createCatalogHttpClient({ models: rows });

  for (const invalidBody of [
    null,
    {},
    { model_id: "   ", is_active: true },
    { model_id: "does-not-exist", is_active: true },
    { model_id: MODEL_ROW_ID, is_active: "yes" },
  ]) {
    const res = await toggleAiModel(client as never, invalidBody, undefined, adminUserId);
    assertEquals(res.status, 400);
  }
  assertEquals(getAiModelQueries(), 0, "invalid model_id or is_active must reject before querying ai_models");
  assertEquals(systemLogs.length, 5);
  for (const log of systemLogs) {
    assertEquals(log.level, "warn");
    assertEquals(log.category, "ai");
    assertEquals(log.source, "ai-config");
    assertEquals(log.user_id, adminUserId);
    assertEquals(log.metadata, { reason: "invalid_model_toggle" });
    assertEquals(JSON.stringify(log).includes("does-not-exist"), false);
  }

  const missing = await toggleAiModel(client as never, { model_id: MISSING_MODEL_ID, is_active: true }, undefined, adminUserId);
  assertEquals(missing.status, 404);
  assertEquals(systemLogs.length, 6);
  assertEquals(systemLogs.at(-1)?.metadata, { reason: "model_not_found", model_id: MISSING_MODEL_ID });

  const { client: failingClient } = createCatalogHttpClient({ models: rows, failModelRead: true });
  await assertRejects(
    () => toggleAiModel(failingClient as never, { model_id: MODEL_ROW_ID, is_active: true }),
    Error,
    "Model toggle read failed",
  );

  const enabled = await toggleAiModel(client as never, { model_id: MODEL_ROW_ID, is_active: true });
  assertEquals(enabled.status, 200);
  assertEquals(rows[0].is_active, true);
  assertEquals(rows[0].metadata, { tags: ["fast"] });
});

Deno.test("PRRT_kwDOTBx00c6_tDMX: toggleAiModel retries on concurrent sync CAS mismatch without re-injecting sync_deactivated and logs 409 on persistent conflict", async () => {
  // 1. Concurrent sync modifies row between read and update -> CAS retries, preserves concurrent metadata, clears sync_deactivated.
  const rows = [makeModelRow({ is_active: true, metadata: { tags: ["initial"] } })];
  const { client: retryClient } = createCatalogHttpClient({
    models: rows,
    onBeforeModelUpdate: (attempt) => {
      if (attempt === 1) {
        rows[0] = {
          ...rows[0],
          is_active: false,
          metadata: { tags: ["from-sync"], sync_deactivated: true },
          updated_at: "2026-12-04T10:00:05.000Z",
        };
      }
    },
  });
  const okRes = await toggleAiModel(retryClient as never, { model_id: MODEL_ROW_ID, is_active: false });
  assertEquals(okRes.status, 200);
  assertEquals(rows[0].is_active, false);
  assertEquals(rows[0].metadata, { tags: ["from-sync"] });

  // 2. Persistent concurrent modifications exhaust CAS retries, return 409, and log 1 refusal row.
  const conflictRows = [makeModelRow()];
  const { client: conflictClient, systemLogs } = createCatalogHttpClient({
    models: conflictRows,
    onBeforeModelUpdate: (attempt) => {
      conflictRows[0] = {
        ...conflictRows[0],
        updated_at: `2026-12-04T10:01:0${attempt}.000Z`,
      };
    },
  });
  const conflictRes = await toggleAiModel(conflictClient as never, { model_id: MODEL_ROW_ID, is_active: true }, undefined, adminUserId);
  assertEquals(conflictRes.status, 409);
  assertEquals(await conflictRes.json(), { error: "configuration_changed_retry" });
  assertEquals(systemLogs.length, 1);
  assertEquals(systemLogs[0].metadata, { reason: "configuration_changed_retry", model_id: MODEL_ROW_ID });
});

Deno.test("PRRT_kwDOTBx00c6_tDMX: HTTP PUT toggle-model enforces admin, preserves Rule #3, logs 403, and blocks health recovery after retire -> enable -> disable", async () => {
  const models: StoredModelRow[] = [
    makeModelRow({
      id: MODEL_ROW_ID,
      model_id: "glm-4.5",
      is_active: true,
      metadata: { tags: ["curated"] },
    }),
  ];
  const originalFetch = globalThis.fetch;

  const installHttpRouter = (opts: { isAdmin?: boolean; failModelRead?: boolean; failSystemLogWrite?: "error" | "throw" } = {}) => {
    const { client: dbClient, dbFetch, systemLogs } = createCatalogHttpClient({ models, ...opts });
    let inferenceCalls = 0;
    globalThis.fetch = ((input, init) => {
      const url = String(input);
      if (url.startsWith("https://database.example.test")) {
        return dbFetch(input, init);
      }
      if (url.includes("/models")) {
        return Promise.resolve(Response.json({ data: [{ id: "glm-4.5" }] }));
      }
      if (url.includes("/chat/completions")) {
        inferenceCalls++;
        return Promise.resolve(Response.json({}));
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    return { dbClient, systemLogs, getInferenceCalls: () => inferenceCalls };
  };

  try {
    // 1. Retire glm-4.5 via catalog sync -> sets is_active=false and metadata.sync_deactivated=true.
    const { dbClient } = installHttpRouter();
    const syncCatalogue = toMappedOAuthCatalog([
      { id: "glm-4.6", name: "GLM 4.6", description: null, contextWindow: 128_000 },
    ]);
    // Retire requires a managed capability; simulate chat-managed sync retiring glm-4.5.
    const retiringCatalog = { ...syncCatalogue, managedCapabilities: ["chat" as const] };
    const retireReport = await runCatalogSync(dbClient as never, "zai", globalThis.fetch, {
      authMethod: "oauth",
      catalogue: retiringCatalog,
    });
    assertEquals(retireReport.deactivated, 1);
    const retired = models.find((m) => m.model_id === "glm-4.5")!;
    assertEquals(retired.is_active, false);
    assertEquals(retired.metadata?.sync_deactivated, true);

    // 2. Non-admin PUT toggle-model is refused with 403 and writes 1 system_logs row.
    const nonAdminEnv = installHttpRouter({ isAdmin: false });
    const nonAdminRes = await handleAiConfigRequest(
      new Request("https://edge.example.test/ai-config?action=toggle-model", {
        method: "PUT",
        headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model_id: retired.id, is_active: true }),
      }),
    );
    assertEquals(nonAdminRes.status, 403);
    assertEquals(nonAdminEnv.systemLogs.length, 1);
    assertEquals(nonAdminEnv.systemLogs[0].user_id, adminUserId);
    assertEquals(nonAdminEnv.systemLogs[0].metadata, { reason: "not_admin" });

    // 3. Failed read returns sanitized 500 (never 404).
    installHttpRouter({ failModelRead: true });
    const failedReadRes = await handleAiConfigRequest(
      new Request("https://edge.example.test/ai-config?action=toggle-model", {
        method: "PUT",
        headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model_id: retired.id, is_active: true }),
      }),
    );
    assertEquals(failedReadRes.status, 500);

    // 4. Admin manually enables glm-4.5, then manually disables glm-4.5 -> sync_deactivated is cleared.
    installHttpRouter();
    for (const nextActive of [true, false]) {
      const res = await handleAiConfigRequest(
        new Request("https://edge.example.test/ai-config?action=toggle-model", {
          method: "PUT",
          headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model_id: retired.id, is_active: nextActive }),
        }),
      );
      assertEquals(res.status, 200);
      assertEquals(await res.json(), { success: true });
    }
    const updatedModel = models.find((m) => m.id === retired.id)!;
    assertEquals(updatedModel.is_active, false);
    assertEquals(updatedModel.metadata, { tags: ["curated"] });

    // Remove the synthetic glm-4.6 row so only admin-disabled glm-4.5 remains in Z.ai catalogue.
    const activeIdx = models.findIndex((m) => m.model_id === "glm-4.6");
    if (activeIdx >= 0) models.splice(activeIdx, 1);

    // 5. Health probe must NOT treat glm-4.5 as sync_deactivated or recover it even when upstream lists glm-4.5.
    const probeEnv = installHttpRouter();
    await assertRejects(
      () =>
        createHealthRunPorts(probeEnv.dbClient).probeOAuth(
          {
            provider_code: "zai",
            auth_method: "oauth",
            oauth_provider: "zai-coding",
            display_name: "Z.ai",
          },
          AbortSignal.timeout(1000),
        ),
      ProviderConfigurationError,
    );
    assertEquals(probeEnv.getInferenceCalls(), 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("PRRT_kwDOTBx00c6_vvdu: system_logs error or throw never alters toggle-model 400/404/409/403 status", async () => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    for (const failSystemLogWrite of ["error", "throw"] as const) {
      const { client } = createCatalogHttpClient({ models: [makeModelRow()], failSystemLogWrite });
      assertEquals((await toggleAiModel(client as never, { model_id: "bad-id", is_active: true })).status, 400);
      assertEquals((await toggleAiModel(client as never, { model_id: MISSING_MODEL_ID, is_active: true })).status, 404);

      const conflictRows = [makeModelRow()];
      const { client: conflictClient } = createCatalogHttpClient({
        models: conflictRows,
        failSystemLogWrite,
        onBeforeModelUpdate: (attempt) => {
          conflictRows[0] = { ...conflictRows[0], updated_at: `2026-12-04T11:00:0${attempt}.000Z` };
        },
      });
      assertEquals((await toggleAiModel(conflictClient as never, { model_id: MODEL_ROW_ID, is_active: true })).status, 409);

      const { dbFetch } = createCatalogHttpClient({ models: [makeModelRow()], isAdmin: false, failSystemLogWrite });
      globalThis.fetch = dbFetch;
      const res403 = await handleAiConfigRequest(
        new Request("https://edge.example.test/ai-config?action=toggle-model", {
          method: "PUT",
          headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model_id: MODEL_ROW_ID, is_active: true }),
        }),
      );
      assertEquals(res403.status, 403);
    }
  } finally {
    console.warn = originalWarn;
    globalThis.fetch = originalFetch;
  }
});
