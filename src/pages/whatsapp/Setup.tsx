import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { QueryClientContext, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { AuthChangeEvent, Session } from "@supabase/supabase-js";
import { AlertTriangle, Loader2, Settings2 } from "lucide-react";
import {
  Link,
  UNSAFE_DataRouterContext,
  UNSAFE_DataRouterStateContext,
  UNSAFE_NavigationContext,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router-dom";
import { useTranslation } from "react-i18next";
import { WebhookManager } from "@/components/messaging/WebhookManager";
import { WhatsAppDiagnostics } from "@/components/messaging/WhatsAppDiagnostics";
import { WhatsAppSetup, LIVE_SESSION_READ_TIMEOUT_MS, type QrLiveSessionCheck, type QrOnboardingSession, type WhatsAppQrReconnectLock } from "@/components/messaging/WhatsAppSetup";
import { BringOverSetupBanner } from "@/components/messaging/BringOverSetupBanner";
import { UndeliveredStoreOrdersBanner } from "@/components/dashboard/UndeliveredStoreOrdersBanner";
import { WhatsAppPageHeader } from "@/components/whatsapp/WhatsAppPageHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useMessagingAccounts, type MessagingAccount } from "@/hooks/useMessaging";
import { supabase } from "@/integrations/supabase/client";
import { useWhatsAppDisconnect } from "@/hooks/useWhatsAppConnect";

const TABS = ["connect", "webhooks", "diagnostics"] as const;
type SetupTab = (typeof TABS)[number];

function isSetupTab(value: string | null): value is SetupTab {
  return TABS.includes((value ?? "") as SetupTab);
}

type LiveRouterLocation = {
  pathname: string;
  search: string;
  hash: string;
  state: unknown;
  key?: string;
};

/**
 * The automatic `?account=` cleanup this page owns: the location key of the navigation it
 * wrote and the account it was clearing.
 */
type CleanupNavigation = {
  key: string;
  accountId: string;
  /** The search of the URL this cleanup writes, so its own commit can be recognised. */
  destinationSearch: string;
  /** Set when a reconnect landed while a blocker held the cleanup: restore the filter on commit. */
  restoreOnCommit: boolean;
  /** True once a blocker let the cleanup through: it then commits under a new location key. */
  blockerProceeding: boolean;
};

/** Strips a router basename prefix on path boundaries, returning null when outside it. */
function stripRouterBasename(pathname: string, basename: string): string | null {
  const trimmed = basename.trim();
  if (!trimmed || trimmed === "/") return pathname;
  const normalized = (trimmed.startsWith("/") ? trimmed : `/${trimmed}`).replace(/\/+$/, "");
  if (!normalized) return pathname;
  if (!pathname.toLowerCase().startsWith(normalized.toLowerCase())) return null;
  const rest = pathname.slice(normalized.length);
  if (rest && !rest.startsWith("/")) return null;
  return rest || "/";
}

function isLocationLike(value: unknown): value is LiveRouterLocation {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.pathname === "string" &&
    typeof candidate.search === "string" &&
    typeof candidate.hash === "string"
  );
}

function readNavigatorLocation(navigator: unknown): LiveRouterLocation | null {
  if (typeof navigator !== "object" || navigator === null || !("location" in navigator)) {
    return null;
  }
  const candidate = (navigator as { location: unknown }).location;
  if (!isLocationLike(candidate)) return null;
  return {
    pathname: candidate.pathname,
    search: candidate.search,
    hash: candidate.hash,
    state: "state" in candidate ? candidate.state : null,
    key: "key" in candidate && typeof candidate.key === "string" ? candidate.key : undefined,
  };
}

/** The router location narrowed to Setup, or null when it sits on another route. */
function asSetupLocation(
  location: LiveRouterLocation,
  basename: string,
  setupPathname: string,
): LiveRouterLocation | null {
  const pathname = stripRouterBasename(location.pathname, basename);
  if (pathname === null || pathname !== setupPathname) return null;
  return {
    pathname,
    search: location.search,
    hash: location.hash,
    state: location.state,
    key: location.key,
  };
}

type RouterBlockerLike = {
  state: string;
  location?: { key?: string };
};

/**
 * A blocker that is `"blocked"` or `"proceeding"` is as busy as a running loader: a replace
 * written while one is active would reset the blocker and discard the user's answer.
 */
function hasActiveBlocker(blockers: ReadonlyMap<string, { state: string }> | undefined): boolean {
  if (!blockers) return false;
  for (const blocker of blockers.values()) {
    if (blocker.state === "blocked" || blocker.state === "proceeding") return true;
  }
  return false;
}

/**
 * The locations of every blocker that currently holds a navigation, keyed by location key. A
 * blocked navigation never reaches `router.state.navigation`: it waits in the router's
 * blocker map instead, so that map is the only place its key survives.
 */
function collectActiveBlockerLocations(
  blockers: ReadonlyMap<string, RouterBlockerLike> | undefined,
): ReadonlyMap<string, { key?: string }> {
  const locations = new Map<string, { key?: string }>();
  if (!blockers) return locations;
  for (const blocker of blockers.values()) {
    if (blocker.state !== "blocked" && blocker.state !== "proceeding") continue;
    const key = blocker.location?.key;
    if (key) locations.set(key, blocker.location);
  }
  return locations;
}

/** The blocker that holds the navigation with `key`, or null while no blocker holds it. */
function findActiveBlockerForKey(
  blockers: ReadonlyMap<string, RouterBlockerLike> | undefined,
  key: string,
): RouterBlockerLike | null {
  if (!blockers) return null;
  for (const blocker of blockers.values()) {
    if (blocker.state !== "blocked" && blocker.state !== "proceeding") continue;
    if (blocker.location?.key === key) return blocker;
  }
  return null;
}

/**
 * The location key of the blocker that holds the navigation this page just wrote. A key that
 * was already blocked before the write belongs to an older navigation.
 */
function findBlockedNavigationKey(
  blockers: ReadonlyMap<string, RouterBlockerLike> | undefined,
  previousKeys: ReadonlySet<string>,
): string | null {
  for (const key of collectActiveBlockerLocations(blockers).keys()) {
    if (!previousKeys.has(key)) return key;
  }
  return null;
}

function isDataRouterBusy(dataContext: React.ContextType<typeof UNSAFE_DataRouterContext>): boolean {
  if (!dataContext) return false;
  const { navigation, blockers } = dataContext.router.state;
  if (navigation.state === "loading" || navigation.state === "submitting") return true;
  return hasActiveBlocker(blockers);
}

type CachedSocialAccount = {
  id?: string;
  platform?: string;
  is_active?: boolean;
};

type AccountsSnapshot = {
  accounts: readonly MessagingAccount[];
  isLoading: boolean;
  isError: boolean;
};

/** Reads the freshest non-error, non-loading accounts list for Setup's user query, preferring live QueryClient data. */
function readLatestSocialAccountsSnapshot(
  queryClient: QueryClient | undefined,
  accountsQueryKey: QueryKey | undefined,
  fallback: AccountsSnapshot,
): readonly CachedSocialAccount[] | null {
  const activeQuery =
    queryClient && accountsQueryKey
      ? queryClient.getQueryCache().find({ queryKey: accountsQueryKey, exact: true })
      : undefined;

  if (
    activeQuery &&
    activeQuery.getObserversCount() > 0 &&
    (activeQuery.state.status !== "pending" || activeQuery.state.fetchStatus !== "idle")
  ) {
    if (
      activeQuery.state.status === "error" ||
      (activeQuery.state.status === "pending" && activeQuery.state.fetchStatus === "fetching")
    ) {
      return null;
    }

    if (activeQuery.state.status === "success" && Array.isArray(activeQuery.state.data)) {
      return activeQuery.state.data as CachedSocialAccount[];
    }
    return [];
  }

  return fallback.isLoading || fallback.isError ? null : fallback.accounts;
}

/** Millis since the account was last (re)connected, 0 when the row carries no dates. */
function lastConnectedMs(account: MessagingAccount): number {
  const connected = Date.parse(account.connected_at ?? "");
  if (Number.isFinite(connected)) return connected;
  const updated = Date.parse(account.updated_at ?? "");
  return Number.isFinite(updated) ? updated : 0;
}

/**
 * Module-level owner for the QR operation lock so leaving /messaging/whatsapp/setup
 * and returning while a reconnect_qr (or mismatch retry) is still in flight preserves
 * the disabled state and synchronous mutual exclusion across Setup remounts. The same
 * slot holds a QR onboarding (create_and_get_qr), so a reconnect and an onboarding
 * exclude each other across Connect-tab switches and route remounts too.
 *
 * Scoped by authenticated user id and cleared on sign-out so signing out and signing
 * in as another user (or re-signing in) without a full page reload never inherits a
 * previous session's pending reconnect, and a stale request settling later can only
 * release the exact (userScope, token) entry it acquired. An onboarding lock is the
 * exception: its request is still running on the server, so it survives the sign-out
 * and is released by the request itself.
 *
 * A module-level store is smaller and fits better than an app-level Context here:
 * WhatsAppWorkspaceProvider unmounts whenever the user leaves /messaging/whatsapp/*,
 * and the lock is transient UI state owned only by the Setup route rather than global
 * app state.
 */
const ANONYMOUS_QR_RECONNECT_SCOPE = "__anonymous__";

/**
 * The one QR slot an owner can hold at a time. `reconnect` and `onboarding` are mutually
 * exclusive: a `reconnect_qr` and a `create_and_get_qr` must never run for the same owner
 * at the same time, not even when one of them was started before the other component
 * (re)mounted, because the slot lives above the component.
 */
type SetupQrOperationLock =
  | { kind: "reconnect"; accountId: string; token: symbol }
  | { kind: "onboarding"; token: symbol };

const setupQrReconnectLocksByUser = new Map<string, SetupQrOperationLock>();
const userSessionEpochs = new Map<string, number>();
/**
 * How many QR attempts each owner has started, per owner scope.
 *
 * The counter lives above the component because an attempt outlives the component that
 * started it: the owner can leave the Setup route and come back while the attempt's
 * reconciliation is still running, and the attempt that comes back has to be able to
 * tell that the result it is waiting for belongs to an attempt that has been
 * superseded. A counter kept inside the component would be reset by the remount, and
 * the superseded attempt would look current again.
 */
const userQrAttemptSeqs = new Map<string, number>();
const setupQrReconnectListeners = new Set<() => void>();
/**
 * A `create_and_get_qr` that provisioned an account while its component was unmounted.
 * The provisioned account id is kept here so the scanner can still be opened for it when
 * the owner comes back, instead of leaving the Evolution instance orphaned until the
 * server sweeps it.
 */
const pendingProvisionedOnboardingByUser = new Map<
  string,
  { accountId: string; epoch: number; sessionId: string | null }
>();
let activeSetupUserScope: string | null = null;
let lastObservedAuthUserId: string | null | undefined = undefined;
/**
 * The Supabase session id of the last auth event that was observed.
 *
 * It tells two logins of the same user apart: a refreshed token keeps the session id,
 * while a new login replaces it. `undefined` means "not known yet", which is different
 * from `null`, which means "known to be gone".
 */
let lastObservedAuthSessionId: string | null | undefined = undefined;
let authListenerSubscription: { unsubscribe?: () => void } | null = null;

function notifyQrReconnectListeners(): void {
  for (const listener of setupQrReconnectListeners) {
    listener();
  }
}

/**
 * Moves the attempt counter of one owner scope.
 *
 * Every attempt moves it, so a guard that was captured for an earlier attempt stops
 * answering "yes" as soon as a newer attempt starts, no matter which component
 * instance the newer attempt was started from.
 */
function bumpSetupQrAttemptSeq(userScopeKey: string): void {
  userQrAttemptSeqs.set(userScopeKey, (userQrAttemptSeqs.get(userScopeKey) ?? 0) + 1);
}

function invalidateUserSetupSession(
  userScopeKey: string,
  options?: { clearActiveIfMatching?: boolean },
): void {
  userSessionEpochs.set(userScopeKey, (userSessionEpochs.get(userScopeKey) ?? 0) + 1);
  // Every attempt that ran under the ended session is dead, so the attempt counter of
  // this scope moves with the epoch. A new session starts its attempts from a counter
  // no earlier capture can match.
  bumpSetupQrAttemptSeq(userScopeKey);
  if (options?.clearActiveIfMatching && activeSetupUserScope === userScopeKey) {
    activeSetupUserScope = null;
  }
  // A provisioned account from the ended session can never be resumed by it.
  pendingProvisionedOnboardingByUser.delete(userScopeKey);
  const lock = setupQrReconnectLocksByUser.get(userScopeKey);
  // A reconnect lock dies with its session, but an onboarding lock outlives it: the
  // `create_and_get_qr` request is still running on the server, so releasing the slot
  // here would let the next session start a duplicate onboarding for the same owner.
  // The lock is released by the request's own `finally` when it settles.
  if (lock && lock.kind === "reconnect") {
    setupQrReconnectLocksByUser.delete(userScopeKey);
  }
  // The epoch of this scope moved, so every reader of it has to look again: an open
  // scanner belongs to the session that just ended and has to be closed.
  notifyQrReconnectListeners();
}

/**
 * The id of the Supabase session a session object belongs to.
 *
 * Two logins of the same user are two different sessions, so the session id is what
 * tells "the owner refreshed their token" apart from "the owner signed in again and the
 * old session is over". The client exposes that id either directly on the session or
 * inside the access token, so both are read here.
 */
function extractSupabaseSessionId(
  session:
    | Session
    | { user?: { id?: string | null } | null; session_id?: unknown; access_token?: unknown }
    | null,
): string | null {
  if (!session) return null;
  const directSessionId = (session as { session_id?: unknown }).session_id;
  if (typeof directSessionId === "string" && directSessionId.length > 0) {
    return directSessionId;
  }
  const accessToken = (session as { access_token?: unknown }).access_token;
  if (typeof accessToken !== "string") return null;
  const segments = accessToken.split(".");
  if (segments.length !== 3) return null;
  try {
    const normalized = segments[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const payload = JSON.parse(atob(padded)) as { session_id?: unknown };
    return typeof payload.session_id === "string" && payload.session_id.length > 0
      ? payload.session_id
      : null;
  } catch {
    return null;
  }
}

function handleSetupAuthStateChange(
  event: AuthChangeEvent,
  session: { user?: { id?: string | null } | null; session_id?: unknown; access_token?: unknown } | null,
): void {
  const nextUserId =
    typeof session?.user?.id === "string" && session.user.id.length > 0
      ? session.user.id
      : null;
  const nextSessionId = extractSupabaseSessionId(session);

  if (event === "SIGNED_OUT") {
    const outgoingUserId =
      lastObservedAuthUserId ??
      (activeSetupUserScope !== null && activeSetupUserScope !== ANONYMOUS_QR_RECONNECT_SCOPE
        ? activeSetupUserScope
        : null);
    lastObservedAuthUserId = null;
    lastObservedAuthSessionId = null;
    if (outgoingUserId) {
      invalidateUserSetupSession(outgoingUserId, { clearActiveIfMatching: true });
    }
    return;
  }

  if (
    lastObservedAuthUserId !== undefined &&
    lastObservedAuthUserId !== null &&
    lastObservedAuthUserId !== nextUserId
  ) {
    invalidateUserSetupSession(lastObservedAuthUserId, { clearActiveIfMatching: true });
  } else if (
    nextUserId !== null &&
    lastObservedAuthUserId === nextUserId &&
    typeof lastObservedAuthSessionId === "string" &&
    typeof nextSessionId === "string" &&
    lastObservedAuthSessionId !== nextSessionId
  ) {
    // The same user signed in again, so the session that started the pending work is
    // over. A refreshed token keeps the session id and does not end up here.
    invalidateUserSetupSession(nextUserId);
  }
  lastObservedAuthUserId = nextUserId;
  lastObservedAuthSessionId = nextSessionId;
}

function ensureSetupAuthListener(): void {
  if (typeof window === "undefined" || authListenerSubscription !== null) return;
  if (typeof supabase?.auth?.onAuthStateChange !== "function") return;
  const result = supabase.auth.onAuthStateChange((event, session) => {
    handleSetupAuthStateChange(event, session);
  });
  authListenerSubscription = result?.data?.subscription ?? {};
}

function subscribeQrReconnectLock(listener: () => void): () => void {
  setupQrReconnectListeners.add(listener);
  return () => {
    setupQrReconnectListeners.delete(listener);
  };
}

function tryAcquireSetupQrReconnectLock(
  userScopeKey: string,
  accountId: string,
): (() => void) | null {
  if (setupQrReconnectLocksByUser.has(userScopeKey)) return null;
  const token = Symbol(accountId);
  setupQrReconnectLocksByUser.set(userScopeKey, { kind: "reconnect", accountId, token });
  // Taking the slot starts an attempt, so the attempt counter of this owner moves: a
  // result that belongs to an earlier attempt can no longer be applied, not even when
  // the earlier attempt was started by a component instance that has been unmounted.
  bumpSetupQrAttemptSeq(userScopeKey);
  notifyQrReconnectListeners();
  return () => {
    const current = setupQrReconnectLocksByUser.get(userScopeKey);
    if (current?.token !== token) return;
    setupQrReconnectLocksByUser.delete(userScopeKey);
    notifyQrReconnectListeners();
  };
}

/**
 * Takes the same per-owner slot as a reconnect, so a `create_and_get_qr` and a
 * `reconnect_qr` exclude each other across remounts: whichever started first holds the
 * slot until it settles.
 */
function tryAcquireSetupQrOnboardingLock(userScopeKey: string): (() => void) | null {
  if (setupQrReconnectLocksByUser.has(userScopeKey)) return null;
  const token = Symbol("qr-onboarding");
  setupQrReconnectLocksByUser.set(userScopeKey, { kind: "onboarding", token });
  // An onboarding is an attempt of its own, so it moves the attempt counter too: the
  // result of a reconnect that is still running must not be applied after it.
  bumpSetupQrAttemptSeq(userScopeKey);
  notifyQrReconnectListeners();
  return () => {
    const current = setupQrReconnectLocksByUser.get(userScopeKey);
    if (current?.token !== token) return;
    setupQrReconnectLocksByUser.delete(userScopeKey);
    notifyQrReconnectListeners();
  };
}

/**
 * Keeps a provisioned account id for an onboarding that resolved while unmounted.
 *
 * The id is stored against the epoch the request captured, not against the epoch of
 * the moment it is stored: a session that ended while the request was running must
 * not hand a provisioned account to the next session.
 */
function storePendingProvisionedOnboarding(
  userScopeKey: string,
  accountId: string,
  capturedEpoch: number,
  sessionId: string | null,
): void {
  if ((userSessionEpochs.get(userScopeKey) ?? 0) !== capturedEpoch) return;
  pendingProvisionedOnboardingByUser.set(userScopeKey, {
    accountId,
    epoch: capturedEpoch,
    sessionId,
  });
  notifyQrReconnectListeners();
}

/**
 * The provisioned account id of an onboarding that resolved while its component was
 * unmounted, or null when there is none or when it belongs to an ended session.
 *
 * The entry is only read here. It survives until the scanner completes, the owner
 * dismisses it, or the session ends, so a visit that leaves the scanner alone does
 * not lose the provisioned account.
 */
function readPendingProvisionedOnboarding(userScopeKey: string): string | null {
  const pending = pendingProvisionedOnboardingByUser.get(userScopeKey);
  if (!pending) return null;
  // The owner signed out or switched users while the onboarding was running, so the
  // provisioned account belongs to a session that no longer exists.
  if ((userSessionEpochs.get(userScopeKey) ?? 0) !== pending.epoch) return null;
  return pending.accountId;
}

/**
 * Drops a provisioned account id that was never scanned.
 *
 * Only the account that was actually handled is dropped, so an older scanner closing
 * cannot wipe a newer provisioned account.
 */
function clearPendingProvisionedOnboarding(
  userScopeKey: string,
  expectedAccountId: string,
): void {
  const pending = pendingProvisionedOnboardingByUser.get(userScopeKey);
  if (!pending || pending.accountId !== expectedAccountId) return;
  pendingProvisionedOnboardingByUser.delete(userScopeKey);
  notifyQrReconnectListeners();
}

/** The outcome of a bounded live-session read. */
type LiveSessionRead = { ok: true; session: Session | null } | { ok: false };

/**
 * Reads the live authenticated session under a bounded deadline.
 *
 * A read that never settles would hold the caller's QR slot forever, so it is bounded
 * and fails closed: a session that cannot be read is a session that cannot be confirmed.
 */
async function readLiveSessionBounded(): Promise<LiveSessionRead> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<{ ok: false }>((resolve) => {
    timeoutId = setTimeout(() => resolve({ ok: false }), LIVE_SESSION_READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      supabase.auth
        .getSession()
        .then((result) => ({ ok: true as const, session: result.data?.session ?? null })),
      timeoutPromise,
    ]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

/** A live-session verification, plus the id of the session that was read. */
type LiveSessionVerification = QrLiveSessionCheck & { sessionId: string | null };

/** The outcome of a verification whose session is gone or belongs to somebody else. */
function endedSessionOutcome(): LiveSessionVerification {
  return { status: "ended", active: false, accessToken: null, sessionId: null };
}

/**
 * The outcome of a verification whose session could not be read.
 *
 * A read that fails is not a proof that the session is over, so the session is reported
 * as unavailable unless its scope was invalidated while the read was in flight.
 */
function unreadableSessionOutcome(isScopeIntact: () => boolean): LiveSessionVerification {
  return {
    status: isScopeIntact() ? "unavailable" : "ended",
    active: false,
    accessToken: null,
    sessionId: null,
  };
}

/**
 * Whether the provisioned account that is waiting to be scanned belongs to a session
 * that was replaced by a new login of the same owner.
 */
function pendingBelongsToAnotherSession(
  userScopeKey: string,
  liveSessionId: string | null,
): boolean {
  if (!liveSessionId) return false;
  const pending = pendingProvisionedOnboardingByUser.get(userScopeKey);
  if (!pending?.sessionId) return false;
  return pending.sessionId !== liveSessionId;
}

/**
 * Verifies that the live authenticated session still belongs to the owner that started
 * a request.
 *
 * The scope and epoch captured when the request started are checked before the session
 * read and again once it settles, because a session that ends while the read is in
 * flight must not pass the guard even when the read still answers with the same user id.
 *
 * The outcome distinguishes three cases, because they need different handling:
 * `active` (the session is the owner's), `ended` (it is gone, or it belongs to somebody
 * else) and `unavailable` (it could not be read at all, so it is neither confirmed nor
 * refuted).
 */
async function verifyLiveSession(
  startUserScope: string,
  startUserEpoch: number,
  expectedUserId: string | null,
): Promise<LiveSessionVerification> {
  const isScopeIntact = () =>
    activeSetupUserScope === startUserScope &&
    (userSessionEpochs.get(startUserScope) ?? 0) === startUserEpoch;
  if (!isScopeIntact()) return endedSessionOutcome();
  if (typeof supabase?.auth?.getSession !== "function") {
    return { status: "active", active: true, accessToken: null, sessionId: null };
  }
  let liveSession: LiveSessionRead;
  try {
    liveSession = await readLiveSessionBounded();
  } catch {
    return unreadableSessionOutcome(isScopeIntact);
  }
  if (!liveSession.ok) return unreadableSessionOutcome(isScopeIntact);
  if (!isScopeIntact()) return endedSessionOutcome();
  const liveUserId =
    typeof liveSession.session?.user?.id === "string" ? liveSession.session.user.id : null;
  if (liveUserId !== expectedUserId) {
    // The live session belongs to somebody else. The auth event was not observed, so
    // this is the only place that can tell the two apart, and the owner's scope has to
    // be invalidated for an open scanner to be closed.
    invalidateUserSetupSession(startUserScope);
    return endedSessionOutcome();
  }
  const liveSessionId = extractSupabaseSessionId(liveSession.session);
  if (pendingBelongsToAnotherSession(startUserScope, liveSessionId)) {
    // The provisioned account belongs to a session that was replaced by a new login of
    // the same user, so it is dropped with the session that created it.
    invalidateUserSetupSession(startUserScope);
    return endedSessionOutcome();
  }
  const accessToken =
    typeof liveSession.session?.access_token === "string" ? liveSession.session.access_token : null;
  return { status: "active", active: true, accessToken, sessionId: liveSessionId };
}

export default function Setup() {
  const { t } = useTranslation("whatsapp");
  const {
    accounts,
    isLoading: accountsLoading,
    isError: accountsError = false,
    refetch: refetchAccounts,
    accountsQueryKey,
    userId: messagingUserId,
  } = useMessagingAccounts();
  const queryUserId =
    Array.isArray(accountsQueryKey) && typeof accountsQueryKey[1] === "string"
      ? accountsQueryKey[1]
      : undefined;
  const userScopeKey =
    (typeof messagingUserId === "string" && messagingUserId.length > 0 ? messagingUserId : undefined) ??
    queryUserId ??
    ANONYMOUS_QR_RECONNECT_SCOPE;
  const location = useLocation();
  const navigate = useNavigate();
  const navigationContext = useContext(UNSAFE_NavigationContext);
  const dataRouterContext = useContext(UNSAFE_DataRouterContext);
  const dataRouterState = useContext(UNSAFE_DataRouterStateContext);
  const queryClient = useContext(QueryClientContext);
  const [searchParams] = useSearchParams();
  const isMountedRef = useRef(true);
  // Disconnected ids whose `?account=` cleanup could not be written yet because the Data
  // Router was busy. They are flushed once it settles instead of being dropped.
  const pendingDisconnectedIdsRef = useRef<Set<string>>(new Set());
  // Tracks which queued disconnect ids have been evicted from active `accounts`, so an
  // in-flight microtask before cache eviction never looks like a reconnect.
  const observedDisconnectedInAccountsRef = useRef<Set<string>>(new Set());
  const [disconnectedSwitchIds, setDisconnectedSwitchIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const disconnectedSwitchIdsRef = useRef<ReadonlySet<string>>(disconnectedSwitchIds);
  // Reconnected ids still waiting for the accounts refetch to deliver their active row.
  // URL cleanup is already cancelled, while active controls stay gated until the list updates.
  const [pendingReconnectRefreshIds, setPendingReconnectRefreshIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const accountsSnapshotRef = useRef<AccountsSnapshot>({
    accounts,
    isLoading: accountsLoading,
    isError: accountsError,
  });
  const accountsQueryKeyRef = useRef<QueryKey | undefined>(accountsQueryKey);
  // Owned in a module-level store above the Setup route so an in-flight reconnect_qr
  // lock survives Connect-tab switches, setupScopeKey changes, and route navigation away
  // from and back to Setup, while staying isolated per authenticated user.
  const prevUserScopeRef = useRef(userScopeKey);
  const mountedScopeSyncedRef = useRef(false);
  const getQrReconnectingIdSnapshot = useCallback(() => {
    const lock = setupQrReconnectLocksByUser.get(userScopeKey);
    return lock && lock.kind === "reconnect" ? lock.accountId : null;
  }, [userScopeKey]);
  const qrReconnectingId = useSyncExternalStore(
    subscribeQrReconnectLock,
    getQrReconnectingIdSnapshot,
    getQrReconnectingIdSnapshot,
  );
  const getQrOnboardingBusySnapshot = useCallback(() => {
    const lock = setupQrReconnectLocksByUser.get(userScopeKey);
    return Boolean(lock && lock.kind === "onboarding");
  }, [userScopeKey]);
  const qrOnboardingBusy = useSyncExternalStore(
    subscribeQrReconnectLock,
    getQrOnboardingBusySnapshot,
    getQrOnboardingBusySnapshot,
  );
  const getSessionEpochSnapshot = useCallback(
    () => userSessionEpochs.get(userScopeKey) ?? 0,
    [userScopeKey],
  );
  // The epoch of the session the owner is working under. It moves whenever that
  // session is invalidated, so a scanner that was opened under an older epoch belongs
  // to a session that is no longer the owner's.
  const sessionEpoch = useSyncExternalStore(
    subscribeQrReconnectLock,
    getSessionEpochSnapshot,
    getSessionEpochSnapshot,
  );
  // The QR attempts of the scope this page renders for are counted above the
  // component, so a route remount does not hand a superseded attempt a fresh counter.
  const tryAcquireQrReconnectLock = useCallback(
    (accountId: string) => tryAcquireSetupQrReconnectLock(userScopeKey, accountId),
    [userScopeKey],
  );
  const tryAcquireQrOnboardingLock = useCallback(
    () => tryAcquireSetupQrOnboardingLock(userScopeKey),
    [userScopeKey],
  );
  const getPendingProvisionedAccountIdSnapshot = useCallback(
    () => readPendingProvisionedOnboarding(userScopeKey),
    [userScopeKey],
  );
  // The provisioned account that is still waiting to be scanned. It is exposed
  // reactively so the scanner opens for it as soon as it exists, and stops opening
  // once it is paired, dismissed, or dropped with the session.
  const pendingProvisionedAccountId = useSyncExternalStore(
    subscribeQrReconnectLock,
    getPendingProvisionedAccountIdSnapshot,
    getPendingProvisionedAccountIdSnapshot,
  );
  const clearProvisionedAccountId = useCallback(
    (expectedAccountId: string) =>
      clearPendingProvisionedOnboarding(userScopeKey, expectedAccountId),
    [userScopeKey],
  );
  const captureSessionGuard = useCallback(() => {
    const startUserScope = userScopeKey;
    const startUserEpoch = userSessionEpochs.get(startUserScope) ?? 0;
    return () =>
      activeSetupUserScope === startUserScope &&
      (userSessionEpochs.get(startUserScope) ?? 0) === startUserEpoch;
  }, [userScopeKey]);
  /**
   * A guard for a result that belongs to one attempt and to no later one.
   *
   * It answers "yes" only while the scope, the session epoch and the attempt counter
   * are all the ones the attempt started under. A newer reconnect, a newer onboarding
   * or a scope that moved on makes it answer "no", so a superseded result is dropped
   * instead of shown.
   *
   * The attempt counter is read from the store above the component, so an attempt that
   * was started before the owner left the route is still recognised as superseded
   * after the owner comes back and starts a new one.
   */
  const captureAttemptGuard = useCallback(() => {
    const startUserScope = userScopeKey;
    const startUserEpoch = userSessionEpochs.get(startUserScope) ?? 0;
    const startAttemptSeq = userQrAttemptSeqs.get(startUserScope) ?? 0;
    return () =>
      activeSetupUserScope === startUserScope &&
      (userSessionEpochs.get(startUserScope) ?? 0) === startUserEpoch &&
      (userQrAttemptSeqs.get(startUserScope) ?? 0) === startAttemptSeq;
  }, [userScopeKey]);
  /**
   * Moves the attempt counter of the owner this page renders for.
   *
   * A scanner that is opened for a provisioned account is an attempt of its own, so it
   * has to supersede the attempt whose result is still on its way.
   */
  const bumpQrAttempt = useCallback(
    () => bumpSetupQrAttemptSeq(userScopeKey),
    [userScopeKey],
  );
  /**
   * A guard for a request whose result must not outlive the session that started it.
   *
   * It checks the scope and epoch captured when the request started AND the live
   * authenticated session, because the last user to render Setup is not necessarily the
   * user the live session belongs to: the owner can sign out or switch users while Setup
   * is unmounted, and the auth event may never reach this page.
   */
  const captureLiveSessionGuard = useCallback((): QrOnboardingSession => {
    const startUserScope = userScopeKey;
    const startUserEpoch = userSessionEpochs.get(startUserScope) ?? 0;
    const expectedUserId =
      startUserScope === ANONYMOUS_QR_RECONNECT_SCOPE ? null : startUserScope;
    // The session id of the session that was verified. A later verification that reads a
    // different session id means the owner signed in again, so the session that started
    // this request is over.
    let verifiedSessionId: string | null | undefined = undefined;
    return {
      verify: async (): Promise<QrLiveSessionCheck> => {
        const result = await verifyLiveSession(startUserScope, startUserEpoch, expectedUserId);
        if (result.status !== "active") return result;
        const liveSessionId = result.sessionId;
        if (liveSessionId !== null) {
          if (
            typeof verifiedSessionId === "string" &&
            verifiedSessionId !== liveSessionId
          ) {
            // The same user, but a different session: the session that started this
            // request is over, so its result must not be applied.
            invalidateUserSetupSession(startUserScope);
            return { status: "ended", active: false, accessToken: null };
          }
          verifiedSessionId = liveSessionId;
        }
        return result;
      },
      // The provisioned account is bound to the epoch the request captured, so it can
      // never be handed to a session that started after this one.
      reportProvisionedAccount: (accountId: string) => {
        storePendingProvisionedOnboarding(
          startUserScope,
          accountId,
          startUserEpoch,
          verifiedSessionId ?? null,
        );
      },
    };
  }, [userScopeKey]);
  const qrReconnectLock = useMemo<WhatsAppQrReconnectLock>(
    () => ({
      reconnectingId: qrReconnectingId,
      tryAcquire: tryAcquireQrReconnectLock,
      captureSessionGuard,
      captureAttemptGuard,
      captureLiveSessionGuard,
      onboardingBusy: qrOnboardingBusy,
      tryAcquireOnboarding: tryAcquireQrOnboardingLock,
      bumpAttempt: bumpQrAttempt,
      pendingProvisionedAccountId,
      clearProvisionedAccount: clearProvisionedAccountId,
      sessionEpoch,
    }),
    [
      bumpQrAttempt,
      captureAttemptGuard,
      captureLiveSessionGuard,
      captureSessionGuard,
      clearProvisionedAccountId,
      pendingProvisionedAccountId,
      qrOnboardingBusy,
      qrReconnectingId,
      sessionEpoch,
      tryAcquireQrOnboardingLock,
      tryAcquireQrReconnectLock,
    ],
  );
  const blockedCleanupTokenRef = useRef<string | null>(null);
  // The location key of the automatic cleanup replace this page wrote, plus the account it
  // was clearing. A reconnect that lands before that navigation commits supersedes it with
  // an account-preserving replace, so the filter survives for the number that came back.
  // `restoreOnCommit` marks a cleanup that a blocker holds: it cannot be rewritten while the
  // user answers the blocker, so the account filter is restored once that cleanup commits.
  const cleanupNavigationRef = useRef<CleanupNavigation | null>(null);
  const clearDisconnectMarkers = useCallback((accountIds: readonly string[]) => {
    if (accountIds.length === 0) return;
    const queuedIds = pendingDisconnectedIdsRef.current;
    const observedDisconnectedIds = observedDisconnectedInAccountsRef.current;
    const nextDisconnectedRef = new Set(disconnectedSwitchIdsRef.current);
    for (const id of accountIds) {
      queuedIds.delete(id);
      observedDisconnectedIds.delete(id);
      nextDisconnectedRef.delete(id);
      if (blockedCleanupTokenRef.current?.endsWith(`:${id}`)) {
        blockedCleanupTokenRef.current = null;
      }
    }
    disconnectedSwitchIdsRef.current = nextDisconnectedRef;
    setDisconnectedSwitchIds((prev) => {
      const next = new Set(prev);
      let changed = false;
      for (const id of accountIds) {
        if (next.delete(id)) changed = true;
      }
      return changed ? next : prev;
    });
  }, []);
  const registerPendingDisconnect = useCallback((accountId: string) => {
    if (!isMountedRef.current) return;
    if (!pendingDisconnectedIdsRef.current.has(accountId)) {
      observedDisconnectedInAccountsRef.current.delete(accountId);
    }
    pendingDisconnectedIdsRef.current.add(accountId);
    if (!disconnectedSwitchIdsRef.current.has(accountId)) {
      const nextRef = new Set(disconnectedSwitchIdsRef.current);
      nextRef.add(accountId);
      disconnectedSwitchIdsRef.current = nextRef;
    }
    setDisconnectedSwitchIds((prev) => {
      if (prev.has(accountId)) return prev;
      const next = new Set(prev);
      next.add(accountId);
      return next;
    });
    setPendingReconnectRefreshIds((prev) => {
      if (!prev.has(accountId)) return prev;
      const next = new Set(prev);
      next.delete(accountId);
      return next;
    });
  }, []);
  const markDisconnectedAccountEvicted = useCallback((accountId: string) => {
    if (!isMountedRef.current) return;
    if (
      pendingDisconnectedIdsRef.current.has(accountId) ||
      disconnectedSwitchIdsRef.current.has(accountId)
    ) {
      observedDisconnectedInAccountsRef.current.add(accountId);
    }
  }, []);
  const { mutateAsync: disconnectForSwitch } = useWhatsAppDisconnect({
    onBeforeRefresh: registerPendingDisconnect,
    onAccountEvicted: markDisconnectedAccountEvicted,
  });
  const setupPathnameRef = useRef(location.pathname);
  const locationRef = useRef<LiveRouterLocation>({
    pathname: location.pathname,
    search: location.search,
    hash: location.hash,
    state: location.state,
    key: location.key,
  });
  const navigateRef = useRef(navigate);
  const navigationContextRef = useRef(navigationContext);
  const dataRouterContextRef = useRef(dataRouterContext);
  // The `location.key` of the pending navigation this page's tab control wrote, so a later
  // tab click can tell its own in-flight navigation from an external one even at the same URL.
  const tabNavigationKeyRef = useRef<string | null>(null);
  // A tab click that arrived while an external navigation was still loading. It is applied
  // once that navigation commits, because writing over it would clobber its history entry.
  const queuedTabRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    ensureSetupAuthListener();
    const prevScope = prevUserScopeRef.current;
    prevUserScopeRef.current = userScopeKey;
    const isInitialSync = !mountedScopeSyncedRef.current;
    mountedScopeSyncedRef.current = true;
    const previousActiveScope = activeSetupUserScope;

    if (isInitialSync || prevScope !== userScopeKey) {
      activeSetupUserScope = userScopeKey;
      lastObservedAuthUserId = userScopeKey !== ANONYMOUS_QR_RECONNECT_SCOPE ? userScopeKey : null;
      // The session of the new scope is unknown until an auth event reports it, so the
      // previous scope's session id must not be compared against it.
      lastObservedAuthSessionId = undefined;
    }
    if (prevScope !== userScopeKey) {
      invalidateUserSetupSession(prevScope);
    }
    if (
      previousActiveScope !== null &&
      previousActiveScope !== userScopeKey &&
      previousActiveScope !== prevScope
    ) {
      invalidateUserSetupSession(previousActiveScope);
    }
    setupPathnameRef.current = location.pathname;
    locationRef.current = {
      pathname: location.pathname,
      search: location.search,
      hash: location.hash,
      state: location.state,
      key: location.key,
    };
    navigateRef.current = navigate;
    navigationContextRef.current = navigationContext;
    dataRouterContextRef.current = dataRouterContext;
    disconnectedSwitchIdsRef.current = disconnectedSwitchIds;
    accountsSnapshotRef.current = {
      accounts,
      isLoading: accountsLoading,
      isError: accountsError,
    };
    accountsQueryKeyRef.current = accountsQueryKey;
  });

  useEffect(() => {
    isMountedRef.current = true;
    // The ref objects are never reassigned, so the queued ids captured here are the ones to drop.
    const pendingDisconnectedIds = pendingDisconnectedIdsRef.current;
    const observedDisconnectedInAccounts = observedDisconnectedInAccountsRef.current;
    const queuedTab = queuedTabRef;
    const tabNavigationKey = tabNavigationKeyRef;
    const blockedCleanupToken = blockedCleanupTokenRef;
    const cleanupNavigation = cleanupNavigationRef;
    return () => {
      isMountedRef.current = false;
      pendingDisconnectedIds.clear();
      observedDisconnectedInAccounts.clear();
      queuedTab.current = null;
      tabNavigationKey.current = null;
      blockedCleanupToken.current = null;
      cleanupNavigation.current = null;
    };
  }, []);

  const resolveSetupLocation = useCallback(
    (options?: { allowPendingSamePage?: boolean }): LiveRouterLocation | null => {
      const allowPendingSamePage = options?.allowPendingSamePage ?? false;
      const dataContext = dataRouterContextRef.current;
      const navContext = navigationContextRef.current;
      const basename = dataContext?.basename || navContext?.basename || "/";
      const setupPathname = setupPathnameRef.current;

      if (dataContext) {
        const { navigation, blockers } = dataContext.router.state;
        // A replace written under a blocker resets it and throws away the user's answer.
        if (hasActiveBlocker(blockers)) return null;
        // A submission is the user's own in-flight action; never write over it.
        if (navigation.state === "submitting") return null;
        if (navigation.state === "loading") {
          // Only an explicit user action on this page may read the in-flight URL, and only
          // when that navigation stays on Setup.
          if (!allowPendingSamePage || !navigation.location) return null;
          return asSetupLocation(navigation.location, basename, setupPathname);
        }
      }

      const rawLocation = dataContext
        ? dataContext.router.state.location
        : readNavigatorLocation(navContext?.navigator);
      if (!rawLocation) {
        return locationRef.current.pathname === setupPathname ? locationRef.current : null;
      }
      return asSetupLocation(rawLocation, basename, setupPathname);
    },
    [],
  );

  const replaceLiveLocationSearch = useCallback((liveLocation: LiveRouterLocation, nextParams: URLSearchParams) => {
    const nextSearch = nextParams.toString();
    navigateRef.current(
      {
        pathname: liveLocation.pathname,
        search: nextSearch ? `?${nextSearch}` : "",
        hash: liveLocation.hash,
      },
      { replace: true, state: liveLocation.state },
    );
  }, []);

  /**
   * Writes a Setup URL and records the navigation this page owns, so a reconnect that lands
   * before it commits can supersede it instead of dropping `?account=`.
   *
   * A blocked navigation never reaches `router.state.navigation` — it waits inside the
   * router's blocker map — so both places are read for the key of the write that just
   * happened. `cleanedAccountId` is the account the write removed from the URL, or null when
   * the write did not clean an account up and therefore owns no cleanup.
   */
  const replaceWithCleanupTracking = useCallback(
    (
      liveLocation: LiveRouterLocation,
      nextParams: URLSearchParams,
      cleanedAccountId: string | null,
    ): string | null => {
      const dataContext = dataRouterContextRef.current;
      const prevNavigationKey = dataContext?.router.state.navigation.location?.key ?? null;
      const prevBlockerLocations = collectActiveBlockerLocations(
        dataContext?.router.state.blockers,
      );
      const prevBlockerKeys = new Set(prevBlockerLocations.keys());
      // A write that supersedes this page's own pending cleanup inherits its ownership: the
      // new destination is account-free as well, so the cleanup is still pending.
      const ownedCleanup = cleanupNavigationRef.current;
      const supersededCleanup =
        ownedCleanup &&
        (prevNavigationKey === ownedCleanup.key || prevBlockerLocations.has(ownedCleanup.key))
          ? ownedCleanup
          : null;
      replaceLiveLocationSearch(liveLocation, nextParams);
      const routerState = dataContext?.router.state;
      let trackedKey: string | null = null;
      const pendingNavigation = routerState?.navigation;
      if (pendingNavigation?.state === "loading") {
        const pendingKey = pendingNavigation.location?.key ?? null;
        if (pendingKey && pendingKey !== prevNavigationKey) trackedKey = pendingKey;
      }
      if (!trackedKey) {
        trackedKey = findBlockedNavigationKey(routerState?.blockers, prevBlockerKeys);
      }
      // A destination that keeps `?account=` carries no cleanup, so it inherits none either.
      const inheritedAccountId = nextParams.has("account")
        ? null
        : supersededCleanup?.accountId ?? null;
      const cleanupAccountId = cleanedAccountId ?? inheritedAccountId;
      cleanupNavigationRef.current =
        trackedKey && cleanupAccountId
          ? {
              key: trackedKey,
              accountId: cleanupAccountId,
              destinationSearch: nextParams.toString(),
              // The same cleanup continues under the new key, so a reconnect that already
              // marked it for restoration still applies.
              restoreOnCommit: supersededCleanup?.restoreOnCommit ?? false,
              blockerProceeding: false,
            }
          : null;
      return trackedKey;
    },
    [replaceLiveLocationSearch],
  );

  /**
   * Supersedes an in-flight automatic cleanup replace for a number that just reconnected.
   *
   * The cleanup navigation drops `?account=` from its destination, so committing it after a
   * successful reconnect would strip the filter from a number that is active again. Only the
   * navigation this page wrote is superseded — an external navigation stays untouched.
   */
  const supersedeInFlightCleanupNavigation = useCallback(
    (accountId: string) => {
      const cleanupNavigation = cleanupNavigationRef.current;
      if (!cleanupNavigation || cleanupNavigation.accountId !== accountId) return;
      const routerState = dataRouterContextRef.current?.router.state;
      if (!routerState) return;
      // A blocked cleanup waits inside the router's blocker map. Writing over it now would
      // reset the blocker and throw away the user's answer, so the filter is restored once
      // that cleanup commits instead.
      if (findActiveBlockerForKey(routerState.blockers, cleanupNavigation.key)) {
        cleanupNavigation.restoreOnCommit = true;
        return;
      }
      const navigation = routerState.navigation;
      const pendingLocation =
        navigation?.state === "loading" ? navigation.location : undefined;
      if (!pendingLocation || pendingLocation.key !== cleanupNavigation.key) return;
      // The pending destination is this page's own cleanup, so reading and rewriting the
      // in-flight URL is safe — but only while that navigation still points at Setup.
      const liveLocation = resolveSetupLocation({ allowPendingSamePage: true });
      if (!liveLocation) return;
      const nextParams = new URLSearchParams(liveLocation.search);
      nextParams.set("account", accountId);
      // The cleanup can be a tab write this page owns, so its tab ownership moves with it.
      const wasOwnTab = tabNavigationKeyRef.current === cleanupNavigation.key;
      cleanupNavigationRef.current = null;
      replaceLiveLocationSearch(liveLocation, nextParams);
      if (wasOwnTab) {
        const nextNavigation = dataRouterContextRef.current?.router.state.navigation;
        tabNavigationKeyRef.current =
          nextNavigation?.state === "loading" ? nextNavigation.location?.key ?? null : null;
      }
    },
    [replaceLiveLocationSearch, resolveSetupLocation],
  );

  const handleAccountReconnected = useCallback(
    (accountId: string) => {
      if (!isMountedRef.current) return;
      clearDisconnectMarkers([accountId]);
      // A cleanup replace still waiting on a loader would commit without `?account=` and
      // drop the filter from the number that just reconnected.
      supersedeInFlightCleanupNavigation(accountId);
      const isAlreadyActive = accountsSnapshotRef.current.accounts.some(
        (account) => account.platform === "whatsapp" && account.id === accountId,
      );
      if (!isAlreadyActive) {
        setPendingReconnectRefreshIds((prev) => {
          if (prev.has(accountId)) return prev;
          const next = new Set(prev);
          next.add(accountId);
          return next;
        });
      }
    },
    [clearDisconnectMarkers, supersedeInFlightCleanupNavigation],
  );

  /** The committed Setup location, or null when the router currently sits on another route. */
  const readCommittedSetupLocation = useCallback((): LiveRouterLocation | null => {
    const dataContext = dataRouterContextRef.current;
    const navContext = navigationContextRef.current;
    const basename = dataContext?.basename || navContext?.basename || "/";
    const setupPathname = setupPathnameRef.current;
    const rawLocation = dataContext
      ? dataContext.router.state.location
      : readNavigatorLocation(navContext?.navigator);
    if (!rawLocation) {
      return locationRef.current.pathname === setupPathname ? locationRef.current : null;
    }
    return asSetupLocation(rawLocation, basename, setupPathname);
  }, []);

  const reconcileReactivatedDisconnects = useCallback(
    (override?: AccountsSnapshot & { trackedIds?: ReadonlySet<string> }) => {
      if (!isMountedRef.current) return;
      const queuedIds = pendingDisconnectedIdsRef.current;
      const observedDisconnectedIds = observedDisconnectedInAccountsRef.current;
      const trackedIds = override?.trackedIds ?? disconnectedSwitchIdsRef.current;
      if (queuedIds.size === 0 && trackedIds.size === 0) {
        observedDisconnectedIds.clear();
        return;
      }

      const snapshot = readLatestSocialAccountsSnapshot(
        queryClient,
        accountsQueryKeyRef.current,
        override ?? accountsSnapshotRef.current,
      );
      if (!snapshot) return;

      const activeWhatsAppIds = new Set(
        snapshot
          .filter((account) => account?.platform === "whatsapp" && account?.is_active !== false)
          .map((account) => account.id)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      );
      const reactivatedIds: string[] = [];

      for (const id of new Set([...queuedIds, ...trackedIds])) {
        if (!activeWhatsAppIds.has(id)) {
          observedDisconnectedIds.add(id);
        } else if (observedDisconnectedIds.has(id)) {
          reactivatedIds.push(id);
        }
      }

      clearDisconnectMarkers(reactivatedIds);
      // The accounts list says the number is active again, so a cleanup that is still waiting
      // on a loader must not commit without `?account=`: it would drop the filter from a
      // number that is live.
      for (const id of reactivatedIds) {
        supersedeInFlightCleanupNavigation(id);
      }
    },
    [clearDisconnectMarkers, queryClient, supersedeInFlightCleanupNavigation],
  );

  const flushPendingDisconnectCleanup = useCallback(() => {
    reconcileReactivatedDisconnects();
    const queuedIds = pendingDisconnectedIdsRef.current;
    if (!isMountedRef.current || queuedIds.size === 0) {
      blockedCleanupTokenRef.current = null;
      return;
    }

    // A loader, a submission, or a blocker owns the next write. Wait until the Data Router
    // settles before discarding queued ids or writing a cleanup navigation — an in-flight
    // external navigation to `?account=<id>` leaves the committed URL unfiltered until commit.
    if (isDataRouterBusy(dataRouterContextRef.current)) return;

    // The queue is only dropped once a *committed* location confirms the cleanup landed, or
    // that the owner moved to another number or route. An unblocked `useBlocker` evaluates
    // every new navigation, so it can block and cancel the cleanup replace itself — the id
    // has to survive that to be retried, or ?account= would strand the page forever.
    const committedLocation = readCommittedSetupLocation();
    const committedAccountId = committedLocation
      ? new URLSearchParams(committedLocation.search).get("account")?.trim() || null
      : null;
    if (!committedAccountId || !queuedIds.has(committedAccountId)) {
      queuedIds.clear();
      observedDisconnectedInAccountsRef.current.clear();
      blockedCleanupTokenRef.current = null;
      return;
    }

    const cleanupToken = `${committedLocation?.key ?? ""}:${committedAccountId}`;
    if (blockedCleanupTokenRef.current !== cleanupToken) {
      blockedCleanupTokenRef.current = null;
    }

    // A persistent blocker already rejected automatic cleanup for this (key, accountId); do not
    // re-prompt the user until they navigate or explicitly click a tab.
    if (blockedCleanupTokenRef.current === cleanupToken) return;

    const liveLocation = resolveSetupLocation();
    if (!liveLocation) return;

    const liveParams = new URLSearchParams(liveLocation.search);
    const currentAccount = liveParams.get("account")?.trim();
    if (!currentAccount || !queuedIds.has(currentAccount)) return;

    liveParams.delete("account");
    // Remember the navigation this cleanup wrote: a reconnect that lands before it commits
    // supersedes it instead of letting it drop `?account=` from a number that is live again.
    replaceWithCleanupTracking(liveLocation, liveParams, currentAccount);
    if (hasActiveBlocker(dataRouterContextRef.current?.router.state.blockers)) {
      blockedCleanupTokenRef.current = cleanupToken;
    }
  }, [
    readCommittedSetupLocation,
    reconcileReactivatedDisconnects,
    replaceWithCleanupTracking,
    resolveSetupLocation,
  ]);

  /** True while the navigation still in flight is one this page's tab control wrote. */
  const isOwnTabNavigationInFlight = useCallback((): boolean => {
    const navigation = dataRouterContextRef.current?.router.state.navigation;
    if (!navigation || navigation.state !== "loading" || !navigation.location) return false;
    const ownKey = tabNavigationKeyRef.current;
    return ownKey !== null && navigation.location.key === ownKey;
  }, []);

  const writeTabSelection = useCallback(
    (tab: string) => {
      reconcileReactivatedDisconnects();
      // A tab click is an explicit action on this page, so the newest one supersedes a
      // same-page loader still in flight instead of being dropped.
      const liveLocation = resolveSetupLocation({ allowPendingSamePage: true });
      if (!liveLocation) return;

      const nextParams = new URLSearchParams(liveLocation.search);
      if (tab === "connect") nextParams.delete("tab");
      else nextParams.set("tab", tab);

      // Fold a queued disconnect cleanup for this id into the same single replace. The id stays
      // queued until the committed location confirms ?account= is gone, so a blocker that
      // cancels this write leaves the cleanup retryable.
      const currentAccount = nextParams.get("account")?.trim();
      const cleanedAccountId =
        currentAccount && pendingDisconnectedIdsRef.current.has(currentAccount)
          ? currentAccount
          : null;
      if (cleanedAccountId) nextParams.delete("account");

      // The tab write can carry the cleanup, so it is tracked like a standalone cleanup: a
      // reconnect that lands before it commits has to keep `?account=` on its destination.
      const trackedKey = replaceWithCleanupTracking(liveLocation, nextParams, cleanedAccountId);
      const pendingNav = dataRouterContextRef.current?.router.state.navigation;
      tabNavigationKeyRef.current =
        trackedKey && pendingNav?.state === "loading" ? trackedKey : null;
    },
    [
      reconcileReactivatedDisconnects,
      replaceWithCleanupTracking,
      resolveSetupLocation,
    ],
  );

  const applyQueuedTab = useCallback(() => {
    reconcileReactivatedDisconnects();
    const queuedTab = queuedTabRef.current;
    if (queuedTab === null || !isMountedRef.current) return;
    if (isDataRouterBusy(dataRouterContextRef.current)) return;
    if (!readCommittedSetupLocation()) {
      queuedTabRef.current = null;
      return;
    }
    queuedTabRef.current = null;
    writeTabSelection(queuedTab);
  }, [readCommittedSetupLocation, reconcileReactivatedDisconnects, writeTabSelection]);

  useEffect(() => {
    reconcileReactivatedDisconnects({
      accounts,
      isLoading: accountsLoading,
      isError: accountsError,
      trackedIds: disconnectedSwitchIds,
    });
  }, [accounts, accountsLoading, accountsError, disconnectedSwitchIds, reconcileReactivatedDisconnects]);

  useEffect(() => {
    flushPendingDisconnectCleanup();
  }, [dataRouterState?.navigation.state, dataRouterState?.blockers, location, flushPendingDisconnectCleanup]);

  /**
   * Restores `?account=` after a cleanup this page owned committed without it while a blocker
   * held it. The number is active again, so the filter the cleanup removed has to come back.
   */
  const restoreAccountAfterCleanupCommit = useCallback(
    (finishedCleanup: CleanupNavigation) => {
      if (!isMountedRef.current) return;
      const accountId = finishedCleanup.accountId;
      // The number is disconnected again: its filter must stay removed.
      if (pendingDisconnectedIdsRef.current.has(accountId)) return;
      if (disconnectedSwitchIdsRef.current.has(accountId)) return;
      if (isDataRouterBusy(dataRouterContextRef.current)) return;
      const liveLocation = resolveSetupLocation();
      if (!liveLocation) return;
      const nextParams = new URLSearchParams(liveLocation.search);
      // Another filter already owns the committed URL; it is not this cleanup's to replace.
      if (nextParams.has("account")) return;
      if (finishedCleanup.blockerProceeding) {
        // A cleanup a blocker let through commits under a new location key, so its own
        // destination is the only identity that commit has.
        if (nextParams.toString() !== finishedCleanup.destinationSearch) return;
      } else if (liveLocation.key !== finishedCleanup.key) {
        // A cleanup that was cancelled or superseded committed under a different key, and
        // that navigation is not this page's to change.
        return;
      }
      nextParams.set("account", accountId);
      replaceLiveLocationSearch(liveLocation, nextParams);
    },
    [replaceLiveLocationSearch, resolveSetupLocation],
  );

  useEffect(() => {
    const router = dataRouterContext?.router;
    if (!router) return;
    // A microtask, not a synchronous call: React Router completes a navigation inside
    // updateState, and a tab that suspends under <Suspense> only commits afterwards.
    return router.subscribe((nextState) => {
      const nextNavKey = nextState.navigation.location?.key ?? null;
      if (
        nextState.navigation.state === "idle" ||
        (tabNavigationKeyRef.current !== null && nextNavKey !== tabNavigationKeyRef.current)
      ) {
        tabNavigationKeyRef.current = null;
      }
      // The cleanup belongs to the navigation it was written for. Once that navigation
      // committed, moved on, or was cancelled, the ownership is dropped: React Router reuses
      // a history entry's key on Back and Forward, so a stale key would make a later POP to
      // that same entry look like this page's own cleanup and hijack the user's Back.
      const cleanupNavigation = cleanupNavigationRef.current;
      let finishedCleanup: CleanupNavigation | null = null;
      if (cleanupNavigation) {
        const blocker = findActiveBlockerForKey(nextState.blockers, cleanupNavigation.key);
        const stillLoading =
          nextState.navigation.state === "loading" &&
          nextState.navigation.location?.key === cleanupNavigation.key;
        // A cleanup a blocker let through commits under a new location key: the router
        // navigates again instead of committing the blocked one.
        if (blocker?.state === "proceeding") {
          cleanupNavigation.blockerProceeding = true;
        }
        if (!stillLoading && !blocker) {
          finishedCleanup = cleanupNavigation;
          cleanupNavigationRef.current = null;
        }
      }
      if (nextState.navigation.state !== "idle") return;
      queueMicrotask(() => {
        // A cleanup that a blocker held until a reconnect landed restores the filter before
        // the deferred tab and the queued cleanup run on top of the committed location.
        if (finishedCleanup?.restoreOnCommit) {
          restoreAccountAfterCleanupCommit(finishedCleanup);
        }
        // The deferred tab goes first: it folds any queued cleanup into its own single write.
        applyQueuedTab();
        flushPendingDisconnectCleanup();
      });
    });
  }, [
    dataRouterContext,
    applyQueuedTab,
    flushPendingDisconnectCleanup,
    restoreAccountAfterCleanupCommit,
  ]);

  const handleSwitchDisconnect = useCallback(
    async (accountId: string) => {
      try {
        await disconnectForSwitch(accountId);
      } catch {
        // useWhatsAppDisconnect's onError already surfaces the failure toast.
        return;
      }
      if (!isMountedRef.current) return;
      registerPendingDisconnect(accountId);
      flushPendingDisconnectCleanup();
    },
    [disconnectForSwitch, flushPendingDisconnectCleanup, registerPendingDisconnect],
  );
  const whatsappAccounts = accounts.filter(
    (account) =>
      account.platform === "whatsapp" &&
      !disconnectedSwitchIds.has(account.id) &&
      !pendingDisconnectedIdsRef.current.has(account.id),
  );
  const rawHasAccountParam = searchParams.has("account");
  const rawRequestedAccountId = rawHasAccountParam ? (searchParams.get("account")?.trim() ?? "") : null;
  // The number was just disconnected and its ?account= cleanup is still waiting on the
  // router, so the URL still names a row the refetch already dropped.
  const isPendingSwitchCleanup = Boolean(
    rawRequestedAccountId &&
      (disconnectedSwitchIds.has(rawRequestedAccountId) ||
        pendingDisconnectedIdsRef.current.has(rawRequestedAccountId)),
  );
  const isPendingReconnectRefresh = Boolean(
    rawRequestedAccountId &&
      pendingReconnectRefreshIds.has(rawRequestedAccountId) &&
      !whatsappAccounts.some((account) => account.id === rawRequestedAccountId) &&
      // A failed accounts refresh can never deliver the reactivated row, so the pending
      // marker must not keep the page scoped: the account lookup error and its Retry are
      // the only way back, and holding the marker would hide both them and the controls.
      !accountsError,
  );
  const isAccountTransitionScoped = isPendingSwitchCleanup || isPendingReconnectRefresh;

  useEffect(() => {
    if (disconnectedSwitchIds.size === 0) return;
    if (isDataRouterBusy(dataRouterContextRef.current)) return;
    if (!rawRequestedAccountId || !disconnectedSwitchIds.has(rawRequestedAccountId)) {
      setDisconnectedSwitchIds(new Set());
    }
  }, [
    dataRouterState?.navigation.state,
    dataRouterState?.blockers,
    disconnectedSwitchIds,
    rawRequestedAccountId,
  ]);

  useEffect(() => {
    if (pendingReconnectRefreshIds.size === 0) return;
    const activeIds = new Set(whatsappAccounts.map((account) => account.id));
    const routerBusy = isDataRouterBusy(dataRouterContextRef.current);
    setPendingReconnectRefreshIds((prev) => {
      const next = new Set(prev);
      let changed = false;
      for (const id of prev) {
        // A failed accounts refresh releases the marker: it can never confirm the
        // reactivated row, so keeping it would strand the page in a scoped state that
        // hides the account error and its Retry action.
        if (
          accountsError ||
          activeIds.has(id) ||
          (!routerBusy && id !== rawRequestedAccountId)
        ) {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [
    accountsError,
    dataRouterState?.navigation.state,
    dataRouterState?.blockers,
    pendingReconnectRefreshIds,
    rawRequestedAccountId,
    whatsappAccounts,
  ]);

  const hasAccountParam = rawHasAccountParam && !isAccountTransitionScoped;
  const requestedAccountId = hasAccountParam ? rawRequestedAccountId : null;
  const requestedAccount =
    hasAccountParam && requestedAccountId
      ? whatsappAccounts.find((account) => account.id === requestedAccountId)
      : undefined;
  const explicitAccountBlank = hasAccountParam && requestedAccountId === "";
  const explicitAccountWaiting = hasAccountParam && !explicitAccountBlank && accountsLoading;
  const explicitAccountError =
    hasAccountParam && !explicitAccountBlank && !accountsLoading && accountsError;
  const explicitAccountMissing =
    hasAccountParam &&
    (explicitAccountBlank || (!accountsLoading && !accountsError && !requestedAccount));

  // When an explicit ?account=<id> was requested, target ONLY that number and never fall back
  // silently to another active number. Defaults apply only when no ?account= param was passed.
  // While a just-disconnected or just-reconnected id's transition is pending the row is absent,
  // so nothing is targeted at all rather than pointing the account tools at a different number.
  const scopedAccounts = isAccountTransitionScoped
    ? []
    : hasAccountParam && requestedAccount
      ? [requestedAccount]
      : whatsappAccounts;
  const primaryAccount = isAccountTransitionScoped
    ? undefined
    : hasAccountParam
      ? requestedAccount
      : [...whatsappAccounts].sort((a, b) => lastConnectedMs(b) - lastConnectedMs(a))[0];
  const diagnosticsAccount = isAccountTransitionScoped
    ? undefined
    : hasAccountParam
      ? requestedAccount
      : whatsappAccounts[0];

  // Kept in the URL so a tab stays linkable and survives a reload — the redirect from the
  // retired /webhooks route depends on it.
  const requested = searchParams.get("tab");
  const activeTab: SetupTab = isSetupTab(requested) ? requested : "connect";

  // While a just-disconnected or just-reconnected id's transition is pending, the URL still names
  // that row. WhatsAppSetup must stay scoped to it: an unscoped render would expose the
  // reconnect and permanent-delete controls of every unrelated number for the whole wait.
  const focusedAccountId = isAccountTransitionScoped
    ? rawRequestedAccountId
    : hasAccountParam
      ? (requestedAccount?.id ?? null)
      : null;
  const accountScopeKey = isAccountTransitionScoped
    ? rawRequestedAccountId
    : hasAccountParam
      ? requestedAccountId
      : "all";
  const setupScopeKey = `${userScopeKey}:${accountScopeKey ?? ""}`;

  const selectTab = (tab: string) => {
    const navigation = dataRouterContextRef.current?.router.state.navigation;
    const hasInFlightNavigation =
      navigation?.state === "loading" || navigation?.state === "submitting";
    if (!hasInFlightNavigation) tabNavigationKeyRef.current = null;
    // A replace may only supersede a navigation this control started. Writing over a PUSH an
    // external <Link> began (an account switch from A to B) would turn that PUSH into a
    // REPLACE and clobber the history entry the owner just created, so that click waits for
    // the navigation to commit and is applied on top of it.
    if (hasInFlightNavigation && !isOwnTabNavigationInFlight()) {
      queuedTabRef.current = tab;
      return;
    }

    queuedTabRef.current = null;
    writeTabSelection(tab);
  };

  return (
    <div className="space-y-6">
      <WhatsAppPageHeader
        icon={Settings2}
        title="Setup"
        description="Connect numbers, manage webhooks, and run diagnostics."
      />

      {explicitAccountWaiting ? (
        <Card role="status">
          <CardContent className="py-8 flex items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span>{t("setup.loadingAccount", "Loading WhatsApp account...")}</span>
          </CardContent>
        </Card>
      ) : explicitAccountError ? (
        <Card role="alert" className="border-destructive/40 bg-destructive/5">
          <CardContent className="py-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="flex items-start gap-3 text-sm">
              <AlertTriangle className="h-5 w-5 text-destructive shrink-0 mt-0.5" aria-hidden="true" />
              <p className="font-medium text-destructive">
                {t("setup.accountLookupFailed", "Could not verify the requested WhatsApp number. Please try again.")}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {refetchAccounts && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => { void refetchAccounts(); }}
                  className="min-h-[44px]"
                >
                  {t("common:retry", "Retry")}
                </Button>
              )}
              <Button asChild variant="outline" size="sm" className="min-h-[44px]">
                <Link to="/messaging/whatsapp/setup">{t("setup.viewAllSetup", "View all WhatsApp setup")}</Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : explicitAccountMissing ? (
        <Card role="alert" className="border-destructive/40 bg-destructive/5">
          <CardContent className="py-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="flex items-start gap-3 text-sm">
              <AlertTriangle className="h-5 w-5 text-destructive shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-1">
                <p className="font-medium text-destructive">
                  {t("setup.requestedAccountUnavailable", "The requested WhatsApp number is unavailable or no longer active.")}
                </p>
                <p className="text-muted-foreground">
                  {t("setup.requestedAccountUnavailableHint", "Open Setup without an account filter to manage active numbers or reconnect it.")}
                </p>
              </div>
            </div>
            <Button asChild variant="outline" size="sm" className="min-h-[44px] w-fit">
              <Link to="/messaging/whatsapp/setup">{t("setup.viewAllSetup", "View all WhatsApp setup")}</Link>
            </Button>
          </CardContent>
        </Card>
      ) : (
        <Tabs value={activeTab} onValueChange={selectTab} className="space-y-6">
          <TabsList>
            <TabsTrigger value="connect">Connect</TabsTrigger>
            <TabsTrigger value="webhooks">Webhooks</TabsTrigger>
            <TabsTrigger value="diagnostics">Diagnostics</TabsTrigger>
          </TabsList>

          <TabsContent value="connect" className="space-y-6">
            <UndeliveredStoreOrdersBanner />
            {primaryAccount && (
              <BringOverSetupBanner
                activeAccount={{ id: primaryAccount.id, platform_username: primaryAccount.platform_username }}
              />
            )}
            <WhatsAppSetup
              key={setupScopeKey}
              connectedAccounts={scopedAccounts}
              focusedAccountId={focusedAccountId}
              onSwitchDisconnect={handleSwitchDisconnect}
              onReconnected={handleAccountReconnected}
              qrReconnectLock={qrReconnectLock}
            />
          </TabsContent>

          <TabsContent value="webhooks" className="space-y-4">
            {hasAccountParam && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                <span>
                  {t("setup.webhooksGlobalNotice", "Webhooks apply to your whole WhatsApp workspace.")}
                </span>
                <Button asChild variant="link" size="sm" className="h-auto p-0 text-xs">
                  <Link to="/messaging/whatsapp/setup?tab=webhooks">
                    {t("setup.clearAccountFilter", "Clear account filter")}
                  </Link>
                </Button>
              </div>
            )}
            <WebhookManager />
          </TabsContent>

          <TabsContent value="diagnostics">
            {diagnosticsAccount
              ? (
                <WhatsAppDiagnostics
                  socialAccountId={diagnosticsAccount.id}
                  phoneNumberId={diagnosticsAccount.platform_user_id || ""}
                />
              )
              : (
                <Card>
                  <CardContent className="py-10 text-center text-sm text-muted-foreground">
                    Connect a WhatsApp number to run diagnostics against it.
                  </CardContent>
                </Card>
              )}
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}
