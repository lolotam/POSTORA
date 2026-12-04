import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { redactProviderError, sanitizeErrorCode } from "../ai-routing-errors.ts";
import { serviceClient } from "../providerEndpoint.ts";
import { oauthProviderForCode, type OAuthProviderId } from "./clients.ts";
import { AiOAuthError } from "./errors.ts";
import { defaultCredentialDeps, getFreshOAuthCredential, type CredentialDeps } from "./credentials.ts";
import { isAiProviderOAuthEnabled } from "./flag.ts";
import { fallbackOAuthModels, readSyncedOAuthModels, resolveAllowedOAuthModels } from "./models.ts";
import { raceSignal, withDeadline } from "../deadline.ts";
import { callPiOAuth, defaultPiCallDeps, preflightPiRequest, type PiCallDeps } from "./piCall.ts";
import { needsToolTransport, type OAuthContinuation } from "./toolTranscript.ts";
import { readAiTextFlags } from "./textFlags.ts";

/** Test seam for the chain: everything below is defaulted to the real deps. */
export interface OAuthChainDeps {
  credentials?: CredentialDeps;
  pi?: PiCallDeps;
  enabled?: () => Promise<boolean>;
  providerActive?: (providerCode: string) => Promise<boolean>;
  toolsEnabled?: () => Promise<boolean>;
  continuation?: OAuthContinuation;
  requireTools?: boolean;
}

/** Either the OpenAI-shaped Response, or the stable error code and sanitized detail to record. */
export type OAuthTierOutcome =
  | { response: Response }
  | { error: string; detail?: string; upstreamStatus?: number; upstreamCode?: string };

/** Warm-isolate TTL for OAuth model eligibility checks (matches providerEndpoint.ts). */
export const OAUTH_CATALOG_CACHE_TTL_MS = 60_000;
/** Local ceiling for a single cache-miss OAuth catalogue read from Supabase. */
export const OAUTH_CATALOG_READ_TIMEOUT_MS = 2_500;
const MAX_OAUTH_CATALOG_CACHE_ENTRIES = 16;

type SyncedOAuthCatalog = Awaited<ReturnType<typeof readSyncedOAuthModels>>;
const oauthCatalogCache = new Map<OAuthProviderId, { value: SyncedOAuthCatalog; at: number }>();
const latestCompletedSeq = new Map<OAuthProviderId, number>();
let nextReadSeq = 0;
let clearedAtSeq = 0;

/** Clears the in-isolate OAuth catalogue cache (used by tests between fixtures). */
export function clearOAuthTierCatalogCache(): void {
  clearedAtSeq = nextReadSeq;
  oauthCatalogCache.clear();
  latestCompletedSeq.clear();
}

async function readCachedSyncedOAuthModels(
  admin: SupabaseClient,
  oauthProvider: OAuthProviderId,
  signal?: AbortSignal,
): Promise<SyncedOAuthCatalog> {
  signal?.throwIfAborted();
  const hit = oauthCatalogCache.get(oauthProvider);
  if (hit && Date.now() - hit.at < OAUTH_CATALOG_CACHE_TTL_MS) {
    return hit.value;
  }
  // Sequence at request start, then upgrade when `ai_models` observation starts
  // (after `fetchSyncedProviderId`) so providerId === null misses keep a valid
  // sequence while stalled `ai_providers` reads cannot supersede a fresher
  // `ai_models` snapshot.
  let readSeq = ++nextReadSeq;
  // Bound each caller's cache-miss read independently so AbortSignals never coalesce,
  // and adapters that ignore abortSignal cannot hang past OAUTH_CATALOG_READ_TIMEOUT_MS.
  const synced = await withDeadline(
    OAUTH_CATALOG_READ_TIMEOUT_MS,
    signal,
    (child) => readSyncedOAuthModels(admin, oauthProvider, child, () => {
      readSeq = ++nextReadSeq;
    }),
  );
  signal?.throwIfAborted();

  if (readSeq <= clearedAtSeq) {
    throw new Error("AI model catalog read failed");
  }
  const completedSeq = latestCompletedSeq.get(oauthProvider) ?? 0;
  if (readSeq <= completedSeq) {
    const newerHit = oauthCatalogCache.get(oauthProvider);
    if (newerHit && Date.now() - newerHit.at < OAUTH_CATALOG_CACHE_TTL_MS) {
      return newerHit.value;
    }
    throw new Error("AI model catalog read failed");
  }

  latestCompletedSeq.set(oauthProvider, readSeq);
  // Cache only successful reads; errors and timeouts never poison future calls
  // or block unrelated providers.
  if (!oauthCatalogCache.has(oauthProvider) && oauthCatalogCache.size >= MAX_OAUTH_CATALOG_CACHE_ENTRIES) {
    const oldestKey = oauthCatalogCache.keys().next().value;
    if (oldestKey !== undefined) oauthCatalogCache.delete(oldestKey);
  }
  oauthCatalogCache.set(oauthProvider, { value: synced, at: Date.now() });
  return synced;
}

/**
 * True when a saved subscription tier names a known fallback/bundled model for the
 * subscription provider. For live-synced models stored in `ai_models`, prefer
 * `isActiveOAuthTierModel`.
 */
export function isOAuthTierModel(providerCode: string, modelId: string): boolean {
  const oauthProvider = oauthProviderForCode(providerCode);
  if (!oauthProvider) return false;
  return fallbackOAuthModels(oauthProvider).some((model) => model.id === modelId);
}

/** Checks `ai_models` (`auth_method='oauth'`) monotonically, falling back to curated defaults only when unsynced. */
export async function isActiveOAuthTierModel(
  admin: SupabaseClient | undefined,
  providerCode: string,
  modelId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const oauthProvider = oauthProviderForCode(providerCode);
  if (!oauthProvider || !admin) return false;
  signal?.throwIfAborted();
  let synced: SyncedOAuthCatalog;
  try {
    synced = await readCachedSyncedOAuthModels(admin, oauthProvider, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error("AI model catalog read failed");
  }
  if (synced.inactiveIds.includes(modelId)) return false;
  return resolveAllowedOAuthModels(oauthProvider, synced).some((model) => model.id === modelId);
}

/** The same switch that gates API-key tiers (loadOpenAiCompatibleBase). */
async function isProviderActive(admin: SupabaseClient | undefined, providerCode: string, signal?: AbortSignal): Promise<boolean> {
  const db = (admin ?? await serviceClient()) as unknown as SupabaseClient;
  const query = db.from("ai_providers").select("is_active").eq("provider_code", providerCode);
  const { data, error } = await (signal ? query.abortSignal(signal) : query).maybeSingle();
  if (error) throw new Error("AI provider read failed");
  return (data as { is_active?: unknown } | null)?.is_active === true;
}

const UNSUPPORTED_CODES: Record<string, string> = {
  tools_unsupported: "oauth_tools_unsupported",
  max_tokens_unsupported: "oauth_max_tokens_unsupported",
  tool_history_unsupported: "oauth_tool_history_unsupported",
  schema_unsupported: "oauth_schema_unsupported",
  response_invalid: "oauth_response_invalid",
};

async function unsupportedOutcome(response: Response, apiKey = ""): Promise<{
  error: string;
  detail?: string;
  upstreamStatus?: number;
  upstreamCode?: string;
}> {
  const body = await response.json().catch(() => null) as { error?: { code?: unknown } } | null;
  const code = typeof body?.error?.code === "string" ? body.error.code : "";
  const rawDetail = response.headers.get("x-oauth-error-detail");
  const detail = rawDetail ? redactProviderError(rawDetail, apiKey, 300) : undefined;
  const rawStatus = response.headers.get("x-oauth-upstream-status");
  const upstreamStatus = rawStatus && /^\d{3}$/.test(rawStatus) ? Number(rawStatus) : undefined;
  const upstreamCode = sanitizeErrorCode(response.headers.get("x-oauth-upstream-code"), apiKey);
  return {
    error: UNSUPPORTED_CODES[code] ?? "oauth_request_unsupported",
    ...(detail ? { detail } : {}),
    ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
    ...(upstreamCode ? { upstreamCode } : {}),
  };
}

type CredentialOutcome = { apiKey: string } | { error: string };

/**
 * Bounds the gate checks and credential resolution by the tier deadline.
 * pi-ai's refresh takes no abort signal (Codex sets no timeout at all), so the
 * refresh itself keeps running after the deadline; it keeps its lease
 * (credentials.ts LEASE_SECONDS) and its save stays fenced by the lease token.
 * Its eventual rejection is swallowed here.
 */
function withinDeadline(work: Promise<CredentialOutcome>, timeoutMs: number): Promise<CredentialOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AiOAuthError("refresh_timeout", "credential resolution outlasted the tier deadline")), timeoutMs);
  });
  work.catch(() => {});
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

async function resolveTierCredential(
  admin: SupabaseClient | undefined,
  providerCode: string,
  oauthProvider: NonNullable<ReturnType<typeof oauthProviderForCode>>,
  injected: OAuthChainDeps | undefined,
  signal?: AbortSignal,
): Promise<CredentialOutcome> {
  signal?.throwIfAborted();
  const enabled = injected?.enabled ?? (() => isAiProviderOAuthEnabled(admin as unknown as SupabaseClient, signal));
  if (!(await enabled())) return { error: "oauth_disabled" };
  signal?.throwIfAborted();
  const providerActive = injected?.providerActive ?? ((code: string) => isProviderActive(admin, code, signal));
  if (!(await providerActive(providerCode))) return { error: "oauth_provider_disabled" };
  signal?.throwIfAborted();
  const credentials = injected?.credentials ?? defaultCredentialDeps(admin as unknown as SupabaseClient);
  try {
    return await getFreshOAuthCredential(credentials, oauthProvider, signal);
  } catch (cause) {
    // Only the settings and catalogue reads above may throw out of the tier.
    return { error: cause instanceof AiOAuthError ? cause.code : "refresh_failed" };
  }
}

/**
 * One platform tier through the admin's subscription credential. Kept out of
 * ai-fallback.ts (ARCHITECTURE §40): the chain grows by a few lines, the
 * OAuth machinery stays here. Every credential or
 * provider failure becomes a code the chain records on the attempt and skips
 * past; only a settings read failure throws. timeoutMs bounds the whole
 * tier, credential refresh included.
 */
export async function callOAuthTier(
  admin: SupabaseClient | undefined,
  tier: { provider: string; model: string },
  requestBody: Record<string, unknown>,
  timeoutMs: number,
  injected?: OAuthChainDeps,
  signal?: AbortSignal,
): Promise<OAuthTierOutcome> {
  const oauthProvider = oauthProviderForCode(tier.provider);
  if (!oauthProvider) return { error: "oauth_unsupported_provider" };
  const startedAt = Date.now();
  const deadline = AbortSignal.timeout(Math.max(1, timeoutMs));
  signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  // Cap/schema/history checks require no credentials or refresh.
  const preflight = preflightPiRequest(oauthProvider, requestBody, true, injected?.requireTools);
  if (preflight) return { error: UNSUPPORTED_CODES[preflight] ?? "oauth_request_unsupported" };
  let pi = injected?.pi;
  if (!pi) {
    if (admin) {
      let synced: SyncedOAuthCatalog;
      try {
        synced = await readCachedSyncedOAuthModels(admin, oauthProvider, signal);
      } catch {
        return { error: signal.aborted ? "oauth_request_timeout" : "oauth_configuration_read_failed" };
      }
      const allowed = resolveAllowedOAuthModels(oauthProvider, synced);
      pi = defaultPiCallDeps({ allowedModels: { [oauthProvider]: allowed } });
    } else {
      pi = defaultPiCallDeps();
    }
  }
  if (!pi.getModel(oauthProvider, tier.model)) return { error: "oauth_model_unsupported" };
  let toolsEnabled = false;
  if (needsToolTransport(requestBody) || injected?.requireTools) {
    try {
      toolsEnabled = await raceSignal(injected?.toolsEnabled ? injected.toolsEnabled() : (async () => {
        const flags = await readAiTextFlags((admin ?? await serviceClient()) as unknown as SupabaseClient, signal);
        const providerFlag = oauthProvider === "anthropic" ? flags.feature_ai_oauth_tools_claude : flags.feature_ai_oauth_tools_codex;
        return flags.feature_ai_provider_oauth && flags.feature_ai_text_auth_lists && providerFlag;
      })(), signal);
    } catch { return { error: "oauth_configuration_read_failed" }; }
    if (!toolsEnabled) return { error: "oauth_tools_unsupported" };
  }

  const remainingBeforeCreds = timeoutMs - (Date.now() - startedAt);
  if (remainingBeforeCreds <= 0 || signal.aborted) return { error: "oauth_request_timeout" };
  let resolved: CredentialOutcome;
  try {
    resolved = await raceSignal(
      withinDeadline(resolveTierCredential(admin, tier.provider, oauthProvider, injected, signal), remainingBeforeCreds),
      signal,
    );
  } catch (cause) {
    if (signal.aborted) return { error: "refresh_timeout" };
    if (cause instanceof AiOAuthError) return { error: cause.code };
    throw cause; // settings or catalogue read failure
  }
  if ("error" in resolved) return resolved;

  try {
    const remainingMs = timeoutMs - (Date.now() - startedAt);
    if (remainingMs <= 0) return { error: "refresh_timeout" };
    signal?.throwIfAborted();
    const response = await callPiOAuth(pi, oauthProvider, tier.model, requestBody, resolved.apiKey, remainingMs, signal, { toolsEnabled, continuation: injected?.continuation });
    if (response.status === 422 && response.headers.get("x-oauth-local-refusal") === "1") {
      return await unsupportedOutcome(response, resolved.apiKey);
    }
    return { response };
  } catch (cause) {
    if (cause instanceof AiOAuthError) {
      return { error: cause.code, detail: redactProviderError(cause.message, resolved.apiKey, 300) };
    }
    return {
      error: "refresh_failed",
      detail: cause instanceof Error ? redactProviderError(cause.message, resolved.apiKey, 300) : undefined,
    };
  }
}
