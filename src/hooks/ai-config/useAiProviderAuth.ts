import { CHAT_LIST_POLICY_QUERY_KEY } from '@/features/ai-providers/infrastructure/chatListGateway';
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AI_PROVIDER_HEALTH_QUERY_KEY } from "./queryKeys";
import {
  aiProviderAuthGateway,
  type AiOAuthCapabilities,
  type OAuthProviderId,
} from "@/features/ai-providers/infrastructure/aiProviderAuthGateway";

export type { AiOAuthCapabilities, OAuthProviderId };

/** One cache identity for every subscription-auth read and write. */
export const AI_PROVIDER_AUTH_QUERY_KEY = ["ai-provider-auth"] as const;

const POST_CONNECT_SYNC_POLL_MS = 2_000;
const POST_CONNECT_SYNC_MAX_POLLS = 5;
const POST_CONNECT_SYNC_WINDOW_MS = 15_000;

interface SyncWatch {
  baselineKnown: boolean;
  baselineSyncedAt: string | null;
  seededFromColdCache: boolean;
  remainingPolls: number;
  expiresAt: number;
  timerId: ReturnType<typeof setTimeout> | null;
}

const pendingSyncWatches = new WeakMap<QueryClient, Map<OAuthProviderId, SyncWatch>>();
const providerAuthEpochs = new WeakMap<QueryClient, Map<OAuthProviderId, number>>();

function getProviderEpochs(queryClient: QueryClient): Map<OAuthProviderId, number> {
  let epochs = providerAuthEpochs.get(queryClient);
  if (!epochs) {
    epochs = new Map();
    providerAuthEpochs.set(queryClient, epochs);
  }
  return epochs;
}

function getProviderEpoch(queryClient: QueryClient, provider: OAuthProviderId): number {
  return getProviderEpochs(queryClient).get(provider) ?? 0;
}

function bumpProviderEpoch(queryClient: QueryClient, provider: OAuthProviderId): void {
  const epochs = getProviderEpochs(queryClient);
  epochs.set(provider, (epochs.get(provider) ?? 0) + 1);
}

function snapshotProviderEpochs(queryClient: QueryClient): Map<OAuthProviderId, number> {
  return new Map(getProviderEpochs(queryClient));
}

function allProviderEpochsMatch(
  queryClient: QueryClient,
  snapshot: Map<OAuthProviderId, number>,
): boolean {
  const current = getProviderEpochs(queryClient);
  for (const [provider, epoch] of current.entries()) {
    if ((snapshot.get(provider) ?? 0) !== epoch) return false;
  }
  return true;
}

function getSyncWatches(queryClient: QueryClient): Map<OAuthProviderId, SyncWatch> {
  let watches = pendingSyncWatches.get(queryClient);
  if (!watches) {
    watches = new Map();
    pendingSyncWatches.set(queryClient, watches);
  }
  return watches;
}

function clearSyncWatch(queryClient: QueryClient, provider: OAuthProviderId): void {
  bumpProviderEpoch(queryClient, provider);
  const watches = pendingSyncWatches.get(queryClient);
  const existing = watches?.get(provider);
  if (!existing) return;
  if (existing.timerId !== null) {
    clearTimeout(existing.timerId);
    existing.timerId = null;
  }
  watches?.delete(provider);
}

function invalidateModelCatalogQueries(queryClient: QueryClient): void {
  queryClient.invalidateQueries({ queryKey: CHAT_LIST_POLICY_QUERY_KEY });
  queryClient.invalidateQueries({ queryKey: ["ai-config"] });
  queryClient.invalidateQueries({ queryKey: AI_PROVIDER_HEALTH_QUERY_KEY });
}

function finalizeExpiredWatch(queryClient: QueryClient, provider: OAuthProviderId, watch: SyncWatch): void {
  if (watch.seededFromColdCache) {
    invalidateModelCatalogQueries(queryClient);
  }
  clearSyncWatch(queryClient, provider);
}

function consumeSyncWatches(queryClient: QueryClient, data: AiOAuthCapabilities): boolean {
  const watches = pendingSyncWatches.get(queryClient);
  if (!watches || watches.size === 0) return false;
  let shouldInvalidateCatalog = false;
  const now = Date.now();
  for (const [provider, watch] of Array.from(watches.entries())) {
    const cap = data.providers.find((p) => p.oauth_provider === provider);
    watch.remainingPolls -= 1;
    let changed = false;
    if (cap) {
      const syncedAt = cap.models_synced_at ?? null;
      if (!watch.baselineKnown) {
        if (!cap.models_error) {
          // Cold-cache watch: establish baseline from the first healthy snapshot
          // and refresh catalogue queries in case the background sync already won.
          watch.baselineKnown = true;
          watch.baselineSyncedAt = syncedAt;
          watch.seededFromColdCache = true;
          shouldInvalidateCatalog = true;
        }
      } else if (!cap.models_error && syncedAt !== null && syncedAt !== watch.baselineSyncedAt) {
        changed = true;
        shouldInvalidateCatalog = true;
      }
    }
    if (changed || watch.remainingPolls <= 0 || now >= watch.expiresAt) {
      if (!changed && watch.seededFromColdCache) {
        shouldInvalidateCatalog = true;
      }
      clearSyncWatch(queryClient, provider);
    }
  }
  return shouldInvalidateCatalog;
}

async function fetchAndTrackCapabilities(queryClient: QueryClient): Promise<AiOAuthCapabilities> {
  const data = await aiProviderAuthGateway.capabilities();
  if (consumeSyncWatches(queryClient, data)) {
    invalidateModelCatalogQueries(queryClient);
  }
  return data;
}

function scheduleWatchTick(queryClient: QueryClient, provider: OAuthProviderId, watch: SyncWatch): void {
  const watches = pendingSyncWatches.get(queryClient);
  if (!watches || watches.get(provider) !== watch) return;
  if (watch.remainingPolls <= 0 || Date.now() >= watch.expiresAt) {
    finalizeExpiredWatch(queryClient, provider, watch);
    return;
  }
  if (watch.timerId !== null) clearTimeout(watch.timerId);
  watch.timerId = setTimeout(async () => {
    if (pendingSyncWatches.get(queryClient)?.get(provider) !== watch) return;
    watch.timerId = null;
    if (watch.remainingPolls <= 0 || Date.now() >= watch.expiresAt) {
      finalizeExpiredWatch(queryClient, provider, watch);
      return;
    }
    const pollEpoch = getProviderEpoch(queryClient, provider);
    const epochsBefore = snapshotProviderEpochs(queryClient);
    const pollsBeforeFetch = watch.remainingPolls;
    try {
      // Read through the gateway directly rather than queryClient.fetchQuery so
      // an epoch check can fence stale snapshots after disconnect.
      const data = await aiProviderAuthGateway.capabilities();
      if (
        pendingSyncWatches.get(queryClient)?.get(provider) !== watch ||
        getProviderEpoch(queryClient, provider) !== pollEpoch
      ) {
        return;
      }
      if (allProviderEpochsMatch(queryClient, epochsBefore)) {
        queryClient.setQueryData(AI_PROVIDER_AUTH_QUERY_KEY, data);
      }
      if (consumeSyncWatches(queryClient, data)) {
        invalidateModelCatalogQueries(queryClient);
      }
    } catch {
      // Transient capabilities read failure must not stop tracking an independent background sync.
      if (
        pendingSyncWatches.get(queryClient)?.get(provider) === watch &&
        getProviderEpoch(queryClient, provider) === pollEpoch &&
        watch.remainingPolls === pollsBeforeFetch
      ) {
        watch.remainingPolls -= 1;
      }
    }
    if (
      pendingSyncWatches.get(queryClient)?.get(provider) === watch &&
      getProviderEpoch(queryClient, provider) === pollEpoch
    ) {
      scheduleWatchTick(queryClient, provider, watch);
    }
  }, POST_CONNECT_SYNC_POLL_MS);
}

function trackPostConnectSync(queryClient: QueryClient, provider: OAuthProviderId): void {
  clearSyncWatch(queryClient, provider);
  const current = queryClient.getQueryData<AiOAuthCapabilities>(AI_PROVIDER_AUTH_QUERY_KEY);
  const existingProvider = current?.providers.find((p) => p.oauth_provider === provider);
  const watch: SyncWatch = {
    baselineKnown: existingProvider !== undefined && !existingProvider.models_error,
    baselineSyncedAt: existingProvider?.models_synced_at ?? null,
    seededFromColdCache: false,
    remainingPolls: POST_CONNECT_SYNC_MAX_POLLS,
    expiresAt: Date.now() + POST_CONNECT_SYNC_WINDOW_MS,
    timerId: null,
  };
  getSyncWatches(queryClient).set(provider, watch);
  invalidateModelCatalogQueries(queryClient);
  queryClient.invalidateQueries({ queryKey: AI_PROVIDER_AUTH_QUERY_KEY });
  scheduleWatchTick(queryClient, provider, watch);
}

export function useAiProviderAuthCapabilities({ enabled = true }: { enabled?: boolean } = {}) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: AI_PROVIDER_AUTH_QUERY_KEY,
    queryFn: () => fetchAndTrackCapabilities(queryClient),
    retry: false,
    enabled,
  });
}

export function useStartAiOAuth() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (provider: OAuthProviderId) => aiProviderAuthGateway.start(provider),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: AI_PROVIDER_AUTH_QUERY_KEY });
    },
  });
}

export function useStartDeviceAiOAuth() {
  return useMutation({
    mutationFn: (provider: OAuthProviderId) => aiProviderAuthGateway.startDevice(provider),
  });
}

export function useCancelDeviceAiOAuth() {
  return useMutation({
    mutationFn: ({ provider, attemptId }: { provider: OAuthProviderId; attemptId?: string }) =>
      aiProviderAuthGateway.cancelDevice(provider, attemptId),
  });
}

export function usePollAiOAuth() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ provider, attemptId }: { provider: OAuthProviderId; attemptId: string }) =>
      aiProviderAuthGateway.poll(provider, attemptId),
    onSuccess: (result, { provider }) => {
      if (result.status === "connected") {
        trackPostConnectSync(queryClient, provider);
      }
    },
  });
}

export function useFinishAiOAuth() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ provider, pasted }: { provider: OAuthProviderId; pasted: string }) =>
      aiProviderAuthGateway.finish(provider, pasted),
    onSuccess: (_result, { provider }) => {
      // A finished login changes what the provider can answer and kicks off a
      // background model-catalogue sync; invalidate at once and keep a bounded
      // poll active until `models_synced_at` advances so the picker sees new rows.
      trackPostConnectSync(queryClient, provider);
    },
  });
}

export function useDisconnectAiOAuth() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (provider: OAuthProviderId) => aiProviderAuthGateway.disconnect(provider),
    onSuccess: async (_result, provider) => {
      clearSyncWatch(queryClient, provider);
      await queryClient.cancelQueries({ queryKey: AI_PROVIDER_AUTH_QUERY_KEY });
      // The server confirmed the delete, so the cache says so at once: a
      // refetch that fails afterwards must not leave the login shown as connected.
      queryClient.setQueryData<AiOAuthCapabilities>(AI_PROVIDER_AUTH_QUERY_KEY, (current) =>
        current && {
          ...current,
          providers: current.providers.map((p) =>
            p.oauth_provider === provider
              ? { ...p, status: "not_connected", account_label: null, expires_at: null }
              : p,
          ),
        },
      );
      queryClient.invalidateQueries({ queryKey: CHAT_LIST_POLICY_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: AI_PROVIDER_AUTH_QUERY_KEY });
      // A disconnected subscription can leave a tier pointing at a provider that
      // can no longer answer, so the tier list is refreshed too.
      queryClient.invalidateQueries({ queryKey: ["ai-config"] });
      queryClient.invalidateQueries({ queryKey: AI_PROVIDER_HEALTH_QUERY_KEY });
    },
  });
}

export function useTestAiOAuth() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ provider, modelId }: { provider: OAuthProviderId; modelId: string }) =>
      aiProviderAuthGateway.test(provider, modelId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: CHAT_LIST_POLICY_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: AI_PROVIDER_AUTH_QUERY_KEY });
    },
  });
}
