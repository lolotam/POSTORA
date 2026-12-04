/**
 * How long the cron sweep may keep starting work.
 *
 * The edge worker is killed at 60s. This leaves ~15s of that to persist results and log
 * after the last account finishes.
 */
export const SWEEP_BUDGET_MS = 45_000;

/**
 * Maximum wall time allowed for the post-sweep fleet health scan, leaving at
 * least 3s before the 60s edge worker ceiling to persist cursors/cooldowns and
 * dispatch admin alerts.
 */
export const HEALTH_REPORT_BUDGET_MS = 12_000;
export const GRANT_SCAN_BUDGET_MS = 4_000;
export const GRANT_METADATA_RESERVE_MS = 2_000;
export const TAIL_RESUME_RESERVE_MS = 2_000;
export const STORY_MARKER_IO_BUDGET_MS = 2_000;
export const WORKER_HEALTH_DEADLINE_MS = 57_000;

/**
 * Slice held back from the grant metadata deadline so `readCadenceRows` still
 * gets a query of its own after grant-expiry lookups time out. Without it a
 * grant timeout leaves `readCadenceRows` a deadline that is already spent, and
 * every cadence-eligible account drops out of `on`-mode fleet scoring.
 */
export const CADENCE_ROWS_RESERVE_MS = 750;

/**
 * Wall time held back from the tail stream when verified expiring grants still
 * have to be delivered. A hung tail scan may otherwise run to
 * `WORKER_HEALTH_DEADLINE_MS` (57s), leaving ~3s before the 60s edge worker
 * kill for cooldown read, claim, profile reads, the alert POST, and the
 * cooldown/cursor writes.
 */
export const GRANT_ALERT_DELIVERY_RESERVE_MS = 5_000;

/**
 * Worst case for a single account: the provider exchange, then the avatar fetch and the
 * avatar upload, each bounded at 8s by its own AbortSignal.
 */
export const ACCOUNT_WORST_CASE_MS = 24_000;

/**
 * Whether one more account can be started.
 *
 * The question is whether the worst case for that account still fits, NOT whether the
 * budget is already spent. Comparing elapsed time alone let the sweep start an account at
 * 44.9s that could then run for 24s — 68.9s against the 60s ceiling, killed mid-write. A
 * bound that can be exceeded by 24s is not a bound.
 */
export function mayStartAnotherAccount(elapsedMs: number): boolean {
  return elapsedMs <= SWEEP_BUDGET_MS - ACCOUNT_WORST_CASE_MS;
}

/**
 * Computes the absolute epoch deadline (ms) for post-sweep health scanning,
 * bounded by both `HEALTH_REPORT_BUDGET_MS` and the worker lifetime margin.
 */
export function computeHealthScanDeadlineMs(
  requestStartedAtMs: number,
  healthStartedAtMs: number,
): number {
  return Math.min(
    healthStartedAtMs + HEALTH_REPORT_BUDGET_MS,
    requestStartedAtMs + WORKER_HEALTH_DEADLINE_MS,
  );
}

/** Whether the health-scan deadline has been reached or passed. */
export function isHealthBudgetExhausted(nowMs: number, deadlineMs: number): boolean {
  return nowMs >= deadlineMs;
}

/**
 * Reserves a dedicated slice of the health scan budget for grant continuation
 * so a slow fleet prefix scan never starves `readMetaGrantScanCandidates`.
 */
export function computeHealthPrefixDeadlineMs(
  healthStartedAtMs: number,
  healthDeadlineMs: number,
  reserveGrantScan: boolean,
): number {
  if (!reserveGrantScan) return healthDeadlineMs;
  const remainingMs = Math.max(0, healthDeadlineMs - healthStartedAtMs);
  const reserveMs = Math.min(GRANT_SCAN_BUDGET_MS, Math.floor(remainingMs / 2));
  return healthDeadlineMs - reserveMs;
}

/**
 * Reserves part of the grant scan slice for binding and grant-expiry lookups
 * so Meta account pagination never starves metadata checks.
 */
export function computeGrantCandidateDeadlineMs(
  grantStartedAtMs: number,
  grantDeadlineMs: number,
): number {
  const remainingMs = Math.max(0, grantDeadlineMs - grantStartedAtMs);
  const reserveMs = Math.min(GRANT_METADATA_RESERVE_MS, Math.floor(remainingMs / 2));
  return grantDeadlineMs - reserveMs;
}

/**
 * Wall time held back from the grant metadata slice for the lookups of the
 * batches that still follow.
 *
 * The reserve is a FIXED bound, not a share of what is left. Halving the
 * remaining slice pinned the continuation cursor: a grant lookup that always
 * needs more than half of what remains — while still fitting the slice itself
 * — timed out on Batch 0 on EVERY sweep, so the cursor never advanced past it.
 * The bound is still capped at half of a short remaining slice so the reserve
 * never exceeds the slice it is taken from.
 */
export const BINDINGS_BATCH_RESERVE_MS = 750;

/**
 * Reserves a bounded part of the remaining grant metadata slice as an early
 * sub-deadline so later batches can still verify their bindings during the
 * reserve if an earlier batch's grant lookup stalls; any remaining slice is
 * returned to that batch once the reserve work finishes.
 */
export function computeGrantBindingsDeadlineMs(
  metadataStartedAtMs: number,
  grantDeadlineMs: number,
): number {
  const remainingMs = Math.max(0, grantDeadlineMs - metadataStartedAtMs);
  const reserveMs = Math.min(BINDINGS_BATCH_RESERVE_MS, Math.floor(remainingMs / 2));
  return grantDeadlineMs - reserveMs;
}

/**
 * How long a cadence-row read may still hold the sweep back once verified
 * expiring grants are known to need delivery.
 *
 * The cadence rows and the grant expiries are read CONCURRENTLY, but the grant
 * alert is only sent after both settle. A hung cadence read would therefore
 * strand a verified grant alert at the worker health deadline (57s), leaving
 * ~3s before the 60s edge worker kill for the cooldown read, the claim, the
 * profile reads, the alert POST and the cooldown/cursor writes.
 */
export const GRANT_ALERT_CADENCE_WAIT_MS = 1_500;

/**
 * Wall time the grant-alert ELIGIBILITY reads (persisted cooldown plus the
 * admin alert toggle) may take before the tail scan starts.
 *
 * These reads decide whether the tail and the cadence wait have to reserve
 * delivery budget at all, so they must be cheap: a stalled cooldown read must
 * never eat the tail window it is only meant to size.
 */
export const GRANT_ELIGIBILITY_IO_BUDGET_MS = 750;

/**
 * Wall time a standalone fleet-health `admin_email_token_health_alerts` read
 * may take before failing open to alert delivery.
 *
 * Without an independent short bound, a stalled settings read on an unhealthy
 * early sweep with no cached toggle burns until `WORKER_HEALTH_DEADLINE_MS`
 * (+57s), leaving ~3s before the 60s edge worker ceiling for the alert POST.
 * Must stay larger than `GRANT_ELIGIBILITY_IO_BUDGET_MS` (750ms) so a toggle
 * read that timed out during grant eligibility can still complete on retry.
 */
export const HEALTH_ALERT_TOGGLE_IO_BUDGET_MS = 2_000;

/**
 * Bounds the fleet-health alert-toggle lookup to a short I/O window capped
 * by `workerHealthDeadlineMs`.
 */
export function computeHealthAlertToggleDeadlineMs(
  nowMs: number,
  workerHealthDeadlineMs: number,
): number {
  return Math.min(nowMs + HEALTH_ALERT_TOGGLE_IO_BUDGET_MS, workerHealthDeadlineMs);
}

/**
 * Caps how long `readCadenceRows` may still delay grant alert delivery.
 *
 * A sweep with no deliverable grant alert keeps the full health deadline so
 * fleet scoring is never cut short for nothing. A sweep that HAS one stops
 * waiting at the EARLIER of a relative window and the ABSOLUTE point by which
 * delivery must start — the relative window alone would let a grant verified
 * at +56s still hold delivery until +57s and leave the same ~3s this exists to
 * avoid.
 */
export function computeCadenceRowsWaitDeadlineMs(
  nowMs: number,
  healthDeadlineMs: number,
  hasDeliverableGrantAlert: boolean,
  grantDeliveryDeadlineMs: number,
): number {
  if (!hasDeliverableGrantAlert) return healthDeadlineMs;
  return Math.min(healthDeadlineMs, nowMs + GRANT_ALERT_CADENCE_WAIT_MS, grantDeliveryDeadlineMs);
}

/**
 * Reserves part of the remaining grant metadata slice for cadence row reads
 * so a grant-expiry timeout cannot leave `readCadenceRows` a spent deadline.
 *
 * The reserve is capped at a third of what is left so a short remaining slice
 * still leaves the grant lookups the majority of it.
 */
export function computeGrantMetadataDeadlineMs(
  metadataStartedAtMs: number,
  grantDeadlineMs: number,
  reserveCadenceRows: boolean,
): number {
  if (!reserveCadenceRows) return grantDeadlineMs;
  const remainingMs = Math.max(0, grantDeadlineMs - metadataStartedAtMs);
  const reserveMs = Math.min(CADENCE_ROWS_RESERVE_MS, Math.floor(remainingMs / 3));
  return grantDeadlineMs - reserveMs;
}

/**
 * Caps tail streaming so a verified expiring-grant alert still has room to be
 * delivered, claimed, and persisted before the 60s edge worker kill.
 *
 * A fast sweep keeps `healthDeadlineMs` (the cap is later than the sweep's own
 * deadline); only a sweep that started health late gets pulled back to
 * `requestStartedAt + WORKER_HEALTH_DEADLINE_MS - GRANT_ALERT_DELIVERY_RESERVE_MS`.
 */
export function computeHealthTailDeadlineMs(
  requestStartedAtMs: number,
  healthDeadlineMs: number,
  hasExpiringGrants: boolean,
): number {
  if (!hasExpiringGrants) return healthDeadlineMs;
  return Math.min(
    healthDeadlineMs,
    requestStartedAtMs + WORKER_HEALTH_DEADLINE_MS - GRANT_ALERT_DELIVERY_RESERVE_MS,
  );
}

/**
 * Reserves part of the remaining health scan budget for `streamHealthAccountTail`
 * on truncated fleet scans so grant and cadence metadata reads cannot starve
 * tail streaming, while capping the grant slice to `GRANT_SCAN_BUDGET_MS`.
 */
export function computeGrantSliceDeadlineMs(
  grantStartedAtMs: number,
  healthDeadlineMs: number,
): number {
  const remainingMs = Math.max(0, healthDeadlineMs - grantStartedAtMs);
  const reserveMs = Math.min(TAIL_RESUME_RESERVE_MS, Math.floor(remainingMs / 2));
  return Math.min(grantStartedAtMs + GRANT_SCAN_BUDGET_MS, healthDeadlineMs - reserveMs);
}

/**
 * Computes a bounded deadline for Story-guard deferral marker I/O, capped at
 * the worker health deadline.
 */
export function computeStoryMarkerDeadlineMs(
  ioStartedAtMs: number,
  requestStartedAtMs: number,
): number {
  return Math.min(
    ioStartedAtMs + STORY_MARKER_IO_BUDGET_MS,
    requestStartedAtMs + WORKER_HEALTH_DEADLINE_MS,
  );
}
