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
 * Reserves half of the remaining grant metadata slice for credential expiry
 * lookups after binding lookups so bindings cannot starve expiry reads.
 */
export function computeGrantBindingsDeadlineMs(
  metadataStartedAtMs: number,
  grantDeadlineMs: number,
): number {
  const remainingMs = Math.max(0, grantDeadlineMs - metadataStartedAtMs);
  return grantDeadlineMs - Math.floor(remainingMs / 2);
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
