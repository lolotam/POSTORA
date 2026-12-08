/**
 * The QR session store of the Setup route.
 *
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
import type { AuthChangeEvent, Session } from "@supabase/supabase-js";
import {
  LIVE_SESSION_READ_TIMEOUT_MS,
  extractSupabaseSessionId,
  readAuthSessionChange,
  readAuthSessionUserId,
  type QrLiveSessionCheck,
  type QrLiveSessionVerificationMode,
} from "@/lib/whatsappAuthSession";
import { supabase } from "@/integrations/supabase/client";

/**
 * The scope of an owner that was never authenticated.
 *
 * It is a scope of its own, so the QR slot of a page that is shown before the owner is
 * known is still held per page and not shared with any authenticated owner.
 */
export const ANONYMOUS_QR_RECONNECT_SCOPE = "__anonymous__";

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
/**
 * The scope the mounted Setup route renders for.
 *
 * The auth listener lives above the component, so it cannot read the scope of the
 * page from a render. Without this the listener cannot tell a sign-in for the owner
 * the mounted page renders for from a sign-in for somebody else, and a sign-out
 * followed by a sign-in of the same owner — which arrives in one batch, while the
 * page stays mounted — would leave the page without an active scope for good.
 *
 * The token identifies the instance that owns the entry, so the cleanup of an
 * instance that was replaced does not clear the entry of the instance that took
 * its place.
 */
let mountedSetupScope: { token: symbol; userScopeKey: string } | null = null;

/**
 * The scope that is active right now.
 *
 * It is the scope of the owner the Setup route renders for. It is null while no
 * owner is confirmed, which is what drops the answers the route receives.
 */
export function readActiveSetupUserScope(): string | null {
  return activeSetupUserScope;
}

/**
 * The account whose QR slot a scope holds, or null when the slot is free.
 */
export function readSetupQrReconnectingAccountId(userScopeKey: string): string | null {
  const lock = setupQrReconnectLocksByUser.get(userScopeKey);
  return lock && lock.kind === "reconnect" ? lock.accountId : null;
}

/**
 * Whether a scope holds the QR onboarding slot.
 */
export function readSetupQrOnboardingBusy(userScopeKey: string): boolean {
  const lock = setupQrReconnectLocksByUser.get(userScopeKey);
  return Boolean(lock && lock.kind === "onboarding");
}

/**
 * The epoch of a scope.
 *
 * The epoch moves whenever the session of the scope ends, so a result that belongs to
 * an ended session can be told apart from one that belongs to the running session.
 */
export function readSetupSessionEpoch(userScopeKey: string): number {
  return userSessionEpochs.get(userScopeKey) ?? 0;
}

/**
 * The number of QR attempts a scope has started.
 *
 * Every attempt moves the counter, so a guard captured for an earlier attempt stops
 * answering "yes" as soon as a newer attempt starts.
 */
export function readSetupQrAttemptSeq(userScopeKey: string): number {
  return userQrAttemptSeqs.get(userScopeKey) ?? 0;
}

/**
 * Makes a scope the active scope and takes it as the owner the route renders for.
 *
 * The session of the new scope is unknown until an auth event reports it, so the
 * session id of the previous scope is dropped with it. It is only dropped when the
 * owner actually changes: a remount of the route for the same owner keeps the session
 * it is in, so a later sign-in of that owner with a new session is still recognized as
 * the session it replaces.
 */
export function beginSetupUserScope(userScopeKey: string): void {
  const nextOwnerId =
    userScopeKey !== ANONYMOUS_QR_RECONNECT_SCOPE ? userScopeKey : null;
  const ownerUnchanged = nextOwnerId !== null && lastObservedAuthUserId === nextOwnerId;
  activeSetupUserScope = userScopeKey;
  lastObservedAuthUserId = nextOwnerId;
  if (!ownerUnchanged) {
    lastObservedAuthSessionId = undefined;
  }
}

/**
 * Records the scope the mounted Setup route renders for.
 *
 * The auth listener lives above the route, so it cannot read the scope of the page
 * from a render. Without this the listener cannot tell a sign-in for the owner the
 * mounted page renders for from a sign-in for somebody else.
 *
 * The token identifies the instance that owns the entry, so the cleanup of an
 * instance that was replaced does not clear the entry of the instance that took its
 * place.
 */
export function claimMountedSetupScope(token: symbol, userScopeKey: string): void {
  mountedSetupScope = { token, userScopeKey };
}

/**
 * Releases the mounted scope of an instance that is going away.
 *
 * Only the instance that owns the entry releases it: an instance that was replaced
 * must not clear the entry of the instance that took its place.
 */
export function releaseMountedSetupScope(token: symbol): void {
  if (mountedSetupScope?.token === token) {
    mountedSetupScope = null;
  }
}

/**
 * Empties the module-level QR store.
 *
 * The store outlives the route on purpose, so a test that mounts the route inherits
 * what the previous test left behind. This gives a test a clean store without
 * reloading the module.
 */
export function resetSetupQrReconnectStoreForTests(): void {
  authListenerSubscription?.unsubscribe?.();
  authListenerSubscription = null;
  setupQrReconnectLocksByUser.clear();
  userSessionEpochs.clear();
  userQrAttemptSeqs.clear();
  setupQrReconnectListeners.clear();
  pendingProvisionedOnboardingByUser.clear();
  activeSetupUserScope = null;
  lastObservedAuthUserId = undefined;
  lastObservedAuthSessionId = undefined;
  mountedSetupScope = null;
}

export function notifyQrReconnectListeners(): void {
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
export function bumpSetupQrAttemptSeq(userScopeKey: string): void {
  userQrAttemptSeqs.set(userScopeKey, (userQrAttemptSeqs.get(userScopeKey) ?? 0) + 1);
}

export function invalidateUserSetupSession(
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
 * Makes the scope of an owner the active scope again.
 *
 * A sign-out clears the active scope, and the sign-in that follows it can arrive in
 * one batch, while the page stays mounted. The scope of the page never changes then,
 * so the page has to restore the scope itself — otherwise it drops its own answers
 * for the rest of its life.
 *
 * The epoch is deliberately left alone: the requests that were in flight when the
 * owner signed out belong to the ended session and must stay invalid.
 *
 * It answers whether the scope was restored, so the caller can tell the readers of
 * the store that the scope moved.
 */
export function restoreActiveSetupScope(ownerId: string | null): boolean {
  if (ownerId === null) return false;
  if (ownerId === ANONYMOUS_QR_RECONNECT_SCOPE) return false;
  if (activeSetupUserScope !== null) return false;
  // The owner has to be the one the mounted page renders for, and it has to be
  // known to be signed in.
  if (mountedSetupScope?.userScopeKey !== ownerId) return false;
  if (lastObservedAuthUserId !== ownerId) return false;
  activeSetupUserScope = ownerId;
  return true;
}

/**
 * Reads an auth event into the session the Setup route works under.
 *
 * The event ends the session of the owner it belongs to when the owner signed out,
 * switched to somebody else, or signed in again with a new session. Every other
 * event only refreshes what is known about the current session.
 */
export function handleSetupAuthStateChange(
  event: AuthChangeEvent,
  session: { user?: { id?: string | null } | null; session_id?: unknown; access_token?: unknown } | null,
): void {
  const nextUserId = readAuthSessionUserId(session);
  const nextSessionId = extractSupabaseSessionId(session);

  if (event === "SIGNED_OUT") {
    handleSetupSignOut();
    return;
  }

  const change = readAuthSessionChange(
    { userId: lastObservedAuthUserId, sessionId: lastObservedAuthSessionId },
    { userId: nextUserId, sessionId: nextSessionId },
    event,
  );
  if (change.ownerChanged && change.endedUserId !== null) {
    invalidateUserSetupSession(change.endedUserId, { clearActiveIfMatching: true });
  } else if (change.sessionChanged && change.endedUserId !== null) {
    // The same user signed in again, so the session that started the pending work is
    // over. A refreshed token keeps the session id and does not end up here.
    invalidateUserSetupSession(change.endedUserId);
  }
  lastObservedAuthUserId = nextUserId;
  lastObservedAuthSessionId = nextSessionId;

  if (restoreActiveSetupScope(nextUserId)) {
    notifyQrReconnectListeners();
  }
}

/**
 * Ends the session of the owner that signed out.
 *
 * The owner is taken from the last auth event, and from the active scope when no
 * event was observed, so a sign-out that the listener never saw still ends the
 * session of the owner the page renders for.
 */
function handleSetupSignOut(): void {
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
}

export function ensureSetupAuthListener(): void {
  if (typeof window === "undefined" || authListenerSubscription !== null) return;
  if (typeof supabase?.auth?.onAuthStateChange !== "function") return;
  const result = supabase.auth.onAuthStateChange((event, session) => {
    handleSetupAuthStateChange(event, session);
  });
  authListenerSubscription = result?.data?.subscription ?? {};
}

export function subscribeQrReconnectLock(listener: () => void): () => void {
  setupQrReconnectListeners.add(listener);
  return () => {
    setupQrReconnectListeners.delete(listener);
  };
}

export function tryAcquireSetupQrReconnectLock(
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
export function tryAcquireSetupQrOnboardingLock(userScopeKey: string): (() => void) | null {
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
export function storePendingProvisionedOnboarding(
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
export function readPendingProvisionedOnboarding(userScopeKey: string): string | null {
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
export function clearPendingProvisionedOnboarding(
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
 *
 * A read that failed is not a proof that the session is over: the client may not have
 * been able to answer at all, so the read is reported as failed instead of as an empty
 * session. Reading a failure as an empty session would end a session that is still
 * running.
 */
async function readLiveSessionBounded(): Promise<LiveSessionRead> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<{ ok: false }>((resolve) => {
    timeoutId = setTimeout(() => resolve({ ok: false }), LIVE_SESSION_READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      supabase.auth.getSession().then(
        (result): LiveSessionRead => {
          if (result.error) return { ok: false };
          return { ok: true, session: result.data?.session ?? null };
        },
      ),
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
export function pendingBelongsToAnotherSession(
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
 *
 * The mode tells the verification what the caller is about to do with the answer. A
 * resume is about to hand a provisioned account to the owner, so an account that
 * belongs to a replaced session has to be dropped with that session. An onboarding is
 * about to start a fresh request, so such an account is only in the way: it is dropped
 * on its own, and the session the owner is in stays alive.
 */
export async function verifyLiveSession(
  startUserScope: string,
  startUserEpoch: number,
  expectedUserId: string | null,
  options?: { mode?: QrLiveSessionVerificationMode },
): Promise<LiveSessionVerification> {
  const mode = options?.mode ?? "onboarding";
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
  const observedDifferentSession =
    liveSessionId !== null &&
    lastObservedAuthUserId === liveUserId &&
    typeof lastObservedAuthSessionId === "string" &&
    lastObservedAuthSessionId !== liveSessionId;
  const replacedPendingSession =
    observedDifferentSession || pendingBelongsToAnotherSession(startUserScope, liveSessionId);
  // The session the owner is in is remembered, so a later sign-in of the same owner
  // with a different session id is recognized as the session it replaces, while a
  // token refresh for this current session keeps it alive.
  if (liveSessionId !== null && lastObservedAuthUserId === liveUserId) {
    lastObservedAuthSessionId = liveSessionId;
  }
  if (replacedPendingSession) {
    if (mode === "resume") {
      // The provisioned account belongs to a session that was replaced by a new login of
      // the same user, so it is dropped with the session that created it.
      invalidateUserSetupSession(startUserScope);
      return endedSessionOutcome();
    }
    // A fresh onboarding is about to start, so the account of the replaced session is
    // only in the way. It is dropped on its own, and the session the owner is in stays
    // alive: ending it would abort an onboarding that has nothing to do with it.
    pendingProvisionedOnboardingByUser.delete(startUserScope);
    notifyQrReconnectListeners();
  }
  const accessToken =
    typeof liveSession.session?.access_token === "string" ? liveSession.session.access_token : null;
  return { status: "active", active: true, accessToken, sessionId: liveSessionId };
}
