import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "@/i18n";
import { RefreshCw, CheckCircle2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "@/hooks/use-toast";
import {
  WHATSAPP_OPERATION_IN_PROGRESS,
  isDirectQrAccountNotFoundError,
  readBridgeRefusalCode,
} from "@/lib/whatsappOperationCodes";
import {
  extractSupabaseSessionId,
  readAuthSessionChange,
  readAuthSessionUserId,
} from "@/lib/whatsappAuthSession";

export interface QrReconnectResponse {
  data: { qr?: string | null; state?: string | null; error?: string } | null;
  error: { message?: string; context?: unknown } | null;
  /** Pre-decoded refusal code when the parent already inspected the response body under its lock. */
  refusalCode?: string | null;
  /** True when the client deadline aborted the reconnect request before a response settled. */
  timedOut?: boolean;
}

interface WhatsAppQrScannerProps {
  socialAccountId: string;
  onComplete: () => void;
  /** Offered on a number mismatch: abandon this connection and onboard a new one. */
  onConnectAsNew?: () => void;
  /** Disables "Connect as a new account" while another QR flow is already in flight. */
  connectAsNewLocked?: boolean;
  /** Setup shares its reconnect lock and enables early first-code recovery. */
  onReconnectQr?: () => Promise<QrReconnectResponse | null>;
}

interface QrStatus {
  qr: string | null;
  state: string | null;
  expectedLast4: string | null;
}

/** What a status poll made of the answer. */
interface PollAnswer {
  /** The refresh was skipped and the code on screen is the one nobody can scan. */
  skipped: boolean;
}

/** An interval handle tagged with the polling effect run that created it. */
interface OwnedTimer {
  id: number;
  runId: number;
}

/** The codes the scanner knows about, and what an answer means for them. */
interface KnownCodes {
  /** The code the server last reported as the stored one. */
  storedQr: string | null;
  /** The code the server issued but could not store, and the stored code it replaced. */
  pinned: PinnedCode | null;
}

/**
 * A code the server issued but could not store.
 *
 * It is the only code the owner can scan and the stored one is older, so it stays on
 * screen until it expires or until the stored code changes: a newer stored code means
 * another tab renewed the session, and that code is the newer one.
 */
interface PinnedCode {
  /** The code the server issued. */
  qr: string;
  /**
   * The stored code this one replaced.
   *
   * Null when no stored code existed when the pin was made, or when a legacy bridge
   * omitted `qr_stored` on a first load.
   */
  storedQr: string | null;
  /**
   * Whether `storedQr` is a confirmed pre-issuance snapshot (including confirmed `null`).
   * False only when a legacy bridge omitted `qr_stored` and no stored code was known yet.
   */
  baselineConfirmed: boolean;
}

/** What an answer means for the code on screen. */
interface AnswerMeaning {
  /** The code to show. */
  shownQr: string | null;
  /** The code is a fresh one the owner can scan. */
  fresh: boolean;
  /** The code the server last reported as the stored one. */
  storedQr: string | null;
  /** The code the server issued but could not store. */
  pinned: PinnedCode | null;
}

/** What the bridge answers a status poll with. */
interface QrStatusAnswer {
  qr?: string | null;
  state?: string | null;
  qr_refresh_skipped?: boolean;
  /** Where the code came from; absent on a bridge that predates the field. */
  qr_source?: "stored" | "issued";
  /** Pre-issuance stored QR snapshot when a skipped refresh returns an issued code. */
  qr_stored?: string | null;
}

/** The answer of a status poll, with the fields the bridge adds to it. */
type QrStatusPayload = QrStatusAnswer & { error?: string; expected_last4?: string | null };

/**
 * The fences an answer must pass before it may reach the scanner.
 *
 * The attempt the poll was issued in, and the account and the session that are
 * on screen right now.
 */
interface PollFence {
  /** The attempt the poll was issued in; a newer attempt invalidates it. */
  generation: number;
  /** Whether the answer still belongs to the account and the session on screen. */
  isStale: () => boolean;
}

/**
 * Reads a status answer.
 *
 * A renewal that stored its code answers with a fresh one. A renewal that did not store
 * it answers either with the stored code (the claim was held, so the code on screen is
 * the dead one) or with a fresh code the save lost, which is the only code the owner can
 * scan. An ordinary poll always answers with the stored code.
 */
function readAnswer(answer: QrStatusAnswer, renewal: boolean, known: KnownCodes): AnswerMeaning {
  const nextQr = answer.qr || null;
  const nextState = answer.state || null;
  return renewal ? readRenewalAnswer(answer, nextQr, known) : readPollAnswer(nextQr, nextState, known);
}

/**
 * What an ordinary poll means for the code on screen.
 *
 * A pinned code is newer than the stored one, so the poll must not replace it — unless
 * the stored code itself changed, which means another tab renewed the session with a
 * newer one.
 */
function readPollAnswer(nextQr: string | null, nextState: string | null, known: KnownCodes): AnswerMeaning {
  const pinned = known.pinned;
  if (!pinned) return { shownQr: nextQr, fresh: false, storedQr: nextQr, pinned: null };
  if (nextState !== null && nextState !== "connecting") {
    return { shownQr: nextQr, fresh: false, storedQr: nextQr, pinned: null };
  }
  // An intermediate connecting poll with no QR is not evidence that another tab
  // wrote a newer code, so keep the active issued pin on screen.
  if (nextQr === null) {
    return { shownQr: pinned.qr, fresh: false, storedQr: known.storedQr, pinned };
  }
  if (!pinned.baselineConfirmed) {
    // Legacy bridge without `qr_stored` on a first load: the first non-null stored
    // code becomes the baseline instead of replacing the only scannable code.
    return {
      shownQr: pinned.qr,
      fresh: false,
      storedQr: nextQr,
      pinned: { qr: pinned.qr, storedQr: nextQr, baselineConfirmed: true },
    };
  }
  if (nextQr !== pinned.storedQr) return { shownQr: nextQr, fresh: false, storedQr: nextQr, pinned: null };
  return { shownQr: pinned.qr, fresh: false, storedQr: nextQr, pinned };
}

/**
 * Whether a renewal answered with a code the provider issued.
 *
 * `qr_source` states it, so a code issued on the first load of a session is recognised
 * even when there is no stored code to compare it with — the comparison used to read a
 * scannable code as a dead one. A bridge that predates the field is still handled by
 * comparing the codes, which is the safe side: without a stored code the renewal counts
 * as skipped and is retried until one succeeds.
 */
function isIssuedCode(answer: QrStatusAnswer, nextQr: string | null, known: KnownCodes): boolean {
  if (nextQr === null) return false;
  if (answer.qr_source !== undefined) return answer.qr_source === "issued";
  return known.storedQr !== null && nextQr !== known.storedQr;
}

/** What a renewal means for the code on screen. */
function readRenewalAnswer(answer: QrStatusAnswer, nextQr: string | null, known: KnownCodes): AnswerMeaning {
  if (!answer.qr_refresh_skipped && nextQr !== null) {
    // The server stored the code it issued: it is fresh, and it is the stored one now.
    return { shownQr: nextQr, fresh: true, storedQr: nextQr, pinned: null };
  }
  // A renewal the bridge reports as saved while answering no code (qrStatus can save
  // and still hold no QR) stored nothing scannable, so it is not fresh either: the
  // countdown must not restart over an empty frame, and the answer goes through the
  // same bounded retry a skipped renewal gets.
  if (isIssuedCode(answer, nextQr, known)) {
    // The server issued a code and could not store it: it is the only one the owner can
    // scan, so it is pinned and the ordinary polls must not downgrade it.
    const hasServerBaseline = answer.qr_stored !== undefined;
    const baselineQr = hasServerBaseline ? (answer.qr_stored || null) : known.storedQr;
    const baselineConfirmed = hasServerBaseline || baselineQr !== null;
    return {
      shownQr: nextQr,
      fresh: true,
      storedQr: baselineQr,
      pinned: { qr: nextQr, storedQr: baselineQr, baselineConfirmed },
    };
  }
  // The stored code, or no code at all: nobody can scan it. A pinned code stays.
  return {
    shownQr: known.pinned ? known.pinned.qr : nextQr,
    fresh: false,
    storedQr: known.storedQr,
    pinned: known.pinned,
  };
}

const QR_LIFETIME_MS = 45_000;
// How long to wait before each retry of a refresh the server skipped. The claim that
// caused it is short-lived, so the first retry usually lands; the later ones back off,
// so a long claim does not turn into a tight loop. After the last one the owner is told
// why the code is not renewing and the manual refresh is theirs.
const SKIPPED_REFRESH_BACKOFF_MS = [3_000, 6_000, 12_000, 24_000];
// How far into a wait without any code the scanner asks for one once. The ordinary
// polls only read the stored code, so a reconnect whose bridge keeps answering
// connecting — or reports close before the first code exists — would otherwise hold
// an empty frame for the whole lifetime before anything is asked of the bridge. One
// renewal is scheduled at this point and never rescheduled while the code is still
// missing: if it answers empty or is skipped by a busy provider, the skipped backoff
// and the lifetime expiry own the wait from there.
const FIRST_CODE_REFRESH_MS = 7_000;

function secondsUntil(deadline: number): number {
  return Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
}

function qrImageSource(qr: string): string {
  return qr.startsWith("data:image/") ? qr : `data:image/png;base64,${qr}`;
}

export function WhatsAppQrScanner({ socialAccountId, onComplete, onConnectAsNew, connectAsNewLocked = false, onReconnectQr }: WhatsAppQrScannerProps) {
  const { t } = useTranslation("whatsapp");
  const tRef = useRef(t);
  tRef.current = t;
  // Evaluate at render so check-i18n-coverage tracks the key while keeping pollStatus's deps free of t.
  const statusFallbackText = t("qr.statusFallback", "Unable to read QR status");
  const statusFallbackRef = useRef(statusFallbackText);
  statusFallbackRef.current = statusFallbackText;
  const [status, setStatus] = useState<QrStatus>({ qr: null, state: null, expectedLast4: null });
  // The code's lifetime is a wall-clock deadline, not a count of timer ticks: browsers
  // throttle intervals in background tabs, and a tick count would keep an expired code
  // on screen without renewing it.
  const qrDeadline = useRef(Date.now() + QR_LIFETIME_MS);
  const [secondsLeft, setSecondsLeft] = useState(QR_LIFETIME_MS / 1000);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isReconnecting, setIsReconnecting] = useState(false);
  // The last failure: a poll that could not be read, a renewal or a rescan that did not
  // work. The next successful poll clears it.
  const [error, setError] = useState<string | null>(null);
  // The busy message outlives the status poll: the poll keeps answering while the claim
  // is held, and the owner has to see why the code is not renewing. Only a renewal that
  // works clears it.
  const [busyNotice, setBusyNotice] = useState<string | null>(null);
  const completionReported = useRef(false);
  // Once a mismatch is seen, a later "open" (a settling session, a stray webhook) must
  // not report completion or show the success card while the owner is being asked
  // which phone this connection belongs to.
  const mismatchSeen = useRef(false);
  // Bumped by restartScan: a poll answer issued before the restart belongs to the
  // abandoned attempt and must not overwrite the fresh QR with a stale state.
  const pollGeneration = useRef(0);
  // Monotonic sequence for every poll request so out-of-order slower ordinary polls
  // cannot overwrite newer responses or clear an active pin.
  const pollSequence = useRef(0);
  // The newest poll whose answer was applied. Only a valid answer moves it: a
  // failure says nothing about the older polls that are still in flight, so a
  // pending terminal answer must still be able to land.
  const lastAppliedPollSequence = useRef(0);
  // The newest poll that failed. It invalidates the answers older than it, but it
  // never invalidates the terminal answer of an older poll: the session being gone
  // cancels a pending completion whatever else the bridge answered.
  const lastFailedPollSequence = useRef(0);
  // True while the reconnect_qr request is in flight: the poll interval pauses so no
  // new status poll starts behind it.
  const reconnectInFlight = useRef(false);
  // True while a refresh_qr request is in flight, manual or automatic: a second renewal
  // waits for it, and the poll interval pauses so an older stored code cannot land last.
  const renewalInFlight = useRef(false);
  // The pending retry of a refresh the server skipped. Null when no retry is scheduled.
  const skippedRetryTimer = useRef<number | null>(null);
  // How many skipped refreshes have already been retried, for the backoff.
  const skippedRetryCount = useRef(0);
  // An expired stored code must never be mistaken for a first code.
  const hasReceivedCode = useRef(false);
  const firstRenewalUsed = useRef(false);
  const firstCodeRefreshTimer = useRef<number | null>(null);
  // The code the server last reported as the stored one. An ordinary poll always answers
  // with it, and a renewal that stored its code answers with the new stored one.
  const storedQrRef = useRef<string | null>(null);
  // A code the server issued but could not store. It is newer than the stored one and it
  // is the only one the owner can scan, so nothing may replace it until it expires or the
  // stored code changes.
  const pinnedQrRef = useRef<PinnedCode | null>(null);
  // The state the scanner last read, so the retry timer can check it without being
  // recreated on every render.
  const statusRef = useRef(status);
  statusRef.current = status;
  const completionTimer = useRef<number | null>(null);
  const pollingEffectRun = useRef(0);
  // The account the scanner's state (QR, timers, locks) belongs to. It moves
  // forward when the prop changes, and everything that belonged to the previous
  // account is dropped with it.
  const lastAccountIdRef = useRef(socialAccountId);
  // Bumped whenever the account changes, so work that started for a previous
  // account can be told apart from work that started for the current one.
  const accountGeneration = useRef(0);
  // The account on screen right now. It moves forward in the same commit as the
  // prop change, so an answer for the previous account is recognised as stale
  // from the moment the new account takes the screen.
  const currentAccountIdRef = useRef(socialAccountId);
  // Closing the popup unmounts the scanner: a completion still pending, or a poll
  // answer still in flight, belongs to that closed popup and must not close a
  // newer one.
  const isMounted = useRef(true);
  // The auth session the scanner's answers belong to. A reconnect that is answered
  // after the owner signed out, signed in as somebody else, or signed in again with
  // a new session answers a session nobody is in any more, so its QR code must not
  // be shown.
  //
  // The epoch moves whenever that session ends. A rescan captures the epoch it
  // started under and drops its answer as soon as the epoch moved, which is the
  // same rule the account generation applies to a switched account.
  const authSessionEpochRef = useRef(0);
  // True while no owner is signed in.
  const authSessionSignedOutRef = useRef(false);
  // The owner and the session id of the last auth observation. `undefined` means
  // "not observed yet", which is different from `null`, which means "observed and
  // gone".
  const observedAuthUserIdRef = useRef<string | null | undefined>(undefined);
  const observedAuthSessionIdRef = useRef<string | null | undefined>(undefined);
  const authEventSeqRef = useRef(0);
  // True while the live session of the mount is still being read. Until that read
  // lands, nothing is known about the session the scanner works under, so a
  // sign-in that arrives in that window cannot be compared with the session it
  // replaces — and the work started in it belongs to a session that is over.
  const authSeedPendingRef = useRef(false);
  const pollTimerRef = useRef<OwnedTimer | null>(null);
  const countdownTimerRef = useRef<OwnedTimer | null>(null);
  // The parent passes a new onComplete on every render; reading it through a ref keeps
  // the poll effect (and the pending completion timer) from restarting on each one.
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  // The renewal is recreated every render, so the retry of a skipped refresh calls it
  // through a ref instead of holding on to a stale copy.
  const refreshQrRef = useRef<(() => Promise<void>) | null>(null);

  const restartQrClock = useCallback(() => {
    qrDeadline.current = Date.now() + QR_LIFETIME_MS;
    setSecondsLeft(QR_LIFETIME_MS / 1000);
  }, []);

  // Both intervals of a run. They are installed together and always carry the same
  // run id, so they are stopped together.
  const stopPollingTimers = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current.id);
      pollTimerRef.current = null;
    }
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current.id);
      countdownTimerRef.current = null;
    }
  }, []);

  // The intervals of a run are dropped, but only when they still belong to it: an
  // answer of an older run must not stop the intervals of the run on screen.
  const clearPollingTimers = useCallback((expectedRunId: number) => {
    if (pollTimerRef.current?.runId !== expectedRunId) return;
    stopPollingTimers();
  }, [stopPollingTimers]);

  // The pending completion is dropped: the session is gone, the popup was closed,
  // or the owner moved to another account. Nothing may report completion after it.
  const cancelCompletionTimer = useCallback(() => {
    if (completionTimer.current !== null) {
      window.clearTimeout(completionTimer.current);
      completionTimer.current = null;
      // The completion was armed but never reported, so the owner may still be
      // waiting for it and the next poll is allowed to arm it again. A completion
      // that already fired has no pending timer, so it stays reported and is
      // never reported twice.
      completionReported.current = false;
    }
  }, []);

  // A response belongs to the account that asked for it. Once the owner switched
  // accounts, the answer is stale and must not touch the new account's state.
  // The account id is checked as well as the generation, so an answer is dropped
  // whichever of the two moved on. A closed popup is stale too: it has no account
  // left to answer for.
  const isSameAccountAttempt = useCallback((startedGeneration: number, targetAccountId: string) => (
    startedGeneration === accountGeneration.current
    && targetAccountId === currentAccountIdRef.current
  ), []);

  const isStaleAccount = useCallback((startedGeneration: number, targetAccountId: string) => (
    !isMounted.current || !isSameAccountAttempt(startedGeneration, targetAccountId)
  ), [isSameAccountAttempt]);

  // The pending retry of a skipped refresh is dropped: the refresh worked, the owner
  // rescanned, or the number was claimed by something else.
  const clearSkippedRefreshRetry = useCallback(() => {
    if (skippedRetryTimer.current !== null) {
      window.clearTimeout(skippedRetryTimer.current);
      skippedRetryTimer.current = null;
    }
    skippedRetryCount.current = 0;
  }, []);

  // The bounded first-code renewal is dropped with the attempt it belonged to: a code
  // arrived, the owner refreshed by hand, the session ended, or the scanner is gone.
  const clearFirstCodeRefresh = useCallback(() => {
    if (firstCodeRefreshTimer.current !== null) {
      window.clearTimeout(firstCodeRefreshTimer.current);
      firstCodeRefreshTimer.current = null;
    }
  }, []);

  // A QR code belongs to the session it was fetched under. Once that session is over,
  // an answer of it must not reach the scanner, and no request may be sent for it.
  const isStaleAuthSession = useCallback((startedSessionEpoch: number, startedSignedOut: boolean) => (
    startedSignedOut
    || authSessionSignedOutRef.current
    || authSessionEpochRef.current !== startedSessionEpoch
  ), []);

  // Reads an auth observation into the tracked session. The epoch moves whenever the
  // session that the tracked work belongs to ends, and the observation replaces what
  // is known about the session.
  const applyAuthObservation = useCallback(
    (nextUserId: string | null, nextSessionId: string | null, event?: string) => {
      authEventSeqRef.current += 1;
      // The seed of the live session has not landed yet, so the observation cannot
      // be compared with the session it replaces: a sign-in that arrives in that
      // window ends the session the tracked work belongs to.
      const wasSeedPending = authSeedPendingRef.current;
      authSeedPendingRef.current = false;
      const change = readAuthSessionChange(
        {
          userId: observedAuthUserIdRef.current,
          sessionId: observedAuthSessionIdRef.current,
        },
        { userId: nextUserId, sessionId: nextSessionId },
        event,
      );
      const sessionEnded = change.changed || (wasSeedPending && event === "SIGNED_IN");
      if (sessionEnded) {
        authSessionEpochRef.current += 1;
        // The session the polling belongs to is over: no poll may run for it any
        // more, and no answer of one that is still in flight may land.
        pollGeneration.current += 1;
        stopPollingTimers();
        cancelCompletionTimer();
        clearSkippedRefreshRetry();
        clearFirstCodeRefresh();
      }
      authSessionSignedOutRef.current = change.signedOut;
      observedAuthUserIdRef.current = nextUserId;
      observedAuthSessionIdRef.current = nextSessionId;
    },
    [cancelCompletionTimer, clearFirstCodeRefresh, clearSkippedRefreshRetry, stopPollingTimers],
  );

  // The session the scanner starts under is the one its answers belong to. It is only
  // read, never treated as a change, so mounting the scanner does not invalidate the
  // work that is already running.
  const seedObservedAuthSession = useCallback(async () => {
    const startSeq = authEventSeqRef.current;
    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (!isMounted.current || authEventSeqRef.current !== startSeq) return;
      // A session that could not be read is not an empty session: the observation
      // stays as it is, so a failed read never looks like a signed-out owner.
      if (sessionError) return;
      const session = sessionData?.session ?? null;
      if (!session) return;
      observedAuthUserIdRef.current = readAuthSessionUserId(session);
      observedAuthSessionIdRef.current = extractSupabaseSessionId(session);
    } catch {
      // A session that cannot be read is not a session that can be invalidated, so
      // the tracked session stays as it is and the auth events still report what
      // happens next.
    } finally {
      // The window in which a sign-in ends the session is over, unless an auth
      // event already closed it.
      if (authEventSeqRef.current === startSeq) {
        authSeedPendingRef.current = false;
      }
    }
  }, []);

  // The scanner watches the auth session, because a QR code belongs to the session it
  // was fetched under. The owner can sign out, switch users, or sign in again while a
  // reconnect is in flight, and the answer then belongs to a session that is over.
  //
  // The client is read directly instead of through the auth context: the scanner is
  // mounted on its own as well, and a client that exposes no auth at all must not
  // break it.
  useLayoutEffect(() => {
    if (typeof supabase?.auth?.onAuthStateChange !== "function") return;

    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      applyAuthObservation(
        readAuthSessionUserId(session),
        extractSupabaseSessionId(session),
        event,
      );
    });

    if (typeof supabase?.auth?.getSession === "function") {
      // The live session is read from here on, so a sign-in that arrives before the
      // read lands is known to end the session the tracked work belongs to.
      authSeedPendingRef.current = true;
      void seedObservedAuthSession();
    }

    return () => {
      data?.subscription?.unsubscribe?.();
      authSeedPendingRef.current = false;
    };
  }, [applyAuthObservation, seedObservedAuthSession]);

  // The server skipped a refresh because another operation holds the number, so the code
  // it answered with is the dead one. Nothing is shown to the owner and the countdown is
  // left alone; the refresh is retried on a backoff, because the claim is short-lived
  // and a later attempt usually lands.
  const scheduleSkippedRefreshRetry = useCallback(() => {
    if (skippedRetryTimer.current !== null) return;
    const attempt = skippedRetryCount.current;
    if (attempt >= SKIPPED_REFRESH_BACKOFF_MS.length) {
      // The claim outlived the retries. Say why, and leave the next attempt to the
      // owner: the Refresh button stays on screen.
      const message = tRef.current(
        "qr.busy",
        "This number is busy with another action right now. Wait a minute and try again.",
      );
      setBusyNotice(message);
      toast({ platform: "whatsapp", title: tRef.current("qr.refreshFailed", "QR refresh failed"), description: message, variant: "destructive" });
      return;
    }
    skippedRetryCount.current = attempt + 1;
    skippedRetryTimer.current = window.setTimeout(() => {
      skippedRetryTimer.current = null;
      // The scanner is gone: the popup was closed, so nothing may be renewed.
      if (!isMounted.current) return;
      // The owner may have scanned, or the phone may have turned out to be the wrong
      // one, while the timer waited. There is nothing left to renew then.
      const state = statusRef.current.state;
      const stillWaiting = state === null || state === "connecting" || state === "close";
      if (!stillWaiting || reconnectInFlight.current) return;
      void refreshQrRef.current?.();
    }, SKIPPED_REFRESH_BACKOFF_MS[attempt]);
  }, []);

  // The session is gone. Every way of learning that lands here: the bridge's
  // terminal answer and its missing-account refusal. Nothing may report the
  // connection as complete, and no later poll may wait for a scan.
  const applyTerminalMissingSession = useCallback((effectRunId: number) => {
    // A completion armed by an earlier "open" is dropped, and no later one is
    // armed.
    cancelCompletionTimer();
    completionReported.current = false;
    // The terminal answer invalidates every poll already issued for this run: an
    // overlapping answer that lands later must not replace this state, and must
    // not arm a completion of its own.
    pollGeneration.current += 1;
    clearPollingTimers(effectRunId);
    clearSkippedRefreshRetry();
    storedQrRef.current = null;
    pinnedQrRef.current = null;
    const terminalStatus: QrStatus = { qr: null, state: "instance_not_found", expectedLast4: null };
    statusRef.current = terminalStatus;
    setStatus(terminalStatus);
    setError(null);
  }, [cancelCompletionTimer, clearPollingTimers, clearSkippedRefreshRetry]);

  /**
   * Whether the answer still belongs to the account and the session on screen,
   * and to the attempt it was issued in.
   *
   * A previous account, an ended session, and an abandoned attempt all fence an
   * answer out, so they share one name.
   */
  const isFencedOut = useCallback((fence: PollFence): boolean => (
    fence.isStale() || fence.generation !== pollGeneration.current
  ), []);

  const pollStatus = useCallback(async (refreshQr = false): Promise<PollAnswer | null> => {
    const effectRunId = pollingEffectRun.current;
    const generation = pollGeneration.current;
    // The account this poll was issued for, and the generation it started in. Both
    // are compared after every await, so an answer that belongs to a previous
    // account never reaches the account now on screen.
    const startedGeneration = accountGeneration.current;
    const targetAccountId = socialAccountId;
    // The session this poll was issued under. A QR code belongs to the session it
    // was fetched under, so an answer that lands after that session ended must not
    // reach the scanner.
    const startedSessionEpoch = authSessionEpochRef.current;
    const startedSignedOut = authSessionSignedOutRef.current;
    const isStaleSession = () => isStaleAuthSession(startedSessionEpoch, startedSignedOut);
    const isStale = () => isStaleAccount(startedGeneration, targetAccountId) || isStaleSession();
    // A signed-out owner has no session to poll under, so no request is sent for it.
    if (startedSignedOut) return null;
    const sequence = ++pollSequence.current;
    // The fences this answer must pass: the attempt it was issued in, and the
    // account and the session that are on screen.
    const fence: PollFence = { generation, isStale };
    // The account row was deleted: the bridge refuses the poll with 404 and its
    // own text. That refusal is terminal, and it lands even when it is older than
    // a newer answer, because a missing session is a fact and not a race between
    // answers. Reading the refusal body waits, so the fences are checked again
    // once it has been read.
    const applyMissingSessionIfRefused = async (outcome: { data?: unknown; error?: unknown }) => {
      if (!await isDirectQrAccountNotFoundError(outcome)) return false;
      if (isFencedOut(fence)) return false;
      lastAppliedPollSequence.current = Math.max(lastAppliedPollSequence.current, sequence);
      applyTerminalMissingSession(effectRunId);
      return true;
    };
    let invokeResult: { data: QrStatusPayload | null; error: { message?: string } | null } | null | undefined;
    try {
      invokeResult = await supabase.functions.invoke("whatsapp-evolution-bridge", {
        body: { action: "get_qr_status", social_account_id: targetAccountId, refresh_qr: refreshQr },
      });
    } catch (err) {
      if (isFencedOut(fence)) return null;
      if (await applyMissingSessionIfRefused({ data: null, error: err })) return { skipped: false };
      if (isFencedOut(fence)) return null;
      if (sequence <= lastAppliedPollSequence.current) return null;
      // A failure is not an answer: it does not move the applied watermark, so a
      // terminal answer that is still in flight can still land and cancel the
      // completion. It only invalidates the answers older than it.
      if (sequence <= lastFailedPollSequence.current) return null;
      lastFailedPollSequence.current = sequence;
      if (!refreshQr) {
        setError(err instanceof Error ? err.message : statusFallbackRef.current);
        return null;
      }
      throw err;
    }
    if (isFencedOut(fence)) return null;

    const { data, error: invokeError } = invokeResult ?? { data: null, error: null };
    if (invokeError || !data || data.error) {
      if (await applyMissingSessionIfRefused({ data, error: invokeError })) return { skipped: false };
      if (isFencedOut(fence)) return null;
      if (sequence <= lastAppliedPollSequence.current) return null;
      if (sequence <= lastFailedPollSequence.current) return null;
      lastFailedPollSequence.current = sequence;
      const message = invokeError?.message || data?.error || statusFallbackRef.current;
      if (!refreshQr) {
        setError(message);
        return null;
      }
      throw new Error(message);
    }
    // The session is gone. The terminal answer lands even when it is older than a
    // newer one, so it is read before the sequence watermarks: the missing session
    // is a fact and not a race between answers.
    if (data.state === "instance_not_found") {
      lastAppliedPollSequence.current = Math.max(lastAppliedPollSequence.current, sequence);
      applyTerminalMissingSession(effectRunId);
      return { skipped: false };
    }
    // A valid answer older than a newer failure is dropped: the failure is the newer
    // news. The terminal answer is the exception, and it was read above.
    if (sequence <= lastAppliedPollSequence.current) return null;
    if (sequence <= lastFailedPollSequence.current) return null;
    lastAppliedPollSequence.current = sequence;
    const meaning = readAnswer(data, refreshQr, {
      storedQr: storedQrRef.current,
      pinned: pinnedQrRef.current,
    });
    storedQrRef.current = meaning.storedQr;
    pinnedQrRef.current = meaning.pinned;
    const nextStatus: QrStatus = {
      qr: meaning.shownQr,
      state: data.state || null,
      // A mismatch's last4 survives later polls so the card keeps saying which phone is the right one.
      expectedLast4: data.expected_last4 || statusRef.current.expectedLast4,
    };
    // A first code arriving via a poll supersedes any retry for an empty answer.
    if (!refreshQr && nextStatus.qr && !hasReceivedCode.current && (firstCodeRefreshTimer.current !== null || skippedRetryCount.current > 0)) {
      clearSkippedRefreshRetry();
      setBusyNotice(null);
      restartQrClock();
    }
    if (nextStatus.qr) hasReceivedCode.current = true;
    statusRef.current = nextStatus;
    setStatus(nextStatus);
    // A successful read clears a transient failure. The busy notice is not transient:
    // it says why the code is not renewing, and only a renewal that works clears it.
    setError(null);
    if (data.state === "number_mismatch") mismatchSeen.current = true;
    if (data.state === "open" && !mismatchSeen.current && !completionReported.current) {
      completionReported.current = true;
      // The completion belongs to the session the answer came from: a session that
      // ends before the timer fires must not report the connection as complete.
      const completionEpoch = authSessionEpochRef.current;
      completionTimer.current = window.setTimeout(() => {
        // The timer has fired: there is nothing left to cancel, so a later
        // teardown must not treat the completion as still pending.
        completionTimer.current = null;
        if (authSessionSignedOutRef.current) return;
        if (authSessionEpochRef.current !== completionEpoch) return;
        onCompleteRef.current();
      }, 1500);
    }
    // A renewal over the dead code must not restart the countdown: the code on screen is
    // the one nobody can scan any more.
    if (refreshQr && meaning.fresh) restartQrClock();
    return { skipped: refreshQr && !meaning.fresh };
  }, [applyTerminalMissingSession, clearSkippedRefreshRetry, isFencedOut, isStaleAccount, isStaleAuthSession, restartQrClock, socialAccountId]);

  // The polling and countdown intervals of a run. They are installed by the
  // scanner's layout effect and installed again when a reconnect brings the
  // scanner back to life, so a fresh code is never shown without a polling timer
  // behind it.
  const installPollingTimers = useCallback((effectRunId: number) => {
    if (pollTimerRef.current === null || pollTimerRef.current.runId !== effectRunId) {
      if (pollTimerRef.current !== null) window.clearInterval(pollTimerRef.current.id);
      pollTimerRef.current = {
        id: window.setInterval(() => {
          // The scanner is gone: a tick in the window between the removal and the
          // deferred passive cleanup must not send a request for a closed dialog.
          if (!isMounted.current) return;
          if (reconnectInFlight.current || renewalInFlight.current || statusRef.current.state === "instance_not_found") return;
          void pollStatus();
        }, 2000),
        runId: effectRunId,
      };
    }
    if (countdownTimerRef.current === null || countdownTimerRef.current.runId !== effectRunId) {
      if (countdownTimerRef.current !== null) window.clearInterval(countdownTimerRef.current.id);
      countdownTimerRef.current = {
        id: window.setInterval(() => {
          if (!isMounted.current) return;
          if (statusRef.current.state === "instance_not_found") return;
          setSecondsLeft(secondsUntil(qrDeadline.current));
        }, 1000),
        runId: effectRunId,
      };
    }
  }, [pollStatus]);

  // The account changed. The reset runs in a layout effect, so it lands in the
  // same commit as the prop change: there is no window in which the new account
  // is on screen but the previous account's state, locks and timers still own it.
  useLayoutEffect(() => {
    if (lastAccountIdRef.current === socialAccountId) return;
    lastAccountIdRef.current = socialAccountId;
    currentAccountIdRef.current = socialAccountId;
    // The account changed, so the work that belonged to the previous one is over:
    // its answers are stale and its locks must not follow the owner to the new
    // account, which starts unblocked.
    accountGeneration.current += 1;
    reconnectInFlight.current = false;
    renewalInFlight.current = false;
    setIsReconnecting(false);
    setIsRefreshing(false);
    clearSkippedRefreshRetry();
    cancelCompletionTimer();
    storedQrRef.current = null;
    pinnedQrRef.current = null;
    mismatchSeen.current = false;
    completionReported.current = false;
    const resetStatus: QrStatus = { qr: null, state: null, expectedLast4: null };
    hasReceivedCode.current = false;
    firstRenewalUsed.current = false;
    statusRef.current = resetStatus;
    setStatus(resetStatus);
    setError(null);
    setBusyNotice(null);
    restartQrClock();
  }, [cancelCompletionTimer, clearSkippedRefreshRetry, restartQrClock, socialAccountId]);

  // The scanner's mounting, and the polling and countdown intervals that belong
  // to it, share one lifecycle owner in the layout phase.
  //
  // React 18 hides a mounted subtree when a <Suspense> boundary above it
  // suspends: the layout cleanups run without an unmount, and the reveal runs
  // the layout setups again. A passive effect is not re-run by that reveal, so an
  // owner that installed its intervals from a passive effect would come back
  // with dead timers and a scanner that never polls again. The layout phase owns
  // both halves of the lifecycle, so a hide stops the intervals and a reveal
  // installs them again.
  //
  // The teardown runs in the layout phase for the same reason it always did: an
  // answer that settles in the window before the deferred passive cleanup would
  // otherwise still see a mounted scanner and act on it.
  useLayoutEffect(() => {
    isMounted.current = true;
    // A renewal or rescan that settled while <Suspense> hid this instance kept its
    // ref released in `finally` without touching React state; align UI state on reveal.
    if (!renewalInFlight.current) setIsRefreshing(false);
    if (!reconnectInFlight.current) setIsReconnecting(false);
    const effectRunId = ++pollingEffectRun.current;
    // A session that was already reported gone is not polled again: the owner has
    // to restart the setup.
    if (statusRef.current.state !== "instance_not_found") {
      void pollStatus();
      installPollingTimers(effectRunId);
    }
    return () => {
      isMounted.current = false;
      cancelCompletionTimer();
      clearSkippedRefreshRetry();
      clearFirstCodeRefresh();
      // The intervals stop in the layout phase too: a tick that lands between the
      // removal and the deferred passive cleanup must not send a request for a
      // closed dialog.
      stopPollingTimers();
      pollGeneration.current += 1;
    };
  }, [cancelCompletionTimer, clearFirstCodeRefresh, clearSkippedRefreshRetry, installPollingTimers, pollStatus, stopPollingTimers]);

  const refreshQr = async () => {
    // Any renewal consumes the bounded first-code refresh, whichever way it was asked
    // for: a renewal the owner asked for by hand must not be followed by the automatic
    // one, and the automatic one must not repeat itself behind a manual attempt that
    // answered without a code.
    clearFirstCodeRefresh();
    // The session is gone: there is nothing left to renew, and a renewal would
    // overwrite the terminal state.
    if (statusRef.current.state === "instance_not_found") return;
    // The renewal belongs to the account that asked for it: an answer that lands
    // after the owner moved on must not touch the new account.
    const startedGeneration = accountGeneration.current;
    const targetAccountId = socialAccountId;
    // The renewal belongs to the session it started under as well: a code renewed
    // for a session nobody is in any more must not be shown.
    const startedSessionEpoch = authSessionEpochRef.current;
    const startedSignedOut = authSessionSignedOutRef.current;
    const isStaleSession = () => isStaleAuthSession(startedSessionEpoch, startedSignedOut);
    // A signed-out owner has no session to renew under, so no request is sent for it.
    if (startedSignedOut) return;
    if (renewalInFlight.current) return;
    renewalInFlight.current = true;
    // A status poll issued before this renewal may still carry the expired stored code;
    // moving the generation on discards its answer.
    pollGeneration.current += 1;
    setIsRefreshing(true);
    try {
      const answer = await pollStatus(true);
      if (isStaleAccount(startedGeneration, targetAccountId) || isStaleSession()) return;
      if (answer?.skipped) {
        scheduleSkippedRefreshRetry();
      } else {
        // The renewal worked, or it issued a code of its own: no retry is pending, and
        // the busy notice has nothing left to say.
        clearSkippedRefreshRetry();
        setBusyNotice(null);
      }
    } catch (err) {
      if (isStaleAccount(startedGeneration, targetAccountId) || isStaleSession()) return;
      const message = err instanceof Error ? err.message : t("qr.refreshFailedFallback", "Unable to refresh QR code");
      setError(message);
      toast({ platform: "whatsapp", title: t("qr.refreshFailed", "QR refresh failed"), description: message, variant: "destructive" });
    } finally {
      // The lock belongs to the account that took it: release it for this account
      // even while hidden under <Suspense>, so reveal does not stay wedged.
      if (isSameAccountAttempt(startedGeneration, targetAccountId)) {
        renewalInFlight.current = false;
        if (isMounted.current) setIsRefreshing(false);
      }
    }
  };

  // An unscanned code is replaced when it expires, so the popup always shows a code the
  // phone can still accept. It fires once per expiry: a failed refresh leaves the
  // countdown at zero, and a refresh the server skipped is retried on a backoff until
  // those retries run out.
  const awaitingScan = status.state === null || status.state === "connecting" || status.state === "close";
  const expired = secondsLeft === 0;
  // refreshQr is recreated every render; reading it through a ref keeps the effect keyed on
  // the expiry edge alone. refreshQr guards itself against overlapping a manual renewal.
  refreshQrRef.current = refreshQr;
  useEffect(() => {
    // The last retry can finish before React commits the expiry tick.
    if (!expired || !awaitingScan || skippedRetryCount.current > 0) return;
    // The session may have been reported gone between the render that zeroed the
    // countdown and this effect: a terminal session is never renewed.
    if (statusRef.current.state === "instance_not_found") return;
    if (reconnectInFlight.current) return;
    // The live clock is checked as well: switching to another account resets the
    // deadline in the same commit, and the countdown state update that follows has
    // not landed yet, so the previous account's expiry would otherwise renew the
    // code of the account that is now on screen.
    if (secondsUntil(qrDeadline.current) !== 0) return;
    void refreshQrRef.current?.();
  }, [expired, awaitingScan]);

  // The bounded first-code renewal of the reconnect scanner. After a reconnect
  // returns, the bridge can keep answering connecting — or report close before the
  // first code exists — with no code at all, and an ordinary poll never asks for a
  // new one: the owner would stare at an empty frame for the whole lifetime. While
  // the code is missing, one renewal is scheduled a few seconds into the wait, sent
  // through the ordinary refresh path with all of its guards. The effect is keyed on
  // the waiting edge alone, so consecutive empty answers never reschedule it and the
  // renewal cannot loop; once a code is on screen the lifetime cycle owns the wait.
  const awaitingFirstCode = onReconnectQr !== undefined && !hasReceivedCode.current
    && status.qr === null
    && (status.state === "connecting" || status.state === "close");
  useEffect(() => {
    if (!awaitingFirstCode || firstRenewalUsed.current) {
      clearFirstCodeRefresh();
      return;
    }
    // The attempt this renewal belongs to. An answer may only renew the code of the
    // account and the session that are on screen when it was scheduled: a newer
    // account, an ended session, and a closed popup all supersede it.
    const startedGeneration = accountGeneration.current;
    const targetAccountId = currentAccountIdRef.current;
    const startedSessionEpoch = authSessionEpochRef.current;
    const startedSignedOut = authSessionSignedOutRef.current;
    firstCodeRefreshTimer.current = window.setTimeout(() => {
      firstCodeRefreshTimer.current = null;
      if (!isMounted.current) return;
      if (reconnectInFlight.current || renewalInFlight.current) return;
      if (isStaleAccount(startedGeneration, targetAccountId)) return;
      if (isStaleAuthSession(startedSessionEpoch, startedSignedOut)) return;
      // The session may have been reported gone while the timer waited, and a code
      // may have arrived; neither leaves a wait to renew.
      const state = statusRef.current.state;
      const stillWaiting = statusRef.current.qr === null
        && (state === null || state === "connecting" || state === "close");
      if (!stillWaiting || firstRenewalUsed.current) return;
      firstRenewalUsed.current = true;
      void refreshQrRef.current?.();
    }, FIRST_CODE_REFRESH_MS);
    return clearFirstCodeRefresh;
  }, [awaitingFirstCode, clearFirstCodeRefresh, isStaleAccount, isStaleAuthSession]);

  // The retry is only useful while the owner is still waiting for a scan: once the
  // connection opens or the phone turns out to be the wrong one, there is nothing left
  // to renew. The pinned code goes with it: the session is not waiting for a scan.
  useEffect(() => {
    if (awaitingScan) return;
    clearSkippedRefreshRetry();
    pinnedQrRef.current = null;
  }, [awaitingScan, clearSkippedRefreshRetry]);

  // The owner chose to scan the right phone: restart the same connection's QR flow.
  const restartScan = async () => {
    // The rescan belongs to the account that asked for it: an answer that lands
    // after the owner moved on must not touch the new account.
    const startedGeneration = accountGeneration.current;
    const targetAccountId = socialAccountId;
    // The rescan belongs to the session it started under as well. The epoch moves
    // when that session ends, so an answer that lands after a sign-out, a user
    // switch, or a new sign-in of the same owner is dropped instead of shown.
    const startedSessionEpoch = authSessionEpochRef.current;
    const startedSignedOut = authSessionSignedOutRef.current;
    const isStaleAttempt = () =>
      isStaleAccount(startedGeneration, targetAccountId)
      || authSessionSignedOutRef.current
      || startedSignedOut
      || authSessionEpochRef.current !== startedSessionEpoch;
    if (reconnectInFlight.current) return;
    // A rescan that starts after the owner signed out belongs to a session nobody is
    // in, so no request is sent for it.
    if (startedSignedOut) return;
    setIsReconnecting(true);
    // Invalidate everything already in flight before the new attempt starts.
    pollGeneration.current += 1;
    // The retry of a skipped refresh belongs to the abandoned attempt.
    clearSkippedRefreshRetry();
    try {
      // One last status refresh before the reconnect takes over polling; the interval
      // is paused for the duration, and the generation bump in the finally block
      // discards this answer if it lands after the reconnect completed.
      void pollStatus();
      reconnectInFlight.current = true;
      const invokeResult = onReconnectQr
        ? await onReconnectQr()
        : await supabase.functions.invoke("whatsapp-evolution-bridge", {
            body: { action: "reconnect_qr", social_account_id: targetAccountId },
          });
      if (!invokeResult || isStaleAttempt()) return;
      if ("timedOut" in invokeResult && invokeResult.timedOut) {
        throw new Error(t("qr.refreshFailedFallback", "Unable to refresh QR code"));
      }
      const { data, error: invokeError } = invokeResult;
      if (invokeError || !data || typeof data !== "object" || Array.isArray(data) || data.error) {
        // The bridge answers a refusal with the code as its message, so the code is read
        // from the refused call: another operation holding the number is a case the owner
        // can retry, not a broken connection. Reuse a pre-decoded refusalCode when provided
        // so the response stream is never read twice.
        const predecodedCode =
          "refusalCode" in invokeResult ? invokeResult.refusalCode : undefined;
        const code =
          predecodedCode !== undefined
            ? predecodedCode
            : await readBridgeRefusalCode({ data, error: invokeError });
        if (isStaleAttempt()) return;
        if (code === WHATSAPP_OPERATION_IN_PROGRESS) {
          const message = t(
            "qr.busy",
            "This number is busy with another action right now. Wait a minute and try again.",
          );
          // The number is busy with another change. The notice stays until a rescan
          // works, because the status poll keeps answering while the claim is held.
          setBusyNotice(message);
          throw new Error(message);
        }
        throw new Error(invokeError?.message || data?.error || t("qr.refreshFailedFallback", "Unable to refresh QR code"));
      }
      if (isStaleAttempt()) return;
      mismatchSeen.current = false;
      const nextStatus: QrStatus = { qr: data.qr || null, state: data.state || null, expectedLast4: null };
      hasReceivedCode.current = !!nextStatus.qr;
      firstRenewalUsed.current = false;
      statusRef.current = nextStatus;
      setStatus(nextStatus);
      setError(null);
      setBusyNotice(null);
      restartQrClock();
      // The preflight poll of this rescan may have reported the session as gone, and
      // that stops both intervals. The reconnect brought the scanner back to life, so
      // the polling and countdown intervals are installed again before the fresh code
      // is shown: a code nobody polls for is a code that never connects.
      installPollingTimers(pollingEffectRun.current);
      // The reconnect response is authoritative: a status answer issued before it
      // completed belongs to the abandoned attempt and must not overwrite the fresh
      // QR with a stale state. On failure there is no fresh QR, so the racing refresh
      // is left to land and describe the current state.
      pollGeneration.current += 1;
    } catch (err) {
      if (isStaleAttempt()) return;
      const message = err instanceof Error ? err.message : t("qr.refreshFailedFallback", "Unable to refresh QR code");
      setError(message);
      toast({ platform: "whatsapp", title: t("qr.refreshFailed", "QR refresh failed"), description: message, variant: "destructive" });
    } finally {
      // The lock belongs to the account that took it: release it for this account
      // even while hidden under <Suspense>, so reveal does not stay wedged.
      if (isSameAccountAttempt(startedGeneration, targetAccountId)) {
        reconnectInFlight.current = false;
        if (isMounted.current) setIsReconnecting(false);
      }
    }
  };

  // After a mismatch, a settling "open" must not flip the card back to success: the
  // owner still has not answered which phone this connection belongs to.
  const showMismatch = status.state === "number_mismatch" || (status.state === "open" && mismatchSeen.current);

  if (showMismatch) {
    return (
      <Card className="border-0 shadow-none">
        <CardContent className="space-y-4 p-0">
          <p className="text-sm font-medium text-destructive">
            {t("qr.mismatch", "You scanned a different phone. This connection belongs to the number ending {{last4}}.", { last4: status.expectedLast4 ?? "" })}
          </p>
          {/* The mismatch card replaces the scanner card, so the notice is repeated here:
              a refused rescan has to stay visible after the toast is gone. */}
          {busyNotice && <p className="text-sm text-destructive">{busyNotice}</p>}
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button variant="outline" className="gap-2" onClick={() => void restartScan()} disabled={isReconnecting}>
              {isReconnecting ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              {t("qr.mismatchRescan", "Scan the right phone")}
            </Button>
            {onConnectAsNew && (
              <Button variant="outline" onClick={() => onConnectAsNew()} disabled={isReconnecting || connectAsNewLocked}>
                {t("qr.mismatchConnectNew", "Connect as a new account")}
              </Button>
            )}
          </div>
        </CardContent>
      </Card>
    );
  }

  if (status.state === "open") {
    return (
      <Card className="border-0 shadow-none">
        <CardContent className="flex items-center gap-3 p-0 text-green-700 dark:text-green-400">
          <CheckCircle2 className="h-6 w-6" />
          <div><p className="font-medium">{t("qr.connected", "WhatsApp connected")}</p><p className="text-sm">{t("qr.connectedHint", "Your Direct QR session is now active.")}</p></div>
        </CardContent>
      </Card>
    );
  }

  if (status.state === "instance_not_found") {
    return (
      <Card className="border-0 shadow-none">
        <CardContent className="space-y-2 p-0">
          <p className="text-sm font-medium text-destructive">
            {t(
              "qr.instanceNotFound",
              "This WhatsApp setup session is no longer available. Close this dialog and restart setup.",
            )}
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="border-0 shadow-none">
      {status.qr && secondsLeft > 0 && (
        <CardHeader className="px-0 pt-0">
          <CardTitle>{t("qr.scanTitle", "Scan the WhatsApp QR code")}</CardTitle>
          <CardDescription>{t("qr.scanHint", "Open WhatsApp on your phone, choose Linked devices, then scan this code.")}</CardDescription>
        </CardHeader>
      )}
      <CardContent className="space-y-4 px-0 pb-0">
        <div className="mx-auto flex aspect-square w-full max-w-[400px] items-center justify-center rounded-md border bg-white p-3">
          {status.qr && secondsLeft > 0 ? (
            <img src={qrImageSource(status.qr)} alt={t("qr.alt", "WhatsApp connection QR code")} width={400} height={400} className="h-full w-full" />
          ) : (
            <div className="flex flex-col items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-6 w-6 animate-spin" />
              {secondsLeft === 0 ? t("qr.expired", "QR code expired") : t("qr.waitingCode", "Waiting for QR code")}
            </div>
          )}
        </div>
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          {status.qr && secondsLeft > 0 && <span>{t("qr.waitingScan", "Waiting for phone scan")}</span>}
          <span>{t("qr.remaining", "{{count}}s remaining", { count: secondsLeft })}</span>
        </div>
        {(busyNotice || error) && (
          <p className="text-sm text-destructive">{busyNotice || error}</p>
        )}
        <Button variant="outline" className="w-full gap-2" onClick={() => void refreshQr()} disabled={isRefreshing}>
          <RefreshCw className={`h-4 w-4 ${isRefreshing ? "animate-spin" : ""}`} />
          {t("qr.refresh", "Refresh QR code")}
        </Button>
      </CardContent>
    </Card>
  );
}
