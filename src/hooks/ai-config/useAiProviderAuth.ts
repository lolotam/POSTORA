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
  remainingPolls: number;
  expiresAt: number;
  timerId: ReturnType<typeof setTimeout> | null;
}

const pendingSyncWatches = new WeakMap<QueryClient, Map<OAuthProviderId, SyncWatch>>();

function getSyncWatches(queryClient: QueryClient): Map<OAuthProviderId, SyncWatch> {
  let watches = pendingSyncWatches.get(queryClient);
  if (!watches) {
    watches = new Map();
    pendingSyncWatches.set(queryClient, watches);
  }
  return watches;
}

function clearSyncWatch(queryClient: QueryClient, provider: OAuthProviderId): void {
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

function consumeSyncWatches(queryClient: QueryClient, data: AiOAuthCapabilities): boolean {
  const watches = pendingSyncWatches.get(queryClient);
  if (!watches || watches.size === 0) return false;
  let syncCompleted = false;
  const now = Date.now();
  for (const [provider, watch] of Array.from(watches.entries())) {
    const cap = data.providers.find((p) => p.oauth_provider === provider);
    watch.remainingPolls -= 1;
    let changed = false;
    if (cap) {
      const syncedAt = cap.models_synced_at ?? null;
      if (!watch.baselineKnown) {
        // Cold-cache watch: establish baseline from the first successful snapshot without completing.
        watch.baselineKnown = true;
        watch.baselineSyncedAt = syncedAt;
      } else if (syncedAt !== null && syncedAt !== watch.baselineSyncedAt) {
        changed = true;
        syncCompleted = true;
      }
    }
    if (changed || watch.remainingPolls <= 0 || now >= watch.expiresAt) {
      clearSyncWatch(queryClient, provider);
    }
  }
  return syncCompleted;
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
    clearSyncWatch(queryClient, provider);
    return;
  }
  if (watch.timerId !== null) clearTimeout(watch.timerId);
  watch.timerId = setTimeout(async () => {
    if (pendingSyncWatches.get(queryClient)?.get(provider) !== watch) return;
    watch.timerId = null;
    if (watch.remainingPolls <= 0 || Date.now() >= watch.expiresAt) {
      clearSyncWatch(queryClient, provider);
      return;
    }
    const pollsBeforeFetch = watch.remainingPolls;
    try {
      await queryClient.fetchQuery({
        queryKey: AI_PROVIDER_AUTH_QUERY_KEY,
        queryFn: () => fetchAndTrackCapabilities(queryClient),
        staleTime: 0,
      });
    } catch {
      // Transient capabilities read failure must not stop tracking an independent background sync.
      if (pendingSyncWatches.get(queryClient)?.get(provider) === watch && watch.remainingPolls === pollsBeforeFetch) {
        watch.remainingPolls -= 1;
      }
    }
    if (pendingSyncWatches.get(queryClient)?.get(provider) === watch) {
      scheduleWatchTick(queryClient, provider, watch);
    }
  }, POST_CONNECT_SYNC_POLL_MS);
}

function trackPostConnectSync(queryClient: QueryClient, provider: OAuthProviderId): void {
  clearSyncWatch(queryClient, provider);
  const current = queryClient.getQueryData<AiOAuthCapabilities>(AI_PROVIDER_AUTH_QUERY_KEY);
  const existingProvider = current?.providers.find((p) => p.oauth_provider === provider);
  const watch: SyncWatch = {
    baselineKnown: existingProvider !== undefined,
    baselineSyncedAt: existingProvider?.models_synced_at ?? null,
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
    onSuccess: (_result, provider) => {
      clearSyncWatch(queryClient, provider);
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
