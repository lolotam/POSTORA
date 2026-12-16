/**
 * The TikTok publish-attempt recovery pass.
 *
 * A worker that recorded a durable attempt (migrations 20261216120000 and
 * 20261216130000) and then died, or whose acknowledgement was lost, leaves a
 * pending platform_posts row that only authoritative evidence may close:
 *
 *   1. a saved, not-yet-applied webhook event for the publish id;
 *   2. the status endpoint answering PUBLISH_COMPLETE or FAILED.
 *
 * Everything else — a status error code, an invalid token, a timeout, a
 * malformed answer, a missing token, an exhausted budget — leaves the row
 * pending and only schedules the next check. Past the horizon the pass stops
 * polling, records that, alerts, and never invents a failure (D2c).
 *
 * TWO CLAIMS, ONE PASS. The polling claim hands out the rows a status query
 * may be spent on. The event claim hands out the rows the polling claim cannot
 * take — a row whose horizon has passed, a row whose token answered invalid, a
 * row whose account was re-bound — so the saved-event replay and the horizon
 * stay reachable WITHOUT a provider call. Without it, a late saved event could
 * never settle exactly the rows that need it most.
 *
 * AN AMBIGUOUS OR CONTRADICTING REPLAY IS REFUSED. Two owned rows carrying one
 * publish id, or a saved event that contradicts the stored winner, are not
 * resolved by polling: the row is left exactly as it is and the event stays
 * unapplied for an operator.
 *
 * The pass never calls process-post, never uploads and never calls video/init:
 * it is a settler, not a producer. Every write is lease-guarded by the SQL
 * (claim → compare-and-set on a LIVE lease), so a pass that lost its lease
 * writes nothing.
 *
 * Collaborators arrive as ports and nothing remote is imported here, so this
 * module and its suite run without an import map.
 *
 * Spec: docs/superpowers/plans/2026-12-16-tiktok-false-failure-durable-publish-id.md
 */

export type PublishStatusRead =
  | { kind: "pending" }
  | { kind: "complete"; providerPostId: string | null }
  | { kind: "failed"; reason: string }
  | { kind: "unavailable"; code: "TOKEN_INVALID" | "PROVIDER_UNAVAILABLE" };

/** One attempt the claim leased to this pass. */
export interface ClaimedAttempt {
  platformPostId: string;
  postId: string;
  socialAccountId: string;
  publishId: string;
  leaseToken: string;
  checks: number;
  /** The stored horizon, or null when the row carries none. */
  giveUpAt: string | null;
  /**
   * A row whose only remaining work is the saved-event replay and the horizon.
   * NO provider call is made for it (D2c).
   */
  eventOnly: boolean;
  /** The stored stop marker, or null while the polling is still open. */
  pollingStoppedAt: string | null;
}

/** What a bounded replay of the saved events answered. */
export type EventReplayResult =
  | "none"
  | "applied"
  | "already_terminal"
  | "unmatched"
  /** More than one owned row carries the publish id: nothing is guessed. */
  | "ambiguous"
  /** A saved event contradicts the stored winner: nothing is applied. */
  | "conflict";

export interface AccountForStatus {
  token: string | null;
  /** The public handle without its leading `@`. */
  handle: string;
}

export interface SettleInput {
  platformPostId: string;
  publishId: string;
  socialAccountId: string;
  status: "success" | "failed";
  providerPostId: string | null;
  providerPostUrl: string | null;
  errorMessage: string | null;
  /** The lease the claim holds; a pass that lost it settles nothing. */
  leaseToken: string;
}

export interface TikTokRecoveryPorts {
  claim(limit: number): Promise<ClaimedAttempt[]>;
  /** The rows whose only work is the saved-event replay and the horizon. */
  claimEventWork(limit: number): Promise<ClaimedAttempt[]>;
  /** Bounded replay of the saved events; independent of the polling cutoff. */
  replayEvents(publishId: string): Promise<EventReplayResult>;
  /** Whether the row is terminal right now. A failed read throws. */
  isTerminal(platformPostId: string): Promise<boolean>;
  readAccount(socialAccountId: string): Promise<AccountForStatus>;
  /** The shared per-token status-query budget (D6). */
  reserveStatusQuery(socialAccountId: string): Promise<boolean>;
  fetchStatus(token: string, publishId: string): Promise<PublishStatusRead>;
  settle(input: SettleInput): Promise<"settled" | "already_terminal" | "refused">;
  reschedule(input: {
    platformPostId: string;
    leaseToken: string;
    nextCheckAt: string;
    observation: string;
  }): Promise<boolean>;
  rescheduleEventCheck(input: {
    platformPostId: string;
    leaseToken: string;
    nextEventCheckAt: string;
    observation: string;
  }): Promise<boolean>;
  stopPolling(input: {
    platformPostId: string;
    leaseToken: string;
    observation: string;
  }): Promise<boolean>;
  /**
   * The fan-out a worker never closed (D7). It makes no provider call and
   * never republishes; the SQL refuses a cancelled, edited or replaced parent.
   */
  recoverFanout(input: { postId: string; platformPostId: string }): Promise<void>;
  log(
    level: "info" | "warn" | "error",
    message: string,
    metadata: Record<string, unknown>,
  ): Promise<void>;
  now(): number;
}

export interface TikTokRecoverySummary {
  claimed: number;
  event_work: number;
  settled: number;
  already_terminal: number;
  rescheduled: number;
  stopped: number;
  skipped: number;
  refused: number;
  errors: number;
}

/** Rows one pass drains. The claim clamps its own limit to ten. */
export const TIKTOK_RECOVERY_BATCH = 5;

/** Minutes between checks, by how many have already run. */
const BACKOFF_MINUTES = [1, 2, 5, 15, 30] as const;

/** The jitter window, as a fraction of the delay. */
const JITTER_FRACTION = 0.2;

/**
 * The delay before the next check.
 *
 * Bounded on both sides: never under a minute, never over half an hour, and
 * never exactly the stored step — a deterministic schedule would let several
 * rows recorded in the same second be polled in the same second for ever.
 */
export function nextCheckDelayMs(checks: number, randomFraction: number): number {
  const step = BACKOFF_MINUTES[Math.min(Math.max(checks, 0), BACKOFF_MINUTES.length - 1)];
  const base = step * 60_000;
  const bounded = Math.min(Math.max(randomFraction, 0), 1);
  return Math.round(base * (1 + (bounded * 2 - 1) * JITTER_FRACTION));
}

/** The stored observation for a status read, in the shape the SQL compares. */
export function observationOf(read: PublishStatusRead): string {
  if (read.kind === "unavailable") return `unavailable:${read.code}`;
  return read.kind;
}

export function isPastHorizon(giveUpAt: string | null, nowMs: number): boolean {
  if (giveUpAt === null) return false;
  const parsed = Date.parse(giveUpAt);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

/**
 * The stable code a log row may carry.
 *
 * Only identifiers this module and its SQL produce are logged. Anything that
 * is not one — a provider envelope, a body, a stack — is reduced to a single
 * stable token, so a provider answer can never reach the log table
 * (ARCHITECTURE §17).
 */
export function safeErrorCode(error: unknown): string {
  if (error instanceof Error && typeof error.message === "string") {
    return /^[a-z0-9_]{1,80}$/i.test(error.message) ? error.message : "tiktok_publish_recovery_unexpected_error";
  }
  return "tiktok_publish_recovery_unexpected_error";
}

/**
 * One pass.
 *
 * A row that fails on its own is logged and skipped: one bad row must not cost
 * the pass the rows it already drained. The pass stops taking new rows once
 * the deadline has passed, so a slow provider can never turn a one-minute cron
 * into a pile of overlapping passes.
 */
export async function runTikTokPublishRecovery(
  ports: TikTokRecoveryPorts,
  options: { limit?: number; deadlineMs?: number; random?: () => number } = {},
): Promise<TikTokRecoverySummary> {
  const limit = options.limit ?? TIKTOK_RECOVERY_BATCH;
  const random = options.random ?? Math.random;
  const summary: TikTokRecoverySummary = {
    claimed: 0,
    event_work: 0,
    settled: 0,
    already_terminal: 0,
    rescheduled: 0,
    stopped: 0,
    skipped: 0,
    refused: 0,
    errors: 0,
  };

  const claimed = await ports.claim(limit);
  const eventWork = await ports.claimEventWork(limit);
  summary.claimed = claimed.length;
  summary.event_work = eventWork.length;

  for (const row of [...claimed, ...eventWork]) {
    if (options.deadlineMs !== undefined && ports.now() >= options.deadlineMs) {
      // Everything still leased is released by the lease running out; nothing
      // is lost and the next minute picks the rows up again.
      summary.skipped += 1;
      continue;
    }
    try {
      const outcome = await drainOne({ ports, row, random });
      summary[outcome] += 1;
    } catch (error) {
      summary.errors += 1;
      await report(ports, "error", "TikTok publish recovery could not drain a row", {
        event: "tiktok_publish_recovery_row_failed",
        platform_post_id: row.platformPostId,
        post_id: row.postId,
        error: safeErrorCode(error),
      });
    }
  }

  return summary;
}

/** What one row ended up doing. Each value is one field of the summary. */
type RowOutcome =
  | "settled"
  | "already_terminal"
  | "rescheduled"
  | "stopped"
  | "skipped"
  | "refused"
  | "errors";

interface DrainContext {
  ports: TikTokRecoveryPorts;
  row: ClaimedAttempt;
  random: () => number;
}

async function report(
  ports: TikTokRecoveryPorts,
  level: "info" | "warn" | "error",
  message: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  try {
    await ports.log(level, message, metadata);
  } catch {
    // The reporter is best effort: a row that was already handled must not be
    // counted as an error because its log row failed.
  }
}

async function drainOne(context: DrainContext): Promise<RowOutcome> {
  const outcome = await drainRow(context);
  // The fan-out a worker never closed is recovered for EVERY row this pass
  // touched, whatever the row ended up doing: it makes no provider call, it
  // never republishes, and the SQL refuses a cancelled, edited or replaced
  // parent.
  await recoverFanout(context);
  return outcome;
}

async function drainRow(context: DrainContext): Promise<RowOutcome> {
  const { ports, row } = context;

  // 1. Saved evidence first, whatever the polling cutoff says.
  const replay = await ports.replayEvents(row.publishId);
  if (replay === "ambiguous" || replay === "conflict") {
    // Nothing is guessed and nothing is polled: the row keeps its state and
    // the event stays unapplied for an operator. The event work is scheduled
    // again so the replay is retried once somebody has looked at it.
    await report(ports, "error", "Saved TikTok events could not be applied to one exact row", {
      event: replay === "ambiguous"
        ? "tiktok_publish_recovery_ambiguous_events"
        : "tiktok_publish_recovery_conflicting_events",
      platform_post_id: row.platformPostId,
      publish_id: row.publishId,
    });
    const rescheduled = await ports.rescheduleEventCheck({
      platformPostId: row.platformPostId,
      leaseToken: row.leaseToken,
      nextEventCheckAt: new Date(ports.now() + nextCheckDelayMs(row.checks, context.random())).toISOString(),
      observation: `events:${replay}`,
    });
    return rescheduled ? "refused" : "skipped";
  }

  if (await ports.isTerminal(row.platformPostId)) return "already_terminal";

  const pastHorizon = isPastHorizon(row.giveUpAt, ports.now());

  // 2. The event path: no provider call at all.
  if (row.eventOnly) return await finishWithoutEvidence(context, "event_work", pastHorizon);

  // 3. The token. A missing account or token is an observation, never an outcome.
  const account = await ports.readAccount(row.socialAccountId);
  if (!account.token) return await finishWithoutEvidence(context, "no_token", pastHorizon);

  // 4. The shared budget, before the provider call.
  if (!(await ports.reserveStatusQuery(row.socialAccountId))) {
    return await finishWithoutEvidence(context, "budget_exhausted", pastHorizon);
  }

  // 5. The one status reader. An error envelope is never a failure.
  const read = await ports.fetchStatus(account.token, row.publishId);
  if (read.kind !== "complete" && read.kind !== "failed") {
    return await finishWithoutEvidence(context, observationOf(read), pastHorizon);
  }

  return await settleFromEvidence(context, read, account);
}

/**
 * The fan-out a worker never closed (D7). Its failure is logged and never
 * costs the row the work it already did.
 */
async function recoverFanout(context: DrainContext): Promise<void> {
  const { ports, row } = context;
  try {
    await ports.recoverFanout({ postId: row.postId, platformPostId: row.platformPostId });
  } catch (error) {
    await report(ports, "warn", "TikTok publish fan-out could not be recovered", {
      event: "tiktok_publish_fanout_recovery_failed",
      platform_post_id: row.platformPostId,
      post_id: row.postId,
      error: safeErrorCode(error),
    });
  }
}

async function settleFromEvidence(
  context: DrainContext,
  read: Extract<PublishStatusRead, { kind: "complete" | "failed" }>,
  account: AccountForStatus,
): Promise<RowOutcome> {
  const { ports, row } = context;
  const published = read.kind === "complete";
  const providerPostId = published ? read.providerPostId : null;
  const outcome = await ports.settle({
    platformPostId: row.platformPostId,
    publishId: row.publishId,
    socialAccountId: row.socialAccountId,
    status: published ? "success" : "failed",
    providerPostId,
    providerPostUrl: providerPostId
      ? `https://www.tiktok.com/@${account.handle}/video/${providerPostId}`
      : null,
    errorMessage: published ? null : `TikTok publish failed: ${read.reason}`,
    leaseToken: row.leaseToken,
  });
  if (outcome === "settled") return "settled";
  if (outcome === "already_terminal") return "already_terminal";
  await report(ports, "error", "TikTok publish settlement was refused", {
    event: "tiktok_publish_recovery_settle_refused",
    platform_post_id: row.platformPostId,
    publish_id: row.publishId,
  });
  return "errors";
}

/**
 * No authoritative evidence: either schedule the next check, or — past the
 * horizon — stop polling, record it, alert, and leave the row pending.
 *
 * An event-only row never reopens the polling: its next look is scheduled on
 * the event clock, and the stop marker is untouched.
 */
async function finishWithoutEvidence(
  context: DrainContext,
  observation: string,
  pastHorizon: boolean,
): Promise<RowOutcome> {
  const { ports, row, random } = context;
  if (pastHorizon && row.pollingStoppedAt === null) {
    const stopped = await ports.stopPolling({
      platformPostId: row.platformPostId,
      leaseToken: row.leaseToken,
      observation,
    });
    if (!stopped) return "skipped";
    await report(ports, "error", "TikTok never confirmed this publish; polling stopped", {
      event: "tiktok_publish_polling_stopped",
      platform_post_id: row.platformPostId,
      post_id: row.postId,
      publish_id: row.publishId,
      checks: row.checks,
      last_observation: observation,
    });
    return "stopped";
  }

  const nextCheckAt = new Date(ports.now() + nextCheckDelayMs(row.checks, random())).toISOString();
  if (row.eventOnly || row.pollingStoppedAt !== null) {
    const rescheduled = await ports.rescheduleEventCheck({
      platformPostId: row.platformPostId,
      leaseToken: row.leaseToken,
      nextEventCheckAt: nextCheckAt,
      observation,
    });
    return rescheduled ? "rescheduled" : "skipped";
  }

  const rescheduled = await ports.reschedule({
    platformPostId: row.platformPostId,
    leaseToken: row.leaseToken,
    nextCheckAt,
    observation,
  });
  return rescheduled ? "rescheduled" : "skipped";
}
