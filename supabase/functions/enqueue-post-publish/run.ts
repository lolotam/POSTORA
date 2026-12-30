import { z } from "npm:zod@3.23.8";
import { sanitizeErrorMessage } from "../_shared/errorSanitizer.ts";
import { quotaRefusalAnswer, readQuotaRefusal } from "../_shared/quotaRefusal.ts";
import { TIKTOK_DAILY_CAP_EXCEEDED } from "../_shared/postQuotaContract.ts";
import { readPostQuotaLockRefusal } from "../_shared/postProcessingClaim.ts";

const BodySchema = z.discriminatedUnion("mode", [
  z.object({ post_id: z.string().uuid(), mode: z.literal("retry_story"), result_id: z.string().uuid() }).strict(),
  z.object({ post_id: z.string().uuid(), mode: z.literal("publish_now") }).strict(),
  z.object({
    post_id: z.string().uuid(), mode: z.literal("retry"),
    account_ids: z.array(z.string().uuid()).min(1).max(50).optional(),
    replacement_media_ids: z.array(z.string().uuid()).min(1).max(50).optional(),
  }).strict(),
]);

export type RetryResult =
  | { status: "accepted"; requested_at: string; account_ids: string[]; platforms: string[] }
  | {
    status: "refused";
    reason:
      | "not_found"
      | "not_retryable"
      | "no_targets"
      | "invalid_media"
      | "tiktok_daily_cap";
    /** The quota of the refusal, when the database sent one. */
    quota?: Record<string, unknown> | null;
  };

export interface KickPayload {
  post_id: string;
  expected_publish_requested_at: string;
}

export interface KickFailure {
  status: number | null;
  error?: unknown;
}

/** Per-attempt reporter shared by registration and background failures. Logs at most once. */
export type KickFailureReporter = (failure: KickFailure) => Promise<void>;

export interface EnqueueDependencies {
  requestStoryRetry?(postId: string, resultId: string, userId: string): Promise<boolean>;
  /**
   * The durable request state owned by the server (pinned at insert by
   * trg_posts_pin_publish_requested_at). Only a pending, non-review,
   * non-retry row may reuse its stamp; terminal or scheduled rows keep the
   * original RPC and status decisions.
   */
  readPublishRequest?(postId: string, userId: string): Promise<{
    stamp: string;
    status: string;
    source: string | null;
    isRetry: boolean;
  } | null>;
  requestImmediatePublish(postId: string, userId: string): Promise<string | null>;
  requestPostRetry(postId: string, userId: string, accountIds?: string[], replacementMediaIds?: string[]): Promise<RetryResult>;
  readPostStatus(postId: string, userId: string, signal?: AbortSignal): Promise<string | null>;
  /** Resolves after registering bounded background work, not after publishing. */
  kick(payload: KickPayload, reportFailure: KickFailureReporter): Promise<void>;
  logRefusal(row: Record<string, unknown>): Promise<void>;
}

interface EnqueueResponse { status: number; body: Record<string, unknown> }

export function refusalRow(message: string, userId: string | null, metadata: Record<string, unknown> = {}) {
  return { level: "warn", category: "post", source: "enqueue-post-publish", message, user_id: userId, metadata };
}

async function refuse(
  deps: EnqueueDependencies,
  callerId: string,
  postId: string,
  reason: string,
  extra: Record<string, unknown> = {},
): Promise<EnqueueResponse> {
  await deps.logRefusal(refusalRow(reason, callerId, { post_id: postId, ...extra }));
  // Stable domain codes are the browser's contract; unexpected error text is sanitized below.
  return { status: reason === "not_found" ? 404 : 409, body: { error: reason, ...extra } };
}

/** Default of `sweep_stale_processing_posts`; a hint for operators, not a retry promise. */
export const STALE_PROCESSING_THRESHOLD_MINUTES = 20;
// Leave time to log inside the two-second degraded background budget.
const FAILED_KICK_STATUS_READ_TIMEOUT_MS = 1_000;

/**
 * Best-effort diagnostic read after a failed kick. Bounded and never throws:
 * a failed, rejected, missing or timed-out read answers `null`, never a raw
 * error and never a fabricated status.
 */
export async function readFailedKickPostStatus(
  deps: Pick<EnqueueDependencies, "readPostStatus">,
  postId: string,
  userId: string,
): Promise<string | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, FAILED_KICK_STATUS_READ_TIMEOUT_MS);
    });
    const status = await Promise.race([deps.readPostStatus(postId, userId, controller.signal), timeout]);
    return typeof status === "string" && status.length > 0 ? status : null;
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function accept(deps: EnqueueDependencies, callerId: string, postId: string, requestedAt: string): Promise<EnqueueResponse> {
  // One diagnostic per kick attempt: a registration failure and a later
  // background failure of the same kick share this claim, so only the first
  // reporter reads the post and writes the warning.
  let reported = false;
  const reportFailure: KickFailureReporter = async (failure) => {
    if (reported) return;
    reported = true;
    const postStatus = await readFailedKickPostStatus(deps, postId, callerId);
    await deps.logRefusal(refusalRow("publish_kick_failed", null, {
      post_id: postId,
      status: failure.status,
      post_status: postStatus,
      stale_processing_threshold_minutes: STALE_PROCESSING_THRESHOLD_MINUTES,
      ...("error" in failure ? { error: sanitizeErrorMessage(failure.error) } : {}),
    }));
  };
  try {
    await deps.kick({ post_id: postId, expected_publish_requested_at: requestedAt }, reportFailure);
  } catch (error) {
    // The durable request is already committed, so the request is not lost.
    // The scheduler re-selects the post while it is still `pending` or
    // `scheduled` — a kick that never reached process-post. A kick that failed
    // AFTER process-post claimed the post leaves it in `processing`, which the
    // scheduler no longer selects: that post waits for the stale-post sweeper.
    // This line says the kick failed; the post's own row says which case it was,
    // so the diagnostic read is the only way to tell them apart.
    await reportFailure({ status: null, error });
  }
  return { status: 202, body: { accepted: true, post_id: postId, status: "processing" } };
}

/**
 * The answer of the request for an immediate publish.
 *
 * A refusal of the quota contract is NOT an exception: the database refused on
 * purpose and said why, so the refusal is an answer the caller can act on.
 * Every other fault keeps throwing, so the route answers it as the 500 it is.
 */
type ImmediatePublishOutcome =
  | { kind: "stamp"; stamp: string | null }
  | {
    kind: "refused";
    code: "quota_exceeded" | "schedule_in_past" | "retry_pending" | "transition_not_allowed";
    /** The route-level code of the refusal. */
    errorCode: string;
    /**
     * The code of the contract, which names the window the database refused
     * on. It is what the browser reads: a caller that only reads the code can
     * tell a daily limit from a monthly one and from the TikTok cap of one
     * account.
     */
    contractCode: string;
    quota: unknown;
  };

async function requestImmediatePublish(
  deps: EnqueueDependencies,
  callerId: string,
  postId: string,
): Promise<ImmediatePublishOutcome> {
  try {
    const stamp = await deps.requestImmediatePublish(postId, callerId);
    return { kind: "stamp", stamp };
  } catch (error) {
    const refusal = readQuotaRefusal(error);
    if (!refusal) throw error;
    const answer = quotaRefusalAnswer(refusal);
    // A closed post is NOT a limit that was reached: it keeps its own code,
    // so a caller can tell "try again later" from "this post is closed".
    const code = answer.code === "SCHEDULED_AT_IN_PAST"
      ? "schedule_in_past"
      : answer.code === "POST_RETRY_PENDING"
      ? "retry_pending"
      : answer.code === "POST_TRANSITION_NOT_ALLOWED"
      ? "transition_not_allowed"
      : "quota_exceeded";
    return {
      kind: "refused",
      code,
      errorCode: answer.code,
      contractCode: refusal.code,
      quota: answer.quota,
    };
  }
}

async function enqueue(deps: EnqueueDependencies, callerId: string, body: z.infer<typeof BodySchema>): Promise<EnqueueResponse> {
  if (body.mode === "retry_story") {
    if (!deps.requestStoryRetry || !await deps.requestStoryRetry(body.post_id, body.result_id, callerId)) {
      return await refuse(deps, callerId, body.post_id, "not_retryable");
    }
    // The periodic background worker owns delivery. Never kick the primary publisher.
    return { status: 202, body: { accepted: true, post_id: body.post_id, status: "processing" } };
  }
  if (body.mode === "retry") {
    let retry: RetryResult;
    try {
      retry = await deps.requestPostRetry(body.post_id, callerId, body.account_ids, body.replacement_media_ids);
    } catch (error) {
      // The admission raised the structured lock exception: its own
      // transaction aborted whole, so the attempt is a temporary conflict the
      // caller may submit again, not an unknown outcome. One refusal log at
      // this boundary, then the typed conflict. Anything else keeps throwing
      // to run, which answers the 500 it has always answered.
      const lockRefusal = readPostQuotaLockRefusal(error);
      if (!lockRefusal) throw error;
      await deps.logRefusal(refusalRow("post_quota_lock_unavailable", callerId, {
        post_id: body.post_id,
        code: lockRefusal.code,
      }));
      return { status: 409, body: lockRefusal };
    }
    if (retry.status === "accepted") {
      return await accept(deps, callerId, body.post_id, retry.requested_at);
    }
    // The admission of a retry destination refused with the quota of the day
    // that is full. The browser shows the customer the limit it reached, so
    // the refusal travels with the quota object AND with the code that names
    // the window it refused on: a caller that only reads the code can tell a
    // TikTok cap from a daily or a monthly limit.
    if (retry.reason === "tiktok_daily_cap") {
      return await refuse(deps, callerId, body.post_id, "quota_exceeded", {
        code: TIKTOK_DAILY_CAP_EXCEEDED,
        quota: retry.quota ?? null,
      });
    }
    // The other reasons are not quota refusals: they name a state of the post
    // the caller can look at. They carry no code, so a caller that reads a
    // code keeps the handling it has for a fault it does not recognise.
    return await refuse(deps, callerId, body.post_id, retry.reason);
  }
  // An existing server stamp is the authoritative acceptance. Reusing it
  // makes concurrent or replayed "publish now" calls idempotent: every kick
  // carries the SAME expected stamp, so the processing claim can succeed once,
  // and the stamp is never moved. Posts that were never stamped (older pending
  // or scheduled rows) still take the original RPC path.
  const existing = deps.readPublishRequest
    ? await deps.readPublishRequest(body.post_id, callerId)
    : null;
  // Only a pending, already-accepted native post may reuse its stamp. A
  // completed/failed post, a TikTok review post, a replay-queued retry or a
  // scheduled row must keep the original RPC + status guards: an out-of-
  // contract kick there could publish a second video or override an explicit
  // decision.
  if (existing && existing.status === "pending" &&
      existing.source !== "tiktok_review" && !existing.isRetry) {
    return await accept(deps, callerId, body.post_id, existing.stamp);
  }
  const requestedAt = await requestImmediatePublish(deps, callerId, body.post_id);
  if (requestedAt.kind === "refused") {
    // The database refused the request, and it said why.
    //
    // A quota refusal is a refusal the customer can act on, and it carries
    // the quota object with it. A past schedule is a DIFFERENT fact, so it
    // gets its own reason: a caller that was told "quota exceeded" for a
    // time that had merely passed would look at the wrong limit
    // (Appendix A r4805463559).
    if (requestedAt.code === "quota_exceeded") {
      return await refuse(deps, callerId, body.post_id, "quota_exceeded", {
        code: requestedAt.contractCode,
        quota: requestedAt.quota,
      });
    }
    return await refuse(deps, callerId, body.post_id, requestedAt.errorCode, {
      code: requestedAt.errorCode,
    });
  }
  if (requestedAt.stamp !== null) return await accept(deps, callerId, body.post_id, requestedAt.stamp);
  const postStatus = await deps.readPostStatus(body.post_id, callerId);
  if (postStatus === "processing") {
    await deps.logRefusal(refusalRow("already_processing", callerId, { post_id: body.post_id }));
    return { status: 202, body: { accepted: true, post_id: body.post_id, status: "processing", already: true } };
  }
  return await refuse(deps, callerId, body.post_id, postStatus === null ? "not_found" : "not_publishable");
}

export async function run(deps: EnqueueDependencies, input: { callerId: string; body: unknown }): Promise<EnqueueResponse> {
  const parsed = BodySchema.safeParse(input.body);
  if (!parsed.success) {
    await deps.logRefusal(refusalRow("invalid_request", input.callerId));
    return { status: 400, body: { error: sanitizeErrorMessage("Invalid request") } };
  }
  try {
    return await enqueue(deps, input.callerId, parsed.data);
  } catch (error) {
    const message = sanitizeErrorMessage(error);
    await deps.logRefusal(refusalRow("enqueue_failed", input.callerId, { post_id: parsed.data.post_id, error: message }));
    return { status: 500, body: { error: message } };
  }
}
