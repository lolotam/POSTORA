import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import "@/i18n";
import { useQueryClient } from "@tanstack/react-query";
import { describeSyncOutcome, type SyncOutcomeView } from "@/lib/whatsappSyncOutcome";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  MessageSquare,
  Phone,
  Shield,
  Zap,
  CheckCircle2,
  ExternalLink,
  Loader2,
  Smartphone,
  Cloud,
  ArrowRightLeft,
  Unplug,
  X,
  Check,
  RefreshCw,
  QrCode,
} from "lucide-react";
import type { MessagingAccount } from "@/hooks/useMessaging";
import {
  useWhatsAppConnect,
  useWhatsAppDisconnect,
  useWhatsAppReconnect,
  useDiscardPendingWhatsAppQr,
  useWhatsAppRequestSync,
} from "@/hooks/useWhatsAppConnect";
import { useReconnectableWhatsApp, type ReconnectableWhatsAppAccount } from "@/hooks/useReconnectableWhatsApp";
import { useReconnectableQrAccounts } from "@/hooks/useReconnectableQrAccounts";
import {
  DELETE_ACCOUNT_BUSY,
  DELETE_BLOCKED_BY_RECORDS,
  DELETE_INSTANCE_REMOVAL_FAILED,
  DELETE_REQUIRES_ADMIN,
  DELETE_REQUIRES_CONNECTOR,
  DELETE_REMOTE_LOGOUT_UNCONFIRMED,
  useDeleteDisconnectedWhatsApp,
} from "@/hooks/useDeleteDisconnectedWhatsApp";
import {
  WHATSAPP_OPERATION_IN_PROGRESS,
  readBridgeRefusalCode,
} from "@/lib/whatsappOperationCodes";
import {
  readBridgeWhatsAppQrStatus,
  readOwnedWhatsAppQrAccountState,
} from "@/lib/whatsappQrReconnect";
import {
  extractSupabaseSessionId,
  readAuthSessionChange,
  readAuthSessionUserId,
} from "@/lib/whatsappAuthSession";
import type {
  QrLiveSessionCheck,
  QrLiveSessionStatus,
  QrLiveSessionVerificationMode,
} from "@/lib/whatsappAuthSession";
import { WhatsAppAccountName, WhatsAppIsolatedLabel } from "./WhatsAppAccountName";
import { DisconnectedAccountActions } from "./DisconnectedAccountActions";
import { useUserRole } from "@/hooks/useUserRole";
import { useAuth } from "@/hooks/useAuth";
import { useFeatureFlags } from "@/hooks/useFeatureFlags";
import { useWhatsAppTpStatus } from "@/hooks/useWhatsAppTpStatus";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Info, Clock } from "lucide-react";
import { toast } from "@/hooks/use-toast";
import { WhatsAppQrDisclaimerDialog } from "./WhatsAppQrDisclaimerDialog";
import { WhatsAppQrScanner, type QrReconnectResponse } from "./WhatsAppQrScanner";
import { AccountSetupSummaryList } from "./AccountSetupSummaryList";
import { useWhatsAppSetupSummary } from "@/hooks/useWhatsAppSetupSummary";
import { supabase } from "@/integrations/supabase/client";

// The live-session contract of a QR onboarding lives in the shared auth-session
// module, so the Setup route can read it without importing a component. The types
// are re-exported here because this module is where the QR flow has always been
// read from, and every existing import of them keeps working unchanged. The
// timeout constant is not re-exported: a component module that exports a value
// breaks the fast refresh of the page, so its readers import it from the module
// that owns it.
export type { QrLiveSessionCheck, QrLiveSessionStatus, QrLiveSessionVerificationMode };

// Server worst case for `reconnect_qr`: 5 sequential Evolution API calls
// (fetchInstance, connectionState, logout, setWebhook, connect), each bounded
// at 10s fetch + 10s JSON body in `_shared/evolutionApi.ts` = 100s, inside the
// 180s `WHATSAPP_CLAIM_TTL_SECONDS.long` operation claim (with 30s provider guard).
const SERVER_EVOLUTION_WORST_CASE_MS = 5 * 20_000;
// Margin for DB claim/save RPCs, request/response transport latency, and the
// 3s `REFUSAL_BODY_TIMEOUT_MS` refusal decode, while remaining bounded below
// the 180s server claim TTL so a wedged invocation still releases on the client.
const QR_RECONNECT_NETWORK_SLACK_MS = 20_000;

/**
 * Upper bound on a single QR reconnect request (invoke + refusal-body decode).
 * Derived from the 100s five-call Evolution worst case plus 20s transport, DB,
 * and refusal-decode headroom (120s total, well under the 180s server claim TTL
 * and with full margin over the 60s edge worker ceiling where enforced).
 */
export const QR_RECONNECT_TIMEOUT_MS =
  SERVER_EVOLUTION_WORST_CASE_MS + QR_RECONNECT_NETWORK_SLACK_MS;

/**
 * Upper bound on the reconciliation that follows a timed-out QR reconnect.
 *
 * A reconnect that runs past the client deadline often finished on the server: the
 * account is either connected already, or the bridge stored a fresh QR for it. Both
 * answers are worth reading back, but the owner must not wait for them forever, so
 * the reconciliation gets its own short budget and fails closed when it runs out.
 */
export const QR_RECONNECT_RECONCILE_TIMEOUT_MS = 5_000;

/**
 * Upper bound on a single `create_and_get_qr` onboarding request.
 *
 * The edge worker's confirmed timeout is 150s (see docs/runbooks/deploy-edge-function.md),
 * so this leaves 10s of transport slack before the owner's QR slot is released. It has
 * to be longer than the worker timeout, otherwise a request that is still running on
 * the server would free the slot and let a duplicate onboarding start for the same
 * owner.
 */
export const QR_ONBOARDING_TIMEOUT_MS = 160_000;

/**
 * How often a pending resume retries a live-session verification that could not be read.
 *
 * A read that fails is not a proof that the session ended, so the resume is retried a
 * bounded number of times before it is given up. The bound keeps a session that stays
 * unreadable from polling forever.
 */
export const PENDING_RESUME_MAX_RETRIES = 2;

/** The pause between two pending-resume verification attempts. */
export const PENDING_RESUME_RETRY_DELAY_MS = 1_000;

function makeTimeoutResponse(): QrReconnectResponse {
  return {
    data: null,
    error: new Error("QR reconnect request timed out"),
    refusalCode: null,
    timedOut: true,
  };
}

/** Runs one `reconnect_qr` edge call + refusal decode under a single bounded deadline. */
async function requestQrReconnect(accountId: string): Promise<QrReconnectResponse> {
  const controller = new AbortController();
  let timedOut = false;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<QrReconnectResponse>((resolve) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
      resolve(makeTimeoutResponse());
    }, QR_RECONNECT_TIMEOUT_MS);
  });

  const attemptPromise = (async (): Promise<QrReconnectResponse> => {
    try {
      const { data, error } = await supabase.functions.invoke("whatsapp-evolution-bridge", {
        body: { action: "reconnect_qr", social_account_id: accountId },
        signal: controller.signal,
      });
      if (timedOut || controller.signal.aborted) {
        return makeTimeoutResponse();
      }
      // Decode any refusal body before releasing the lock so slow refusal reads
      // cannot unlock the row early or force callers to read the response body twice.
      const refusalCode =
        error || data?.error
          ? await readBridgeRefusalCode({ data, error }, { signal: controller.signal })
          : null;
      return { data, error, refusalCode };
    } catch (err) {
      if (timedOut || controller.signal.aborted) {
        return makeTimeoutResponse();
      }
      return {
        data: null,
        error: err instanceof Error ? err : new Error("QR reconnect request failed"),
        refusalCode: null,
      };
    }
  })();

  try {
    return await Promise.race([attemptPromise, timeoutPromise]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

/**
 * The status of a live-session check.
 *
 * A check that carries no `status` (an older caller, or a test double) is read
 * through its `active` flag instead, so such a check behaves exactly as it did
 * before the status was introduced.
 */
function readLiveSessionStatus(check: {
  status?: QrLiveSessionStatus;
  active: boolean;
}): QrLiveSessionStatus {
  return check.status ?? (check.active ? "active" : "ended");
}

/**
 * The live state a pending resume has to yield to.
 *
 * It is kept in a ref and synced on every render, so the checks that run after an
 * await read the state of the moment they run and not the state the effect was closed
 * over.
 */
type LiveResumeContext = {
  qrAccountId: string | null;
  focusedAccountId: string | null;
  qrConnecting: boolean;
  qrNameOpen: boolean;
  qrDisclaimerOpen: boolean;
  qrReconnectLock: WhatsAppQrReconnectLock | undefined;
  isQrOperationLocked: () => boolean;
};

/**
 * Whether the scanner can be opened for a quarantined account right now.
 *
 * The scanner can only be opened for an account the parent keeps for a resume: a card
 * that runs on its own has nowhere to keep it. It also cannot open over a dialog, over
 * another QR operation, or over a page that is scoped to another account, because that
 * hides what the owner is looking at.
 */
function canOpenQuarantinedScanner(live: LiveResumeContext, accountId: string): boolean {
  return (
    live.qrReconnectLock?.pendingProvisionedAccountId === accountId &&
    live.qrAccountId === null &&
    !live.qrConnecting &&
    !live.isQrOperationLocked() &&
    !(live.focusedAccountId && live.focusedAccountId !== accountId) &&
    !live.qrNameOpen &&
    !live.qrDisclaimerOpen
  );
}

/**
 * The session binding of a request whose result must not outlive the session that
 * started it.
 *
 * Both members are bound to the same captured scope and epoch, so a result can only
 * ever be applied to the session that produced it.
 */
export interface QrOnboardingSession {
  /**
   * Verifies the live authenticated session on top of the captured scope and epoch.
   *
   * The mode says what the answer is going to be used for: an onboarding starts a
   * fresh request, while a resume hands a provisioned account to the owner. A resume
   * therefore drops an account of a replaced session, while an onboarding only gets it
   * out of the way.
   */
  verify: (options?: { mode?: QrLiveSessionVerificationMode }) => Promise<QrLiveSessionCheck>;
  /** Records a provisioned account id against the session that started the request. */
  reportProvisionedAccount: (accountId: string) => void;
}

/** The shape of a `create_and_get_qr` answer this component reads. */
interface QrOnboardingResponse {
  data: { social_account_id?: string; error?: string } | null;
  error: { message?: string } | null;
}

/**
 * Runs one `create_and_get_qr` edge call under a single bounded deadline.
 *
 * The deadline is longer than the edge worker's own timeout, so a request that is still
 * running on the server is never cut short; it only stops a request that never settles
 * from pinning the owner's QR slot forever. The request itself is aborted when the
 * deadline fires, so the browser does not keep the connection (and the server-side
 * work) alive for a result nobody will read.
 *
 * The verified session's access token is bound onto the call when there is one, so the
 * request cannot run under a session other than the one that was verified. The client
 * only adds its own `Authorization` header when the request does not carry one.
 */
async function requestQrOnboarding(
  body: { action: string; risk_consent: boolean; connection_name: string | null },
  accessToken: string | null,
): Promise<QrOnboardingResponse> {
  const controller = new AbortController();
  let timedOut = false;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<QrOnboardingResponse>((resolve) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
      resolve({ data: null, error: new Error("QR onboarding request timed out") });
    }, QR_ONBOARDING_TIMEOUT_MS);
  });

  const attemptPromise = (async (): Promise<QrOnboardingResponse> => {
    try {
      const { data, error } = await supabase.functions.invoke(
        "whatsapp-evolution-bridge",
        accessToken
          ? { body, headers: { Authorization: `Bearer ${accessToken}` }, signal: controller.signal }
          : { body, signal: controller.signal },
      );
      if (timedOut || controller.signal.aborted) {
        return { data: null, error: new Error("QR onboarding request timed out") };
      }
      return { data, error };
    } catch (err) {
      if (timedOut || controller.signal.aborted) {
        return { data: null, error: new Error("QR onboarding request timed out") };
      }
      return {
        data: null,
        error: err instanceof Error ? err : new Error("QR onboarding request failed"),
      };
    }
  })();

  try {
    return await Promise.race([attemptPromise, timeoutPromise]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

/**
 * What a post-timeout reconciliation concluded about the account.
 *
 * `connected` means a fresh owner-scoped read proved the account is active, and
 * `qr_ready` means the bridge holds a code the owner can still scan. `unknown` means
 * nothing could be proven, so the owner is told the reconnect did not start.
 */
type QrReconnectReconcileOutcome =
  | { outcome: "connected" }
  | { outcome: "qr_ready" }
  | { outcome: "unknown" };

/**
 * Reads back what actually happened to an account whose reconnect ran past the
 * client deadline.
 *
 * The deadline says nothing about the server: the request may well have finished
 * there. So the account is read back with a fresh, owner-scoped query, and when it
 * is still not active the bridge is asked for the code it holds. Nothing is
 * concluded from a cached or stale answer, and the whole read runs under one short
 * budget: when the budget runs out the reads are aborted and the outcome stays
 * unknown, which is the same answer as a reconciliation that found nothing.
 */
async function reconcileQrReconnectAfterTimeout(
  accountId: string,
  ownerId: string | null,
): Promise<QrReconnectReconcileOutcome> {
  // Without an owner there is no owner-scoped read to make, and an unscoped read
  // could answer for somebody else's account, so the reconciliation fails closed.
  if (!ownerId) return { outcome: "unknown" };

  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<QrReconnectReconcileOutcome>((resolve) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      resolve({ outcome: "unknown" });
    }, QR_RECONNECT_RECONCILE_TIMEOUT_MS);
  });

  try {
    return await Promise.race([
      readQrReconnectOutcome(accountId, ownerId, controller.signal),
      timeoutPromise,
    ]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

/**
 * What one reconciliation run concluded.
 *
 * A read that fails proves nothing about the account, so it leaves the outcome
 * unknown rather than reporting a state the server never confirmed.
 */
async function readQrReconnectOutcome(
  accountId: string,
  ownerId: string,
  signal: AbortSignal,
): Promise<QrReconnectReconcileOutcome> {
  try {
    const state = await readOwnedWhatsAppQrAccountState(accountId, ownerId, signal);
    if (state === "active") return { outcome: "connected" };

    // The account is not confirmed active, so the bridge is asked for the code it
    // holds. It stored one before the client deadline whenever the provider answered
    // in time, and that code is still the one the owner can scan.
    const status = await readBridgeWhatsAppQrStatus(accountId, signal);
    if (status.failed) return { outcome: "unknown" };

    if (status.state?.toLowerCase() === "open") {
      // The bridge reconciled the session on its side. Only a fresh owner-scoped read
      // can confirm that, so the account is read back once more before the reconnect
      // is called a success.
      const confirmed = await readOwnedWhatsAppQrAccountState(accountId, ownerId, signal);
      return confirmed === "active" ? { outcome: "connected" } : { outcome: "unknown" };
    }

    const qr = status.qr;
    if (
      typeof qr === "string" &&
      qr.trim().length > 0 &&
      status.state !== "instance_not_found" &&
      status.state !== "number_mismatch"
    ) {
      return { outcome: "qr_ready" };
    }
    return { outcome: "unknown" };
  } catch {
    // An aborted or failed read proves nothing, so the outcome stays unknown.
    return { outcome: "unknown" };
  }
}

export interface WhatsAppQrReconnectLock {
  reconnectingId: string | null;
  tryAcquire: (accountId: string) => (() => void) | null;
  captureSessionGuard?: () => () => boolean;
  /**
   * A guard for a result that belongs to one attempt and to no later one.
   *
   * Every attempt bumps a counter, so the guard stops answering "yes" as soon as a
   * newer reconnect or onboarding starts, or the session the attempt ran under ends.
   */
  captureAttemptGuard?: () => () => boolean;
  /**
   * A guard for a request whose result must not outlive the session that started it.
   * It verifies the live authenticated session on top of the scope and epoch.
   */
  captureLiveSessionGuard?: () => QrOnboardingSession;
  /** True while a QR onboarding (`create_and_get_qr`) holds the owner's QR slot. */
  onboardingBusy?: boolean;
  /** Takes the owner's QR slot for an onboarding, or null when the slot is taken. */
  tryAcquireOnboarding?: () => (() => void) | null;
  /**
   * Moves the owner's attempt counter.
   *
   * A scanner that is opened without a request of its own is an attempt too: it
   * supersedes the attempt whose result is still on its way, so that result is
   * dropped instead of racing the scanner that is already open.
   */
  bumpAttempt?: () => void;
  /**
   * The provisioned account id that is still waiting to be scanned, or null.
   *
   * It stays until the scanner completes, the owner dismisses it, or the session ends,
   * so a visit that leaves the scanner alone does not lose the provisioned account.
   */
  pendingProvisionedAccountId?: string | null;
  /**
   * Clears the pending provisioned account, but only when it is the one that was
   * handled: an older scanner closing must not wipe a newer provisioned account.
   */
  clearProvisionedAccount?: (expectedAccountId: string) => void;
  /**
   * The epoch of the authenticated session the owner is currently working under.
   *
   * It moves whenever that session is invalidated (a sign-out, a user switch, or a
   * replaced session), so a scanner that was opened under an older epoch belongs to a
   * session that is no longer the owner's and has to be closed.
   */
  sessionEpoch?: number;
}

/**
 * Returns focus to the button that opened a dialog only when it is still mounted, enabled,
 * and not the document body; otherwise lands on the always-present card title.
 */
function restoreOpenerFocus(opener: HTMLElement | null, fallback: HTMLElement | null) {
  const canFocusOpener =
    opener !== null &&
    opener !== document.body &&
    opener.isConnected &&
    !(opener as HTMLButtonElement).disabled;
  (canFocusOpener ? opener : fallback)?.focus();
}

interface WhatsAppSetupProps {
  connectedAccounts: MessagingAccount[];
  /** When set (e.g. via `?account=<id>`), limit setup display to that account. */
  focusedAccountId?: string | null;
  onSwitchDisconnect?: (accountId: string) => void;
  onReconnected?: (accountId: string) => void;
  onConnectClick?: () => void;
  /** Parent-owned QR reconnect lock so in-flight state survives Connect-tab unmount/remount. */
  qrReconnectLock?: WhatsAppQrReconnectLock;
}

/**
 * Whether a reconnect answer is a refusal rather than a fresh QR code.
 *
 * An answer without a payload is a refusal too: the bridge that answers with
 * nothing has no code to show, so opening a scanner for it would show a scanner
 * for a connection that was never started. An array is refused for the same
 * reason: it is not a QR answer, and reading a payload out of it would be
 * reading a field that is not there.
 */
function isQrReconnectRefusal(data: unknown): boolean {
  if (!data || typeof data !== "object" || Array.isArray(data)) return true;
  return Boolean((data as { error?: unknown }).error);
}

export function WhatsAppSetup({
  connectedAccounts,
  focusedAccountId,
  onSwitchDisconnect,
  onReconnected,
  qrReconnectLock,
}: WhatsAppSetupProps) {
  const { t } = useTranslation("whatsapp");
  const { user } = useAuth();
  const whatsappAccounts = connectedAccounts.filter(
    (a) => a.platform === "whatsapp" && (!focusedAccountId || a.id === focusedAccountId),
  );
  const hasConnected = whatsappAccounts.length > 0;
  const connect = useWhatsAppConnect();
  const disconnect = useWhatsAppDisconnect();
  const reconnect = useWhatsAppReconnect({ onReconnected });
  const discardPendingQr = useDiscardPendingWhatsAppQr();
  const deleteDisconnected = useDeleteDisconnectedWhatsApp();
  const { data: rawReconnectable = [] } = useReconnectableWhatsApp();
  const { data: rawReconnectableQr = [], isError: qrAccountsError, refetch: refetchQrAccounts } = useReconnectableQrAccounts();
  const reconnectable = focusedAccountId
    ? rawReconnectable.filter((a) => a.id === focusedAccountId)
    : rawReconnectable;
  const reconnectableQr = focusedAccountId
    ? rawReconnectableQr.filter((a) => a.id === focusedAccountId)
    : rawReconnectableQr;
  const requestSync = useWhatsAppRequestSync();
  const { isAdmin } = useUserRole();
  const { flags } = useFeatureFlags();
  const queryClient = useQueryClient();
  const cloudApiEnabled = flags.waCloudApiEnabled;
  const evolutionQrEnabled = flags.waEvolutionQrEnabled;
  const { status: tpStatus, isLoading: tpLoading } = useWhatsAppTpStatus();

  const [pendingMode, setPendingMode] = useState<"cloud_api" | "coexistence" | null>(null);
  const [qrNameOpen, setQrNameOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [connectionName, setConnectionName] = useState<string | null>(null);
  const [qrDisclaimerOpen, setQrDisclaimerOpen] = useState(false);
  const [qrAccountId, setQrAccountId] = useState<string | null>(null);
  const qrOpenerRef = useRef<HTMLElement | null>(null);
  const [qrConnecting, setQrConnecting] = useState(false);
  // The component-local half of the onboarding lock. The owner's slot above the
  // component is the source of truth, so a remount keeps the lock; this ref only covers
  // the window between taking the slot and the next render.
  const qrOnboardingLockRef = useRef(false);
  const isMountedRef = useRef(true);
  // A layout effect, not a passive one: the flag has to be false during the commit that
  // unmounts this component. A passive cleanup runs later, so a request that settles in
  // between would still see the component as mounted and would take the branch that
  // opens a scanner instead of the one that keeps the provisioned account for later.
  useLayoutEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  // True while an onboarding holds the owner's QR slot, even when it was started by a
  // component that is no longer mounted.
  const onboardingBusy = qrReconnectLock?.onboardingBusy ?? false;
  const isQrOnboardingLocked = () => qrOnboardingLockRef.current || onboardingBusy;
  const [switchTarget, setSwitchTarget] = useState<MessagingAccount | null>(null);
  const [disconnectTarget, setDisconnectTarget] = useState<MessagingAccount | null>(null);
  const [syncingAccountId, setSyncingAccountId] = useState<string | null>(null);
  const [internalQrReconnectingId, setInternalQrReconnectingId] = useState<string | null>(null);
  const internalQrReconnectLockRef = useRef<symbol | null>(null);
  // Whether this component holds the owner's QR slot right now. The rendered state is
  // one render behind, so the slot is tracked here as well: a check that runs after an
  // await has to see the operation that was started or finished in the meantime, and
  // not the one the render it was created in carried.
  const qrSlotHeldRef = useRef(false);
  // The component-local fallback for the attempt token. It only exists when no parent
  // lock owns the attempt, and it moves whenever an attempt starts here, so a result
  // that belongs to a superseded attempt is dropped instead of applied.
  const internalQrAttemptSeqRef = useRef(0);
  // The owner this component currently renders for. A check that runs after an await
  // reads it instead of the value it was closed over, so a user switch is seen even
  // though the running handler still holds the old owner.
  const latestOwnerIdRef = useRef<string | null>(user?.id ?? null);
  latestOwnerIdRef.current = user?.id ?? null;
  // The owner the previous render rendered for. A change of owner ends the session
  // the pending work belongs to, so it is compared against the current one.
  const previousOwnerIdRef = useRef<string | null>(user?.id ?? null);
  // The session the component works under, when it works without a parent lock.
  //
  // Without a parent lock there is no store above the component that could tell a
  // finished session from a running one, so the component keeps its own epoch. It
  // moves whenever the session ends: the owner signed out, signed in as somebody
  // else, or signed in again with a new session.
  const internalSessionEpochRef = useRef(0);
  // True while no owner is signed in.
  const internalSignedOutRef = useRef(false);
  // The owner and the session id of the last auth observation. `undefined` means
  // "not observed yet", which is different from `null`, which means "observed and
  // gone".
  const observedAuthUserIdRef = useRef<string | null | undefined>(undefined);
  const observedAuthSessionIdRef = useRef<string | null | undefined>(undefined);
  const authEventSeqRef = useRef(0);
  // True while the live session of the mount is still being read. Until that read
  // lands, nothing is known about the session the component works under, so a
  // sign-in that arrives in that window cannot be compared with the session it
  // replaces — and the work started in it belongs to a session that is over.
  const authSeedPendingRef = useRef(false);
  // Whether a parent owns the session guard. With a parent lock the parent answers
  // the session question, so this component does not watch the auth events itself.
  const hasParentSessionGuard = Boolean(qrReconnectLock?.captureSessionGuard);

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
        internalSessionEpochRef.current += 1;
      }
      internalSignedOutRef.current = change.signedOut;
      observedAuthUserIdRef.current = nextUserId;
      observedAuthSessionIdRef.current = nextSessionId;
    },
    [],
  );

  // Seeds the standalone session observation from the current live session so a
  // same-user re-sign-in (new session_id) or owner switch without a prior auth event
  // is still recognized as a session change.
  const seedObservedAuthSession = useCallback(async () => {
    const startSeq = authEventSeqRef.current;
    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (!isMountedRef.current || authEventSeqRef.current !== startSeq) return;
      // A session that could not be read is not an empty session: the observation
      // stays as it is, so a failed read never looks like a signed-out owner.
      if (sessionError) return;
      const session = sessionData?.session ?? null;
      if (!session) return;
      observedAuthUserIdRef.current = readAuthSessionUserId(session);
      observedAuthSessionIdRef.current = extractSupabaseSessionId(session);
    } catch {
      // A session that cannot be read leaves the fallback user observation intact;
      // auth events still report transitions that arrive afterwards.
    } finally {
      // The window in which a sign-in ends the session is over, unless an auth
      // event already closed it.
      if (authEventSeqRef.current === startSeq) {
        authSeedPendingRef.current = false;
      }
    }
  }, []);

  // The session the component works under, tracked in the layout phase.
  //
  // The rendered owner is the first sign that the session ended, but the auth event
  // that ends a session does not always come with a render. The auth listener is
  // therefore read here as well, so the epoch moves before the next render — a
  // request that settles between the sign-out and the render still sees the ended
  // session.
  useLayoutEffect(() => {
    const nextOwnerId = user?.id ?? null;
    const previousOwnerId = previousOwnerIdRef.current;
    if (previousOwnerId !== nextOwnerId) {
      previousOwnerIdRef.current = nextOwnerId;
      internalSessionEpochRef.current += 1;
      internalSignedOutRef.current = nextOwnerId === null;
    }
  });

  useLayoutEffect(() => {
    // With a parent lock the parent owns the session, so the parent answers the
    // session question and this component does not watch the auth events at all.
    if (hasParentSessionGuard) return;
    if (observedAuthUserIdRef.current === undefined) {
      observedAuthUserIdRef.current = latestOwnerIdRef.current;
    }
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
  }, [applyAuthObservation, hasParentSessionGuard, seedObservedAuthSession]);
  const qrReconnectingId = qrReconnectLock ? qrReconnectLock.reconnectingId : internalQrReconnectingId;
  const tryAcquireQrReconnectLock =
    qrReconnectLock?.tryAcquire ??
    ((accountId: string) => {
      if (isQrOnboardingLocked() || internalQrReconnectLockRef.current !== null) return null;
      const token = Symbol(accountId);
      internalQrReconnectLockRef.current = token;
      internalQrAttemptSeqRef.current += 1;
      setInternalQrReconnectingId(accountId);
      return () => {
        if (internalQrReconnectLockRef.current !== token) return;
        internalQrReconnectLockRef.current = null;
        setInternalQrReconnectingId(null);
      };
    });
  const [deleteTarget, setDeleteTarget] = useState<ReconnectableWhatsAppAccount | null>(null);
  const deleteOpenerRef = useRef<HTMLElement | null>(null);
  // The confirmation the delete belongs to. A request that settles after the owner closed
  // and reopened the confirmation must not close the newer one.
  const deleteTargetRef = useRef<ReconnectableWhatsAppAccount | null>(null);
  deleteTargetRef.current = deleteTarget;
  // Always mounted, unlike the Previously connected list, which disappears with its last row.
  const cardTitleRef = useRef<HTMLParagraphElement | null>(null);
  // Loaded while the dialog is open so the user sees what stays attached before
  // disconnecting — the reassurance that a disconnect is reversible.
  const disconnectSummary = useWhatsAppSetupSummary(disconnectTarget?.id ?? null);

  const isQrReconnectLocked = () =>
    internalQrReconnectLockRef.current !== null || qrReconnectingId !== null;
  const isQrOperationLocked = () => isQrOnboardingLocked() || isQrReconnectLocked();
  /**
   * Whether a QR operation holds the owner's slot right now.
   *
   * It answers for the moment it is called, not for the render the caller was
   * created in, so an operation that started or finished while the caller waited is
   * taken into account.
   */
  const isQrSlotBusy = () =>
    qrSlotHeldRef.current ||
    qrOnboardingLockRef.current ||
    (qrReconnectLock?.onboardingBusy ?? false);
  const qrOperationBusy = qrConnecting || qrReconnectingId !== null || onboardingBusy;

  // The session epoch the open scanner was opened under. A scanner that outlives the
  // session it was opened for is closed as soon as the epoch moves, because the account
  // it shows belongs to a session that is no longer the owner's.
  const qrScannerOpenedEpochRef = useRef<number | null>(null);
  const latestSessionEpochRef = useRef<number | null>(null);
  latestSessionEpochRef.current = qrReconnectLock?.sessionEpoch ?? null;
  // The provisioned account whose scanner was opened from a pending resume. It is
  // cleared when that scanner is closed, so a later visit does not reopen it.
  const resumedProvisionedAccountRef = useRef<string | null>(null);
  /**
   * The provisioned account whose session could not be confirmed, together with the
   * session it was provisioned under.
   *
   * The account is quarantined until a later check confirms that session. An account
   * of a session that was never confirmed may not belong to the owner who is looking
   * at the page, and a notice about it would tell whoever is looking that something
   * was provisioned for them.
   */
  const [quarantinedProvisioning, setQuarantinedProvisioning] = useState<{
    accountId: string;
    session: QrOnboardingSession;
  } | null>(null);
  /** The account that is quarantined right now, or null when there is none. */
  const quarantinedAccountId = quarantinedProvisioning?.accountId ?? null;

  /**
   * Opens the scanner for an account and remembers the session epoch it was opened
   * under, so a later session invalidation can close it again.
   */
  const openQrScanner = (accountId: string) => {
    qrScannerOpenedEpochRef.current = latestSessionEpochRef.current;
    setQrAccountId(accountId);
  };

  // A scanner that was opened under an older session epoch shows an account that
  // belongs to a session the owner no longer holds, so it is closed as soon as the
  // epoch moves. It is not a dismissal: the provisioned account is kept, because the
  // session was invalidated rather than the account being abandoned.
  useLayoutEffect(() => {
    if (qrAccountId === null) return;
    if (qrScannerOpenedEpochRef.current === null) return;
    const currentEpoch = qrReconnectLock?.sessionEpoch;
    if (currentEpoch === undefined) return;
    if (currentEpoch === qrScannerOpenedEpochRef.current) return;
    qrScannerOpenedEpochRef.current = null;
    resumedProvisionedAccountRef.current = null;
    setQrAccountId(null);
  }, [qrAccountId, qrReconnectLock?.sessionEpoch]);

  /**
   * Takes the owner's QR slot for an onboarding. Without a parent lock the component
   * owns the lock for as long as it stays mounted.
   */
  const tryAcquireQrOnboardingLock = (): (() => void) | null => {
    if (qrReconnectLock?.tryAcquireOnboarding) {
      return qrReconnectLock.tryAcquireOnboarding();
    }
    if (qrOnboardingLockRef.current) return null;
    return () => {};
  };

  /**
   * Takes the owner's QR slot and keeps track of it.
   *
   * The slot is released as soon as the attempt that took it is over, so the owner is
   * never locked out of a retry while the reconciliation that follows a timeout runs.
   */
  const acquireQrSlot = (take: () => (() => void) | null): (() => void) | null => {
    const release = take();
    if (!release) return null;
    qrSlotHeldRef.current = true;
    return () => {
      qrSlotHeldRef.current = false;
      release();
    };
  };

  // Mirrors the bridge's validation (trim, non-empty, <= 60) so an invalid name is
  // never sent for the server to substitute.
  const trimmedName = nameDraft.trim();
  const confirmConnectionName = () => {
    if (!trimmedName || trimmedName.length > 60 || isQrOperationLocked()) return;
    setConnectionName(trimmedName);
    setQrNameOpen(false);
    setQrDisclaimerOpen(true);
  };

  // Direct QR imports history from the Evolution session rather than from Meta, so it does
  // not share the coexistence sync hook. The sweep runs in the background on the server and
  // records its outcome when it finishes; this polls for that record so the user learns how
  // many chats landed and whether to press the button again.
  const readSyncOutcome = async (socialAccountId: string): Promise<SyncOutcomeView | null> => {
    const { data, error } = await supabase.functions.invoke("whatsapp-evolution-bridge", {
      body: { action: "get_sync_status", social_account_id: socialAccountId },
    });
    if (error) throw error;
    return (data?.last_sync_outcome as SyncOutcomeView | null) ?? null;
  };

  const syncPastChats = async (socialAccountId: string) => {
    setSyncingAccountId(socialAccountId);
    try {
      const previousFinishedAt = (await readSyncOutcome(socialAccountId))?.finished_at ?? null;
      const { error } = await supabase.functions.invoke("whatsapp-evolution-bridge", {
        body: { action: "sync_past_chats", social_account_id: socialAccountId },
      });
      if (error) throw error;
      toast({ platform: "whatsapp",
        title: t("setup.importing", "Importing your conversations"),
        description: t("setup.importingHint", "This can take a minute for large accounts."),
      });

      const deadline = Date.now() + 5 * 60_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => window.setTimeout(resolve, 3000));
        const outcome = await readSyncOutcome(socialAccountId);
        if (outcome?.finished_at && outcome.finished_at !== previousFinishedAt) {
          toast(describeSyncOutcome(outcome));
          queryClient.invalidateQueries({ queryKey: ["messaging-conversations"] });
          return;
        }
      }
      toast({ platform: "whatsapp",
        title: t("setup.stillImporting", "Still importing"),
        description: t("setup.stillImportingHint", "Large accounts keep importing in the background. Check the inbox in a few minutes."),
      });
    } catch (error) {
      toast({ platform: "whatsapp",
        title: t("setup.importFailed", "Could not import conversations"),
        description: error instanceof Error ? error.message : t("setup.tryAgain", "Please try again."),
        variant: "destructive",
      });
    } finally {
      setSyncingAccountId(null);
    }
  };

  /**
   * The guard for a result that belongs to the session it was requested under.
   *
   * With a parent lock the parent owns the session, so it answers. Without one the
   * component answers for itself: the result belongs to the owner it was requested
   * for, and to the session that was live when it was requested. A request that
   * settles after the owner signed out, signed in as somebody else, or signed in
   * again with a new session is dropped instead of applied.
   */
  const captureQrSessionGuard = () => {
    if (qrReconnectLock?.captureSessionGuard) {
      return qrReconnectLock.captureSessionGuard();
    }
    const capturedOwnerId = latestOwnerIdRef.current;
    const capturedEpoch = internalSessionEpochRef.current;
    // Whether the owner was already signed out when the request started. A request
    // that starts without a session belongs to no session, so it may never be applied.
    const startedSignedOut = internalSignedOutRef.current;
    return () =>
      isMountedRef.current &&
      !startedSignedOut &&
      !internalSignedOutRef.current &&
      latestOwnerIdRef.current === capturedOwnerId &&
      internalSessionEpochRef.current === capturedEpoch;
  };

  /**
   * The guard for a result that belongs to one attempt and to no later one.
   *
   * The parent owns the counter when there is a parent lock, because only the parent
   * survives a remount. Without one, the component keeps its own, and the attempt
   * that is running is the only one that can still be current.
   */
  const captureQrAttemptGuard = () => {
    if (qrReconnectLock?.captureAttemptGuard) {
      return qrReconnectLock.captureAttemptGuard();
    }
    const attemptSeq = internalQrAttemptSeqRef.current;
    return () => internalQrAttemptSeqRef.current === attemptSeq && isMountedRef.current;
  };

  /**
   * The guard for a request whose result must not outlive the session that started it.
   * Without a parent lock it falls back to the mounted check the reconnect uses.
   */
  const captureQrLiveSessionGuard = useCallback((): QrOnboardingSession => {
    if (qrReconnectLock?.captureLiveSessionGuard) {
      return qrReconnectLock.captureLiveSessionGuard();
    }
    return {
      verify: async () => ({
        status: isMountedRef.current ? ("active" as const) : ("ended" as const),
        active: isMountedRef.current,
        accessToken: null,
      }),
      // Without a parent lock there is no store above the component that could keep a
      // provisioned account for a later visit, so there is nothing to report to.
      reportProvisionedAccount: () => {},
    };
  }, [qrReconnectLock]);

  // Reconnect-in-place keeps the account row, so the AI agent setup and history attached
  // to it survive; the scanner that mounts on success polls the same id.
  // Both list-initiated reconnects and mismatch retries inside the scanner share this lock
  // so closing the scanner mid-request keeps the row (and other lists' delete icons) locked
  // until the request settles.
  //
  // The attempt token is captured after the lock is taken, because taking the lock is
  // what starts the attempt: a newer reconnect or onboarding makes this one stale.
  const runReconnectQrAttempt = async (
    accountId: string,
  ): Promise<{
    result: QrReconnectResponse | null;
    isAttemptCurrent: (() => boolean) | null;
  }> => {
    if (isQrOnboardingLocked()) return { result: null, isAttemptCurrent: null };
    const releaseLock = acquireQrSlot(() => tryAcquireQrReconnectLock(accountId));
    if (!releaseLock) return { result: null, isAttemptCurrent: null };
    const isSessionActive = captureQrSessionGuard();
    const isAttemptCurrent = captureQrAttemptGuard();
    try {
      const result = await requestQrReconnect(accountId);
      return { result: isSessionActive() ? result : null, isAttemptCurrent };
    } finally {
      releaseLock();
    }
  };

  const invokeReconnectQr = async (accountId: string): Promise<QrReconnectResponse | null> => {
    const { result } = await runReconnectQrAttempt(accountId);
    return result;
  };

  const showQrReconnectErrorToast = (refusalCode: string | null | undefined) => {
    if (refusalCode === WHATSAPP_OPERATION_IN_PROGRESS) {
      toast({
        platform: "whatsapp",
        title: t("setup.qrReconnectBusyTitle", "Couldn't start the reconnect"),
        description: t(
          "setup.qrReconnectBusyDesc",
          "This number is busy with another action right now. Wait a minute and try again.",
        ),
        variant: "destructive",
      });
      return;
    }
    toast({
      platform: "whatsapp",
      title: t("setup.qrReconnectFailed", "Couldn't start the reconnect. Try again in a minute."),
      variant: "destructive",
    });
  };

  /**
   * Starts a reconnect for an account and opens the scanner for it when it works.
   */
  const handleQrReconnect = async (accountId: string, opener?: HTMLElement | null) => {
    // The owner this attempt runs for. It is captured once, here, so every read that
    // follows is scoped to the same owner the reconnect was started for.
    const ownerId = user?.id ?? null;
    const isSessionActive = captureQrSessionGuard();
    const { result, isAttemptCurrent } = await runReconnectQrAttempt(accountId);
    if (!result) return;
    const { data, error, refusalCode, timedOut } = result;
    if (timedOut) {
      // A result only belongs to this attempt while the session it ran under is the
      // owner's and no newer attempt has taken over.
      const isCurrentAttempt = () => isSessionActive() && (isAttemptCurrent?.() ?? false);
      await handleTimedOutQrReconnect(accountId, ownerId, opener ?? null, isCurrentAttempt);
      return;
    }
    // A result that belongs to a session the owner is no longer in must not be shown:
    // neither the error toast nor the scanner may open for it.
    if (!isSessionActive() || !(isAttemptCurrent?.() ?? true)) return;
    if (error || isQrReconnectRefusal(data)) {
      showQrReconnectErrorToast(refusalCode);
      return;
    }
    if (!isMountedRef.current) return;
    qrOpenerRef.current = opener ?? null;
    openQrScanner(accountId);
  };

  /**
   * Runs the onboarding request for a session that was verified before it was sent.
   *
   * Returns the provisioned account id, or null when the request was never sent
   * because the live session no longer belonged to the owner.
   */
  const startQrOnboardingRequest = async (
    session: QrOnboardingSession,
    name: string | null,
  ): Promise<string | null> => {
    const liveSession = await session.verify();
    // The request is only sent for a session that is confirmed to be the owner's. A
    // session that ended, or one that could not be read at all, fails closed here so
    // nothing is provisioned under a session nobody can confirm.
    if (!liveSession.active) return null;

    const { data, error } = await requestQrOnboarding(
      { action: "create_and_get_qr", risk_consent: true, connection_name: name },
      liveSession.accessToken,
    );
    if (error || data?.error) {
      throw new Error(error?.message || data?.error || t("setup.qrFailedFallback", "Unable to start QR connection"));
    }
    const provisionedAccountId = data?.social_account_id;
    if (!provisionedAccountId) {
      throw new Error(t("setup.qrFailedFallback", "Unable to start QR connection"));
    }
    return provisionedAccountId;
  };

  /**
   * Refreshes the account lists, so a row the server already wrote shows up right away
   * instead of waiting for the next stale-time window.
   */
  const refreshAccountLists = () => {
    queryClient.invalidateQueries({ queryKey: ["social_accounts"] });
    queryClient.invalidateQueries({ queryKey: ["messaging_accounts"] });
    queryClient.invalidateQueries({ queryKey: ["whatsapp-reconnectable-qr"] });
  };

  /**
   * The actions a deferred QR confirmation has to run.
   *
   * They are kept in a ref so the confirmation is not restarted whenever the language
   * or the query client changes: it belongs to the account it was started for, not to
   * the render it happens to run in.
   */
  const qrConfirmationActionsRef = useRef<{
    refreshAccountLists: () => void;
    showUnconfirmedNotice: () => void;
  }>({
    refreshAccountLists: () => {},
    showUnconfirmedNotice: () => {},
  });
  qrConfirmationActionsRef.current = {
    refreshAccountLists,
    showUnconfirmedNotice: () => {
      toast({
        platform: "whatsapp",
        title: t("setup.qrFailed", "QR connection failed"),
        description: t(
          "setup.qrSessionUnconfirmed",
          "QR setup was started, not yet connected — scanning the QR code is still required. Automatic resume applies only in memory once this same session is verified.",
        ),
        variant: "destructive",
      });
    },
  };

  /**
   * Quarantines a provisioned account whose session could not be confirmed.
   *
   * The account is not dropped, because the server already created it, but nothing is
   * shown about it either: the session it was provisioned under could not be read, so
   * it is not confirmed that the account belongs to the owner who is looking at the
   * page. A notice about it would tell whoever is looking that something was
   * provisioned, and a refreshed account list would show the row of an account that may
   * not be theirs.
   *
   * The account is kept for a later resume, and the confirmation that tells the owner
   * about it is deferred until a later check confirms the session it was provisioned
   * under.
   */
  const quarantineUnconfirmedProvisionedAccount = (
    accountId: string,
    session: QrOnboardingSession,
  ) => {
    session.reportProvisionedAccount(accountId);
    if (!isMountedRef.current) return;
    setQuarantinedProvisioning({ accountId, session });
  };

  const handleQrOnboardingProceed = async () => {
    setQrDisclaimerOpen(false);
    if (isQrOperationLocked()) return;
    const releaseOnboardingLock = acquireQrSlot(tryAcquireQrOnboardingLock);
    if (!releaseOnboardingLock) return;
    // An onboarding supersedes a reconnect that is still running, so the reconnect's
    // result must not be applied once this attempt started.
    internalQrAttemptSeqRef.current += 1;
    qrOnboardingLockRef.current = true;
    setQrConnecting(true);
    const session = captureQrLiveSessionGuard();
    try {
      const provisionedAccountId = await startQrOnboardingRequest(session, connectionName);
      if (!provisionedAccountId) return;
      // The owner may have signed out or switched users while the request ran, so the
      // result is dropped instead of opening a scanner or a toast for the wrong session.
      const postStatus = readLiveSessionStatus(await session.verify());
      if (postStatus === "ended") return;
      if (postStatus === "unavailable") {
        quarantineUnconfirmedProvisionedAccount(provisionedAccountId, session);
        return;
      }
      if (isMountedRef.current) {
        // A fresh onboarding supersedes an account that was waiting to be resumed, so
        // the old pending entry is cleared before the new scanner is opened.
        const priorPendingAccountId = qrReconnectLock?.pendingProvisionedAccountId ?? null;
        if (priorPendingAccountId) {
          qrReconnectLock?.clearProvisionedAccount?.(priorPendingAccountId);
        }
        resumedProvisionedAccountRef.current = null;
        openQrScanner(provisionedAccountId);
      } else {
        // The component is gone, but the server already provisioned the account. The id is
        // kept above the component so the scanner can still be opened for it when the
        // owner comes back, instead of orphaning the Evolution instance.
        session.reportProvisionedAccount(provisionedAccountId);
        refreshAccountLists();
      }
    } catch (error) {
      const failureCheck = await session.verify();
      if (failureCheck.active) {
        toast({ platform: "whatsapp", title: t("setup.qrFailed", "QR connection failed"), description: error instanceof Error ? error.message : t("setup.qrFailedFallback", "Unable to start QR connection"), variant: "destructive" });
        // The request failed on the way out, but the server may already have inserted the
        // row before the transport dropped, so the account lists are refreshed right away.
        refreshAccountLists();
      }
    } finally {
      qrOnboardingLockRef.current = false;
      releaseOnboardingLock();
      if (isMountedRef.current) setQrConnecting(false);
    }
  };

  // The live state the pending resume has to yield to. It is kept in a ref and synced
  // on every render, so the checks that run after an await read the state of the moment
  // they run and not the state the effect was closed over.
  const latestResumeContextRef = useRef<LiveResumeContext>({
    qrAccountId: null,
    focusedAccountId: null,
    qrConnecting: false,
    qrNameOpen: false,
    qrDisclaimerOpen: false,
    qrReconnectLock: undefined,
    isQrOperationLocked: () => false,
  });
  latestResumeContextRef.current = {
    qrAccountId,
    focusedAccountId,
    qrConnecting,
    qrNameOpen,
    qrDisclaimerOpen,
    qrReconnectLock,
    isQrOperationLocked,
  };

  /**
   * Reports what a timed-out reconnect turned out to be.
   *
   * The reconnect lock is already released by the time this runs, so the owner is
   * never locked out of a retry while the reconciliation reads.
   */
  const handleTimedOutQrReconnect = async (
    accountId: string,
    ownerId: string | null,
    opener: HTMLElement | null,
    isCurrentAttempt: () => boolean,
  ) => {
    // A newer attempt, an ended session or another owner already took over: this
    // timeout belongs to an attempt that has been superseded, so it neither shows a
    // toast for an owner who is not looking at it nor spends a read under the owner
    // who took over.
    if (!isCurrentAttempt() || latestOwnerIdRef.current !== ownerId) return;

    // The component is gone: there is nobody to show a scanner to, and the account
    // lists are all that is left to refresh. The owner is told right away instead of
    // waiting out a reconciliation whose result nobody could act on.
    if (!isMountedRef.current) {
      refreshAccountLists();
      showQrReconnectErrorToast(null);
      return;
    }

    const outcome = await reconcileQrReconnectAfterTimeout(accountId, ownerId);

    // A newer attempt, or another owner, may have taken over while the reconciliation
    // ran. A stale result is dropped instead of shown.
    if (!isCurrentAttempt()) return;
    if (latestOwnerIdRef.current !== ownerId) return;

    if (outcome.outcome === "connected") {
      refreshAccountLists();
      if (isMountedRef.current) onReconnected?.(accountId);
      return;
    }

    if (outcome.outcome === "qr_ready") {
      if (!isMountedRef.current) return;
      const live = latestResumeContextRef.current;
      if (live.qrAccountId !== null) return;
      if (isQrSlotBusy()) return;
      qrOpenerRef.current = opener;
      refreshAccountLists();
      openQrScanner(accountId);
      return;
    }

    showQrReconnectErrorToast(null);
  };

  // An onboarding that resolved while this component was unmounted provisioned an account
  // the owner still has to scan, so the scanner is opened for it as soon as the component
  // mounts again for the same owner.
  useEffect(() => {
    const provisionedAccountId = qrReconnectLock?.pendingProvisionedAccountId;
    if (!provisionedAccountId) return;
    // A quarantined account waits for the confirmation that decides whether it can be
    // opened at all, so the resume does not open it on its own.
    if (quarantinedAccountId === provisionedAccountId) return;
    // The scanner is only opened for the account this page is scoped to. A provisioned
    // account is a new one, so a `?account=` filter for another account must not open
    // it: the pending entry stays untouched and resumes on the unfiltered page.
    if (focusedAccountId && focusedAccountId !== provisionedAccountId) return;
    // An active QR operation owns the scanner: a reconnect that is running, or a scanner
    // that is already open, must not be replaced by a resumed one. The pending entry stays
    // in the store, so this effect runs again once that operation is done.
    if (qrAccountId !== null || qrOperationBusy) return;
    if (latestResumeContextRef.current.isQrOperationLocked()) return;
    // The scanner for this account is already open, so it must not be opened twice.
    if (resumedProvisionedAccountRef.current === provisionedAccountId) return;
    // A dialog that is open owns the screen: a scanner that opens over it hides the
    // answer the owner is reading. The resume waits for the dialog to close, and the
    // effect runs again when it does.
    if (qrNameOpen || qrDisclaimerOpen) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let verificationRetries = 0;
    const openPendingScanner = async () => {
      // The rendered owner is not enough to trust the resume: the live session can
      // belong to somebody else by now, and the scanner would then expose another
      // owner's account.
      const liveSession = await captureQrLiveSessionGuard().verify({ mode: "resume" });
      if (cancelled || !isMountedRef.current) return;
      const status = readLiveSessionStatus(liveSession);
      if (status === "ended") return;
      if (status === "unavailable") {
        // The session could not be read. That is not a proof that it ended, so the
        // verification is retried a bounded number of times before the resume is given
        // up. The scanner stays closed until the session is confirmed.
        if (verificationRetries >= PENDING_RESUME_MAX_RETRIES) return;
        verificationRetries += 1;
        retryTimer = setTimeout(() => {
          void openPendingScanner();
        }, PENDING_RESUME_RETRY_DELAY_MS);
        return;
      }
      // The filter or the pending entry can change while the verification awaits, so the
      // live state is read again here instead of the state this effect was closed over.
      const live = latestResumeContextRef.current;
      if (live.qrAccountId !== null) return;
      if (live.qrConnecting) return;
      if (live.isQrOperationLocked()) return;
      // A dialog that opened while the verification awaited owns the screen, so the
      // scanner waits for it to close.
      if (live.qrNameOpen || live.qrDisclaimerOpen) return;
      if ((live.qrReconnectLock?.reconnectingId ?? null) !== null) return;
      if ((live.qrReconnectLock?.onboardingBusy ?? false)) return;
      if (live.focusedAccountId && live.focusedAccountId !== provisionedAccountId) return;
      if (live.qrReconnectLock?.pendingProvisionedAccountId !== provisionedAccountId) return;
      // Opening the scanner is an attempt of its own: it supersedes a reconnect whose
      // reconciliation has not settled yet, so that reconciliation is dropped instead
      // of reporting a failure over the scanner that is already open.
      live.qrReconnectLock?.bumpAttempt?.();
      internalQrAttemptSeqRef.current += 1;
      resumedProvisionedAccountRef.current = provisionedAccountId;
      openQrScanner(provisionedAccountId);
    };
    void openPendingScanner();
    return () => {
      cancelled = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [
    captureQrLiveSessionGuard,
    focusedAccountId,
    qrReconnectLock,
    qrAccountId,
    qrOperationBusy,
    qrNameOpen,
    qrDisclaimerOpen,
    quarantinedAccountId,
  ]);

  /**
   * Confirms the session a quarantined account was provisioned under.
   *
   * The owner is told about the account only once the session can be confirmed: an
   * account of a session that was never confirmed may not be the owner's, and a notice
   * about it would tell whoever is looking that something was provisioned for them.
   *
   * A session that cannot be read is not a proof that it ended, so the confirmation is
   * retried a bounded number of times before it is given up. A session that did end
   * drops the quarantine without a word, so a signed-out owner never learns that an
   * account was provisioned.
   */
  useEffect(() => {
    if (!quarantinedProvisioning) return;
    const { accountId, session } = quarantinedProvisioning;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let verificationRetries = 0;
    const confirmQuarantinedAccount = async () => {
      const check = await session.verify({ mode: "resume" });
      if (cancelled || !isMountedRef.current) return;
      const status = readLiveSessionStatus(check);
      if (status === "ended") {
        // The session is over. The quarantine is dropped without a word: the owner who
        // is looking at the page may not be the one the account was provisioned for.
        latestResumeContextRef.current.qrReconnectLock?.clearProvisionedAccount?.(accountId);
        setQuarantinedProvisioning(null);
        return;
      }
      if (status === "unavailable") {
        // The session still cannot be read. That is not a proof that it ended, so the
        // confirmation is retried a bounded number of times before it is given up.
        if (verificationRetries >= PENDING_RESUME_MAX_RETRIES) {
          setQuarantinedProvisioning(null);
          return;
        }
        verificationRetries += 1;
        retryTimer = setTimeout(() => {
          void confirmQuarantinedAccount();
        }, PENDING_RESUME_RETRY_DELAY_MS);
        return;
      }
      // The session is confirmed, so the account belongs to the owner and the lists are
      // refreshed to show it.
      setQuarantinedProvisioning(null);
      qrConfirmationActionsRef.current.refreshAccountLists();
      const live = latestResumeContextRef.current;
      if (!canOpenQuarantinedScanner(live, accountId)) {
        // The scanner cannot be opened right now, so the owner is told once that the
        // QR code still has to be scanned.
        qrConfirmationActionsRef.current.showUnconfirmedNotice();
        return;
      }
      // Opening the scanner is an attempt of its own: it supersedes a reconnect whose
      // reconciliation has not settled yet.
      live.qrReconnectLock?.bumpAttempt?.();
      internalQrAttemptSeqRef.current += 1;
      resumedProvisionedAccountRef.current = accountId;
      openQrScanner(accountId);
    };
    void confirmQuarantinedAccount();
    return () => {
      cancelled = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [quarantinedProvisioning]);

  const handleConnect = (mode: "cloud_api" | "coexistence") => {
    if (tpStatus === "pending") {
      toast({ platform: "whatsapp",
        title: t("setup.techPending", "Tech Provider approval pending"),
        description:
          t("setup.techPendingDesc", "Meta hasn't approved this app for Embedded Signup yet. The popup may not load. We'll notify you once approval is complete."),
      });
    }
    setPendingMode(mode);
    connect.mutate(mode, {
      onSettled: () => setPendingMode(null),
    });
  };

  const handleConfirmSwitch = () => {
    if (!switchTarget) return;
    // When rendered inside Setup, the page owns the mode-switch disconnect so
    // switching away from the Connect tab cannot unmount the mutation observer
    // and drop ?account= cleanup.
    if (onSwitchDisconnect) {
      onSwitchDisconnect(switchTarget.id);
    } else {
      disconnect.mutate(switchTarget.id);
    }
    setSwitchTarget(null);
  };

  const handleConfirmDisconnect = () => {
    if (!disconnectTarget) return;
    disconnect.mutate(disconnectTarget.id, {
      onSuccess: () => {
        toast({ platform: "whatsapp",
          title: t("setup.whatsappDisconnected", "WhatsApp disconnected"),
          description: t("setup.whatsappDisconnectedDesc", "WhatsApp disconnected from Postora."),
        });
      },
    });
    setDisconnectTarget(null);
  };

  // The delete cannot be undone: it removes the number with its conversations, messages and
  // agent setup. The dialog is the only way in, and the list refreshes whatever the outcome.
  const handleConfirmDelete = () => {
    if (!deleteTarget) return;
    const accountId = deleteTarget.id;
    deleteDisconnected.mutate(accountId, {
      onSuccess: () => {
        toast({ platform: "whatsapp",
          title: t("setup.deleteForeverDone", "WhatsApp number deleted"),
          description: t("setup.deleteForeverDoneDesc", "The number was removed from Postora. A message that is already being sent is not canceled."),
        });
        // The owner may have closed and reopened the confirmation while the request was
        // running, so only the confirmation this request belongs to is closed.
        if (deleteTargetRef.current?.id !== accountId) return;
        // The row is about to leave the list, so focus goes to the card title, not to a
        // button that will disappear. Cancelling keeps the opener (see onCloseAutoFocus).
        deleteOpenerRef.current = null;
        setDeleteTarget(null);
      },
      onError: (error) => {
        // The stable code is what the refusal means; the message on the error is the copy
        // a caller shows, so it is not read here.
        const code = (error as { code?: unknown }).code;
        const blocked = code === DELETE_BLOCKED_BY_RECORDS;
        const requiresAdmin = code === DELETE_REQUIRES_ADMIN;
        const requiresConnector = code === DELETE_REQUIRES_CONNECTOR;
        // The phone session is still linked, so the server kept the number. The user
        // has to end that session on the phone before the number can go.
        const remoteLogoutUnconfirmed = code === DELETE_REMOTE_LOGOUT_UNCONFIRMED;
        // Another change to this number is still running. Nothing is wrong with the
        // number, so the same delete works once that change is done.
        const busy = code === DELETE_ACCOUNT_BUSY;
        // The session was closed but the provider still holds the instance, so the
        // number stays and the server has to remove it first.
        const instanceRemovalFailed = code === DELETE_INSTANCE_REMOVAL_FAILED;
        let description = t("setup.tryAgain", "Please try again.");
        if (blocked) {
          description = t("setup.deleteForeverBlockedDesc", "A record Postora has to keep still points at this number. Contact support to remove it.");
        } else if (requiresAdmin) {
          description = t("setup.deleteForeverNotAllowed", "Only the person who connected this number can delete it, and they need the admin role in the workspace. Ask the workspace owner to make you an admin.");
        } else if (requiresConnector) {
          description = t("setup.deleteForeverNotConnector", "Only the person who connected this number can delete it.");
        } else if (remoteLogoutUnconfirmed) {
          description = t("setup.deleteForeverRemoteLogoutUnconfirmed", "This number is still linked on your phone. Remove the linked device in WhatsApp on your phone, then delete the number again.");
        } else if (busy) {
          description = t("setup.deleteForeverBusyDesc", "This number is busy with another action right now. Wait a minute and try again.");
        } else if (instanceRemovalFailed) {
          description = t("setup.deleteForeverInstanceRemovalFailed", "This WhatsApp number's connection could not be removed. Try again in a minute.");
        }
        toast({ platform: "whatsapp",
          title: blocked || requiresAdmin || requiresConnector || remoteLogoutUnconfirmed || instanceRemovalFailed
            ? t("setup.deleteForeverBlocked", "This number can't be deleted")
            : t("setup.deleteForeverFailed", "Couldn't delete the number"),
          description,
          variant: "destructive",
        });
        if (!busy) {
          // Every other refusal is answered by the toast, not by another try from here.
          // A busy refusal keeps the confirmation open: the same delete works a minute
          // later, and the owner should not have to find the number again.
          if (deleteTargetRef.current?.id === accountId) setDeleteTarget(null);
        }
      },
    });
  };

  const openDeleteDialog = (
    account: ReconnectableWhatsAppAccount,
    opener?: HTMLElement | null,
  ) => {
    deleteOpenerRef.current = opener ?? null;
    setDeleteTarget(account);
  };

  const isDeleting = (accountId: string) => deleteDisconnected.isPending && deleteDisconnected.variables === accountId;
  // Share one lock across Meta and Direct QR rows so any active delete, QR reconnect,
  // or QR onboarding request prevents a permanent-delete confirmation from opening and
  // racing with the QR scanner dialog.
  const deleteLocked =
    deleteDisconnected.isPending || qrReconnectingId !== null || qrConnecting || onboardingBusy;

  const hideConnectButtons = tpStatus === "not_started";

  return (
    <div className="space-y-6">
      {/* Tech Provider approval notice */}
      {!tpLoading && tpStatus !== "approved" && !hasConnected && (
        <Alert className="border-yellow-500/40 bg-yellow-500/5">
          <Clock className="h-4 w-4 text-yellow-600" />
          <AlertTitle className="text-sm">
            {tpStatus === "not_started"
              ? t("setup.comingSoon", "WhatsApp connections coming soon")
              : t("setup.approvalInProgress", "WhatsApp connections — approval in progress")}
          </AlertTitle>
          <AlertDescription className="text-xs text-muted-foreground">
            {tpStatus === "not_started"
              ? t("setup.comingSoonDesc", "We're preparing WhatsApp Business connections. This feature will be available once Meta completes our Tech Provider review.")
              : t("setup.approvalInProgressDesc", "WhatsApp connections require Meta to approve our app as a Tech Provider. Approval is in progress (typically 5–15 business days). You can still try connecting, but the popup may not load until approval is complete.")}
          </AlertDescription>
        </Alert>
      )}

      {/* Connection Status Card */}
      <Card>
        <CardHeader>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-3">
              <div className="p-2 rounded-lg bg-green-500/10 shrink-0">
                <MessageSquare className="w-6 h-6 text-green-600" />
              </div>
              <div>
                <CardTitle ref={cardTitleRef} tabIndex={-1} className="text-lg outline-none">{t("setup.title", "WhatsApp Business")}</CardTitle>
                <CardDescription>
                  {t("setup.subtitle", "Connect your WhatsApp Business account to send and receive messages")}
                </CardDescription>
              </div>
            </div>
            <Badge variant={hasConnected ? "default" : "secondary"} className="w-fit">
              {hasConnected ? t("setup.connected", "Connected") : t("setup.notConnected", "Not Connected")}
            </Badge>
          </div>
        </CardHeader>
        <CardContent>
          {hasConnected ? (
            <div className="space-y-3">
              {whatsappAccounts.map((account) => {
                const mode = account.connection_mode || "cloud_api";
                const isCoexistence = mode === "coexistence";
                const isEvolutionQr = mode === "evolution_qr";
                return (
                  <div
                    key={account.id}
                    className="flex flex-wrap items-center gap-3 p-3 rounded-lg border bg-muted/30"
                  >
                    <Phone className="w-4 h-4 text-green-600 shrink-0" />
                    <div className="flex-1 min-w-0 basis-48">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="text-sm font-medium truncate">
                          {account.platform_username || account.platform_user_id}
                        </p>
                        <Badge
                          variant="outline"
                          className={
                            isCoexistence
                              ? "border-green-600/40 text-green-700 dark:text-green-400 bg-green-500/10"
                              : isEvolutionQr
                                ? "border-input text-foreground dark:text-foreground bg-muted"
                                : "border-blue-600/40 text-blue-700 dark:text-blue-400 bg-blue-500/10"
                          }
                        >
                          {isCoexistence ? t("setup.modeCoexistence", "Coexistence") : isEvolutionQr ? t("setup.modeQr", "Direct QR") : t("setup.modeCloud", "Cloud API")}
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {isCoexistence
                          ? t("setup.modeCoexistenceHint", "Mobile app stays active. Chats sync to your phone.")
                          : isEvolutionQr
                            ? t("setup.directQrHint", "Self-hosted WhatsApp session connected by QR code.")
                            : t("setup.modeCloudHint", "Cloud API only. Mobile app for this number is disabled.")}
                      </p>
                    </div>
                    {isCoexistence && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={requestSync.isPending}
                        onClick={() => requestSync.mutate(account.id)}
                        className="gap-1.5"
                      >
                        {requestSync.isPending ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="w-3.5 h-3.5" />
                        )}
                        {t("setup.syncPhone", "Sync phone chats")}
                      </Button>
                    )}
                    {isEvolutionQr && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={syncingAccountId === account.id}
                        onClick={() => syncPastChats(account.id)}
                        className="gap-1.5"
                      >
                        {syncingAccountId === account.id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="w-3.5 h-3.5" />
                        )}
                        {t("setup.syncPast", "Sync past chats")}
                      </Button>
                    )}
                    {!isCoexistence && cloudApiEnabled && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setSwitchTarget(account)}
                        className="gap-1.5"
                      >
                        <ArrowRightLeft className="w-3.5 h-3.5" />
                        {t("setup.switchToCoexistence", "Switch to Coexistence")}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setDisconnectTarget(account)}
                      className="gap-1.5 border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
                    >
                      <Unplug className="w-3.5 h-3.5" />
                      {t("common:disconnect", "Disconnect")}
                    </Button>
                    <CheckCircle2 className="w-4 h-4 text-green-600 shrink-0" />
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                {t("setup.connectHint", "Choose how you want to connect your WhatsApp Business number. You'll need a Meta Business Manager with a WhatsApp Business Account (WABA).")}
              </p>
            </div>
          )}
          {/* A disconnected Meta number is invisible everywhere else in the app,
              and Embedded Signup will not offer it back because it is already
              onboarded. This is the only route back to it. A disconnected Direct QR
              account has the same problem, but comes back through a QR scan instead. */}
          {(qrAccountsError || reconnectable.length > 0 || reconnectableQr.length > 0) && (
            <div className="mt-4 space-y-2 border-t pt-4">
              <p className="text-xs font-medium text-muted-foreground">{t("setup.previouslyConnected", "Previously connected")}</p>
              {qrAccountsError && (
                <div className="flex flex-wrap items-center gap-3 p-3 rounded-lg border border-dashed bg-muted/20">
                  <p className="flex-1 basis-48 text-xs text-muted-foreground">
                    {t("setup.qrReconnectListFailed", "Couldn't load your disconnected connections.")}
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void refetchQrAccounts()}
                    className="gap-1.5"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    {t("common:retry", "Retry")}
                  </Button>
                </div>
              )}
              {reconnectable.map((account) => (
                <div
                  key={account.id}
                  className="flex flex-wrap items-center gap-3 p-3 rounded-lg border border-dashed bg-muted/20"
                  data-testid="reconnectable-account"
                >
                  <Phone className="w-4 h-4 text-muted-foreground shrink-0" />
                  <div className="flex-1 min-w-0 basis-48">
                    <WhatsAppAccountName account={account} />
                    <p className="text-xs text-muted-foreground">
                      {t("setup.disconnectedMeta", "Disconnected. The number is still registered with Meta — reconnect to resume messages.")}
                    </p>
                  </div>
                  <DisconnectedAccountActions
                    reconnectPending={reconnect.isPending}
                    deletePending={isDeleting(account.id)}
                    deleteLocked={deleteLocked}
                    onReconnect={() => reconnect.mutate(account.id)}
                    onDelete={(event) => openDeleteDialog(account, event.currentTarget)}
                  />
                </div>
              ))}
              {reconnectableQr.map((account) => (
                <div
                  key={account.id}
                  className="flex flex-wrap items-center gap-3 p-3 rounded-lg border border-dashed bg-muted/20"
                  data-testid="reconnectable-account"
                >
                  <Phone className="w-4 h-4 text-muted-foreground shrink-0" />
                  <div className="flex-1 min-w-0 basis-48">
                    <WhatsAppAccountName account={account} />
                    <p className="text-xs text-muted-foreground">
                      {t("setup.qrDisconnectedHint", "Disconnected. Scan a new QR code with the same phone to restore it.")}
                    </p>
                  </div>
                  <DisconnectedAccountActions
                    reconnectPending={qrReconnectingId === account.id}
                    reconnectLocked={
                      (qrReconnectingId !== null && qrReconnectingId !== account.id) ||
                      qrConnecting ||
                      onboardingBusy
                    }
                    deletePending={isDeleting(account.id)}
                    deleteLocked={deleteLocked}
                    onReconnect={(event) => void handleQrReconnect(account.id, event.currentTarget)}
                    onDelete={(event) => openDeleteDialog(account, event.currentTarget)}
                  />
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* The QR opens as a popup so the owner can scan it without scrolling the page; a
          successful scan closes it (onComplete). Closing it by hand removes a new attempt that never
          paired; the server keeps a paired account that was only being reconnected. */}
      <Dialog
        open={qrAccountId !== null}
        onOpenChange={(open) => {
          if (open || !qrAccountId) return;
          discardPendingQr.mutate(qrAccountId);
          // A provisioned account that was resumed from an unmounted onboarding is dropped
          // with its scanner, so a later visit does not reopen it. Only the account that
          // was actually handled is cleared, so an older scanner closing cannot wipe a
          // newer provisioned account.
          if (resumedProvisionedAccountRef.current === qrAccountId) {
            resumedProvisionedAccountRef.current = null;
            qrReconnectLock?.clearProvisionedAccount?.(qrAccountId);
          }
          setQrAccountId(null);
        }}
      >
        <DialogContent
          className="max-h-[92vh] max-w-lg overflow-y-auto"
          // The popup opens from a button that may re-render while it is open; focus goes back
          // to the element that opened it when connected and enabled, otherwise to the card title.
          onOpenAutoFocus={() => {
            if (!qrOpenerRef.current) {
              qrOpenerRef.current = document.activeElement as HTMLElement | null;
            }
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const opener = qrOpenerRef.current;
            qrOpenerRef.current = null;
            restoreOpenerFocus(opener, cardTitleRef.current);
          }}
        >
          <DialogHeader className="sr-only">
            <DialogTitle>{t("qr.scanTitle", "Scan the WhatsApp QR code")}</DialogTitle>
            <DialogDescription>{t("qr.scanHint", "Open WhatsApp on your phone, choose Linked devices, then scan this code.")}</DialogDescription>
          </DialogHeader>
          {qrAccountId && (
            <WhatsAppQrScanner
              key={qrAccountId}
              socialAccountId={qrAccountId}
              onReconnectQr={() => invokeReconnectQr(qrAccountId)}
              onComplete={() => {
                setQrAccountId(null);
                // The provisioned account was paired, so nothing is left to resume.
                if (resumedProvisionedAccountRef.current === qrAccountId) {
                  resumedProvisionedAccountRef.current = null;
                }
                qrReconnectLock?.clearProvisionedAccount?.(qrAccountId);
                queryClient.invalidateQueries({ queryKey: ["social_accounts"] });
                queryClient.invalidateQueries({ queryKey: ["messaging_accounts"] });
                queryClient.invalidateQueries({ queryKey: ["accounts-needing-reauth"] });
                queryClient.invalidateQueries({ queryKey: ["whatsapp-reconnectable-qr"] });
              }}
              onConnectAsNew={() => {
                if (isQrOperationLocked()) return;
                // The scanner is abandoned for a fresh attempt, so the account it showed
                // is no longer waiting to be resumed. Only the account that is actually
                // closed is cleared, so an older scanner cannot wipe a newer one.
                const closingAccountId = qrAccountId;
                if (resumedProvisionedAccountRef.current === closingAccountId) {
                  resumedProvisionedAccountRef.current = null;
                }
                if (closingAccountId) {
                  qrReconnectLock?.clearProvisionedAccount?.(closingAccountId);
                }
                setQrAccountId(null);
                setQrNameOpen(true);
              }}
              connectAsNewLocked={qrOperationBusy}
            />
          )}
        </DialogContent>
      </Dialog>

      {/* Connection mode cards */}
      {!hasConnected && (!hideConnectButtons || evolutionQrEnabled) && (
        <div className={`grid gap-4 ${cloudApiEnabled && evolutionQrEnabled ? "md:grid-cols-3" : cloudApiEnabled || evolutionQrEnabled ? "md:grid-cols-2" : "md:grid-cols-1 max-w-2xl mx-auto"}`}>
          {/* Coexistence */}
          {!hideConnectButtons && <Card className="relative border-green-600/40">
            <Badge className="absolute -top-2 end-4 bg-green-600 hover:bg-green-600">
              {t("setup.recommended", "Recommended")}
            </Badge>
            <CardHeader>
              <div className="flex items-center gap-2">
                <Smartphone className="w-5 h-5 text-green-600" />
                <CardTitle className="text-base">{t("setup.coexistenceMode", "Coexistence Mode")}</CardTitle>
              </div>
              <CardDescription>
                {t("setup.coexistenceDesc", "Keep using the WhatsApp Business mobile app while Postora handles messages too. Chats sync between both.")}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <ul className="space-y-1.5 text-sm">
                <li className="flex items-start gap-2">
                  <Check className="w-4 h-4 text-green-600 mt-0.5 shrink-0" />
                  {t("setup.coexistenceReply", "Receive & reply on your phone AND in Postora")}
                </li>
                <li className="flex items-start gap-2">
                  <Check className="w-4 h-4 text-green-600 mt-0.5 shrink-0" />
                  {t("setup.coexistenceChats", "Chat history shared across both interfaces")}
                </li>
                <li className="flex items-start gap-2">
                  <Check className="w-4 h-4 text-green-600 mt-0.5 shrink-0" />
                  {t("setup.coexistenceKeepPhone", "No need to delete the number from your phone")}
                </li>
              </ul>
              <div className="rounded-md border border-yellow-500/40 bg-yellow-500/5 p-2.5 text-xs text-yellow-800 dark:text-yellow-300">
                <Trans ns="whatsapp" i18nKey="setup.coexistenceTip" components={{ strong: <strong /> }}>
                  <strong>Tip:</strong> In the Meta popup, make sure to fill in your{" "}
                  <strong>WhatsApp Business account name</strong> — leaving it empty will cause the
                  connection to fail.
                </Trans>
              </div>
              <Button
                onClick={() => handleConnect("coexistence")}
                disabled={connect.isPending}
                className="w-full gap-2 bg-green-600 hover:bg-green-700"
              >
                {pendingMode === "coexistence" ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Smartphone className="w-4 h-4" />
                )}
                {t("setup.connectCoexistence", "Connect with Coexistence")}
              </Button>
              <p className="text-xs text-muted-foreground">
                {t("setup.coexistenceEligibility", "Eligibility set by Meta — based on account tenure & messaging quality.")}
              </p>
            </CardContent>
          </Card>}

          {/* Cloud API */}
          {cloudApiEnabled && !hideConnectButtons && (
            <Card>
              <CardHeader>
                <div className="flex items-center gap-2">
                  <Cloud className="w-5 h-5 text-blue-600" />
                  <CardTitle className="text-base">{t("setup.cloudOnly", "Cloud API Only")}</CardTitle>
                </div>
                <CardDescription>
                  {t("setup.cloudApiDesc", "Full automation, broadcasts, and template messages — but the WhatsApp mobile app for this number will be disabled.")}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <ul className="space-y-1.5 text-sm">
                  <li className="flex items-start gap-2">
                    <Check className="w-4 h-4 text-blue-600 mt-0.5 shrink-0" />
                    {t("setup.cloudAutomation", "All Postora automation features")}
                  </li>
                  <li className="flex items-start gap-2">
                    <Check className="w-4 h-4 text-blue-600 mt-0.5 shrink-0" />
                    {t("setup.cloudBroadcasts", "Broadcasts & approved template messages")}
                  </li>
                  <li className="flex items-start gap-2">
                    <X className="w-4 h-4 text-destructive mt-0.5 shrink-0" />
                    {t("setup.cloudAppDisabled", "Mobile WhatsApp app disabled for this number")}
                  </li>
                </ul>
                <Button
                  onClick={() => handleConnect("cloud_api")}
                  disabled={connect.isPending}
                  variant="outline"
                  className="w-full gap-2"
                >
                  {pendingMode === "cloud_api" ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Cloud className="w-4 h-4" />
                  )}
                  {t("setup.connectCloud", "Connect via Cloud API")}
                </Button>
                <p className="text-xs text-muted-foreground">
                  {t("setup.bestNoMobile", "Best for businesses that don't need the mobile app.")}
                </p>
              </CardContent>
            </Card>
          )}

          {evolutionQrEnabled && (
            <Card className="border-input">
              <CardHeader>
                <div className="flex items-center gap-2">
                  <QrCode className="w-5 h-5 text-foreground" />
                  <CardTitle className="text-base">{t("setup.directQr", "Direct QR Mode")}</CardTitle>
                </div>
                <CardDescription>
                  {t("setup.directQrDesc", "Connect an existing WhatsApp number by scanning a QR code. Keep the session on your phone and Postora.")}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <ul className="space-y-1.5 text-sm">
                  <li className="flex items-start gap-2"><Check className="w-4 h-4 text-purple-600 mt-0.5 shrink-0" />{t("setup.directQrExisting", "Use your existing WhatsApp account")}</li>
                  <li className="flex items-start gap-2"><Check className="w-4 h-4 text-foreground mt-0.5 shrink-0" />{t("setup.directQrReplies", "Text and media replies in Postora")}</li>
                  <li className="flex items-start gap-2"><X className="w-4 h-4 text-destructive mt-0.5 shrink-0" />{t("setup.directQrNoTemplates", "Templates and interactive catalog sends unavailable")}</li>
                </ul>
                <Button
                  onClick={() => {
                    if (isQrOperationLocked()) return;
                    setNameDraft("");
                    setQrNameOpen(true);
                  }}
                  disabled={qrOperationBusy}
                  variant="outline"
                  className="w-full gap-2 border-input"
                >
                  {qrConnecting ? <Loader2 className="w-4 h-4 animate-spin" /> : <QrCode className="w-4 h-4" />}
                  {t("setup.connectQr", "Connect with QR code")}
                </Button>
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {/* Comparison table */}
      {!hasConnected && cloudApiEnabled && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t("setup.compare", "Compare connection modes")}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b">
                    <th className="text-start py-2 font-medium">{t("setup.feature", "Feature")}</th>
                    <th className="text-center py-2 font-medium text-green-600">{t("setup.coexistence", "Coexistence")}</th>
                    <th className="text-center py-2 font-medium text-blue-600">{t("setup.cloudApi", "Cloud API")}</th>
                  </tr>
                </thead>
                <tbody className="text-muted-foreground">
                  <tr className="border-b">
                    <td className="py-2">{t("setup.mobileStaysActive", "Mobile app stays active")}</td>
                    <td className="text-center"><Check className="w-4 h-4 text-green-600 inline" /></td>
                    <td className="text-center"><X className="w-4 h-4 text-destructive inline" /></td>
                  </tr>
                  <tr className="border-b">
                    <td className="py-2">{t("setup.receiveInPostora", "Receive & reply in Postora")}</td>
                    <td className="text-center"><Check className="w-4 h-4 text-green-600 inline" /></td>
                    <td className="text-center"><Check className="w-4 h-4 text-green-600 inline" /></td>
                  </tr>
                  <tr className="border-b">
                    <td className="py-2">{t("setup.broadcasts", "Broadcasts")}</td>
                    <td className="text-center"><Check className="w-4 h-4 text-green-600 inline" /></td>
                    <td className="text-center"><Check className="w-4 h-4 text-green-600 inline" /></td>
                  </tr>
                  <tr className="border-b">
                    <td className="py-2">{t("setup.templateMessages", "Template messages")}</td>
                    <td className="text-center"><Check className="w-4 h-4 text-green-600 inline" /></td>
                    <td className="text-center"><Check className="w-4 h-4 text-green-600 inline" /></td>
                  </tr>
                  <tr className="border-b">
                    <td className="py-2">{t("setup.webhookAutomation", "Webhook automation")}</td>
                    <td className="text-center"><Check className="w-4 h-4 text-green-600 inline" /></td>
                    <td className="text-center"><Check className="w-4 h-4 text-green-600 inline" /></td>
                  </tr>
                  <tr>
                    <td className="py-2">{t("setup.eligibilityCheck", "Eligibility check by Meta")}</td>
                    <td className="text-center text-xs">{t("setup.eligibilityRequired", "Required")}</td>
                    <td className="text-center text-xs">{t("setup.eligibilityStandard", "Standard")}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Feature Overview */}
      {!hasConnected && (
        <div className="grid gap-4 md:grid-cols-3">
          <Card className="border-dashed">
            <CardContent className="pt-6">
              <div className="flex flex-col items-center text-center gap-2">
                <MessageSquare className="w-8 h-8 text-green-600" />
                <h3 className="font-semibold text-sm">{t("setup.businessMessaging", "Business Messaging")}</h3>
                <p className="text-xs text-muted-foreground">
                  {t("setup.businessMessagingDesc", "Send & receive messages, share media, and manage conversations")}
                </p>
              </div>
            </CardContent>
          </Card>
          <Card className="border-dashed">
            <CardContent className="pt-6">
              <div className="flex flex-col items-center text-center gap-2">
                <Zap className="w-8 h-8 text-yellow-600" />
                <h3 className="font-semibold text-sm">{t("setup.automationReady", "Automation Ready")}</h3>
                <p className="text-xs text-muted-foreground">
                  {t("setup.automationReadyDesc", "Auto-replies, workflow triggers, and n8n integration")}
                </p>
              </div>
            </CardContent>
          </Card>
          <Card className="border-dashed">
            <CardContent className="pt-6">
              <div className="flex flex-col items-center text-center gap-2">
                <Shield className="w-8 h-8 text-blue-600" />
                <h3 className="font-semibold text-sm">{t("setup.templateMessagesTitle", "Template Messages")}</h3>
                <p className="text-xs text-muted-foreground">
                  {t("setup.templateMessagesDesc", "Pre-approved templates for notifications, reminders & campaigns")}
                </p>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* The connection name is collected here, before create_and_get_qr fires — the QR
          scanner that mounts afterwards only polls status, and the webhook can activate
          the account before a name sent from there would land. */}
      <Dialog open={qrNameOpen} onOpenChange={setQrNameOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("setup.connectionNameTitle", "Name this connection")}</DialogTitle>
            <DialogDescription>
              {t("setup.connectionNameDesc", "A label for this WhatsApp number in Postora, e.g. \"Main line\" or \"Support\". You can't change it after connecting.")}
            </DialogDescription>
          </DialogHeader>
          <Input
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            maxLength={60}
            autoFocus
            aria-label={t("setup.connectionNameAria", "Connection name")}
            placeholder={t("setup.connectionNamePlaceholder", "e.g. Main line")}
            onKeyDown={(e) => {
              if (e.key === "Enter" && trimmedName && trimmedName.length <= 60) confirmConnectionName();
            }}
          />
          <p className="text-xs text-muted-foreground">{t("setup.connectionNameCount", "{{count}}/60 characters", { count: trimmedName.length })}</p>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setQrNameOpen(false)}
            >
              {t("common:cancel", "Cancel")}
            </Button>
            <Button disabled={!trimmedName || qrOperationBusy} onClick={confirmConnectionName}>
              {t("common:continue", "Continue")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <WhatsAppQrDisclaimerDialog
        open={qrDisclaimerOpen}
        onOpenChange={setQrDisclaimerOpen}
        onProceed={handleQrOnboardingProceed}
      />

      {/* Requirements Info */}
      {!hasConnected && (
        <Card className="bg-muted/30">
          <CardContent className="pt-6">
            <h3 className="font-semibold text-sm mb-3">{t("setup.prerequisites", "Prerequisites")}</h3>
            <ul className="space-y-2 text-sm text-muted-foreground">
              <li className="flex items-start gap-2">
                <span className="text-primary mt-0.5">•</span>
                {t("setup.prereqWaba", "A Meta Business Manager with a verified WhatsApp Business Account (WABA)")}
              </li>
              <li className="flex items-start gap-2">
                <span className="text-primary mt-0.5">•</span>
                {t("setup.phoneRegistered", "A registered phone number for your WhatsApp Business")}
              </li>
              <li className="flex items-start gap-2">
                <span className="text-primary mt-0.5">•</span>
                <span>
                  <Trans ns="whatsapp" i18nKey="setup.prereqCoexistence" components={{ strong: <strong /> }}>
                    For <strong>Coexistence</strong>: the number must currently be active in the
                    WhatsApp Business mobile app with good messaging quality
                  </Trans>
                </span>
              </li>
              <li className="flex items-start gap-2">
                <span className="text-primary mt-0.5">•</span>
                <span>
                  <Trans
                    ns="whatsapp"
                    i18nKey="setup.prereqPermissions"
                    components={{
                      code: <code className="text-xs bg-muted px-1 rounded" />,
                    }}
                  >
                    The <code className="text-xs bg-muted px-1 rounded">whatsapp_business_messaging</code> &{" "}
                    <code className="text-xs bg-muted px-1 rounded">whatsapp_business_management</code> permissions
                  </Trans>
                </span>
              </li>
            </ul>
            <a
              href="https://business.facebook.com/settings/whatsapp-business-accounts"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 mt-3 text-xs text-primary hover:underline"
            >
              {t("setup.openMetaSettings", "Open Meta Business Settings")} <ExternalLink className="w-3 h-3" />
            </a>
          </CardContent>
        </Card>
      )}

      {/* Switch to Coexistence dialog */}
      <AlertDialog open={!!switchTarget} onOpenChange={(o) => !o && setSwitchTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("setup.switchConfirm", "Switch to Coexistence?")}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-3 text-sm">
                <p>
                  {t("setup.switchDesc", "Meta requires a fresh signup to switch modes. Here's what will happen:")}
                </p>
                <ol className="list-decimal ps-5 space-y-1">
                  <li>{t("setup.switchStep1", "This Cloud API connection will be disconnected.")}</li>
                  <li>{t("setup.switchStep2", "Postora's webhook subscription will be removed from your WABA.")}</li>
                  <li>
                    <Trans ns="whatsapp" i18nKey="setup.switchStep3" components={{ strong: <strong /> }}>
                      You'll then click <strong>Connect with Coexistence</strong> to re-onboard.
                    </Trans>
                  </li>
                  <li>{t("setup.switchStep4", "Your mobile WhatsApp Business app will become active again (eligibility permitting).")}</li>
                </ol>
                <p className="text-muted-foreground">
                  {t("setup.switchHistory", "Your existing message history in Postora will not be deleted.")}
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common:cancel", "Cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={handleConfirmSwitch}>
              {t("setup.disconnectContinue", "Disconnect & continue")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete a disconnected number for good */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(o) => !o && setDeleteTarget(null)}>
        <AlertDialogContent
          // Opened from a button through a state setter, not a Radix trigger, so Radix has
          // nothing to give focus back to. Cancel and Escape return to the opener; a confirmed
          // delete (opener cleared) lands on the card title because that row is about to go, and
          // the list heading can go with it when it was the last row.
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const opener = deleteOpenerRef.current;
            deleteOpenerRef.current = null;
            restoreOpenerFocus(opener, cardTitleRef.current);
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{t("setup.deleteForeverConfirm", "Delete this number permanently?")}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                {/* The name is free text the owner typed, so it stays out of Trans: interpolation is
                    not escaped in this app, and Trans would parse markup inside the name. */}
                <p>
                  <strong>{deleteTarget ? <WhatsAppIsolatedLabel account={deleteTarget} /> : null}</strong>{" "}
                  {t("setup.deleteForeverRemoved", "will be removed from Postora with all its conversations, messages and settings. This can't be undone.")}
                </p>
                <p className="text-muted-foreground">
                  {deleteTarget?.connection_mode === "evolution_qr"
                    ? t("setup.deleteForeverHintQr", "If WhatsApp on your phone still lists Postora under Linked devices, remove it there yourself. Postora can no longer do it once the number is deleted.")
                    : t("setup.deleteForeverHintMeta", "The number stays registered with Meta, so you may need to remove it there before you can add it to Postora again.")}
                </p>
                <p className="text-muted-foreground">
                  {t("setup.deleteForeverInFlight", "A message that is already being sent is not canceled.")}
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common:cancel", "Cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                // Radix closes an AlertDialog on Action unless preventDefault is called.
                // The parent owns closing by clearing the target, and a refused delete
                // must leave the confirmation on screen.
                event.preventDefault();
                handleConfirmDelete();
              }}
              disabled={deleteDisconnected.isPending}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {t("setup.deleteForever", "Delete permanently")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Disconnect WhatsApp dialog */}
      <AlertDialog open={!!disconnectTarget} onOpenChange={(o) => !o && setDisconnectTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("setup.disconnectConfirm", "Disconnect WhatsApp?")}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                <p>
                  <Trans
                    ns="whatsapp"
                    i18nKey="setup.disconnectDesc"
                    values={{ name: disconnectTarget?.platform_username || disconnectTarget?.platform_user_id }}
                    components={{ strong: <strong /> }}
                  >
                    <strong>{disconnectTarget?.platform_username || disconnectTarget?.platform_user_id}</strong>{" "}
                    will stop syncing to Postora.
                  </Trans>
                </p>
                <p className="text-muted-foreground">
                  {t("setup.disconnectHint", "Your WhatsApp Business mobile app will continue to work normally. You can reconnect anytime via Coexistence.")}
                </p>
                {disconnectSummary.data && <AccountSetupSummaryList summary={disconnectSummary.data} />}
                <p className="text-muted-foreground">
                  {t("setup.disconnectKeepsSetup", "These stay on this account. Reconnect it later, or move them to a new connection.")}
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common:cancel", "Cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleConfirmDisconnect}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {t("common:disconnect", "Disconnect")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
