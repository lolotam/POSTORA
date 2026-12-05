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
  baselineSyncedAt: string | null;
  remainingPolls: number;
  expiresAt: number;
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

function invalidateModelCatalogQueries(queryClient: QueryClient): void {
  queryClient.invalidateQueries({ queryKey: CHAT_LIST_POLICY_QUERY_KEY });
  queryClient.invalidateQueries({ queryKey: ["ai-config"] });
  queryClient.invalidateQueries({ queryKey: AI_PROVIDER_HEALTH_QUERY_KEY });
}

function trackPostConnectSync(queryClient: QueryClient, provider: OAuthProviderId): void {
  const current = queryClient.getQueryData<AiOAuthCapabilities>(AI_PROVIDER_AUTH_QUERY_KEY);
  const baselineSyncedAt = current?.providers.find((p) => p.oauth_provider === provider)?.models_synced_at ?? null;
  getSyncWatches(queryClient).set(provider, {
    baselineSyncedAt,
    remainingPolls: POST_CONNECT_SYNC_MAX_POLLS,
    expiresAt: Date.now() + POST_CONNECT_SYNC_WINDOW_MS,
  });
  invalidateModelCatalogQueries(queryClient);
  queryClient.invalidateQueries({ queryKey: AI_PROVIDER_AUTH_QUERY_KEY });
}

function consumeSyncWatches(queryClient: QueryClient, data: AiOAuthCapabilities): boolean {
  const watches = pendingSyncWatches.get(queryClient);
  if (!watches || watches.size === 0) return false;
  let syncCompleted = false;
  const now = Date.now();
  for (const [provider, watch] of watches.entries()) {
    const cap = data.providers.find((p) => p.oauth_provider === provider);
    const syncedAt = cap?.models_synced_at ?? null;
    const changed = syncedAt !== null && syncedAt !== watch.baselineSyncedAt;
    const errored = Boolean(cap?.models_error);
    watch.remainingPolls -= 1;
    if (changed) syncCompleted = true;
    if (changed || errored || watch.remainingPolls <= 0 || now >= watch.expiresAt) {
      watches.delete(provider);
    }
  }
  return syncCompleted;
}

function hasActiveSyncWatches(queryClient: QueryClient): boolean {
  const watches = pendingSyncWatches.get(queryClient);
  if (!watches || watches.size === 0) return false;
  const now = Date.now();
  for (const [provider, watch] of watches.entries()) {
    if (watch.remainingPolls <= 0 || now >= watch.expiresAt) {
      watches.delete(provider);
    }
  }
  return watches.size > 0;
}

export function useAiProviderAuthCapabilities({ enabled = true }: { enabled?: boolean } = {}) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: AI_PROVIDER_AUTH_QUERY_KEY,
    queryFn: async () => {
      const data = await aiProviderAuthGateway.capabilities();
      if (consumeSyncWatches(queryClient, data)) {
        invalidateModelCatalogQueries(queryClient);
      }
      return data;
    },
    refetchInterval: () => (hasActiveSyncWatches(queryClient) ? POST_CONNECT_SYNC_POLL_MS : false),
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
      pendingSyncWatches.get(queryClient)?.delete(provider);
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
