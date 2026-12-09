import assert from "node:assert/strict";
import { test } from "node:test";

import {
  parsePostQuotaDbError,
  parsePostQuotaPayload,
  postQuotaResponseFields,
  POST_QUOTA_DAILY_EXCEEDED,
  POST_QUOTA_MONTHLY_EXCEEDED,
  POST_RETRY_PENDING,
  POST_SCHEDULE_IN_PAST,
  POST_TRANSITION_NOT_ALLOWED,
  TIKTOK_DAILY_CAP_EXCEEDED,
} from "./postQuotaContract.ts";

/** The jsonb of section 4.9, as the database sends it. */
const DETAIL = {
  allowed: false,
  mode: "reservation",
  scope: "daily",
  unlimited: false,
  plan_slug: "pro",
  plan_name: "Pro",
  limit_source: "plan",
  timezone: "Asia/Kuwait",
  timezone_source: "profile",
  requested: 1,
  daily: {
    limit: 30,
    used: 30,
    day: "2026-12-04",
    resets_at: "2026-12-04T21:00:00Z",
  },
  monthly: {
    limit: 900,
    used: 412,
    month: "2026-12",
    resets_at: "2026-12-31T21:00:00Z",
  },
  tiktok: [],
};

test("a message that is the code on its own is still a refusal", () => {
  // The message of a raised error may be the code itself with no text
  // behind a colon.
  const parsed = parsePostQuotaDbError({
    message: "POST_QUOTA_DAILY_EXCEEDED",
    details: JSON.stringify(DETAIL),
  });

  assert.ok(parsed);
  assert.equal(parsed.code, POST_QUOTA_DAILY_EXCEEDED);
  // The code is not a sentence of its own, so no sentence is shown for it.
  assert.equal(parsed.message, null);
  assert.equal(parsed.quota?.daily?.limit, 30);
});

test("the daily refusal is read out of the detail of the error", () => {
  const parsed = parsePostQuotaDbError({
    message:
      "POST_QUOTA_DAILY_EXCEEDED: Daily post limit reached: your Pro plan allows 30 posts per day and 30 are already reserved for 2026-12-04 (Asia/Kuwait). Choose another day or upgrade your plan.",
    details: JSON.stringify(DETAIL),
  });

  assert.ok(parsed);
  assert.equal(parsed.code, POST_QUOTA_DAILY_EXCEEDED);
  assert.ok(parsed.message?.startsWith("Daily post limit reached"));
  assert.ok(!parsed.message?.includes("POST_QUOTA_DAILY_EXCEEDED"));
  assert.equal(parsed.quota?.daily?.day, "2026-12-04");
  assert.equal(parsed.quota?.daily?.limit, 30);
  assert.equal(parsed.quota?.daily?.used, 30);
  assert.equal(parsed.quota?.monthly?.month, "2026-12");
  assert.equal(parsed.quota?.plan_name, "Pro");
  assert.equal(parsed.quota?.timezone, "Asia/Kuwait");
});

test("the detail is read when the error carries it as an object", () => {
  const parsed = parsePostQuotaDbError({
    message: "POST_QUOTA_MONTHLY_EXCEEDED: Monthly post limit reached.",
    details: DETAIL,
  });

  assert.ok(parsed);
  assert.equal(parsed.code, POST_QUOTA_MONTHLY_EXCEEDED);
  assert.equal(parsed.quota?.daily?.day, "2026-12-04");
});

test("the monthly refusal is named by its own code", () => {
  const parsed = parsePostQuotaDbError({
    message:
      "POST_QUOTA_MONTHLY_EXCEEDED: Monthly post limit reached: your Pro plan allows 900 posts per month and 900 are already reserved for 2026-12 (Asia/Kuwait).",
    details: JSON.stringify({ ...DETAIL, scope: "monthly" }),
  });

  assert.ok(parsed);
  assert.equal(parsed.code, POST_QUOTA_MONTHLY_EXCEEDED);
  assert.equal(parsed.quota?.scope, "monthly");
});

test("the TikTok cap refusal carries the handle of the account", () => {
  const parsed = parsePostQuotaDbError({
    message:
      "TIKTOK_DAILY_CAP_EXCEEDED: TikTok daily limit reached: @mybrand can take 10 posts per day and 10 are already reserved for 2026-12-04 (Asia/Kuwait).",
    details: JSON.stringify({
      allowed: false,
      mode: "reservation",
      scope: "tiktok_daily",
      limit_source: "plan",
      timezone: "Asia/Kuwait",
      requested: 1,
      account_id: "11111111-1111-1111-1111-111111111111",
      account_handle: "mybrand",
      limit: 10,
      used: 10,
      day: "2026-12-04",
      resets_at: "2026-12-04T21:00:00Z",
      tiktok: [
        {
          account_id: "11111111-1111-1111-1111-111111111111",
          account_handle: "mybrand",
          limit: 10,
          used: 10,
          day: "2026-12-04",
        },
      ],
    }),
  });

  assert.ok(parsed);
  assert.equal(parsed.code, TIKTOK_DAILY_CAP_EXCEEDED);
  assert.equal(parsed.quota?.account_handle, "mybrand");
  assert.equal(parsed.quota?.limit, 10);
  assert.equal(parsed.quota?.used, 10);
  assert.equal(parsed.quota?.day, "2026-12-04");
  assert.equal(parsed.quota?.tiktok.length, 1);
  assert.equal(parsed.quota?.tiktok[0]?.account_handle, "mybrand");
});

test("a past schedule is named by its own code", () => {
  const parsed = parsePostQuotaDbError({
    message: "POST_SCHEDULE_IN_PAST: scheduled_at must be in the future.",
  });

  assert.ok(parsed);
  assert.equal(parsed.code, POST_SCHEDULE_IN_PAST);
  assert.equal(parsed.quota, null);
});

test("a queued retry is named by its own code", () => {
  const parsed = parsePostQuotaDbError({
    message: "POST_RETRY_PENDING: the post is being retried.",
  });

  assert.ok(parsed);
  assert.equal(parsed.code, POST_RETRY_PENDING);
});

test("a refused transition is named by its own code", () => {
  const parsed = parsePostQuotaDbError({
    message: "POST_TRANSITION_NOT_ALLOWED: the post may not change state.",
  });

  assert.ok(parsed);
  assert.equal(parsed.code, POST_TRANSITION_NOT_ALLOWED);
});

test("the legacy daily sentence is still understood", () => {
  const parsed = parsePostQuotaDbError({
    message: "Daily post limit reached. Upgrade your plan or try again tomorrow.",
  });

  assert.ok(parsed);
  assert.equal(parsed.code, POST_QUOTA_DAILY_EXCEEDED);
  assert.equal(parsed.quota, null);
});

test("the legacy monthly sentence is still understood", () => {
  const parsed = parsePostQuotaDbError({
    message: "Monthly post limit reached. Upgrade your plan or wait until next month.",
  });

  assert.ok(parsed);
  assert.equal(parsed.code, POST_QUOTA_MONTHLY_EXCEEDED);
});

test("an error that names no refusal is not a refusal", () => {
  assert.equal(parsePostQuotaDbError({ message: "connection reset by peer" }), null);
  assert.equal(parsePostQuotaDbError(null), null);
  assert.equal(parsePostQuotaDbError(undefined), null);
  assert.equal(parsePostQuotaDbError("Daily post limit reached"), null);
});

test("a detail that is not jsonb leaves the quota empty but keeps the code", () => {
  const parsed = parsePostQuotaDbError({
    message: "POST_QUOTA_DAILY_EXCEEDED: Daily post limit reached.",
    details: "not json at all",
  });

  assert.ok(parsed);
  assert.equal(parsed.code, POST_QUOTA_DAILY_EXCEEDED);
  assert.equal(parsed.quota, null);
});

test("a quota payload of the wrong shape leaves every field empty", () => {
  const quota = parsePostQuotaPayload({ daily: "not a bucket", tiktok: "not a list" });

  assert.ok(quota);
  assert.equal(quota.daily, null);
  assert.equal(quota.monthly, null);
  assert.deepEqual(quota.tiktok, []);
  assert.equal(quota.limit_source, null);
  assert.equal(quota.scope, null);
});

test("the response fields carry the quota object and the code", () => {
  const quota = parsePostQuotaPayload(DETAIL);
  const fields = postQuotaResponseFields(quota, { code: POST_QUOTA_DAILY_EXCEEDED });

  assert.equal(fields.code, POST_QUOTA_DAILY_EXCEEDED);
  assert.equal(fields.quota?.daily?.day, "2026-12-04");
  assert.equal("quota" in fields, true);
});

test("the response fields omit the quota object when there is none", () => {
  const fields = postQuotaResponseFields(null, { code: POST_SCHEDULE_IN_PAST });

  assert.equal(fields.code, POST_SCHEDULE_IN_PAST);
  assert.equal(fields.message, null);
  assert.equal("quota" in fields, false);
});
