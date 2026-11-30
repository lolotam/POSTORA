import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  cadenceOutcomeRecord,
  capCadenceSelection,
  classifyAccountHealth,
  dueCadenceAccounts,
  isCadenceAccountDue,
  isCadenceCandidate,
  isGrantExpiring,
  oldestDueDays,
  parseProtectedCadenceSettings,
  PROTECTED_CADENCE_DEFAULT_INTERVAL_DAYS,
  PROTECTED_CADENCE_DEFAULT_MAX_PER_RUN,
  PROTECTED_CADENCE_GRANT_WARNING_DAYS,
  PROTECTED_CADENCE_MAX_INTERVAL_DAYS,
  PROTECTED_CADENCE_MAX_MAX_PER_RUN,
  PROTECTED_CADENCE_OUTCOMES,
  sanitizeCadenceReason,
  type CadenceAccountView,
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
    isCadenceAccountDue({ lastSuccessAt: null, hasRow: false, intervalDays: 7, nowMs: NOW }),
    true,
  );
});

Deno.test("an account whose success is older than the interval is due", () => {
  assertEquals(
    isCadenceAccountDue({
      lastSuccessAt: new Date(NOW - 8 * DAY_MS).toISOString(),
      hasRow: true,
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
      intervalDays: 7,
      nowMs: NOW,
    }),
    false,
  );
});

Deno.test("an account that was attempted and never succeeded stays due", () => {
  assertEquals(
    isCadenceAccountDue({ lastSuccessAt: null, hasRow: true, intervalDays: 7, nowMs: NOW }),
    true,
  );
});

// ---------------------------------------------------------------------------
// The order and the cap
// ---------------------------------------------------------------------------

Deno.test("never recorded comes first, then the oldest recorded success", () => {
  const accounts = [
    account({ id: "recent" }),
    account({ id: "never" }),
    account({ id: "oldest" }),
  ];
  const rows = [
    { social_account_id: "recent", last_success_at: new Date(NOW - 2 * DAY_MS).toISOString() },
    { social_account_id: "oldest", last_success_at: new Date(NOW - 20 * DAY_MS).toISOString() },
  ];
  const due = dueCadenceAccounts({
    accounts,
    rows,
    intervalDays: 7,
    nowMs: NOW,
    isProtected: () => true,
  });
  // "recent" was reconciled inside the interval, so it is not due at all.
  assertEquals(due.map((entry) => entry.id), ["never", "oldest"]);
});

Deno.test("two recorded accounts are ordered by their recorded success", () => {
  const accounts = [
    account({ id: "newer" }),
    account({ id: "older" }),
  ];
  const rows = [
    { social_account_id: "newer", last_success_at: new Date(NOW - 10 * DAY_MS).toISOString() },
    { social_account_id: "older", last_success_at: new Date(NOW - 19 * DAY_MS).toISOString() },
  ];
  const due = dueCadenceAccounts({
    accounts,
    rows,
    intervalDays: 7,
    nowMs: NOW,
    isProtected: () => true,
  });
  assertEquals(due.map((entry) => entry.id), ["older", "newer"]);
});

Deno.test("a candidate that is not due is not selected", () => {
  const due = dueCadenceAccounts({
    accounts: [account({ id: "fresh" })],
    rows: [
      { social_account_id: "fresh", last_success_at: new Date(NOW - 1 * DAY_MS).toISOString() },
    ],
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
    { social_account_id: "old", last_success_at: new Date(NOW - 9.5 * DAY_MS).toISOString() },
  ];
  assertEquals(oldestDueDays({ due, rows, nowMs: NOW }), 9);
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
