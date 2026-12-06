import { CHAT_LIST_POLICY_QUERY_KEY } from '@/features/ai-providers/infrastructure/chatListGateway';
import {
  replaceEqualDeep,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { AI_PROVIDER_HEALTH_QUERY_KEY } from "./queryKeys";
import {
  aiProviderAuthGateway,
  type AiOAuthCapabilities,
  type OAuthProviderId,
} from "@/features/ai-providers/infrastructure/aiProviderAuthGateway";

export type { AiOAuthCapabilities, OAuthProviderId };

/** One cache identity for every subscription-auth read and write. */
export const AI_PROVIDER_AUTH_QUERY_KEY = ["ai-provider-auth"] as const;

const KNOWN_OAUTH_PROVIDERS: readonly OAuthProviderId[] = [
  "anthropic",
  "openai-codex",
  "openrouter",
  "kimi-coding",
  "minimax-code",
  "zai-coding",
];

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
  /** The watch's own generation: a retired watch's timer can never act again. */
  generation: number;
}

const pendingSyncWatches = new WeakMap<QueryClient, Map<OAuthProviderId, SyncWatch>>();
const providerAuthEpochs = new WeakMap<QueryClient, Map<OAuthProviderId, number>>();
/**
 * The watch lifecycle counter, SEPARATE from the auth epochs.
 *
 * The auth epochs fence a capabilities read against an AUTH transition (a
 * login, a disconnect, a reset). A watch is not an auth transition: retiring a
 * completed or exhausted watch must never freeze a read that is already in
 * flight, so the watch keeps its own generation.
 */
const syncWatchGenerations = new WeakMap<QueryClient, Map<OAuthProviderId, number>>();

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

/** The generation of the provider's current watch (0 when there is none). */
function getWatchGeneration(queryClient: QueryClient, provider: OAuthProviderId): number {
  return syncWatchGenerations.get(queryClient)?.get(provider) ?? 0;
}

/** Retires the provider's current watch and returns the new generation. */
function bumpWatchGeneration(queryClient: QueryClient, provider: OAuthProviderId): number {
  let generations = syncWatchGenerations.get(queryClient);
  if (!generations) {
    generations = new Map();
    syncWatchGenerations.set(queryClient, generations);
  }
  const next = (generations.get(provider) ?? 0) + 1;
  generations.set(provider, next);
  return next;
}

/**
 * True while the watch is still the provider's current watch.
 *
 * A retired watch (completed, exhausted, replaced) fails this test, so its
 * timer can never touch the cache again.
 */
function isCurrentSyncWatch(
  queryClient: QueryClient,
  provider: OAuthProviderId,
  watch: SyncWatch,
): boolean {
  return (
    pendingSyncWatches.get(queryClient)?.get(provider) === watch &&
    getWatchGeneration(queryClient, provider) === watch.generation
  );
}

/**
 * Retires the provider's sync watch and its timer.
 *
 * It does NOT touch the auth epochs: retiring a watch is not an auth
 * transition, and fencing a capabilities read because a background watch
 * finished would freeze a fresh snapshot that no login or disconnect caused.
 */
function clearSyncWatch(queryClient: QueryClient, provider: OAuthProviderId): void {
  bumpWatchGeneration(queryClient, provider);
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

function consumeSyncWatches(
  queryClient: QueryClient,
  data: AiOAuthCapabilities,
  epochsBefore: Map<OAuthProviderId, number>,
  publishedProviders: ReadonlySet<OAuthProviderId>,
): boolean {
  const watches = pendingSyncWatches.get(queryClient);
  if (!watches || watches.size === 0 || publishedProviders.size === 0) return false;
  let shouldInvalidateCatalog = false;
  const now = Date.now();
  for (const [provider, watch] of Array.from(watches.entries())) {
    // Only advance or retire a watch when its provider snapshot was actually published
    // to the capabilities cache under an unchanged provider epoch (issue #675).
    if (
      !publishedProviders.has(provider) ||
      getProviderEpoch(queryClient, provider) !== (epochsBefore.get(provider) ?? 0)
    ) {
      continue;
    }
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

interface CapabilitiesReadOrder {
  /** Sequence number of the most recently started capabilities read. */
  started: number;
  /** Highest observer read sequence cancelled via useDisconnectAiOAuth (never blocks background polls). */
  cancelledUpTo: number;
  /** Highest read sequence published per provider. */
  newestByProvider: Map<OAuthProviderId, number>;
  /** Highest read sequence that published top-level `enabled`. */
  newestTopLevel: number;
}

interface TaggedQuerySnapshotMeta {
  sequence: number;
  epochsBefore: Map<OAuthProviderId, number>;
}

const MAX_COLD_CACHE_FENCE_RETRIES = 3;
const capabilitiesReadOrders = new WeakMap<QueryClient, CapabilitiesReadOrder>();
const taggedQuerySnapshots = new WeakMap<object, TaggedQuerySnapshotMeta>();
const noOpQuerySnapshots = new WeakSet<object>();

function getReadOrder(queryClient: QueryClient): CapabilitiesReadOrder {
  let order = capabilitiesReadOrders.get(queryClient);
  if (!order) {
    order = { started: 0, cancelledUpTo: 0, newestByProvider: new Map(), newestTopLevel: 0 };
    capabilitiesReadOrders.set(queryClient, order);
  }
  return order;
}

function publishCapabilitiesSnapshot(
  queryClient: QueryClient,
  incoming: AiOAuthCapabilities,
  sequence: number,
  epochsBefore: Map<OAuthProviderId, number>,
): { published: AiOAuthCapabilities | undefined; publishedProviders: Set<OAuthProviderId> } {
  const order = getReadOrder(queryClient);
  const current = queryClient.getQueryData<AiOAuthCapabilities>(AI_PROVIDER_AUTH_QUERY_KEY);
  const publishedProviders = new Set<OAuthProviderId>();
  const allMatched = allProviderEpochsMatch(queryClient, epochsBefore);

  if (current === undefined) {
    if (!allMatched || sequence <= order.newestTopLevel) {
      return { published: undefined, publishedProviders };
    }
    order.newestTopLevel = sequence;
    for (const provider of KNOWN_OAUTH_PROVIDERS) {
      order.newestByProvider.set(provider, sequence);
      publishedProviders.add(provider);
    }
    for (const p of incoming.providers) {
      order.newestByProvider.set(p.oauth_provider, sequence);
      publishedProviders.add(p.oauth_provider);
    }
    queryClient.setQueryData(AI_PROVIDER_AUTH_QUERY_KEY, incoming);
    return { published: incoming, publishedProviders };
  }

  const incomingIds = new Set<OAuthProviderId>();
  const mergedProviders: AiOAuthCapabilities["providers"] = [];
  for (const p of incoming.providers) {
    const prov = p.oauth_provider;
    incomingIds.add(prov);
    const unfenced = getProviderEpoch(queryClient, prov) === (epochsBefore.get(prov) ?? 0);
    const newer = sequence > (order.newestByProvider.get(prov) ?? 0);
    if (unfenced && newer) {
      order.newestByProvider.set(prov, sequence);
      publishedProviders.add(prov);
      mergedProviders.push(p);
      continue;
    }
    const prevRow = current.providers.find((c) => c.oauth_provider === prov);
    if (prevRow) mergedProviders.push(prevRow);
  }
  for (const existing of current.providers) {
    const prov = existing.oauth_provider;
    if (incomingIds.has(prov)) continue;
    const unfenced = getProviderEpoch(queryClient, prov) === (epochsBefore.get(prov) ?? 0);
    const newer = sequence > (order.newestByProvider.get(prov) ?? 0);
    if (unfenced && newer) {
      order.newestByProvider.set(prov, sequence);
      publishedProviders.add(prov);
    } else {
      mergedProviders.push(existing);
    }
  }
  for (const provider of KNOWN_OAUTH_PROVIDERS) {
    if (incomingIds.has(provider)) continue;
    const unfenced = getProviderEpoch(queryClient, provider) === (epochsBefore.get(provider) ?? 0);
    const newer = sequence > (order.newestByProvider.get(provider) ?? 0);
    if (unfenced && newer) {
      order.newestByProvider.set(provider, sequence);
      publishedProviders.add(provider);
    }
  }
  const updateEnabled = allMatched && sequence > order.newestTopLevel;
  if (updateEnabled) order.newestTopLevel = sequence;
  if (publishedProviders.size === 0 && !updateEnabled) {
    return { published: undefined, publishedProviders };
  }
  const next: AiOAuthCapabilities = {
    ...current,
    enabled: updateEnabled ? incoming.enabled : current.enabled,
    providers: mergedProviders,
  };
  queryClient.setQueryData(AI_PROVIDER_AUTH_QUERY_KEY, next);
  return { published: next, publishedProviders };
}

function reconcileQueryWriteSnapshot(
  queryClient: QueryClient,
  oldData: unknown,
  newData: unknown,
): unknown {
  if (!newData || typeof newData !== "object") return replaceEqualDeep(oldData, newData);
  if (noOpQuerySnapshots.has(newData) && oldData !== undefined) return oldData;
  const meta = taggedQuerySnapshots.get(newData);
  if (!meta || !oldData || typeof oldData !== "object") {
    return replaceEqualDeep(oldData, newData);
  }
  const prev = oldData as AiOAuthCapabilities;
  const incoming = newData as AiOAuthCapabilities;
  const order = getReadOrder(queryClient);
  const incomingIds = new Set<OAuthProviderId>();
  const providers: AiOAuthCapabilities["providers"] = [];
  for (const p of incoming.providers) {
    const prov = p.oauth_provider;
    incomingIds.add(prov);
    const unfenced = getProviderEpoch(queryClient, prov) === (meta.epochsBefore.get(prov) ?? 0);
    const currentEnough = meta.sequence >= (order.newestByProvider.get(prov) ?? 0);
    if (unfenced && currentEnough) {
      providers.push(p);
      continue;
    }
    const prevRow = prev.providers.find((c) => c.oauth_provider === prov);
    if (prevRow) providers.push(prevRow);
  }
  for (const existing of prev.providers) {
    const prov = existing.oauth_provider;
    if (incomingIds.has(prov)) continue;
    const unfenced = getProviderEpoch(queryClient, prov) === (meta.epochsBefore.get(prov) ?? 0);
    const currentEnough = meta.sequence >= (order.newestByProvider.get(prov) ?? 0);
    if (!unfenced || !currentEnough) providers.push(existing);
  }
  const keepEnabled =
    allProviderEpochsMatch(queryClient, meta.epochsBefore) &&
    meta.sequence >= order.newestTopLevel;
  return replaceEqualDeep(prev, {
    ...prev,
    enabled: keepEnabled ? incoming.enabled : prev.enabled,
    providers,
  });
}

interface CapabilitiesRead {
  sequence: number;
  epochsBefore: Map<OAuthProviderId, number>;
  published: AiOAuthCapabilities | undefined;
  invalidateCatalog: boolean;
}

/**
 * The only capabilities read. Both the observer's queryFn and the post-connect timer
 * publish per-provider rows ordered by start sequence and fenced per provider epoch,
 * and watches only advance when their provider's snapshot actually reached the cache.
 */
async function readCapabilities(
  queryClient: QueryClient,
  options?: { fenceOnQueryIdle?: boolean },
): Promise<CapabilitiesRead> {
  const order = getReadOrder(queryClient);
  const sequence = ++order.started;
  const epochsBefore = snapshotProviderEpochs(queryClient);
  const data = await aiProviderAuthGateway.capabilities();
  const queryWasCancelled =
    options?.fenceOnQueryIdle === true &&
    (sequence <= order.cancelledUpTo ||
      queryClient.getQueryState(AI_PROVIDER_AUTH_QUERY_KEY)?.fetchStatus === "idle");
  if (queryWasCancelled) {
    throw new DOMException("Capabilities read cancelled", "AbortError");
  }
  const { published, publishedProviders } = publishCapabilitiesSnapshot(
    queryClient,
    data,
    sequence,
    epochsBefore,
  );
  const invalidateCatalog = published
    ? consumeSyncWatches(queryClient, published, epochsBefore, publishedProviders)
    : false;
  return { sequence, epochsBefore, published, invalidateCatalog };
}

async function fetchAndTrackCapabilities(queryClient: QueryClient): Promise<AiOAuthCapabilities> {
  for (let attempt = 0; attempt <= MAX_COLD_CACHE_FENCE_RETRIES; attempt += 1) {
    const read = await readCapabilities(queryClient, { fenceOnQueryIdle: true });
    if (read.invalidateCatalog) invalidateModelCatalogQueries(queryClient);
    if (read.published) {
      const tagged: AiOAuthCapabilities = { ...read.published };
      taggedQuerySnapshots.set(tagged, {
        sequence: read.sequence,
        epochsBefore: read.epochsBefore,
      });
      return tagged;
    }
    const cached = queryClient.getQueryData<AiOAuthCapabilities>(AI_PROVIDER_AUTH_QUERY_KEY);
    if (cached !== undefined) {
      const noop: AiOAuthCapabilities = { ...cached };
      noOpQuerySnapshots.add(noop);
      return noop;
    }
  }
  throw new Error("Capabilities read superseded by concurrent auth state changes");
}

/**
 * Bounded immediate retry for a cold-cache background read.
 *
 * A cold-cache publication is all-or-nothing: an UNRELATED provider's epoch
 * change (a disconnect, a re-login) discards the whole snapshot, including the
 * rows that did not change. The observer path retries (see
 * fetchAndTrackCapabilities), but the background watch did not: it waited for
 * the next timer tick, and a poll that lands near the end of the watch window
 * can expire before it ever publishes. ONE immediate retry under fresh epochs
 * is the bound - a second unrelated change simply means the next tick.
 *
 * The retry belongs to the watch that started it: it may only fire while THAT
 * watch is still current and while THIS provider's auth epoch is unchanged.
 * A watch that was retired meanwhile (a disconnect cancelled it) must not
 * resurrect a snapshot nobody is waiting for.
 */
const MAX_COLD_CACHE_BACKGROUND_RETRIES = 1;

async function readCapabilitiesWithColdCacheRetry(
  queryClient: QueryClient,
  provider: OAuthProviderId,
  watch: SyncWatch,
  pollEpoch: number,
): Promise<CapabilitiesRead> {
  let read = await readCapabilities(queryClient);
  for (let attempt = 0; attempt < MAX_COLD_CACHE_BACKGROUND_RETRIES; attempt += 1) {
    if (read.published) return read;
    // Only a COLD cache needs the retry: a warm cache that refused to publish
    // is fenced per provider on purpose, and re-reading it would only spend a
    // gateway call for the same fenced answer.
    if (queryClient.getQueryData<AiOAuthCapabilities>(AI_PROVIDER_AUTH_QUERY_KEY) !== undefined) {
      return read;
    }
    // The watch may have been retired while the first read was pending (a
    // disconnect cancels it), and this provider's own auth transition fences
    // its snapshot: no retry may outlive the watch that asked for it.
    if (
      !isCurrentSyncWatch(queryClient, provider, watch) ||
      getProviderEpoch(queryClient, provider) !== pollEpoch
    ) {
      return read;
    }
    read = await readCapabilities(queryClient);
  }
  return read;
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
    if (!isCurrentSyncWatch(queryClient, provider, watch)) return;
    watch.timerId = null;
    if (watch.remainingPolls <= 0 || Date.now() >= watch.expiresAt) {
      finalizeExpiredWatch(queryClient, provider, watch);
      return;
    }
    const pollEpoch = getProviderEpoch(queryClient, provider);
    const pollsBeforeFetch = watch.remainingPolls;
    try {
      // Same ordered read as the observer: per-provider publication happens inside
      // readCapabilities while preserving any provider fenced by disconnect or re-login.
      const read = await readCapabilitiesWithColdCacheRetry(
        queryClient,
        provider,
        watch,
        pollEpoch,
      );
      if (read.invalidateCatalog) invalidateModelCatalogQueries(queryClient);
    } catch {
      // Transient capabilities read failure must not stop tracking an independent background sync.
      if (
        isCurrentSyncWatch(queryClient, provider, watch) &&
        getProviderEpoch(queryClient, provider) === pollEpoch &&
        watch.remainingPolls === pollsBeforeFetch
      ) {
        watch.remainingPolls -= 1;
      }
    }
    if (
      isCurrentSyncWatch(queryClient, provider, watch) &&
      getProviderEpoch(queryClient, provider) === pollEpoch
    ) {
      scheduleWatchTick(queryClient, provider, watch);
    }
  }, POST_CONNECT_SYNC_POLL_MS);
}

function trackPostConnectSync(queryClient: QueryClient, provider: OAuthProviderId): void {
  // A finished login IS an auth transition: a capabilities read that started
  // before it must not publish the provider's pre-login state.
  bumpProviderEpoch(queryClient, provider);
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
    generation: getWatchGeneration(queryClient, provider),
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
    // Deliberately do NOT read `queryFnContext.signal`: in @tanstack/query-core,
    // accessing the `signal` getter sets `#abortSignalConsumed = true`, causing
    // `Query.removeObserver` on last-observer unmount to call `cancel({ revert: true })`
    // and overwrite newer manual `setQueryData` poll snapshots with stale `#revertState`!
    // Instead, `readCapabilities` checks `fetchStatus === "idle"` / `cancelledUpTo`
    // after awaiting the gateway so explicit `cancelQueries` still prevents stale
    // observer publication without opting unmount into `{ revert: true }`.
    queryFn: () => fetchAndTrackCapabilities(queryClient),
    structuralSharing: (oldData, newData) =>
      reconcileQueryWriteSnapshot(queryClient, oldData, newData),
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
      // A disconnect IS an auth transition: a capabilities read that started
      // before it must not publish the provider's connected state.
      bumpProviderEpoch(queryClient, provider);
      clearSyncWatch(queryClient, provider);
      const order = getReadOrder(queryClient);
      order.cancelledUpTo = order.started;
      await queryClient.cancelQueries({ queryKey: AI_PROVIDER_AUTH_QUERY_KEY }, { revert: false });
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
