import assert from "node:assert/strict";
import { test } from "node:test";

import {
  genericQuotaMessage,
  genericQuotaRefusalAnswer,
  quotaRefusalAnswer,
  quotaRefusalCode,
  quotaRefusalStatus,
  readQuotaRefusal,
} from "./quotaRefusal.ts";
import {
  POST_QUOTA_DAILY_EXCEEDED,
  POST_QUOTA_MONTHLY_EXCEEDED,
  POST_RETRY_PENDING,
  POST_SCHEDULE_IN_PAST,
  POST_TRANSITION_NOT_ALLOWED,
  TIKTOK_DAILY_CAP_EXCEEDED,
} from "./postQuotaContract.ts";

const DETAIL = {
  allowed: false,
  mode: "reservation",
  scope: "daily",
  unlimited: false,
  plan_slug: "pro",
  plan_name: "Pro",
  limit_source: "plan",
  timezone: "Asia/Kuwait",
  requested: 1,
  daily: { limit: 30, used: 30, day: "2026-12-04", resets_at: "2026-12-04T21:00:00Z" },
  monthly: { limit: 900, used: 412, month: "2026-12", resets_at: "2026-12-31T21:00:00Z" },
  tiktok: [],
};

function refusal(message: string, details: unknown = DETAIL) {
  return {
    message,
    details: JSON.stringify(details),
  };
}

test("the daily and the monthly refusal share the route code of one fact", () => {
  assert.equal(quotaRefusalCode(POST_QUOTA_DAILY_EXCEEDED), "POST_QUOTA_EXCEEDED");
  assert.equal(quotaRefusalCode(POST_QUOTA_MONTHLY_EXCEEDED), "POST_QUOTA_EXCEEDED");
  assert.equal(quotaRefusalStatus(POST_QUOTA_DAILY_EXCEEDED), 429);
  assert.equal(quotaRefusalStatus(POST_QUOTA_MONTHLY_EXCEEDED), 429);
});

test("the TikTok cap, the past schedule and the queued retry keep their own codes", () => {
  assert.equal(quotaRefusalCode(TIKTOK_DAILY_CAP_EXCEEDED), "TIKTOK_DAILY_CAP_EXCEEDED");
  assert.equal(quotaRefusalCode(POST_SCHEDULE_IN_PAST), "SCHEDULED_AT_IN_PAST");
  assert.equal(quotaRefusalCode(POST_RETRY_PENDING), "POST_RETRY_PENDING");
  assert.equal(quotaRefusalStatus(TIKTOK_DAILY_CAP_EXCEEDED), 429);
  assert.equal(quotaRefusalStatus(POST_SCHEDULE_IN_PAST), 400);
  assert.equal(quotaRefusalStatus(POST_RETRY_PENDING), 409);
});

test("the route the customer calls carries the quota object", () => {
  const parsed = readQuotaRefusal(
    refusal("POST_QUOTA_DAILY_EXCEEDED: Daily post limit reached for 2026-12-04."),
  );
  assert.ok(parsed);
  const answer = quotaRefusalAnswer(parsed);
  assert.equal(answer.status, 429);
  assert.equal(answer.code, "POST_QUOTA_EXCEEDED");
  assert.equal(answer.quota?.daily?.day, "2026-12-04");
  assert.ok(answer.message.includes("Daily post limit reached"));
});

test("the route that holds an API key learns nothing about the account behind it", () => {
  const parsed = readQuotaRefusal(
    refusal("POST_QUOTA_DAILY_EXCEEDED: your Pro plan allows 30 posts per day and 30 are reserved."),
  );
  assert.ok(parsed);
  const answer = genericQuotaRefusalAnswer(parsed);
  assert.equal(answer.status, 429);
  assert.equal(answer.code, "POST_QUOTA_EXCEEDED");
  // No plan, no counts, no timezone, no handle.
  assert.equal(answer.quota, null);
  assert.equal(answer.message.includes("Pro"), false);
  assert.equal(answer.message.includes("30"), false);
  assert.equal(answer.message.includes("Asia/Kuwait"), false);
});

test("the generic message of the TikTok cap names no handle", () => {
  const message = genericQuotaMessage(TIKTOK_DAILY_CAP_EXCEEDED);
  assert.equal(message.includes("@"), false);
  assert.ok(message.includes("TikTok"));
});

test("the generic message of a past schedule and of a queued retry says what to do", () => {
  assert.ok(genericQuotaMessage(POST_SCHEDULE_IN_PAST).includes("future"));
  assert.ok(genericQuotaMessage(POST_RETRY_PENDING).includes("retried"));
});

test("a post that may no longer change state is not answered as a limit that was reached", () => {
  assert.equal(quotaRefusalCode(POST_TRANSITION_NOT_ALLOWED), "POST_TRANSITION_NOT_ALLOWED");
  assert.equal(quotaRefusalStatus(POST_TRANSITION_NOT_ALLOWED), 409);
  assert.equal(genericQuotaMessage(POST_TRANSITION_NOT_ALLOWED), "This post can no longer be changed.");
});

test("the route the customer calls answers a transition refusal with 409 and its own code", () => {
  const parsed = readQuotaRefusal(
    refusal("POST_TRANSITION_NOT_ALLOWED: the post may not change state."),
  );
  assert.ok(parsed);
  const answer = quotaRefusalAnswer(parsed);
  assert.equal(answer.status, 409);
  assert.equal(answer.code, "POST_TRANSITION_NOT_ALLOWED");
  assert.ok(answer.message.includes("may not change state"));
});

test("the partner is told the post is closed, and nothing about the account behind it", () => {
  const parsed = readQuotaRefusal(
    refusal("POST_TRANSITION_NOT_ALLOWED: the post may not change state."),
  );
  assert.ok(parsed);
  const answer = genericQuotaRefusalAnswer(parsed);
  assert.equal(answer.status, 409);
  assert.equal(answer.code, "POST_TRANSITION_NOT_ALLOWED");
  assert.equal(answer.quota, null);
  assert.equal(answer.message, "This post can no longer be changed.");
});

test("an error that names no refusal is not a refusal", () => {
  assert.equal(readQuotaRefusal({ message: "connection reset by peer" }), null);
  assert.equal(readQuotaRefusal(null), null);
});
