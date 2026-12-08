/**
 * The retry state of a terminal notification nobody else will deliver.
 *
 * A pre-enrollment post that settled before it could prove its complete result
 * set has no managed recovery path: no final notification intent, no enrolled
 * legacy candidate, and no notification marker. Its platform_posts row keeps
 * the retry state, so process-post can record a withheld notification and
 * reconcile-deferred-publishes can find it again on a later pass.
 *
 * The state lives on the platform_posts row, never on posts.metadata: the
 * internal metadata normalizer strips a fixed set of keys, and an unknown key
 * would silently disappear on the next write.
 */

/** The key the retry state is stored under in platform_posts.response_data. */
export const CANDIDATE_LESS_RETRY_KEY = "candidate_less_notification_retry";

/** How long the reconciler waits before it looks at a withheld notification again. */
export const CANDIDATE_LESS_RETRY_CHECK_INTERVAL_MS = 60_000;

/** How long a withheld notification keeps being retried before it is given up on. */
export const CANDIDATE_LESS_RETRY_GIVE_UP_MS = 30 * 60_000;

/** The retry state of one withheld terminal notification. */
export interface CandidateLessNotificationRetry {
  /** When the notification was first withheld. */
  first_withheld_at: string;
  /** When the retries stop and the notification is given up on. */
  give_up_at: string;
  /** When the next pass may look at it. */
  next_check_at: string;
  /** The lease a reconciler pass holds on it, or null when it is free. */
  claimed_until: string | null;
  /** How many times the notification was withheld. */
  attempts: number;
}

/** Reads the stored retry state, or null when the row carries none. */
export function readCandidateLessNotificationRetry(responseData: unknown): CandidateLessNotificationRetry | null {
  const raw = (responseData as { [CANDIDATE_LESS_RETRY_KEY]?: unknown } | null | undefined)?.[CANDIDATE_LESS_RETRY_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const attempts = typeof record.attempts === "number" && Number.isFinite(record.attempts) ? record.attempts : 0;
  return {
    first_withheld_at: typeof record.first_withheld_at === "string" ? record.first_withheld_at : "",
    give_up_at: typeof record.give_up_at === "string" ? record.give_up_at : "",
    next_check_at: typeof record.next_check_at === "string" ? record.next_check_at : "",
    claimed_until: typeof record.claimed_until === "string" && record.claimed_until ? record.claimed_until : null,
    attempts,
  };
}

/**
 * Whether a stored retry state is due again: its check time has passed, its
 * lease is free or expired, and it has not passed the give-up bound.
 */
export function isCandidateLessNotificationRetryDue(
  retry: CandidateLessNotificationRetry,
  nowMs: number,
): boolean {
  const nextCheckAt = Date.parse(retry.next_check_at);
  if (!Number.isFinite(nextCheckAt) || nextCheckAt > nowMs) return false;
  const giveUpAt = Date.parse(retry.give_up_at);
  if (!Number.isFinite(giveUpAt) || giveUpAt <= nowMs) return false;
  if (retry.claimed_until) {
    const claimedUntil = Date.parse(retry.claimed_until);
    if (Number.isFinite(claimedUntil) && claimedUntil > nowMs) return false;
  }
  return true;
}

/**
 * Whether a post's notification already has a managed recovery path or was
 * already delivered for its current processing cycle.
 *
 * A managed intent or enrolled legacy candidate of the current attempt delivers
 * the notification itself, and a marker of this attempt means the post was
 * already told. Stale markers from earlier attempts do not block a new cycle.
 */
export function hasManagedNotificationRecovery(
  post: { processing_started_at?: string | null; metadata?: object | null },
): boolean {
  const metadata = (post.metadata ?? {}) as Record<string, unknown>;
  const attemptStartedAt = typeof post.processing_started_at === "string" && post.processing_started_at
    ? post.processing_started_at
    : null;
  const coversCurrentAttempt = (value: unknown): boolean => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const attempt = (value as Record<string, unknown>).attempt_started_at;
    if (typeof attempt !== "string" || !attempt || !attemptStartedAt) return true;
    return attempt === attemptStartedAt;
  };
  if (coversCurrentAttempt(metadata.final_notification_intent)) return true;
  if (coversCurrentAttempt(metadata.legacy_notification_candidate)) return true;
  const marker = metadata.final_notified_at;
  if (typeof marker === "string" && marker) {
    const notified = Date.parse(marker);
    const started = Date.parse(attemptStartedAt ?? "");
    // A marker of an earlier cycle does not cover this attempt; an unreadable
    // marker is treated as covering it, so a post is never notified twice.
    if (!Number.isFinite(notified) || !Number.isFinite(started) || notified >= started) return true;
  }
  return false;
}

/**
 * Whether a post still needs a notification this reconciler can deliver.
 *
 * A post with a managed intent or an enrolled legacy candidate has its own
 * recovery path, and a post whose notification marker already covers this
 * attempt has been told. Neither may be retried here.
 */
export function isCandidateLessNotificationPostEligible(
  post: { status?: string | null; processing_started_at?: string | null; metadata?: object | null },
): boolean {
  if (post.status !== "completed" && post.status !== "failed") return false;
  return !hasManagedNotificationRecovery(post);
}

/**
 * The next retry state of a withheld notification.
 *
 * The first withholding starts the clock and the give-up bound. Later
 * withholdings keep the first one, so the bound cannot be pushed away by a
 * run that keeps failing.
 */
export function nextCandidateLessNotificationRetry(
  previous: CandidateLessNotificationRetry | null,
  nowMs: number,
): CandidateLessNotificationRetry {
  const firstWithheldAt = previous?.first_withheld_at && Date.parse(previous.first_withheld_at) > 0
    ? previous.first_withheld_at
    : new Date(nowMs).toISOString();
  const giveUpAt = previous?.give_up_at && Date.parse(previous.give_up_at) > 0
    ? previous.give_up_at
    : new Date(Date.parse(firstWithheldAt) + CANDIDATE_LESS_RETRY_GIVE_UP_MS).toISOString();
  return {
    first_withheld_at: firstWithheldAt,
    give_up_at: giveUpAt,
    next_check_at: new Date(nowMs + CANDIDATE_LESS_RETRY_CHECK_INTERVAL_MS).toISOString(),
    claimed_until: null,
    attempts: (previous?.attempts ?? 0) + 1,
  };
}
