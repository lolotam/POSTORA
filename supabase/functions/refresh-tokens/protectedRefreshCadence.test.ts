import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  cadenceOutcomeRecord,
  capCadenceSelection,
  classifyAccountHealth,
  dueCadenceAccounts,
  isCadenceAccountDue,
  isCadenceCandidate,
  isGrantExpiring,
  isStoryGuardOnlyRow,
  mergeStoryDeferralMarkers,
  oldestDueDays,
  parseProtectedCadenceSettings,
  parseStoryDeferralMarkers,
  PROTECTED_CADENCE_DEFAULT_INTERVAL_DAYS,
  PROTECTED_CADENCE_DEFAULT_MAX_PER_RUN,
  PROTECTED_CADENCE_GRANT_WARNING_DAYS,
  PROTECTED_CADENCE_MAX_INTERVAL_DAYS,
  PROTECTED_CADENCE_MAX_MAX_PER_RUN,
  PROTECTED_CADENCE_OUTCOMES,
  PROTECTED_CADENCE_RETRY_BACKOFF_DAYS,
  PROTECTED_CADENCE_STORY_DEFERRAL_REASON,
  sanitizeCadenceReason,
  scopeCadenceRowToBinding,
  serializeStoryDeferralMarkers,
  storyDeferralMarkersMatch,
  storyDeferralRetryTimestamps,
  type CadenceAccountView,
  type CadenceRowView,
  type StoryDeferralMarker,
} from "./protectedRefreshCadence.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-01T12:00:00.000Z");

function account(overrides: Partial<CadenceAccountView> = {}): CadenceAccountView {
  return {
    id: "acct-1",
    user_id: "owner-1",
    platform: "facebook",
    token_expires_at: null,
    is_active: true,
    needs_reauth: false,
    ...overrides,
  };
}

/**
 * One cadence bookkeeping row.
 *
 * The defaults mirror the RPC's own behaviour: a row's last outcome IS its
 * last success when the only outcome recorded was a successful one.
 */
function cadenceRow(
  socialAccountId: string,
  overrides: Partial<CadenceRowView> = {},
): CadenceRowView {
  const success = overrides.last_success_at ?? null;
  return {
    social_account_id: socialAccountId,
    last_success_at: success,
    last_outcome_at: overrides.last_outcome_at ?? success,
    created_at: overrides.created_at ?? success,
    last_outcome: overrides.last_outcome ?? null,
    last_reason: overrides.last_reason ?? null,
  };
}

// ---------------------------------------------------------------------------
// The setting
// ---------------------------------------------------------------------------

Deno.test("an absent setting reads as off", () => {
  const parsed = parseProtectedCadenceSettings(null);
  assertEquals(parsed.settings.mode, "off");
  assertEquals(parsed.settings.intervalDays, PROTECTED_CADENCE_DEFAULT_INTERVAL_DAYS);
  assertEquals(parsed.settings.maxPerRun, PROTECTED_CADENCE_DEFAULT_MAX_PER_RUN);
  assertEquals(parsed.valid, false);
});

Deno.test("the three rollout modes are read", () => {
  for (const mode of ["off", "report", "on"] as const) {
    const parsed = parseProtectedCadenceSettings({
      version: 1,
      mode,
      interval_days: 7,
      max_per_run: 1,
    });
    assertEquals(parsed.valid, true);
    assertEquals(parsed.settings.mode, mode);
  }
});

Deno.test("every invalid shape reads as off", () => {
  const invalid: unknown[] = [
    null,
    undefined,
    "on",
    7,
    [],
    {},
    { version: 2, mode: "on", interval_days: 7, max_per_run: 1 },
    { version: 1, mode: "yes", interval_days: 7, max_per_run: 1 },
    { version: 1, mode: "on", interval_days: 0, max_per_run: 1 },
    {
      version: 1,
      mode: "on",
      interval_days: PROTECTED_CADENCE_MAX_INTERVAL_DAYS + 1,
      max_per_run: 1,
    },
    { version: 1, mode: "on", interval_days: 7.5, max_per_run: 1 },
    { version: 1, mode: "on", interval_days: "7", max_per_run: 1 },
    { version: 1, mode: "on", interval_days: 7, max_per_run: 0 },
    {
      version: 1,
      mode: "on",
      interval_days: 7,
      max_per_run: PROTECTED_CADENCE_MAX_MAX_PER_RUN + 1,
    },
    { version: 1, mode: "on", interval_days: 7, max_per_run: 1, latch_expired_grant: true },
    { version: 1, mode: "on", interval_days: 7 },
  ];
  for (const raw of invalid) {
    const parsed = parseProtectedCadenceSettings(raw);
    assertEquals(parsed.settings.mode, "off");
    assertEquals(parsed.valid, false);
  }
});

Deno.test("the interval and the cap are read inside their accepted range", () => {
  const parsed = parseProtectedCadenceSettings({
    version: 1,
    mode: "on",
    interval_days: 30,
    max_per_run: 3,
  });
  assertEquals(parsed.valid, true);
  assertEquals(parsed.settings.intervalDays, 30);
  assertEquals(parsed.settings.maxPerRun, 3);
  // A document without the stamp carries no switch-on anchor.
  assertEquals(parsed.settings.activatedAt, null);
});

Deno.test("the switch-on stamp is read when it is a parseable timestamp", () => {
  const parsed = parseProtectedCadenceSettings({
    version: 1,
    mode: "on",
    interval_days: 7,
    max_per_run: 1,
    activated_at: "2026-11-20T09:00:00.000Z",
  });
  assertEquals(parsed.valid, true);
  assertEquals(parsed.settings.activatedAt, Date.parse("2026-11-20T09:00:00.000Z"));
});

Deno.test("an unreadable switch-on stamp makes the whole document invalid", () => {
  for (const activated_at of [7, true, "not-a-date", "", null]) {
    const parsed = parseProtectedCadenceSettings({
      version: 1,
      mode: "on",
      interval_days: 7,
      max_per_run: 1,
      activated_at,
    });
    assertEquals(parsed.settings.mode, "off");
    assertEquals(parsed.valid, false);
  }
});

// ---------------------------------------------------------------------------
// The candidate
// ---------------------------------------------------------------------------

Deno.test("a protected account with an unknown expiry is a candidate", () => {
  assertEquals(isCadenceCandidate(account(), true), true);
});

Deno.test("a protected account with a known expiry is not a candidate", () => {
  assertEquals(
    isCadenceCandidate(account({ token_expires_at: "2027-01-01T00:00:00.000Z" }), true),
    false,
  );
});

Deno.test("a legacy account with an unknown expiry is not a candidate", () => {
  assertEquals(isCadenceCandidate(account(), false), false);
});

Deno.test("an account that needs a reconnect is not a candidate", () => {
  assertEquals(isCadenceCandidate(account({ needs_reauth: true }), true), false);
});

Deno.test("an inactive account is not a candidate", () => {
  assertEquals(isCadenceCandidate(account({ is_active: false }), true), false);
});

Deno.test("a non-Meta platform is not a candidate", () => {
  assertEquals(isCadenceCandidate(account({ platform: "tiktok" }), true), false);
  assertEquals(isCadenceCandidate(account({ platform: "youtube" }), true), false);
});

// ---------------------------------------------------------------------------
// The clock
// ---------------------------------------------------------------------------

Deno.test("an account without a row is due", () => {
  assertEquals(
    isCadenceAccountDue({
      lastSuccessAt: null,
      hasRow: false,
      lastOutcomeAt: null,
      intervalDays: 7,
      nowMs: NOW,
    }),
    true,
  );
});

Deno.test("an account whose success is older than the interval is due", () => {
  assertEquals(
    isCadenceAccountDue({
      lastSuccessAt: new Date(NOW - 8 * DAY_MS).toISOString(),
      hasRow: true,
      lastOutcomeAt: new Date(NOW - 8 * DAY_MS).toISOString(),
      intervalDays: 7,
      nowMs: NOW,
    }),
    true,
  );
});

Deno.test("an account whose success is inside the interval is not due", () => {
  assertEquals(
    isCadenceAccountDue({
      lastSuccessAt: new Date(NOW - 3 * DAY_MS).toISOString(),
      hasRow: true,
      lastOutcomeAt: new Date(NOW - 3 * DAY_MS).toISOString(),
      intervalDays: 7,
      nowMs: NOW,
    }),
    false,
  );
});

Deno.test("an account whose success is exactly at the interval is not due", () => {
  assertEquals(
    isCadenceAccountDue({
      lastSuccessAt: new Date(NOW - 7 * DAY_MS).toISOString(),
      hasRow: true,
      lastOutcomeAt: new Date(NOW - 7 * DAY_MS).toISOString(),
      intervalDays: 7,
      nowMs: NOW,
    }),
    false,
  );
});

Deno.test("an account that was attempted and never succeeded stays due", () => {
  assertEquals(
    isCadenceAccountDue({
      lastSuccessAt: null,
      hasRow: true,
      lastOutcomeAt: new Date(NOW - 3 * DAY_MS).toISOString(),
      intervalDays: 7,
      nowMs: NOW,
    }),
    true,
  );
});

Deno.test("an account that was attempted recently waits for the retry backoff", () => {
  // A deferral must not take the single cadence slot again on the next run.
  assertEquals(
    isCadenceAccountDue({
      lastSuccessAt: null,
      hasRow: true,
      lastOutcomeAt: new Date(NOW - 60 * 60 * 1000).toISOString(),
      intervalDays: 7,
      nowMs: NOW,
    }),
    false,
  );
  // After the backoff it is due again, so the retry is never lost.
  assertEquals(
    isCadenceAccountDue({
      lastSuccessAt: null,
      hasRow: true,
      lastOutcomeAt: new Date(NOW - (PROTECTED_CADENCE_RETRY_BACKOFF_DAYS + 1) * DAY_MS).toISOString(),
      intervalDays: 7,
      nowMs: NOW,
    }),
    true,
  );
});

// ---------------------------------------------------------------------------
// The order and the cap
// ---------------------------------------------------------------------------

Deno.test("never recorded comes first, then the oldest recorded outcome", () => {
  const accounts = [
    account({ id: "recent" }),
    account({ id: "never" }),
    account({ id: "oldest" }),
  ];
  const rows = [
    cadenceRow("recent", { last_success_at: new Date(NOW - 2 * DAY_MS).toISOString() }),
    cadenceRow("oldest", { last_success_at: new Date(NOW - 20 * DAY_MS).toISOString() }),
  ];
  const due = dueCadenceAccounts({
    accounts,
    rows,
    grantExpiries: new Map(),
    intervalDays: 7,
    nowMs: NOW,
    isProtected: () => true,
  });
  // "recent" was reconciled inside the interval, so it is not due at all.
  assertEquals(due.map((entry) => entry.id), ["never", "oldest"]);
});

Deno.test("two recorded accounts are ordered by their recorded outcome", () => {
  const accounts = [
    account({ id: "newer" }),
    account({ id: "older" }),
  ];
  const rows = [
    cadenceRow("newer", { last_success_at: new Date(NOW - 10 * DAY_MS).toISOString() }),
    cadenceRow("older", { last_success_at: new Date(NOW - 19 * DAY_MS).toISOString() }),
  ];
  const due = dueCadenceAccounts({
    accounts,
    rows,
    grantExpiries: new Map(),
    intervalDays: 7,
    nowMs: NOW,
    isProtected: () => true,
  });
  assertEquals(due.map((entry) => entry.id), ["older", "newer"]);
});

Deno.test("an account whose last outcome is recent goes to the back of the queue", () => {
  // The rotation key is the last OUTCOME, not the last success: an account
  // that keeps deferring or failing has a recent outcome, so the accounts
  // behind it get their turn instead of it holding the single slot forever.
  const accounts = [
    account({ id: "keeps_deferring" }),
    account({ id: "waiting_longer" }),
  ];
  const rows = [
    cadenceRow("keeps_deferring", {
      last_success_at: null,
      last_outcome_at: new Date(NOW - 2 * DAY_MS).toISOString(),
      created_at: new Date(NOW - 30 * DAY_MS).toISOString(),
    }),
    cadenceRow("waiting_longer", {
      last_success_at: null,
      last_outcome_at: new Date(NOW - 20 * DAY_MS).toISOString(),
      created_at: new Date(NOW - 25 * DAY_MS).toISOString(),
    }),
  ];
  const due = dueCadenceAccounts({
    accounts,
    rows,
    grantExpiries: new Map(),
    intervalDays: 7,
    nowMs: NOW,
    isProtected: () => true,
  });
  assertEquals(due.map((entry) => entry.id), ["waiting_longer", "keeps_deferring"]);
});

Deno.test("an account whose bound User grant has already expired is not selected", () => {
  // Nothing renews that grant, only the owner can, so a reconciliation could
  // only defer again. Such an account is reported instead of taking a slot.
  const due = dueCadenceAccounts({
    accounts: [account({ id: "dead_grant" })],
    rows: [],
    grantExpiries: new Map([["dead_grant", new Date(NOW - DAY_MS).toISOString()]]),
    intervalDays: 7,
    nowMs: NOW,
    isProtected: () => true,
  });
  assertEquals(due.length, 0);
});

Deno.test("an account whose grant expires soon is still selected", () => {
  // The grant inside the warning window can still be renewed by a
  // reconciliation: the Page token is re-derived while the grant is live.
  const due = dueCadenceAccounts({
    accounts: [account({ id: "expiring_grant" })],
    rows: [],
    grantExpiries: new Map([["expiring_grant", new Date(NOW + 5 * DAY_MS).toISOString()]]),
    intervalDays: 7,
    nowMs: NOW,
    isProtected: () => true,
  });
  assertEquals(due.map((entry) => entry.id), ["expiring_grant"]);
});

Deno.test("an account with an unknown grant expiry is still selected", () => {
  const due = dueCadenceAccounts({
    accounts: [account({ id: "unknown_grant" })],
    rows: [],
    grantExpiries: new Map([["unknown_grant", null]]),
    intervalDays: 7,
    nowMs: NOW,
    isProtected: () => true,
  });
  assertEquals(due.map((entry) => entry.id), ["unknown_grant"]);
});

Deno.test("a candidate that is not due is not selected", () => {
  const due = dueCadenceAccounts({
    accounts: [account({ id: "fresh" })],
    rows: [
      cadenceRow("fresh", { last_success_at: new Date(NOW - 1 * DAY_MS).toISOString() }),
    ],
    grantExpiries: new Map(),
    intervalDays: 7,
    nowMs: NOW,
    isProtected: () => true,
  });
  assertEquals(due.length, 0);
});

Deno.test("a legacy account is never selected", () => {
  const due = dueCadenceAccounts({
    accounts: [account({ id: "legacy" })],
    rows: [],
    grantExpiries: new Map(),
    intervalDays: 7,
    nowMs: NOW,
    isProtected: () => false,
  });
  assertEquals(due.length, 0);
});

Deno.test("the cap keeps the order and never exceeds the cap", () => {
  const accounts = [
    account({ id: "first" }),
    account({ id: "second" }),
    account({ id: "third" }),
  ];
  const selected = capCadenceSelection(accounts, 1);
  assertEquals(selected.map((entry) => entry.id), ["first"]);
  assertEquals(capCadenceSelection(accounts, 3).length, 3);
  assertEquals(capCadenceSelection(accounts, 0).length, 0);
});

Deno.test("the age of the oldest recorded success is reported in whole days", () => {
  const due = [account({ id: "old" }), account({ id: "never" })];
  const rows = [
    cadenceRow("old", { last_success_at: new Date(NOW - 9.5 * DAY_MS).toISOString() }),
    cadenceRow("never", { last_success_at: null }),
  ];
  // "never" has no recorded success, so only "old" contributes.
  assertEquals(oldestDueDays({ due, rows, nowMs: NOW }), 9);
});

Deno.test("an account that was never reconciled successfully is measured from its row's creation", () => {
  // The accounts that have waited longest are exactly the ones the number
  // must report: a row without a success is measured from its created_at.
  const due = [account({ id: "never_succeeded" })];
  const rows = [
    cadenceRow("never_succeeded", {
      last_success_at: null,
      created_at: new Date(NOW - 12 * DAY_MS).toISOString(),
    }),
  ];
  assertEquals(oldestDueDays({ due, rows, nowMs: NOW }), 12);
});

Deno.test("an account with no row at all contributes nothing when no anchor exists", () => {
  const due = [account({ id: "no_row" })];
  assertEquals(oldestDueDays({ due, rows: [], nowMs: NOW }), 0);
});

Deno.test("an account with no row measures age from the later of activatedAt and binding createdAt", () => {
  const due = [account({ id: "pre_activation" }), account({ id: "post_activation" })];
  const bindingCreatedAt = new Map<string, string | null>([
    ["pre_activation", new Date(NOW - 20 * DAY_MS).toISOString()],
    ["post_activation", new Date(NOW - 5 * DAY_MS).toISOString()],
  ]);
  // pre_activation was linked 20d ago, activated 10d ago -> waits 10d.
  // post_activation was linked 5d ago, activated 10d ago -> waits 5d.
  assertEquals(
    oldestDueDays({
      due,
      rows: [],
      nowMs: NOW,
      activatedAtMs: NOW - 10 * DAY_MS,
      bindingCreatedAt,
    }),
    10,
  );
  // Without activatedAt (report mode), binding createdAt still reports 20d.
  assertEquals(
    oldestDueDays({
      due,
      rows: [],
      nowMs: NOW,
      activatedAtMs: null,
      bindingCreatedAt,
    }),
    20,
  );
});

Deno.test("scopeCadenceRowToBinding discards pre-relink rows and normalizes pre-relink refreshed rows after Story deferral", () => {
  const bindingCreatedAt = new Date(NOW - 5 * DAY_MS).toISOString();
  // An old row whose last outcome predates the new binding is discarded whole.
  const oldRow = cadenceRow("acct-1", {
    last_success_at: new Date(NOW - 6 * DAY_MS).toISOString(),
    last_outcome_at: new Date(NOW - 6 * DAY_MS).toISOString(),
    last_outcome: "committed_failure",
  });
  assertEquals(scopeCadenceRowToBinding(oldRow, bindingCreatedAt), undefined);

  // A Story guard deferral after relinking moved last_outcome_at, but the
  // old last_success_at must still be cleared.
  const storyAfterRelink = cadenceRow("acct-1", {
    last_success_at: new Date(NOW - 10 * DAY_MS).toISOString(),
    last_outcome_at: new Date(NOW - 1 * DAY_MS).toISOString(),
    last_outcome: "deferred",
    last_reason: "story_job_in_flight",
  });
  const scoped = scopeCadenceRowToBinding(storyAfterRelink, bindingCreatedAt);
  assertEquals(scoped?.last_success_at, null);
  assertEquals(scoped?.last_outcome, "deferred");

  // F3: A pre-relink 'refreshed' outcome whose last_outcome_at was rotated by
  // a Story guard deferral must normalize to a guard-only deferral while
  // preserving last_outcome_at for queue backoff, keeping the grace period.
  const rotatedOutcomeAt = new Date(NOW - 1 * DAY_MS).toISOString();
  const refreshedThenStoryDeferred = cadenceRow("acct-1", {
    last_success_at: new Date(NOW - 10 * DAY_MS).toISOString(),
    last_outcome_at: rotatedOutcomeAt,
    last_outcome: "refreshed",
    last_reason: null,
  });
  const normalizedPreRelink = scopeCadenceRowToBinding(refreshedThenStoryDeferred, bindingCreatedAt);
  assertEquals(normalizedPreRelink?.last_success_at, null);
  assertEquals(normalizedPreRelink?.last_outcome, "deferred");
  assertEquals(normalizedPreRelink?.last_reason, "story_job_in_flight");
  assertEquals(normalizedPreRelink?.last_outcome_at, rotatedOutcomeAt);
  assertEquals(isStoryGuardOnlyRow(normalizedPreRelink), true);

  // Also normalize if last_outcome is 'refreshed' with last_success_at already cleared.
  const clearedSuccessRefreshed = cadenceRow("acct-1", {
    last_success_at: null,
    last_outcome_at: rotatedOutcomeAt,
    last_outcome: "refreshed",
    last_reason: null,
  });
  const normalizedCleared = scopeCadenceRowToBinding(clearedSuccessRefreshed, bindingCreatedAt);
  assertEquals(normalizedCleared?.last_outcome, "deferred");
  assertEquals(normalizedCleared?.last_reason, "story_job_in_flight");
  assertEquals(isStoryGuardOnlyRow(normalizedCleared), true);

  // A settled failure recorded AFTER relinking keeps its failure outcome while
  // clearing the pre-relink success timestamp.
  const failureAfterRelink = cadenceRow("acct-1", {
    last_success_at: new Date(NOW - 10 * DAY_MS).toISOString(),
    last_outcome_at: rotatedOutcomeAt,
    last_outcome: "committed_failure",
    last_reason: "provider_invalid_grant",
  });
  const scopedFailure = scopeCadenceRowToBinding(failureAfterRelink, bindingCreatedAt);
  assertEquals(scopedFailure?.last_success_at, null);
  assertEquals(scopedFailure?.last_outcome, "committed_failure");
  assertEquals(isStoryGuardOnlyRow(scopedFailure), false);
});

Deno.test("oldestDueDays clamps pre-relink row created_at to the current binding anchor", () => {
  const due = [account({ id: "relinked" })];
  const rows = [
    cadenceRow("relinked", {
      last_success_at: null,
      last_outcome_at: new Date(NOW - 1 * DAY_MS).toISOString(),
      created_at: new Date(NOW - 25 * DAY_MS).toISOString(),
      last_outcome: "deferred",
      last_reason: "story_job_in_flight",
    }),
  ];
  const bindingCreatedAt = new Map<string, string | null>([
    ["relinked", new Date(NOW - 3 * DAY_MS).toISOString()],
  ]);
  // Pre-relink created_at (25d) must not inflate age past the 3d binding anchor.
  assertEquals(
    oldestDueDays({
      due,
      rows,
      nowMs: NOW,
      activatedAtMs: NOW - 10 * DAY_MS,
      bindingCreatedAt,
    }),
    3,
  );
  // When activation happened after the binding, Math.max(activatedAt, linkedAt) wins.
  assertEquals(
    oldestDueDays({
      due,
      rows,
      nowMs: NOW,
      activatedAtMs: NOW - 2 * DAY_MS,
      bindingCreatedAt,
    }),
    2,
  );
});

// ---------------------------------------------------------------------------
// The health definition
// ---------------------------------------------------------------------------

Deno.test("a legacy account keeps the existing health rule", () => {
  const healthy = classifyAccountHealth({
    tokenExpiresAt: new Date(NOW + DAY_MS).toISOString(),
    needsReauth: false,
    isProtected: false,
    hasCadenceRow: false,
    lastSuccessAt: null,
    intervalDays: 7,
    nowMs: NOW,
  });
  assertEquals(healthy.healthy, true);
  assertEquals(healthy.expired, false);

  const expired = classifyAccountHealth({
    tokenExpiresAt: new Date(NOW - DAY_MS).toISOString(),
    needsReauth: false,
    isProtected: false,
    hasCadenceRow: false,
    lastSuccessAt: null,
    intervalDays: 7,
    nowMs: NOW,
  });
  assertEquals(expired.healthy, false);
  assertEquals(expired.expired, true);

  // A legacy account without an expiry has always counted as expired.
  const unknown = classifyAccountHealth({
    tokenExpiresAt: null,
    needsReauth: false,
    isProtected: false,
    hasCadenceRow: false,
    lastSuccessAt: null,
    intervalDays: 7,
    nowMs: NOW,
  });
  assertEquals(unknown.healthy, false);
  assertEquals(unknown.expired, true);
});

Deno.test("a protected account with a known expiry keeps the existing rule", () => {
  const healthy = classifyAccountHealth({
    tokenExpiresAt: new Date(NOW + DAY_MS).toISOString(),
    needsReauth: false,
    isProtected: true,
    hasCadenceRow: false,
    lastSuccessAt: null,
    intervalDays: 7,
    nowMs: NOW,
  });
  assertEquals(healthy.healthy, true);
  assertEquals(healthy.expired, false);

  // A KNOWN expiry that has passed is expired like any other account, so it
  // lands in the expiry totals instead of lowering the score without a reason.
  const expired = classifyAccountHealth({
    tokenExpiresAt: new Date(NOW - DAY_MS).toISOString(),
    needsReauth: false,
    isProtected: true,
    hasCadenceRow: false,
    lastSuccessAt: null,
    intervalDays: 7,
    nowMs: NOW,
  });
  assertEquals(expired.healthy, false);
  assertEquals(expired.expired, true);
  assertEquals(expired.protectedStale, false);
});

Deno.test("a protected account with an unknown expiry is never expired", () => {
  const classification = classifyAccountHealth({
    tokenExpiresAt: null,
    needsReauth: false,
    isProtected: true,
    hasCadenceRow: true,
    lastSuccessAt: new Date(NOW - DAY_MS).toISOString(),
    intervalDays: 7,
    nowMs: NOW,
  });
  assertEquals(classification.expired, false);
  assertEquals(classification.healthy, true);
  assertEquals(classification.protectedStale, false);
});

Deno.test("a protected account with an unknown expiry and no row is not stale", () => {
  // There is no evidence that it is stale, so an unknown expiry alone never
  // trips the health alert.
  const classification = classifyAccountHealth({
    tokenExpiresAt: null,
    needsReauth: false,
    isProtected: true,
    hasCadenceRow: false,
    lastSuccessAt: null,
    intervalDays: 7,
    nowMs: NOW,
  });
  assertEquals(classification.healthy, true);
  assertEquals(classification.expired, false);
  assertEquals(classification.protectedStale, false);
});

Deno.test("the no-row pass holds only until the grace anchor is over", () => {
  const anchor = NOW - 10 * DAY_MS;
  const input = {
    tokenExpiresAt: null,
    needsReauth: false,
    isProtected: true,
    hasCadenceRow: false,
    lastSuccessAt: null,
    intervalDays: 7,
    nowMs: NOW,
  };

  // Inside the grace the unreconciled account stays healthy.
  const inside = classifyAccountHealth({ ...input, graceAnchorMs: anchor });
  assertEquals(inside.healthy, true);
  assertEquals(inside.protectedStale, false);

  // Twice the interval after the anchor the account has had its chance: an
  // account the cadence never reached is reported stale instead of staying
  // healthy forever.
  const over = classifyAccountHealth({ ...input, graceAnchorMs: anchor, nowMs: NOW + 5 * DAY_MS });
  assertEquals(over.healthy, false);
  assertEquals(over.expired, false);
  assertEquals(over.protectedStale, true);
});

Deno.test("a NULL grace anchor keeps the unconditional pass", () => {
  // No stamp, or an account the cadence is never responsible for: the pass
  // stays unconditional.
  const classification = classifyAccountHealth({
    tokenExpiresAt: null,
    needsReauth: false,
    isProtected: true,
    hasCadenceRow: false,
    lastSuccessAt: null,
    intervalDays: 7,
    nowMs: NOW,
    graceAnchorMs: null,
  });
  assertEquals(classification.healthy, true);
  assertEquals(classification.protectedStale, false);
});

Deno.test("a row that records only a Story-guard deferral keeps its grace", () => {
  // The guard deferral is the queue rotating, not an attempt: the account
  // was skipped because a live job is protected. It is judged by the SAME
  // bounded grace as a no-row account, so it cannot stay healthy forever.
  const anchor = NOW - 10 * DAY_MS;
  const input = {
    tokenExpiresAt: null,
    needsReauth: false,
    isProtected: true,
    hasCadenceRow: true,
    lastSuccessAt: null,
    intervalDays: 7,
    nowMs: NOW,
    graceAnchorMs: anchor,
    storyGuardOnly: true,
  };
  const inside = classifyAccountHealth(input);
  assertEquals(inside.healthy, true);
  assertEquals(inside.protectedStale, false);
  const over = classifyAccountHealth({ ...input, nowMs: NOW + 5 * DAY_MS });
  assertEquals(over.healthy, false);
  assertEquals(over.expired, false);
  assertEquals(over.protectedStale, true);
});

Deno.test("a Story-guard deferral with no grace anchor stays healthy", () => {
  // A pre-stamp document keeps the unconditional pass, whatever the row says.
  const classification = classifyAccountHealth({
    tokenExpiresAt: null,
    needsReauth: false,
    isProtected: true,
    hasCadenceRow: true,
    lastSuccessAt: null,
    intervalDays: 7,
    nowMs: NOW,
    graceAnchorMs: null,
    storyGuardOnly: true,
  });
  assertEquals(classification.healthy, true);
  assertEquals(classification.protectedStale, false);
});

Deno.test("a row that is NOT only a Story-guard deferral is judged by its success", () => {
  // A settled attempt is evidence: a row without a success is stale, and no
  // guard deferral may erase it.
  const classification = classifyAccountHealth({
    tokenExpiresAt: null,
    needsReauth: false,
    isProtected: true,
    hasCadenceRow: true,
    lastSuccessAt: null,
    intervalDays: 7,
    nowMs: NOW,
    storyGuardOnly: false,
  });
  assertEquals(classification.healthy, false);
  assertEquals(classification.protectedStale, true);
});

Deno.test("a row recorded within the grace keeps its own rule after it", () => {
  // The grace is only for the accounts the cadence never reached. A recorded
  // success is judged by its own age, whatever the anchor says.
  const classification = classifyAccountHealth({
    tokenExpiresAt: null,
    needsReauth: false,
    isProtected: true,
    hasCadenceRow: true,
    lastSuccessAt: new Date(NOW - DAY_MS).toISOString(),
    intervalDays: 7,
    nowMs: NOW,
    graceAnchorMs: NOW - 30 * DAY_MS,
  });
  assertEquals(classification.healthy, true);
  assertEquals(classification.protectedStale, false);
});

Deno.test("a legacy account is never affected by the grace anchor", () => {
  const classification = classifyAccountHealth({
    tokenExpiresAt: null,
    needsReauth: false,
    isProtected: false,
    hasCadenceRow: false,
    lastSuccessAt: null,
    intervalDays: 7,
    nowMs: NOW,
    graceAnchorMs: NOW - 40 * DAY_MS,
  });
  assertEquals(classification.healthy, false);
  assertEquals(classification.expired, true);
  assertEquals(classification.protectedStale, false);
});

Deno.test("a protected account whose last success is older than twice the interval is stale", () => {
  const classification = classifyAccountHealth({
    tokenExpiresAt: null,
    needsReauth: false,
    isProtected: true,
    hasCadenceRow: true,
    lastSuccessAt: new Date(NOW - 15 * DAY_MS).toISOString(),
    intervalDays: 7,
    nowMs: NOW,
  });
  assertEquals(classification.healthy, false);
  assertEquals(classification.protectedStale, true);
});

Deno.test("a protected account whose last success is inside twice the interval is healthy", () => {
  const classification = classifyAccountHealth({
    tokenExpiresAt: null,
    needsReauth: false,
    isProtected: true,
    hasCadenceRow: true,
    lastSuccessAt: new Date(NOW - 13 * DAY_MS).toISOString(),
    intervalDays: 7,
    nowMs: NOW,
  });
  assertEquals(classification.healthy, true);
  assertEquals(classification.protectedStale, false);
});

Deno.test("a protected account that was attempted and never succeeded is stale", () => {
  const classification = classifyAccountHealth({
    tokenExpiresAt: null,
    needsReauth: false,
    isProtected: true,
    hasCadenceRow: true,
    lastSuccessAt: null,
    intervalDays: 7,
    nowMs: NOW,
  });
  assertEquals(classification.healthy, false);
  assertEquals(classification.protectedStale, true);
});

Deno.test("a protected account that needs a reconnect is never healthy", () => {
  const classification = classifyAccountHealth({
    tokenExpiresAt: null,
    needsReauth: true,
    isProtected: true,
    hasCadenceRow: true,
    lastSuccessAt: new Date(NOW - DAY_MS).toISOString(),
    intervalDays: 7,
    nowMs: NOW,
  });
  assertEquals(classification.healthy, false);
  assertEquals(classification.needsReauth, true);
  assertEquals(classification.expired, false);
});

Deno.test("a non-cadence-eligible protected account with null expiry is classified as stale", () => {
  const classification = classifyAccountHealth({
    tokenExpiresAt: null,
    needsReauth: false,
    isProtected: true,
    cadenceEligible: false,
    hasCadenceRow: false,
    lastSuccessAt: null,
    intervalDays: 7,
    nowMs: NOW,
    graceAnchorMs: null,
  });
  assertEquals(classification.healthy, false);
  assertEquals(classification.expired, false);
  assertEquals(classification.needsReauth, false);
  assertEquals(classification.protectedStale, true);
});

// ---------------------------------------------------------------------------
// The bound grant
// ---------------------------------------------------------------------------

Deno.test("a grant inside the warning window is reported", () => {
  assertEquals(
    isGrantExpiring({
      grantExpiresAt: new Date(NOW + (PROTECTED_CADENCE_GRANT_WARNING_DAYS - 1) * DAY_MS).toISOString(),
      nowMs: NOW,
    }),
    true,
  );
});

Deno.test("a grant that has already expired is reported", () => {
  assertEquals(
    isGrantExpiring({ grantExpiresAt: new Date(NOW - DAY_MS).toISOString(), nowMs: NOW }),
    true,
  );
});

Deno.test("a grant outside the warning window is not reported", () => {
  assertEquals(
    isGrantExpiring({
      grantExpiresAt: new Date(NOW + (PROTECTED_CADENCE_GRANT_WARNING_DAYS + 1) * DAY_MS).toISOString(),
      nowMs: NOW,
    }),
    false,
  );
});

Deno.test("an unknown grant expiry is not reported", () => {
  assertEquals(isGrantExpiring({ grantExpiresAt: null, nowMs: NOW }), false);
});

// ---------------------------------------------------------------------------
// The recorded outcome
// ---------------------------------------------------------------------------

Deno.test("every protected outcome is recorded with its stable reason", () => {
  for (const outcome of PROTECTED_CADENCE_OUTCOMES) {
    const record = cadenceOutcomeRecord({ kind: outcome });
    assertEquals(record.outcome, outcome);
    assertEquals(record.reason, null);
  }
  assertEquals(
    cadenceOutcomeRecord({ kind: "deferred", reason: "page_user_grant_expired" }),
    { outcome: "deferred", reason: "page_user_grant_expired" },
  );
  assertEquals(
    cadenceOutcomeRecord({ kind: "committed_failure", category: "provider_invalid_grant" }),
    { outcome: "committed_failure", reason: "provider_invalid_grant" },
  );
});

Deno.test("a reason the table does not accept is dropped, not refused", () => {
  assertEquals(sanitizeCadenceReason("Page User Grant Expired"), null);
  assertEquals(sanitizeCadenceReason(""), null);
  assertEquals(sanitizeCadenceReason(null), null);
  assertEquals(sanitizeCadenceReason("page_user_grant_expired"), "page_user_grant_expired");
  assertEquals(
    cadenceOutcomeRecord({ kind: "deferred", reason: "Not A Reason" }),
    { outcome: "deferred", reason: null },
  );
});

Deno.test("a row that records only the Story guard is recognised exactly", () => {
  assertEquals(
    isStoryGuardOnlyRow({
      last_success_at: null,
      last_outcome: "deferred",
      last_reason: "story_job_in_flight",
    }),
    true,
  );
  // A successful row, a settled attempt or any other reason is NOT it.
  assertEquals(
    isStoryGuardOnlyRow({
      last_success_at: new Date(NOW - DAY_MS).toISOString(),
      last_outcome: "deferred",
      last_reason: "story_job_in_flight",
    }),
    false,
  );
  assertEquals(
    isStoryGuardOnlyRow({
      last_success_at: null,
      last_outcome: "deferred",
      last_reason: "page_user_grant_expired",
    }),
    false,
  );
  assertEquals(
    isStoryGuardOnlyRow({
      last_success_at: null,
      last_outcome: "refreshed",
      last_reason: null,
    }),
    false,
  );
  assertEquals(isStoryGuardOnlyRow(undefined), false);
  // A row whose read carried no outcome columns is never mistaken for one.
  assertEquals(
    isStoryGuardOnlyRow({ last_success_at: null, last_outcome: null, last_reason: null }),
    false,
  );
});

Deno.test("story deferral retry markers rotate guarded accounts and clear on relink", () => {
  const recentDeferral = new Date(NOW - 2 * 60 * 60 * 1000).toISOString();
  const expiredBackoffDeferral = new Date(NOW - 2 * DAY_MS).toISOString();
  const staleFailureAt = new Date(NOW - 10 * DAY_MS).toISOString();
  const olderFailureAt = new Date(NOW - 5 * DAY_MS).toISOString();
  const bindingAnchor = new Date(NOW - 20 * DAY_MS).toISOString();
  const relinkAnchor = new Date(NOW - 60 * 1000).toISOString();

  // Parser ignores malformed entries and preserves valid markers; serializer prunes expired ones.
  const parsed = parseStoryDeferralMarkers({
    bad: { deferred_at: "not-a-date" },
    wrongAnchorType: { deferred_at: recentDeferral, binding_anchor: 42 },
    expired: {
      deferred_at: new Date(NOW - 40 * DAY_MS).toISOString(),
      binding_anchor: bindingAnchor,
    },
    acct_recent: { deferred_at: recentDeferral, binding_anchor: bindingAnchor },
    acct_rotated: { deferred_at: expiredBackoffDeferral, binding_anchor: bindingAnchor },
    acct_relinked: { deferred_at: recentDeferral, binding_anchor: bindingAnchor },
  });
  assertEquals(parsed.has("bad"), false);
  assertEquals(parsed.has("wrongAnchorType"), false);
  const serialized = serializeStoryDeferralMarkers(parsed, NOW, 30);
  assertEquals("expired" in serialized, false);
  assertEquals("acct_recent" in serialized, true);

  const retryTimestamps = storyDeferralRetryTimestamps(
    parsed,
    new Map([
      ["acct_recent", bindingAnchor],
      ["acct_rotated", bindingAnchor],
      ["acct_relinked", relinkAnchor],
    ]),
  );
  assertEquals(retryTimestamps.get("acct_recent"), recentDeferral);
  assertEquals(retryTimestamps.get("acct_rotated"), expiredBackoffDeferral);
  // Relinking clears pre-relink Story-guard backoff immediately.
  assertEquals(retryTimestamps.has("acct_relinked"), false);

  const due = dueCadenceAccounts({
    accounts: [
      account({ id: "acct_recent" }),
      account({ id: "acct_rotated" }),
      account({ id: "acct_older" }),
      account({ id: "acct_relinked" }),
    ],
    rows: [
      cadenceRow("acct_recent", {
        last_success_at: null,
        last_outcome: "committed_failure",
        last_outcome_at: staleFailureAt,
      }),
      cadenceRow("acct_rotated", {
        last_success_at: null,
        last_outcome: "committed_failure",
        last_outcome_at: staleFailureAt,
      }),
      cadenceRow("acct_older", {
        last_success_at: null,
        last_outcome: "committed_failure",
        last_outcome_at: olderFailureAt,
      }),
    ],
    grantExpiries: new Map(),
    storyDeferralMarkers: retryTimestamps,
    intervalDays: 7,
    nowMs: NOW,
    isProtected: () => true,
  });

  // acct_recent is held out by 1d retry backoff; acct_relinked has no row and goes first;
  // acct_older (5d ago) runs ahead of acct_rotated (stale 10d failure but deferred 2d ago).
  assertEquals(due.map((entry) => entry.id), ["acct_relinked", "acct_older", "acct_rotated"]);
});

Deno.test("story deferral markers ignore _version, require live binding, and clear on same-ms connection_version mismatch", () => {
  const NOW = Date.parse("2026-11-20T12:00:00.000Z");
  const DAY_MS = 24 * 60 * 60 * 1000;
  const sameMsAnchor = new Date(NOW - 5 * DAY_MS).toISOString();
  const recentDeferral = new Date(NOW - 2 * 60 * 60 * 1000).toISOString();

  const parsed = parseStoryDeferralMarkers({
    _version: "cas-v1",
    badVersionType: { deferred_at: recentDeferral, binding_anchor: sameMsAnchor, connection_version: "4" },
    acct_legacy: { deferred_at: recentDeferral, binding_anchor: sameMsAnchor },
    acct_match: { deferred_at: recentDeferral, binding_anchor: sameMsAnchor, connection_version: 4 },
    acct_same_ms_relink: { deferred_at: recentDeferral, binding_anchor: sameMsAnchor, connection_version: 4 },
    acct_unlinked: { deferred_at: recentDeferral, binding_anchor: sameMsAnchor, connection_version: 4 },
  });
  assertEquals(parsed.has("_version"), false);
  assertEquals(parsed.has("badVersionType"), false);

  const serialized = serializeStoryDeferralMarkers(parsed, NOW, 30);
  assertEquals(serialized.acct_match.connection_version, 4);
  assertEquals("connection_version" in serialized.acct_legacy, false);

  const retryTimestamps = storyDeferralRetryTimestamps(
    parsed,
    new Map([
      ["acct_legacy", { bindingAnchor: sameMsAnchor, connectionVersion: 4 }],
      ["acct_match", { bindingAnchor: sameMsAnchor, connectionVersion: 4 }],
      ["acct_same_ms_relink", { bindingAnchor: sameMsAnchor, connectionVersion: 5 }],
    ]),
  );
  assertEquals(retryTimestamps.get("acct_legacy"), recentDeferral);
  assertEquals(retryTimestamps.get("acct_match"), recentDeferral);
  // Same-millisecond relink (connection_version 4 -> 5) clears backoff immediately.
  assertEquals(retryTimestamps.has("acct_same_ms_relink"), false);
  // Unlinked account without a live binding does not keep backoff.
  assertEquals(retryTimestamps.has("acct_unlinked"), false);
});

const V4_ANCHOR = "2026-11-20T00:00:00.000Z";
const V5_ANCHOR = "2026-11-25T00:00:00.000Z";

Deno.test("a delayed marker from a superseded binding never replaces the replacement binding's backoff", () => {
  // Worker 1 read binding v4, the owner relinked to v5, Worker 2 wrote a v5
  // marker, and only THEN did Worker 1's response land with a LATER deferredAt.
  const storedV5: StoryDeferralMarker = {
    deferredAt: "2026-12-01T10:00:00.000Z",
    bindingAnchor: V5_ANCHOR,
    connectionVersion: 5,
  };
  const delayedV4: StoryDeferralMarker = {
    deferredAt: "2026-12-01T11:00:00.000Z",
    bindingAnchor: V4_ANCHOR,
    connectionVersion: 4,
  };
  const merged = mergeStoryDeferralMarkers({
    latestMarkers: new Map([["acct-1", storedV5]]),
    pendingUpdates: new Map([["acct-1", delayedV4]]),
    clearedAccountIds: new Set(),
    selectionMarkers: new Map(),
  });
  assertEquals(merged.get("acct-1"), storedV5);
});

Deno.test("a verified newer-binding marker replaces an older one even when the older marker is clock-skewed later", () => {
  const storedV4Skewed: StoryDeferralMarker = {
    deferredAt: "2026-12-01T23:00:00.000Z",
    bindingAnchor: V4_ANCHOR,
    connectionVersion: 4,
  };
  const verifiedV5: StoryDeferralMarker = {
    deferredAt: "2026-12-01T12:00:00.000Z",
    bindingAnchor: V5_ANCHOR,
    connectionVersion: 5,
  };
  const merged = mergeStoryDeferralMarkers({
    latestMarkers: new Map([["acct-1", storedV4Skewed]]),
    pendingUpdates: new Map([["acct-1", verifiedV5]]),
    clearedAccountIds: new Set(),
    selectionMarkers: new Map(),
  });
  assertEquals(merged.get("acct-1"), verifiedV5);
});

Deno.test("markers on the same binding are ordered by deferredAt", () => {
  const earlier: StoryDeferralMarker = {
    deferredAt: "2026-12-01T10:00:00.000Z",
    bindingAnchor: V5_ANCHOR,
    connectionVersion: 5,
  };
  const later: StoryDeferralMarker = {
    deferredAt: "2026-12-01T11:00:00.000Z",
    bindingAnchor: V5_ANCHOR,
    connectionVersion: 5,
  };
  assertEquals(
    mergeStoryDeferralMarkers({
      latestMarkers: new Map([["acct-1", later]]),
      pendingUpdates: new Map([["acct-1", earlier]]),
      clearedAccountIds: new Set(),
      selectionMarkers: new Map(),
    }).get("acct-1"),
    later,
  );
  assertEquals(
    mergeStoryDeferralMarkers({
      latestMarkers: new Map([["acct-1", earlier]]),
      pendingUpdates: new Map([["acct-1", later]]),
      clearedAccountIds: new Set(),
      selectionMarkers: new Map(),
    }).get("acct-1"),
    later,
  );
});

Deno.test("legacy markers with no connection version fall back to binding anchor order", () => {
  const olderAnchor: StoryDeferralMarker = {
    deferredAt: "2026-12-01T12:00:00.000Z",
    bindingAnchor: V4_ANCHOR,
  };
  const newerAnchor: StoryDeferralMarker = {
    deferredAt: "2026-12-01T10:00:00.000Z",
    bindingAnchor: V5_ANCHOR,
  };
  assertEquals(
    mergeStoryDeferralMarkers({
      latestMarkers: new Map([["acct-1", olderAnchor]]),
      pendingUpdates: new Map([["acct-1", newerAnchor]]),
      clearedAccountIds: new Set(),
      selectionMarkers: new Map(),
    }).get("acct-1"),
    newerAnchor,
  );
  assertEquals(
    mergeStoryDeferralMarkers({
      latestMarkers: new Map([["acct-1", newerAnchor]]),
      pendingUpdates: new Map([["acct-1", olderAnchor]]),
      clearedAccountIds: new Set(),
      selectionMarkers: new Map(),
    }).get("acct-1"),
    newerAnchor,
  );
});

Deno.test("an indeterminate binding order keeps a marker written after this worker's selection", () => {
  // Different binding identities that neither the fence version (one side is a
  // legacy marker with no version) nor the anchor (both unanchored) can order.
  const stored: StoryDeferralMarker = {
    deferredAt: "2026-12-01T10:00:00.000Z",
    bindingAnchor: null,
    connectionVersion: 5,
  };
  const pending: StoryDeferralMarker = {
    deferredAt: "2026-12-01T11:00:00.000Z",
    bindingAnchor: null,
    connectionVersion: null,
  };
  // The stored marker is NOT the one this worker selected: it appeared
  // concurrently, so it survives.
  assertEquals(
    mergeStoryDeferralMarkers({
      latestMarkers: new Map([["acct-1", stored]]),
      pendingUpdates: new Map([["acct-1", pending]]),
      clearedAccountIds: new Set(),
      selectionMarkers: new Map(),
    }).get("acct-1"),
    stored,
  );
  // The stored marker IS the selected one: this worker still owns it.
  assertEquals(
    mergeStoryDeferralMarkers({
      latestMarkers: new Map([["acct-1", stored]]),
      pendingUpdates: new Map([["acct-1", pending]]),
      clearedAccountIds: new Set(),
      selectionMarkers: new Map([["acct-1", stored]]),
    }).get("acct-1"),
    pending,
  );
});

Deno.test("a clear only removes a marker this worker actually selected", () => {
  const selected: StoryDeferralMarker = {
    deferredAt: "2026-12-01T10:00:00.000Z",
    bindingAnchor: V5_ANCHOR,
    connectionVersion: 5,
  };
  const concurrent: StoryDeferralMarker = {
    deferredAt: "2026-12-01T11:00:00.000Z",
    bindingAnchor: V5_ANCHOR,
    connectionVersion: 5,
  };
  assertEquals(
    mergeStoryDeferralMarkers({
      latestMarkers: new Map([["acct-1", selected]]),
      pendingUpdates: new Map(),
      clearedAccountIds: new Set(["acct-1"]),
      selectionMarkers: new Map([["acct-1", selected]]),
    }).has("acct-1"),
    false,
  );
  assertEquals(
    mergeStoryDeferralMarkers({
      latestMarkers: new Map([["acct-1", concurrent]]),
      pendingUpdates: new Map(),
      clearedAccountIds: new Set(["acct-1"]),
      selectionMarkers: new Map([["acct-1", selected]]),
    }).get("acct-1"),
    concurrent,
  );
});

Deno.test("storyDeferralMarkersMatch treats a missing connection version as null", () => {
  const legacy: StoryDeferralMarker = {
    deferredAt: "2026-12-01T10:00:00.000Z",
    bindingAnchor: V5_ANCHOR,
  };
  const explicitNull: StoryDeferralMarker = {
    deferredAt: "2026-12-01T10:00:00.000Z",
    bindingAnchor: V5_ANCHOR,
    connectionVersion: null,
  };
  assertEquals(storyDeferralMarkersMatch(legacy, explicitNull), true);
  assertEquals(storyDeferralMarkersMatch(legacy, undefined), false);
  assertEquals(storyDeferralMarkersMatch(undefined, undefined), false);
  assertEquals(
    storyDeferralMarkersMatch(explicitNull, { ...explicitNull, connectionVersion: 5 }),
    false,
  );
});
