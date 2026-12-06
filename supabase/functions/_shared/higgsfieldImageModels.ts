/**
 * The image models a user's OWN Higgsfield account offers.
 *
 * The picker and the request validation must read the same list, or a model
 * could be shown in the UI and then rejected at generation time. This module
 * is that single source: fresh cache -> live call -> stale cache -> the shared
 * admin catalogue.
 */
import { HiggsfieldMcpClient } from "./higgsfield-mcp.ts";
import type { HiggsfieldCredential } from "./higgsfield-oauth.ts";

export interface HiggsfieldImageModel {
  id: string;
  name: string;
  aspectRatios: string[];
  metadata: Record<string, unknown>;
}

/** A cached list older than this is refreshed; it is still better than nothing. */
export const MODEL_CACHE_TTL_MS = 60 * 60 * 1000;

/** The live catalogue call has its own ceiling, so a stalled provider cannot hold the isolate. */
const LIVE_DEADLINE_MS = 15_000;

/** Models asked for per page, and the pages we are willing to walk. */
const PAGE_SIZE = 100;
const MAX_PAGES = 5;

/** The metadata keys the admin catalogue sync keeps (syncCatalog.ts). */
const METADATA_KEYS = [
  "parameters",
  "aspect_ratios",
  "durations",
  "duration_range",
  "medias",
  "tags",
  "supports_unlim",
  "output_type",
  "provider_name",
];

/**
 * The only client this module needs: a service-role table reader.
 *
 * The seam stays opaque on purpose: the service-role client and the test fake
 * answer with different query builders, so the surface this module uses is
 * asserted once, in `catalogQuery`, instead of being encoded in the type.
 */
export type ModelCatalogClient = { from: (table: string) => unknown };

/** The query surface the catalogue reads and writes use. */
interface ModelCatalogQuery {
  select(columns: string): ModelCatalogQuery;
  eq(column: string, value: unknown): ModelCatalogQuery;
  contains(column: string, value: unknown): ModelCatalogQuery;
  maybeSingle(): PromiseLike<{ data: unknown; error: { message: string } | null }>;
  upsert(
    values: Record<string, unknown>,
    options: { onConflict: string },
  ): PromiseLike<{ error: { message: string } | null }>;
  then(
    onfulfilled: (value: { data: unknown; error: { message: string } | null }) => unknown,
    onrejected: (reason: unknown) => unknown,
  ): PromiseLike<{ data: unknown; error: { message: string } | null }>;
}

/** The builder for one table, typed as the surface this module actually uses. */
function catalogQuery(admin: ModelCatalogClient, table: string): ModelCatalogQuery {
  return admin.from(table) as ModelCatalogQuery;
}

function readAspectRatios(metadata: Record<string, unknown>): string[] {
  const raw = metadata.aspect_ratios;
  if (!Array.isArray(raw)) return [];
  return raw.filter((value): value is string => typeof value === "string");
}

/** The cursor a page hands back, when the tool paginates at all. */
function readCursor(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const row = payload as Record<string, unknown>;
  for (const key of ["cursor", "next_cursor", "next_page_token", "next"]) {
    const value = row[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/**
 * Parse one `models_explore` page.
 *
 * The tool answers with a bare array or with an object holding `items`; both
 * shapes are accepted, and a malformed entry is skipped instead of failing the
 * whole list.
 */
export function parseModelPage(payload: unknown): { models: HiggsfieldImageModel[]; nextCursor: string | null } {
  const items = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object" && "items" in payload &&
        Array.isArray((payload as { items: unknown }).items)
    ? (payload as { items: unknown[] }).items
    : [];
  const models: HiggsfieldImageModel[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id.trim() : "";
    if (!id) continue;
    const metadata = Object.fromEntries(
      METADATA_KEYS.filter((key) => row[key] !== undefined).map((key) => [key, row[key]]),
    ) as Record<string, unknown>;
    const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : id;
    models.push({ id, name, aspectRatios: readAspectRatios(metadata), metadata });
  }
  return { models, nextCursor: readCursor(payload) };
}

/** Rebuild a model from its stored form; a malformed row is dropped. */
function modelFromStored(value: unknown): HiggsfieldImageModel | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (!id) return null;
  const metadata = (row.metadata && typeof row.metadata === "object" ? row.metadata : {}) as Record<
    string,
    unknown
  >;
  const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : id;
  const ratios = Array.isArray(row.aspectRatios)
    ? row.aspectRatios.filter((r): r is string => typeof r === "string")
    : readAspectRatios(metadata);
  return { id, name, aspectRatios: ratios, metadata };
}

interface CachedModels {
  models: HiggsfieldImageModel[];
  fetchedAt: number;
}

async function readCache(admin: ModelCatalogClient, userId: string): Promise<CachedModels | null> {
  const { data, error } = await catalogQuery(admin, "higgsfield_user_model_cache")
    .select("models, fetched_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) {
    console.error("[higgsfield-image-models] cache read failed:", error.message);
    return null;
  }
  if (!data) return null;
  const row = data as { models?: unknown; fetched_at?: unknown };
  const stored: unknown[] = Array.isArray(row.models) ? (row.models as unknown[]) : [];
  const models = stored
    .map((value: unknown) => modelFromStored(value))
    .filter((model): model is HiggsfieldImageModel => model !== null);
  const fetchedAt = Date.parse(String(row.fetched_at ?? ""));
  return { models, fetchedAt: Number.isFinite(fetchedAt) ? fetchedAt : 0 };
}

async function writeCache(
  admin: ModelCatalogClient,
  userId: string,
  models: HiggsfieldImageModel[],
): Promise<void> {
  const { error } = await catalogQuery(admin, "higgsfield_user_model_cache")
    .upsert(
      {
        user_id: userId,
        models: models.map((m) => ({
          id: m.id,
          name: m.name,
          aspectRatios: m.aspectRatios,
          metadata: m.metadata,
        })),
        fetched_at: new Date().toISOString(),
      },
      { onConflict: "user_id" },
    );
  if (error) console.error("[higgsfield-image-models] cache write failed:", error.message);
}

/**
 * Ask the user's own account for its image models.
 *
 * The call runs on the user's token, never on the platform's, so a user who
 * owns a connection always sees (and pays for) their own catalogue.
 */
export async function listLiveOwnImageModels(
  admin: ModelCatalogClient,
  cred: HiggsfieldCredential,
): Promise<HiggsfieldImageModel[]> {
  const mcp = HiggsfieldMcpClient.fromCredential(cred, admin);
  mcp.withDeadline(Date.now() + LIVE_DEADLINE_MS);
  const models: HiggsfieldImageModel[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const args: Record<string, unknown> = { action: "list", type: "image", limit: PAGE_SIZE };
    if (cursor) args.cursor = cursor;
    const payload = await mcp.callTool("models_explore", args);
    const parsed = parseModelPage(payload);
    for (const model of parsed.models) {
      if (seen.has(model.id)) continue;
      seen.add(model.id);
      models.push(model);
    }
    if (!parsed.nextCursor) break;
    cursor = parsed.nextCursor;
  }
  return models;
}

/**
 * The shared admin catalogue, used when the live list is unreachable.
 *
 * `is_active` is ignored on purpose: these models run on the user's own
 * account, so an administrator's deactivation of the platform catalogue must
 * not hide them.
 */
export async function listCatalogImageModels(
  admin: ModelCatalogClient,
): Promise<HiggsfieldImageModel[]> {
  const { data, error } = await catalogQuery(admin, "ai_models")
    .select("model_id, name, metadata, ai_providers!inner(provider_code)")
    .eq("auth_method", "api_key")
    .eq("ai_providers.provider_code", "higgsfield")
    .contains("capabilities", ["image"]);
  if (error) {
    console.error("[higgsfield-image-models] catalogue read failed:", error.message);
    return [];
  }
  const rows = (Array.isArray(data) ? data : []) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const metadata = (row.metadata && typeof row.metadata === "object" ? row.metadata : {}) as Record<
      string,
      unknown
    >;
    const id = String(row.model_id ?? "");
    return {
      id,
      name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : id,
      aspectRatios: readAspectRatios(metadata),
      metadata,
    };
  });
}

/**
 * The image models the user's own account offers.
 *
 * A fresh cache answers without a network call; a stale one is refreshed; a
 * failed refresh falls back to the stale list and then to the shared
 * catalogue, so the picker is never empty while a model exists somewhere.
 */
export async function listOwnHiggsfieldImageModels(
  admin: ModelCatalogClient,
  userId: string,
  cred: HiggsfieldCredential,
  opts: { maxAgeMs?: number } = {},
): Promise<HiggsfieldImageModel[]> {
  const maxAgeMs = opts.maxAgeMs ?? MODEL_CACHE_TTL_MS;
  const cached = await readCache(admin, userId);
  if (cached && Date.now() - cached.fetchedAt < maxAgeMs) return cached.models;

  try {
    const live = await listLiveOwnImageModels(admin, cred);
    if (live.length) {
      await writeCache(admin, userId, live);
      return live;
    }
  } catch (err) {
    console.error(
      "[higgsfield-image-models] live list failed:",
      err instanceof Error ? err.message : String(err),
    );
  }
  if (cached && cached.models.length) return cached.models;
  return listCatalogImageModels(admin);
}

/**
 * Look one own-account model up.
 *
 * It goes through the same list the picker shows, so a model can never be
 * offered and then rejected.
 */
export async function findOwnHiggsfieldImageModel(
  admin: ModelCatalogClient,
  userId: string,
  cred: HiggsfieldCredential,
  modelId: string,
): Promise<HiggsfieldImageModel | null> {
  const id = typeof modelId === "string" ? modelId.trim() : "";
  if (!id) return null;
  const models = await listOwnHiggsfieldImageModels(admin, userId, cred);
  return models.find((model) => model.id === id) ?? null;
}
