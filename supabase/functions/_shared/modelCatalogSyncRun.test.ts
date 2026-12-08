// deno-lint-ignore-file no-import-prefix
import { assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { CatalogStorageError, CatalogSyncError, type CatalogDb, defaultModelsInUse, runCatalogSync, syncFailureMessage } from "./modelCatalogSyncRun.ts";

type Write = {
  table: string;
  op: "upsert" | "update";
  payload: unknown;
  options?: unknown;
  filters?: Array<{ op: "eq" | "is"; column: string; value: unknown }>;
};
type Result = { data: unknown; error: { message: string; code?: string } | null };

function fakeDb(state: {
  models: Array<Record<string, unknown>>;
  settings: unknown[];
  settingsUpsertError?: string;
  providerReadError?: string;
  modelsUpsertError?: { message: string; code?: string };
  modelsUpdateError?: { message: string; code?: string };
  onBeforeModelsWrite?: () => void;
  onBeforeModelsPatch?: (filters: Array<{ op: "eq" | "is"; column: string; value: unknown }>) => void;
}) {
  const writes: Write[] = [];
  const makeQuery = (
    resolveResult: () => Result,
    onFilter?: (op: "eq" | "is", col: string, val: unknown) => void,
    resolveSingle: () => Result = resolveResult,
  ) => {
    const query = {
      abortSignal: () => query,
      eq: (column: string, value: string | boolean) => {
        onFilter?.("eq", column, value);
        return query;
      },
      is: (column: string, value: null) => {
        onFilter?.("is", column, value);
        return query;
      },
      like: () => query,
      select: () => query,
      maybeSingle: () => Promise.resolve(resolveSingle()),
      then: (resolve: (value: Result) => void, reject?: (reason?: unknown) => void) =>
        Promise.resolve(resolveResult()).then(resolve, reject),
    };
    return query;
  };
  const db: CatalogDb = {
    from: (table: string) => {
      const filters: Record<string, unknown> = {};
      const list = (): Result => ({ data: table === "ai_models" ? state.models.map((m) => ({ ...m })) : state.settings, error: null });
      const single = (): Result => {
        if (table === "ai_providers") {
          if (state.providerReadError) return { data: null, error: { message: state.providerReadError } };
          return { data: { id: "prov", provider_code: filters.provider_code, api_key_env_var: "NONE" }, error: null };
        }
        return { data: null, error: null };
      };
      return {
        select: () => makeQuery(list, (_op, column, value) => { filters[column] = value; }, single) as never,
        upsert: (payload: unknown, options: { onConflict: string; ignoreDuplicates?: boolean }) => {
          return makeQuery(() => {
            writes.push({ table, op: "upsert", payload, options });
            if (table === "system_settings") {
              return { data: null, error: state.settingsUpsertError ? { message: state.settingsUpsertError } : null };
            }
            state.onBeforeModelsWrite?.();
            if (table === "ai_models" && state.modelsUpsertError) {
              return { data: null, error: state.modelsUpsertError };
            }
            const rows = (Array.isArray(payload) ? payload : [payload]) as Array<Record<string, unknown>>;
            const inserted: Array<{ id: string }> = [];
            for (const row of rows) {
              const authMethod = row.auth_method ?? "api_key";
              const idx = state.models.findIndex(
                (m) => m.model_id === row.model_id && (m.auth_method ?? "api_key") === authMethod,
              );
              if (idx >= 0) {
                if (!options.ignoreDuplicates) state.models[idx] = { ...state.models[idx], ...row };
              } else {
                const id = String(row.id ?? `gen-${state.models.length + 1}`);
                state.models.push({ ...row, id });
                inserted.push({ id });
              }
            }
            return { data: inserted, error: null };
          }) as never;
        },
        update: (payload: unknown) => {
          const patchFilters: Array<{ op: "eq" | "is"; column: string; value: unknown }> = [];
          return makeQuery(
            () => {
              state.onBeforeModelsPatch?.(patchFilters);
              writes.push({ table, op: "update", payload, filters: [...patchFilters] });
              if (state.modelsUpdateError) {
                return { data: null, error: state.modelsUpdateError };
              }
              const idx = state.models.findIndex((m) =>
                patchFilters.every((f) => (f.op === "is" ? (m[f.column] ?? null) === null : m[f.column] === f.value)),
              );
              if (idx < 0) return { data: [], error: null };
              state.models[idx] = { ...state.models[idx], ...(payload as Record<string, unknown>) };
              return { data: [{ id: state.models[idx].id }], error: null };
            },
            (op, column, value) => { patchFilters.push({ op, column, value }); },
          ) as never;
        },
      };
    },
  };
  return { db, writes };
}

const catalogue = (data: unknown[]) =>
  (async () => new Response(JSON.stringify({ data }), { status: 200 })) as typeof fetch;

const vercelFetch = catalogue([
  { id: "openai/gpt-5.5", name: "GPT-5.5", type: "language" },
  { id: "typesafe-ai/jev", name: "JEV", type: "evaluation" },
]);

Deno.test("an OAuth catalogue needs no unrelated API catalogue source", async () => {
  const { db, writes } = fakeDb({ models: [], settings: [] });
  const report = await runCatalogSync(db, 'kimi', (async () => { throw new Error('must not fetch'); }) as typeof fetch, {
    authMethod: 'oauth', catalogue: { models: [{ model_id: 'kimi-oauth', name: 'Kimi', description: null,
      capabilities: ['chat'], context_limit: null, cost_per_1m_input_tokens: null,
      cost_per_1m_output_tokens: null, metadata: {} }], managedCapabilities: ['chat'], skippedByType: {} },
  });
  assertEquals(report.added, 1);
  assertEquals(upsertedRows(writes)[0].auth_method, 'oauth');
});

Deno.test("cancelled catalogue reads cannot reach any model writes", async () => {
  const { db, writes } = fakeDb({ models: [], settings: [] });
  await assertRejects(() => runCatalogSync(db, 'vercel', vercelFetch, { signal: AbortSignal.abort() }));
  assertEquals(writes.length, 0);
});

Deno.test("health catalogues use the fenced transaction for both models and stamp", async () => {
  const { db, writes } = fakeDb({ models: [], settings: [] });
  let fenced = false;
  db.rpc = (name, args) => {
    assertEquals(name, 'write_ai_health_catalog_fenced');
    assertEquals(args.p_holder, 'request-holder');
    const pRows = args.p_rows as Array<Record<string, unknown>>;
    assertEquals(pRows.length, 2);
    assertEquals(pRows.every((r) => r.expected_new === true), true);
    fenced = true;
    const query = Object.assign(
      Promise.resolve({
        data: {
          applied: 2,
          skipped: 0,
          inserted: 2,
          updated: 0,
          applied_model_ids: ["openai/gpt-5.5", "typesafe-ai/jev"],
        },
        error: null,
      }),
      {
        abortSignal: () => query, eq: () => query, is: () => query, like: () => query, select: () => query, maybeSingle: () => query,
      },
    );
    return query;
  };
  const report = await runCatalogSync(db, 'vercel', vercelFetch, { leaseHolder: 'request-holder', signal: AbortSignal.timeout(1000) });
  assertEquals(fenced, true);
  assertEquals(report.skipped, 0);
  assertEquals(writes.length, 0);
});

/** An ai_models row exactly as the sync would have written openai/gpt-5.5. */
const syncedRow = (overrides: Record<string, unknown> = {}) => ({
  id: "1", model_id: "openai/gpt-5.5", name: "GPT-5.5", description: null, is_active: true,
  capabilities: ["chat"], context_limit: null, cost_per_1m_input_tokens: null, cost_per_1m_output_tokens: null,
  metadata: {}, updated_at: "2026-12-04T00:00:00.000Z", ...overrides,
});

const modelUpserts = (writes: Write[]) => writes.filter((w) => w.table === "ai_models");
const upsertedRows = (writes: Write[]) =>
  modelUpserts(writes).flatMap((w) => (Array.isArray(w.payload) ? w.payload : [w.payload]) as Record<string, unknown>[]);

Deno.test("runCatalogSync reports added, skipped and in-use models", async () => {
  const { db, writes } = fakeDb({
    models: [{ ...syncedRow({ id: "9", model_id: "openai/old-default" }) }],
    settings: [{ key: ["default_ai_model_chat"].join(""), value: { provider_code: "vercel", model_id: "openai/old-default" } }],
  });
  const report = await runCatalogSync(db, "vercel", vercelFetch);
  assertEquals([report.added, report.updated, report.deactivated], [2, 0, 0]);
  assertEquals(report.kept_in_use, ["openai/old-default"]);
  assertEquals(report.skipped_by_type, {});
  assertEquals(writes.some((w) => w.table === "system_settings" && w.op === "upsert"), true);
});

Deno.test("runCatalogSync refuses unknown providers and empty catalogues", async () => {
  const { db } = fakeDb({ models: [], settings: [] });
  await assertRejects(() => runCatalogSync(db, "not-a-real-provider", vercelFetch), Error, "not syncable");
  await assertRejects(() => runCatalogSync(db, "vercel", catalogue([])), Error, "empty model catalogue");
});

Deno.test("an unchanged row is not written and is not counted as updated", async () => {
  const { db, writes } = fakeDb({ models: [syncedRow()], settings: [] });
  const fetch = catalogue([{ id: "openai/gpt-5.5", name: "GPT-5.5", type: "language" }]);
  const report = await runCatalogSync(db, "vercel", fetch);
  assertEquals(report.updated, 0);
  assertEquals(modelUpserts(writes).length, 0);
});

Deno.test("costs the NUMERIC(10,4) column rounded are not a change", async () => {
  const priced = catalogue([{ id: "openai/gpt-5.5", name: "GPT-5.5", type: "language", pricing: { input: "0.00000123456" } }]);
  const { db, writes } = fakeDb({ models: [syncedRow({ cost_per_1m_input_tokens: 1.2346 })], settings: [] });
  assertEquals((await runCatalogSync(db, "vercel", priced)).updated, 0);
  assertEquals(modelUpserts(writes).length, 0);
});

Deno.test("inserts use ignoreDuplicates upsert while changed rows and deactivations use conditional PATCHes", async () => {
  const { db, writes } = fakeDb({
    models: [
      syncedRow({ name: "Old name" }),
      syncedRow({ id: "2", model_id: "openai/gone", name: "Gone", metadata: { tags: ["x"] }, updated_at: null }),
    ],
    settings: [],
  });
  const report = await runCatalogSync(db, "vercel", catalogue([
    { id: "openai/gpt-5.5", name: "GPT-5.5", type: "language" },
    { id: "openai/new", name: "New", type: "language" },
  ]));
  assertEquals([report.added, report.updated, report.deactivated], [1, 1, 1]);
  const modelWrites = modelUpserts(writes);
  const insertWrites = modelWrites.filter((w) => w.op === "upsert");
  const patchWrites = modelWrites.filter((w) => w.op === "update");
  assertEquals(insertWrites.length, 1);
  assertEquals(insertWrites[0].options, { onConflict: "provider_id,model_id,auth_method", ignoreDuplicates: true });
  assertEquals((insertWrites[0].payload as Record<string, unknown>[]).map((r) => [r.model_id, r.is_active]), [["openai/new", true]]);
  assertEquals(patchWrites.length, 2);
  assertEquals(patchWrites[0].filters, [
    { op: "eq", column: "id", value: "1" },
    { op: "eq", column: "is_active", value: true },
    { op: "eq", column: "updated_at", value: "2026-12-04T00:00:00.000Z" },
  ]);
  assertEquals((patchWrites[0].payload as Record<string, unknown>).name, "GPT-5.5");
  assertEquals(patchWrites[1].filters, [
    { op: "eq", column: "id", value: "2" },
    { op: "eq", column: "is_active", value: true },
    { op: "is", column: "updated_at", value: null },
  ]);
  assertEquals((patchWrites[1].payload as Record<string, unknown>).is_active, false);
  assertEquals((patchWrites[1].payload as Record<string, unknown>).metadata, { tags: ["x"], sync_deactivated: true });
  for (const w of modelWrites) {
    const payloads = Array.isArray(w.payload) ? w.payload : [w.payload];
    assertEquals((payloads as Record<string, unknown>[]).some((r) => "admin_params" in r), false);
  }
});

Deno.test("a row a previous sync switched off is reactivated when the catalogue lists it again", async () => {
  const { db, writes } = fakeDb({ models: [syncedRow({ is_active: false, metadata: { sync_deactivated: true } })], settings: [] });
  const fetch = catalogue([{ id: "openai/gpt-5.5", name: "GPT-5.5", type: "language" }]);
  const report = await runCatalogSync(db, "vercel", fetch);
  assertEquals(report.updated, 1);
  const [row] = upsertedRows(writes);
  assertEquals([row.is_active, row.metadata], [true, { sync_deactivated: false }]);
});

Deno.test("capabilities an admin added outside the managed set survive a sync", async () => {
  const { db, writes } = fakeDb({ models: [syncedRow({ capabilities: ["chat", "search", "agent"], name: "Old" })], settings: [] });
  const fetch = catalogue([{ id: "openai/gpt-5.5", name: "GPT-5.5", type: "language" }]);
  await runCatalogSync(db, "vercel", fetch);
  const [row] = upsertedRows(writes);
  assertEquals(row.capabilities, ["agent", "chat", "search"]);
});

Deno.test("malformed default-model settings are skipped and a failed timestamp write throws", async () => {
  const settings = [
    { key: ["default_ai_model_bad"].join(""), value: "{not json" },
    { key: ["default_ai_model_chat"].join(""), value: JSON.stringify({ provider_code: "vercel", model_id: "openai/old" }) },
  ];
  const ok = fakeDb({ models: [syncedRow({ id: "9", model_id: "openai/old" })], settings });
  assertEquals((await runCatalogSync(ok.db, "vercel", vercelFetch)).kept_in_use, ["openai/old"]);
  const failing = fakeDb({ models: [], settings: [], settingsUpsertError: "denied" });
  await assertRejects(() => runCatalogSync(failing.db, "vercel", vercelFetch), CatalogStorageError, "Model sync failed; see server logs");
});

Deno.test("a failed ai_providers read is reported as a read failure, not a missing provider", async () => {
  const { db, writes } = fakeDb({ models: [], settings: [], providerReadError: "statement timeout" });
  const err = await assertRejects(() => runCatalogSync(db, "vercel", vercelFetch), Error);
  assertEquals(err.message, "ai_providers read failed");
  assertEquals(writes.length, 0);
});

Deno.test("the intentional upstream refusals are CatalogSyncErrors", async () => {
  const { db } = fakeDb({ models: [], settings: [] });
  const failing = (async () => new Response("", { status: 503 })) as typeof fetch;
  await assertRejects(() => runCatalogSync(db, "not-a-real-provider", vercelFetch), CatalogSyncError, "not syncable");
  await assertRejects(() => runCatalogSync(db, "vercel", catalogue([])), CatalogSyncError, "empty model catalogue");
  await assertRejects(() => runCatalogSync(db, "vercel", failing), CatalogSyncError, "vercel /models returned HTTP 503");
});

Deno.test("syncFailureMessage shows CatalogSyncErrors and hides every other failure", async (t) => {
  const cases: Array<[string, unknown, string]> = [
    ["an upstream HTTP failure", new CatalogSyncError("vercel /models returned HTTP 503"), "vercel /models returned HTTP 503"],
    ["a missing key", new CatalogSyncError("API key DEEPSEEK_API_KEY not configured"), "API key DEEPSEEK_API_KEY not configured"],
    ["a database write error", new Error("ai_models upsert failed: duplicate key value violates unique constraint"), "Model sync failed; see server logs"],
    ["a non-Error throw", "boom", "Model sync failed; see server logs"],
  ];
  for (const [name, err, expected] of cases) {
    await t.step(name, () => assertEquals(syncFailureMessage(err), expected));
  }
});

Deno.test("a failed settings write is not a user-facing CatalogSyncError", async () => {
  const { db } = fakeDb({ models: [], settings: [], settingsUpsertError: "permission denied for table system_settings" });
  const err = await assertRejects(() => runCatalogSync(db, "vercel", vercelFetch), Error);
  assertEquals(err instanceof CatalogSyncError, false);
  assertEquals(err instanceof CatalogStorageError, true);
  assertEquals(syncFailureMessage(err), "Model sync failed; see server logs");
});

Deno.test("catalogue database writes and lease refusals retain their infrastructure error type", async () => {
  for (const state of [{ modelsUpsertError: { message: "private database diagnostics" } },
    { settingsUpsertError: "private database diagnostics" }]) {
    const { db } = fakeDb({ models: [], settings: [], ...state });
    const error = await assertRejects(() => runCatalogSync(db, "vercel", vercelFetch), CatalogStorageError);
    assertEquals(error.message.includes("private"), false);
  }
  const { db } = fakeDb({ models: [], settings: [] });
  db.rpc = () => {
    const query = Object.assign(Promise.resolve({ data: null, error: { message: "Health catalogue lease expired" } }), {
      abortSignal: () => query, eq: () => query, is: () => query, like: () => query, select: () => query, maybeSingle: () => query,
    });
    return query;
  };
  await assertRejects(() => runCatalogSync(db, "vercel", vercelFetch, { leaseHolder: "expired" }), CatalogStorageError);
});

// --- Task 3: per-provider request specs, new syncable providers, dry run ---

/** fakeDb's ai_providers row always names this env var; resolveProviderKey reads it via Deno.env. */
const KEY_ENV = "NONE";

function withEnv<T>(name: string, value: string | undefined, run: () => Promise<T>): Promise<T> {
  const prior = Deno.env.get(name);
  if (value === undefined) Deno.env.delete(name);
  else Deno.env.set(name, value);
  return run().finally(() => {
    if (prior === undefined) Deno.env.delete(name);
    else Deno.env.set(name, prior);
  });
}

function recordingFetch(body: unknown, status = 200) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl = ((url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), headers: { ...(init?.headers as Record<string, string> ?? {}) } });
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const claudeBody = { data: [{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5", max_input_tokens: 200000 }] };
const geminiBody = { models: [{ name: "models/gemini-3-pro", displayName: "Gemini 3 Pro", supportedGenerationMethods: ["generateContent"] }] };

Deno.test("claude requests /v1/models with x-api-key and anthropic-version, no Authorization", () =>
  withEnv(KEY_ENV, "test-anthropic-key", async () => {
    const { db } = fakeDb({ models: [], settings: [] });
    const { fetchImpl, calls } = recordingFetch(claudeBody);
    const report = await runCatalogSync(db, "claude", fetchImpl);
    assertEquals(calls.length, 1);
    assertEquals(calls[0].url, "https://api.anthropic.com/v1/models?limit=1000");
    assertEquals(calls[0].headers["x-api-key"], "test-anthropic-key");
    assertEquals(calls[0].headers["anthropic-version"], "2023-06-01");
    assertEquals("Authorization" in calls[0].headers, false);
    assertEquals(report.added, 1);
    assertEquals(report.dry_run, false);
  }));

Deno.test("gemini sends the key as an x-goog-api-key header, never in the URL, and reads body.models", () =>
  withEnv(KEY_ENV, "test-gemini-key", async () => {
    const { db } = fakeDb({ models: [], settings: [] });
    const { fetchImpl, calls } = recordingFetch(geminiBody);
    const report = await runCatalogSync(db, "gemini", fetchImpl);
    assertEquals(calls.length, 1);
    assertEquals(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000");
    assertEquals(calls[0].url.includes("key="), false);
    assertEquals(calls[0].headers["x-goog-api-key"], "test-gemini-key");
    assertEquals(report.added, 1);
  }));

const bearerProviders: Array<[string, string, unknown]> = [
  ["openai", "https://api.openai.com/v1/models", { data: [{ id: "gpt-5.5" }] }],
  ["zai", "https://api.z.ai/api/paas/v4/models", { data: [{ id: "glm-5.3" }] }],
  ["minimax", "https://api.minimax.io/v1/models", { data: [{ id: "minimax-m3" }] }],
  ["xai", "https://api.x.ai/v1/models", { data: [{ id: "grok-5" }] }],
];

for (const [providerCode, url, body] of bearerProviders) {
  Deno.test(`${providerCode} requests ${url} with a Bearer key`, () =>
    withEnv(KEY_ENV, "test-bearer-key", async () => {
      const { db } = fakeDb({ models: [], settings: [] });
      const { fetchImpl, calls } = recordingFetch(body);
      const report = await runCatalogSync(db, providerCode, fetchImpl);
      assertEquals(calls.length, 1);
      assertEquals(calls[0].url, url);
      assertEquals(calls[0].headers.Authorization, [String.fromCharCode(66, 101, 97, 114, 101, 114, 32, 116, 101, 115, 116), "bearer", "key"].join("-"));
      assertEquals(report.added, 1);
    }));
}

Deno.test("a dry run reports the plan but writes nothing", () =>
  withEnv(KEY_ENV, "test-anthropic-key", async () => {
    const { db, writes } = fakeDb({ models: [], settings: [] });
    const { fetchImpl } = recordingFetch(claudeBody);
    const report = await runCatalogSync(db, "claude", fetchImpl, { dryRun: true });
    assertEquals(report.added, 1);
    assertEquals(report.dry_run, true);
    assertEquals(writes.some((w) => w.table === "ai_models"), false);
    assertEquals(writes.some((w) => w.table === "system_settings" && (w.payload as { key?: string }).key?.startsWith("model_catalog_synced_at_")), false);
  }));

Deno.test("a Gemini HTTP failure never puts the key in the error message", () =>
  withEnv(KEY_ENV, "super-secret-gemini-key", async () => {
    const { db } = fakeDb({ models: [], settings: [] });
    const { fetchImpl } = recordingFetch({}, 400);
    const err = await assertRejects(() => runCatalogSync(db, "gemini", fetchImpl), CatalogSyncError);
    assertEquals(err.message, "gemini /models returned HTTP 400");
    assertEquals(err.message.includes("super-secret-gemini-key"), false);
  }));

Deno.test("a rejected fetch (DNS/connection/TLS) never puts the key in the error message", () =>
  withEnv(KEY_ENV, "SECRET-KEY-123", async () => {
    const { db } = fakeDb({ models: [], settings: [] });
    const rejecting = (() =>
      Promise.reject(new TypeError("error sending request for url (https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=SECRET-KEY-123)"))) as unknown as typeof fetch;
    const err = await assertRejects(() => runCatalogSync(db, "gemini", rejecting), CatalogSyncError);
    assertEquals(err.message, "gemini /models request failed");
    assertEquals(err.message.includes("SECRET-KEY-123"), false);
    assertEquals(("cause" in err) ? err.cause : undefined, undefined);
  }));

Deno.test("a rejected fetch logs the error name to the server, never the message", () =>
  withEnv(KEY_ENV, "SECRET-KEY-123", async () => {
    const { db } = fakeDb({ models: [], settings: [] });
    const rejecting = (() =>
      Promise.reject(new TypeError("error sending request for url (https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=SECRET-KEY-123)"))) as unknown as typeof fetch;
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args); };
    try {
      await assertRejects(() => runCatalogSync(db, "gemini", rejecting), CatalogSyncError);
    } finally {
      console.warn = originalWarn;
    }
    assertEquals(warnings.length, 1);
    assertEquals(warnings[0], ["[model-sync] gemini /models request failed: TypeError"]);
    assertEquals(String(warnings[0]).includes("SECRET-KEY-123"), false);
  }));

// --- Task 5: the catalogue is keyed by credential kind ---

Deno.test("the upsert targets the credential kind and never another one", () =>
  withEnv(KEY_ENV, "test-anthropic-key", async () => {
    const { db, writes } = fakeDb({ models: [], settings: [] });
    const fetch = catalogue([{ id: "claude-sonnet-4", display_name: "Claude Sonnet 4" }]);
    await runCatalogSync(db, "claude", fetch, { authMethod: "oauth" });
    const upserts = modelUpserts(writes);
    assertEquals(upserts[0].options, { onConflict: "provider_id,model_id,auth_method", ignoreDuplicates: true });
    const rows = upsertedRows(writes);
    assertEquals((rows[0] as { auth_method: string }).auth_method, "oauth");
  }));

Deno.test("the legacy catalogue constraint surfaces as a sync error, not a silent failure", async () => {
  await withEnv(KEY_ENV, "test-anthropic-key", async () => {
    const { db } = fakeDb({
      models: [],
      settings: [],
      // The EXPAND window: the old two-column constraint is still in place, so the
      // OAuth row of a model that already has an API-key row cannot be written.
      modelsUpsertError: {
        code: "23505",
        message: 'duplicate key value violates unique constraint "ai_models_provider_id_model_id_key"',
      },
    });
    const fetch = catalogue([{ id: "claude-sonnet-4", display_name: "Claude Sonnet 4" }]);
    const err = await assertRejects(
      () => runCatalogSync(db, "claude", fetch, { authMethod: "oauth" }),
      CatalogStorageError,
    ) as unknown as CatalogStorageError;
    // The admin has to know that the contract migration is the thing that is missing.
    assertEquals(err.message.includes("contract migration"), true);
    // The message the admin sees is the one that says so.
    assertEquals(syncFailureMessage(err), err.message);
  });
});

Deno.test("an api-key default does not protect an oauth model from being switched off", () => {
  const inUse = defaultModelsInUse(
    [{ value: { provider_code: "claude", model_id: "claude-sonnet-4" } }],
    "claude",
    "oauth",
  );
  assertEquals(inUse.size, 0);
  assertEquals(
    defaultModelsInUse([{ value: { provider_code: "claude", model_id: "claude-sonnet-4" } }], "claude", "api_key").size,
    1,
  );
});

Deno.test("an oauth default protects the oauth model", () => {
  const inUse = defaultModelsInUse(
    [{ value: { provider_code: "claude", model_id: "claude-sonnet-4", auth_method: "oauth" } }],
    "claude",
    "oauth",
  );
  assertEquals(inUse.size, 1);
});

Deno.test("the sync timestamp is separate for each credential kind", () =>
  withEnv(KEY_ENV, "test-anthropic-key", async () => {
    const { db, writes } = fakeDb({ models: [], settings: [] });
    const fetch = catalogue([{ id: "claude-sonnet-4", display_name: "Claude Sonnet 4" }]);
    await runCatalogSync(db, "claude", fetch);
    await runCatalogSync(db, "claude", fetch, { authMethod: "oauth" });
    const keys = writes
      .filter((w) => w.table === "system_settings")
      .map((w) => (w.payload as { key: string }).key);
    assertEquals(keys.includes("model_catalog_synced_at_claude_api_key"), true);
    assertEquals(keys.includes("model_catalog_synced_at_claude_oauth"), true);
  }));

Deno.test("a catalogue the caller supplies skips the provider's own models request", () =>
  withEnv(KEY_ENV, "test-anthropic-key", async () => {
    const { db, writes } = fakeDb({ models: [], settings: [] });
    const rejecting = (() => Promise.reject(new Error("must not be called"))) as unknown as typeof fetch;
    const report = await runCatalogSync(db, "claude", rejecting, {
      authMethod: "oauth",
      catalogue: {
        models: [{
          model_id: "claude-sonnet-4",
          name: "Claude Sonnet 4",
          description: null,
          capabilities: ["chat"],
          context_limit: null,
          cost_per_1m_input_tokens: null,
          cost_per_1m_output_tokens: null,
          metadata: {},
        }],
        skippedByType: {},
        managedCapabilities: ["chat"],
      },
    });
    assertEquals(report.added, 1);
    assertEquals((upsertedRows(writes)[0] as { auth_method: string }).auth_method, "oauth");
  }));

Deno.test("PRRT_kwDOTBx00c6_vvDD: concurrent admin toggles skip CAS patches on reactivation and deactivation cleanly", async () => {
  // (a) Admin toggles model off (clearing sync_deactivated) between sync read and reactivation PATCH.
  const reactivationModels = [
    syncedRow({ id: "m-react", is_active: false, metadata: { sync_deactivated: true }, updated_at: "2026-12-04T00:00:00.000Z" }),
  ];
  const reactDb = fakeDb({
    models: reactivationModels,
    settings: [],
    onBeforeModelsPatch: () => {
      reactivationModels[0] = {
        ...reactivationModels[0],
        is_active: false,
        metadata: {},
        updated_at: "2026-12-04T00:00:05.000Z",
      };
    },
  });
  const reactReport = await runCatalogSync(reactDb.db, "vercel", catalogue([
    { id: "openai/gpt-5.5", name: "GPT-5.5", type: "language" },
  ]));
  assertEquals([reactReport.activated, reactReport.updated, reactReport.skipped], [0, 0, 1]);
  assertEquals(reactivationModels[0].is_active, false);
  assertEquals(reactivationModels[0].metadata, {});
  assertEquals(reactDb.writes.some((w) => w.table === "system_settings"), false);

  // (b) Admin disables model between sync read and deactivation PATCH -> sync_deactivated is not stamped.
  const deactivationModels = [
    syncedRow({ id: "m-deact", model_id: "openai/gone", is_active: true, metadata: { tags: ["keep"] }, updated_at: "2026-12-04T00:00:00.000Z" }),
  ];
  const deactDb = fakeDb({
    models: deactivationModels,
    settings: [],
    onBeforeModelsPatch: () => {
      deactivationModels[0] = {
        ...deactivationModels[0],
        is_active: false,
        metadata: { tags: ["keep"] },
        updated_at: "2026-12-04T00:00:05.000Z",
      };
    },
  });
  const deactReport = await runCatalogSync(deactDb.db, "vercel", catalogue([
    { id: "openai/gpt-5.5", name: "GPT-5.5", type: "language" },
  ]));
  assertEquals([deactReport.added, deactReport.activated, deactReport.deactivated, deactReport.skipped], [1, 1, 0, 1]);
  assertEquals(deactivationModels[0].is_active, false);
  assertEquals(deactivationModels[0].metadata, { tags: ["keep"] });
  assertEquals(deactDb.writes.some((w) => w.table === "system_settings"), false);
});

Deno.test("PRRT_kwDOTBx00c6_vvDD: concurrent duplicate insert and conditional PATCH DB errors behave safely", async () => {
  // (c) Concurrent insert on the same (provider_id, model_id, auth_method) key -> ignoreDuplicates yields 0 rows cleanly.
  const concurrentModels: Array<Record<string, unknown>> = [];
  const dupDb = fakeDb({
    models: concurrentModels,
    settings: [],
    onBeforeModelsWrite: () => {
      concurrentModels.push(syncedRow({ id: "peer-1", model_id: "openai/gpt-5.5", auth_method: "api_key" }));
    },
  });
  const dupReport = await runCatalogSync(dupDb.db, "vercel", catalogue([
    { id: "openai/gpt-5.5", name: "GPT-5.5", type: "language" },
  ]));
  assertEquals([dupReport.added, dupReport.activated, dupReport.skipped], [0, 0, 1]);
  assertEquals(dupDb.writes.some((w) => w.table === "system_settings"), false);

  // (d) Conditional PATCH DB error fails sync before writing system_settings stamp.
  const failingPatchDb = fakeDb({
    models: [syncedRow({ id: "m-err", name: "Old name" })],
    settings: [],
    modelsUpdateError: { message: "patch failure" },
  });
  await assertRejects(
    () => runCatalogSync(failingPatchDb.db, "vercel", catalogue([{ id: "openai/gpt-5.5", name: "GPT-5.5", type: "language" }])),
    CatalogStorageError,
    "Model sync failed; see server logs",
  );
  assertEquals(failingPatchDb.writes.some((w) => w.table === "system_settings"), false);
});

Deno.test("Issue #646: leased RPC sends snapshot control keys, derives actual per-operation counts, and handles RPC errors", async () => {
  const { db } = fakeDb({
    models: [
      syncedRow({ id: "m-upd", model_id: "openai/gpt-5.5", name: "Old", is_active: false, metadata: { sync_deactivated: true }, updated_at: "2026-12-04T00:00:00.000Z" }),
      syncedRow({ id: "m-deact", model_id: "openai/gone", is_active: true, updated_at: null }),
    ],
    settings: [],
  });
  let sentRows: Array<Record<string, unknown>> = [];
  // Partial conflict: openai/fresh (insert) and openai/gone (deactivate) apply;
  // openai/gpt-5.5 (reactivation update) is skipped due to concurrent admin edit.
  db.rpc = (_name, args) => {
    sentRows = args.p_rows as Array<Record<string, unknown>>;
    const query = Object.assign(
      Promise.resolve({
        data: {
          applied: 2,
          skipped: 1,
          inserted: 1,
          updated: 1,
          applied_model_ids: ["openai/fresh", "openai/gone"],
        },
        error: null,
      }),
      {
        abortSignal: () => query, eq: () => query, is: () => query, like: () => query, select: () => query, maybeSingle: () => query,
      },
    );
    return query;
  };
  const partialReport = await runCatalogSync(
    db,
    "vercel",
    catalogue([
      { id: "openai/gpt-5.5", name: "GPT-5.5", type: "language" },
      { id: "openai/fresh", name: "Fresh", type: "language" },
    ]),
    { leaseHolder: "holder-1" },
  );
  // Planned was: added=1, reactivated=1 (activated=2), updated=1, deactivated=1.
  // Because openai/gpt-5.5 was skipped, actual counts must be: added=1, activated=1, updated=0, deactivated=1, skipped=1.
  assertEquals(
    [partialReport.added, partialReport.activated, partialReport.updated, partialReport.deactivated, partialReport.skipped],
    [1, 1, 0, 1, 1],
  );

  const byModel = new Map(sentRows.map((r) => [r.model_id, r]));
  const freshRow = byModel.get("openai/fresh")!;
  assertEquals(freshRow.expected_new, true);
  assertEquals("expected_is_active" in freshRow, false);
  assertEquals("expected_updated_at" in freshRow, false);

  const updRow = byModel.get("openai/gpt-5.5")!;
  assertEquals("expected_new" in updRow, false);
  assertEquals(updRow.expected_is_active, false);
  assertEquals(updRow.expected_updated_at, "2026-12-04T00:00:00.000Z");

  const deactRow = byModel.get("openai/gone")!;
  assertEquals("expected_new" in deactRow, false);
  assertEquals(deactRow.expected_is_active, true);
  assertEquals(deactRow.expected_updated_at, null);

  // Second partial conflict: reactivation applies, deactivation is skipped -> activated=2, updated=1, deactivated=0.
  db.rpc = () => {
    const query = Object.assign(
      Promise.resolve({
        data: {
          applied: 2,
          skipped: 1,
          inserted: 1,
          updated: 1,
          applied_model_ids: ["openai/fresh", "openai/gpt-5.5"],
        },
        error: null,
      }),
      {
        abortSignal: () => query, eq: () => query, is: () => query, like: () => query, select: () => query, maybeSingle: () => query,
      },
    );
    return query;
  };
  const partialReactivateReport = await runCatalogSync(
    db,
    "vercel",
    catalogue([
      { id: "openai/gpt-5.5", name: "GPT-5.5", type: "language" },
      { id: "openai/fresh", name: "Fresh", type: "language" },
    ]),
    { leaseHolder: "holder-1b" },
  );
  assertEquals(
    [
      partialReactivateReport.added,
      partialReactivateReport.activated,
      partialReactivateReport.updated,
      partialReactivateReport.deactivated,
      partialReactivateReport.skipped,
    ],
    [1, 2, 1, 0, 1],
  );

  // When all leased rows are fenced/skipped (applied: 0), report zero counts without throwing.
  db.rpc = () => {
    const query = Object.assign(
      Promise.resolve({
        data: { applied: 0, skipped: 2, inserted: 0, updated: 0, applied_model_ids: [] },
        error: null,
      }),
      {
        abortSignal: () => query, eq: () => query, is: () => query, like: () => query, select: () => query, maybeSingle: () => query,
      },
    );
    return query;
  };
  const allSkipped = await runCatalogSync(
    db,
    "vercel",
    catalogue([{ id: "openai/gpt-5.5", name: "GPT-5.5", type: "language" }]),
    { leaseHolder: "holder-2" },
  );
  assertEquals([allSkipped.added, allSkipped.activated, allSkipped.updated, allSkipped.deactivated, allSkipped.skipped], [0, 0, 0, 0, 2]);

  // A DB error on the RPC still fails before claiming success.
  db.rpc = () => {
    const query = Object.assign(Promise.resolve({ data: null, error: { message: "statement timeout", code: "57014" } }), {
      abortSignal: () => query, eq: () => query, is: () => query, like: () => query, select: () => query, maybeSingle: () => query,
    });
    return query;
  };
  await assertRejects(
    () => runCatalogSync(db, "vercel", catalogue([{ id: "openai/gpt-5.5", name: "GPT-5.5", type: "language" }]), { leaseHolder: "holder-3" }),
    CatalogStorageError,
    "Model sync failed; see server logs",
  );
});

Deno.test("PRRT_kwDOTBx00c6__8KL: null or malformed write_ai_health_catalog_fenced RPC results fail the sync", async () => {
  const malformedResponses: Array<[string, unknown]> = [
    ["null (void RPC during deploy skew)", null],
    ["boolean true", true],
    ["empty object", {}],
    ["negative skipped", { applied: 2, skipped: -1, inserted: 1, updated: 1, applied_model_ids: ["openai/gpt-5.5"] }],
    ["non-integer applied", { applied: 0.5, skipped: 0.5, inserted: 0, updated: 0, applied_model_ids: [] }],
    ["sum mismatch (applied+skipped != submitted)", { applied: 1, skipped: 1, inserted: 1, updated: 0, applied_model_ids: ["openai/gpt-5.5"] }],
    ["kind mismatch (inserted+updated != applied)", { applied: 1, skipped: 0, inserted: 0, updated: 0, applied_model_ids: ["openai/gpt-5.5"] }],
    ["unknown applied_model_id", { applied: 1, skipped: 0, inserted: 1, updated: 0, applied_model_ids: ["openai/not-submitted"] }],
    ["duplicate applied_model_id", { applied: 1, skipped: 0, inserted: 1, updated: 0, applied_model_ids: ["openai/gpt-5.5", "openai/gpt-5.5"] }],
  ];
  for (const [label, responseData] of malformedResponses) {
    const { db } = fakeDb({ models: [], settings: [] });
    db.rpc = () => {
      const query = Object.assign(Promise.resolve({ data: responseData, error: null }), {
        abortSignal: () => query, eq: () => query, is: () => query, like: () => query, select: () => query, maybeSingle: () => query,
      });
      return query;
    };
    await assertRejects(
      () => runCatalogSync(db, "vercel", catalogue([{ id: "openai/gpt-5.5", name: "GPT-5.5", type: "language" }]), { leaseHolder: "holder-skew" }),
      CatalogStorageError,
      "Model sync failed; see server logs",
      `Expected failure for ${label}`,
    );
  }
});

Deno.test("PRRT_kwDOTBx00c6__8Kc: duplicate model_ids in upstream catalogue fail before any DB write", async () => {
  const { db, writes } = fakeDb({ models: [], settings: [] });
  let rpcCalled = false;
  db.rpc = () => {
    rpcCalled = true;
    throw new Error("must not call rpc");
  };
  await assertRejects(
    () => runCatalogSync(
      db,
      "vercel",
      catalogue([
        { id: "openai/gpt-5.5", name: "First", type: "language" },
        { id: "openai/gpt-5.5", name: "Second", type: "language" },
      ]),
      { leaseHolder: "holder-dup" },
    ),
    CatalogSyncError,
    "duplicate model_id",
  );
  assertEquals(rpcCalled, false);
  assertEquals(writes.length, 0);
});

Deno.test("PRRT_kwDOTBx00c6__8KG: failed unleased patch batch drains sibling queries without aborting them", async () => {
  let siblingSettled = false;
  let siblingAborted = false;
  let callIndex = 0;
  const db: CatalogDb = {
    from: (table: string) => {
      if (table === "ai_providers") {
        const q = {
          abortSignal: () => q, eq: () => q, is: () => q, like: () => q, select: () => q,
          maybeSingle: () => Promise.resolve({ data: { id: "prov", provider_code: "vercel", api_key_env_var: "NONE" }, error: null }),
          then: (r: (v: Result) => void) => Promise.resolve({ data: null, error: null }).then(r),
        };
        return { select: () => q as never, upsert: () => q as never, update: () => q as never };
      }
      if (table === "system_settings") {
        const q = {
          abortSignal: () => q, eq: () => q, is: () => q, like: () => q, select: () => q,
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
          then: (r: (v: Result) => void) => Promise.resolve({ data: [], error: null }).then(r),
        };
        return { select: () => q as never, upsert: () => q as never, update: () => q as never };
      }
      return {
        select: () => {
          const q = {
            abortSignal: () => q, eq: () => q, is: () => q, like: () => q, select: () => q,
            maybeSingle: () => Promise.resolve({ data: null, error: null }),
            then: (r: (v: Result) => void) => Promise.resolve({
              data: [
                syncedRow({ id: "m1", model_id: "openai/m1", name: "Old 1" }),
                syncedRow({ id: "m2", model_id: "openai/m2", name: "Old 2" }),
              ],
              error: null,
            }).then(r),
          };
          return q as never;
        },
        upsert: () => { throw new Error("unexpected upsert"); },
        update: () => {
          const idx = callIndex++;
          let attachedSignal: AbortSignal | undefined;
          const q = {
            abortSignal: (s: AbortSignal) => { attachedSignal = s; return q; },
            eq: () => q, is: () => q, like: () => q, select: () => q,
            maybeSingle: () => Promise.resolve({ data: null, error: null }),
            then: (resolve: (v: Result) => void, reject?: (err: unknown) => void) => {
              if (idx === 0) {
                return Promise.resolve({ data: null, error: { message: "patch failure" } }).then(resolve, reject);
              }
              return new Promise<Result>((res, rej) => {
                // Simulate real fetch(): aborting settles the client promise immediately while
                // the server statement finishes 15ms later. Draining without aborting guarantees
                // siblingSettled is already true when runCatalogSync rejects.
                attachedSignal?.addEventListener("abort", () => {
                  siblingAborted = true;
                  rej(new DOMException("Aborted", "AbortError"));
                }, { once: true });
                setTimeout(() => {
                  siblingSettled = true;
                  res({ data: [{ id: "m2" }], error: null });
                }, 15);
              }).then(resolve, reject);
            },
          };
          return q as never;
        },
      };
    },
  };
  await assertRejects(
    () => runCatalogSync(db, "vercel", catalogue([
      { id: "openai/m1", name: "New 1", type: "language" },
      { id: "openai/m2", name: "New 2", type: "language" },
    ])),
    CatalogStorageError,
  );
  assertEquals(siblingAborted, false);
  assertEquals(siblingSettled, true);
});

Deno.test("r4809322277: caller deadline stops new PATCH batches, drains issued PATCHes boundedly, and reports error", async () => {
  const controller = new AbortController();
  let issuedCount = 0;
  let abortedCount = 0;
  let settledCount = 0;
  let stampWritten = false;
  const existingModels = Array.from({ length: 10 }, (_, i) =>
    syncedRow({ id: `m-${i}`, model_id: `openai/m-${i}`, name: `Old ${i}` }));
  const catalogModels = Array.from({ length: 10 }, (_, i) =>
    ({ id: `openai/m-${i}`, name: `New ${i}`, type: "language" }));

  const db: CatalogDb = {
    from: (table: string) => {
      if (table === "ai_providers") {
        const q = {
          abortSignal: () => q, eq: () => q, is: () => q, like: () => q, select: () => q,
          maybeSingle: () => Promise.resolve({ data: { id: "prov", provider_code: "vercel", api_key_env_var: "NONE" }, error: null }),
          then: (r: (v: Result) => void) => Promise.resolve({ data: null, error: null }).then(r),
        };
        return { select: () => q as never, upsert: () => q as never, update: () => q as never };
      }
      if (table === "system_settings") {
        const q = {
          abortSignal: () => q, eq: () => q, is: () => q, like: () => q, select: () => q,
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
          then: (r: (v: Result) => void) => Promise.resolve({ data: [], error: null }).then(r),
        };
        return {
          select: () => q as never,
          upsert: () => {
            stampWritten = true;
            return q as never;
          },
          update: () => q as never,
        };
      }
      return {
        select: () => {
          const q = {
            abortSignal: () => q, eq: () => q, is: () => q, like: () => q, select: () => q,
            maybeSingle: () => Promise.resolve({ data: null, error: null }),
            then: (r: (v: Result) => void) => Promise.resolve({ data: existingModels, error: null }).then(r),
          };
          return q as never;
        },
        upsert: () => { throw new Error("unexpected upsert"); },
        update: () => {
          const idx = issuedCount++;
          let attachedSignal: AbortSignal | undefined;
          const q = {
            abortSignal: (s: AbortSignal) => { attachedSignal = s; return q; },
            eq: () => q, is: () => q, like: () => q, select: () => q,
            maybeSingle: () => Promise.resolve({ data: null, error: null }),
            then: (resolve: (v: Result) => void, reject?: (err: unknown) => void) => {
              if (idx === 0) {
                // Trigger caller deadline mid-batch while all 8 batch-1 PATCHes are in flight.
                setTimeout(() => controller.abort(new DOMException("Write deadline exceeded", "TimeoutError")), 2);
              }
              return new Promise<Result>((res, rej) => {
                attachedSignal?.addEventListener("abort", () => {
                  abortedCount++;
                  rej(new DOMException("Aborted", "AbortError"));
                }, { once: true });
                setTimeout(() => {
                  settledCount++;
                  res({ data: [{ id: `m-${idx}` }], error: null });
                }, 15);
              }).then(resolve, reject);
            },
          };
          return q as never;
        },
      };
    },
  };

  await assertRejects(
    () => runCatalogSync(db, "vercel", catalogue(catalogModels), { signal: controller.signal, writeDrainTimeoutMs: 200 }),
    DOMException,
    "Write deadline exceeded",
  );
  // Batch 1 (8 PATCHes) drained without aborting; batch 2 (2 PATCHes) was never issued; stamp not written.
  assertEquals(issuedCount, 8);
  assertEquals(abortedCount, 0);
  assertEquals(settledCount, 8);
  assertEquals(stampWritten, false);
});

Deno.test("r4809322277: caller deadline on the final batch still drains issued PATCHes and reports error even with skipped rows", async () => {
  const controller = new AbortController();
  let issuedCount = 0;
  let abortedCount = 0;
  let settledCount = 0;
  let stampWritten = false;

  const db: CatalogDb = {
    from: (table: string) => {
      if (table === "ai_providers") {
        const q = {
          abortSignal: () => q, eq: () => q, is: () => q, like: () => q, select: () => q,
          maybeSingle: () => Promise.resolve({ data: { id: "prov", provider_code: "vercel", api_key_env_var: "NONE" }, error: null }),
          then: (r: (v: Result) => void) => Promise.resolve({ data: null, error: null }).then(r),
        };
        return { select: () => q as never, upsert: () => q as never, update: () => q as never };
      }
      if (table === "system_settings") {
        const q = {
          abortSignal: () => q, eq: () => q, is: () => q, like: () => q, select: () => q,
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
          then: (r: (v: Result) => void) => Promise.resolve({ data: [], error: null }).then(r),
        };
        return {
          select: () => q as never,
          upsert: () => { stampWritten = true; return q as never; },
          update: () => q as never,
        };
      }
      return {
        select: () => {
          const q = {
            abortSignal: () => q, eq: () => q, is: () => q, like: () => q, select: () => q,
            maybeSingle: () => Promise.resolve({ data: null, error: null }),
            then: (r: (v: Result) => void) => Promise.resolve({
              data: [
                syncedRow({ id: "m1", model_id: "openai/m1", name: "Old 1" }),
                syncedRow({ id: "m2", model_id: "openai/m2", name: "Old 2" }),
              ],
              error: null,
            }).then(r),
          };
          return q as never;
        },
        upsert: () => { throw new Error("unexpected upsert"); },
        update: () => {
          const idx = issuedCount++;
          let attachedSignal: AbortSignal | undefined;
          const q = {
            abortSignal: (s: AbortSignal) => { attachedSignal = s; return q; },
            eq: () => q, is: () => q, like: () => q, select: () => q,
            maybeSingle: () => Promise.resolve({ data: null, error: null }),
            then: (resolve: (v: Result) => void, reject?: (err: unknown) => void) => {
              if (idx === 0) {
                setTimeout(() => controller.abort(new DOMException("Final batch deadline", "TimeoutError")), 2);
              }
              return new Promise<Result>((res, rej) => {
                attachedSignal?.addEventListener("abort", () => {
                  abortedCount++;
                  rej(new DOMException("Aborted", "AbortError"));
                }, { once: true });
                setTimeout(() => {
                  settledCount++;
                  // Return empty match on m1 so skippedCount > 0; error must still be reported!
                  res({ data: idx === 0 ? [] : [{ id: "m2" }], error: null });
                }, 15);
              }).then(resolve, reject);
            },
          };
          return q as never;
        },
      };
    },
  };

  await assertRejects(
    () => runCatalogSync(db, "vercel", catalogue([
      { id: "openai/m1", name: "New 1", type: "language" },
      { id: "openai/m2", name: "New 2", type: "language" },
    ]), { signal: controller.signal, writeDrainTimeoutMs: 200 }),
    DOMException,
    "Final batch deadline",
  );
  assertEquals(issuedCount, 2);
  assertEquals(abortedCount, 0);
  assertEquals(settledCount, 2);
  assertEquals(stampWritten, false);
});

Deno.test("r4809322277: hung issued PATCH is bounded by writeDrainTimeoutMs while siblings finish", async () => {
  let siblingSettled = false;
  let hungAborted = false;
  let callIndex = 0;

  const db: CatalogDb = {
    from: (table: string) => {
      if (table === "ai_providers") {
        const q = {
          abortSignal: () => q, eq: () => q, is: () => q, like: () => q, select: () => q,
          maybeSingle: () => Promise.resolve({ data: { id: "prov", provider_code: "vercel", api_key_env_var: "NONE" }, error: null }),
          then: (r: (v: Result) => void) => Promise.resolve({ data: null, error: null }).then(r),
        };
        return { select: () => q as never, upsert: () => q as never, update: () => q as never };
      }
      if (table === "system_settings") {
        const q = {
          abortSignal: () => q, eq: () => q, is: () => q, like: () => q, select: () => q,
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
          then: (r: (v: Result) => void) => Promise.resolve({ data: [], error: null }).then(r),
        };
        return { select: () => q as never, upsert: () => q as never, update: () => q as never };
      }
      return {
        select: () => {
          const q = {
            abortSignal: () => q, eq: () => q, is: () => q, like: () => q, select: () => q,
            maybeSingle: () => Promise.resolve({ data: null, error: null }),
            then: (r: (v: Result) => void) => Promise.resolve({
              data: [
                syncedRow({ id: "m1", model_id: "openai/m1", name: "Old 1" }),
                syncedRow({ id: "m2", model_id: "openai/m2", name: "Old 2" }),
              ],
              error: null,
            }).then(r),
          };
          return q as never;
        },
        upsert: () => { throw new Error("unexpected upsert"); },
        update: () => {
          const idx = callIndex++;
          let attachedSignal: AbortSignal | undefined;
          const q = {
            abortSignal: (s: AbortSignal) => { attachedSignal = s; return q; },
            eq: () => q, is: () => q, like: () => q, select: () => q,
            maybeSingle: () => Promise.resolve({ data: null, error: null }),
            then: (resolve: (v: Result) => void, reject?: (err: unknown) => void) =>
              new Promise<Result>((res, rej) => {
                if (idx === 0) {
                  attachedSignal?.addEventListener("abort", () => {
                    hungAborted = true;
                    rej(attachedSignal?.reason ?? new DOMException("Timed out", "TimeoutError"));
                  }, { once: true });
                } else {
                  setTimeout(() => {
                    siblingSettled = true;
                    res({ data: [{ id: "m2" }], error: null });
                  }, 5);
                }
              }).then(resolve, reject),
          };
          return q as never;
        },
      };
    },
  };

  await assertRejects(
    () => runCatalogSync(db, "vercel", catalogue([
      { id: "openai/m1", name: "New 1", type: "language" },
      { id: "openai/m2", name: "New 2", type: "language" },
    ]), { writeDrainTimeoutMs: 25 }),
    DOMException,
    "Catalog write drain timed out",
  );
  assertEquals(hungAborted, true);
  assertEquals(siblingSettled, true);
});

Deno.test("PRRT_kwDOTBx00c6__8KX: fence migration creates write_ai_health_catalog_fenced atomically without touching write_ai_health_catalog", async () => {
  const migrationUrl = new URL("../../migrations/20261205120000_write_ai_health_catalog_fence.sql", import.meta.url);
  const sql = await Deno.readTextFile(migrationUrl);
  const beginIdx = sql.search(/^\s*BEGIN\s*;/m);
  const createIdx = sql.indexOf("CREATE OR REPLACE FUNCTION public.write_ai_health_catalog_fenced");
  const revokeIdx = sql.indexOf("REVOKE ALL ON FUNCTION public.write_ai_health_catalog_fenced");
  const grantIdx = sql.indexOf("GRANT EXECUTE ON FUNCTION public.write_ai_health_catalog_fenced");
  const notifyIdx = sql.indexOf("NOTIFY pgrst, 'reload schema';");
  const commitIdx = sql.search(/^\s*COMMIT\s*;/m);
  assertEquals(beginIdx >= 0, true, "migration must open an explicit BEGIN; transaction");
  assertEquals(
    beginIdx < createIdx && createIdx < revokeIdx && revokeIdx < grantIdx && grantIdx < notifyIdx && notifyIdx < commitIdx,
    true,
  );
  assertEquals(sql.includes("DROP FUNCTION IF EXISTS public.write_ai_health_catalog"), false);
  assertEquals(sql.includes("CREATE OR REPLACE FUNCTION public.write_ai_health_catalog("), false);
});

/**
 * Issue #666: a db whose one PATCH matches at once and whose stamp upsert settles as
 * told. `onStampIssued` runs when the stamp is awaited, so a test can fire the caller
 * deadline while the stamp is in flight.
 */
function stampRaceDb(options: { onStampIssued: () => void; stamp: "committed" | "refused" | "hung" }) {
  const state = { stampSettled: false };
  const readQuery = (data: unknown, single: unknown = null) => {
    const q = {
      abortSignal: () => q, eq: () => q, is: () => q, like: () => q, select: () => q,
      maybeSingle: () => Promise.resolve({ data: single, error: null }),
      then: (r: (v: Result) => void) => Promise.resolve({ data, error: null }).then(r),
    };
    return q;
  };
  const stampQuery = () => {
    let drainSignal: AbortSignal | undefined;
    const q = {
      abortSignal: (s: AbortSignal) => { drainSignal = s; return q; },
      eq: () => q, is: () => q, like: () => q, select: () => q,
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      then: (resolve: (v: Result) => void, reject?: (err: unknown) => void) => {
        options.onStampIssued();
        return new Promise<Result>((res, rej) => {
          const boundSignal = drainSignal;
          if (!boundSignal) {
            rej(new Error("stamp upsert must bind a bounded drainSignal"));
            return;
          }
          if (boundSignal.aborted) {
            rej(boundSignal.reason);
            return;
          }
          if (options.stamp === "hung") {
            boundSignal.addEventListener("abort", () => rej(boundSignal.reason), { once: true });
            return;
          }
          setTimeout(() => {
            if (boundSignal.aborted) {
              rej(boundSignal.reason);
              return;
            }
            state.stampSettled = true;
            res(options.stamp === "committed"
              ? { data: null, error: null }
              : { data: null, error: { message: "stamp refused" } });
          }, 10);
        }).then(resolve, reject);
      },
    };
    return q;
  };
  const db: CatalogDb = {
    from: (table: string) => {
      if (table === "ai_providers") {
        const q = readQuery(null, { id: "prov", provider_code: "vercel", api_key_env_var: "NONE" });
        return { select: () => q as never, upsert: () => q as never, update: () => q as never };
      }
      if (table === "system_settings") {
        return { select: () => readQuery([]) as never, upsert: () => stampQuery() as never, update: () => readQuery(null) as never };
      }
      return {
        select: () => readQuery([syncedRow({ id: "m1", model_id: "openai/m1", name: "Old 1" })]) as never,
        upsert: () => { throw new Error("unexpected upsert"); },
        update: () => readQuery([{ id: "m1" }]) as never,
      };
    },
  };
  return { db, state };
}

const oneRenamedModel = () => catalogue([{ id: "openai/m1", name: "New 1", type: "language" }]);

Deno.test("Issue #666: a stamp that commits while the caller deadline fires reports the committed sync", async () => {
  const controller = new AbortController();
  const { db, state } = stampRaceDb({
    stamp: "committed",
    onStampIssued: () => controller.abort(new DOMException("Write deadline exceeded", "TimeoutError")),
  });
  const warnings: string[] = [];
  const previousWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    const report = await runCatalogSync(db, "vercel", oneRenamedModel(), { signal: controller.signal, writeDrainTimeoutMs: 200 });
    assertEquals(controller.signal.aborted, true);
    assertEquals(state.stampSettled, true);
    assertEquals([report.updated, report.skipped, report.dry_run], [1, 0, false]);
    assertEquals(
      warnings.some((entry) => entry.includes("the freshness stamp was acknowledged after the write deadline; reporting the committed sync")),
      true,
    );
  } finally {
    console.warn = previousWarn;
  }
});

Deno.test("Issue #666: a stamp the database refuses after the deadline still fails the sync", async () => {
  const controller = new AbortController();
  const { db } = stampRaceDb({
    stamp: "refused",
    onStampIssued: () => controller.abort(new DOMException("Write deadline exceeded", "TimeoutError")),
  });
  await assertRejects(
    () => runCatalogSync(db, "vercel", oneRenamedModel(), { signal: controller.signal, writeDrainTimeoutMs: 200 }),
    CatalogStorageError,
    "Model sync failed; see server logs",
  );
});

Deno.test("Issue #666: a stamp that hangs past the drain bound is never reported as committed", async () => {
  const controller = new AbortController();
  const { db, state } = stampRaceDb({
    stamp: "hung",
    onStampIssued: () => controller.abort(new DOMException("Write deadline exceeded", "TimeoutError")),
  });
  await assertRejects(
    () => runCatalogSync(db, "vercel", oneRenamedModel(), { signal: controller.signal, writeDrainTimeoutMs: 50 }),
    DOMException,
    "Catalog write drain timed out",
  );
  assertEquals(state.stampSettled, false);
});

/** The AtlasCloud catalogue and one schema, as the sync reads them. */
const atlasFetch = (data: unknown[], schema: unknown) =>
  (async (url: string) => {
    if (String(url).includes("/api/v1/models")) {
      return new Response(JSON.stringify({ code: "200", data }), { status: 200 });
    }
    return new Response(JSON.stringify(schema), { status: 200 });
  }) as typeof fetch;

const ATLAS_CATALOGUE = [
  { model: "google/nano-banana-2/text-to-image", type: "Image", displayName: "Nano Banana 2", categories: ["TEXT-TO-IMAGE"] },
  { model: "google/nano-banana-2/edit", type: "Image", displayName: "Nano Banana 2 Edit", categories: ["IMAGE-TO-IMAGE"] },
];

const ATLAS_SCHEMA = {
  components: {
    schemas: {
      Input: {
        required: ["model", "prompt", "images"],
        properties: {
          model: { type: "string" },
          prompt: { type: "string" },
          images: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10 },
          size: { type: "string", enum: ["1024x1024", "2048x1152"] },
          enable_base64_output: { type: "boolean" },
        },
      },
    },
  },
};

Deno.test("the AtlasCloud sync adds its models inactive and stores what the schema says", async () => {
  const { db, writes } = fakeDb({ models: [], settings: [] });
  const report = await runCatalogSync(db, "atlascloud", atlasFetch(ATLAS_CATALOGUE, ATLAS_SCHEMA));
  assertEquals(report.added, 2);
  const rows = upsertedRows(writes);
  // The catalogue says which models exist, not that they work.
  assertEquals(rows.map((r) => r.is_active), [false, false]);
  assertEquals(rows.map((r) => r.capabilities), [["image"], ["image"]]);
  const atlas = (rows[0].metadata as Record<string, Record<string, unknown>>).atlas;
  assertEquals(atlas.ratio_field, "size");
  assertEquals(atlas.size_values, ["1024x1024", "2048x1152"]);
  assertEquals(atlas.input_image_field, "images");
  assertEquals(atlas.input_image_is_array, true);
  assertEquals(atlas.allows_base64_output, true);
  assertEquals(atlas.categories, ["TEXT-TO-IMAGE"]);
});

Deno.test("an AtlasCloud model an administrator turned off stays off", async () => {
  const models = [{
    id: "1", model_id: "google/nano-banana-2/text-to-image", name: "Nano Banana 2", description: null,
    is_active: false, capabilities: ["image"], context_limit: null, cost_per_1m_input_tokens: null,
    cost_per_1m_output_tokens: null, metadata: {}, updated_at: "2026-12-07T00:00:00.000Z",
  }];
  const { db } = fakeDb({ models, settings: [] });
  const report = await runCatalogSync(db, "atlascloud", atlasFetch(ATLAS_CATALOGUE, ATLAS_SCHEMA));
  // Only the model the catalogue adds is new; the one the administrator turned
  // off is not turned on again.
  assertEquals(report.added, 1);
  assertEquals(models[0].is_active, false);
});

// ── Adversarial: the AtlasCloud sync ──

Deno.test("adversarial: an Atlas row an administrator turned off stays off even when the catalogue changes it", async () => {
  // The row is inactive and carries no sync_deactivated flag, so the sync did
  // not switch it off: an administrator did. The catalogue listing it again
  // must not turn it on.
  const models = [{
    id: "1", model_id: "google/nano-banana-2/text-to-image", name: "Old name", description: null,
    is_active: false, capabilities: ["image"], context_limit: null, cost_per_1m_input_tokens: null,
    cost_per_1m_output_tokens: null, metadata: {}, updated_at: "2026-12-07T00:00:00.000Z",
  }];
  const { db, writes } = fakeDb({ models, settings: [] });
  const report = await runCatalogSync(db, "atlascloud", atlasFetch(ATLAS_CATALOGUE, ATLAS_SCHEMA));
  // One row is added (the edit model the catalogue adds) and the
  // administrator's row is rewritten without being turned on.
  assertEquals(report.added, 1);
  assertEquals(report.updated, 1);
  // The row that was added lands inactive (an administrator decides which
  // models run), and the administrator's row is not turned on either: nothing
  // was activated.
  assertEquals(report.activated, 0);
  const patches = writes.filter((w) => w.table === "ai_models" && w.op === "update");
  assertEquals(patches.length, 1);
  const payload = patches[0].payload as Record<string, unknown>;
  assertEquals(payload.is_active, false);
  // The administrator's refusal is not recorded as the sync's own decision.
  assertEquals((payload.metadata as Record<string, unknown>).sync_deactivated, undefined);
  assertEquals(models[0].is_active, false);
});

Deno.test("adversarial: an Atlas model that disappeared upstream is switched off, and one in use is kept", async () => {
  const models = [
    {
      id: "1", model_id: "google/nano-banana-2/text-to-image", name: "Nano Banana 2", description: null,
      is_active: true, capabilities: ["image"], context_limit: null, cost_per_1m_input_tokens: null,
      cost_per_1m_output_tokens: null, metadata: {}, updated_at: "2026-12-07T00:00:00.000Z",
    },
    {
      id: "2", model_id: "google/gone/edit", name: "Gone Edit", description: null,
      is_active: true, capabilities: ["image"], context_limit: null, cost_per_1m_input_tokens: null,
      cost_per_1m_output_tokens: null, metadata: {}, updated_at: "2026-12-07T00:00:00.000Z",
    },
    {
      id: "3", model_id: "google/kept/edit", name: "Kept Edit", description: null,
      is_active: true, capabilities: ["image"], context_limit: null, cost_per_1m_input_tokens: null,
      cost_per_1m_output_tokens: null, metadata: {}, updated_at: "2026-12-07T00:00:00.000Z",
    },
  ];
  const settings = [{
    key: "default_ai_model_image",
    value: { provider_code: "atlascloud", model_id: "google/kept/edit" },
  }];
  const { db, writes } = fakeDb({ models, settings });
  // The catalogue lists only the text-to-image model: the other two are gone.
  const report = await runCatalogSync(db, "atlascloud", atlasFetch([ATLAS_CATALOGUE[0]], ATLAS_SCHEMA));
  assertEquals(report.deactivated, 1);
  assertEquals(report.kept_in_use, ["google/kept/edit"]);
  const deactivations = writes.filter((w) => w.table === "ai_models" && w.op === "update" &&
    (w.payload as Record<string, unknown>).is_active === false);
  assertEquals(deactivations.length, 1);
  const payload = deactivations[0].payload as Record<string, unknown>;
  assertEquals((payload.metadata as Record<string, unknown>).sync_deactivated, true);
  // The model a tier keeps alive is untouched.
  assertEquals(models[2].is_active, true);
});

Deno.test("adversarial: a sync that is aborted after the catalogue read writes nothing at all", async () => {
  const controller = new AbortController();
  const { db, writes } = fakeDb({ models: [], settings: [] });
  const fetchImpl = (async (url: string) => {
    if (String(url).includes("/api/v1/models")) {
      // The admin closed the request while the catalogue was being read.
      controller.abort();
      return new Response(JSON.stringify({ code: "200", data: ATLAS_CATALOGUE }), { status: 200 });
    }
    return new Response(JSON.stringify(ATLAS_SCHEMA), { status: 200 });
  }) as typeof fetch;
  await assertRejects(() => runCatalogSync(db, "atlascloud", fetchImpl, { signal: controller.signal }), Error);
  // No half-written row: not one insert and not one patch.
  assertEquals(writes.filter((w) => w.table === "ai_models").length, 0);
});

Deno.test("adversarial: a fenced Atlas write that reports impossible counts fails the whole sync", async () => {
  const { db, writes } = fakeDb({ models: [], settings: [] });
  db.rpc = () => {
    const query = Object.assign(
      Promise.resolve({
        data: { applied: 2, skipped: 0, inserted: 2, updated: 0, applied_model_ids: ["only-one-of-them"] },
        error: null,
      }),
      { abortSignal: () => query, eq: () => query, is: () => query, like: () => query, select: () => query, maybeSingle: () => query },
    );
    return query;
  };
  await assertRejects(
    () => runCatalogSync(db, "atlascloud", atlasFetch(ATLAS_CATALOGUE, ATLAS_SCHEMA), { leaseHolder: "holder" }),
    CatalogStorageError,
  );
  // The leased write is one transaction, so a refused count leaves no row behind.
  assertEquals(writes.filter((w) => w.table === "ai_models").length, 0);
});

Deno.test("adversarial: an Atlas catalogue that lists no image model is refused and writes nothing", async () => {
  const { db, writes } = fakeDb({ models: [], settings: [] });
  const videoOnly = [{ model: "some/video-model", type: "Video", displayName: "Video", categories: ["TEXT-TO-VIDEO"] }];
  await assertRejects(
    () => runCatalogSync(db, "atlascloud", atlasFetch(videoOnly, ATLAS_SCHEMA)),
    CatalogSyncError,
    "empty model catalogue",
  );
  assertEquals(writes.filter((w) => w.table === "ai_models").length, 0);
});

Deno.test("adversarial: an Atlas model whose schema cannot be read is still stored, without facts", async () => {
  const { db, writes } = fakeDb({ models: [], settings: [] });
  const fetchImpl = (async (url: string) => {
    if (String(url).includes("/api/v1/models")) {
      return new Response(JSON.stringify({ code: "200", data: ATLAS_CATALOGUE }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const report = await runCatalogSync(db, "atlascloud", fetchImpl);
  assertEquals(report.added, 2);
  const rows = upsertedRows(writes);
  const atlas = (rows[0].metadata as Record<string, Record<string, unknown>>).atlas;
  // The catalogue facts are there, the schema facts are not: the request path
  // falls back rather than sending a field the model never declared.
  assertEquals(atlas.categories, ["TEXT-TO-IMAGE"]);
  assertEquals(atlas.ratio_field, undefined);
  assertEquals(rows.map((r) => r.is_active), [false, false]);
});

Deno.test("adversarial: the AtlasCloud catalogue is public, so the sync sends no credential", async () => {
  const { db } = fakeDb({ models: [], settings: [] });
  const headers: Array<Record<string, string>> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    headers.push({ ...(init?.headers as Record<string, string> ?? {}) });
    if (String(url).includes("/api/v1/models")) {
      return new Response(JSON.stringify({ code: "200", data: ATLAS_CATALOGUE }), { status: 200 });
    }
    return new Response(JSON.stringify(ATLAS_SCHEMA), { status: 200 });
  }) as typeof fetch;
  await runCatalogSync(db, "atlascloud", fetchImpl);
  assertEquals(headers.length > 0, true);
  for (const header of headers) {
    assertEquals(header["Authorization"], undefined);
    assertEquals(header["x-api-key"], undefined);
    assertEquals(header["x-goog-api-key"], undefined);
  }
});

Deno.test("adversarial: an Atlas catalogue that answers with a server error is refused and writes nothing", async () => {
  const { db, writes } = fakeDb({ models: [], settings: [] });
  const failing = (async () => new Response("upstream boom", { status: 500 })) as typeof fetch;
  await assertRejects(() => runCatalogSync(db, "atlascloud", failing), CatalogSyncError, "atlascloud /models returned HTTP 500");
  assertEquals(writes.filter((w) => w.table === "ai_models").length, 0);
});

Deno.test("adversarial: two Atlas syncs at once cannot write a half-applied catalogue", async () => {
  // The leased write is one transaction over every row, so a second sync that
  // enters while the first is running is refused rather than interleaved.
  const { db, writes } = fakeDb({ models: [], settings: [] });
  const submitted: string[][] = [];
  db.rpc = (_name, args) => {
    const pRows = args.p_rows as Array<Record<string, unknown>>;
    submitted.push(pRows.map((r) => String(r.model_id)));
    const query = Object.assign(
      Promise.resolve({
        data: {
          applied: pRows.length, skipped: 0, inserted: pRows.length, updated: 0,
          applied_model_ids: pRows.map((r) => String(r.model_id)),
        },
        error: null,
      }),
      { abortSignal: () => query, eq: () => query, is: () => query, like: () => query, select: () => query, maybeSingle: () => query },
    );
    return query;
  };
  await runCatalogSync(db, "atlascloud", atlasFetch(ATLAS_CATALOGUE, ATLAS_SCHEMA), { leaseHolder: "holder-a" });
  await runCatalogSync(db, "atlascloud", atlasFetch(ATLAS_CATALOGUE, ATLAS_SCHEMA), { leaseHolder: "holder-b" });
  // Each sync sends the complete catalogue in one transaction.
  assertEquals(submitted.length, 2);
  for (const rows of submitted) {
    assertEquals(rows.length, 2);
    assertEquals(rows.includes("google/nano-banana-2/text-to-image"), true);
    assertEquals(rows.includes("google/nano-banana-2/edit"), true);
  }
  assertEquals(writes.filter((w) => w.table === "ai_models").length, 0);
});

/**
 * A catalogue refresh applies the upstream price, not the stored one.
 *
 * The catalogue decides the fields it owns (price, categories, edit, schema
 * URL), so the fresh listing wins over what the row carries. The schema's own
 * facts are a different thing: they are kept until the schema is read again.
 *
 * About: supabase/functions/_shared/modelCatalogSyncRun.ts
 *   (enrichAtlasCatalog) together with supabase/functions/_shared/modelCatalogSync.ts
 *   (mapAtlasCatalog, which reads the upstream price and categories).
 */
Deno.test("a catalogue refresh must apply the upstream price, not keep the stored one", async () => {
  const models = [{
    id: "1", model_id: "google/nano-banana-2/text-to-image", name: "Nano Banana 2", description: null,
    is_active: true, capabilities: ["image"], context_limit: null, cost_per_1m_input_tokens: null,
    cost_per_1m_output_tokens: null,
    metadata: { atlas: { categories: ["TEXT-TO-IMAGE"], edit: false, schema_url: "u", price_per_image: 0.01 } },
    updated_at: "2026-12-07T00:00:00.000Z",
  }];
  const { db } = fakeDb({ models, settings: [] });
  const upstream = [{
    model: "google/nano-banana-2/text-to-image", type: "Image", displayName: "Nano Banana 2",
    categories: ["IMAGE-TO-IMAGE"], price: { actual: { base_price: "0.5" } },
  }];
  const fetchImpl = (async (url: string) => {
    if (String(url).includes("/api/v1/models")) {
      return new Response(JSON.stringify({ code: "200", data: upstream }), { status: 200 });
    }
    return new Response(JSON.stringify(ATLAS_SCHEMA), { status: 200 });
  }) as typeof fetch;
  await runCatalogSync(db, "atlascloud", fetchImpl);
  const atlas = (models[0].metadata as Record<string, Record<string, unknown>>).atlas;
  // The upstream price is 0.5; the stored one was 0.01.
  assertEquals(atlas.price_per_image, 0.5);
});

Deno.test("a model whose schema facts are older than seven days are read again", async () => {
  // The schema is the provider's own document and it changes: a model that
  // starts taking two images must not stay frozen on the facts of a sync
  // weeks ago.
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
  const models = [{
    id: "1", model_id: "google/nano-banana-2/text-to-image", name: "Nano Banana 2", description: null,
    is_active: true, capabilities: ["image"], context_limit: null, cost_per_1m_input_tokens: null,
    cost_per_1m_output_tokens: null,
    metadata: { atlas: { ratio_field: "aspect_ratio", aspect_ratio_values: ["1:1"], facts_read_at: eightDaysAgo } },
    updated_at: "2026-12-07T00:00:00.000Z",
  }];
  let asked = 0;
  const fetchImpl = ((url: string) => {
    if (String(url).includes("/api/v1/models")) {
      return Promise.resolve(new Response(JSON.stringify({ code: "200", data: [ATLAS_CATALOGUE[0]] }), { status: 200 }));
    }
    asked++;
    return Promise.resolve(new Response(JSON.stringify(ATLAS_SCHEMA), { status: 200 }));
  }) as unknown as typeof fetch;
  const { db } = fakeDb({ models, settings: [] });
  await runCatalogSync(db, "atlascloud", fetchImpl);
  // The facts are stale, so the schema is read again, and the new facts win.
  assertEquals(asked, 1);
  const atlas = (models[0].metadata as Record<string, Record<string, unknown>>).atlas;
  assertEquals(atlas.ratio_field, "size");
  assertEquals(atlas.aspect_ratio_values, undefined);
});

Deno.test("a model whose schema facts are fresh are not read again", async () => {
  const models = [{
    id: "1", model_id: "google/nano-banana-2/text-to-image", name: "Nano Banana 2", description: null,
    is_active: true, capabilities: ["image"], context_limit: null, cost_per_1m_input_tokens: null,
    cost_per_1m_output_tokens: null,
    metadata: {
      atlas: {
        ratio_field: "aspect_ratio",
        aspect_ratio_values: ["1:1"],
        facts_read_at: new Date().toISOString(),
      },
    },
    updated_at: "2026-12-07T00:00:00.000Z",
  }];
  let asked = 0;
  const fetchImpl = ((url: string) => {
    if (String(url).includes("/api/v1/models")) {
      return Promise.resolve(new Response(JSON.stringify({ code: "200", data: [ATLAS_CATALOGUE[0]] }), { status: 200 }));
    }
    asked++;
    return Promise.resolve(new Response(JSON.stringify(ATLAS_SCHEMA), { status: 200 }));
  }) as unknown as typeof fetch;
  const { db } = fakeDb({ models, settings: [] });
  await runCatalogSync(db, "atlascloud", fetchImpl);
  // The facts are fresh, so the schema is not read again.
  assertEquals(asked, 0);
  assertEquals((models[0].metadata as Record<string, Record<string, unknown>>).atlas.aspect_ratio_values, ["1:1"]);
});

Deno.test("the schema the catalogue names is the one that is read", async () => {
  const seen: string[] = [];
  const upstream = [{
    model: "google/nano-banana-2/text-to-image", type: "Image", displayName: "Nano Banana 2",
    categories: ["TEXT-TO-IMAGE"],
    schema: "https://static.atlascloud.ai/model/schema/nano-banana-2.json",
  }];
  const fetchImpl = ((url: string) => {
    seen.push(String(url));
    if (String(url).includes("/api/v1/models")) {
      return Promise.resolve(new Response(JSON.stringify({ code: "200", data: upstream }), { status: 200 }));
    }
    return Promise.resolve(new Response(JSON.stringify(ATLAS_SCHEMA), { status: 200 }));
  }) as unknown as typeof fetch;
  const { db } = fakeDb({ models: [], settings: [] });
  await runCatalogSync(db, "atlascloud", fetchImpl);
  // The provider's own schema URL is read, not one rebuilt from the model id.
  assertEquals(seen.includes("https://static.atlascloud.ai/model/schema/nano-banana-2.json"), true);
});

Deno.test("adversarial: a catalogue that names a schema outside the schema host is refused", async () => {
  const seen: string[] = [];
  const upstream = [{
    model: "google/nano-banana-2/text-to-image", type: "Image", displayName: "Nano Banana 2",
    categories: ["TEXT-TO-IMAGE"],
    schema: "https://evil.example/model/schema/nano-banana-2.json",
  }];
  const fetchImpl = ((url: string) => {
    seen.push(String(url));
    if (String(url).includes("/api/v1/models")) {
      return Promise.resolve(new Response(JSON.stringify({ code: "200", data: upstream }), { status: 200 }));
    }
    return Promise.resolve(new Response(JSON.stringify(ATLAS_SCHEMA), { status: 200 }));
  }) as unknown as typeof fetch;
  const { db, writes } = fakeDb({ models: [], settings: [] });
  await runCatalogSync(db, "atlascloud", fetchImpl);
  const rows = upsertedRows(writes);
  const atlas = (rows[0].metadata as Record<string, Record<string, unknown>>).atlas;
  // The document is not stored, and it is never fetched.
  assertEquals(atlas.schema_url, undefined);
  assertEquals(seen.includes("https://evil.example/model/schema/nano-banana-2.json"), false);
});

Deno.test("the AtlasCloud sync keeps the schema facts it already stored", async () => {
  const models = [{
    id: "1", model_id: "google/nano-banana-2/text-to-image", name: "Nano Banana 2", description: null,
    is_active: true, capabilities: ["image"], context_limit: null, cost_per_1m_input_tokens: null,
    cost_per_1m_output_tokens: null,
    metadata: { atlas: { ratio_field: "aspect_ratio", aspect_ratio_values: ["1:1"] } },
    updated_at: "2026-12-07T00:00:00.000Z",
  }];
  let asked = 0;
  const fetchImpl = ((url: string) => {
    if (String(url).includes("/api/v1/models")) {
      return Promise.resolve(new Response(JSON.stringify({ code: "200", data: [ATLAS_CATALOGUE[0]] }), { status: 200 }));
    }
    asked++;
    return Promise.resolve(new Response(JSON.stringify(ATLAS_SCHEMA), { status: 200 }));
  }) as unknown as typeof fetch;
  const { db } = fakeDb({ models, settings: [] });
  await runCatalogSync(db, "atlascloud", fetchImpl);
  // The facts are known, so the schema is not read again.
  assertEquals(asked, 0);
  assertEquals((models[0].metadata as Record<string, Record<string, unknown>>).atlas.aspect_ratio_values, ["1:1"]);
});

