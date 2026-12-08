import { getModel, getModels } from "npm:@mariozechner/pi-ai@0.73.1";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { redactProviderError } from "../ai-routing-errors.ts";
import { mapIdOnlyChatCatalog, mapOpenRouterCatalog, type CatalogModel, type MappedCatalog } from "../modelCatalogSync.ts";
import { runCatalogSync, syncFailureMessage, type SyncReport } from "../modelCatalogSyncRun.ts";
import { OAUTH_PROVIDER_CODE, type OAuthProviderId } from "./clients.ts";
import { decodeJwtPayload } from "./deviceClients.ts";

export interface ListedOAuthModel {
  id: string;
  name: string;
  description: string | null;
  contextWindow: number | null;
  hidden?: boolean;
  supportedParameters?: string[];
  toolCalling?: boolean;
}

export interface LiveModelListResult {
  models: ListedOAuthModel[];
  source: "live" | "fallback";
  syncedAt: string;
  error: string | null;
}

export const CODEX_CLIENT_VERSION = "0.161.0";
export const OAUTH_MODEL_CACHE_TTL_MS = 15 * 60 * 1000;
const MODEL_LIST_TIMEOUT_MS = 10_000;
const MAX_USER_MODEL_CACHE_ENTRIES = 256;

const userProviderModelCache = new Map<string, { models: ListedOAuthModel[]; source: "live" | "fallback"; at: number }>();

/** Clears the per-isolate user provider model list cache (used by tests). */
export function clearUserProviderModelsCache(): void {
  userProviderModelCache.clear();
}

/**
 * Lists models for a single user credential without reading or writing the
 * shared `ai_models` (`auth_method='oauth'`) table. Wraps `listLiveOAuthModels`
 * with fallback to `fallbackOAuthModels` and memoizes per isolate by
 * `(userId, provider, revisionOrUpdatedAt)` for 15 minutes.
 */
export async function listUserProviderModels(
  provider: OAuthProviderId,
  credential: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  signal?: AbortSignal,
  cacheKey?: { userId: string; revisionOrUpdatedAt: string | number },
): Promise<{ models: ListedOAuthModel[]; source: "live" | "fallback" }> {
  signal?.throwIfAborted();
  const memoKey = cacheKey
    ? `${cacheKey.userId}:${provider}:${String(cacheKey.revisionOrUpdatedAt)}`
    : null;
  if (memoKey) {
    const hit = userProviderModelCache.get(memoKey);
    if (hit && Date.now() - hit.at < OAUTH_MODEL_CACHE_TTL_MS) {
      return { models: [...hit.models], source: hit.source };
    }
    if (hit) userProviderModelCache.delete(memoKey);
  }

  const live = await listLiveOAuthModels(provider, credential, fetchImpl, { signal });
  signal?.throwIfAborted();
  const result: { models: ListedOAuthModel[]; source: "live" | "fallback" } = live.source === "live" && live.models.length > 0
    ? { models: live.models, source: "live" }
    : { models: live.models.length > 0 ? live.models : fallbackOAuthModels(provider), source: "fallback" };

  if (memoKey && !signal?.aborted) {
    if (!userProviderModelCache.has(memoKey) && userProviderModelCache.size >= MAX_USER_MODEL_CACHE_ENTRIES) {
      const oldestKey = userProviderModelCache.keys().next().value;
      if (oldestKey !== undefined) userProviderModelCache.delete(oldestKey);
    }
    userProviderModelCache.set(memoKey, { models: [...result.models], source: result.source, at: Date.now() });
  }
  return { models: [...result.models], source: result.source };
}

export const MINIMAX_FALLBACK_MODELS: readonly ListedOAuthModel[] = [
  { id: "MiniMax-M3.1-Flash", name: "MiniMax-M3.1-Flash", description: null, contextWindow: 204800 },
  { id: "MiniMax-M2.7", name: "MiniMax-M2.7", description: null, contextWindow: 204800 },
  { id: "MiniMax-M2.7-highspeed", name: "MiniMax-M2.7-highspeed", description: null, contextWindow: 204800 },
  { id: "MiniMax-M2", name: "MiniMax-M2", description: null, contextWindow: 204800 },
  { id: "MiniMax-M1", name: "MiniMax-M1", description: null, contextWindow: 1000000 },
];

export const ZAI_FALLBACK_MODELS: readonly ListedOAuthModel[] = [
  { id: "glm-4.7", name: "glm-4.7", description: null, contextWindow: 128000 },
  { id: "glm-4.6", name: "glm-4.6", description: null, contextWindow: 128000 },
  { id: "glm-4.5", name: "glm-4.5", description: null, contextWindow: 128000 },
  { id: "glm-4.5-air", name: "glm-4.5-air", description: null, contextWindow: 128000 },
];

const NON_CHAT_TYPES = new Set([
  "embedding",
  "image",
  "video",
  "reranking",
  "speech",
  "transcription",
  "realtime",
]);
const NON_CHAT_ID = /embed|rerank/i;

function codexAccountIdFromToken(accessToken: string): string | null {
  const payload = decodeJwtPayload(accessToken);
  const auth = payload?.["https://api.openai.com/auth"] as { chatgpt_account_id?: string } | undefined;
  return typeof auth?.chatgpt_account_id === "string" ? auth.chatgpt_account_id : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function codexModelArray(body: unknown): unknown[] | null {
  if (!isRecord(body)) return null;
  if (Array.isArray(body.models)) return body.models;
  if (Array.isArray(body.data)) return body.data;
  return null;
}

/**
 * The catalogue names a model by one id, and two entries can carry the same
 * one under different keys (the Codex catalogue is read from four of them).
 * A duplicated id fails the whole sync, so the first entry keeps the id and
 * the rest are dropped.
 */
function dedupeById(models: ListedOAuthModel[]): ListedOAuthModel[] {
  const seen = new Set<string>();
  return models.filter((model) => {
    if (seen.has(model.id)) return false;
    seen.add(model.id);
    return true;
  });
}

function codexModelId(entry: Record<string, unknown>): string {
  // The Codex catalogue names a model by slug. Every known spelling is read,
  // because an entry this parser cannot name must not cost the catalogue: a
  // newly published model that arrives under another key would otherwise be
  // dropped with the whole payload.
  for (const key of ["slug", "id", "model", "model_slug"]) {
    const value = entry[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/**
 * The Codex catalogue, and the number of entries this parser could not name.
 *
 * An entry it cannot read is counted, never fatal: one unknown entry must not
 * cost the whole catalogue, because the cost is that every newer model stops
 * reaching the picker while the older ones stay.
 */
function parseCodexModelsPayload(body: unknown): { models: ListedOAuthModel[]; unreadable: number } {
  const rawList = codexModelArray(body) ?? [];
  const items = rawList.filter(isRecord);
  const isHidden = (m: Record<string, unknown>) => m.visibility === "hide" || m.visibility === "none";
  const models = items
    .map((m) => {
      const id = codexModelId(m);
      const hidden = isHidden(m);
      return {
        id,
        name: typeof m.display_name === "string" && m.display_name.trim()
          ? m.display_name.trim()
          : typeof m.name === "string" && m.name.trim()
            ? m.name.trim()
            : id,
        description: typeof m.description === "string" && m.description.trim() ? m.description.trim() : null,
        contextWindow: typeof m.context_window === "number" && m.context_window > 0 ? m.context_window : null,
        hidden,
        priority: typeof m.priority === "number" ? m.priority : 99,
      };
    })
    .filter((m) => !m.hidden && m.id.length > 0)
    .sort((a, b) => a.priority - b.priority)
    .map(({ priority: _p, hidden: _h, ...rest }) => rest);
  // An entry that is not an object at all cannot be read either: a null or a
  // primitive in the list is an entry nobody could name, so it counts as
  // unreadable. A list that carries one stays incomplete, and an incomplete
  // catalogue never retires a row.
  const unreadableNames = items.filter((m) => !isHidden(m) && !codexModelId(m)).length;
  const unreadable = unreadableNames + (rawList.length - items.length);
  return { models: dedupeById(models), unreadable };
}

/**
 * The Codex catalogue, validated.
 *
 * The payload is invalid only when it is not a model list at all, or when no
 * entry in it can be read. A payload that is readable but incomplete is
 * reported as incomplete, and the caller then syncs it additively: the models
 * it names are added and refreshed, and nothing is retired on the strength of
 * an entry this parser could not read.
 */
function parseValidatedCodexModels(body: unknown): { models: ListedOAuthModel[]; error: string | null; incomplete: boolean } {
  const rawList = codexModelArray(body);
  if (rawList === null) return { models: [], error: "Invalid model catalogue response", incomplete: false };
  const { models, unreadable } = parseCodexModelsPayload(body);
  if (models.length === 0) return { models, error: "Invalid model catalogue response", incomplete: false };
  // A payload with an entry this parser cannot read stays a partial answer: the
  // readable models are returned with it, and the caller syncs them additively
  // so a newly published model reaches the picker, while nothing is retired on
  // the strength of an entry nobody could read.
  if (unreadable > 0) return { models, error: "Invalid model catalogue response", incomplete: true };
  return { models, error: null, incomplete: false };
}

function anthropicModelId(entry: Record<string, unknown>): string {
  return typeof entry.id === "string" ? entry.id.trim() : "";
}

function parseAnthropicModelsPayload(body: unknown): ListedOAuthModel[] {
  const record = (body ?? {}) as { data?: unknown };
  const rawList = Array.isArray(record.data) ? record.data.filter(isRecord) : [];
  return rawList
    .map((m) => {
      const id = anthropicModelId(m);
      return {
        id,
        name: typeof m.display_name === "string" && m.display_name.trim() ? m.display_name.trim() : id,
        description: null,
        contextWindow: null,
      };
    })
    .filter((m) => m.id.length > 0);
}

function parseValidatedAnthropicModels(body: unknown): { models: ListedOAuthModel[]; error: string | null } {
  if (!isRecord(body) || !Array.isArray(body.data)) {
    return { models: [], error: "Invalid model catalogue response" };
  }
  const models = parseAnthropicModelsPayload(body);
  if (body.data.some((entry) => !isRecord(entry) || !anthropicModelId(entry))) {
    return { models, error: "Invalid model catalogue response" };
  }
  return { models, error: null };
}

const nonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

function compatibleModelArray(body: unknown): unknown[] | null {
  if (Array.isArray(body)) return body;
  if (!isRecord(body)) return null;
  if (Array.isArray(body.data)) return body.data;
  if (Array.isArray(body.models)) return body.models;
  return null;
}

function extractCompatiblePayloadError(body: unknown): string | null {
  if (!isRecord(body)) return Array.isArray(body) ? null : "Invalid model catalogue response";
  if (isRecord(body.base_resp)) {
    const code = body.base_resp.status_code;
    if (code !== undefined && code !== null && code !== 0 && code !== "0") {
      return nonEmptyString(body.base_resp.status_msg)
        ? `${String(code)}: ${nonEmptyString(body.base_resp.status_msg)}`
        : `Provider error (${String(code)})`;
    }
  }
  if (body.error !== undefined && body.error !== null && body.error !== false) {
    const errObj = isRecord(body.error) ? body.error : null;
    const msg = nonEmptyString(body.error) ??
      (errObj && (nonEmptyString(errObj.message) ?? nonEmptyString(errObj.msg) ?? nonEmptyString(errObj.code) ?? nonEmptyString(errObj.type)));
    return msg ?? "Provider returned an error";
  }
  if (body.code !== undefined && body.code !== null && ![0, 200, "0", "200"].includes(body.code as string | number)) {
    const msg = nonEmptyString(body.msg) ?? nonEmptyString(body.message);
    return msg ? `${String(body.code)}: ${msg}` : `Provider error (${String(body.code)})`;
  }
  if (body.success === false) {
    return nonEmptyString(body.msg) ?? nonEmptyString(body.message) ?? "Provider returned an error";
  }
  return compatibleModelArray(body) === null ? "Invalid model catalogue response" : null;
}

function compatibleModelId(entry: Record<string, unknown>): string {
  const rawId = typeof entry.id === "string" ? entry.id : typeof entry.name === "string" ? entry.name : "";
  return rawId.trim().replace(/^models\//, "");
}

function parseCompatibleModelsPayload(body: unknown): ListedOAuthModel[] {
  const rawList = compatibleModelArray(body) ?? [];
  return rawList
    .filter(isRecord)
    .map((m): Record<string, unknown> & { id: string } => ({
      ...m,
      id: compatibleModelId(m),
    }))
    .filter((m) => {
      if (!m.id) return false;
      const type = typeof m.type === "string" ? m.type : "";
      if (type && NON_CHAT_TYPES.has(type)) return false;
      if (NON_CHAT_ID.test(m.id)) return false;
      if (type === "evaluation" || /^jev-/.test(m.id)) return false;
      return true;
    })
    .map((m) => {
      const supportedParameters = Array.isArray(m.supported_parameters)
        ? m.supported_parameters.filter((p): p is string => typeof p === "string")
        : undefined;
      return {
        id: m.id,
        name: typeof m.display_name === "string" && m.display_name.trim() ? m.display_name.trim() : m.id,
        description: typeof m.description === "string" && m.description.trim() ? m.description.trim() : null,
        contextWindow: typeof m.context_window === "number" && m.context_window > 0 ? m.context_window : null,
        ...(supportedParameters !== undefined
          ? { supportedParameters, toolCalling: supportedParameters.includes("tools") }
          : {}),
      };
    });
}

function parseValidatedCompatibleModels(body: unknown): { models: ListedOAuthModel[]; error: string | null } {
  const payloadError = extractCompatiblePayloadError(body);
  if (payloadError) return { models: [], error: payloadError };
  const parsed = parseCompatibleModelsPayload(body);
  const rawList = compatibleModelArray(body);
  if (rawList !== null && rawList.some((entry) => !isRecord(entry) || !compatibleModelId(entry))) {
    return { models: parsed, error: "Invalid model catalogue response" };
  }
  return { models: parsed, error: null };
}

function parseOpenRouterModelsPayload(body: unknown): ListedOAuthModel[] {
  const record = (body ?? {}) as { data?: unknown };
  const rawList = Array.isArray(record.data) ? record.data : [];
  const mapped = mapOpenRouterCatalog(rawList);
  return mapped.models
    .filter((m) => m.capabilities.includes("chat"))
    .map((m) => ({
      id: m.model_id,
      name: m.name,
      description: m.description,
      contextWindow: m.context_limit,
    }));
}

export function fallbackOAuthModels(provider: OAuthProviderId): ListedOAuthModel[] {
  if (provider === "minimax-code") return [...MINIMAX_FALLBACK_MODELS];
  if (provider === "zai-coding") return [...ZAI_FALLBACK_MODELS];
  if (provider === "kimi-coding") return [];
  try {
    return getModels(provider as never).map((m) => ({
      id: m.id,
      name: m.name ?? m.id,
      description: null,
      contextWindow: typeof m.contextWindow === "number" && m.contextWindow > 0 ? m.contextWindow : null,
    }));
  } catch {
    return [];
  }
}

const UNSUPPORTED_MODEL_LIST_STATUSES = new Set([404, 405, 501]);

class ModelListHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ModelListHttpError";
  }
}

async function fetchModelsText(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  options: { accessToken: string; signal?: AbortSignal },
): Promise<string> {
  const combined = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS)])
    : AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS);
  const res = await fetchImpl(url, {
    method: "GET",
    headers,
    redirect: "error",
    signal: combined,
  });
  if (!res.ok) {
    const body = await res.text();
    combined.throwIfAborted();
    throw new ModelListHttpError(
      res.status,
      redactProviderError(`HTTP ${res.status}${body ? `: ${body}` : ""}`, options.accessToken, 200),
    );
  }
  const text = await res.text();
  combined.throwIfAborted();
  return text;
}

function parseModelCatalogueJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new Error("Invalid model catalogue JSON");
    }
    throw err;
  }
}

async function fetchJsonModels(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  options: { accessToken: string; signal?: AbortSignal },
): Promise<unknown> {
  const text = await fetchModelsText(fetchImpl, url, headers, options);
  return parseModelCatalogueJson(text);
}

function validatedDiscoveryResult(
  parsed: { models: ListedOAuthModel[]; error: string | null; incomplete?: boolean },
  accessToken: string,
): { models: ListedOAuthModel[]; source: "live" | "fallback"; error: string | null; partial?: boolean; incomplete?: boolean } {
  if (parsed.error) {
    return {
      models: parsed.models,
      source: "fallback",
      error: redactProviderError(parsed.error, accessToken, 200),
      ...(parsed.models.length > 0 ? { partial: true } : {}),
      ...(parsed.incomplete ? { incomplete: true } : {}),
    };
  }
  return {
    models: parsed.models,
    source: "live",
    error: null,
    ...(parsed.incomplete ? { incomplete: true } : {}),
  };
}

/**
 * Fetches the live model catalog from the provider using the subscription's
 * OAuth token. MiniMax and Z.ai fall back cleanly to curated lists if their
 * `/models` endpoint is unavailable or returns empty.
 */
export async function listLiveOAuthModels(
  provider: OAuthProviderId,
  accessToken: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  options: { accountId?: string; signal?: AbortSignal } = {},
): Promise<{ models: ListedOAuthModel[]; source: "live" | "fallback"; error: string | null; partial?: boolean; incomplete?: boolean }> {

  try {
    if (provider === "openai-codex") {
      const accountId = options.accountId ?? codexAccountIdFromToken(accessToken);
      const headers: Record<string, string> = {
        Authorization: `Bearer ${accessToken}`,
        originator: "codex_cli_rs",
        ...(accountId ? { "ChatGPT-Account-ID": accountId } : {}),
      };
      const body = await fetchJsonModels(
        fetchImpl,
        `https://chatgpt.com/backend-api/codex/models?client_version=${CODEX_CLIENT_VERSION}`,
        headers,
        { accessToken, signal: options.signal },
      );
      return validatedDiscoveryResult(parseValidatedCodexModels(body), accessToken);
    }

    if (provider === "anthropic") {
      const body = await fetchJsonModels(
        fetchImpl,
        "https://api.anthropic.com/v1/models?limit=1000",
        {
          Authorization: `Bearer ${accessToken}`,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
          "x-app": "cli",
        },
        { accessToken, signal: options.signal },
      );
      return validatedDiscoveryResult(parseValidatedAnthropicModels(body), accessToken);
    }

    if (provider === "kimi-coding") {
      const body = await fetchJsonModels(
        fetchImpl,
        "https://api.kimi.ai/coding/v1/models",
        { Authorization: `Bearer ${accessToken}` },
        { accessToken, signal: options.signal },
      );
      return validatedDiscoveryResult(parseValidatedCompatibleModels(body), accessToken);
    }

    if (provider === "openrouter") {
      const body = await fetchJsonModels(
        fetchImpl,
        "https://openrouter.ai/api/v1/models?output_modalities=all",
        { Authorization: `Bearer ${accessToken}` },
        { accessToken, signal: options.signal },
      );
      return { models: parseOpenRouterModelsPayload(body), source: "live", error: null };
    }

    // MiniMax & Z.ai: try live `/models`; suppress the error only when `/models`
    // is unsupported or returns a genuine empty catalogue, so HTTP 200 error
    // envelopes, non-catalogue payloads, and auth/outage failures remain visible.
    const probeUrl = provider === "minimax-code"
      ? "https://api.minimax.io/v1/models"
      : "https://api.z.ai/api/coding/paas/v4/models";
    try {
      const text = await fetchModelsText(
        fetchImpl,
        probeUrl,
        { Authorization: `Bearer ${accessToken}` },
        { accessToken, signal: options.signal },
      );
      if (!text.trim()) {
        return { models: fallbackOAuthModels(provider), source: "fallback", error: null };
      }
      const body = parseModelCatalogueJson(text);
      const { models, error } = parseValidatedCompatibleModels(body);
      if (error) {
        return {
          models: models.length > 0 ? models : fallbackOAuthModels(provider),
          source: "fallback",
          error: redactProviderError(error, accessToken, 200),
          ...(models.length > 0 ? { partial: true } : {}),
        };
      }
      if (models.length > 0) {
        return { models, source: "live", error: null };
      }
      return { models: fallbackOAuthModels(provider), source: "fallback", error: null };
    } catch (err) {
      if (err instanceof ModelListHttpError && UNSUPPORTED_MODEL_LIST_STATUSES.has(err.status)) {
        return { models: fallbackOAuthModels(provider), source: "fallback", error: null };
      }
      const safeMsg = redactProviderError(
        err instanceof Error ? err.message : "Model listing failed",
        accessToken,
        200,
      );
      return { models: fallbackOAuthModels(provider), source: "fallback", error: safeMsg };
    }
  } catch (err) {
    const safeMsg = redactProviderError(
      err instanceof Error ? err.message : "Model listing failed",
      accessToken,
      200,
    );
    return { models: [], source: "fallback", error: safeMsg };
  }
}

/**
 * The OAuth catalogue as catalogue rows.
 *
 * The rows are matched to their source model by id, not by position: the
 * mapper skips an entry it cannot name, and a positional match would hand
 * that model the previous model's name, description and context window.
 *
 * addOnly is set when the provider's catalogue could only be read in part.
 * Such a catalogue adds and refreshes models but never retires one, because
 * a model missing from a partly read catalogue is not evidence that the
 * provider dropped it.
 */
export function toMappedOAuthCatalog(models: ListedOAuthModel[], options: { addOnly?: boolean } = {}): MappedCatalog {
  // Two entries can name the same model. A duplicated model_id fails the whole
  // sync, so the catalogue is deduplicated before it is planned.
  const unique = dedupeById(models);
  const base = mapIdOnlyChatCatalog(unique.map((m) => ({ id: m.id, name: m.name })));
  const sourceById = new Map(unique.map((m) => [m.id, m]));
  const catalogModels: CatalogModel[] = base.models.map((cm) => {
    const src = sourceById.get(cm.model_id);
    const metadata: Record<string, unknown> = { ...cm.metadata };
    if (src?.supportedParameters !== undefined) {
      metadata.supported_parameters = src.supportedParameters;
    }
    // Only record positive tool support; omitting `tool_calling: false` avoids
    // locking the row as a permanent refusal if a later live sync adds `"tools"`.
    if (src?.toolCalling === true) {
      metadata.tool_calling = true;
    }
    return {
      ...cm,
      name: src?.name ?? cm.name,
      description: src?.description ?? cm.description,
      context_limit: src?.contextWindow ?? cm.context_limit,
      metadata,
    };
  });
  return {
    ...base,
    models: catalogModels,
    managedCapabilities: options.addOnly ? [] : ["chat"],
  };
}

/**
 * Persists a live-listed OAuth model list into `ai_models` (`auth_method='oauth'`)
 * and updates `model_catalog_synced_at_<providerCode>_oauth`.
 */
export async function syncOAuthModelsCatalog(
  admin: SupabaseClient,
  provider: OAuthProviderId,
  models: ListedOAuthModel[],
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal; leaseHolder?: string; addOnly?: boolean } = {},
): Promise<SyncReport | null> {
  if (models.length === 0) return null;
  const providerCode = OAUTH_PROVIDER_CODE[provider];
  const catalogue = toMappedOAuthCatalog(models, { addOnly: options.addOnly === true });
  return await runCatalogSync(admin as never, providerCode, options.fetchImpl ?? globalThis.fetch, {
    authMethod: "oauth",
    catalogue,
    signal: options.signal,
    leaseHolder: options.leaseHolder,
  });
}

export interface ModelListSnapshot {
  models: string[];
  syncedAt: string | null;
  error: string | null;
  /**
   * A read problem the sync still absorbed. The catalogue was written, so
   * this is a warning and not a failure: a caller that reads it as an error
   * throws on a sync that did happen.
   */
  warning?: string | null;
}

export interface OAuthModelStatusDeps {
  admin: SupabaseClient;
  getAccessToken: (provider: OAuthProviderId) => Promise<string>;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  errorCodeFrom?: (cause: unknown) => string;
}

export interface SyncedOAuthModelRows {
  models: ListedOAuthModel[];
  hasRows: boolean;
  inactiveIds: string[];
  adminDisabledIds: string[];
}

function mapSyncedModelRows(rows: unknown): SyncedOAuthModelRows {
  if (!Array.isArray(rows)) return { models: [], hasRows: false, inactiveIds: [], adminDisabledIds: [] };
  const typedRows = rows as Array<{
    model_id?: unknown;
    name?: unknown;
    context_limit?: unknown;
    is_active?: unknown;
    metadata?: unknown;
  }>;
  const idOf = (r: { model_id?: unknown }): string => (typeof r.model_id === "string" ? r.model_id.trim() : "");
  const isSyncDeactivated = (r: { metadata?: unknown }): boolean =>
    isRecord(r.metadata) && r.metadata.sync_deactivated === true;
  const inactiveRows = typedRows.filter((r) => r.is_active === false);
  return {
    models: typedRows
      .filter((r) => r.is_active !== false)
      .map((r) => {
        const id = idOf(r);
        return {
          id,
          name: typeof r.name === "string" && r.name.trim() ? r.name.trim() : id,
          description: null,
          contextWindow: typeof r.context_limit === "number" && r.context_limit > 0 ? r.context_limit : null,
        };
      })
      .filter((m) => m.id.length > 0),
    hasRows: typedRows.length > 0,
    // Deactivated rows are the record of a decision an admin already made. They
    // must stay visible to every eligibility check so no discovery path can
    // resurrect them (permission-shaped state has to be monotonic).
    inactiveIds: inactiveRows.map(idOf).filter((id) => id.length > 0),
    adminDisabledIds: inactiveRows
      .filter((r) => !isSyncDeactivated(r))
      .map(idOf)
      .filter((id) => id.length > 0),
  };
}

async function fetchSyncedProviderId(
  admin: SupabaseClient,
  providerCode: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const providerQuery = admin
    .from("ai_providers")
    .select("id")
    .eq("provider_code", providerCode);
  const { data: providerRow, error: providerErr } = await (
    signal && "abortSignal" in providerQuery ? providerQuery.abortSignal(signal) : providerQuery
  ).maybeSingle();
  if (providerErr) throw new Error(`AI provider read failed: ${providerErr.message}`);
  return providerRow ? (providerRow as { id: string }).id : null;
}

function syncedOAuthRowsQuery(admin: SupabaseClient, providerId: string, signal?: AbortSignal) {
  const rowsQuery = admin
    .from("ai_models")
    .select("model_id, name, context_limit, is_active, metadata")
    .eq("provider_id", providerId)
    .eq("auth_method", "oauth");
  return signal && "abortSignal" in rowsQuery ? rowsQuery.abortSignal(signal) : rowsQuery;
}

export async function readSyncedOAuthModelRows(
  admin: SupabaseClient,
  provider: OAuthProviderId,
  signal?: AbortSignal,
): Promise<SyncedOAuthModelRows> {
  const providerId = await fetchSyncedProviderId(admin, OAUTH_PROVIDER_CODE[provider], signal);
  if (!providerId) return { models: [], hasRows: false, inactiveIds: [], adminDisabledIds: [] };
  const { data: rows, error: rowsErr } = await syncedOAuthRowsQuery(admin, providerId, signal);
  if (rowsErr) throw new Error(`OAuth model catalog read failed: ${rowsErr.message}`);
  return mapSyncedModelRows(rows);
}

export async function readSyncedOAuthModels(
  admin: SupabaseClient,
  provider: OAuthProviderId,
  signal?: AbortSignal,
  onBeforeModelsRead?: () => void,
): Promise<SyncedOAuthModelRows & { syncedAt: string | null }> {
  const providerCode = OAUTH_PROVIDER_CODE[provider];
  const providerId = await fetchSyncedProviderId(admin, providerCode, signal);
  if (!providerId) return { models: [], syncedAt: null, hasRows: false, inactiveIds: [], adminDisabledIds: [] };
  onBeforeModelsRead?.();

  const stampQuery = admin
    .from("system_settings")
    .select("value")
    .eq("key", `model_catalog_synced_at_${providerCode}_oauth`);

  const [{ data: rows, error: rowsErr }, { data: stamp, error: stampErr }] = await Promise.all([
    syncedOAuthRowsQuery(admin, providerId, signal),
    (signal && "abortSignal" in stampQuery ? stampQuery.abortSignal(signal) : stampQuery).maybeSingle(),
  ]);
  if (rowsErr) throw new Error(`OAuth model catalog read failed: ${rowsErr.message}`);
  if (stampErr) throw new Error(`OAuth model sync stamp read failed: ${stampErr.message}`);

  const syncedAt = typeof (stamp?.value as { at?: unknown } | undefined)?.at === "string"
    ? ((stamp?.value as { at: string }).at)
    : null;
  return { ...mapSyncedModelRows(rows), syncedAt };
}

/**
 * Canonical OAuth model eligibility shared across picker, test, and runtime:
 * uses persisted synced rows whenever a sync/row exists, and falls back to
 * curated/bundled defaults only before the first sync has persisted.
 */
export function resolveAllowedOAuthModels(
  provider: OAuthProviderId,
  synced: { models: ListedOAuthModel[]; syncedAt: string | null; hasRows?: boolean },
): ListedOAuthModel[] {
  if (synced.hasRows || synced.models.length > 0 || synced.syncedAt !== null) {
    return synced.models;
  }
  return fallbackOAuthModels(provider);
}

/**
 * Resolves the Test-action allowlist: uses persisted/default models first, and
 * falls back to live or validated partial discovery models when the tested id
 * is not yet persisted (without treating partial discovery as authoritative).
 *
 * A failed catalogue read is never treated as an empty catalogue, and a
 * deactivated row is never overridden by discovery: both would let `Test`
 * infer on a model the catalogue no longer permits.
 */
export async function resolveOAuthModelsForTest(
  admin: SupabaseClient,
  provider: OAuthProviderId,
  modelId: string,
  options: { apiKey: string; fetchImpl?: typeof fetch; signal?: AbortSignal },
): Promise<ListedOAuthModel[]> {
  // PostgREST errors and aborts propagate: a failed read must not look like an
  // empty catalogue that then falls back to curated or live models.
  const synced = await readSyncedOAuthModels(admin, provider, options.signal);
  const allowedModels = resolveAllowedOAuthModels(provider, synced);
  const inactiveSet = new Set(synced.inactiveIds);
  // A deactivated id is refused here, before discovery can re-offer it.
  if (inactiveSet.has(modelId) || allowedModels.some((m) => m.id === modelId)) {
    return allowedModels;
  }
  let live: Awaited<ReturnType<typeof listLiveOAuthModels>> | null = null;
  try {
    live = await listLiveOAuthModels(
      provider,
      options.apiKey,
      options.fetchImpl ?? globalThis.fetch,
      { signal: options.signal },
    );
  } catch (error) {
    // A caller cancellation is not a provider outage; never swallow it.
    if (options.signal?.aborted) throw error;
    live = null;
  }
  if (live && (live.source === "live" || (live.partial === true && live.models.length > 0))) {
    return live.models.filter((m) => !inactiveSet.has(m.id));
  }
  return allowedModels;
}

export async function readCachedOAuthModels(
  admin: SupabaseClient,
  provider: OAuthProviderId,
): Promise<{ models: string[]; syncedAt: string | null }> {
  try {
    const synced = await readSyncedOAuthModels(admin, provider);
    return {
      models: synced.models.map((m) => m.id),
      syncedAt: synced.syncedAt,
    };
  } catch {
    return { models: [], syncedAt: null };
  }
}

/**
 * Resolves the model list snapshot for `capabilities` / post-login sync.
 * When `connected` is false (including when the OAuth feature flag is off),
 * returns cached/fallback models only without refreshing tokens, calling the
 * provider, or writing to the catalogue. Never overwrites an existing synced
 * catalogue with a curated fallback list.
 */
export async function listOAuthModelsWithStatus(
  deps: OAuthModelStatusDeps,
  oauthProvider: OAuthProviderId,
  connected: boolean,
  forceRefresh = false,
): Promise<ModelListSnapshot> {
  const now = deps.nowMs?.() ?? Date.now();
  let synced: Awaited<ReturnType<typeof readSyncedOAuthModels>>;
  try {
    synced = await readSyncedOAuthModels(deps.admin, oauthProvider);
  } catch {
    // Never let a failed catalogue read look like an empty unsynced catalogue
    // that re-advertises deactivated or curated fallback models.
    return {
      models: [],
      syncedAt: null,
      error: "model_catalog_read_failed",
    };
  }
  const cached = {
    models: synced.models.map((m) => m.id),
    syncedAt: synced.syncedAt,
    hasRows: synced.hasRows,
    inactiveIds: synced.inactiveIds,
  };
  const inactiveSet = new Set(cached.inactiveIds);
  const hasSyncedCatalogue = cached.hasRows || cached.models.length > 0 || cached.syncedAt !== null;
  const baseAllowed = resolveAllowedOAuthModels(oauthProvider, synced)
    .map((m) => m.id)
    .filter((id) => !inactiveSet.has(id));
  if (!connected) {
    return {
      models: baseAllowed,
      syncedAt: cached.syncedAt,
      error: null,
    };
  }
  const stale = forceRefresh || isModelCacheStale(cached.syncedAt, now) || (!hasSyncedCatalogue && cached.models.length === 0);
  if (!stale) {
    return { models: cached.models, syncedAt: cached.syncedAt, error: null };
  }
  try {
    const apiKey = await deps.getAccessToken(oauthProvider);
    const live = await listLiveOAuthModels(oauthProvider, apiKey, deps.fetchImpl ?? globalThis.fetch);
    const syncAndReturn = async (models: ListedOAuthModel[], addOnly = false): Promise<ModelListSnapshot> => {
      try {
        const report = await syncOAuthModelsCatalog(deps.admin, oauthProvider, models, {
          fetchImpl: deps.fetchImpl,
          addOnly,
        });
        let postSync: Awaited<ReturnType<typeof readSyncedOAuthModels>>;
        try {
          postSync = await readSyncedOAuthModels(deps.admin, oauthProvider);
        } catch {
          return {
            models: [],
            syncedAt: report?.synced_at ?? new Date(now).toISOString(),
            error: "model_catalog_read_failed",
          };
        }
        return {
          models: postSync.models.map((m) => m.id),
          syncedAt: report?.synced_at ?? postSync.syncedAt ?? new Date(now).toISOString(),
          // The catalogue was written. A read problem the sync absorbed is a
          // warning, so the caller does not read a completed sync as a failure.
          error: null,
          warning: live.error,
        };
      } catch (syncErr) {
        let refreshed: Awaited<ReturnType<typeof readSyncedOAuthModels>>;
        try {
          refreshed = await readSyncedOAuthModels(deps.admin, oauthProvider);
        } catch {
          // A failed recovery reread cannot verify what committed before syncErr
          // (for instance when ai_models wrote but the sync stamp failed), so
          // fail closed instead of falling back to the pre-sync snapshot.
          return {
            models: [],
            syncedAt: null,
            error: "model_catalog_read_failed",
          };
        }
        const snapshotInactive = new Set(refreshed.inactiveIds);
        const visible = resolveAllowedOAuthModels(oauthProvider, refreshed)
          .map((m) => m.id)
          .filter((id) => !snapshotInactive.has(id));
        return {
          models: visible,
          syncedAt: refreshed.syncedAt,
          error: syncFailureMessage(syncErr),
        };
      }
    };
    if (live.source === "live" && live.partial !== true && live.models.length > 0) {
      return await syncAndReturn(live.models, live.incomplete === true);
    }
    if (live.incomplete === true && live.models.length > 0) {
      // The catalogue could only be read in part. The models it names are
      // added and refreshed; nothing is retired, because a model missing from
      // a partly read catalogue is not evidence that the provider dropped it.
      // Without this the catalogue stays frozen at the models it already had,
      // and every newer model stays invisible.
      return await syncAndReturn(live.models, true);
    }
    if (live.source === "fallback" && live.models.length > 0) {
      // Only seed the fallback list as synced when no outage/auth error occurred;
      // otherwise leave syncedAt unset so the next refresh retries `/models`.
      if (!hasSyncedCatalogue && !live.error) return await syncAndReturn(live.models);
      const visibleModels = cached.models.length > 0
        ? cached.models
        : live.partial === true
        ? live.models.map((m) => m.id).filter((id) => !inactiveSet.has(id))
        : baseAllowed;
      return {
        models: visibleModels,
        syncedAt: cached.syncedAt,
        error: live.error,
      };
    }
    return {
      models: baseAllowed,
      syncedAt: cached.syncedAt,
      error: live.error ?? "No models returned by provider",
    };
  } catch (cause) {
    const errCode = deps.errorCodeFrom ? deps.errorCodeFrom(cause) : "model_list_failed";
    return {
      models: baseAllowed,
      syncedAt: cached.syncedAt,
      error: errCode,
    };
  }
}

export function isModelCacheStale(syncedAt: string | null, nowMs: number): boolean {
  if (!syncedAt) return true;
  const parsed = Date.parse(syncedAt);
  if (!Number.isFinite(parsed)) return true;
  return nowMs - parsed >= OAUTH_MODEL_CACHE_TTL_MS;
}

/**
 * Resolves a pi-ai `Model` descriptor for an OAuth model present in the
 * bundled pi-ai registry, synced `ai_models` OAuth rows, or live `/models` list.
 * Uses clean provider-level defaults instead of copying another model's caps.
 */
export function resolveOAuthModelTemplate(
  provider: OAuthProviderId,
  modelId: string,
  meta?: { contextWindow?: number | null },
): Record<string, unknown> {
  if (provider === "anthropic" || provider === "openai-codex" || provider === "openrouter") {
    try {
      const exact = getModel(provider as never, modelId as never);
      if (exact) return exact as unknown as Record<string, unknown>;
    } catch {
      // Fall through to provider template when modelId is absent from pi-ai's snapshot.
    }
  }
  const contextWindow = typeof meta?.contextWindow === "number" && meta.contextWindow > 0
    ? meta.contextWindow
    : undefined;

  switch (provider) {
    case "anthropic":
      return {
        id: modelId,
        name: modelId,
        api: "anthropic-messages",
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        reasoning: false,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: contextWindow ?? 200_000,
        maxTokens: 16_384,
      };
    case "openai-codex":
      return {
        id: modelId,
        name: modelId,
        api: "openai-codex-responses",
        provider: "openai-codex",
        baseUrl: "https://chatgpt.com/backend-api",
        reasoning: false,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: contextWindow ?? 272_000,
        maxTokens: 128_000,
      };
    case "openrouter":
      return {
        id: modelId,
        name: modelId,
        api: "openai-completions",
        provider: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        reasoning: false,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: contextWindow ?? 128_000,
        maxTokens: 16_384,
      };
    case "kimi-coding":
      return {
        id: modelId,
        name: modelId,
        api: "openai-completions",
        provider: "kimi-coding",
        baseUrl: "https://api.kimi.ai/coding/v1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: contextWindow ?? 256_000,
        maxTokens: 16_384,
      };
    case "minimax-code":
      return {
        id: modelId,
        name: modelId,
        api: "openai-completions",
        provider: "minimax-code",
        baseUrl: "https://api.minimax.io/v1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: contextWindow ?? 204_800,
        maxTokens: 16_384,
      };
    case "zai-coding":
      return {
        id: modelId,
        name: modelId,
        api: "openai-completions",
        provider: "zai-coding",
        baseUrl: "https://api.z.ai/api/coding/paas/v4",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: contextWindow ?? 128_000,
        maxTokens: 16_384,
      };
  }
}
