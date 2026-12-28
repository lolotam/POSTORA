import { checkLibraryBatch } from "@/features/media-upload";
import { useTranslation } from "react-i18next";
import { enqueuePostPublish } from "@/features/publishing/infrastructure/enqueuePostPublish";
import { useState, useCallback, useRef, useEffect } from "react";
import { Node, Edge, type Viewport } from "@xyflow/react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useQuotas } from "@/hooks/useQuotas";
import {
  parsePostQuotaError,
  usePostQuotaMessages,
} from "@/features/post-quota";
import { isMediaQuotaMessage, mediaQuotaHumanMessage } from "@/components/media/uploadErrors";
import {
  parseValidViewport,
  resolvePlatformExecutionScope,
  validateAndNormalizeLoadedGraph,
} from "@/lib/canvas/snapshot";
import { isPermanentSaveFailure, type SaveFailureInfo } from "@/lib/canvas/autosavePolicy";
import type { Json } from "@/integrations/supabase/types";

export interface SaveWorkflowOptions {
  isAutoSave?: boolean;
}

// The outcome of a posts.insert is only trustworthy when the database answers
// with a real PostgreSQL SQLSTATE. Anything else (gateway errors, aborted
// transports, missing rows) leaves the insert in an unknown state: the post may
// or may not have been committed, so the owner must check their posts before
// retrying instead of us deleting media or enqueueing a second publish.
export const CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE =
  "Could not confirm whether the post was created. Check your posts before retrying.";

// The shared attempt store of the owner is full of attempts that are still
// running. A new attempt is refused instead of dropping one of them, because a
// running attempt keeps the reservation that its late completion writes to.
export const CANVAS_TOO_MANY_PUBLISH_ATTEMPTS_MESSAGE =
  "Too many publish attempts are already in progress. Please wait for them to finish before retrying.";

// The post row of a publish attempt is already committed, so the server
// scheduler can still pick it up. A publish handoff that cannot be confirmed
// must therefore never be reported as a failure: the owner is told to check
// the post list instead of retrying a post that may go live.
export const CANVAS_PUBLISH_HANDOFF_UNCONFIRMED_MESSAGE =
  "The post was saved and may still publish automatically. Check History before retrying.";

// The shared attempt store of the owner is full of attempts whose outcome
// could not be confirmed. Their post id and media rows are still needed for a
// reconciliation, so none of them may be dropped to make room for a new
// attempt: the owner resolves one of them instead.
export const CANVAS_TOO_MANY_UNRESOLVED_SUBMISSIONS_MESSAGE =
  "Too many unconfirmed publish attempts are waiting to be checked. Retry one of those posts or check History before publishing a new one.";

// A network step of a publish attempt holds the reservation of that attempt,
// so it must not wait forever. A step that never answers is abandoned after
// this timeout and its outcome is reported as the timeout message.
export const CANVAS_PUBLISH_STEP_TIMEOUT_MS = 30_000;

export const CANVAS_PUBLISH_STEP_TIMEOUT_MESSAGE =
  "The publish request timed out before it could start. Please try again.";

const POSTGRES_SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;

interface StepTimeoutOptions {
  timeoutMs?: number;
  abortOnTimeout?: boolean;
}

// Waits for a network step of a publish attempt without waiting forever. The
// step receives an abort signal that is aborted on timeout unless
// `abortOnTimeout` is `false` (used when a late response is still needed for
// orphan cleanup). A step that rejects after the timeout has its rejection
// swallowed, because nobody awaits it any more.
async function raceWithStepTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  options: StepTimeoutOptions = {},
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  const { timeoutMs = CANVAS_PUBLISH_STEP_TIMEOUT_MS, abortOnTimeout = true } = options;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pending = operation(controller.signal);
    // The step may reject after the timeout, and nobody awaits it then.
    pending.catch(() => {});
    const timeout = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => {
        resolve({ timedOut: true });
        if (abortOnTimeout) controller.abort();
      }, timeoutMs);
    });
    return await Promise.race([
      pending.then((value) => ({ timedOut: false, value }) as const),
      timeout,
    ]);
  } finally {
    // The timer is only left behind when it did not fire, so an abandoned
    // step never keeps the event loop busy for longer than the timeout.
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Hands the abort signal of a step to a query builder. The builders of the
// test doubles do not support the signal, so the query is returned unchanged
// when the method is missing.
function attachAbortSignal<T extends object>(query: T, signal: AbortSignal): T {
  const abortable = query as { abortSignal?: (abortSignal: AbortSignal) => unknown };
  if (typeof abortable.abortSignal !== "function") return query;
  const signalled = abortable.abortSignal(signal);
  return signalled && typeof signalled === "object" ? (signalled as T) : query;
}

// These SQLSTATEs are not rejections: the server cannot tell whether the
// statement committed, so the insert outcome stays unknown instead of being
// reported as a confirmed rollback.
const UNKNOWN_OUTCOME_SQLSTATES = new Set(["08007", "40003"]);

// SQLSTATE class 08 (connection exception) means the session died around the
// statement, so the same "did it commit?" ambiguity applies to every code in it.
const UNKNOWN_OUTCOME_SQLSTATE_CLASS_PREFIX = "08";

function isConfirmedDatabaseError(error: { code?: unknown } | null | undefined): boolean {
  if (!error) return false;
  const code = error.code;
  if (typeof code !== "string") return false;
  // PostgREST client/proxy codes (PGRST*) are not SQLSTATEs, so a failed
  // lookup would otherwise look like a confirmed database rejection.
  if (!POSTGRES_SQLSTATE_PATTERN.test(code) || /^PGRST/i.test(code)) return false;
  if (UNKNOWN_OUTCOME_SQLSTATES.has(code)) return false;
  if (code.startsWith(UNKNOWN_OUTCOME_SQLSTATE_CLASS_PREFIX)) return false;
  return true;
}

class WorkflowSaveError extends Error {
  readonly permanent: boolean;
  readonly status?: number;
  readonly code?: string;

  constructor(message: string, permanent: boolean, status?: number, code?: string) {
    super(message);
    this.permanent = permanent;
    this.status = status;
    this.code = code;
  }
}

export interface WorkflowData {
  id?: string;
  name: string;
  description?: string;
  nodes: Node[];
  edges: Edge[];
  viewport?: Viewport;
}

interface ExecutionResult {
  status: "submitted" | "scheduled" | "failed" | "unknown";
  postId?: string;
  errors?: string[];
}

// The parts a submission fingerprint is built from. They are kept next to the
// fingerprint so a draft that becomes a saved workflow can be re-keyed without
// guessing how the fingerprint was serialized.
interface SubmissionIdentity {
  workflowScope: string;
  platformNodeId: string;
  caption: string;
  platforms: string[];
  mediaFiles: Array<{ url: string; type: string }>;
  selectedAccountIds: string[];
  scheduledAtIso: string | null;
  platformSettings: unknown;
}

// A submission whose outcome could not be confirmed. It keeps the client
// generated post id and the already persisted media rows so a retry can
// reconcile the original transaction instead of creating a duplicate post.
interface ReconciledPost {
  id: string;
  status: string | null;
  scheduled_at: string | null;
}

type PostReconciliation =
  | { status: "found"; post: ReconciledPost }
  | { status: "absent" }
  | { status: "unknown" };

type PostInsertOutcome =
  | { status: "inserted"; postId: string }
  | { status: "rejected"; error: { message?: string; code?: string } }
  | { status: "unknown" };

// How a shared publish attempt ended. Every attempt settles its promise, so a
// remounted canvas that waits for it never hangs. The settlement carries the
// report of the owner of the attempt, so a joiner surfaces exactly the same
// outcome instead of deriving it from the error text.
type AttemptSettlement =
  | { outcome: "completed"; result: ExecutionResult }
  | { outcome: "failed_confirmed"; errorMessage: string; result: ExecutionResult }
  | { outcome: "unknown"; errorMessage: string; result: ExecutionResult };

// The phase of a shared publish attempt.
// - "in_flight": an attempt is running right now (the post insert or the
//   publish handoff has not settled yet).
// - "unknown": the attempt ran but its outcome could not be confirmed, so the
//   client post id and the persisted media rows are kept for a reconciliation.
type AttemptPhase = "in_flight" | "unknown";

interface PendingSubmission {
  userId: string;
  fingerprint: string;
  identity: SubmissionIdentity;
  phase: AttemptPhase;
  postId: string;
  mediaFileIds: string[];
  publishRequestedAtIso: string | null;
  settled: boolean;
  settledPromise: Promise<AttemptSettlement>;
  settle: (settlement: AttemptSettlement) => void;
  // Whether the insert of the post row was already dispatched. A failure
  // before that point did not write anything, so the reservation must not be
  // kept as an unconfirmed submission.
  insertDispatched: boolean;
  // Identifies the run that currently owns the attempt. Every claim allocates
  // a new run id, so a late completion of an older run can never mutate or
  // settle the attempt of a newer run.
  runId: number;
}

// A claim on a shared attempt: the reserved entry plus the id of the run that
// owns it. Every mutation of the shared store is fenced by this lease, so a
// stale run cannot touch a reservation that replaced its own.
interface AttemptLease {
  submission: PendingSubmission;
  runId: number;
  authGeneration: number;
}

// The run lost its attempt, so it must not write anything any more: a newer
// session owns the reservation now. The waiters of the attempt are settled
// with this failure and the replacement reservation is left alone.
class SupersededAttemptError extends Error {
  constructor() {
    super("The publish attempt was replaced by a newer session.");
    this.name = "SupersededAttemptError";
  }
}

// Reads the post row of an unconfirmed submission. A failed read is reported as
// unknown so it is never mistaken for an absent row.
async function readPostRow(postId: string): Promise<PostReconciliation> {
  try {
    const outcome = await raceWithStepTimeout((signal) => {
      const query = attachAbortSignal(
        supabase.from("posts").select("id, status, scheduled_at").eq("id", postId),
        signal,
      );
      return Promise.resolve(query.maybeSingle());
    });
    if (outcome.timedOut === true) {
      // The read never answered, so the fate of the row stays unknown.
      console.error("Post reconciliation read timed out");
      return { status: "unknown" };
    }
    const { data, error } = outcome.value;
    if (error) {
      console.error("Post reconciliation read error:", error);
      return { status: "unknown" };
    }
    if (data && typeof data.id === "string" && data.id.length > 0) {
      return {
        status: "found",
        post: {
          id: data.id,
          status: data.status ?? null,
          scheduled_at: data.scheduled_at ?? null,
        },
      };
    }
    return { status: "absent" };
  } catch (readError) {
    console.error("Post reconciliation read failed:", readError);
    return { status: "unknown" };
  }
}

// Inserts the pending post row. The outcome is only "rejected" when the
// database confirmed the refusal, otherwise the commit status stays unknown.
async function insertPendingPost(params: {
  clientPostId: string;
  userId: string;
  caption: string;
  platforms: string[];
  mediaFileIds: string[];
  publishRequestedAtIso: string | null;
  scheduledAtIso: string | null;
  platformSettings: Json;
  selectedAccountIds: string[];
}): Promise<PostInsertOutcome> {
  try {
    const outcome = await raceWithStepTimeout((signal) => {
      const builder = attachAbortSignal(
        supabase.from("posts").insert({
          id: params.clientPostId,
          user_id: params.userId,
          caption: params.caption,
          platforms: params.platforms,
          media_file_ids: params.mediaFileIds.length > 0 ? params.mediaFileIds : null,
          status: "pending",
          publish_requested_at: params.publishRequestedAtIso,
          scheduled_at: params.scheduledAtIso,
          metadata: {
            platform_settings: params.platformSettings,
            source: "canvas",
            selected_account_ids: params.selectedAccountIds,
          },
        }),
        signal,
      );
      return Promise.resolve(builder.select("id").single());
    });
    if (outcome.timedOut === true) {
      // The insert never answered, so the row may or may not have been
      // committed: the retry identity is kept and reconciled later.
      console.error("Post insert timed out");
      return { status: "unknown" };
    }
    const insertResult = outcome.value;
    const post = (insertResult.data ?? null) as { id?: string } | null;
    const error = (insertResult.error ?? null) as { message?: string; code?: string } | null;
    if (error) {
      return isConfirmedDatabaseError(error)
        ? { status: "rejected", error }
        : { status: "unknown" };
    }
    if (!post || typeof post.id !== "string" || post.id.trim().length === 0) {
      return { status: "unknown" };
    }
    return { status: "inserted", postId: post.id };
  } catch (transportError) {
    console.error("Post insert transport error:", transportError);
    return { status: "unknown" };
  }
}

// Client generated primary key so a retry of the same submission reuses the
// same row instead of inserting a second post for the same content.
function createClientPostId(): string {
  const cryptoRef = globalThis.crypto;
  if (typeof cryptoRef?.randomUUID === "function") {
    return cryptoRef.randomUUID();
  }
  const bytes = new Uint8Array(16);
  cryptoRef.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Identifies the published content so a retry is only reconciled against the
// submission it actually belongs to. The workflow scope and the platform node
// are part of it, so two nodes that carry identical content stay separate
// submissions and a draft is never matched against a saved workflow.
function buildSubmissionFingerprint(identity: SubmissionIdentity): string {
  return JSON.stringify({
    workflowScope: identity.workflowScope,
    platformNodeId: identity.platformNodeId,
    caption: identity.caption,
    platforms: [...identity.platforms].sort(),
    mediaFiles: identity.mediaFiles.map((file) => [file.url, file.type]),
    selectedAccountIds: [...identity.selectedAccountIds].sort(),
    scheduledAtIso: identity.scheduledAtIso,
    platformSettings: identity.platformSettings ?? null,
  });
}

// Every unsaved draft gets its own scope, so saving one draft never moves the
// retry identity of another draft.
const UNSAVED_WORKFLOW_SCOPE_PREFIX = "unsaved:";

function createUnsavedDraftScopeId(): string {
  return `${UNSAVED_WORKFLOW_SCOPE_PREFIX}${createClientPostId()}`;
}

// The scope of the unsaved draft that is currently open. It lives outside React
// state on purpose: leaving the canvas (for example to check History) remounts
// the hook, and the remount must keep the same draft identity so an in-flight
// attempt can still be joined instead of duplicated.
let activeUnsavedDraftScope: string | null = null;

function getActiveUnsavedDraftScope(): string {
  if (!activeUnsavedDraftScope) {
    activeUnsavedDraftScope = createUnsavedDraftScopeId();
  }
  return activeUnsavedDraftScope;
}

function setActiveUnsavedDraftScope(scope: string): void {
  activeUnsavedDraftScope = scope;
}

// The number of unconfirmed submissions kept per owner. The bound exists so a
// long session cannot grow the store without a limit. It never drops an
// entry: an unresolved attempt holds the identity a reconciliation needs, and
// a running attempt holds its reservation.
const MAX_PENDING_SUBMISSIONS_PER_USER = 32;

// Unconfirmed submissions live outside React state on purpose: leaving the
// canvas (for example to check History) remounts the hook, and the remount
// must not lose the identity a retry needs to reconcile the original post.
const pendingSubmissionsByUser = new Map<string, Map<string, PendingSubmission>>();

// A saved workflow and the unsaved draft it was created from describe the same
// content, so both scopes have to resolve to the same canonical scope. The
// alias table replaces the one-shot scope migration: it keeps both scopes
// pointing at the same canonical key, so a retry finds the attempt no matter
// which of the two scopes the owner publishes from.
const workflowScopeAliasesByUser = new Map<string, Map<string, string>>();

function resolveCanonicalWorkflowScope(userId: string, rawScope: string): string {
  const aliases = workflowScopeAliasesByUser.get(userId);
  if (!aliases) return rawScope;
  let scope = rawScope;
  const visited = new Set<string>();
  while (!visited.has(scope)) {
    const next = aliases.get(scope);
    if (!next) break;
    visited.add(scope);
    scope = next;
  }
  return scope;
}

function bindWorkflowScopeAlias(
  userId: string,
  unsavedDraftScope: string,
  savedWorkflowId: string,
  authGeneration: number,
): void {
  if (authGeneration !== authSessionGeneration) return;
  const canonicalScope = resolveCanonicalWorkflowScope(userId, unsavedDraftScope);
  let aliases = workflowScopeAliasesByUser.get(userId);
  if (!aliases) {
    aliases = new Map<string, string>();
    workflowScopeAliasesByUser.set(userId, aliases);
  }
  aliases.set(unsavedDraftScope, canonicalScope);
  aliases.set(savedWorkflowId, canonicalScope);
}

function readPendingSubmission(userId: string, fingerprint: string): PendingSubmission | null {
  return pendingSubmissionsByUser.get(userId)?.get(fingerprint) ?? null;
}

// The outcome of a reservation attempt.
type ReservationOutcome =
  // The submission is reserved and the caller owns the attempt.
  | "reserved"
  // Another instance reserved the very same submission first.
  | "taken"
  // Every reserved attempt of the owner is still running, so a new one must
  // wait instead of dropping a running attempt.
  | "capacity"
  // The store holds attempts whose outcome could not be confirmed. Their post
  // id and media rows are needed for a reconciliation, so a new attempt is
  // refused instead of dropping one of them.
  | "capacity_unresolved";

// Reserves the attempt in the shared store before the first awaited write. The
// reservation is what keeps a remounted canvas from allocating a second post
// and a second media batch for the same submission.
function reservePendingSubmission(
  entry: PendingSubmission,
  authGeneration: number,
): ReservationOutcome {
  if (authGeneration !== authSessionGeneration) return "taken";
  let store = pendingSubmissionsByUser.get(entry.userId);
  if (!store) {
    store = new Map<string, PendingSubmission>();
    pendingSubmissionsByUser.set(entry.userId, store);
  }
  if (store.has(entry.fingerprint)) return "taken";
  if (store.size >= MAX_PENDING_SUBMISSIONS_PER_USER) {
    // No entry is dropped to make room for a new attempt: an unresolved
    // attempt holds the post id and the media rows a reconciliation needs,
    // and a running attempt holds its reservation. The owner resolves one of
    // the unresolved attempts instead of publishing a second time.
    let hasUnresolvedAttempt = false;
    for (const reserved of store.values()) {
      if (reserved.phase === "unknown") {
        hasUnresolvedAttempt = true;
        break;
      }
    }
    return hasUnresolvedAttempt ? "capacity_unresolved" : "capacity";
  }
  store.set(entry.fingerprint, entry);
  return "reserved";
}

// Takes over an attempt whose outcome is unknown so a single instance
// reconciles it. The claim allocates a fresh settlement, so a caller that
// joins the attempt afterwards waits for the outcome of this run instead of
// reading the result of the run that ended before.
function claimPendingSubmission(entry: PendingSubmission, authGeneration: number): boolean {
  if (authGeneration !== authSessionGeneration) return false;
  const current = readPendingSubmission(entry.userId, entry.fingerprint);
  if (!current || current !== entry) return false;
  if (current.phase !== "unknown") return false;
  current.runId = nextAttemptRunId();
  current.settled = false;
  let settle!: (settlement: AttemptSettlement) => void;
  current.settledPromise = new Promise<AttemptSettlement>((resolve) => {
    settle = resolve;
  });
  current.settle = settle;
  current.phase = "in_flight";
  return true;
}

// The run id of every claim and every fresh reservation. It never repeats, so
// a run can always tell whether it still owns the attempt it started with.
let attemptRunIdCounter = 0;

function nextAttemptRunId(): number {
  attemptRunIdCounter += 1;
  return attemptRunIdCounter;
}

// A lease is live while the reserved entry is still the entry that is stored
// under its fingerprint and still belongs to the run that took it. A stale
// completion therefore cannot mutate or delete a replacement reservation.
function isLiveLease(lease: AttemptLease): boolean {
  if (lease.authGeneration !== authSessionGeneration) return false;
  if (lease.submission.runId !== lease.runId) return false;
  return readPendingSubmission(lease.submission.userId, lease.submission.fingerprint) === lease.submission;
}

function updateAttemptMedia(lease: AttemptLease, mediaFileIds: string[]): void {
  if (!isLiveLease(lease)) return;
  lease.submission.mediaFileIds = mediaFileIds;
}

// The attempt ran but its outcome could not be confirmed, so the identity of
// the attempt is kept: a retry reconciles this post instead of creating a
// second one.
function markAttemptUnknown(
  lease: AttemptLease,
  updates: { postId: string; mediaFileIds: string[]; identity: SubmissionIdentity },
): void {
  if (!isLiveLease(lease)) return;
  lease.submission.phase = "unknown";
  lease.submission.postId = updates.postId;
  lease.submission.mediaFileIds = updates.mediaFileIds;
  lease.submission.identity = updates.identity;
}

function deleteAttempt(lease: AttemptLease): void {
  if (!isLiveLease(lease)) return;
  const store = pendingSubmissionsByUser.get(lease.submission.userId);
  if (!store) return;
  store.delete(lease.submission.fingerprint);
  if (store.size === 0) pendingSubmissionsByUser.delete(lease.submission.userId);
}

// A run that lost its attempt must not dispatch another write: a newer session
// owns the reservation now, and the write would publish the content a second
// time.
function assertLiveAttempt(lease: AttemptLease): void {
  if (isLiveLease(lease)) return;
  throw new SupersededAttemptError();
}

// The lease of an attempt that this run still owns under the current session.
// A lease that is not live must not trigger another write, and its store must
// not be repopulated for a session that no longer exists.
function isAttemptLeaseLive(lease: AttemptLease | null): boolean {
  return lease !== null && isLiveLease(lease);
}

function clearPendingSubmissionsForUser(userId: string): void {
  pendingSubmissionsByUser.delete(userId);
  workflowScopeAliasesByUser.delete(userId);
}

function createPendingSubmission(params: {
  userId: string;
  fingerprint: string;
  identity: SubmissionIdentity;
  postId: string;
  mediaFileIds: string[];
  publishRequestedAtIso: string | null;
}): PendingSubmission {
  let settle!: (settlement: AttemptSettlement) => void;
  const settledPromise = new Promise<AttemptSettlement>((resolve) => {
    settle = resolve;
  });
  return {
    ...params,
    phase: "in_flight",
    settled: false,
    settledPromise,
    settle,
    insertDispatched: false,
    runId: nextAttemptRunId(),
  };
}

// Settles the attempt of a lease. A run that lost the attempt to a newer one
// must not settle it, and a settled attempt is never settled twice.
function settleAttempt(lease: AttemptLease, settlement: AttemptSettlement): void {
  const { submission, runId } = lease;
  if (submission.runId !== runId) return;
  if (submission.settled) return;
  submission.settled = true;
  submission.settle(settlement);
}

// Releases the attempt of a run that ended without settling it. A failure
// before the post insert was dispatched drops the reservation, because the
// next retry would publish the content without its media. Every other failure
// keeps the retry identity, so a later attempt reconciles the same post.
function releaseUnsettledAttempt(params: {
  lease: AttemptLease;
  failureMessage: string;
}): void {
  const { lease, failureMessage } = params;
  if (lease.submission.insertDispatched) {
    // The attempt ran but its outcome could not be confirmed, so the retry
    // identity is kept and a later attempt reconciles the same post.
    markAttemptUnknown(lease, {
      postId: lease.submission.postId,
      mediaFileIds: lease.submission.mediaFileIds,
      identity: lease.submission.identity,
    });
  } else {
    // Nothing was written, so the reservation is dropped instead of being kept
    // as an unconfirmed submission.
    deleteAttempt(lease);
  }
  settleAttempt(lease, {
    outcome: "failed_confirmed",
    errorMessage: failureMessage,
    result: { status: "failed", errors: [failureMessage] },
  });
}

// The auth session generation is bumped whenever the owner changes. A response
// that arrives after the owner signed out must never write into the store
// again, not even when the same owner signs back in later.
let authSessionGeneration = 0;

function bumpAuthSessionGeneration(): void {
  authSessionGeneration += 1;
}

// The owner observed in the last auth event. `undefined` means "not known
// yet", which is different from `null`, which means "known to be gone".
let lastObservedAuthUserId: string | null | undefined = undefined;
let canvasAuthListenerSubscription: { unsubscribe?: () => void } | null = null;

function handleCanvasAuthStateChange(
  event: string,
  session: { user?: { id?: string | null } | null } | null,
): void {
  const nextUserId =
    typeof session?.user?.id === "string" && session.user.id.length > 0 ? session.user.id : null;

  if (event === "SIGNED_OUT") {
    const outgoingUserId = lastObservedAuthUserId ?? null;
    lastObservedAuthUserId = null;
    bumpAuthSessionGeneration();
    if (outgoingUserId) {
      clearPendingSubmissionsForUser(outgoingUserId);
    } else {
      // Nobody is authenticated anymore, so no unconfirmed submission can be
      // reconciled against its owner any more.
      pendingSubmissionsByUser.clear();
      workflowScopeAliasesByUser.clear();
    }
    return;
  }

  if (
    lastObservedAuthUserId !== undefined &&
    lastObservedAuthUserId !== null &&
    lastObservedAuthUserId !== nextUserId
  ) {
    // A different owner can never own the pending submission.
    bumpAuthSessionGeneration();
    clearPendingSubmissionsForUser(lastObservedAuthUserId);
  }
  lastObservedAuthUserId = nextUserId;
}

function ensureCanvasAuthListener(): void {
  if (typeof window === "undefined" || canvasAuthListenerSubscription !== null) return;
  if (typeof supabase?.auth?.onAuthStateChange !== "function") return;
  const result = supabase.auth.onAuthStateChange((event, session) => {
    handleCanvasAuthStateChange(event, session);
  });
  canvasAuthListenerSubscription = result?.data?.subscription ?? {};
}

// Clears the module state so a test starts from a clean slate.
export function __resetPendingCanvasSubmissionsForTests(): void {
  pendingSubmissionsByUser.clear();
  workflowScopeAliasesByUser.clear();
  activeUnsavedDraftScope = null;
  lastObservedAuthUserId = undefined;
  bumpAuthSessionGeneration();
}

// The post list must show the reconciled row, whether it was scheduled or
// handed over to the publishing queue.
function invalidatePostQueries(queryClient: QueryClient): void {
  queryClient.invalidateQueries({ queryKey: ["posts"] });
  queryClient.invalidateQueries({ queryKey: ["platform-posts"] });
}

type PlatformNodeData = {
  selectedAccountIds?: string[];
  enabledPlatforms?: string[];
  settings?: Json;
  scheduledAt?: string;
};

async function cleanupCreatedMediaRows(mediaFileIds: string[]): Promise<void> {
  if (mediaFileIds.length === 0) return;
  try {
    const outcome = await raceWithStepTimeout((signal) => {
      const query = attachAbortSignal(
        supabase.from("media_files").delete().in("id", mediaFileIds),
        signal,
      );
      return Promise.resolve(query) as Promise<{ error?: unknown } | null | undefined>;
    });
    if (outcome.timedOut === true) {
      console.error("Media cleanup timed out");
      return;
    }
    if (outcome.value?.error) {
      console.error("Media cleanup error:", outcome.value.error);
    }
  } catch (cleanupError) {
    console.error("Media cleanup error:", cleanupError);
  }
}

// The ids of the media rows an insert returned.
function extractMediaFileIds(records: unknown): string[] {
  if (!Array.isArray(records)) return [];
  return records
    .map((record) => (record as { id?: unknown } | null)?.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

// The answer of a media insert: the rows it created and the error it reported.
interface MediaInsertOutcome {
  data: unknown;
  error: { message?: string } | null;
}

// Removes the media rows of an insert that answered after its attempt was
// given up. The cleanup runs only under the session that created the rows: a
// signed out or replaced session would delete them with the wrong credentials.
async function cleanupLateMediaRows(
  pendingInsert: Promise<MediaInsertOutcome> | null,
  authGeneration: number,
): Promise<void> {
  if (!pendingInsert) return;
  try {
    const result = await pendingInsert;
    const lateIds = extractMediaFileIds(result.data);
    if (lateIds.length === 0) return;
    if (authGeneration !== authSessionGeneration) return;
    await cleanupCreatedMediaRows(lateIds);
  } catch {
    // The insert failed instead of answering late, so it left no rows behind.
  }
}

// Persists the media rows of a fresh attempt. The insert is bounded by the
// step timeout: an insert that never answers releases the reservation of the
// attempt instead of blocking the owner for the rest of the session.
async function persistWorkflowMediaFiles(
  userId: string,
  mediaFiles: ReadonlyArray<{ url: string; type: string }>,
  authGeneration: number,
): Promise<string[]> {
  if (mediaFiles.length === 0) return [];

  const rows = mediaFiles.map((media) => ({
    user_id: userId,
    file_path: media.url,
    file_type: media.type,
    mime_type: media.type === "video" ? "video/mp4" : "image/jpeg",
  }));

  let pendingInsert: Promise<MediaInsertOutcome> | null = null;
  const outcome = await raceWithStepTimeout(
    () => {
      const pending = Promise.resolve(
        supabase.from("media_files").insert(rows).select("id"),
      ) as Promise<MediaInsertOutcome>;
      pendingInsert = pending;
      return pending;
    },
    { abortOnTimeout: false },
  );

  if (outcome.timedOut === true) {
    // The insert may still commit after the timeout, so its late result is
    // cleaned up instead of leaving media rows that no post references.
    void cleanupLateMediaRows(pendingInsert, authGeneration);
    throw new Error(CANVAS_PUBLISH_STEP_TIMEOUT_MESSAGE);
  }

  const { data: mediaRecords, error } = outcome.value;

  if (error) {
    console.error("Media insert error:", error);
    throw new Error(
      isMediaQuotaMessage(error.message)
        ? mediaQuotaHumanMessage(error.message)
        : error.message || "Failed to save media attachment.",
    );
  }

  const mediaFileIds = extractMediaFileIds(mediaRecords);

  if (mediaFileIds.length !== mediaFiles.length) {
    await cleanupCreatedMediaRows(mediaFileIds);
    throw new Error("Failed to save media attachment.");
  }

  return mediaFileIds;
}

// Everything a publish attempt needs, so the reconciliation of an existing
// attempt can reuse the very same content and identity.
interface PublishAttemptContext {
  userId: string;
  identity: SubmissionIdentity;
  caption: string;
  platforms: string[];
  selectedAccountIds: string[];
  platformSettings: Json;
  scheduledAtIso: string | null;
  publishRequestedAtIso: string | null;
  scheduledTime: Date | null;
}

// The outcome of joining an attempt that the shared store already knows.
type SubmissionJoin =
  | { kind: "settled"; result: ExecutionResult }
  | { kind: "reconcile"; lease: AttemptLease };

export function useCanvasWorkflow() {
  const { user } = useAuth();
  const { toast } = useToast();
  const { t } = useTranslation("common");
  const { formatMessage: formatQuotaMessage } = usePostQuotaMessages();
  const queryClient = useQueryClient();
  const { canCreatePost } = useQuotas();
  const [isSaving, setIsSaving] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isExecuting, setIsExecuting] = useState(false);
  const [currentWorkflowId, setCurrentWorkflowId] = useState<string | null>(null);
  // Separate active canvas session identity from overlapping load request ordering so a
  // failing load does not invalidate an in-flight insert of the currently displayed draft.
  const sessionEpochRef = useRef(0);
  const loadEpochRef = useRef(0);
  const isMountedRef = useRef(true);
  const wasUnmountedRef = useRef(false);
  const savingRef = useRef(false);
  const executingRef = useRef(false);
  const lastSaveFailureRef = useRef<SaveFailureInfo | null>(null);
  // The owner of the mounted session. It only tracks transitions, so a remount
  // never drops the pending submissions of the owner that is still signed in.
  const observedUserIdRef = useRef<string | null | undefined>(undefined);
  // The scope of the unsaved draft that is open. Every unsaved draft has its
  // own scope, so saving one draft never migrates the retry identity of
  // another draft.
  const unsavedDraftScopeRef = useRef<string | null>(null);
  if (unsavedDraftScopeRef.current === null) {
    unsavedDraftScopeRef.current = getActiveUnsavedDraftScope();
  }

  useEffect(() => {
    ensureCanvasAuthListener();
    const previousUserId = observedUserIdRef.current;
    const nextUserId = user?.id ?? null;
    observedUserIdRef.current = nextUserId;
    if (previousUserId !== undefined && previousUserId !== null && previousUserId !== nextUserId) {
      // A different owner can never own the pending submission.
      bumpAuthSessionGeneration();
      clearPendingSubmissionsForUser(previousUserId);
    }
  }, [user?.id]);

  useEffect(() => {
    isMountedRef.current = true;
    if (wasUnmountedRef.current) {
      wasUnmountedRef.current = false;
      setIsLoading(false);
    }
    return () => {
      isMountedRef.current = false;
      wasUnmountedRef.current = true;
      loadEpochRef.current += 1;
    };
  }, []);

  const getLastSaveFailure = useCallback(() => lastSaveFailureRef.current, []);

  const cancelPendingLoad = useCallback(() => {
    loadEpochRef.current += 1;
    if (isMountedRef.current) {
      setIsLoading(false);
    }
  }, []);

  // The scope of the unsaved draft that is open. It is exposed so the canvas
  // history can capture it with every unsaved entry and restore it on undo.
  const getUnsavedDraftScope = useCallback(() => unsavedDraftScopeRef.current as string, []);

  // Restores the scope of an unsaved draft, for example when the owner undoes
  // back to a draft that was cleared or replaced in the meantime.
  const restoreUnsavedDraftScope = useCallback((scopeId: string) => {
    if (!scopeId) return;
    unsavedDraftScopeRef.current = scopeId;
    setActiveUnsavedDraftScope(scopeId);
  }, []);

  // Unknown publish outcome: keep the already-committed media rows, reconcile the
  // post list in the UI and tell the owner to check before retrying. The explicit
  // `never` annotation lets the compiler treat the call as the end of the branch.
  const throwUnknownPostOutcome: () => never = useCallback((): never => {
    invalidatePostQueries(queryClient);
    throw new Error(CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE);
  }, [queryClient]);

  const invalidateSaveSession = useCallback(() => {
    sessionEpochRef.current += 1;
    // The pending submissions are deliberately kept: they belong to a publish
    // attempt, not to the canvas draft that is being discarded.
  }, []);

  const commitLoadedWorkflowId = useCallback((workflowId: string) => {
    sessionEpochRef.current += 1;
    setCurrentWorkflowId(workflowId);
  }, []);

  const selectWorkflowId = useCallback((id: string | null) => {
    cancelPendingLoad();
    sessionEpochRef.current += 1;
    setCurrentWorkflowId(id);
  }, [cancelPendingLoad]);

  // A new draft starts with a fresh scope, so the retry identity of the
  // previous draft stays with that draft.
  const createNewWorkflow = useCallback(() => {
    const nextScope = createUnsavedDraftScopeId();
    unsavedDraftScopeRef.current = nextScope;
    setActiveUnsavedDraftScope(nextScope);
    invalidateSaveSession();
    selectWorkflowId(null);
  }, [invalidateSaveSession, selectWorkflowId]);

  const saveWorkflow = useCallback(async (
    workflow: WorkflowData,
    options?: SaveWorkflowOptions,
  ): Promise<string | null> => {
    if (!user) {
      lastSaveFailureRef.current = { message: "Login required", permanent: true, status: 401 };
      if (!options?.isAutoSave) {
        toast({ title: "Login required", variant: "destructive" });
      }
      return null;
    }
    if (savingRef.current) {
      return null;
    }

    savingRef.current = true;
    lastSaveFailureRef.current = null;
    const saveSession = sessionEpochRef.current;
    // The auth generation and the origin scope are captured synchronously: a
    // save that resolves after the owner signed out must not bind the scope
    // alias of a session that no longer exists.
    const authGeneration = authSessionGeneration;
    const isNewWorkflow = !(workflow.id || currentWorkflowId);
    const originUnsavedScope = isNewWorkflow ? unsavedDraftScopeRef.current : null;
    setIsSaving(true);
    try {
      const normalized = validateAndNormalizeLoadedGraph(workflow.nodes, workflow.edges);
      if (!normalized) {
        throw new WorkflowSaveError("Invalid workflow graph data", true);
      }
      const cleanNodes = normalized.nodes;
      const cleanEdges = normalized.edges;
      const workflowData = {
        user_id: user.id,
        name: workflow.name || "Untitled Workflow",
        description: workflow.description || null,
        nodes: cleanNodes as unknown as Json,
        edges: cleanEdges as unknown as Json,
        viewport: workflow.viewport || { x: 0, y: 0, zoom: 1 },
        updated_at: new Date().toISOString(),
      };

      let result;
      if (workflow.id || currentWorkflowId) {
        const { data, error, status } = await supabase
          .from("workflows")
          .update(workflowData)
          .eq("id", workflow.id || currentWorkflowId)
          .select("id")
          .single();
        if (error) {
          throw new WorkflowSaveError(error.message, isPermanentSaveFailure(error, status), status, error.code);
        }
        result = data;
      } else {
        const { data, error, status } = await supabase
          .from("workflows")
          .insert(workflowData)
          .select("id")
          .single();
        if (error) {
          throw new WorkflowSaveError(error.message, isPermanentSaveFailure(error, status), status, error.code);
        }
        result = data;
        if (originUnsavedScope) {
          // The draft becomes a workflow. Both scopes now describe the same
          // content, so a publish that is still in flight under the unsaved
          // scope and a later retry from the saved workflow resolve to the
          // same canonical scope and therefore to the same attempt.
          bindWorkflowScopeAlias(user.id, originUnsavedScope, result.id, authGeneration);
        }
        if (sessionEpochRef.current === saveSession) {
          setCurrentWorkflowId(result.id);
        }
      }

      toast({ title: "Workflow saved" });
      queryClient.invalidateQueries({ queryKey: ["workflows"] });
      return result.id;
    } catch (error: unknown) {
      console.error("Save workflow error:", error);
      const message = error instanceof Error ? error.message : String(error);
      const permanent = error instanceof WorkflowSaveError ? error.permanent : isPermanentSaveFailure(error);
      const status = error instanceof WorkflowSaveError ? error.status : undefined;
      const code = error instanceof WorkflowSaveError ? error.code : undefined;
      lastSaveFailureRef.current = { message, permanent, status, code };
      if (!(options?.isAutoSave && permanent)) {
        toast({
          title: "Save failed",
          description: message,
          variant: "destructive",
        });
      }
      return null;
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  }, [user, currentWorkflowId, toast, queryClient]);

  const loadWorkflow = useCallback(async (workflowId: string): Promise<WorkflowData | null> => {
    if (!isMountedRef.current) {
      return null;
    }
    if (!user) {
      toast({ title: "Login required", variant: "destructive" });
      return null;
    }

    const loadEpoch = ++loadEpochRef.current;
    setIsLoading(true);
    try {
      const { data, error } = await supabase
        .from("workflows")
        .select("*")
        .eq("id", workflowId)
        .eq("user_id", user.id)
        .single();

      if (!isMountedRef.current || loadEpochRef.current !== loadEpoch) {
        return null;
      }
      if (error) throw new Error(error.message);

      const normalized = validateAndNormalizeLoadedGraph(data.nodes, data.edges);
      if (!normalized) {
        throw new Error("Invalid workflow graph data");
      }

      return {
        id: data.id,
        name: data.name,
        description: data.description || undefined,
        nodes: normalized.nodes,
        edges: normalized.edges,
        viewport: parseValidViewport(data.viewport),
      };
    } catch (error: unknown) {
      if (!isMountedRef.current || loadEpochRef.current !== loadEpoch) {
        return null;
      }
      console.error("Load workflow error:", error);
      toast({ title: "Load failed", description: error instanceof Error ? error.message : String(error), variant: "destructive" });
      return null;
    } finally {
      if (isMountedRef.current && loadEpochRef.current === loadEpoch) {
        setIsLoading(false);
      }
    }
  }, [user, toast]);

  const listWorkflows = useCallback(async () => {
    if (!user) return [];
    try {
      const { data, error } = await supabase
        .from("workflows")
        .select("id, name, description, updated_at, created_at")
        .eq("user_id", user.id)
        .order("updated_at", { ascending: false });
      if (error) throw error;
      return data || [];
    } catch (error: unknown) {
      console.error("List workflows error:", error);
      return [];
    }
  }, [user]);

  // A post that is running is reported as submitted: the pending submission is
  // dropped and the owner is told it is being published.
  const reportSubmittedPost = useCallback((params: {
    postId: string;
    lease: AttemptLease | null;
  }): ExecutionResult => {
    deleteAttempt(params.lease);
    settleAttempt(params.lease, {
      outcome: "completed",
      result: { status: "submitted", postId: params.postId },
    });
    toast({ title: t("publishing.submitted", "Submitted, publishing") });
    invalidatePostQueries(queryClient);
    return { status: "submitted", postId: params.postId };
  }, [toast, queryClient, t]);

  // A durable post row is already committed, so the server scheduler can still
  // publish it. The publish handoff of a superseded attempt must not be
  // dispatched, and the owner must never see a failure for a post that may
  // still go live. The attempt settles with the unconfirmed report, so a
  // joiner surfaces the very same outcome instead of a failure.
  const throwUnconfirmedPublishHandoff: (lease: AttemptLease | null) => never = useCallback(
    (lease: AttemptLease | null): never => {
      const message = CANVAS_PUBLISH_HANDOFF_UNCONFIRMED_MESSAGE;
      if (lease) {
        settleAttempt(lease, {
          outcome: "unknown",
          errorMessage: message,
          result: { status: "unknown", errors: [message] },
        });
      }
      invalidatePostQueries(queryClient);
      throw new Error(message);
    },
    [queryClient],
  );

  // Finishes a submission whose post row turned out to exist already: the post
  // is scheduled, handed over to the publishing queue, or reported as running.
  const completeReconciledPost = useCallback(async (params: {
    existingPost: ReconciledPost;
    scheduledTime: Date | null;
    identity: SubmissionIdentity;
    lease: AttemptLease | null;
  }): Promise<ExecutionResult> => {
    const status = params.existingPost.status;
    const existingScheduledAt = params.existingPost.scheduled_at
      ? new Date(params.existingPost.scheduled_at)
      : null;
    const displayTime = params.scheduledTime ?? existingScheduledAt;

    // The status of the row decides the outcome: a failed attempt must never be
    // reported as a scheduled or as a submitted post.
    if (status === "failed" || status === "cancelled" || status === "rejected") {
      const failureMessage = "The previous post attempt failed during publishing. Check History before retrying.";
      deleteAttempt(params.lease);
      settleAttempt(params.lease, {
        outcome: "failed_confirmed",
        errorMessage: failureMessage,
        result: { status: "failed", errors: [failureMessage] },
      });
      invalidatePostQueries(queryClient);
      throw new Error(failureMessage);
    }

    if (status === "scheduled" || (status === "pending" && displayTime !== null)) {
      deleteAttempt(params.lease);
      settleAttempt(params.lease, {
        outcome: "completed",
        result: { status: "scheduled", postId: params.existingPost.id },
      });
      toast({
        title: "Post scheduled!",
        ...(displayTime
          ? {
              description: `Your post will be published on ${displayTime.toLocaleDateString()} at ${displayTime.toLocaleTimeString()}.`,
            }
          : {}),
      });
      invalidatePostQueries(queryClient);
      return { status: "scheduled", postId: params.existingPost.id };
    }

    if (status === "pending") {
      // The attempt must still own its reservation before it hands the post
      // over to the publishing queue: a newer session owns it now. The post
      // row is already committed, so a handoff that cannot be dispatched is
      // an unconfirmed publish, never a failure.
      if (!isAttemptLeaseLive(params.lease)) {
        throwUnconfirmedPublishHandoff(params.lease);
      }
      const reconciledHandoff = await raceWithStepTimeout(() =>
        enqueuePostPublish({
          postId: params.existingPost.id,
          mode: "publish_now",
        }),
      );
      // A handoff that timed out is not a refusal: the durable request may
      // still run, so it is treated like a lost acknowledgement.
      const reconciledAcceptance = reconciledHandoff.timedOut === true
        ? { accepted: false as const, reason: "error" as const, refusal: undefined }
        : reconciledHandoff.value;
      if (reconciledAcceptance.accepted === false) {
        // A deterministic refusal of the quota is a decision, not an unknown:
        // the publish will never happen, so the owner is told the limit they
        // reached. The attempt is still kept reconcilable, so a later retry
        // picks the same post up instead of creating a second one.
        const refusal = reconciledAcceptance.refusal ?? null;
        if (refusal) {
          const quotaMessage = formatQuotaMessage(refusal);
          markAttemptUnknown(params.lease, {
            postId: params.existingPost.id,
            mediaFileIds: params.lease.submission.mediaFileIds,
            identity: params.identity,
          });
          settleAttempt(params.lease, {
            outcome: "failed_confirmed",
            errorMessage: quotaMessage,
            result: { status: "failed", errors: [quotaMessage] },
          });
          throw new Error(quotaMessage);
        }
        // The publish request was not confirmed, so the retry identity is kept
        // and the next retry reconciles the same post.
        const unconfirmedMessage = t(
          "publishing.unconfirmed",
          "Could not confirm the publish request. Check History for its status.",
        );
        markAttemptUnknown(params.lease, {
          postId: params.existingPost.id,
          mediaFileIds: params.lease.submission.mediaFileIds,
          identity: params.identity,
        });
        settleAttempt(params.lease, {
          outcome: "unknown",
          errorMessage: unconfirmedMessage,
          result: { status: "failed", errors: [unconfirmedMessage] },
        });
        throw new Error(unconfirmedMessage);
      }
      return reportSubmittedPost({
        postId: params.existingPost.id,
        lease: params.lease,
      });
    }

    if (status === "processing" || status === "completed" || status === "published") {
      return reportSubmittedPost({
        postId: params.existingPost.id,
        lease: params.lease,
      });
    }

    // An unknown or unrecognized status says nothing about the row, so the
    // outcome stays unknown and the retry identity is kept.
    markAttemptUnknown(params.lease, {
      postId: params.existingPost.id,
      mediaFileIds: params.lease.submission.mediaFileIds,
      identity: params.identity,
    });
    settleAttempt(params.lease, {
      outcome: "unknown",
      errorMessage: CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE,
      result: { status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] },
    });
    throwUnknownPostOutcome();
  }, [toast, queryClient, t, reportSubmittedPost, throwUnconfirmedPublishHandoff, throwUnknownPostOutcome, formatQuotaMessage]);

  // Finishes a submission whose post row was just written. The row is either
  // scheduled, handed over to the publishing queue, or reported as unknown so
  // the owner checks their posts before retrying.
  const completePendingPostInsert = useCallback(async (params: {
    insertOutcome: PostInsertOutcome;
    identity: SubmissionIdentity;
    clientPostId: string;
    mediaFileIds: string[];
    scheduledTime: Date | null;
    hasPreviousAttempt: boolean;
    lease: AttemptLease | null;
  }): Promise<ExecutionResult> => {
    const { insertOutcome } = params;

    if (insertOutcome.status === "rejected") {
      if (params.hasPreviousAttempt) {
        // The original transaction may have committed between the read and this
        // insert, so the row is read again before the rejection of the retry is
        // trusted.
        const retryReconciliation = await readPostRow(params.clientPostId);
        if (retryReconciliation.status === "found") {
          return await completeReconciledPost({
            existingPost: retryReconciliation.post,
            scheduledTime: params.scheduledTime,
            identity: params.identity,
            lease: params.lease,
          });
        }
        // The fate of the original attempt is still unknown, so it must not be
        // reported as a confirmed failure. The pending submission is kept.
        markAttemptUnknown(params.lease, {
          postId: params.clientPostId,
          mediaFileIds: params.mediaFileIds,
          identity: params.identity,
        });
        settleAttempt(params.lease, {
          outcome: "unknown",
          errorMessage: CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE,
          result: { status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] },
        });
        throwUnknownPostOutcome();
      }
      // A fresh attempt that the database confirmed as rejected has failed.
      //
      // A refusal of the quota carries the quota of the day that is full, so
      // the owner reads the limit they reached instead of the raw sentence
      // the database raised.
      const quotaRefusal = parsePostQuotaError(insertOutcome.error);
      const rejectionMessage = quotaRefusal
        ? formatQuotaMessage(quotaRefusal)
        : insertOutcome.error.message || "Failed to create post.";
      deleteAttempt(params.lease);
      settleAttempt(params.lease, {
        outcome: "failed_confirmed",
        errorMessage: rejectionMessage,
        result: { status: "failed", errors: [rejectionMessage] },
      });
      throw new Error(rejectionMessage);
    }

    if (insertOutcome.status === "unknown") {
      // The acknowledgement was lost. The identity of the attempt is kept, so a
      // retry reconciles this post instead of creating a second one.
      markAttemptUnknown(params.lease, {
        postId: params.clientPostId,
        mediaFileIds: params.mediaFileIds,
        identity: params.identity,
      });
      settleAttempt(params.lease, {
        outcome: "unknown",
        errorMessage: CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE,
        result: { status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] },
      });
      throwUnknownPostOutcome();
    }

    const postId = insertOutcome.postId;

    if (params.scheduledTime) {
      deleteAttempt(params.lease);
      settleAttempt(params.lease, {
        outcome: "completed",
        result: { status: "scheduled", postId },
      });
      toast({
        title: "Post scheduled!",
        description: `Your post will be published on ${params.scheduledTime.toLocaleDateString()} at ${params.scheduledTime.toLocaleTimeString()}.`,
      });
      return { status: "scheduled", postId };
    }

    // The attempt stays in flight until the publish handoff is confirmed, so a
    // second instance joins it instead of reconciling a post that is still
    // being handed over. The retry identity itself is already kept by the
    // shared entry, so a lost acknowledgement cannot turn the next retry into
    // a second post and a second media batch. The attempt must also still own
    // its reservation here, because a newer session owns it now. The post row
    // is already committed, so a handoff that cannot be dispatched is an
    // unconfirmed publish, never a failure.
    if (!isAttemptLeaseLive(params.lease)) {
      throwUnconfirmedPublishHandoff(params.lease);
    }
    const handoff = await raceWithStepTimeout(() =>
      enqueuePostPublish({ postId, mode: "publish_now" }),
    );
    // A handoff that timed out is not a refusal: the durable request may still
    // run, so it is treated like a lost acknowledgement.
    const acceptance = handoff.timedOut === true
      ? { accepted: false as const, reason: "error" as const, refusal: undefined }
      : handoff.value;
    if (acceptance.accepted === false) {
      // A deterministic refusal of the quota is a decision, not an unknown:
      // the publish will never happen, so the owner is told the limit they
      // reached. The attempt is still kept reconcilable, so a later retry
      // picks the same post up instead of creating a second one.
      const refusal = acceptance.refusal ?? null;
      if (refusal) {
        const quotaMessage = formatQuotaMessage(refusal);
        markAttemptUnknown(params.lease, {
          postId,
          mediaFileIds: params.mediaFileIds,
          identity: params.identity,
        });
        settleAttempt(params.lease, {
          outcome: "failed_confirmed",
          errorMessage: quotaMessage,
          result: { status: "failed", errors: [quotaMessage] },
        });
        throw new Error(quotaMessage);
      }
      // The publish request was not confirmed, so the pending submission is
      // kept and the next retry reconciles the same post.
      const unconfirmedMessage = t(
        "publishing.unconfirmed",
        "Could not confirm the publish request. Check History for its status.",
      );
      markAttemptUnknown(params.lease, {
        postId,
        mediaFileIds: params.mediaFileIds,
        identity: params.identity,
      });
      settleAttempt(params.lease, {
        outcome: "unknown",
        errorMessage: unconfirmedMessage,
        result: { status: "failed", errors: [unconfirmedMessage] },
      });
      throw new Error(unconfirmedMessage);
    }
    return reportSubmittedPost({
      postId,
      lease: params.lease,
    });
  }, [toast, t, completeReconciledPost, reportSubmittedPost, throwUnconfirmedPublishHandoff, throwUnknownPostOutcome, formatQuotaMessage]);

  // Reconciles an attempt whose outcome is unknown: the very same post row is
  // read, and the very same client post id and media rows are reused when the
  // row turns out to be absent.
  const reconcilePendingSubmission = useCallback(async (params: {
    lease: AttemptLease;
    context: PublishAttemptContext;
  }): Promise<ExecutionResult> => {
    const { lease, context } = params;
    const submission = lease.submission;
    const reconciliation = await readPostRow(submission.postId);
    if (reconciliation.status === "unknown") {
      // A failed read must never be read as an absent row.
      markAttemptUnknown(lease, {
        postId: submission.postId,
        mediaFileIds: submission.mediaFileIds,
        identity: context.identity,
      });
      settleAttempt(lease, {
        outcome: "unknown",
        errorMessage: CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE,
        result: { status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] },
      });
      throwUnknownPostOutcome();
    }
    if (reconciliation.status === "found") {
      return await completeReconciledPost({
        existingPost: reconciliation.post,
        scheduledTime: context.scheduledTime,
        identity: context.identity,
        lease,
      });
    }

    // The row is absent, so the same ids are reused: a late commit of the
    // original transaction cannot turn into a duplicate post, and the already
    // persisted media rows are not written a second time.
    //
    // The quota check below is NOT a quota verdict any more: the browser
    // does not count posts, and the insert that follows is refused by the
    // database with the reason of section 4.9. What the check still answers
    // is whether the attempt may go on, and the timeout of that answer is
    // what keeps an attempt reconcilable instead of losing it.
    const quotaOutcome = await raceWithStepTimeout(() => canCreatePost());
    if (quotaOutcome.timedOut === true) {
      // The quota lookup never answered, so the attempt stays reconcilable:
      // its post id and its media rows are kept for the next retry.
      markAttemptUnknown(lease, {
        postId: submission.postId,
        mediaFileIds: submission.mediaFileIds,
        identity: context.identity,
      });
      settleAttempt(lease, {
        outcome: "unknown",
        errorMessage: CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE,
        result: { status: "unknown", errors: [CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE] },
      });
      throwUnknownPostOutcome();
    }
    const quotaCheck = quotaOutcome.value;
    if (!quotaCheck.allowed) {
      toast({
        title: "Post limit reached",
        description: quotaCheck.message || "You've reached your post quota.",
        variant: "destructive",
      });
      // The attempt stays reconcilable, so a later retry picks the same post
      // up instead of creating a second one.
      markAttemptUnknown(lease, {
        postId: submission.postId,
        mediaFileIds: submission.mediaFileIds,
        identity: context.identity,
      });
      const quotaMessage = quotaCheck.message || "Post quota exceeded";
      settleAttempt(lease, {
        outcome: "failed_confirmed",
        errorMessage: quotaMessage,
        result: { status: "failed", errors: [quotaMessage] },
      });
      return { status: "failed", errors: [quotaMessage] };
    }

    // The attempt must still own its reservation before it writes the row
    // again: a newer session owns it now.
    assertLiveAttempt(lease);
    // The row is written again, so the attempt has to be kept as an
    // unconfirmed submission when its outcome cannot be confirmed.
    submission.insertDispatched = true;
    const insertOutcome = await insertPendingPost({
      clientPostId: submission.postId,
      userId: context.userId,
      caption: context.caption,
      platforms: context.platforms,
      mediaFileIds: submission.mediaFileIds,
      publishRequestedAtIso: context.publishRequestedAtIso,
      scheduledAtIso: context.scheduledAtIso,
      platformSettings: context.platformSettings,
      selectedAccountIds: context.selectedAccountIds,
    });

    return await completePendingPostInsert({
      insertOutcome,
      identity: context.identity,
      clientPostId: submission.postId,
      mediaFileIds: submission.mediaFileIds,
      scheduledTime: context.scheduledTime,
      hasPreviousAttempt: true,
      lease,
    });
  }, [canCreatePost, completeReconciledPost, completePendingPostInsert, throwUnknownPostOutcome, toast]);

  // Reports the outcome of an attempt this instance joined. The owner of the
  // attempt already produced it, so the very same report is surfaced instead
  // of one derived from the error text.
  const reportJoinedSettlement = useCallback((settlement: AttemptSettlement): SubmissionJoin => {
    if (settlement.outcome === "completed") {
      // The owner of the attempt already reported that it is publishing.
      return { kind: "settled", result: settlement.result };
    }
    toast({
      title: settlement.result.status === "unknown" ? "Publish status unconfirmed" : "Execution failed",
      description: settlement.errorMessage,
      variant: "destructive",
    });
    return { kind: "settled", result: settlement.result };
  }, [toast]);

  // Joins an attempt that is already known to the shared store. A running
  // attempt is awaited and its outcome is surfaced as it is, and an attempt
  // whose outcome is unknown is claimed so exactly one instance reconciles it.
  // A join never retries the attempt of another instance: the owner of the
  // attempt already promised an outcome for it.
  const joinPendingSubmission = useCallback(async (
    submission: PendingSubmission,
    fingerprint: string,
    authGeneration: number,
  ): Promise<SubmissionJoin> => {
    if (submission.phase === "in_flight") {
      const settlement = await submission.settledPromise;
      return reportJoinedSettlement(settlement);
    }
    if (claimPendingSubmission(submission, authGeneration)) {
      return {
        kind: "reconcile",
        lease: {
          submission,
          runId: submission.runId,
          authGeneration,
        },
      };
    }
    // Another caller claimed the very same attempt on this tick, so its
    // outcome is the outcome of this click as well.
    const claimed = readPendingSubmission(submission.userId, fingerprint);
    if (!claimed || claimed.phase !== "in_flight") {
      // The attempt was dropped with the session of its owner.
      toast({ title: "Login required", variant: "destructive" });
      return { kind: "settled", result: { status: "failed", errors: ["Not authenticated"] } };
    }
    const settlement = await claimed.settledPromise;
    return reportJoinedSettlement(settlement);
  }, [reportJoinedSettlement, toast]);

  const executeWorkflow = useCallback(async (
    nodes: Node[],
    edges: Edge[],
    scheduledAt?: Date,
    targetPlatformNodeId?: string
  ): Promise<ExecutionResult> => {
    if (!user) {
      toast({ title: "Login required", variant: "destructive" });
      return { status: "failed", errors: ["Not authenticated"] };
    }
    if (executingRef.current) {
      return { status: "failed", errors: [] };
    }

    executingRef.current = true;
    setIsExecuting(true);
    // The auth session generation is captured synchronously: a response that
    // arrives after the owner signed out must never write into the store of a
    // session that no longer exists.
    const authGeneration = authSessionGeneration;
    // The lease of the attempt this click owns. It is the only thing that may
    // write into the shared store for this attempt.
    let claimedLease: AttemptLease | null = null;
    let executionFailureMessage: string | null = null;

    try {
      // The scope, the validation and the fingerprint are resolved without a
      // single await. That keeps the quota check the first awaited step of a
      // fresh submission, and it lets an already committed row be reconciled
      // before the quota is looked at at all.
      const scope = resolvePlatformExecutionScope(nodes, edges, targetPlatformNodeId);
      if (!scope) {
        throw new Error("No Platform node found. Add a Platform node to publish.");
      }
      const { platformNode, textCaptionNode, captionNode, mediaNode } = scope;

      const platformData = platformNode.data as PlatformNodeData;
      const selectedAccountIds: string[] = platformData.selectedAccountIds || [];
      const enabledPlatforms: string[] = platformData.enabledPlatforms || [];
      const platformSettings = platformData.settings || {};
      const scheduledTime = scheduledAt || (platformData.scheduledAt ? new Date(platformData.scheduledAt) : null);

      if (selectedAccountIds.length === 0 && enabledPlatforms.length === 0) {
        throw new Error("No accounts selected. Enable at least one platform account.");
      }

      // Get caption from text caption node
      const captionData = textCaptionNode?.data as { caption?: string } | undefined;
      const caption = captionData?.caption || "";

      // Get media files from media node
      const mediaData = mediaNode?.data as { mediaFiles?: { url: string; type: string }[] } | undefined;
      const mediaFiles = [...(mediaData?.mediaFiles || [])];

      // Also check image gen node for generated images
      const imageGenData = captionNode?.data as { generatedImage?: unknown } | undefined;
      if (typeof imageGenData?.generatedImage === "string" && imageGenData.generatedImage.trim()) {
        const generatedImageUrl = imageGenData.generatedImage.trim();
        if (!mediaFiles.some((file) => file.url === generatedImageUrl)) {
          mediaFiles.push({ url: generatedImageUrl, type: "image" });
        }
      }

      if (!caption.trim() && mediaFiles.length === 0) {
        throw new Error("Add a caption or media to publish.");
      }

      const platforms = enabledPlatforms.length > 0 ? enabledPlatforms : [...new Set(selectedAccountIds.map(() => 'unknown'))];

      const scheduledAtIso = scheduledTime ? scheduledTime.toISOString() : null;
      const publishRequestedAtIso = scheduledTime ? null : new Date().toISOString();

      // The scope of the draft is resolved to its canonical scope, so an
      // unsaved draft and the workflow it was saved as share one attempt.
      const rawScope = currentWorkflowId ?? (unsavedDraftScopeRef.current as string);
      const identity: SubmissionIdentity = {
        workflowScope: resolveCanonicalWorkflowScope(user.id, rawScope),
        platformNodeId: platformNode.id,
        caption,
        platforms,
        mediaFiles,
        selectedAccountIds,
        scheduledAtIso,
        platformSettings,
      };
      const fingerprint = buildSubmissionFingerprint(identity);

      const context: PublishAttemptContext = {
        userId: user.id,
        identity,
        caption,
        platforms,
        selectedAccountIds,
        platformSettings,
        scheduledAtIso,
        publishRequestedAtIso,
        scheduledTime,
      };

      // Only the very same submission is reconciled. Anything else starts a new
      // post, and the pending submissions of the other branches are kept.
      const knownSubmission = readPendingSubmission(user.id, fingerprint);
      if (knownSubmission) {
        const joined = await joinPendingSubmission(knownSubmission, fingerprint, authGeneration);
        if (joined.kind !== "reconcile") return joined.result;
        claimedLease = joined.lease;
        return await reconcilePendingSubmission({ lease: joined.lease, context });
      }

      // A fresh attempt is reserved in the shared store before the first
      // awaited write, so a remounted canvas joins it instead of allocating a
      // second post and a second media batch.
      const clientPostId = createClientPostId();
      const submission = createPendingSubmission({
        userId: user.id,
        fingerprint,
        identity,
        postId: clientPostId,
        mediaFileIds: [],
        publishRequestedAtIso,
      });
      const reservation = reservePendingSubmission(submission, authGeneration);
      if (reservation !== "reserved") {
        if (reservation === "capacity") {
          console.warn("Canvas publish refused at capacity:", reservation);
          // Every reserved attempt of this owner is still running, so none of
          // them may be dropped to make room for this one.
          toast({
            title: "Too many publish attempts in progress",
            description: CANVAS_TOO_MANY_PUBLISH_ATTEMPTS_MESSAGE,
            variant: "destructive",
          });
          return { status: "failed", errors: [CANVAS_TOO_MANY_PUBLISH_ATTEMPTS_MESSAGE] };
        }
        if (reservation === "capacity_unresolved") {
          console.warn("Canvas publish refused at capacity:", reservation);
          // The store holds attempts whose outcome could not be confirmed. Their
          // post id and media rows are needed for a reconciliation, so none of
          // them is dropped to make room for this one.
          toast({
            title: "Too many unconfirmed publish attempts",
            description: CANVAS_TOO_MANY_UNRESOLVED_SUBMISSIONS_MESSAGE,
            variant: "destructive",
          });
          return { status: "failed", errors: [CANVAS_TOO_MANY_UNRESOLVED_SUBMISSIONS_MESSAGE] };
        }
        // Another instance reserved the same submission first.
        const winner = readPendingSubmission(user.id, fingerprint);
        if (!winner) {
          toast({ title: "Login required", variant: "destructive" });
          return { status: "failed", errors: ["Not authenticated"] };
        }
        const joined = await joinPendingSubmission(winner, fingerprint, authGeneration);
        if (joined.kind !== "reconcile") return joined.result;
        claimedLease = joined.lease;
        return await reconcilePendingSubmission({ lease: joined.lease, context });
      }
      claimedLease = { submission, runId: submission.runId, authGeneration };

      // The quota check below is NOT a quota verdict any more: the browser
      // does not count posts, and the insert that follows is refused by the
      // database with the reason of section 4.9. What the check still answers
      // is whether the attempt may go on, and the timeout of that answer is
      // what releases a reservation instead of blocking the owner.
      const quotaOutcome = await raceWithStepTimeout(() => canCreatePost());
      if (quotaOutcome.timedOut === true) {
        // The quota lookup never answered, so the attempt is given up: its
        // reservation is released instead of blocking the owner for the rest
        // of the session. Nothing was written yet, so a retry starts fresh.
        deleteAttempt(claimedLease);
        settleAttempt(claimedLease, {
          outcome: "failed_confirmed",
          errorMessage: CANVAS_PUBLISH_STEP_TIMEOUT_MESSAGE,
          result: { status: "failed", errors: [CANVAS_PUBLISH_STEP_TIMEOUT_MESSAGE] },
        });
        toast({
          title: "Execution failed",
          description: CANVAS_PUBLISH_STEP_TIMEOUT_MESSAGE,
          variant: "destructive",
        });
        return { status: "failed", errors: [CANVAS_PUBLISH_STEP_TIMEOUT_MESSAGE] };
      }
      const quotaCheck = quotaOutcome.value;
      if (!quotaCheck.allowed) {
        toast({
          title: "Post limit reached",
          description: quotaCheck.message || "You've reached your post quota.",
          variant: "destructive",
        });
        deleteAttempt(claimedLease);
        const quotaMessage = quotaCheck.message || "Post quota exceeded";
        settleAttempt(claimedLease, {
          outcome: "failed_confirmed",
          errorMessage: quotaMessage,
          result: { status: "failed", errors: [quotaMessage] },
        });
        return { status: "failed", errors: [quotaMessage] };
      }

      // The attempt must still own its reservation before it writes anything:
      // a newer session owns it now, and the write would publish the content
      // a second time.
      assertLiveAttempt(claimedLease);
      if (mediaFiles.length > 1) {
        await checkLibraryBatch(mediaFiles.length);
        assertLiveAttempt(claimedLease);
      }
      const mediaFileIds = await persistWorkflowMediaFiles(user.id, mediaFiles, authGeneration);
      if (!isLiveLease(claimedLease)) {
        // The attempt was taken over while the media was written, so the rows
        // are removed again: no post will reference them. The delete runs only
        // under the session that created the rows: a signed out or replaced
        // session would delete them with the wrong credentials, so they are
        // left for the server side cleanup instead.
        if (claimedLease.authGeneration === authSessionGeneration) {
          await cleanupCreatedMediaRows(mediaFileIds);
        }
        throw new SupersededAttemptError();
      }
      updateAttemptMedia(claimedLease, mediaFileIds);

      // From here on the post row is written, so the attempt has to be kept as
      // an unconfirmed submission when its outcome cannot be confirmed.
      claimedLease.submission.insertDispatched = true;
      const insertOutcome = await insertPendingPost({
        clientPostId,
        userId: user.id,
        caption,
        platforms,
        mediaFileIds,
        publishRequestedAtIso,
        scheduledAtIso,
        platformSettings,
        selectedAccountIds,
      });

      return await completePendingPostInsert({
        insertOutcome,
        identity,
        clientPostId,
        mediaFileIds,
        scheduledTime,
        hasPreviousAttempt: false,
        lease: claimedLease,
      });
    } catch (error: unknown) {
      console.error("Execute workflow error:", error);
      const message = error instanceof Error ? error.message : String(error);
      executionFailureMessage = message;
      if (message === CANVAS_POST_OUTCOME_UNKNOWN_MESSAGE || message === CANVAS_PUBLISH_HANDOFF_UNCONFIRMED_MESSAGE) {
        // The publish outcome is unknown, so it must not be reported as a failure.
        toast({ title: "Publish status unconfirmed", description: message, variant: "destructive" });
        return { status: "unknown", errors: [message] };
      }
      toast({ title: "Execution failed", description: message, variant: "destructive" });
      return { status: "failed", errors: [message] };
    } finally {
      if (claimedLease && !claimedLease.submission.settled) {
        // The run ended with an error it could not confirm, so it reports the
        // failure it ran into. The waiters of the attempt see the very same
        // outcome.
        releaseUnsettledAttempt({
          lease: claimedLease,
          failureMessage: executionFailureMessage ?? "The publish attempt did not finish.",
        });
      }
      executingRef.current = false;
      setIsExecuting(false);
    }
  }, [user, toast, canCreatePost, joinPendingSubmission, completePendingPostInsert, reconcilePendingSubmission, currentWorkflowId]);

  const createExecution = useCallback(async (
    workflowId: string,
    status: "pending" | "running" | "completed" | "failed",
    summary?: Json,
    errorMessage?: string
  ) => {
    if (!user || !workflowId) return null;
    try {
      const { data, error } = await supabase
        .from("workflow_executions")
        .insert({
          workflow_id: workflowId,
          user_id: user.id,
          status,
          started_at: new Date().toISOString(),
          completed_at: status === "completed" || status === "failed" ? new Date().toISOString() : null,
          execution_summary: summary || {},
          error_message: errorMessage || null,
        })
        .select("id")
        .single();
      if (error) throw error;
      return data.id;
    } catch (error) {
      console.error("Create execution error:", error);
      return null;
    }
  }, [user]);

  return {
    isSaving,
    isLoading,
    isExecuting,
    currentWorkflowId,
    saveWorkflow,
    getLastSaveFailure,
    loadWorkflow,
    commitLoadedWorkflowId,
    invalidateSaveSession,
    cancelPendingLoad,
    listWorkflows,
    executeWorkflow,
    createExecution,
    createNewWorkflow,
    getUnsavedDraftScope,
    restoreUnsavedDraftScope,
    setCurrentWorkflowId: selectWorkflowId,
  };
}
