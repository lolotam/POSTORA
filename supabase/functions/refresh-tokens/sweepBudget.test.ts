import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  ACCOUNT_WORST_CASE_MS,
  CADENCE_ROWS_RESERVE_MS,
  computeGrantBindingsDeadlineMs,
  computeGrantCandidateDeadlineMs,
  computeGrantMetadataDeadlineMs,
  computeGrantSliceDeadlineMs,
  computeHealthPrefixDeadlineMs,
  computeHealthScanDeadlineMs,
  computeHealthTailDeadlineMs,
  computeStoryMarkerDeadlineMs,
  GRANT_ALERT_DELIVERY_RESERVE_MS,
  GRANT_METADATA_RESERVE_MS,
  GRANT_SCAN_BUDGET_MS,
  HEALTH_REPORT_BUDGET_MS,
  STORY_MARKER_IO_BUDGET_MS,
  SWEEP_BUDGET_MS,
  TAIL_RESUME_RESERVE_MS,
  WORKER_HEALTH_DEADLINE_MS,
  mayStartAnotherAccount,
} from "./sweepBudget.ts";

// Regression guard (Codex review round 3, PR #69). The budget check must ask whether the
// WORST CASE for one more account still fits, not whether the budget is already spent.
// These assertions import the real constants rather than restating them, so a change to
// either number is caught here instead of quietly invalidating the test.

/** The edge worker is killed at this point; it is the fact every assertion below rests on. */
const WORKER_CEILING_MS = 60_000;

Deno.test("an account started at the deadline still finishes inside the worker ceiling", () => {
  const lastAllowedStart = SWEEP_BUDGET_MS - ACCOUNT_WORST_CASE_MS;
  assertEquals(mayStartAnotherAccount(lastAllowedStart), true);
  assertEquals(lastAllowedStart + ACCOUNT_WORST_CASE_MS <= WORKER_CEILING_MS, true);
});

Deno.test("no account is started once its worst case would overrun the ceiling", () => {
  // 44.9s passed the old elapsed-only check, yet 44.9 + 24 = 68.9s is past the ceiling.
  assertEquals(mayStartAnotherAccount(44_900), false);
  assertEquals(44_900 + ACCOUNT_WORST_CASE_MS > WORKER_CEILING_MS, true);
});

Deno.test("the reserve leaves headroom to persist results after the last account", () => {
  const worstCaseFinish = SWEEP_BUDGET_MS;
  assertEquals(WORKER_CEILING_MS - worstCaseFinish >= 15_000, true);
});

Deno.test("a sweep that has only just started may proceed", () => {
  assertEquals(mayStartAnotherAccount(0), true);
});

Deno.test("health prefix deadline reserves grant-scan budget only when protected reporting is active", () => {
  const start = 1_700_000_000_000;
  const fullDeadline = start + HEALTH_REPORT_BUDGET_MS;
  assertEquals(
    computeHealthPrefixDeadlineMs(start, fullDeadline, true),
    fullDeadline - GRANT_SCAN_BUDGET_MS,
  );
  assertEquals(
    computeHealthPrefixDeadlineMs(start, fullDeadline, false),
    fullDeadline,
  );
  // Under a tight remaining window, reserve is bounded to half of remaining budget.
  const tightDeadline = start + 2_000;
  assertEquals(computeHealthPrefixDeadlineMs(start, tightDeadline, true), start + 1_000);
});

Deno.test("grant candidate and bindings deadlines always reserve metadata budget", () => {
  const start = 1_700_000_000_000;
  const grantDeadline = start + GRANT_SCAN_BUDGET_MS;
  assertEquals(
    computeGrantCandidateDeadlineMs(start, grantDeadline),
    grantDeadline - GRANT_METADATA_RESERVE_MS,
  );
  assertEquals(
    computeGrantCandidateDeadlineMs(start, start + 1_000),
    start + 500,
  );
  assertEquals(
    computeGrantBindingsDeadlineMs(start + 2_000, grantDeadline),
    start + 3_000,
  );
  // Health deadline never exceeds worker lifetime even after slow request setup.
  assertEquals(
    computeHealthScanDeadlineMs(start, start + 50_000),
    start + WORKER_HEALTH_DEADLINE_MS,
  );
});

Deno.test("grant slice deadline reserves tail resume budget and respects grant cap", () => {
  const start = 1_700_000_000_000;
  const healthDeadline = start + HEALTH_REPORT_BUDGET_MS;
  assertEquals(
    computeGrantSliceDeadlineMs(start, healthDeadline),
    start + GRANT_SCAN_BUDGET_MS,
  );
  // After an 8.5s prefix scan, 3.5s remains: reserve floor(3500 / 2) = 1750ms for tail.
  assertEquals(
    computeGrantSliceDeadlineMs(start + 8_500, healthDeadline),
    healthDeadline - 1_750,
  );
  // When 6s remains, reserve full TAIL_RESUME_RESERVE_MS (2s), leaving 4s (capped at GRANT_SCAN_BUDGET_MS).
  assertEquals(
    computeGrantSliceDeadlineMs(start + 6_000, healthDeadline),
    healthDeadline - TAIL_RESUME_RESERVE_MS,
  );
  // Story marker I/O is bounded by STORY_MARKER_IO_BUDGET_MS and worker deadline.
  assertEquals(
    computeStoryMarkerDeadlineMs(start, start),
    start + STORY_MARKER_IO_BUDGET_MS,
  );
  assertEquals(
    computeStoryMarkerDeadlineMs(start + 56_000, start),
    start + WORKER_HEALTH_DEADLINE_MS,
  );
});

Deno.test("grant metadata deadline reserves cadence-row budget only when cadence candidates exist", () => {
  const start = 1_700_000_000_000;
  const grantDeadline = start + 4_000;
  // No cadence candidates: the grant lookups keep the whole slice.
  assertEquals(
    computeGrantMetadataDeadlineMs(start, grantDeadline, false),
    grantDeadline,
  );
  // With candidates, the full CADENCE_ROWS_RESERVE_MS is held back when a third
  // of what remains is larger than the reserve.
  assertEquals(
    computeGrantMetadataDeadlineMs(start, grantDeadline, true),
    grantDeadline - CADENCE_ROWS_RESERVE_MS,
  );
});

Deno.test("grant metadata deadline caps the cadence reserve to a third of a short remaining slice", () => {
  const start = 1_700_000_000_000;
  // 900ms left: min(750, floor(900 / 3) = 300) = 300ms reserved.
  assertEquals(
    computeGrantMetadataDeadlineMs(start, start + 900, true),
    start + 600,
  );
  // An already-expired slice reserves nothing rather than going negative.
  assertEquals(
    computeGrantMetadataDeadlineMs(start, start - 500, true),
    start - 500,
  );
});

Deno.test("health tail deadline keeps the full deadline when no expiring grant needs delivery", () => {
  const requestStartedAt = 1_700_000_000_000;
  const healthDeadline = requestStartedAt + 12_000;
  assertEquals(
    computeHealthTailDeadlineMs(requestStartedAt, healthDeadline, false),
    healthDeadline,
  );
});

Deno.test("health tail deadline leaves grant-alert delivery room on a slow sweep", () => {
  const requestStartedAt = 1_700_000_000_000;
  const capped = requestStartedAt + WORKER_HEALTH_DEADLINE_MS - GRANT_ALERT_DELIVERY_RESERVE_MS;
  // Health started at +49s, so its own deadline is the worker deadline (57s).
  const healthDeadline = requestStartedAt + WORKER_HEALTH_DEADLINE_MS;
  assertEquals(
    computeHealthTailDeadlineMs(requestStartedAt, healthDeadline, true),
    capped,
  );
  // The reserve must leave real headroom before the 60s edge worker kill.
  assertEquals(capped - requestStartedAt, 52_000);
  assertEquals(WORKER_CEILING_MS - (capped - requestStartedAt) >= GRANT_ALERT_DELIVERY_RESERVE_MS, true);
});

Deno.test("health tail deadline never extends a fast sweep's own deadline", () => {
  const requestStartedAt = 1_700_000_000_000;
  const fastDeadline = requestStartedAt + 12_000;
  assertEquals(
    computeHealthTailDeadlineMs(requestStartedAt, fastDeadline, true),
    fastDeadline,
  );
});
