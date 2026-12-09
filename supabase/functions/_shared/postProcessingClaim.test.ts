// deno-lint-ignore-file no-explicit-any
import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  actionProcessingRefusalMessage,
  claimPostForActionProcessing,
  claimPostForProcessing,
  CLAIM_INVALID_EXPECTATION_MESSAGE,
  CLAIM_INVALID_SCHEDULE_MESSAGE,
  CLAIM_UNAVAILABLE_MESSAGE,
  readClaimSnapshot,
} from "./postProcessingClaim.ts";

// The claim is a call to the database, not a PostgREST update. What matters
// is which EXPECTATION reaches the database, what the snapshot it answers
// with carries, and what the caller is told when the claim was refused.

function rpcStub(result: unknown, fail = false) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const client = {
    rpc: (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return Promise.resolve(
        fail ? { data: null, error: { message: "connection reset" } } : { data: result, error: null },
      );
    },
  };
  return { client, calls };
}

const CLAIMED = {
  status: "claimed",
  user_id: "user-1",
  platforms: ["instagram"],
  metadata: { selected_account_ids: ["account-1"] },
  scheduled_at: "2026-11-06T10:00:00+00:00",
  publish_requested_at: null,
  retry_request_at: null,
  processing_started_at: "2026-11-06T11:00:00.123456+00:00",
  reservation_at: "2026-11-06T10:00:00+00:00",
  tiktok_reserved_account_ids: null,
  tiktok_allowlist_enforced: false,
};

Deno.test("a publish request claim hands the request to the database", async () => {
  const requestedAt = "2026-11-06T11:00:00+00:00";
  const { client, calls } = rpcStub({ ...CLAIMED, publish_requested_at: requestedAt });
  const outcome = await claimPostForProcessing(client, "post-1", undefined, requestedAt);
  assertEquals(outcome.claimed, true);
  assertEquals(outcome.error, null);
  assertEquals(outcome.reason, null);
  assertEquals(calls, [{
    name: "claim_post_processing",
    args: {
      p_post_id: "post-1",
      p_expected_scheduled_at: null,
      p_expect_unscheduled: false,
      p_expected_publish_requested_at: requestedAt,
    },
  }]);
});

Deno.test("a scheduler claim hands the instant it selected to the database", async () => {
  const scheduledAt = "2026-09-03T14:00:00+00:00";
  const { client, calls } = rpcStub({ ...CLAIMED, scheduled_at: scheduledAt });
  const outcome = await claimPostForProcessing(client, "post-1", scheduledAt);
  assertEquals(outcome.claimed, true);
  assertEquals(calls[0].args.p_expected_scheduled_at, scheduledAt);
  assertEquals(calls[0].args.p_expect_unscheduled, false);
  assertEquals(calls[0].args.p_expected_publish_requested_at, null);
});

Deno.test("an explicit null expectation tells the database the row has no schedule", async () => {
  // The explicit null of the expectation is not the same as no expectation at
  // all: the first says "the row has no schedule", the second says "the caller
  // holds no expectation".
  const { client, calls } = rpcStub({ ...CLAIMED, scheduled_at: null });
  const outcome = await claimPostForProcessing(client, "post-1", null);
  assertEquals(outcome.claimed, true);
  assertEquals(calls[0].args.p_expect_unscheduled, true);
  assertEquals(calls[0].args.p_expected_scheduled_at, null);
});

Deno.test("a caller with no expectation hands no expectation to the database", async () => {
  const { client, calls } = rpcStub(CLAIMED);
  await claimPostForProcessing(client, "post-1");
  assertEquals(calls[0].args.p_expect_unscheduled, false);
  assertEquals(calls[0].args.p_expected_scheduled_at, null);
  assertEquals(calls[0].args.p_expected_publish_requested_at, null);
});

Deno.test("the claim answers with the snapshot the publisher dispatches from", async () => {
  const { client } = rpcStub(CLAIMED);
  const outcome = await claimPostForProcessing(client, "post-1", "2026-11-06T10:00:00+00:00");
  assertEquals(outcome.claimed, true);
  assertEquals(outcome.processingStartedAt, "2026-11-06T11:00:00.123456+00:00");
  assertEquals(outcome.snapshot, {
    userId: "user-1",
    platforms: ["instagram"],
    metadata: { selected_account_ids: ["account-1"] },
    scheduledAt: "2026-11-06T10:00:00+00:00",
    publishRequestedAt: null,
    retryRequestAt: null,
    processingStartedAt: "2026-11-06T11:00:00.123456+00:00",
    reservationAt: "2026-11-06T10:00:00+00:00",
    tiktokReservedAccountIds: null,
    tiktokAllowlistEnforced: false,
  });
});

Deno.test("an empty allowlist stays an empty allowlist and a missing one stays missing", async () => {
  const { client } = rpcStub({
    ...CLAIMED,
    tiktok_reserved_account_ids: [],
    tiktok_allowlist_enforced: true,
  });
  const outcome = await claimPostForProcessing(client, "post-1");
  assertEquals(outcome.snapshot?.tiktokReservedAccountIds, []);
  assertEquals(outcome.snapshot?.tiktokAllowlistEnforced, true);

  const missing = await claimPostForProcessing(rpcStub(CLAIMED).client, "post-1");
  assertEquals(missing.snapshot?.tiktokReservedAccountIds, null);
});

Deno.test("a metadata that is not a document stays empty and is not coerced", async () => {
  const { client } = rpcStub({ ...CLAIMED, metadata: "not an object" });
  const outcome = await claimPostForProcessing(client, "post-1");
  assertEquals(outcome.snapshot?.metadata, null);
});

Deno.test("an already claimed post is refused with the reason of the database", async () => {
  const { client } = rpcStub({ status: "refused", reason: "not_claimable" });
  const outcome = await claimPostForProcessing(client, "post-1", undefined, "2026-11-06T11:00:00Z");
  assertEquals(outcome.claimed, false);
  assertEquals(outcome.error, null);
  assertEquals(outcome.reason, "not_claimable");
  assertEquals(outcome.snapshot, null);
  assertEquals(outcome.processingStartedAt, null);
});

Deno.test("a refusal without a reason is still a refusal", async () => {
  const { client } = rpcStub({ status: "refused" });
  const outcome = await claimPostForProcessing(client, "post-1");
  assertEquals(outcome.claimed, false);
  assertEquals(outcome.reason, "refused");
});

Deno.test("a database error is reported as an error, never as 'not claimed'", async () => {
  // Not-claimed means "someone changed the schedule; skip quietly". An error
  // is a different fact and the caller must be able to tell them apart.
  const { client } = rpcStub(null, true);
  const outcome = await claimPostForProcessing(client, "post-1", "2026-09-03T14:00:00+00:00");
  assertEquals(outcome.claimed, false);
  assertEquals(outcome.error, CLAIM_UNAVAILABLE_MESSAGE);
  assertEquals(outcome.reason, null);
  assertEquals(outcome.snapshot, null);
});

Deno.test("the answer of a failed claim never carries the text of the database", async () => {
  // The text of the database names tables, columns and types. It belongs to
  // the server-side log, never to the body of an answer.
  const { client } = rpcStub(null, true);
  const outcome = await claimPostForProcessing(client, "post-1");
  assertEquals(outcome.error?.includes("connection reset"), false);
  assertEquals(outcome.error, CLAIM_UNAVAILABLE_MESSAGE);
});

Deno.test("a malformed publish request instant is refused before the database is asked", async () => {
  // The expectation reaches the database as a `timestamptz`. A value that is
  // not an instant would come back as a cast error carrying the text of the
  // type the database refused, so it is refused here instead.
  const { client, calls } = rpcStub(CLAIMED);
  const outcome = await claimPostForProcessing(client, "post-1", undefined, "abc");
  assertEquals(outcome.claimed, false);
  assertEquals(outcome.error, CLAIM_INVALID_EXPECTATION_MESSAGE);
  assertEquals(outcome.invalidExpectation, "publish_requested_at");
  assertEquals(calls.length, 0);
});

Deno.test("a malformed scheduled instant is refused before the database is asked", async () => {
  const { client, calls } = rpcStub(CLAIMED);
  const outcome = await claimPostForProcessing(client, "post-1", "not-an-instant");
  assertEquals(outcome.claimed, false);
  assertEquals(outcome.error, CLAIM_INVALID_SCHEDULE_MESSAGE);
  assertEquals(outcome.invalidExpectation, "scheduled_at");
  assertEquals(calls.length, 0);
});

Deno.test("an instant with an offset is accepted and an instant without one is not", async () => {
  // The database compares the expectation with its own clock, so the value
  // has to name the offset it is in.
  const accepted = await claimPostForProcessing(
    rpcStub({ ...CLAIMED, publish_requested_at: "2026-11-06T11:00:00+00:00" }).client,
    "post-1",
    undefined,
    "2026-11-06T11:00:00Z",
  );
  assertEquals(accepted.claimed, true);
  const offset = await claimPostForProcessing(
    rpcStub({ ...CLAIMED, publish_requested_at: "2026-11-06T09:00:00.000000Z" }).client,
    "post-1",
    undefined,
    "2026-11-06T11:00:00+02:00",
  );
  assertEquals(offset.claimed, true);
  const noOffset = await claimPostForProcessing(rpcStub(CLAIMED).client, "post-1", undefined, "2026-11-06T11:00:00");
  assertEquals(noOffset.claimed, false);
  assertEquals(noOffset.invalidExpectation, "publish_requested_at");
});

Deno.test("mismatched claim expectation under guard-off fallthrough restores status and refuses", async () => {
  const restoreOps: Array<{ table: string; update: Record<string, unknown>; eqs: Array<[string, unknown]> }> = [];
  function stubWithRestore(result: Record<string, unknown>, restoreFails = false) {
    return {
      rpc: () => Promise.resolve({ data: result, error: null }),
      from: (table: string) => ({
        update: (update: Record<string, unknown>) => {
          const eqs: Array<[string, unknown]> = [];
          restoreOps.push({ table, update, eqs });
          const chain = {
            eq: (col: string, val: unknown) => {
              eqs.push([col, val]);
              return chain;
            },
            select: () =>
              Promise.resolve(
                restoreFails ? { data: null, error: { message: "db error" } } : { data: [{ id: "post-1" }], error: null },
              ),
          };
          return chain;
        },
      }),
    };
  }

  // Concurrent move to next week while public_guard was false.
  const moved = await claimPostForProcessing(
    stubWithRestore({ ...CLAIMED, scheduled_at: "2026-11-13T10:00:00+00:00" }),
    "post-1",
    "2026-11-06T10:00:00+00:00",
    undefined,
    { previousStatus: "scheduled" },
  );
  assertEquals(moved.claimed, false);
  assertEquals(moved.reason, "schedule_mismatch");
  assertEquals(moved.snapshot, null);
  assertEquals(restoreOps[0], {
    table: "posts",
    update: { status: "scheduled" },
    eqs: [
      ["id", "post-1"],
      ["status", "processing"],
      ["processing_started_at", CLAIMED.processing_started_at],
    ],
  });

  // Concurrent unschedule restores status to 'pending' (matching snapshot.scheduledAt === null).
  const unscheduled = await claimPostForProcessing(
    stubWithRestore({ ...CLAIMED, scheduled_at: null }),
    "post-1",
    "2026-11-06T10:00:00+00:00",
    undefined,
    { previousStatus: "scheduled", previousScheduledAt: "2026-11-06T10:00:00+00:00" },
  );
  assertEquals(unscheduled.claimed, false);
  assertEquals(unscheduled.reason, "schedule_mismatch");
  assertEquals(restoreOps[1].update, { status: "pending" });

  // Concurrent schedule on an initially unscheduled pending row restores to 'scheduled'.
  const newlyScheduled = await claimPostForProcessing(
    stubWithRestore({ ...CLAIMED, scheduled_at: "2026-11-13T10:00:00.000000+00:00" }),
    "post-1",
    null,
    undefined,
    { previousStatus: "pending", previousScheduledAt: null },
  );
  assertEquals(newlyScheduled.claimed, false);
  assertEquals(newlyScheduled.reason, "schedule_mismatch");
  assertEquals(restoreOps[2].update, { status: "scheduled" });

  // Publish request stamp mismatch refuses with request_mismatch.
  const wrongStamp = await claimPostForProcessing(
    stubWithRestore({ ...CLAIMED, publish_requested_at: "2026-11-06T11:00:00.123456+00:00" }),
    "post-1",
    undefined,
    "2026-11-06T11:00:00.000000+00:00",
  );
  assertEquals(wrongStamp.claimed, false);
  assertEquals(wrongStamp.reason, "request_mismatch");

  // Failed fenced restore returns sanitized CLAIM_UNAVAILABLE_MESSAGE.
  const failedRestore = await claimPostForProcessing(
    stubWithRestore({ ...CLAIMED, scheduled_at: "2026-11-13T10:00:00+00:00" }, true),
    "post-1",
    "2026-11-06T10:00:00+00:00",
  );
  assertEquals(failedRestore.claimed, false);
  assertEquals(failedRestore.error, CLAIM_UNAVAILABLE_MESSAGE);
});

Deno.test("the snapshot reader refuses an answer that is not a claim", async () => {
  assertEquals(readClaimSnapshot({ status: "refused", reason: "not_claimable" }), null);
  assertEquals(readClaimSnapshot(null), null);
  assertEquals(readClaimSnapshot("claimed"), null);
});

// ── The claim of an agent action ─────────────────────────────────────────────
//
// The agent route publishes under a lease it took on the post. The lease
// travels with the dispatch, and the database checks it against the durable
// state of the post: a run that lost its lease, or a run whose destinations
// became unsafe after it read its results, publishes nothing.

function actionStub(result: unknown, fail = false) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const client = {
    rpc: (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return Promise.resolve(
        fail ? { data: null, error: { message: "connection reset" } } : { data: result, error: null },
      );
    },
  };
  return { client, calls };
}

const AGENT_CLAIM = {
  postId: "post-1",
  userId: "user-1",
  actionClaimId: "claim-1",
  accountIds: ["account-1"],
};

Deno.test("the agent claim hands the lease and the targets to the database", async () => {
  const { client, calls } = actionStub({
    status: "claimed",
    processing_started_at: "2026-11-18T16:00:00.123456+00:00",
    account_ids: ["account-1"],
    user_id: "user-1",
    platforms: ["tiktok"],
    metadata: {},
    tiktok_reserved_account_ids: ["account-1"],
    tiktok_allowlist_enforced: true,
  });
  const outcome = await claimPostForActionProcessing(client, AGENT_CLAIM);
  assertEquals(outcome.claimed, true);
  assertEquals(calls, [{
    name: "claim_post_action_processing",
    args: {
      p_post_id: "post-1",
      p_user_id: "user-1",
      p_action_claim_id: "claim-1",
      p_target_account_ids: ["account-1"],
    },
  }]);
  // The instant is the one the database stored, read back as it was written:
  // rounded to milliseconds it would be a different instant than the row
  // carries, and the fences that compare the two would not match.
  assertEquals(outcome.processingStartedAt, "2026-11-18T16:00:00.123456+00:00");
  assertEquals(outcome.snapshot?.tiktokReservedAccountIds, ["account-1"]);
  assertEquals(outcome.snapshot?.tiktokAllowlistEnforced, true);
});

Deno.test("a destination that became unsafe refuses the agent claim", async () => {
  // The marker was written after the route read its results, so the route
  // still believed this destination was safe. The database knows better.
  const { client } = actionStub({
    status: "refused",
    reason: "targets_not_admissible",
    blocked: [{ account_id: "account-1", reason: "publish_outcome_protected" }],
  });
  const outcome = await claimPostForActionProcessing(client, AGENT_CLAIM);
  assertEquals(outcome.claimed, false);
  // A refusal is not an error: the database answered, and the answer was no.
  assertEquals(outcome.error, null);
  assertEquals(outcome.reason, "targets_not_admissible");
  assertEquals(outcome.blocked, [{ account_id: "account-1", reason: "publish_outcome_protected" }]);
  assertEquals(outcome.processingStartedAt, null);
});

Deno.test("a lease that is not live is refused, and the caller can say why", async () => {
  const { client } = actionStub({ status: "refused", reason: "claim_not_live" });
  const outcome = await claimPostForActionProcessing(client, AGENT_CLAIM);
  assertEquals(outcome.claimed, false);
  assertEquals(outcome.reason, "claim_not_live");
  assertEquals(actionProcessingRefusalMessage(outcome).includes("no longer holds the post"), true);
});

Deno.test("a refused TikTok cap carries the quota the caller answers with", async () => {
  // The admission of a retry destination refuses with a quota object, so the
  // publisher can answer 429 TIKTOK_DAILY_CAP_EXCEEDED instead of a generic
  // 409 (Appendix A r4805463545).
  const { client } = actionStub({
    status: "refused",
    reason: "tiktok_daily_cap",
    quota: {
      allowed: false,
      scope: "tiktok_daily",
      account_handle: "mybrand",
      limit: 10,
      used: 10,
      day: "2026-12-04",
      tiktok: [],
    },
  });
  const outcome = await claimPostForActionProcessing(client, AGENT_CLAIM);
  assertEquals(outcome.claimed, false);
  assertEquals(outcome.reason, "tiktok_daily_cap");
  assertEquals(outcome.quotaRefusal?.reason, "tiktok_daily_cap");
  assertEquals(
    (outcome.quotaRefusal?.quota as { account_handle?: string })?.account_handle,
    "mybrand",
  );
});

Deno.test("a refusal that is not a quota refusal carries no quota", async () => {
  const { client } = actionStub({ status: "refused", reason: "claim_not_live" });
  const outcome = await claimPostForActionProcessing(client, AGENT_CLAIM);
  assertEquals(outcome.quotaRefusal, null);
});

Deno.test("the refusal names what happened, and never whose", async () => {
  // The message is written to a log and read by an operator, and it travels to
  // the caller: a customer identifier has no place in it.
  const { client } = actionStub({
    status: "refused",
    reason: "targets_not_admissible",
    blocked: [{ account_id: "account-1", reason: "publish_outcome_protected" }],
  });
  const outcome = await claimPostForActionProcessing(client, AGENT_CLAIM);
  const message = actionProcessingRefusalMessage(outcome);
  assertEquals(message.includes("account-1"), false);
  assertEquals(message.includes("unknown"), true);
});

Deno.test("a database error is an error, never a refusal", async () => {
  // The database could not answer. That is not the same fact as "the answer
  // was no", and the caller must be able to tell them apart.
  const { client } = actionStub(null, true);
  const outcome = await claimPostForActionProcessing(client, AGENT_CLAIM);
  assertEquals(outcome.claimed, false);
  assertEquals(outcome.error, CLAIM_UNAVAILABLE_MESSAGE);
  assertEquals(outcome.reason, null);
  assertEquals(outcome.blocked, []);
});
