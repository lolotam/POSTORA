import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { toScheduleInstant } from "./scheduleInstant.ts";

Deno.test("toScheduleInstant resolves naive month-end and Dec 31 boundary crossings in both directions", () => {
  const cases: ReadonlyArray<readonly [input: string, zone: string, expected: string, label: string]> = [
    ["2026-01-31T23:30:00", "America/New_York", "2026-02-01T04:30:00.000Z", "Jan 31 EST crosses into Feb"],
    ["2026-02-28T23:30:00", "America/New_York", "2026-03-01T04:30:00.000Z", "Feb 28 EST crosses into Mar"],
    ["2028-02-29T23:30:00", "America/New_York", "2028-03-01T04:30:00.000Z", "Leap Feb 29 EST crosses into Mar"],
    ["2026-02-01T00:30:00", "Asia/Kuwait", "2026-01-31T21:30:00.000Z", "Feb 1 +03:00 crosses back into Jan"],
    ["2026-03-01T00:30:00", "Asia/Kuwait", "2026-02-28T21:30:00.000Z", "Mar 1 +03:00 crosses back into Feb"],
    ["2026-12-31T23:30:00", "America/New_York", "2027-01-01T04:30:00.000Z", "Dec 31 EST crosses into next year"],
    ["2027-01-01T00:30:00", "Asia/Kuwait", "2026-12-31T21:30:00.000Z", "Jan 1 +03:00 crosses back into Dec 31"],
    ["2026-12-31T23:30:00", "Asia/Kuwait", "2026-12-31T20:30:00.000Z", "Dec 31 +03:00 stays on Dec 31 UTC"],
  ];

  for (const [input, zone, expected, label] of cases) {
    assertEquals(toScheduleInstant(input, zone), expected, label);
  }
});

Deno.test("toScheduleInstant preserves sub-hour offsets in Asia/Kolkata and Asia/Kathmandu", () => {
  const cases: ReadonlyArray<readonly [input: string, zone: string, expected: string]> = [
    ["2026-06-15T12:00:00", "Asia/Kolkata", "2026-06-15T06:30:00.000Z"],
    ["2026-06-15T04:15:00", "Asia/Kolkata", "2026-06-14T22:45:00.000Z"],
    ["2026-06-15T12:00:00", "Asia/Kathmandu", "2026-06-15T06:15:00.000Z"],
    ["2026-12-31T05:30:00", "Asia/Kathmandu", "2026-12-30T23:45:00.000Z"],
  ];

  for (const [input, zone, expected] of cases) {
    assertEquals(toScheduleInstant(input, zone), expected, `${input} in ${zone}`);
  }
});

Deno.test("toScheduleInstant resolves spring-forward gaps past gap start and autumn repeats to earlier instant", () => {
  const cases: ReadonlyArray<readonly [input: string, zone: string, expected: string, label: string]> = [
    // Europe/Berlin 2026-03-29: 02:00 -> 03:00 (gap starts at 01:00Z)
    ["2026-03-29T01:59:00", "Europe/Berlin", "2026-03-29T00:59:00.000Z", "Berlin just before spring gap"],
    ["2026-03-29T02:00:00", "Europe/Berlin", "2026-03-29T01:00:00.000Z", "Berlin gap start resolves to 01:00Z"],
    ["2026-03-29T02:30:00", "Europe/Berlin", "2026-03-29T01:30:00.000Z", "Berlin +30m in gap resolves 30m after gap start"],
    ["2026-03-29T03:00:00", "Europe/Berlin", "2026-03-29T01:00:00.000Z", "Berlin gap end"],
    // Europe/Berlin 2026-10-25: 03:00 CEST (+02:00) -> 02:00 CET (+01:00)
    ["2026-10-25T02:00:00", "Europe/Berlin", "2026-10-25T00:00:00.000Z", "Berlin autumn repeat start picks earlier CEST"],
    ["2026-10-25T02:30:00", "Europe/Berlin", "2026-10-25T00:30:00.000Z", "Berlin autumn repeat middle picks earlier CEST"],
    ["2026-10-25T03:00:00", "Europe/Berlin", "2026-10-25T02:00:00.000Z", "Berlin post-repeat uses CET"],
    // America/New_York 2026-03-08: 02:00 -> 03:00 (gap starts at 07:00Z)
    ["2026-03-08T01:59:00", "America/New_York", "2026-03-08T06:59:00.000Z", "New York just before spring gap"],
    ["2026-03-08T02:00:00", "America/New_York", "2026-03-08T07:00:00.000Z", "New York gap start resolves to 07:00Z"],
    ["2026-03-08T02:30:00", "America/New_York", "2026-03-08T07:30:00.000Z", "New York +30m in gap resolves 30m after gap start"],
    ["2026-03-08T03:00:00", "America/New_York", "2026-03-08T07:00:00.000Z", "New York gap end"],
    // America/New_York 2026-11-01: 02:00 EDT (-04:00) -> 01:00 EST (-05:00)
    ["2026-11-01T01:00:00", "America/New_York", "2026-11-01T05:00:00.000Z", "New York autumn repeat start picks earlier EDT"],
    ["2026-11-01T01:30:00", "America/New_York", "2026-11-01T05:30:00.000Z", "New York autumn repeat middle picks earlier EDT"],
    ["2026-11-01T02:00:00", "America/New_York", "2026-11-01T07:00:00.000Z", "New York post-repeat uses EST"],
    // Pacific/Kwajalein 1969-09-30: 23-hour rollback repeats 20:00 at 09:00Z and 1969-10-01T08:00Z
    ["1969-09-30T20:00:00", "Pacific/Kwajalein", "1969-09-30T09:00:00.000Z", "Kwajalein 23h rollback picks earlier occurrence"],
  ];

  for (const [input, zone, expected, label] of cases) {
    assertEquals(toScheduleInstant(input, zone), expected, label);
  }
});

Deno.test("toScheduleInstant keeps explicit offsets and Z unchanged regardless of zone", () => {
  const values = [
    "2026-12-31T23:30:00Z",
    "2026-12-31T23:30:00z",
    "2026-12-31T23:30:00+03:00",
    "2026-06-15 10:15:00-04:00",
    "2026-06-15T10:15:00+0530",
  ];
  const zones = ["America/New_York", "Asia/Kathmandu", "Europe/Berlin", "UTC", "Invalid/Zone", null];

  for (const value of values) {
    for (const zone of zones) {
      assertEquals(toScheduleInstant(value, zone), value, `${value} with ${String(zone)}`);
    }
  }
});

Deno.test("toScheduleInstant reads naive timestamps as UTC for unknown, empty, or UTC zones", () => {
  for (const zone of ["Invalid/Zone", "Mars/Olympus", "UTC", "", "   ", null, undefined]) {
    assertEquals(
      toScheduleInstant("2026-12-31T23:30:00", zone),
      "2026-12-31T23:30:00.000Z",
      `zone=${String(zone)}`,
    );
  }
});

Deno.test("toScheduleInstant resolves date-only values as midnight in the requested zone", () => {
  const cases: ReadonlyArray<readonly [input: string, zone: string | null | undefined, expected: string]> = [
    ["2027-01-01", "Asia/Kuwait", "2026-12-31T21:00:00.000Z"],
    ["2026-06-15", "Asia/Kolkata", "2026-06-14T18:30:00.000Z"],
    ["2028-02-29", "America/New_York", "2028-02-29T05:00:00.000Z"],
    ["2027-01-01", "UTC", "2027-01-01T00:00:00.000Z"],
    ["2027-01-01", "Invalid/Zone", "2027-01-01T00:00:00.000Z"],
    ["2026-02-30", "Asia/Kuwait", "2026-02-30"],
    ["2026-02-29", "Asia/Kuwait", "2026-02-29"],
  ];

  for (const [input, zone, expected] of cases) {
    assertEquals(toScheduleInstant(input, zone), expected, `${input} in ${String(zone)}`);
  }
});

Deno.test("toScheduleInstant preserves sub-millisecond fractional digits without truncation", () => {
  const cases: ReadonlyArray<readonly [input: string, zone: string, expected: string]> = [
    ["2026-06-15T12:00:00.123456", "Asia/Kolkata", "2026-06-15T06:30:00.123456Z"],
    ["2026-06-15T12:00:00.123456", "UTC", "2026-06-15T12:00:00.123456Z"],
    ["2026-06-15T12:00:00.123456", "Invalid/Zone", "2026-06-15T12:00:00.123456Z"],
    ["2026-06-15T23:59:59.9999999", "UTC", "2026-06-15T23:59:59.9999999Z"],
    ["2026-06-15T23:59:59.123456", "America/New_York", "2026-06-16T03:59:59.123456Z"],
  ];

  for (const [input, zone, expected] of cases) {
    assertEquals(toScheduleInstant(input, zone), expected, `${input} in ${zone}`);
  }
});

Deno.test("toScheduleInstant handles T24:00 end-of-day notation and rejects invalid 24:xx inputs", () => {
  const cases: ReadonlyArray<readonly [input: string, zone: string, expected: string]> = [
    ["2026-06-15T24:00:00", "Asia/Kolkata", "2026-06-15T18:30:00.000Z"],
    ["2026-06-15T24:00", "Asia/Kolkata", "2026-06-15T18:30:00.000Z"],
    ["2026-06-15 24:00:00", "UTC", "2026-06-16T00:00:00.000Z"],
    ["2026-06-15T24:00:00.000000", "Asia/Kolkata", "2026-06-15T18:30:00.000000Z"],
    ["2026-12-31T24:00:00", "Asia/Kuwait", "2026-12-31T21:00:00.000Z"],
    ["2026-06-15T24:01:00", "Asia/Kolkata", "2026-06-15T24:01:00"],
    ["2026-06-15T24:00:01", "Asia/Kolkata", "2026-06-15T24:00:01"],
    ["2026-06-15T24:00:00.001", "Asia/Kolkata", "2026-06-15T24:00:00.001"],
    ["2026-02-30T24:00:00", "Asia/Kolkata", "2026-02-30T24:00:00"],
  ];

  for (const [input, zone, expected] of cases) {
    assertEquals(toScheduleInstant(input, zone), expected, `${input} in ${zone}`);
  }
});

Deno.test("toScheduleInstant accepts space separators, omitted seconds, fractional seconds, and leaves invalid strings unchanged", () => {
  assertEquals(toScheduleInstant("2026-06-15 12:00:00", "Asia/Kolkata"), "2026-06-15T06:30:00.000Z");
  assertEquals(toScheduleInstant("2026-06-15T12:00", "Asia/Kolkata"), "2026-06-15T06:30:00.000Z");
  assertEquals(toScheduleInstant("2026-06-15T12:00:00.250", "Asia/Kolkata"), "2026-06-15T06:30:00.250Z");
  assertEquals(toScheduleInstant("2026-02-30T12:00:00", "America/New_York"), "2026-02-30T12:00:00");
  assertEquals(toScheduleInstant("not-a-date", "America/New_York"), "not-a-date");
});
