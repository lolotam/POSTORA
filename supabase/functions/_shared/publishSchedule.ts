/**
 * WHEN A POST IS DUE
 * ==================
 *
 * A create asks for one of three things, and the difference matters:
 *
 *   1. **No time at all.** An immediate request is due now. It is stamped with the
 *      instant the request was accepted, and the stamp is the identity of
 *      the attempt, so a row that changed between the create and the
 *      publisher is not published under a decision the customer never made.
 *      WHAT THE ROUTE DOES WITH IT is the route's own answer, and this
 *      module does not decide it: `n8n-api` starts the publish inside the
 *      create call and answers the result of every platform. A partner
 *      `POST /v1/posts` WITHOUT `scheduled_at` does not publish and does not
 *      hand the row to the worker: it PARKS the draft (status `pending`, no
 *      schedule, no acceptance stamp) until `POST /v1/posts/{id}/schedule`
 *      gives it a `scheduled_at` for the sweep to publish when due. Browser
 *      immediate publishing is not this module's path either: the composer
 *      writes its own `publish_requested_at` and starts the publish through
 *      `enqueue-post-publish`. The sweep is the safety net for the routes
 *      that do accept: a row whose handoff was interrupted is picked up by
 *      its schedule or by its acceptance stamp.
 *
 *   2. **A time in the future.** The post is SCHEDULED for that time.
 *
 *   3. **A time that has already come.** The post is PAST. It is NOT an
 *      immediate publish: the row keeps its schedule, the database reserves
 *      the admission day, and the sweep publishes it. A create at 23:58 with
 *      a time of 23:00 therefore does not publish inside the create call, and
 *      the 00:01 sweep publishes it (test 55).
 *
 * WHY THE MODULE EXISTS
 * ---------------------
 *
 * The difference between "due now" and "past" is one comparison, but it is
 * the comparison that decides whether the create call starts a publish at
 * all, and therefore whether a post is counted on the day it was created or
 * on the day it publishes. It is decided here, in one pure place, so the
 * route and the tests read the same rule.
 *
 * The tolerance is the documented exception of test 56: an instant that has
 * come, but only just, is still accepted by the routes that own the
 * tolerance. The stricter MCP reschedule does not own it, and answers
 * `in_past` for the same instant.
 */

/** The five minutes the tolerant routes accept a late instant in. */
export const MCP_PAST_TOLERANCE_MS = 5 * 60 * 1000;

export type PublishTiming =
  /** No time was asked for: the post is due now. */
  | { kind: "due_now"; requestedAt: string }
  /** The time is in the future: the post waits for it. */
  | { kind: "scheduled"; at: string }
  /** The time has come and the tolerance does not cover it. */
  | { kind: "past"; at: string }
  /** The time has come, but the tolerance of the caller covers it. */
  | { kind: "within_tolerance"; at: string }
  /** The time is not a time at all: the database refuses the write. */
  | { kind: "invalid" };

/**
 * The timing of a create, read from the instant the customer asked for.
 *
 * The `now` is an argument and not the clock of the runtime, so the rule can
 * be tested at midnight and on any side of it.
 */
export function publishTiming(
  scheduledAt: string | null | undefined,
  now: Date,
  toleranceMs = 0,
): PublishTiming {
  if (scheduledAt === null || scheduledAt === undefined || scheduledAt === "") {
    return { kind: "due_now", requestedAt: now.toISOString() };
  }
  const instant = Date.parse(scheduledAt);
  if (!Number.isFinite(instant)) return { kind: "invalid" };
  if (instant > now.getTime()) return { kind: "scheduled", at: scheduledAt };
  if (now.getTime() - instant <= toleranceMs) {
    return { kind: "within_tolerance", at: scheduledAt };
  }
  return { kind: "past", at: scheduledAt };
}

/**
 * Whether the create call starts a publish of its own.
 *
 * Only a post that is due now is handed to the publisher from the create
 * call. A post with a time is left to the worker, and the sweep is the
 * safety net for it.
 */
export function startsPublishInCreateCall(timing: PublishTiming): boolean {
  return timing.kind === "due_now";
}
