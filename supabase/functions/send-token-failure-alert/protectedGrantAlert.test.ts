/**
 * The protected grant alert's contract: service-role authorization, payload
 * validation and the admin email.
 */
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  escapeHtml,
  generateHealthAlertEmail,
  generateProtectedGrantEmail,
  isServiceRoleAuthorization,
  parseHealthAlert,
  parseProtectedGrantAlert,
  PROTECTED_GRANT_ALERT_MAX_ACCOUNTS,
  type ProtectedGrantAlert,
} from "./protectedGrantAlert.ts";

const SERVICE_KEY = "synthetic-service-role-key";
const USER_JWT = "synthetic-user-jwt-not-the-service-key";

function account(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    accountId: "0f1a0001-0000-4000-8000-000000000011",
    platform: "instagram",
    username: "ig_cadence",
    userId: "0f100001-0000-4000-8000-000000000001",
    userEmail: "owner@example.invalid",
    grantExpiresAt: "2027-01-01T00:00:00.000Z",
    ...overrides,
  };
}

Deno.test("only the service role bearer authorizes the grant alert", () => {
  assertEquals(isServiceRoleAuthorization(`Bearer ${SERVICE_KEY}`, SERVICE_KEY), true);
});

Deno.test("an ordinary user JWT is rejected", () => {
  assertEquals(isServiceRoleAuthorization(`Bearer ${USER_JWT}`, SERVICE_KEY), false);
});

Deno.test("an absent, malformed or empty authorization is rejected", () => {
  assertEquals(isServiceRoleAuthorization(null, SERVICE_KEY), false);
  assertEquals(isServiceRoleAuthorization(USER_JWT, SERVICE_KEY), false);
  assertEquals(isServiceRoleAuthorization(`bearer ${SERVICE_KEY}`, SERVICE_KEY), false);
  assertEquals(isServiceRoleAuthorization(`Bearer ${SERVICE_KEY} padding`, SERVICE_KEY), false);
  assertEquals(isServiceRoleAuthorization(`Bearer ${SERVICE_KEY}`, ""), false);
});

Deno.test("a well-formed payload validates and derives its count", () => {
  const parsed = parseProtectedGrantAlert({
    count: 99,
    accounts: [account(), account({ accountId: "0f1a0002-0000-4000-8000-000000000012" })],
    timestamp: "2026-12-01T12:00:00.000Z",
  });
  assertEquals(parsed !== null, true);
  // The count is DERIVED from the validated accounts, never taken from the
  // caller. When totalCount is omitted, it defaults to the validated count.
  assertEquals(parsed!.count, 2);
  assertEquals(parsed!.totalCount, 2);
  assertEquals(parsed!.accounts.length, 2);
  assertEquals(parsed!.timestamp, "2026-12-01T12:00:00.000Z");
});

Deno.test("a capped payload preserves totalCount and refuses invalid counts or >1000 accounts", () => {
  const cappedAccounts = Array.from({ length: PROTECTED_GRANT_ALERT_MAX_ACCOUNTS }, (_, index) =>
    account({ accountId: `0f1a0001-0000-4000-8000-${String(index).padStart(12, "0")}` })
  );
  const parsed = parseProtectedGrantAlert({
    count: PROTECTED_GRANT_ALERT_MAX_ACCOUNTS,
    totalCount: 1250,
    accounts: cappedAccounts,
    timestamp: "2026-12-01T12:00:00.000Z",
  });
  assertEquals(parsed !== null, true);
  assertEquals(parsed!.count, PROTECTED_GRANT_ALERT_MAX_ACCOUNTS);
  assertEquals(parsed!.totalCount, 1250);

  // Over the cap is refused, and totalCount smaller than accounts.length is refused.
  assertEquals(
    parseProtectedGrantAlert({ accounts: [...cappedAccounts, account({ accountId: "extra" })] }),
    null,
  );
  for (const badTotal of [1, -1, 2.5, "10", null]) {
    assertEquals(
      parseProtectedGrantAlert({
        accounts: [account(), account({ accountId: "0f1a0002-0000-4000-8000-000000000012" })],
        totalCount: badTotal,
      }),
      null,
    );
  }
});

Deno.test("a malformed payload is refused whole", () => {
  const malformed: unknown[] = [
    null,
    "alert",
    {},
    { accounts: [] },
    { accounts: "two" },
    { accounts: [account({ accountId: "" })] },
    { accounts: [account({ accountId: 7 })] },
    { accounts: [account({ platform: null })] },
    { accounts: [account({ userId: "  " })] },
    { accounts: [account(), "not-an-object"] },
  ];
  for (const raw of malformed) {
    assertEquals(parseProtectedGrantAlert(raw), null, JSON.stringify(raw));
  }
});

Deno.test("optional fields survive validation", () => {
  const parsed = parseProtectedGrantAlert({
    accounts: [account({ username: null, userEmail: null, grantExpiresAt: null })],
  });
  assertEquals(parsed !== null, true);
  assertEquals(parsed!.accounts[0].username, null);
  assertEquals(parsed!.accounts[0].userEmail, null);
  assertEquals(parsed!.accounts[0].grantExpiresAt, null);
});

Deno.test("the email escapes every cell, including the platform label", () => {
  const alert = parseProtectedGrantAlert({
    accounts: [
      account({
        platform: "<script>alert(1)</script>",
        username: "ignored</td><script>",
        userEmail: "owner@example.invalid<script>",
      }),
    ],
  })!;
  const html = generateProtectedGrantEmail(alert);
  assertEquals(html.includes("<script>"), false);
  assertEquals(html.includes("&lt;script&gt;"), true);
  // The count in the prose comes from the validated accounts.
  assertEquals(html.includes("1 protected account(s)"), true);
  assertEquals(html.includes("Showing the first"), false);
});

Deno.test("the email shows the total count and truncation notice when capped", () => {
  const alert = parseProtectedGrantAlert({
    accounts: [account(), account({ accountId: "0f1a0002-0000-4000-8000-000000000012" })],
    totalCount: 1250,
  })!;
  const html = generateProtectedGrantEmail(alert);
  assertEquals(alert.scanTruncated, false);
  assertEquals(html.includes("1250 protected account(s)"), true);
  assertEquals(html.includes("Showing the first 2 of 1250 affected accounts."), true);
  assertEquals(html.includes("Scan truncated:"), false);
});

Deno.test("the email makes scan truncation explicit and rejects non-boolean scanTruncated", () => {
  assertEquals(
    parseProtectedGrantAlert({
      accounts: [account()],
      scanTruncated: "yes",
    }),
    null,
  );
  const alert = parseProtectedGrantAlert({
    accounts: [account()],
    scanTruncated: true,
  })!;
  assertEquals(alert.scanTruncated, true);
  const html = generateProtectedGrantEmail(alert);
  assertEquals(html.includes("At least 1 protected account(s)"), true);
  assertEquals(html.includes("Scan truncated:"), true);
});

Deno.test("an unparseable grant expiry is shown as given, not as a crash", () => {
  const alert = parseProtectedGrantAlert({
    accounts: [account({ grantExpiresAt: "not-a-date" })],
  })!;
  const html = generateProtectedGrantEmail(alert);
  assertEquals(html.includes("not-a-date"), true);
});

Deno.test("an unrecognised platform is shown verbatim and escaped", () => {
  const alert = parseProtectedGrantAlert({
    accounts: [account({ platform: "beeper" })],
  })!;
  const html = generateProtectedGrantEmail(alert);
  assertEquals(html.includes(">beeper<"), true);
});

Deno.test("an inherited object key as platform never crashes the render", () => {
  // `constructor` resolves to an inherited property of the display-name
  // object: the own-property check must show the raw platform instead.
  const alert = parseProtectedGrantAlert({
    accounts: [account({ platform: "constructor" })],
  })!;
  const html = generateProtectedGrantEmail(alert);
  assertEquals(html.includes(">constructor<"), true);
});

Deno.test("an alert with a known expiry shows its timestamp", () => {
  const alert = parseProtectedGrantAlert({
    accounts: [account()],
  })!;
  const html = generateProtectedGrantEmail(alert);
  assertEquals(html.includes("2027-01-01T00:00:00.000Z"), true);
});

Deno.test("parseHealthAlert accepts the well-formed numbers", () => {
  const parsed = parseHealthAlert({
    healthPercentage: 42,
    threshold: 70,
    totalAccounts: 12,
    healthyCount: 5,
    expiredCount: 6,
    needsReauthCount: 1,
    protectedStaleCount: 2,
    protectedUnreconciledCount: 3,
    grantExpiringCount: 4,
    timestamp: "2026-12-01T12:00:00.000Z",
  });
  assertEquals(parsed !== null, true);
  assertEquals(parsed!.healthPercentage, 42);
  assertEquals(parsed!.grantExpiringCount, 4);
});

Deno.test("parseHealthAlert refuses non-numeric or negative fields", () => {
  const base = {
    healthPercentage: 42,
    threshold: 70,
    totalAccounts: 12,
    healthyCount: 5,
    expiredCount: 6,
    needsReauthCount: 1,
    timestamp: "2026-12-01T12:00:00.000Z",
  };
  for (const override of [
    { healthPercentage: "42" },
    { threshold: -1 },
    { totalAccounts: 12.5 },
    { healthyCount: null },
    { expiredCount: true },
    { needsReauthCount: Number.MAX_SAFE_INTEGER + 1 },
    { protectedStaleCount: "2" },
    { protectedUnreconciledCount: -3 },
    { grantExpiringCount: null },
  ]) {
    assertEquals(parseHealthAlert({ ...base, ...override }), null, JSON.stringify(override));
  }
  assertEquals(parseHealthAlert(null), null);
  assertEquals(parseHealthAlert("alert"), null);
});

Deno.test("escapeHtml covers the markup-significant characters", () => {
  assertEquals(escapeHtml(`<a href="x">&'`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
});

Deno.test("parseHealthAlert validates partial-scan flags and rejects grantDataUnavailable with numeric count", () => {
  const base = {
    healthPercentage: 42,
    threshold: 70,
    totalAccounts: 12,
    healthyCount: 5,
    expiredCount: 6,
    needsReauthCount: 1,
    timestamp: "2026-12-01T12:00:00.000Z",
  };
  const parsedUnavailable = parseHealthAlert({
    ...base,
    protectedStaleCount: 2,
    grantDataUnavailable: true,
    cadenceDataIncomplete: true,
    fleetScanTruncated: true,
  });
  assertEquals(parsedUnavailable !== null, true);
  assertEquals(parsedUnavailable!.grantDataUnavailable, true);
  assertEquals(parsedUnavailable!.grantExpiringCount, undefined);
  assertEquals(parsedUnavailable!.cadenceDataIncomplete, true);
  assertEquals(parsedUnavailable!.fleetScanTruncated, true);

  // Refuses grantDataUnavailable combined with a numeric grantExpiringCount,
  // or non-boolean partial-scan flags.
  assertEquals(
    parseHealthAlert({ ...base, grantDataUnavailable: true, grantExpiringCount: 0 }),
    null,
  );
  for (const override of [
    { grantDataUnavailable: "yes" },
    { grantScanTruncated: 1 },
    { cadenceDataIncomplete: "true" },
    { fleetScanTruncated: null },
  ]) {
    assertEquals(parseHealthAlert({ ...base, ...override }), null, JSON.stringify(override));
  }
});

Deno.test("generateHealthAlertEmail renders unavailability and lower-bound notices cleanly", () => {
  const unavailableHtml = generateHealthAlertEmail(
    parseHealthAlert({
      healthPercentage: 50,
      threshold: 70,
      totalAccounts: 10,
      healthyCount: 5,
      expiredCount: 5,
      needsReauthCount: 0,
      protectedStaleCount: 1,
      grantDataUnavailable: true,
      timestamp: "2026-12-01T12:00:00.000Z",
    })!,
  );
  assertEquals(unavailableHtml.includes("Unavailable (grant read failed)"), true);
  assertEquals(unavailableHtml.includes("Protected grant status unavailable:"), true);
  assertEquals(unavailableHtml.includes("0 protected account(s)"), false);

  const partialZeroHtml = generateHealthAlertEmail(
    parseHealthAlert({
      healthPercentage: 50,
      threshold: 70,
      totalAccounts: 20500,
      healthyCount: 10250,
      expiredCount: 10250,
      needsReauthCount: 0,
      protectedStaleCount: 0,
      grantExpiringCount: 0,
      grantScanTruncated: true,
      cadenceDataIncomplete: true,
      fleetScanTruncated: true,
      timestamp: "2026-12-01T12:00:00.000Z",
    })!,
  );
  assertEquals(partialZeroHtml.includes("≥ 0 (partial scan)"), true);
  assertEquals(partialZeroHtml.includes("≥ 20500 (partial scan)"), true);
  assertEquals(partialZeroHtml.includes("0 (partial — cadence data incomplete)"), true);
  assertEquals(partialZeroHtml.includes("Partial Scan Notice:"), true);

  const partialNonZeroHtml = generateHealthAlertEmail(
    parseHealthAlert({
      healthPercentage: 50,
      threshold: 70,
      totalAccounts: 20001,
      healthyCount: 10000,
      expiredCount: 10001,
      needsReauthCount: 0,
      grantExpiringCount: 3,
      grantScanTruncated: true,
      timestamp: "2026-12-01T12:00:00.000Z",
    })!,
  );
  assertEquals(partialNonZeroHtml.includes("≥ 3 (partial scan)"), true);
  assertEquals(partialNonZeroHtml.includes("At least 3 protected account(s) (partial scan)"), true);
});
