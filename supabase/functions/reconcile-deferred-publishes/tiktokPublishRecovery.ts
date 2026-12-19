/**
 * The TikTok publish-attempt recovery pass.
 *
 * A worker that recorded a durable attempt (migrations 20261216120000,
 * 20261216130000 and 20261216140000) and then died, or whose acknowledgement was
 * lost, leaves a pending platform_posts row that only authoritative evidence may
 * close:
 *
 *   1. a saved, not-yet-applied webhook event for the publish id;
 *   2. the status endpoint answering PUBLISH_COMPLETE or FAILED.
 *
 * Everything else — a status error code, an invalid token, a timeout, a
 * malformed answer, a missing token, an exhausted budget — leaves the row
 * pending and only schedules the next check. Past the horizon the pass stops
 * polling, records that, alerts, and never invents a failure (D2c).
 *
 * THREE CLAIMS, ONE PASS.
 *   * the polling claim hands out the rows a status query may be spent on;
 *   * the event claim hands out the rows the polling claim cannot take — a row
 *     whose horizon has passed, a row whose token answered invalid, a row whose
 *     account was re-bound — so the saved-event replay and the horizon stay
 *     reachable WITHOUT a provider call;
 *   * the fan-out claim hands out the posts whose fan-out a dead worker never
 *     closed, INCLUDING a row an early webhook already settled: that row is
 *     invisible to both other claims, and without this one the post waits for a
 *     closure that died with the worker.
 *
 * AN AMBIGUOUS OR CONTRADICTING REPLAY IS REFUSED. Two owned rows carrying one
 * publish id, or a saved event that contradicts the stored winner, are not
 * resolved by polling: the row is left exactly as it is and the event stays
 * unapplied for an operator.
 *
 * A ROW THAT FAILS IS STILL HANDED BACK. A row whose drain throws would
 * otherwise sit at the head of the oldest-first claim and starve every row
 * behind it, and past the horizon it would be polled for ever. It is handed
 * back on the claim's own clock with a bounded backoff, or — past the horizon — the
 * polling is stopped and an alert is written.
 *
 * A HAND-BACK THAT MADE NO PROVIDER CALL IS NOT A CHECK. An exhausted budget and
 * a missing token stop the row before the provider is called, so they must not
 * move the check count, the last check time or the stored observation.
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
  /** A row whose only work is the fan-out a dead worker never closed. */
  fanoutOnly: boolean;
  /** How many saved-event looks this row has already had. */
  eventChecks: number;
  /** The owner of the post the claim was issued for. */
  postUserId: string | null;
  /** The TikTok identity the attempt froze when it was admitted. */
  frozenIdentity: string | null;
  /** How many fan-out looks this row has already had. */
  fanoutChecks: number;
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
  /**
   * Why this account may not be polled, or null when it may.
   *
   * The read enforces the owner, the native platform, the active flag and
   * the frozen identity in the SAME statement as the token, so an account
   * that was re-bound, disconnected or handed to another owner between the
   * claim and the read is never queried.
   */
  refused: string | null;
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
  /** The posts whose fan-out a dead worker never closed. */
  claimFanoutWork(limit: number): Promise<ClaimedAttempt[]>;
  /**
   * The publish ids of saved, unapplied events whose result row went with the
   * account. There is no row to claim and no token to read: the receipt is the
   * only thing that still answers for them.
   */
  claimReceiptEvents(limit: number): Promise<string[]>;
  /** Bounded replay of the saved events; independent of the polling cutoff. */
  replayEvents(publishId: string): Promise<{ outcome: EventReplayResult; applied: number }>;
  /** Whether the row is terminal right now. A failed read throws. */
  isTerminal(platformPostId: string): Promise<boolean>;
  readAccount(input: {
    socialAccountId: string;
    expectedUserId: string | null;
    expectedPlatformUserId: string | null;
  }): Promise<AccountForStatus>;
  /** The shared per-token status-query budget (D6). */
  reserveStatusQuery(socialAccountId: string): Promise<boolean>;
  fetchStatus(token: string, publishId: string): Promise<PublishStatusRead>;
  settle(input: SettleInput): Promise<"settled" | "already_terminal" | "refused">;
  reschedule(input: {
    platformPostId: string;
    leaseToken: string;
    nextCheckAt: string;
    observation: string;
    /** False when no provider call was made: the row must not count a check. */
    checkPerformed: boolean;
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
   * never republishes; the SQL refuses a cancelled, edited or replaced parent
   * and verifies the result row it answers for.
   */
  recoverFanout(input: { postId: string; platformPostId: string }): Promise<
    { recovered: true } | { recovered: false; reason: string }
  >;
  /**
   * Hands a fan-out claim back WITH a next clock, so a refused row rotates
   * instead of occupying the head of the queue for ever.
   */
  releaseFanoutClaim(input: {
    platformPostId: string;
    leaseToken: string;
    nextCheckAt: string;
    reason: string;
  }): Promise<boolean>;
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
  fanout_work: number;
  receipt_events: number;
  settled: number;
  already_terminal: number;
  rescheduled: number;
  stopped: number;
  skipped: number;
  refused: number;
  fanout_recovered: number;
  events_applied: number;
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

// Detached receipts have no live row to poll. Replay their stored evidence
// before slow status requests can consume the entire pass.
async function replayDetachedReceipts(
  ports: TikTokRecoveryPorts,
  limit: number,
  deadlineMs?: number,
) {
  const counts = { receipt_events: 0, events_applied: 0, skipped: 0, errors: 0 };
  let receiptPublishIds: string[];
  try {
    receiptPublishIds = await ports.claimReceiptEvents(limit);
  } catch (error) {
    await report(ports, "error", "TikTok receipt event lookup failed", {
      event: "tiktok_publish_recovery_receipt_claim_failed",
      error: safeErrorCode(error),
    });
    return { ...counts, errors: 1 };
  }
  counts.receipt_events = receiptPublishIds.length;
  for (const publishId of receiptPublishIds) {
    if (deadlineMs !== undefined && ports.now() >= deadlineMs) {
      counts.skipped += 1;
      continue;
    }
    try {
      const replay = await ports.replayEvents(publishId);
      counts.events_applied += replay.applied;
    } catch (error) {
      counts.errors += 1;
      await report(ports, "error", "TikTok receipt event replay failed", {
        event: "tiktok_publish_recovery_receipt_event_failed",
        publish_id: publishId,
        error: safeErrorCode(error),
      });
    }
  }
  return counts;
}

/**
 * One pass.
 *
 * A row that fails on its own is logged, handed back and skipped: one bad row
 * must not cost the pass the rows it already drained, and it must not sit at
 * the head of the next claim either. The pass stops taking new rows once the
 * deadline has passed, so a slow provider can never turn a one-minute cron into
 * a pile of overlapping passes.
 */
export async function runTikTokPublishRecovery(
  ports: TikTokRecoveryPorts,
  options: { limit?: number; deadlineMs?: number; random?: () => number } = {},
): Promise<TikTokRecoverySummary> {
  const limit = options.limit ?? TIKTOK_RECOVERY_BATCH;
  const random = options.random ?? Math.random;
  const claimed = await ports.claim(limit);
  const eventWork = await ports.claimEventWork(limit);
  const fanoutWork = await ports.claimFanoutWork(limit);
  const leased = [...eventWork, ...fanoutWork, ...claimed];
  // In a mixed pass reserve half the remaining time for leased work. A
  // replay already in flight may finish, but we won't start another one.
  const now = ports.now();
  const receiptDeadline = leased.length && options.deadlineMs !== undefined
    ? now + Math.max(0, options.deadlineMs - now) / 2
    : options.deadlineMs;
  const receipts = await replayDetachedReceipts(ports, limit, receiptDeadline);
  const summary: TikTokRecoverySummary = {
    ...receipts,
    claimed: claimed.length,
    event_work: eventWork.length,
    fanout_work: fanoutWork.length,
    settled: 0,
    already_terminal: 0,
    rescheduled: 0,
    stopped: 0,
    refused: 0,
    fanout_recovered: 0,
  };
  const counters = { eventsApplied: summary.events_applied };

  // PROVIDER-INDEPENDENT WORK FIRST. A pass that drains the polling rows first
  // can spend its whole deadline on status calls and never reach the saved
  // evidence or the fan-out a dead worker left open - both of which need no
  // provider at all. The deadline and the batch bounds still apply.
  for (const row of leased) {
    if (options.deadlineMs !== undefined && ports.now() >= options.deadlineMs) {
      // Everything still leased is released by the lease running out; nothing
      // is lost and the next minute picks the rows up again.
      summary.skipped += 1;
      continue;
    }
    const context = { ports, row, random, counters, checkPerformed: false };
    try {
      const outcome = await drainOne(context);
      summary[outcome] += 1;
    } catch (error) {
      summary.errors += 1;
      await report(ports, "error", "TikTok publish recovery could not drain a row", {
        event: "tiktok_publish_recovery_row_failed",
        platform_post_id: row.platformPostId,
        post_id: row.postId,
        error: safeErrorCode(error),
      });
      // A row that threw must not stay at the head of the next claim, and past
      // the horizon it must not be polled for ever.
      await handBackAfterFailure(context);
    }
  }

  summary.events_applied = counters.eventsApplied;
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
  | "fanout_recovered"
  | "errors";

interface DrainContext {
  checkPerformed: boolean;
  ports: TikTokRecoveryPorts;
  row: ClaimedAttempt;
  random: () => number;
  /** What the row's replay actually applied, accumulated into the summary. */
  counters: { eventsApplied: number };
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

/**
 * A row whose drain threw is handed back so it cannot starve the rows behind
 * it. Past the horizon the polling is stopped and an alert is written instead:
 * a row that keeps failing must not be polled for ever.
 */
async function handBackAfterFailure(context: DrainContext): Promise<void> {
  if (context.row.fanoutOnly) {
    await releaseFanoutClaim(context, "row_failed");
    return;
  }
  try {
    await finishWithoutEvidence(context, "row_failed");
  } catch {
    // If the hand-back itself fails, the lease expires automatically.
  }
}

async function releaseFanoutClaim(context: DrainContext, reason: string): Promise<void> {
  const { ports, row, random } = context;
  try {
    // A release moves a bounded next clock forward, so a refused row rotates
    // instead of coming back at the head of every batch.
    await ports.releaseFanoutClaim({
      platformPostId: row.platformPostId,
      leaseToken: row.leaseToken,
      nextCheckAt: new Date(ports.now() + nextCheckDelayMs(row.fanoutChecks, random())).toISOString(),
      reason,
    });
  } catch {
    // The lease runs out by itself; the next pass sees the row again.
  }
}

async function drainOne(context: DrainContext): Promise<RowOutcome> {
  const { ports, row } = context;

  if (row.fanoutOnly) {
    const result = await recoverFanout(context);
    await releaseFanoutClaim(context, result === "fanout_recovered" ? "recovered" : "refused");
    return result;
  }

  const outcome = await drainRow(context);
  // The fan-out a worker never closed is recovered for EVERY row this pass
  // touched, whatever the row ended up doing: it makes no provider call, it
  // never republishes, and the SQL refuses a cancelled, edited or replaced
  // parent and verifies the result row it answers for.
  try {
    await recoverFanout(context);
  } catch (error) {
    await report(ports, "warn", "TikTok publish fan-out could not be recovered", {
      event: "tiktok_publish_fanout_recovery_failed",
      platform_post_id: row.platformPostId,
      post_id: row.postId,
      error: safeErrorCode(error),
    });
  }
  return outcome;
}

async function drainRow(context: DrainContext): Promise<RowOutcome> {
  const { ports, row } = context;

  // 1. Saved evidence first, whatever the polling cutoff says.
  const replay = await ports.replayEvents(row.publishId);
  context.counters.eventsApplied += replay.applied;
  if (replay.outcome === "ambiguous" || replay.outcome === "conflict") {
    // Nothing is guessed and nothing is polled: the row keeps its state and
    // the event stays unapplied for an operator. The event work is scheduled
    // again so the replay is retried once somebody has looked at it.
    await report(ports, "error", "Saved TikTok events could not be applied to one exact row", {
      event: replay.outcome === "ambiguous"
        ? "tiktok_publish_recovery_ambiguous_events"
        : "tiktok_publish_recovery_conflicting_events",
      platform_post_id: row.platformPostId,
      publish_id: row.publishId,
    });
    const result = await finishWithoutEvidence(context, `events:${replay.outcome}`);
    return result === "rescheduled" ? "refused" : result;
  }

  if (await ports.isTerminal(row.platformPostId)) return "already_terminal";

  // 2. The event path: no provider call at all.
  if (row.eventOnly || row.pollingStoppedAt !== null) return await finishWithoutEvidence(context, "event_work");
  const expired = () => isPastHorizon(row.giveUpAt, ports.now());
  if (expired()) return await finishWithoutEvidence(context, "polling_horizon_reached");

  // 3. The token, read under the identity the claim was issued for. A missing
  // token, a re-bound account, a disconnected one and a foreign owner are all
  // observations - and none of them is a reason to query the provider.
  const account = await ports.readAccount({
    socialAccountId: row.socialAccountId,
    expectedUserId: row.postUserId,
    expectedPlatformUserId: row.frozenIdentity,
  });
  if (account.refused) {
    await report(ports, "warn", "TikTok publish recovery refused the account of this claim", {
      event: "tiktok_publish_recovery_account_refused",
      platform_post_id: row.platformPostId,
      post_id: row.postId,
      reason: account.refused,
    });
    return await finishWithoutEvidence(context, account.refused);
  }
  if (!account.token) return await finishWithoutEvidence(context, "no_token");

  // 4. The shared budget, before the provider call.
  if (expired()) return await finishWithoutEvidence(context, "polling_horizon_reached");
  if (!(await ports.reserveStatusQuery(row.socialAccountId))) {
    return await finishWithoutEvidence(context, "budget_exhausted");
  }

  // 5. The one status reader. An error envelope is never a failure.
  if (expired()) return await finishWithoutEvidence(context, "polling_horizon_reached");
  context.checkPerformed = true;
  const read = await ports.fetchStatus(account.token, row.publishId);
  if (read.kind !== "complete" && read.kind !== "failed") {
    return await finishWithoutEvidence(context, observationOf(read));
  }

  return await settleFromEvidence(context, read, account);
}

async function recoverFanout(context: DrainContext): Promise<"fanout_recovered" | "refused"> {
  const { ports, row } = context;
  const result = await ports.recoverFanout({ postId: row.postId, platformPostId: row.platformPostId });
  if (result.recovered) return "fanout_recovered";
  await report(ports, "warn", "TikTok publish fan-out recovery was refused", {
    event: "tiktok_publish_fanout_recovery_refused",
    post_id: row.postId,
    platform_post_id: row.platformPostId,
    reason: result.reason,
  });
  return "refused";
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
  await finishWithoutEvidence(context, "settlement_refused");
  return "errors";
}

/**
 * No authoritative evidence: either schedule the next check, or — past the
 * horizon — stop polling, record it, alert, and leave the row pending.
 *
 * An event-only row never reopens the polling: its next look is scheduled on
 * the event clock, and the stop marker is untouched. A hand-back that made no
 * provider call does not count as a check.
 */
async function finishWithoutEvidence(
  context: DrainContext,
  observation: string,
): Promise<RowOutcome> {
  const { ports, row, random } = context;
  if (isPastHorizon(row.giveUpAt, ports.now()) && row.pollingStoppedAt === null) {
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

  if (row.eventOnly || row.pollingStoppedAt !== null) {
    const rescheduled = await ports.rescheduleEventCheck({
      platformPostId: row.platformPostId,
      leaseToken: row.leaseToken,
      nextEventCheckAt: new Date(ports.now() + nextCheckDelayMs(row.eventChecks, random())).toISOString(),
      observation,
    });
    return rescheduled ? "rescheduled" : "skipped";
  }

  const rescheduled = await ports.reschedule({
    platformPostId: row.platformPostId,
    leaseToken: row.leaseToken,
    nextCheckAt: new Date(ports.now() + nextCheckDelayMs(row.checks, random())).toISOString(),
    observation,
    checkPerformed: context.checkPerformed,
  });
  return rescheduled ? "rescheduled" : "skipped";
}
