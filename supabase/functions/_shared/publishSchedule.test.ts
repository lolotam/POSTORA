import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MCP_PAST_TOLERANCE_MS,
  publishTiming,
  startsPublishInCreateCall,
} from "./publishSchedule.ts";

/** The night of a create that crosses midnight, in a zone ahead of UTC. */
const BEFORE_MIDNIGHT = new Date("2026-12-04T20:58:00.000Z"); // 23:58 in Asia/Kuwait
const AFTER_MIDNIGHT = new Date("2026-12-04T21:01:00.000Z"); // 00:01 in Asia/Kuwait

test("a create without a time is due now and is stamped with that instant", () => {
  const timing = publishTiming(null, BEFORE_MIDNIGHT);
  assert.equal(timing.kind, "due_now");
  assert.equal(timing.kind === "due_now" ? timing.requestedAt : null, BEFORE_MIDNIGHT.toISOString());
  // Only a post that is due now is handed to the publisher from the call.
  assert.equal(startsPublishInCreateCall(timing), true);
});

test("a create with a time in the future waits for it", () => {
  const timing = publishTiming("2026-12-04T21:00:00.000Z", BEFORE_MIDNIGHT);
  assert.equal(timing.kind, "scheduled");
  assert.equal(startsPublishInCreateCall(timing), false);
});

test("a create with a time that has come is NOT an immediate publish (test 55)", () => {
  // Created at 23:58 local with a scheduled_at of 23:00 local: the time has
  // come, so the row keeps its schedule, the database reserves the admission
  // day, and the 00:01 sweep publishes it. The create call starts no publish
  // of its own, so the post is never published twice.
  const timing = publishTiming("2026-12-04T20:00:00.000Z", BEFORE_MIDNIGHT);
  assert.equal(timing.kind, "past");
  assert.equal(startsPublishInCreateCall(timing), false);
});

test("the sweep that publishes after midnight finds the row still scheduled", () => {
  // The same row, read at 00:01 local: the time it carries has come, and the
  // sweep is what publishes it. The create call is long over, and the row is
  // still the one the customer asked for.
  const timing = publishTiming("2026-12-04T20:00:00.000Z", AFTER_MIDNIGHT);
  assert.equal(timing.kind, "past");
  assert.equal(startsPublishInCreateCall(timing), false);
});

test("a create that crosses midnight without a time is still due now", () => {
  // Created at 23:58 local with no time: the post is due now. The worker may
  // pick it up at 00:01 the next day, and the day it counts on is the
  // admission day of the database, not the day of the clock of this module.
  const timing = publishTiming(undefined, BEFORE_MIDNIGHT);
  assert.equal(timing.kind, "due_now");
  assert.equal(startsPublishInCreateCall(timing), true);
});

test("a time that is not a time is refused by the database", () => {
  const timing = publishTiming("not-a-time", BEFORE_MIDNIGHT);
  assert.equal(timing.kind, "invalid");
  assert.equal(startsPublishInCreateCall(timing), false);
});

test("the tolerance accepts an instant that has only just come (test 56)", () => {
  // The tolerant routes accept a move that is inside the five minutes: the
  // move reserves now.
  const twoMinutesAgo = new Date(BEFORE_MIDNIGHT.getTime() - 2 * 60 * 1000);
  const timing = publishTiming(twoMinutesAgo.toISOString(), BEFORE_MIDNIGHT, MCP_PAST_TOLERANCE_MS);
  assert.equal(timing.kind, "within_tolerance");
});

test("the tolerance does not reach an instant that has come further back", () => {
  const sixMinutesAgo = new Date(BEFORE_MIDNIGHT.getTime() - 6 * 60 * 1000);
  const timing = publishTiming(sixMinutesAgo.toISOString(), BEFORE_MIDNIGHT, MCP_PAST_TOLERANCE_MS);
  assert.equal(timing.kind, "past");
});

test("without a tolerance an instant that has come is past", () => {
  // The stricter MCP reschedule owns no tolerance: the same instant that the
  // tolerant routes accept is `in_past` for it.
  const twoMinutesAgo = new Date(BEFORE_MIDNIGHT.getTime() - 2 * 60 * 1000);
  const timing = publishTiming(twoMinutesAgo.toISOString(), BEFORE_MIDNIGHT);
  assert.equal(timing.kind, "past");
});
