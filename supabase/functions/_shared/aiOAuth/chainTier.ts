import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { redactProviderError, sanitizeErrorCode, USER_MODEL_ID_REGEX } from "../ai-routing-errors.ts";
import { createSettlementFetch, serviceClient, settlementServiceClient } from "../providerEndpoint.ts";
import {
  oauthProviderForCode,
  USER_OAUTH_PROVIDERS,
  type OAuthProviderId,
  type OAuthScope,
  type UserOAuthProviderId,
} from "./clients.ts";
import { AiOAuthError } from "./errors.ts";
import {
  defaultCredentialDeps,
  forceRefreshOAuthCredential,
  getFreshOAuthCredential,
  type CredentialDeps,
  type ForceRefreshResult,
} from "./credentials.ts";
import { isAiProviderOAuthEnabled, readUserAiOAuthAllowList, readUserAiOAuthFlag, type OAuthFlagAdmin } from "./flag.ts";
import { fallbackOAuthModels, readSyncedOAuthModels, resolveAllowedOAuthModels } from "./models.ts";
import { raceSignal, withDeadline } from "../deadline.ts";
import { callPiOAuth, defaultPiCallDeps, preflightPiRequest, type PiCallDeps } from "./piCall.ts";
import { needsToolTransport, type OAuthContinuation } from "./toolTranscript.ts";
import { readAiTextFlags } from "./textFlags.ts";

/** Test seam for the chain: everything below is defaulted to the real deps. */
export interface OAuthChainDeps {
  scope?: OAuthScope;
  userId?: string;
  settlementAdmin?: SupabaseClient;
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
  | {
    error: string;
    detail?: string;
    upstreamStatus?: number;
    upstreamCode?: string;
    credentialRevision?: number | null;
  };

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

function isUserOAuthProvider(provider: OAuthProviderId): provider is UserOAuthProviderId {
  return (USER_OAUTH_PROVIDERS as readonly string[]).includes(provider);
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

type CredentialOutcome = { apiKey: string; revision: number | null } | { error: string };

/**
 * Bounds async credential operations by the tier deadline.
 * pi-ai's refresh takes no abort signal (Codex sets no timeout at all), so the
 * refresh itself keeps running after the deadline; it keeps its lease
 * (credentials.ts LEASE_SECONDS) and its save stays fenced by the lease token.
 * Its eventual rejection is swallowed here.
 */
function withinDeadline<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AiOAuthError("refresh_timeout", "credential resolution outlasted the tier deadline")), timeoutMs);
  });
  work.catch(() => {});
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

async function resolveSettlementAdmin(
  admin: SupabaseClient | undefined,
  injected: OAuthChainDeps | undefined,
): Promise<SupabaseClient | undefined> {
  if (injected?.settlementAdmin) return injected.settlementAdmin;
  const envUrl = Deno.env.get("SUPABASE_URL")?.replace(/\/+$/, "");
  const envKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!envUrl || !envKey) return undefined;
  const adminUrl = (admin as { supabaseUrl?: unknown } | undefined)?.supabaseUrl;
  if (admin && (typeof adminUrl !== "string" || adminUrl.replace(/\/+$/, "") !== envUrl)) {
    return undefined;
  }
  return (await settlementServiceClient()) as unknown as SupabaseClient;
}

async function buildCredentialDeps(
  admin: SupabaseClient | undefined,
  injected: OAuthChainDeps | undefined,
  scope: OAuthScope,
): Promise<CredentialDeps> {
  if (injected?.credentials) {
    return {
      ...injected.credentials,
      ...(scope.kind === "user" && !injected.credentials.scope ? { scope } : {}),
      ...(!injected.credentials.settlementAdmin && injected.settlementAdmin
        ? { settlementAdmin: injected.settlementAdmin }
        : {}),
    };
  }
  const settlementAdmin = await resolveSettlementAdmin(admin, injected);
  const primaryAdmin = admin ?? settlementAdmin ?? ((await serviceClient()) as unknown as SupabaseClient);
  return {
    ...defaultCredentialDeps(primaryAdmin, createSettlementFetch(), settlementAdmin),
    scope,
  };
}

async function resolveTierCredential(
  admin: SupabaseClient | undefined,
  providerCode: string,
  oauthProvider: NonNullable<ReturnType<typeof oauthProviderForCode>>,
  scope: OAuthScope,
  injected: OAuthChainDeps | undefined,
  signal?: AbortSignal,
): Promise<CredentialOutcome> {
  signal?.throwIfAborted();
  if (scope.kind === "user") {
    const db = (injected?.enabled && injected?.providerActive && injected?.credentials)
      ? undefined
      : (admin ?? await serviceClient() as unknown as SupabaseClient);
    const enabled = injected?.enabled ?? (() => readUserAiOAuthFlag(db as unknown as OAuthFlagAdmin, scope.userId, signal));
    if (!(await enabled())) return { error: "oauth_disabled" };
    signal?.throwIfAborted();
    if (injected?.providerActive) {
      if (!(await injected.providerActive(providerCode))) return { error: "oauth_provider_disabled" };
    } else {
      const allowList = await readUserAiOAuthAllowList(db as unknown as OAuthFlagAdmin, signal);
      if (!allowList.includes(oauthProvider as UserOAuthProviderId)) {
        return { error: "oauth_provider_disabled" };
      }
    }
    signal?.throwIfAborted();
    const credentials = await buildCredentialDeps(db, injected, scope);
    try {
      return await getFreshOAuthCredential(credentials, oauthProvider, signal);
    } catch (cause) {
      return { error: cause instanceof AiOAuthError ? cause.code : "refresh_failed" };
    }
  }

  const enabled = injected?.enabled ?? (() => isAiProviderOAuthEnabled(admin as unknown as SupabaseClient, signal));
  if (!(await enabled())) return { error: "oauth_disabled" };
  signal?.throwIfAborted();
  const providerActive = injected?.providerActive ?? ((code: string) => isProviderActive(admin, code, signal));
  if (!(await providerActive(providerCode))) return { error: "oauth_provider_disabled" };
  signal?.throwIfAborted();
  const credentials = await buildCredentialDeps(admin, injected, scope);
  try {
    return await getFreshOAuthCredential(credentials, oauthProvider, signal);
  } catch (cause) {
    // Only the settings and catalogue reads above may throw out of the tier.
    return { error: cause instanceof AiOAuthError ? cause.code : "refresh_failed" };
  }
}

async function extractUserRejectionOrRefusal(
  response: Response,
  apiKey: string,
): Promise<
  | { kind: "rejected"; status: 401 | 403 }
  | { kind: "refusal"; outcome: Awaited<ReturnType<typeof unsupportedOutcome>> }
  | null
> {
  if (response.status === 401 || response.status === 403) {
    return { kind: "rejected", status: response.status };
  }
  if (response.status === 422 && response.headers.get("x-oauth-local-refusal") === "1") {
    const outcome = await unsupportedOutcome(response, apiKey);
    if (outcome.upstreamStatus === 401 || outcome.upstreamStatus === 403) {
      return { kind: "rejected", status: outcome.upstreamStatus };
    }
    return { kind: "refusal", outcome };
  }
  return null;
}

/**
 * One OAuth tier through either the platform admin's subscription credential or
 * a user's own OAuth connection (when `injected.scope.kind === "user"`). Kept
 * out of ai-fallback.ts (ARCHITECTURE §40). Every credential or provider failure
 * becomes a code the chain records on the attempt and skips past; only a
 * settings read failure throws. timeoutMs bounds the whole tier, credential
 * refresh included.
 */
export async function callOAuthTier(
  admin: SupabaseClient | undefined,
  tier: { provider: string; model: string },
  requestBody: Record<string, unknown>,
  timeoutMs: number,
  injected?: OAuthChainDeps,
  signal?: AbortSignal,
): Promise<OAuthTierOutcome> {
  const scope: OAuthScope = injected?.scope ?? { kind: "platform" };
  const oauthProvider = oauthProviderForCode(tier.provider);
  if (!oauthProvider || (scope.kind === "user" && !isUserOAuthProvider(oauthProvider))) {
    return { error: "oauth_unsupported_provider" };
  }

  // P0-2: User-scope native OAuth and text-only coding-plan providers never
  // execute tool-bearing requests in v1; refuse before any credential fetch or I/O.
  if (scope.kind === "user" && (needsToolTransport(requestBody) || injected?.requireTools)) {
    return { error: "oauth_tools_unsupported" };
  }

  const startedAt = Date.now();
  const deadline = AbortSignal.timeout(Math.max(1, timeoutMs));
  signal = signal ? AbortSignal.any([signal, deadline]) : deadline;

  // Plan v2 §3.2: User openai-codex drops output caps instead of refusing
  // max_tokens_unsupported (platform Codex continues to refuse).
  let effectiveBody = requestBody;
  if (
    scope.kind === "user" &&
    oauthProvider === "openai-codex" &&
    (requestBody.max_tokens !== undefined || requestBody.max_completion_tokens !== undefined)
  ) {
    const { max_tokens: _m1, max_completion_tokens: _m2, ...rest } = requestBody;
    effectiveBody = rest;
  }

  if (scope.kind === "user" && !USER_MODEL_ID_REGEX.test(tier.model)) {
    return { error: "oauth_model_unsupported" };
  }

  // Cap/schema/history checks require no credentials or refresh.
  const preflight = preflightPiRequest(oauthProvider, effectiveBody, true, injected?.requireTools);
  if (preflight) return { error: UNSUPPORTED_CODES[preflight] ?? "oauth_request_unsupported" };

  let pi = injected?.pi;
  if (!pi) {
    if (scope.kind === "user") {
      pi = defaultPiCallDeps({
        allowedModels: { [oauthProvider]: [...fallbackOAuthModels(oauthProvider), tier.model] },
      });
    } else if (admin) {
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
  if (needsToolTransport(effectiveBody) || injected?.requireTools) {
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
      withinDeadline(resolveTierCredential(admin, tier.provider, oauthProvider, scope, injected, signal), remainingBeforeCreds),
      signal,
    );
  } catch (cause) {
    if (signal.aborted) return { error: "refresh_timeout" };
    if (cause instanceof AiOAuthError) return { error: cause.code };
    throw cause; // settings or catalogue read failure
  }
  if ("error" in resolved) return resolved;

  let currentApiKey = resolved.apiKey;
  let sentRevision = resolved.revision ?? null;

  try {
    const remainingMs = timeoutMs - (Date.now() - startedAt);
    if (remainingMs <= 0) return { error: "refresh_timeout" };
    signal?.throwIfAborted();
    const response = await callPiOAuth(
      pi,
      oauthProvider,
      tier.model,
      effectiveBody,
      currentApiKey,
      remainingMs,
      signal,
      { toolsEnabled, continuation: injected?.continuation, scope: scope.kind },
    );

    if (scope.kind === "platform") {
      if (response.status === 422 && response.headers.get("x-oauth-local-refusal") === "1") {
        return await unsupportedOutcome(response, currentApiKey);
      }
      return { response };
    }

    const rejection = await extractUserRejectionOrRefusal(response, currentApiKey);
    if (!rejection) return { response };
    if (rejection.kind === "refusal") return rejection.outcome;

    // Upstream 401/403 in user scope: try a single force-refresh & retry when
    // we have a tracked revision and no tool calls/side effects occurred.
    if (sentRevision === null) {
      return {
        error: "oauth_credential_rejected",
        upstreamStatus: rejection.status,
        credentialRevision: null,
      };
    }

    const remainingBeforeRefresh = timeoutMs - (Date.now() - startedAt);
    if (remainingBeforeRefresh <= 0 || signal.aborted) return { error: "refresh_timeout" };
    const credentials = await buildCredentialDeps(admin, injected, scope);
    let refreshResult: ForceRefreshResult;
    try {
      refreshResult = await raceSignal(
        withinDeadline(forceRefreshOAuthCredential(credentials, oauthProvider, sentRevision, signal), remainingBeforeRefresh),
        signal,
      );
    } catch (cause) {
      if (signal.aborted) return { error: "refresh_timeout" };
      if (cause instanceof AiOAuthError) {
        return { error: cause.code, detail: redactProviderError(cause.message, currentApiKey, 300) };
      }
      throw cause;
    }

    if (!refreshResult.refreshed) {
      return {
        error: "oauth_credential_rejected",
        upstreamStatus: rejection.status,
        credentialRevision: sentRevision,
      };
    }

    sentRevision = refreshResult.revision ?? sentRevision;
    currentApiKey = refreshResult.apiKey;

    const remainingForRetry = timeoutMs - (Date.now() - startedAt);
    if (remainingForRetry <= 0 || signal.aborted) return { error: "refresh_timeout" };
    const retryResponse = await callPiOAuth(
      pi,
      oauthProvider,
      tier.model,
      effectiveBody,
      currentApiKey,
      remainingForRetry,
      signal,
      { toolsEnabled, continuation: injected?.continuation, scope: scope.kind },
    );

    const retryRejection = await extractUserRejectionOrRefusal(retryResponse, currentApiKey);
    if (!retryRejection) return { response: retryResponse };
    if (retryRejection.kind === "refusal") return retryRejection.outcome;
    return {
      error: "oauth_credential_rejected",
      upstreamStatus: retryRejection.status,
      credentialRevision: sentRevision,
    };
  } catch (cause) {
    if (cause instanceof AiOAuthError) {
      return { error: cause.code, detail: redactProviderError(cause.message, currentApiKey, 300) };
    }
    return {
      error: "refresh_failed",
      detail: cause instanceof Error ? redactProviderError(cause.message, currentApiKey, 300) : undefined,
    };
  }
}
