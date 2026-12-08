import {
  type ExistingModelRow, type MappedCatalog, type ModelUpdate, mapAnthropicCatalog, mapAtlasCatalog, mapDeepSeekCatalog, mapGeminiCatalog,
  mapIdOnlyChatCatalog, mapOpenAICatalog, mapOpenRouterCatalog, mapVercelCatalog, mapXaiCatalog, planCatalogSync,
} from "./modelCatalogSync.ts";
import {
  ATLAS_CATALOGUE_URL,
  ATLAS_FACT_FIELDS,
  ATLAS_FACTS_MAX_AGE_MS,
  atlasSchemaUrlOrNull,
  readAtlasModelFacts,
  type AtlasModelFacts,
} from "./atlasCloudCatalogue.ts";
import { resolveProviderKey } from "./providerKeys.ts";
import { ProviderReadError } from "./providerEndpoint.ts";
import { providerFetch } from './providerUrlPolicy.ts';

export const SYNCABLE_PROVIDERS = [
  "vercel", "openrouter", "deepseek", "claude", "gemini", "openai", "zai", "minimax", "xai", "atlascloud",
] as const;

/**
 * Which credential a catalogue belongs to. One provider can serve an API key and a
 * subscription login, so the same model_id exists twice: once per kind.
 */
export type CatalogAuthMethod = "api_key" | "oauth";

export interface SyncReport {
  added: number;
  /** New rows plus rows reactivated after a previous catalogue deactivation. */
  activated: number;
  updated: number;
  deactivated: number;
  /** Rows skipped due to concurrent changes or duplicate inserts; 0 when all applied. */
  skipped: number;
  kept_in_use: string[];
  skipped_by_type: Record<string, number>;
  synced_at: string;
  dry_run: boolean;
}

/**
 * A sync refusal whose message is safe to show an admin: an upstream catalogue answer or a
 * configuration gap. Any other failure (database reads and writes) is logged, not shown.
 */
export class CatalogSyncError extends Error {
  override name = "CatalogSyncError";
}

/** Local persistence/lease failure; a healthy provider must never degrade for it. */
export class CatalogStorageError extends Error {
  override name = "CatalogStorageError";
}

const GENERIC_SYNC_FAILURE = "Model sync failed; see server logs";

/** The old two-column unique constraint the EXPAND migration keeps until the CONTRACT one runs. */
const LEGACY_CATALOGUE_CONSTRAINT = "ai_models_provider_id_model_id_key";

/**
 * The message the sync-models action returns for a failed sync.
 */
export function syncFailureMessage(err: unknown): string {
  return err instanceof CatalogSyncError || err instanceof CatalogStorageError ? err.message : GENERIC_SYNC_FAILURE;
}

/**
 * The write refused a row because the legacy two-column unique constraint is still
 * in place. That is the EXPAND window: an OAuth catalogue row for a model that
 * already has an API-key row cannot be written yet.
 *
 * The error says exactly that, because the admin has to know that the contract
 * migration is the thing that is missing. A generic "sync failed" would send the
 * admin looking in the wrong place.
 */
function catalogueWriteError(error: { message: string; code?: string }): Error {
  if (error.code === "23505" && (error.message ?? "").includes(LEGACY_CATALOGUE_CONSTRAINT)) {
    return new CatalogStorageError(
      "The model catalogue still carries the legacy unique constraint. Apply the contract migration before syncing subscription models.",
    );
  }
  return new CatalogStorageError(GENERIC_SYNC_FAILURE);
}

interface CatalogueSource {
  /** Builds the request; `key` is null for public catalogues. */
  request(key: string | null): { url: string; headers: Record<string, string> };
  needsKey: boolean;
  list(body: unknown): unknown[];
  map(data: unknown[]): MappedCatalog;
  /**
   * Reads the facts a catalogue carries OUTSIDE its own list.
   *
   * AtlasCloud's per-model schemas say what a request looks like (the shape
   * field, the input image field, whether the output can be base64). They are
   * read here, at sync time, and stored on the row, so a generation never has
   * to fetch a schema. The read is bounded and a model it could not read keeps
   * the fallback the request path already had.
   */
  enrich?(
    catalogue: MappedCatalog,
    existing: ExistingModelRow[],
    ctx: { fetchImpl: typeof fetch; signal?: AbortSignal },
  ): Promise<MappedCatalog>;
}
const dataList = (body: unknown) => {
  const data = (body as { data?: unknown } | null)?.data;
  return Array.isArray(data) ? data : [];
};
const bearer = (url: string): CatalogueSource["request"] => (key) => ({
  url,
  headers: key ? { Authorization: `Bearer ${key}` } : ({} as Record<string, string>),
});

const CATALOGUE: Record<string, CatalogueSource> = {
  vercel: { request: bearer("https://ai-gateway.vercel.sh/v1/models"), needsKey: false, list: dataList, map: mapVercelCatalog },
  openrouter: {
    request: bearer("https://openrouter.ai/api/v1/models?output_modalities=all"), needsKey: false, list: dataList,
    map: mapOpenRouterCatalog,
  },
  deepseek: { request: bearer("https://api.deepseek.com/models"), needsKey: true, list: dataList, map: mapDeepSeekCatalog },
  claude: {
    request: (key) => ({ url: "https://api.anthropic.com/v1/models?limit=1000", headers: { "x-api-key": key ?? "", "anthropic-version": "2023-06-01" } }),
    needsKey: true,
    list: dataList,
    map: mapAnthropicCatalog,
  },
  gemini: {
    // The REST API accepts the key as the x-goog-api-key header, which keeps it out of the URL —
    // out of proxy/access logs, browser history, and any place that logs a fetch failure's message.
    request: (key) => ({
      url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
      headers: key ? { "x-goog-api-key": key } : ({} as Record<string, string>),
    }),
    needsKey: true,
    list: (body) => {
      const models = (body as { models?: unknown } | null)?.models;
      return Array.isArray(models) ? models : [];
    },
    map: mapGeminiCatalog,
  },
  openai: { request: bearer("https://api.openai.com/v1/models"), needsKey: true, list: dataList, map: mapOpenAICatalog },
  zai: { request: bearer("https://api.z.ai/api/paas/v4/models"), needsKey: true, list: dataList, map: mapIdOnlyChatCatalog },
  minimax: { request: bearer("https://api.minimax.io/v1/models"), needsKey: true, list: dataList, map: mapIdOnlyChatCatalog },
  xai: { request: bearer("https://api.x.ai/v1/models"), needsKey: true, list: dataList, map: mapXaiCatalog },
  atlascloud: {
    // The catalogue is public: AtlasCloud asks for no key to list its models.
    request: () => ({ url: ATLAS_CATALOGUE_URL, headers: {} as Record<string, string> }),
    needsKey: false,
    list: dataList,
    map: mapAtlasCatalog,
    enrich: enrichAtlasCatalog,
  },
};

/**
 * Reads the per-model schema facts of an AtlasCloud catalogue and stores them
 * on the rows.
 *
 * Only the models whose facts are not stored yet are read, so a sync that runs
 * again does not fetch the same documents again. The read is bounded (a
 * timeout per request, a concurrency cap and a wall-clock budget), and a schema
 * that could not be read leaves that model's row without facts: its request
 * then falls back to what it used before this change.
 */
async function enrichAtlasCatalog(
  catalogue: MappedCatalog,
  existing: ExistingModelRow[],
  ctx: { fetchImpl: typeof fetch; signal?: AbortSignal },
): Promise<MappedCatalog> {
  const storedByModelId = new Map(existing.map((row) => [row.model_id, row]));
  // A model whose schema was never read comes first: it has no facts at all,
  // while a stale fact set still works until it is read again.
  const unread: string[] = [];
  const stale: string[] = [];
  const readAt = new Date().toISOString();
  for (const model of catalogue.models) {
    const stored = storedByModelId.get(model.model_id);
    const storedAtlas = atlasMeta(stored?.metadata);
    const facts = atlasFacts(storedAtlas);
    // The catalogue decides its own fields (price, categories, edit, schema
    // URL) and the fresh listing always wins, so a price that changed
    // upstream reaches the row. The schema's facts are a different thing:
    // they are kept until the schema is read again.
    const merged: Record<string, unknown> = {
      ...factFields(storedAtlas),
      ...((model.metadata?.atlas as Record<string, unknown> | undefined) ?? {}),
    };
    model.metadata = { ...model.metadata, atlas: merged };
    if (!facts) {
      unread.push(model.model_id);
      continue;
    }
    const stamped = storedAtlas?.facts_read_at;
    if (typeof stamped !== "string" || !stamped) {
      // The facts were read before the timestamp existed, so their age is
      // unknown: the clock starts now and the next sync re-reads them.
      model.metadata = { ...model.metadata, atlas: { ...merged, facts_read_at: readAt } };
      continue;
    }
    const age = Date.now() - Date.parse(stamped);
    if (!Number.isFinite(age) || age > ATLAS_FACTS_MAX_AGE_MS) stale.push(model.model_id);
  }
  const pending = [...unread, ...stale];
  if (!pending.length) return catalogue;

  // The catalogue names the schema document of each model, and that URL is
  // read instead of one rebuilt from the model id.
  const schemaUrls = new Map<string, string>();
  for (const model of catalogue.models) {
    const url = atlasSchemaUrlOrNull((model.metadata?.atlas as Record<string, unknown> | undefined)?.schema_url);
    if (url) schemaUrls.set(model.model_id, url);
  }

  const read = await readAtlasModelFacts(pending, {
    fetchImpl: ctx.fetchImpl,
    schemaUrls,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  for (const model of catalogue.models) {
    const facts = read.get(model.model_id);
    if (!facts) continue;
    // A successful read replaces the stored facts entirely: a field the
    // schema no longer declares must not survive in the row.
    const next: Record<string, unknown> = { ...(model.metadata?.atlas as Record<string, unknown> | undefined) };
    for (const field of ATLAS_FACT_FIELDS) delete next[field];
    model.metadata = { ...model.metadata, atlas: { ...next, ...facts, facts_read_at: readAt } };
  }
  return catalogue;
}

/** The `atlas` part of a model's stored metadata. */
function atlasMeta(metadata: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  const atlas = metadata?.atlas;
  return atlas && typeof atlas === "object" && !Array.isArray(atlas) ? (atlas as Record<string, unknown>) : null;
}

/**
 * The schema's own facts inside a stored `atlas` metadata part.
 *
 * The part also carries the catalogue's fields (price, categories, edit,
 * schema URL), which are not facts and are never carried over from a stored
 * row: the catalogue decides them.
 */
function factFields(atlas: Record<string, unknown> | null): Record<string, unknown> {
  if (!atlas) return {};
  const facts: Record<string, unknown> = {};
  for (const field of ATLAS_FACT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(atlas, field)) facts[field] = atlas[field];
  }
  return facts;
}

/** The schema facts of a stored `atlas` metadata part, or null when it has none. */
function atlasFacts(atlas: Record<string, unknown> | null): AtlasModelFacts | null {
  if (!atlas) return null;
  // A fact set always carries the shape field, even when the schema declares
  // no shape at all. Its absence means the schema was never read for this
  // row, so there are no facts to keep.
  if (!Object.prototype.hasOwnProperty.call(atlas, "ratio_field")) return null;
  return factFields(atlas) as unknown as AtlasModelFacts;
}

type DbError = { message: string; code?: string } | null;
type DbResult = { data: unknown; error: DbError };
interface CatalogQuery extends PromiseLike<DbResult> {
  abortSignal(signal: AbortSignal): CatalogQuery;
  eq(column: string, value: string | boolean): CatalogQuery;
  is(column: string, value: null): CatalogQuery;
  like(column: string, pattern: string): CatalogQuery;
  select(columns: string): CatalogQuery;
  maybeSingle(): PromiseLike<DbResult>;
}
/** The slice of a service-role Supabase client the sync uses. */
export interface CatalogDb {
  rpc?(name: string, args: Record<string, unknown>): CatalogQuery;
  from(table: string): {
    select(columns: string): CatalogQuery;
    upsert(values: unknown, options: { onConflict: string; ignoreDuplicates?: boolean }): CatalogQuery;
    update(values: unknown): CatalogQuery;
  };
}

const MODEL_COLUMNS =
  "id, model_id, name, description, is_active, capabilities, context_limit, cost_per_1m_input_tokens, cost_per_1m_output_tokens, metadata, updated_at";
const PATCH_BATCH_SIZE = 8;
const WRITE_DEADLINE_MS = 20_000;
const WRITE_DRAIN_TIMEOUT_MS = 5_000;

/**
 * The models a tier setting keeps alive. The tier's credential kind matters: an
 * API-key default must not protect an OAuth row from being switched off, and the
 * other way round.
 */
export function defaultModelsInUse(
  settings: Array<{ value: unknown }>,
  providerCode: string,
  authMethod: CatalogAuthMethod,
): Set<string> {
  const inUse = new Set<string>();
  for (const s of settings) {
    let v: unknown = s.value;
    if (typeof v === "string") {
      try {
        v = JSON.parse(v);
      } catch {
        continue; // A malformed setting names no model; skip it rather than abort the sync.
      }
    }
    const setting = v as { provider_code?: unknown; model_id?: unknown; auth_method?: unknown } | null;
    if (!setting || setting.provider_code !== providerCode) continue;
    if (typeof setting.model_id !== "string" || !setting.model_id) continue;
    // A tier without auth_method is an API-key tier; an OAuth tier says so explicitly.
    const tierAuthMethod: CatalogAuthMethod = setting.auth_method === "oauth" ? "oauth" : "api_key";
    if (tierAuthMethod !== authMethod) continue;
    inUse.add(setting.model_id);
  }
  return inUse;
}

interface PatchTask {
  kind: "update" | "deactivate";
  reactivate: boolean;
  orig: ExistingModelRow;
  patch: Record<string, unknown>;
}

function buildPatchTasks(
  existingById: Map<string, ExistingModelRow>,
  updates: ModelUpdate[],
  deactivated: ExistingModelRow[],
  now: string,
): PatchTask[] {
  return [
    ...updates.map((u) => ({
      kind: "update" as const,
      reactivate: u.reactivate,
      orig: existingById.get(u.id)!,
      patch: {
        name: u.name,
        description: u.description,
        capabilities: u.capabilities,
        context_limit: u.context_limit,
        cost_per_1m_input_tokens: u.cost_per_1m_input_tokens,
        cost_per_1m_output_tokens: u.cost_per_1m_output_tokens,
        metadata: u.metadata,
        is_active: u.is_active,
        updated_at: now,
      },
    })),
    ...deactivated.map((r) => ({
      kind: "deactivate" as const,
      reactivate: false,
      orig: r,
      patch: {
        is_active: false,
        metadata: { ...(r.metadata ?? {}), sync_deactivated: true },
        updated_at: now,
      },
    })),
  ];
}

async function withBoundedDrain<T>(
  drainTimeoutMs: number,
  run: (drainSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("Catalog write drain timed out", "TimeoutError")),
    drainTimeoutMs,
  );
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function withWriteDeadline<T>(
  callerSignal: AbortSignal | undefined,
  run: (writeSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (callerSignal) return await run(callerSignal);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("Catalog write deadline exceeded", "TimeoutError")),
    WRITE_DEADLINE_MS,
  );
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function runPatchBatch(
  db: CatalogDb,
  batch: PatchTask[],
  drainTimeoutMs: number,
): Promise<Array<{ task: PatchTask; matched: boolean }>> {
  // Already-issued PATCHes must drain boundedly instead of aborting on the
  // caller/batch deadline so no late server statement outlives a failed sync
  // into a caller's recovery read. Callers needing multi-row atomicity use the
  // leased RPC instead.
  const settled = await withBoundedDrain(drainTimeoutMs, (drainSignal) =>
    Promise.allSettled(batch.map(async (task) => {
      let query = db.from("ai_models").update(task.patch).eq("id", task.orig.id).eq("is_active", task.orig.is_active);
      if (task.orig.updated_at !== undefined && task.orig.updated_at !== null) {
        query = query.eq("updated_at", task.orig.updated_at);
      } else if (task.orig.updated_at === null) {
        query = query.is("updated_at", null);
      }
      const { data, error } = await query.select("id").abortSignal(drainSignal);
      if (error) {
        throw catalogueWriteError(error);
      }
      return { task, matched: Array.isArray(data) && data.length > 0 };
    })));
  for (const entry of settled) {
    if (entry.status === "rejected") throw entry.reason;
  }
  return settled.map((entry) => (entry as PromiseFulfilledResult<{ task: PatchTask; matched: boolean }>).value);
}

async function applyConditionalPatches(
  db: CatalogDb,
  tasks: PatchTask[],
  writeSignal: AbortSignal,
  drainTimeoutMs: number,
): Promise<{ updated: number; reactivated: number; deactivated: number }> {
  let updated = 0;
  let reactivated = 0;
  let deactivated = 0;
  for (let i = 0; i < tasks.length; i += PATCH_BATCH_SIZE) {
    writeSignal.throwIfAborted();
    const results = await runPatchBatch(db, tasks.slice(i, i + PATCH_BATCH_SIZE), drainTimeoutMs);
    for (const { task, matched } of results) {
      if (!matched) continue;
      if (task.kind === "update") {
        updated++;
        if (task.reactivate) reactivated++;
      } else {
        deactivated++;
      }
    }
  }
  writeSignal.throwIfAborted();
  return { updated, reactivated, deactivated };
}

interface CatalogRpcResult {
  applied: number;
  skipped: number;
  inserted: number;
  updated: number;
  appliedModelIds: Set<string>;
}

const isNonNegativeInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function parseCatalogRpcResult(
  data: unknown,
  expectedTotal: number,
  submittedModelIds: Set<string>,
): CatalogRpcResult {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    console.warn("[model-sync] write_ai_health_catalog_fenced returned non-object response");
    throw new CatalogStorageError(GENERIC_SYNC_FAILURE);
  }
  const record = data as {
    applied?: unknown;
    skipped?: unknown;
    inserted?: unknown;
    updated?: unknown;
    applied_model_ids?: unknown;
  };
  if (
    !isNonNegativeInt(record.applied) ||
    !isNonNegativeInt(record.skipped) ||
    !isNonNegativeInt(record.inserted) ||
    !isNonNegativeInt(record.updated) ||
    record.applied + record.skipped !== expectedTotal ||
    record.inserted + record.updated !== record.applied ||
    !Array.isArray(record.applied_model_ids) ||
    record.applied_model_ids.length !== record.applied
  ) {
    console.warn("[model-sync] write_ai_health_catalog_fenced returned invalid counts");
    throw new CatalogStorageError(GENERIC_SYNC_FAILURE);
  }
  const appliedModelIds = new Set<string>();
  for (const id of record.applied_model_ids) {
    if (typeof id !== "string" || !submittedModelIds.has(id) || appliedModelIds.has(id)) {
      console.warn("[model-sync] write_ai_health_catalog_fenced returned invalid applied_model_ids");
      throw new CatalogStorageError(GENERIC_SYNC_FAILURE);
    }
    appliedModelIds.add(id);
  }
  return {
    applied: record.applied,
    skipped: record.skipped,
    inserted: record.inserted,
    updated: record.updated,
    appliedModelIds,
  };
}

export async function runCatalogSync(
  db: CatalogDb,
  providerCode: string,
  fetchImpl: typeof fetch = fetch,
  options: {
    dryRun?: boolean;
    authMethod?: CatalogAuthMethod;
    catalogue?: MappedCatalog;
    signal?: AbortSignal;
    leaseHolder?: string;
    writeDrainTimeoutMs?: number;
  } = {},
): Promise<SyncReport> {
  const authMethod = options.authMethod ?? "api_key";
  const source = CATALOGUE[providerCode];
  if (!options.catalogue && !source) throw new CatalogSyncError(`Provider ${providerCode} is not syncable`);
  const bounded = <T extends { abortSignal(signal: AbortSignal): T }>(query: T): T =>
    options.signal ? query.abortSignal(options.signal) : query;
  options.signal?.throwIfAborted();
  const { data: providerRow, error: providerError } = await bounded(db.from("ai_providers")
    .select("id, provider_code, api_key_env_var").eq("provider_code", providerCode)).maybeSingle();
  // A failed read must not read as "provider missing".
  if (providerError) throw new ProviderReadError("ai_providers read failed");
  const provider = providerRow as { id: string; api_key_env_var: string } | null;
  if (!provider) throw new CatalogSyncError(`Provider ${providerCode} is missing`);

  let mapped: MappedCatalog;
  if (options.catalogue) {
    // The caller already has the catalogue. The OAuth path uses this: its model list
    // comes from pi-ai's registry, not from the provider's own /models endpoint.
    mapped = options.catalogue;
  } else {
    let key: string | null = null;
    if (source.needsKey) {
      key = await resolveProviderKey(db, providerCode, options.signal);
      if (!key) throw new CatalogSyncError(`API key ${provider.api_key_env_var} not configured`);
    }
    const { url, headers } = source.request(key);
    let res: Response;
    try {
      res = await providerFetch(fetchImpl)(url, { headers, signal: options.signal ?? AbortSignal.timeout(20_000) });
    } catch (e) {
      // A rejected fetch (DNS, connection refused, TLS, abort) throws a TypeError whose message embeds the
      // request URL, and some provider request could carry a secret in that URL. Never surface that message
      // or chain it as `cause` — a logger can serialise a cause just as readily as a top-level message —
      // but the error NAME alone is safe and worth keeping server-side, since ai-config/index.ts skips its
      // own logging for CatalogSyncErrors (their message is meant to be admin-facing already).
      console.warn(`[model-sync] ${providerCode} /models request failed: ${e instanceof Error ? e.name : "error"}`);
      throw new CatalogSyncError(`${providerCode} /models request failed`);
    }
    // Never interpolate `url` into this message: a provider request could carry a secret in its query string.
    if (!res.ok) throw new CatalogSyncError(`${providerCode} /models returned HTTP ${res.status}`);
    const body = await res.json();
    mapped = source.map(source.list(body));
  }
  if (!mapped.models.length) throw new CatalogSyncError(`${providerCode} returned an empty model catalogue`);
  const seenModels = new Set<string>();
  for (const model of mapped.models) {
    if (seenModels.has(model.model_id)) {
      throw new CatalogSyncError(`${providerCode} returned duplicate model_id: ${model.model_id}`);
    }
    seenModels.add(model.model_id);
  }

  const { data: settings, error: settingsError } = await bounded(db.from("system_settings")
    .select("key, value").like("key", "default_ai_model%"));
  if (settingsError) throw new ProviderReadError("system_settings read failed");
  const inUse = defaultModelsInUse((settings ?? []) as Array<{ value: unknown }>, providerCode, authMethod);

  const { data: existingData, error: existingError } = await bounded(db.from("ai_models")
    .select(MODEL_COLUMNS).eq("provider_id", provider.id).eq("auth_method", authMethod));
  if (existingError) throw new ProviderReadError("ai_models read failed");
  const existing = (existingData ?? []) as ExistingModelRow[];

  // Some catalogues carry facts outside their own list (AtlasCloud's per-model
  // schemas). They are read now, while the sync is running, and stored on the
  // rows the sync is about to write.
  if (source?.enrich) {
    mapped = await source.enrich(mapped, existing, {
      fetchImpl,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  const plan = planCatalogSync(existing, mapped, inUse);
  const now = new Date().toISOString();
  // Every row carries the same columns: a PostgREST bulk upsert nulls any a row omits.
  // admin_params is deliberately absent so the upsert never touches it.
  const row = (m: Omit<ExistingModelRow, "id">) => ({
    provider_id: provider.id, model_id: m.model_id, name: m.name, description: m.description,
    capabilities: m.capabilities, context_limit: m.context_limit,
    cost_per_1m_input_tokens: m.cost_per_1m_input_tokens, cost_per_1m_output_tokens: m.cost_per_1m_output_tokens,
    metadata: m.metadata, is_active: m.is_active, updated_at: now, auth_method: authMethod,
  });
  const deactivated = existing.filter((r) => plan.deactivateIds.includes(r.id));
  const existingById = new Map(existing.map((r) => [r.id, r]));
  // A catalogue nobody has verified yet (AtlasCloud) adds its models inactive:
  // the catalogue says which models exist, not that they work.
  const newRowsActive = mapped.newRowsActive !== false;
  const insertRows = plan.inserts.map((m) => row({ ...m, is_active: newRowsActive }));
  const dryRun = options.dryRun === true;
  let addedCount = plan.inserts.length;
  let reactivatedCount = plan.updates.filter((u) => u.reactivate).length;
  let updatedCount = plan.updates.length;
  let deactivatedCount = plan.deactivateIds.length;
  let skippedCount = 0;
  if (!dryRun) {
    options.signal?.throwIfAborted();
    const stampKey = `model_catalog_synced_at_${providerCode}_${authMethod}`;
    if (options.leaseHolder) {
      // The transaction locks and validates the request lease before writing.
      // An aborted HTTP request cannot leave unfenced writes after lease takeover.
      if (!db.rpc) throw new CatalogStorageError(GENERIC_SYNC_FAILURE);
      const leasedRows = [
        ...insertRows.map((r) => ({ ...r, expected_new: true })),
        ...plan.updates.map((u) => {
          const orig = existingById.get(u.id)!;
          return {
            ...row(u),
            expected_is_active: orig.is_active,
            expected_updated_at: orig.updated_at ?? null,
          };
        }),
        ...deactivated.map((r) => ({
          ...row({ ...r, is_active: false, metadata: { ...(r.metadata ?? {}), sync_deactivated: true } }),
          expected_is_active: r.is_active,
          expected_updated_at: r.updated_at ?? null,
        })),
      ];
      const { data, error } = await bounded(db.rpc('write_ai_health_catalog_fenced', {
        p_holder: options.leaseHolder, p_rows: leasedRows, p_stamp_key: stampKey, p_at: now,
      }));
      if (error) throw catalogueWriteError(error);
      const submittedModelIds = new Set(leasedRows.map((r) => r.model_id));
      const rpcResult = parseCatalogRpcResult(data, leasedRows.length, submittedModelIds);
      const actualAdded = insertRows.filter((r) => rpcResult.appliedModelIds.has(r.model_id)).length;
      const actualReactivated = plan.updates.filter((u) => u.reactivate && rpcResult.appliedModelIds.has(u.model_id)).length;
      const actualUpdated = plan.updates.filter((u) => rpcResult.appliedModelIds.has(u.model_id)).length;
      const actualDeactivated = deactivated.filter((r) => rpcResult.appliedModelIds.has(r.model_id)).length;
      if (actualAdded !== rpcResult.inserted || actualUpdated + actualDeactivated !== rpcResult.updated) {
        console.warn("[model-sync] write_ai_health_catalog_fenced per-kind counts disagreed with applied_model_ids");
        throw new CatalogStorageError(GENERIC_SYNC_FAILURE);
      }
      addedCount = actualAdded;
      reactivatedCount = actualReactivated;
      updatedCount = actualUpdated;
      deactivatedCount = actualDeactivated;
      skippedCount = rpcResult.skipped;
    } else {
      const drainTimeoutMs = Math.max(1, options.writeDrainTimeoutMs ?? WRITE_DRAIN_TIMEOUT_MS);
      await withWriteDeadline(options.signal, async (writeSignal) => {
        if (insertRows.length) {
          writeSignal.throwIfAborted();
          const { data: inserted, error: insertError } = await withBoundedDrain(
            drainTimeoutMs,
            async (drainSignal) => await db.from("ai_models")
              .upsert(insertRows, {
                onConflict: "provider_id,model_id,auth_method",
                ignoreDuplicates: true,
              }).select("id").abortSignal(drainSignal),
          );
          if (insertError) throw catalogueWriteError(insertError);
          addedCount = Array.isArray(inserted) ? inserted.length : 0;
        }
        const patchTasks = buildPatchTasks(existingById, plan.updates, deactivated, now);
        const patchCounts = await applyConditionalPatches(db, patchTasks, writeSignal, drainTimeoutMs);
        updatedCount = patchCounts.updated;
        reactivatedCount = patchCounts.reactivated;
        deactivatedCount = patchCounts.deactivated;
        skippedCount = (insertRows.length - addedCount) + (patchTasks.length - (updatedCount + deactivatedCount));

        // The stamp key carries the credential kind, so an API-key sync and an OAuth
        // sync of the same provider do not overwrite each other's stamp. Only advance
        // it when skippedCount === 0 so conflicted writes retry on the next run.
        if (skippedCount === 0) {
          writeSignal.throwIfAborted();
          const { error: stampError } = await withBoundedDrain(
            drainTimeoutMs,
            async (drainSignal) => await db.from("system_settings").upsert(
              { key: stampKey, value: { at: now } }, { onConflict: "key" },
            ).abortSignal(drainSignal),
          );
          if (stampError) throw new CatalogStorageError(GENERIC_SYNC_FAILURE);
          // Issue #666: the deadline is checked before the stamp is issued (above), never
          // after. The upsert drains on its own bounded signal, so a deadline that fires
          // while it is in flight cannot stop it. Once it returns without an error, every
          // model write and the stamp have committed, and reporting a timeout would
          // contradict what the next freshness read sees.
          if (writeSignal.aborted) {
            console.warn(
              `[model-sync] ${providerCode} ${authMethod}: the freshness stamp was acknowledged after the write deadline; reporting the committed sync`,
            );
          }
        }
      });
    }
  }
  return {
    // A row that lands active is only activated when the provider's rows land
    // active. AtlasCloud's rows land inactive (an administrator decides), so
    // adding one is not an activation: only a row that was switched off and
    // is switched on again counts.
    activated: (newRowsActive ? addedCount : 0) + reactivatedCount,
    added: addedCount, updated: updatedCount, deactivated: deactivatedCount,
    skipped: skippedCount,
    kept_in_use: plan.keptInUse, skipped_by_type: mapped.skippedByType, synced_at: now, dry_run: dryRun,
  };
}
