/**
 * Deferred completion for Meta containers that outlast the edge worker.
 *
 * An Instagram reel or Threads media can take Meta minutes to process. Waiting
 * inline once got the worker killed mid-wait with nothing recorded, leaving the
 * post `processing` forever. Now a handler waits only while the worker has time;
 * a container still processing is recorded as a `pending` platform_posts row
 * carrying `response_data.deferred`. A new single-image Threads container is
 * checkpointed immediately, then gets one bounded inline observation under an
 * exclusive database lease when budget remains. The reconcile-deferred-publishes
 * cron resumes waiting, clipped or interrupted work once a minute until Meta
 * finishes, fails, or the deadline passes.
 *
 * Spec: docs/superpowers/specs/2026-10-29-hardening-followups-design.md, Part B2.
 */

import { z } from "npm:zod@3.23.8";
import { CHECK_ONCE_DEADLINE } from "../_shared/metaContainerStatus.ts";
import { type StoryRef, readUnrecordedStory, UNRECORDED_STORY_KEY } from "./instagramStory.ts";

export type DeferredKind = "ig_reel" | "ig_business_reel" | "ig_carousel" | "threads" | "threads_carousel";
export type ThreadsMediaType = "IMAGE" | "VIDEO" | "TEXT";

/** How long a deferred container may keep processing before it is given up. */
export const DEFERRAL_GIVE_UP_MS = 30 * 60 * 1000;
/** Meta suggests checking a container about once a minute. */
export const DEFERRAL_RECHECK_MS = 60 * 1000;
/** Time a first run may spend waiting for containers; the rest is for publishing. */
export const FIRST_RUN_POLL_BUDGET_MS = 35 * 1000;

export const DeferralSchema = z.object({
  kind: z.enum(["ig_reel", "ig_business_reel", "ig_carousel", "threads", "threads_carousel"]),
  container_id: z.string().min(1),
  /** Legacy Threads rows omit this and remain videos; new image checkpoints always carry IMAGE. */
  media_type: z.enum(["IMAGE", "VIDEO", "TEXT"]).optional(),
  /** The processing claim whose provider container this is; required by the image checkpoint RPC. */
  attempt_started_at: z.string().nullish(),
  /** One resume execution, compare-and-set against the reconciler's actual lease. */
  execution_id: z.string().nullish(),
  execution_claimed_until: z.string().nullish(),
  /** Written before the first image publish request; its presence forbids a blind second send. */
  publish_attempt_id: z.string().nullish(),
  publish_outcome: z.enum(["uncertain"]).optional(),
  /** Present only while a Threads carousel is waiting for its children, before creating its parent. */
  carousel_children: z.array(z.string().min(1)).min(1).max(10).optional(),
  attempts: z.number().int().nonnegative(),
  first_deferred_at: z.string(),
  give_up_at: z.string(),
  next_check_at: z.string(),
  claimed_until: z.string().nullish(),
  /** Set by a resumed run just before a published reel's first comment, comment setting and story share. */
  followups_started_at: z.string().nullish(),
  /** Whether the deferred Instagram Reel container actually carried a cover image. */
  carried_cover: z.boolean().optional(),
  /** Confirmed terminal provider error persisted before a 503 Story-recovery retry so later give-up preserves it. */
  terminal_error_message: z.string().optional(),
});

export type Deferral = z.infer<typeof DeferralSchema>;

/** Thrown by a handler whose container is still processing when its time is up. */
export class ContainerStillProcessing extends Error {
  /**
   * A story that is live but whose row could not be written. It travels on the pending row so
   * the resumed (or abandoned) run can write it, instead of the story being lost with the throw.
   */
  unrecordedStory: StoryRef | null = null;
  carouselChildren?: string[];
  carriedCover?: boolean;

  constructor(readonly kind: DeferredKind, readonly containerId: string) {
    super(`Meta is still processing container ${containerId}`);
    this.name = "ContainerStillProcessing";
  }
}

/** What a resumed run needs: the pending row to settle and the container to finish. */
export interface ResumeContext {
  platformPostId: string;
  deferral: Deferral;
  /** Persist the parent before publishing it so another run never recreates a published carousel. */
  checkpointContainer?: (deferral: Deferral) => Promise<void>;
  /** A live story the first run could not record; the resumed run records it. */
  unrecordedStory?: StoryRef | null;
  /**
   * Marks the pending row before the follow-ups run, only if no other run marked it first:
   * `claimed: false` means another run holds them.
   */
  markFollowUpsStarted?: () => Promise<FollowUpMark>;
  /** Persist the image publish attempt before any provider write. */
  markPublishStarted?: () => Promise<FollowUpMark>;
  /** A first-request image execution uses one observation bounded by its account/worker cutoff. */
  inline?: boolean;
  /** Releases only a matching marker when no provider publish callback was entered. */
  releasePublishUnsent?: () => Promise<boolean>;
  /** New image rows fence credential refreshes to the account version used at creation. */
  accountUpdatedAt?: string | null;
}

export type FollowUpMark = { claimed: boolean } | { error: string };

/** The row's response data with its deferral marked: the follow-ups started at `now`. */
export function withFollowUpsStarted(responseData: unknown, now: Date): Record<string, unknown> {
  const data = (responseData as Record<string, unknown> | null) ?? {};
  const deferred = (data.deferred as Record<string, unknown> | undefined) ?? {};
  return { ...data, deferred: { ...deferred, followups_started_at: now.toISOString() } };
}

/**
 * Whether this run may post a published reel's first comment, comment setting and story share.
 * A first run always may. A resumed run may only if no earlier run started them and the row is
 * marked first: a run stopped after them, before settling, would otherwise repeat them.
 */
export async function claimFollowUps(resume: ResumeContext | null | undefined): Promise<boolean> {
  if (!resume) return true;
  if (resume.deferral.followups_started_at) return false;
  if (!resume.markFollowUpsStarted) return true;
  let outcome: FollowUpMark;
  try {
    outcome = await resume.markFollowUpsStarted();
  } catch (thrown) {
    // The reel is live: a failed mark must never fail it, only skip what cannot run once.
    outcome = { error: thrown instanceof Error ? thrown.message : String(thrown) };
  }
  if ("error" in outcome) console.error(`[instagram] could not mark the follow-ups, so they are skipped: ${outcome.error}`);
  return "claimed" in outcome && outcome.claimed;
}

/**
 * What a handler needs to know about deferral: the run it is resuming, if any, and
 * when its waiting must stop. NO_DEFERRAL waits as long as the poller allows.
 */
export interface PublishTiming {
  resume: ResumeContext | null;
  deadlineMs: number;
  /** Worker-based cutoff for bounded create retries; distinct from the account's polling deadline. */
  createDeadlineMs?: number;
  /** When this request began; bounds a container the run creates itself (see ownContainerDeadline). */
  startedAtMs?: number;
}

export const NO_DEFERRAL: PublishTiming = { resume: null, deadlineMs: Number.POSITIVE_INFINITY };

export function newDeferral(
  kind: DeferredKind,
  containerId: string,
  now: Date,
  identity: { mediaType?: ThreadsMediaType; attemptStartedAt?: string } = {},
): Deferral {
  return {
    kind,
    container_id: containerId,
    ...(identity.mediaType ? { media_type: identity.mediaType } : {}),
    ...(identity.attemptStartedAt ? { attempt_started_at: identity.attemptStartedAt } : {}),
    attempts: 0,
    first_deferred_at: now.toISOString(),
    give_up_at: new Date(now.getTime() + DEFERRAL_GIVE_UP_MS).toISOString(),
    next_check_at: new Date(now.getTime() + DEFERRAL_RECHECK_MS).toISOString(),
  };
}

/** The deferral after one more check that found the container still processing. */
export function nextDeferral(deferral: Deferral, now: Date): Deferral {
  return {
    ...deferral,
    attempts: deferral.attempts + 1,
    next_check_at: new Date(now.getTime() + DEFERRAL_RECHECK_MS).toISOString(),
    claimed_until: null,
    ...(deferral.media_type === "IMAGE" ? { execution_id: null, execution_claimed_until: null } : {}),
  };
}

export function threadsMediaType(deferral: Deferral): ThreadsMediaType {
  return deferral.media_type ?? "VIDEO";
}

export function hasUnresolvedThreadsPublish(deferral: Deferral): boolean {
  return deferral.kind === "threads" && deferral.media_type === "IMAGE" && typeof deferral.publish_attempt_id === "string";
}

export function withUnresolvedThreadsPublish(deferral: Deferral): Deferral {
  return hasUnresolvedThreadsPublish(deferral) ? { ...deferral, publish_outcome: "uncertain" } : deferral;
}

export function isPastGiveUp(deferral: Deferral, now: Date): boolean {
  return now.getTime() >= Date.parse(deferral.give_up_at);
}

export function giveUpMessage(kind: DeferredKind): string {
  if (kind === "threads_carousel") return "Threads did not finish processing the carousel within 30 minutes. Safe to retry.";
  if (kind === "threads") return "Threads did not finish processing the video within 30 minutes. Safe to retry.";
  const media = kind === "ig_carousel" ? "carousel" : "video";
  return `Instagram did not finish processing the ${media} within 30 minutes. Safe to retry.`;
}

/** Attaches a confirmed terminal failure message to a pending row's deferral payload. */
export function withTerminalErrorMessage(
  responseData: unknown,
  errorMessage: string,
): Record<string, unknown> {
  const data = responseData && typeof responseData === "object" ? responseData as Record<string, unknown> : {};
  const deferred = data.deferred && typeof data.deferred === "object" ? data.deferred as Record<string, unknown> : {};
  return { ...data, deferred: { ...deferred, terminal_error_message: errorMessage } };
}

export function deferralGiveUpMessage(deferral: Deferral): string {
  if (hasUnresolvedThreadsPublish(deferral)) {
    return "Threads publish outcome could not be confirmed within 30 minutes. Manual reconciliation is required; automatic retry is disabled.";
  }
  if (deferral.terminal_error_message) {
    return deferral.terminal_error_message;
  }
  if (deferral.kind === "threads" && deferral.media_type === "IMAGE") {
    return "Threads did not finish processing the image within 30 minutes. Safe to retry.";
  }
  return giveUpMessage(deferral.kind);
}

/** Why a resumed run settles its row failed without asking Meta again, or null to go on. */
export function abandonReason(deferral: Deferral, postStatus: string | null, now: Date): string | null {
  if (isPastGiveUp(deferral, now)) return deferralGiveUpMessage(deferral);
  if (postStatus !== "processing") {
    if (hasUnresolvedThreadsPublish(deferral)) {
      return "The post changed after a Threads publish attempt. Manual reconciliation is required; automatic retry is disabled.";
    }
    return "The post was changed while the media was processing. Safe to retry.";
  }
  return null;
}

/**
 * The deadline a poller checks against. A resumed run checks once and stops (Meta
 * is asked again next minute); a first run waits while the worker has time.
 */
export function pollDeadline(startedAtMs: number, resumed: boolean): number {
  return resumed ? CHECK_ONCE_DEADLINE : startedAtMs + FIRST_RUN_POLL_BUDGET_MS;
}

/**
 * The deadline for a container this run both creates and finishes (the "Also share to Story"
 * mirror). The run's own deadline is CHECK_ONCE_DEADLINE on a resumed run, which is right for
 * the deferred reel (Meta is asked again next minute) but would check a container created a
 * moment ago exactly once and drop it. Nothing re-checks that container later, so it gets the
 * deadline a first run would have: the poll budget counted from when THIS request began, not
 * from now, so the wait plus the publish after it still fit inside the worker.
 */
export function ownContainerDeadline(runDeadlineMs: number, requestStartedAtMs: number): number {
  return runDeadlineMs === CHECK_ONCE_DEADLINE ? requestStartedAtMs + FIRST_RUN_POLL_BUDGET_MS : runDeadlineMs;
}

/**
 * How long one edge worker lives: `workerTimeoutMs` in the server-only `functions/main/index.ts`
 * (150 s since 2026-10-30, Supabase's default; it was 60 s). The runtime reuses a worker for
 * several requests inside that one lifetime, so a request can start on a worker that has
 * already used part of it. Keep this in step with the server.
 */
export const WORKER_LIFETIME_MS = 150 * 1000;
/**
 * Kept at the end of a worker's life for what follows a publish: the permalink, first comment,
 * comment setting, story mirror and recording the outcome.
 */
export const FOLLOW_UP_RESERVE_MS = 30 * 1000;
/** Kept after a deferrable wait for the publish (up to 30 s), its 5 s check and the follow-ups. */
export const PUBLISH_RESERVE_MS = 65 * 1000;

/** Kept at the very end of a worker's life for recording the outcome (the row write, the roll-up). */
export const RECORD_RESERVE_MS = 5 * 1000;
/** The longest one best-effort request after a publish may wait. */
export const FOLLOW_UP_REQUEST_MS = 8 * 1000;

/**
 * The timeout for one best-effort request after a publish (permalink, first comment, comment
 * setting, story mirror): what is left before the record reserve, at most FOLLOW_UP_REQUEST_MS.
 * 0 means there is no time for it, so it is skipped and the live post is still recorded.
 */
export function followUpTimeoutMs(workerStartedAtMs: number, nowMs: number): number {
  const left = workerStartedAtMs + WORKER_LIFETIME_MS - RECORD_RESERVE_MS - nowMs;
  return left >= 1000 ? Math.min(FOLLOW_UP_REQUEST_MS, left) : 0;
}

/** When a publish, and the check that settles it, must be over on this worker. */
export function workerPublishDeadline(workerStartedAtMs: number): number {
  return workerStartedAtMs + WORKER_LIFETIME_MS - FOLLOW_UP_RESERVE_MS;
}

/**
 * The deadline for a container the reconciler can finish later: the run's own deadline, cut
 * so the publish and recording after it still fit in what is left of the worker. Deferring
 * early is safe; a worker stopped mid-wait loses the container, and the stale sweeper later
 * fails the post as interrupted. A resumed run (check once) and a run nobody can resume (no
 * deadline) are left as they are.
 */
export function deferrableDeadline(deadlineMs: number, workerStartedAtMs: number): number {
  if (deadlineMs === CHECK_ONCE_DEADLINE || !Number.isFinite(deadlineMs)) return deadlineMs;
  return Math.min(deadlineMs, workerStartedAtMs + WORKER_LIFETIME_MS - PUBLISH_RESERVE_MS);
}

/**
 * A warm worker isolate reused past WORKER_LIFETIME_MS has already outlived its
 * module-load timestamp; anchor interactive runs to the current invocation instead
 * of letting an expired isolate timestamp zero out the create and poll budgets.
 */
export function interactiveWorkerStartMs(
  workerStartedAtMs: number,
  nowMs: number,
  requestStartedAtMs?: number,
): number {
  if (nowMs - workerStartedAtMs >= WORKER_LIFETIME_MS) {
    return requestStartedAtMs ?? nowMs;
  }
  return workerStartedAtMs;
}

/**
 * The timing one account publishes with. Accounts publish one after another, so a single poll
 * budget counted from the request start is spent by the earlier ones: on 2026-11-06 an Instagram
 * feed image created after Threads, Pinterest and a story was failed before Meta was asked once.
 * Each account's first-run budget therefore starts when that account does. It is cut by the
 * publish reserve whatever the media, because every wait is followed by a publish and its record:
 * a deferrable wait hands its container to the reconciler at that bound, and any other wait fails
 * retryably before publishing, so nothing is published that cannot be recorded. A resumed run
 * (check once) and a run with no deadline keep theirs.
 */
export function accountTiming(timing: PublishTiming, accountStartedAtMs: number, workerStartedAtMs: number): PublishTiming {
  if (timing.resume || !Number.isFinite(timing.deadlineMs)) return timing;
  const workerStartMs = interactiveWorkerStartMs(workerStartedAtMs, accountStartedAtMs, timing.startedAtMs);
  return {
    ...timing,
    deadlineMs: deferrableDeadline(pollDeadline(accountStartedAtMs, false), workerStartMs),
    createDeadlineMs: workerStartMs + WORKER_LIFETIME_MS - RECORD_RESERVE_MS,
  };
}

/**
 * Whether this worker is too old to start a run whose caller retries on its own: the
 * reconciler's resume (it calls again next minute) and the scheduler's run (the post stays
 * `scheduled` and is picked up on the next tick). Such a run is refused before it reads or
 * claims anything, so a fresh worker does all of it. Any other caller (the web app, n8n, MCP,
 * TikTok review) does not retry a refusal, so its run starts and is bounded by the deadlines
 * above instead: a reel defers, and nothing else is published that cannot be recorded.
 */
export function refuseOnSpentWorker(
  run: { resume: boolean; scheduled: boolean },
  workerStartedAtMs: number,
  nowMs: number,
): boolean {
  if (!run.resume && !run.scheduled) return false;
  return workerStartedAtMs + WORKER_LIFETIME_MS - nowMs < PUBLISH_RESERVE_MS;
}

/** How long past `give_up_at` an abandon may keep retrying a story it could not record. */
export const STORY_RECOVERY_GRACE_MS = 10 * 60 * 1000;

/**
 * Whether an abandon that keeps failing to record its carried story must give up on that too.
 * Until then it answers 503 and the reconciler retries; after it the reel is settled anyway, so
 * a story write that never succeeds cannot hold the post in `processing` forever.
 */
export function storyRecoveryExhausted(deferral: Deferral, now: Date): boolean {
  return now.getTime() >= Date.parse(deferral.give_up_at) + STORY_RECOVERY_GRACE_MS;
}

/**
 * What one container wait may do. EVERY wait has a deadline (`PublishTiming.deadlineMs`), so
 * no poll can outlast the worker; `deferKind` says whether the container can be finished
 * later. A deferrable one that runs out of time is handed to the reconciler; any other one
 * ends in a plain "safe to retry" error.
 */
export interface ContainerWait {
  deadlineMs: number;
  deferKind?: DeferredKind;
}

/** What a wait throws when time or attempts ran out with the container still processing. */
export function unfinishedError(wait: ContainerWait, containerId: string, platform: "Instagram" | "Threads"): Error {
  // An infinite deadline (NO_DEFERRAL) has nobody to finish the container later.
  if (wait.deferKind && Number.isFinite(wait.deadlineMs)) return new ContainerStillProcessing(wait.deferKind, containerId);
  return new Error(`${platform} did not finish processing the media in time. Safe to retry.`);
}

const FINISHED_BUFFER_MS = 3000;

/**
 * Instagram's backend needs a moment after FINISHED before media_publish works. The pause
 * counts against the deadline like any other time: it is cut to what is left, and is nothing
 * once the deadline has passed (publishing retries cover a container that is not quite ready).
 * A resumed run has a worker of its own, so it keeps the whole pause.
 */
export function bufferAfterFinishedMs(deadlineMs: number, nowMs: number): number {
  if (deadlineMs === CHECK_ONCE_DEADLINE || !Number.isFinite(deadlineMs)) return FINISHED_BUFFER_MS;
  return Math.max(0, Math.min(FINISHED_BUFFER_MS, deadlineMs - nowMs));
}

/** Reads the deferral off a pending row, or null if the row carries none. */
export function readDeferral(responseData: unknown): Deferral | null {
  const parsed = DeferralSchema.safeParse((responseData as { deferred?: unknown } | null)?.deferred);
  return parsed.success ? parsed.data : null;
}

/**
 * Reads the raw `unrecorded_story.id` string directly from response_data JSON
 * so CAS predicates match even a legacy/malformed record missing `url`.
 */
export function rawUnrecordedStoryId(responseData: unknown): string | null {
  if (!responseData || typeof responseData !== "object") return null;
  const rawStory = (responseData as Record<string, unknown>)[UNRECORDED_STORY_KEY];
  if (!rawStory || typeof rawStory !== "object") return null;
  const id = (rawStory as Record<string, unknown>).id;
  return typeof id === "string" ? id : null;
}

/**
 * Applies path-level optimistic CAS predicates for all six mutable `deferred` fields
 * plus `unrecorded_story.id` onto a pending `platform_posts` update query.
 */
export function applyDeferredRowCasFilters<
  T extends { eq(column: string, value: string): T; is(column: string, value: null): T },
>(
  query: T,
  responseData: unknown,
  deferred: Record<string, unknown> | undefined,
): T {
  const guardedColumns: Array<[string, string | null]> = [
    ["response_data->deferred->>container_id", typeof deferred?.container_id === "string" ? deferred.container_id : null],
    ["response_data->deferred->>claimed_until", typeof deferred?.claimed_until === "string" ? deferred.claimed_until : null],
    ["response_data->deferred->>next_check_at", typeof deferred?.next_check_at === "string" ? deferred.next_check_at : null],
    ["response_data->deferred->>attempts", typeof deferred?.attempts === "number" ? String(deferred.attempts) : null],
    ["response_data->deferred->>followups_started_at", typeof deferred?.followups_started_at === "string" ? deferred.followups_started_at : null],
    ["response_data->deferred->>terminal_error_message", typeof deferred?.terminal_error_message === "string" ? deferred.terminal_error_message : null],
    ["response_data->unrecorded_story->>id", rawUnrecordedStoryId(responseData)],
  ];
  let current = query;
  for (const [column, expected] of guardedColumns) {
    current = expected === null ? current.is(column, null) : current.eq(column, expected);
  }
  return current;
}

/**
 * Verifies that a re-read `platform_posts` row is still pending and owned by `execution`
 * (matching container, lease timestamp, and attempt counter).
 */
export function readOwnedDeferredRow(
  latestRow: { status?: unknown; response_data?: unknown } | null | undefined,
  execution: Deferral,
): { freshResponseData: Record<string, unknown>; freshDeferral: Deferral } | null {
  if (latestRow?.status !== "pending") return null;
  const freshResponseData = latestRow.response_data && typeof latestRow.response_data === "object"
    ? latestRow.response_data as Record<string, unknown>
    : null;
  const freshDeferral = readDeferral(freshResponseData);
  if (!freshResponseData || !freshDeferral) return null;
  if (
    freshDeferral.container_id !== execution.container_id ||
    (freshDeferral.claimed_until ?? null) !== (execution.claimed_until ?? null) ||
    freshDeferral.attempts !== execution.attempts
  ) {
    return null;
  }
  return { freshResponseData, freshDeferral };
}

type WriteResult = PromiseLike<{ data?: unknown; error: { message: string } | null }>;

type MaybeSingleRow = PromiseLike<{
  data: { status?: unknown; response_data?: unknown } | null;
  error: { message: string } | null;
}>;

interface PlatformPostSelect {
  eq(column: string, value: string): {
    maybeSingle(): MaybeSingleRow;
  };
}

interface PlatformPostUpdate extends PromiseLike<{ data: Array<{ id: string }> | null; error: { message: string } | null }> {
  eq(column: string, value: string): PlatformPostUpdate;
  is(column: string, value: null): PlatformPostUpdate;
  select(columns: string): PlatformPostUpdate;
}

/** The platform_posts reads and writes recordStillProcessing makes, and nothing more. */
interface PlatformPostsWriter {
  /** record_deferred_platform_post: inserts the pending row only for an account of the post's owner. */
  rpc(
    fn: "record_deferred_platform_post",
    args: { p_post_id: string; p_social_account_id: string; p_response_data: Record<string, unknown> },
  ): WriteResult;
  from(table: "platform_posts"): {
    select(columns: string): PlatformPostSelect;
    // Both paths fence on pending state and execution/row ownership and return affected row IDs.
    update(values: Record<string, unknown>): PlatformPostUpdate;
  };
}

type Settle = (supabase: unknown, args: {
  platformPostId: string | null;
  postId: string;
  socialAccountId: string | null;
  platform: string | null;
  status: "success" | "failed";
  errorMessage?: string | null;
  responseData?: Record<string, unknown>;
}) => Promise<{ id: string | null; error: string | null }>;

interface RecordStillProcessingArgs {
  postId: string;
  account: { id: string; platform: string; platform_username?: string | null; account_metadata?: unknown };
  signal: ContainerStillProcessing;
  resume: ResumeContext | null;
  resumeResponseData: Record<string, unknown> | null;
}

type RecordStillProcessingResult = { gaveUp: boolean; error: string | null; platformPostId?: string | null };

async function giveUpLegacyDeferredRow(
  db: PlatformPostsWriter,
  supabase: unknown,
  settle: Settle,
  args: RecordStillProcessingArgs,
): Promise<RecordStillProcessingResult> {
  const resume = args.resume!;
  if (readUnrecordedStory(args.resumeResponseData)) {
    return { gaveUp: true, error: "carried live story must be recovered before giving up" };
  }
  const { data: latestRow, error: readError } = await db
    .from("platform_posts")
    .select("status, response_data")
    .eq("id", resume.platformPostId)
    .maybeSingle();
  if (readError) {
    console.warn(`[deferredPublish] could not inspect live row ${resume.platformPostId} before giving up: ${readError.message}`);
    return { gaveUp: false, error: readError.message };
  }
  const owned = readOwnedDeferredRow(latestRow, resume.deferral);
  if (!owned) {
    return { gaveUp: false, error: null };
  }
  if (readUnrecordedStory(owned.freshResponseData)) {
    return { gaveUp: true, error: "carried live story must be recovered before giving up" };
  }
  const deferred = withUnresolvedThreadsPublish(owned.freshDeferral);
  const settled = await settle(supabase, {
    platformPostId: resume.platformPostId,
    postId: args.postId,
    socialAccountId: args.account.id,
    platform: args.account.platform,
    status: "failed",
    errorMessage: deferralGiveUpMessage(deferred),
  });
  return { gaveUp: true, error: settled.error };
}

async function rescheduleLegacyDeferredRow(
  db: PlatformPostsWriter,
  args: RecordStillProcessingArgs,
  now: Date,
): Promise<RecordStillProcessingResult> {
  const resume = args.resume!;
  const execution = resume.deferral;
  const initialCarriedStoryId = resume.unrecordedStory?.id ?? null;
  const remainingStoryId = args.resumeResponseData
    ? (readUnrecordedStory(args.resumeResponseData)?.id ?? null)
    : initialCarriedStoryId;
  const recordedCarriedStoryId = initialCarriedStoryId && remainingStoryId !== initialCarriedStoryId
    ? initialCarriedStoryId
    : null;

  const MAX_ATTEMPTS = 3;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { data: latestRow, error: readError } = await db
      .from("platform_posts")
      .select("status, response_data")
      .eq("id", resume.platformPostId)
      .maybeSingle();
    if (readError) {
      console.warn(`[deferredPublish] could not re-read pending row ${resume.platformPostId} before rescheduling: ${readError.message}`);
      return { gaveUp: false, error: readError.message };
    }
    const owned = readOwnedDeferredRow(latestRow, execution);
    if (!owned) {
      return { gaveUp: false, error: null };
    }

    const { freshResponseData, freshDeferral } = owned;
    const nextResponseBase = recordedCarriedStoryId && rawUnrecordedStoryId(freshResponseData) === recordedCarriedStoryId
      ? (() => {
        const { [UNRECORDED_STORY_KEY]: _dropped, ...rest } = freshResponseData;
        return rest;
      })()
      : freshResponseData;
    const deferred = withUnresolvedThreadsPublish(nextDeferral(freshDeferral, now));

    const updateQuery = applyDeferredRowCasFilters(
      db.from("platform_posts")
        .update({ response_data: { ...nextResponseBase, deferred } })
        .eq("id", resume.platformPostId)
        .eq("status", "pending"),
      freshResponseData,
      freshDeferral as unknown as Record<string, unknown>,
    );
    const { data, error } = await updateQuery.select("id");
    if (error) {
      return { gaveUp: false, error: error.message };
    }
    if ((data ?? []).length === 1) {
      return { gaveUp: false, error: null };
    }
  }
  return { gaveUp: false, error: "Deferred reschedule ownership changed or conflicted" };
}

async function rescheduleImageDeferredRow(
  db: PlatformPostsWriter,
  args: RecordStillProcessingArgs,
  now: Date,
): Promise<RecordStillProcessingResult> {
  const execution = args.resume!.deferral;
  if (!execution.execution_id || !execution.execution_claimed_until) {
    return { gaveUp: false, error: "Missing Threads image execution ownership" };
  }
  const deferred = withUnresolvedThreadsPublish(nextDeferral(execution, now));
  const { data, error } = await db
    .from("platform_posts")
    .update({ response_data: { ...(args.resumeResponseData ?? {}), deferred } })
    .eq("id", args.resume!.platformPostId)
    .eq("status", "pending")
    .eq("response_data->deferred->>execution_id", execution.execution_id)
    .eq("response_data->deferred->>claimed_until", execution.execution_claimed_until)
    .eq("response_data->deferred->>execution_claimed_until", execution.execution_claimed_until)
    .eq("response_data->deferred->>container_id", execution.container_id)
    .select("id");
  if (!error && (data ?? []).length !== 1) {
    return { gaveUp: false, error: "Threads image execution ownership changed" };
  }
  return { gaveUp: false, error: error?.message ?? null };
}

/**
 * A container Meta is still processing when the handler's time is up. A first run
 * records a pending row for reconcile-deferred-publishes; a resumed run moves the
 * next check out a minute, or gives the account up once the deadline has passed.
 */
export async function recordStillProcessing(
  supabase: unknown,
  settle: Settle,
  args: RecordStillProcessingArgs,
  now = new Date(),
): Promise<RecordStillProcessingResult> {
  const db = supabase as PlatformPostsWriter;
  if (!args.resume) {
    // Through SQL, not a bare insert: the function refuses an account that does not belong
    // to the post's owner, so the pairing never depends on this caller having checked it.
    // The platform is taken from the account row there.
    const { data, error } = await db.rpc("record_deferred_platform_post", {
      p_post_id: args.postId,
      p_social_account_id: args.account.id,
      p_response_data: {
        deferred: {
          ...newDeferral(args.signal.kind, args.signal.containerId, now),
          ...(args.signal.carouselChildren ? { carousel_children: args.signal.carouselChildren } : {}),
          ...(args.signal.carriedCover !== undefined ? { carried_cover: args.signal.carriedCover } : {}),
        },
        account_username: args.account.platform_username,
        account_metadata: args.account.account_metadata,
        ...(args.signal.unrecordedStory ? { [UNRECORDED_STORY_KEY]: args.signal.unrecordedStory } : {}),
      },
    });
    return {
      gaveUp: false,
      error: error?.message ?? null,
      ...(typeof data === "string" ? { platformPostId: data } : {}),
    };
  }

  const isImage = args.resume.deferral.media_type === "IMAGE";
  if (isPastGiveUp(args.resume.deferral, now)) {
    if (!isImage) {
      return await giveUpLegacyDeferredRow(db, supabase, settle, args);
    }
    if (readUnrecordedStory(args.resumeResponseData)) {
      return { gaveUp: true, error: "carried live story must be recovered before giving up" };
    }
    const deferred = withUnresolvedThreadsPublish(args.resume.deferral);
    const settled = await settle(supabase, {
      platformPostId: args.resume.platformPostId,
      postId: args.postId,
      socialAccountId: args.account.id,
      platform: args.account.platform,
      status: "failed",
      errorMessage: deferralGiveUpMessage(deferred),
      responseData: { ...(args.resumeResponseData ?? {}), deferred },
    });
    return { gaveUp: true, error: settled.error };
  }

  return isImage
    ? await rescheduleImageDeferredRow(db, args, now)
    : await rescheduleLegacyDeferredRow(db, args, now);
}
