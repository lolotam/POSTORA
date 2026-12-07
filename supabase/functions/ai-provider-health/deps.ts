import { getValidAccessToken, HiggsfieldAuthError } from "../_shared/higgsfield-oauth.ts";
import { HiggsfieldMcpClient } from "../_shared/higgsfield-mcp.ts";
import { syncHiggsfieldCatalog } from "../higgsfield-oauth/syncCatalog.ts";
import { AiOAuthError } from "../_shared/aiOAuth/errors.ts";
// The real ports of the provider health run: the database, the providers, the
// catalogue sync and the admin alert channel.
//
// WHY the ports live behind a seam
// The runner holds the rules (what to test, what to sync, what a failure is) and this
// file holds the wiring (which table, which endpoint, which mail provider). The
// runner's tests need no network and no database; this file is the only place that
// knows both.

import { type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getModel, getModels } from "npm:@mariozechner/pi-ai@0.73.1";
import { loadProbeTarget, probeProvider } from "../_shared/aiProviderTest.ts";
import { OAuthProbeError } from "../_shared/providerErrors.ts";
import { resolveProviderKey, STANDALONE_SERVICE_ENV } from "../_shared/providerKeys.ts";
import { ProviderReadError, ProviderConfigurationError, type RowReader } from "../_shared/providerEndpoint.ts";
import { AiOAuthStorageError } from "../_shared/aiOAuth/errors.ts";
import { mapIdOnlyChatCatalog, type MappedCatalog } from "../_shared/modelCatalogSync.ts";
import { runCatalogSync, SYNCABLE_PROVIDERS } from "../_shared/modelCatalogSyncRun.ts";
import { defaultCredentialDeps, getFreshOAuthCredential } from "../_shared/aiOAuth/credentials.ts";
import { ALL_OAUTH_PROVIDERS, type OAuthProviderId } from "../_shared/aiOAuth/clients.ts";
import {
  fallbackOAuthModels,
  listLiveOAuthModels,
  readSyncedOAuthModelRows,
  readSyncedOAuthModels,
  toMappedOAuthCatalog,
  type ListedOAuthModel,
  type SyncedOAuthModelRows,
} from "../_shared/aiOAuth/models.ts";
import { callPiOAuth, defaultPiCallDeps } from "../_shared/aiOAuth/piCall.ts";
import { alertRowsToDegraded, sendDegradedProviderAlert } from "../_shared/aiProviderAlert.ts";
import { verifyCronOrAdmin } from "../_shared/cron-auth.ts";
import {
  HEALTH_TARGET_TIMEOUT_MS,
  boundedFetch,
  withSignal,
  type DegradedProvider,
  type HealthResult,
  type HealthTarget,
} from "../_shared/aiProviderHealth.ts";
import { sendClaimedAlerts, runHealthChunk, type HealthRunPorts } from "./run.ts";
import type { HealthHandlerPorts } from "./handler.ts";

import { createAdminMailer } from "./mailer.ts";

type Admin = SupabaseClient;

/** Postora subscription logins. */
const OAUTH_PROVIDERS: readonly OAuthProviderId[] = ALL_OAUTH_PROVIDERS;

function isOAuthProviderId(value: string): value is OAuthProviderId {
  return (OAUTH_PROVIDERS as readonly string[]).includes(value);
}

/**
 * The providers' display names, in one query. A run touches a handful of
 * providers, and one query per provider is one round trip per provider.
 */
async function providerNames(admin: Admin, codes: string[], options: { signal?: AbortSignal; activeOnly?: boolean } = {}): Promise<Map<string, string>> {
  const unique = [...new Set(codes.filter(Boolean))];
  const names = new Map<string, string>();
  if (!unique.length) return names;
  const { data, error } = await admin
    .from("ai_providers")
    .select("provider_code, name, is_active")
    .in("provider_code", unique).abortSignal(options.signal ?? AbortSignal.timeout(5_000));
  if (error) throw new Error("AI provider read failed");
  for (const row of (data ?? []) as Array<Record<string, unknown>>) {
    const code = String(row.provider_code ?? "");
    if (!code || options.activeOnly && row.is_active !== true) continue;
    names.set(code, String(row.name ?? code));
  }
  return names;
}

/** Cancels the credential/configuration reads through PostgREST, not only the wait. */
function signalReader(admin: Admin, signal: AbortSignal): RowReader {
  return { from: (table) => ({ select: (columns) => ({ eq: (column, value) => ({
    maybeSingle: () => admin.from(table).select(columns).eq(column, value).abortSignal(signal).maybeSingle(),
  }) }) }) };
}

/**
 * The ports the runner uses, wired to the service role.
 *
 * The service role is the only writer of ai_models, ai_provider_health and the alert
 * claim: the browser never writes them.
 */
/** Sub-deadline for live OAuth `/models` discovery so a stall leaves budget for the inference probe. */
export const OAUTH_MODEL_DISCOVERY_TIMEOUT_MS = 3_000;
/** Sub-deadline for preflight OAuth cache checks so a stalled DB read cannot starve live discovery. */
export const OAUTH_CACHE_PREFLIGHT_TIMEOUT_MS = 1_500;

type OAuthModelRegistry = (provider: OAuthProviderId) => unknown[];
const oauthModelRegistry: OAuthModelRegistry = provider => fallbackOAuthModels(provider);

export interface HealthRunPortOptions {
  discoveryTimeoutMs?: number;
}

export function createHealthRunPorts(
  admin: Admin,
  leaseHolder?: string,
  registry: OAuthModelRegistry = oauthModelRegistry,
  options: HealthRunPortOptions = {},
): HealthRunPorts {
  let higgsfieldClient: HiggsfieldMcpClient | undefined;
  const discoveryResults = new Map<
    OAuthProviderId,
    { models: ListedOAuthModel[]; source: "live" | "fallback"; error: string | null; partial?: boolean; incomplete?: boolean }
  >();
  const preflightCachedRows = new Map<
    OAuthProviderId,
    SyncedOAuthModelRows | "timed_out" | "failed"
  >();
  const apiKeyByProvider = new Map<OAuthProviderId, string>();
  const discoveryTimeoutMs = Math.max(
    1,
    Math.min(options.discoveryTimeoutMs ?? OAUTH_MODEL_DISCOVERY_TIMEOUT_MS, HEALTH_TARGET_TIMEOUT_MS),
  );
  const preflightTimeoutMs = Math.min(OAUTH_CACHE_PREFLIGHT_TIMEOUT_MS, discoveryTimeoutMs);

  async function readBoundedCachedModels(
    oauthProvider: OAuthProviderId,
    signal: AbortSignal,
  ): Promise<SyncedOAuthModelRows | null> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException("Model cache read timed out", "TimeoutError")),
      preflightTimeoutMs,
    );
    const boundedSignal = AbortSignal.any([signal, controller.signal]);
    try {
      const cached = await withSignal(
        readSyncedOAuthModelRows(admin as never, oauthProvider, boundedSignal),
        boundedSignal,
      );
      signal.throwIfAborted();
      preflightCachedRows.set(oauthProvider, cached);
      return cached;
    } catch (error) {
      if (signal.aborted) throw error;
      if (controller.signal.aborted) {
        // Only the internal bound may be remembered as "timed out"; an outer
        // cancellation is not a statement about this provider's catalogue.
        preflightCachedRows.set(oauthProvider, "timed_out");
        return null;
      }
      preflightCachedRows.set(oauthProvider, "failed");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function resolveProbeCachedModels(
    oauthProvider: OAuthProviderId,
    signal: AbortSignal,
  ): Promise<SyncedOAuthModelRows> {
    const preflight = preflightCachedRows.get(oauthProvider);
    if (preflight === "timed_out" || preflight === "failed") {
      throw new ProviderReadError("OAuth model catalog read failed");
    }
    if (preflight !== undefined) return preflight;
    let cached: SyncedOAuthModelRows | null;
    try {
      cached = await readBoundedCachedModels(oauthProvider, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      throw new ProviderReadError("OAuth model catalog read failed");
    }
    if (cached === null) {
      throw new ProviderReadError("OAuth model catalog read failed");
    }
    return cached;
  }

  async function discoverOAuthModels(
    oauthProvider: OAuthProviderId,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<{ models: ListedOAuthModel[]; source: "live" | "fallback"; error: string | null; partial?: boolean; incomplete?: boolean }> {
    const existing = discoveryResults.get(oauthProvider);
    if (existing) return existing;

    const fallbackModels = fallbackOAuthModels(oauthProvider);
    let preflight = preflightCachedRows.get(oauthProvider);
    if (preflight === undefined) {
      try {
        const cached = await readBoundedCachedModels(oauthProvider, signal);
        preflight = cached ?? "timed_out";
      } catch (error) {
        if (signal.aborted) throw error;
        // Transient/slow cache read must not block live `/models` discovery.
        preflight = "failed";
      }
    }
    const useDiscoverySubTimeout =
      preflight !== "timed_out" &&
      preflight !== "failed" &&
      (preflight.models.length > 0 || (!preflight.hasRows && fallbackModels.length > 0));

    // Apply the sub-timeout only when preflight succeeded and active cached or unsynced
    // curated fallback models exist, so a slow `/models` response for providers without
    // active models (or with all rows sync_deactivated) can finish within the outer deadline.
    const discoveryController = useDiscoverySubTimeout ? new AbortController() : undefined;
    const timer = discoveryController
      ? setTimeout(
        () => discoveryController.abort(new DOMException("Model discovery timed out", "TimeoutError")),
        discoveryTimeoutMs,
      )
      : undefined;
    const discoverySignal = discoveryController
      ? AbortSignal.any([signal, discoveryController.signal])
      : signal;
    try {
      const discoveryWork = listLiveOAuthModels(
        oauthProvider,
        apiKey,
        boundedFetch(discoverySignal),
        { signal: discoverySignal },
      );
      discoveryWork.catch(() => {});
      const live = await withSignal(discoveryWork, discoverySignal);
      discoveryResults.set(oauthProvider, live);
      return live;
    } catch (error) {
      if (signal.aborted) throw error;
      const fallbackResult = {
        models: fallbackModels,
        source: "fallback" as const,
        error: "Model discovery timed out",
      };
      discoveryResults.set(oauthProvider, fallbackResult);
      return fallbackResult;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  const mailer = createAdminMailer(admin);

  return {
    async listApiKeyProviders(signal) {
      const { data, error } = await admin
        .from("ai_providers")
        .select("provider_code, name, is_active").abortSignal(signal);
      if (error) throw new Error("AI provider read failed");
      const rows = data ?? [];
      const providers = rows.filter((row) => row.is_active === true).map((row) => ({
        provider_code: String((row as { provider_code?: unknown }).provider_code ?? ""),
        name: String((row as { name?: unknown }).name ?? ""),
      }));
      // Preserve an explicit disabled row. Missing standalone services are supported
      // by the same saved-key/environment fallback as the individual Test action.
      for (const code of Object.keys(STANDALONE_SERVICE_ENV)) {
        if (!rows.some((row) => row.provider_code === code)) {
          providers.push({ provider_code: code, name: code === "firecrawl" ? "Firecrawl" : "Apify" });
        }
      }
      return providers;
    },

    async listOAuthConnections(signal) {
      const { data: flag, error: flagError } = await admin.from("system_settings").select("value")
        .eq("key", "feature_ai_provider_oauth").abortSignal(signal).maybeSingle();
      if (flagError) throw new ProviderReadError("Subscription enable setting could not be read");
      const { data, error } = flag?.value === true ? await admin
        .from("ai_provider_oauth_connections")
        .select("oauth_provider, provider_code, status").abortSignal(signal) : { data: [], error: null };
      if (error) throw new Error("OAuth connection read failed");
      const rows = (data ?? []) as Array<{ oauth_provider?: unknown; provider_code?: unknown; status?: unknown }>;
      const { data: platform, error: platformError } = await admin.from("provider_api_keys")
        .select("access_token, refresh_token").eq("provider_code", "higgsfield").abortSignal(signal);
      if (platformError) throw new ProviderReadError("Higgsfield connection read failed");
      if (platform?.some((row) => row.access_token || row.refresh_token)) {
        rows.push({ oauth_provider: "higgsfield", provider_code: "higgsfield", status: "connected" });
      }
      const names = await providerNames(
        admin,
        rows.map((row) => String(row.provider_code ?? "")), { signal, activeOnly: true },
      );
      return rows
        .filter((row) => (row.oauth_provider === "higgsfield" || isOAuthProviderId(String(row.oauth_provider ?? ""))) && names.has(String(row.provider_code ?? "")))
        .map((row) => ({
          oauth_provider: String(row.oauth_provider),
          provider_code: String(row.provider_code ?? ""),
          name: names.get(String(row.provider_code ?? "")) ?? String(row.provider_code ?? ""),
          status: String(row.status ?? "connected"),
        }));
    },

    async resolveApiKey(providerCode: string, signal: AbortSignal): Promise<string | null> {
      return resolveProviderKey(signalReader(admin, signal), providerCode);
    },

    async listRecordedTargets(runId: string, signal: AbortSignal) {
      const { data, error } = await admin
        .from("ai_provider_health_completions")
        .select("provider_code, auth_method")
        .eq("run_id", runId).abortSignal(signal);
      // A failed read throws: it must not look like "no target was recorded",
      // because that would probe and sync every provider a second time.
      if (error) throw new Error("provider health read failed");
      return (data ?? []).map((row) => ({
        provider_code: String((row as { provider_code?: unknown }).provider_code ?? ""),
        auth_method: String((row as { auth_method?: unknown }).auth_method ?? ""),
      }));
    },

    async probeApiKey(target: HealthTarget, key: string, signal: AbortSignal): Promise<void> {
      const provider = await loadProbeTarget(admin as unknown as RowReader, target.provider_code, signal);
      if (!provider) throw new ProviderConfigurationError("The provider is no longer configured");
      // The probe's own fetch is bounded by the target's signal, so a target that
      // runs out of time stops working instead of being abandoned.
      await probeProvider(admin, provider, key, HEALTH_TARGET_TIMEOUT_MS, boundedFetch(signal), signal);
    },

    async probeOAuth(target: HealthTarget, signal: AbortSignal): Promise<void> {
      const oauthProvider = target.oauth_provider;
      if (oauthProvider === "higgsfield") {
        let storageFailed = false;
        const storedResult = async <T extends { error: unknown }>(query: PromiseLike<T>): Promise<T> => {
          try {
            const result = await query;
            if (result.error) throw new Error("Storage operation failed");
            return result;
          } catch {
            storageFailed = true;
            throw new ProviderReadError("Higgsfield credential storage failed");
          }
        };
        try {
          // The existing platform OAuth helper owns refresh semantics. Bind its
          // reads to this target. A rotated-token save has its own bounded deadline.
          const platformDb = { from: (table: string) => ({
            select: (columns: string) => {
              let query = admin.from(table).select(columns).abortSignal(signal);
              const reader = {
                eq: (column: string, value: string) => { query = query.eq(column, value); return reader; },
                maybeSingle: () => storedResult(query.maybeSingle()),
              };
              return reader;
            },
            insert: (row: Record<string, unknown>) => storedResult(admin.from(table).insert(row).abortSignal(signal)),
            upsert: (row: Record<string, unknown>, options?: { onConflict: string }) =>
              storedResult(admin.from(table).upsert(row, options).abortSignal(AbortSignal.timeout(5_000))),
          }) };
          const token = await withSignal(getValidAccessToken(platformDb), signal);
          const client = HiggsfieldMcpClient.fromCredential({ accessToken: token, source: "platform",
            refresh: () => getValidAccessToken(platformDb) }, platformDb)
            .withDeadline(Date.now() + HEALTH_TARGET_TIMEOUT_MS);
          await withSignal(client.callTool("models_explore", { action: "list", type: "image", limit: 1 }), signal);
          higgsfieldClient = client;
        } catch (error) {
          // The legacy refresh helper wraps persistence failures as auth errors;
          // retain local storage identity at this adapter boundary.
          if (storageFailed) throw new ProviderReadError("Higgsfield credential storage failed");
          if (error instanceof HiggsfieldAuthError) {
            throw new AiOAuthError(error.code === "HIGGSFIELD_NOT_CONNECTED" ? "not_connected" : "reauth_required");
          }
          throw error;
        }
        return;
      }
      if (!oauthProvider || !isOAuthProviderId(oauthProvider)) {
        throw new ProviderConfigurationError("The subscription provider is not configured");
      }
      const customRegistry = registry !== oauthModelRegistry;
      const credentials = defaultCredentialDeps(admin as never);
      const { apiKey } = await withSignal(
        getFreshOAuthCredential(credentials, oauthProvider, signal).catch((error: unknown) => {
          if (error instanceof AiOAuthStorageError) throw new ProviderReadError("OAuth credential storage failed");
          throw error;
        }),
        signal,
      );
      apiKeyByProvider.set(oauthProvider, apiKey);

      let modelId: string;
      let allowedForProbe: ListedOAuthModel[] = [];
      let enforceAllowlist = false;
      if (customRegistry) {
        modelId = firstOAuthModel(oauthProvider, registry);
      } else {
        // Run the required catalogue read before `/models` discovery so a failed
        // or timed-out DB preflight fails fast without waiting on upstream I/O.
        const cached = await resolveProbeCachedModels(oauthProvider, signal);
        const live = await discoverOAuthModels(oauthProvider, apiKey, signal);
        ({ modelId, allowedForProbe, enforceAllowlist } = selectOAuthProbeModel(
          oauthProvider,
          live,
          cached,
          registry,
        ));
      }

      const piDeps = customRegistry
        ? {
          ...defaultPiCallDeps(),
          getModel: (p: string, m: string) => {
            try {
              return getModel(p as never, m as never);
            } catch {
              return undefined;
            }
          },
        }
        // An explicit allowlist is an eligibility decision, so it is passed whenever
        // live/partial/cached models or persisted deactivated rows exist (`[]`).
        : enforceAllowlist
        ? defaultPiCallDeps({ allowedModels: { [oauthProvider]: allowedForProbe } })
        : defaultPiCallDeps();
      const response = await withSignal(
        callPiOAuth(
          piDeps,
          oauthProvider,
          modelId,
          { messages: [{ role: "user", content: "Reply with OK" }] },
          apiKey,
          20_000,
          signal,
        ),
        signal,
      );
      if (response.status === 424) throw new ProviderConfigurationError("The subscription probe model is unavailable");
      if (!response.ok) {
        // The upstream body can quote the request, so it is never stored: the
        // reason is a fixed sentence with the status code and nothing else.
        throw new OAuthProbeError(response.status);
      }
    },

    async syncApiKeyCatalogue(providerCode: string, signal: AbortSignal) {
      // Every configured provider is probed, even when it has no catalogue API.
      if (!(SYNCABLE_PROVIDERS as readonly string[]).includes(providerCode)) {
        return { added: null, updated: null, deactivated: null };
      }
      const report = await runCatalogSync(admin as never, providerCode, boundedFetch(signal), {
        authMethod: "api_key", signal, leaseHolder,
      });
      return { added: report.added, updated: report.updated, deactivated: report.deactivated };
    },

    async syncOAuthCatalogue(target: HealthTarget, signal: AbortSignal) {
      const oauthProvider = target.oauth_provider;
      if (oauthProvider === "higgsfield") {
        if (!higgsfieldClient) throw new ProviderReadError("Higgsfield probe session is unavailable");
        const client = higgsfieldClient;
        const report = await syncHiggsfieldCatalog(admin,
          (capability) => client.callTool("models_explore", { action: "list", type: capability, limit: 100 }),
          { leaseHolder, signal });
        return { added: report.added, updated: report.updated, deactivated: report.deactivated };
      }
      if (!oauthProvider || !isOAuthProviderId(oauthProvider)) {
        throw new ProviderConfigurationError("The subscription provider is not configured");
      }

      let catalogue: MappedCatalog;
      if (registry !== oauthModelRegistry) {
        catalogue = {
          ...mapIdOnlyChatCatalog(piModels(oauthProvider, registry)),
          managedCapabilities: ["chat"],
        };
      } else {
        let apiKey = apiKeyByProvider.get(oauthProvider);
        if (!apiKey) {
          apiKey = (await withSignal(getFreshOAuthCredential(defaultCredentialDeps(admin as never), oauthProvider, signal), signal)).apiKey;
        }
        const live = await discoverOAuthModels(oauthProvider, apiKey, signal);
        let models: ListedOAuthModel[];
        // A catalogue that could only be read in part is synced additively: it
        // adds and refreshes the models it names and retires none, because a
        // model missing from a partly read catalogue is not evidence that the
        // provider dropped it.
        let addOnly = false;
        if (live.source === "live" && live.partial !== true && live.models.length > 0) {
          models = live.models;
          addOnly = live.incomplete === true;
        } else if (live.incomplete === true && live.models.length > 0) {
          // A partly read catalogue is synced additively: the models it names
          // are added and refreshed, and nothing is retired.
          models = live.models;
          addOnly = true;
        } else if (live.source !== "live" && live.error !== null) {
          // Do not persist fallback models or write a sync stamp when discovery failed
          // (timeout/auth/outage), even on an unsynced first run.
          return { added: null, updated: null, deactivated: null };
        } else {
          let cached: { models: ListedOAuthModel[]; syncedAt: string | null; hasRows: boolean };
          try {
            cached = await readSyncedOAuthModels(admin as never, oauthProvider, signal);
          } catch {
            throw new ProviderReadError("OAuth model catalog read failed");
          }
          if (cached.hasRows || cached.models.length > 0 || cached.syncedAt !== null) {
            // Never overwrite an existing synced catalogue with a fallback list.
            return { added: 0, updated: 0, deactivated: 0 };
          }
          models = live.models.length > 0 ? live.models : fallbackOAuthModels(oauthProvider);
        }
        if (models.length === 0) {
          throw new ProviderConfigurationError("No subscription models could be listed");
        }
        catalogue = toMappedOAuthCatalog(models, { addOnly });
      }

      const report = await runCatalogSync(admin as never, target.provider_code, boundedFetch(signal), {
        authMethod: "oauth", signal, leaseHolder,
        catalogue,
      });
      return { added: report.added, updated: report.updated, deactivated: report.deactivated };
    },

    async recordResult(result, runId, signal) {
      const { error } = await admin.rpc("record_ai_provider_health", {
        p_provider_code: result.provider_code,
        p_auth_method: result.auth_method,
        p_status: result.status,
        p_reason: result.reason,
        // A null count means "there was no count", not "zero models changed". A
        // failed sync that wrote a zero would read as a successful no-op.
        p_models_added: result.models_added,
        p_models_updated: result.models_updated,
        p_models_deactivated: result.models_deactivated,
        p_latency_ms: result.latency_ms ?? 0,
        p_run_id: runId,
        p_holder: leaseHolder,
      }).abortSignal(signal);
      if (error) throw new Error("provider health write failed");
    },

    async claimAlerts(claimToken: string, signal: AbortSignal) {
      const { data, error } = await admin.rpc("claim_ai_provider_health_notifications", {
        p_claim_token: claimToken, p_limit: 1,
      }).abortSignal(signal);
      if (error) throw new Error("provider health claim failed");
      const degraded = alertRowsToDegraded((data ?? []) as Array<Record<string, unknown>>);
      return degraded;
    },

    async sendAlert(provider, signal) {
      await sendDegradedProviderAlert(mailer, provider, signal);
    },

    async markAlertNotified(claimToken: string, provider: DegradedProvider, signal: AbortSignal) {
      const { error } = await admin.rpc("mark_ai_provider_health_notified", {
        p_claim_token: claimToken,
        p_provider_code: provider.provider_code,
        p_auth_method: provider.auth_method,
        p_alert_id: provider.alert_id,
      }).abortSignal(signal);
      if (error) throw new Error("provider health notification close failed");
    },

    now: () => new Date(),
  };
}

/** pi-ai's model list for one OAuth provider. */
function piModels(oauthProvider: OAuthProviderId, registry: OAuthModelRegistry): unknown[] {
  try {
    return registry(oauthProvider);
  } catch {
    throw new ProviderConfigurationError("The subscription model registry could not be read");
  }
}

/** The model the OAuth probe calls. pi-ai's list is the authority on what a subscription can run. */
function firstOAuthModel(oauthProvider: OAuthProviderId, registry: OAuthModelRegistry): string {
  const models = piModels(oauthProvider, registry) as Array<{ id?: unknown }>;
  const id = models.map((m) => String(m.id ?? "")).find((value) => value.length > 0);
  if (!id) throw new ProviderConfigurationError("No subscription probe model is available");
  return id;
}

/**
 * Selects the probe model and allowlist after a successful `ai_models` read.
 * Never overrides admin-deactivated rows and only falls back to curated defaults
 * when `!cached.hasRows`.
 */
function selectOAuthProbeModel(
  oauthProvider: OAuthProviderId,
  live: { models: ListedOAuthModel[]; source: "live" | "fallback"; partial?: boolean },
  cached: SyncedOAuthModelRows,
  registry: OAuthModelRegistry,
): { modelId: string; allowedForProbe: ListedOAuthModel[]; enforceAllowlist: boolean } {
  // Full live discovery excludes only admin-disabled rows so restored
  // sync_deactivated models can probe and reactivate in sync; partial discovery
  // carries an error and skips sync writes, so it must exclude all inactiveIds.
  const inactiveSet = new Set(cached.inactiveIds);
  const excludedIds = live.source === "live" && live.partial !== true
    ? new Set(cached.adminDisabledIds)
    : inactiveSet;
  const filteredLive = (live.source === "live" || live.partial === true)
    ? live.models.filter((m) => !excludedIds.has(m.id))
    : [];
  // Prefer ordinary active/live models before falling back to sync_deactivated
  // recovery candidates so a healthy provider probes its active catalogue first.
  const liveCandidates = [
    ...filteredLive.filter((m) => !inactiveSet.has(m.id)),
    ...filteredLive.filter((m) => inactiveSet.has(m.id)),
  ];
  if (liveCandidates.length > 0) {
    return { modelId: liveCandidates[0].id, allowedForProbe: liveCandidates, enforceAllowlist: true };
  }
  if (cached.models.length > 0) {
    return { modelId: cached.models[0].id, allowedForProbe: cached.models, enforceAllowlist: true };
  }
  const curatedFallback = fallbackOAuthModels(oauthProvider);
  if (!cached.hasRows && curatedFallback.length > 0) {
    return { modelId: curatedFallback[0].id, allowedForProbe: curatedFallback, enforceAllowlist: true };
  }
  if (cached.hasRows) {
    // Every persisted row was deactivated by the admin: enforce `[]` so
    // bundled/curated models are refused locally (424) with zero upstream I/O.
    return {
      modelId: cached.inactiveIds[0] ?? firstOAuthModel(oauthProvider, registry),
      allowedForProbe: [],
      enforceAllowlist: true,
    };
  }
  return {
    modelId: firstOAuthModel(oauthProvider, registry),
    allowedForProbe: [],
    enforceAllowlist: false,
  };
}

/**
 * The ports the request handler uses: the runner, the stored results, the shared
 * lease and the authorization.
 */
export async function createHealthHandlerPorts(adminOverride?: Admin): Promise<HealthHandlerPorts> {
  const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2");
  const admin = adminOverride ?? createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  ) as unknown as SupabaseClient;
  const runPorts = createHealthRunPorts(admin);

  return {
    async runChunk(chunk: number, runId: string, holder: string, deadlineMs: number) {
      return runHealthChunk(createHealthRunPorts(admin, holder), { runId, chunk, deadlineMs });
    },

    async deliverAlerts(budgetMs: number) {
      await sendClaimedAlerts(runPorts, crypto.randomUUID(), budgetMs);
    },

    async readResults(): Promise<HealthResult[]> {
      const signal = AbortSignal.timeout(8_000);
      const providers = await runPorts.listApiKeyProviders(signal);
      const connections = await runPorts.listOAuthConnections(signal);
      const targets = new Set(connections.map((c) => `${c.provider_code}:oauth`));
      for (const provider of providers) {
        if (await runPorts.resolveApiKey(provider.provider_code, signal)) targets.add(`${provider.provider_code}:api_key`);
      }
      const { data, error } = await admin
        .from("ai_provider_health")
        .select("provider_code, auth_method, status, reason, models_added, models_updated, models_deactivated, latency_ms, checked_at")
        .order("provider_code").abortSignal(signal);
      if (error) throw new Error("provider health read failed");
      const rows = ((data ?? []) as Array<Record<string, unknown>>).filter((row) => targets.has(`${row.provider_code}:${row.auth_method}`));
      // One query for the names of every row, not one query per row.
      const names = await providerNames(
        admin,
        rows.map((row) => String(row.provider_code ?? "")), { signal },
      );
      return rows.map((row) => {
        const code = String(row.provider_code ?? "");
        return {
          provider_code: code,
          auth_method: row.auth_method === "oauth" ? "oauth" : "api_key",
          display_name: names.get(code) ?? code,
          status: row.status === "failed" ? "failed" : row.status === "needs_relogin" ? "needs_relogin" : "connected",
          reason: typeof row.reason === "string" ? row.reason : null,
          models_added: typeof row.models_added === "number" ? row.models_added : null,
          models_updated: typeof row.models_updated === "number" ? row.models_updated : null,
          models_deactivated: typeof row.models_deactivated === "number" ? row.models_deactivated : null,
          latency_ms: typeof row.latency_ms === "number" ? row.latency_ms : null,
          checked_at: String(row.checked_at ?? ""),
        };
      });
    },

    async acquireLease(job: string, holder: string, ttlSeconds: number): Promise<boolean> {
      const { data, error } = await admin.rpc("acquire_cron_run_lease", {
        p_job: job,
        p_holder: holder,
        p_ttl: `${ttlSeconds} seconds`,
      }).abortSignal(AbortSignal.timeout(5_000));
      if (error) throw new Error("lease rpc failed");
      return data === true;
    },

    async releaseLease(job: string, holder: string): Promise<boolean> {
      const { data, error } = await admin.rpc("release_cron_run_lease", {
        p_job: job,
        p_holder: holder,
      }).abortSignal(AbortSignal.timeout(3_000));
      if (error) throw new Error("lease release rpc failed");
      return data === true;
    },

    async admitRun(scope, runId, adminId) {
      const { data, error } = await admin.rpc('admit_ai_provider_health_run', {
        p_scope: scope, p_run_id: runId, p_admin_id: adminId,
      }).abortSignal(AbortSignal.timeout(5_000));
      if (error) throw new Error('Health run admission failed');
      if (!['ready', 'complete', 'busy', 'cooldown'].includes(String(data))) throw new Error('Invalid run admission');
      return data as 'ready' | 'complete' | 'busy' | 'cooldown';
    },
    async completeRun(runId) {
      const { error } = await admin.rpc('complete_ai_provider_health_run', { p_run_id: runId })
        .abortSignal(AbortSignal.timeout(3_000));
      if (error) throw new Error('Health run completion failed');
    },
    async isAuthorized(req: Request) {
      return verifyCronOrAdmin(req, true);
    },
  };
}
