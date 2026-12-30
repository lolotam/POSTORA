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
  readPostQuotaLockRefusal,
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

// ── Retryable post quota lock refusal (#760) ────────────────────────────────

const LOCK_CONFLICT = {
  error: "This retry was not accepted. Please try again shortly.",
  code: "POST_QUOTA_LOCK_UNAVAILABLE",
  retryable: true,
};
const LOCK_ERROR = {
  code: "PT409",
  message: "POST_QUOTA_LOCK_UNAVAILABLE: the quota row of the user could not be locked; retry the statement.",
};
const LOCK_ERROR_TOKEN_ONLY = {
  code: "PT409",
  message: "POST_QUOTA_LOCK_UNAVAILABLE",
};

const NON_LOCK_FAULTS: Array<[string, Record<string, unknown>]> = [
  ["mode change with PT409 (S18)", { code: "PT409", message: "POST_QUOTA_MODE_CHANGED: the rollout mode changed while the admission waited for the quota row; retry the statement under the new mode." }],
  ["old code 40001 with exact lock message", { code: "40001", message: "POST_QUOTA_LOCK_UNAVAILABLE: the quota row of the user could not be locked; retry the statement." }],
  ["old code 40001 with token-only lock message", { code: "40001", message: "POST_QUOTA_LOCK_UNAVAILABLE" }],
  ["bare 40001", { code: "40001", message: "could not serialize access due to concurrent update" }],
  ["another PT409 family", { code: "PT409", message: "IG_COLLECTION_CLAIM_STALE: stale claim" }],
  ["55P03 lock_not_available", { code: "55P03", message: "POST_QUOTA_LOCK_UNAVAILABLE: lock not available" }],
  ["57014 statement_timeout", { code: "57014", message: "POST_QUOTA_LOCK_UNAVAILABLE: statement timeout" }],
  ["wrong SQLSTATE", { code: "40002", message: "POST_QUOTA_LOCK_UNAVAILABLE: wrong code" }],
  ["missing SQLSTATE", { message: "POST_QUOTA_LOCK_UNAVAILABLE: missing code" }],
  ["missing message under PT409", { code: "PT409" }],
  ["non-string SQLSTATE", { code: ["PT409"], message: "POST_QUOTA_LOCK_UNAVAILABLE" }],
  ["prefixed lookalike token under PT409", { code: "PT409", message: "XPOST_QUOTA_LOCK_UNAVAILABLE: lookalike" }],
  ["extended lookalike token under PT409", { code: "PT409", message: "POST_QUOTA_LOCK_UNAVAILABLE_EXTRA: lookalike" }],
  ["lock text only in details under PT409", { code: "PT409", message: "internal failure", details: "POST_QUOTA_LOCK_UNAVAILABLE: in details" }],
  ["leading whitespace under PT409", { code: "PT409", message: " POST_QUOTA_LOCK_UNAVAILABLE" }],
  ["non-string message under PT409", { code: "PT409", message: 409 }],
];

type ActionStep =
  | { kind: "reply"; data: unknown; error: { message: string; code?: string; details?: string } | null }
  | { kind: "reject"; error: unknown };

function actionSequenceStub(steps: ActionStep[]) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const client = {
    rpc: (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      const step = steps.shift();
      if (!step) throw new Error(`Unexpected extra rpc call: ${name}`);
      if (step.kind === "reject") return Promise.reject(step.error);
      return Promise.resolve({ data: step.data, error: step.error });
    },
  };
  return { client, calls };
}

function lockRefusalOf(outcome: unknown): unknown {
  return (outcome as Record<string, unknown>).lockRefusal;
}

Deno.test("readPostQuotaLockRefusal matches only PT409 token-only or colon forms and rejects 40001 and S18 mode change", () => {
  assertEquals(readPostQuotaLockRefusal(LOCK_ERROR), LOCK_CONFLICT);
  assertEquals(readPostQuotaLockRefusal(LOCK_ERROR_TOKEN_ONLY), LOCK_CONFLICT);
  assertEquals(
    readPostQuotaLockRefusal({
      code: "40001",
      message: "POST_QUOTA_LOCK_UNAVAILABLE: the quota row of the user could not be locked; retry the statement.",
    }),
    null,
    "old SQLSTATE 40001 must be rejected (no dual-code compatibility)",
  );
  assertEquals(
    readPostQuotaLockRefusal({
      code: "PT409",
      message: "POST_QUOTA_MODE_CHANGED: the rollout mode changed while the admission waited for the quota row; retry the statement under the new mode.",
    }),
    null,
    "S18 POST_QUOTA_MODE_CHANGED must never map to POST_QUOTA_LOCK_UNAVAILABLE",
  );
  for (const [label, fault] of NON_LOCK_FAULTS) {
    assertEquals(readPostQuotaLockRefusal(fault), null, label);
  }
});

Deno.test("#795: mutating one lock conflict cannot change a later response", () => {
  const first = readPostQuotaLockRefusal(LOCK_ERROR);
  assertEquals(first, LOCK_CONFLICT);
  if (!first) throw new Error("Expected a lock conflict");
  const original = first.error;
  try {
    Reflect.set(first, "error", "changed by the first caller");
    assertEquals(readPostQuotaLockRefusal(LOCK_ERROR_TOKEN_ONLY), LOCK_CONFLICT);
  } finally {
    if (first.error !== original) Reflect.set(first, "error", original);
  }
});

Deno.test("S3: action claim lock refusal exposes typed lockRefusal without snapshot, then fresh claim succeeds", async () => {
  const stamp = "2026-12-23T12:00:00.654321+00:00";
  const { client, calls } = actionSequenceStub([
    { kind: "reply", data: null, error: LOCK_ERROR },
    {
      kind: "reply",
      data: {
        status: "claimed",
        processing_started_at: stamp,
        user_id: "user-1",
        platforms: ["tiktok"],
        metadata: {},
        tiktok_reserved_account_ids: ["account-1"],
        tiktok_allowlist_enforced: true,
      },
      error: null,
    },
  ]);

  const first = await claimPostForActionProcessing(client, AGENT_CLAIM);
  assertEquals(first.claimed, false);
  assertEquals(first.error, null);
  assertEquals(first.reason, null);
  assertEquals(first.blocked, []);
  assertEquals(first.processingStartedAt, null);
  assertEquals(first.snapshot, null);
  assertEquals(first.quotaRefusal, null);
  assertEquals(lockRefusalOf(first), LOCK_CONFLICT);
  assertEquals(calls, [{
    name: "claim_post_action_processing",
    args: {
      p_post_id: "post-1",
      p_user_id: "user-1",
      p_action_claim_id: "claim-1",
      p_target_account_ids: ["account-1"],
    },
  }]);

  const second = await claimPostForActionProcessing(client, { ...AGENT_CLAIM, actionClaimId: "claim-2" });
  assertEquals(second.claimed, true);
  assertEquals(second.error, null);
  assertEquals(second.reason, null);
  assertEquals(second.processingStartedAt, stamp);
  assertEquals(second.snapshot?.tiktokReservedAccountIds, ["account-1"]);
  assertEquals(second.snapshot?.tiktokAllowlistEnforced, true);
  assertEquals(lockRefusalOf(second), null);
  assertEquals(calls.length, 2);
  assertEquals(calls[1].args.p_action_claim_id, "claim-2");
});

Deno.test("S5: action claim lock held across two leased attempts returns lockRefusal on both", async () => {
  const { client, calls } = actionSequenceStub([
    { kind: "reply", data: null, error: LOCK_ERROR },
    { kind: "reply", data: null, error: LOCK_ERROR_TOKEN_ONLY },
  ]);
  const first = await claimPostForActionProcessing(client, { ...AGENT_CLAIM, actionClaimId: "claim-1" });
  assertEquals(first.claimed, false);
  assertEquals(first.error, null);
  assertEquals(first.quotaRefusal, null);
  assertEquals(lockRefusalOf(first), LOCK_CONFLICT);

  const second = await claimPostForActionProcessing(client, { ...AGENT_CLAIM, actionClaimId: "claim-2" });
  assertEquals(second.claimed, false);
  assertEquals(second.error, null);
  assertEquals(second.quotaRefusal, null);
  assertEquals(lockRefusalOf(second), LOCK_CONFLICT);
  assertEquals(calls.map((c) => c.args.p_action_claim_id), ["claim-1", "claim-2"]);
});

Deno.test("S7: action claim connection error and rejected promise both resolve as generic unavailable", async () => {
  const { client, calls } = actionSequenceStub([
    { kind: "reply", data: null, error: { message: "connection reset" } },
    { kind: "reject", error: new Error("connection reset") },
  ]);
  const returned = await claimPostForActionProcessing(client, AGENT_CLAIM);
  assertEquals(returned.claimed, false);
  assertEquals(returned.error, CLAIM_UNAVAILABLE_MESSAGE);
  assertEquals(returned.reason, null);
  assertEquals(returned.blocked, []);
  assertEquals(returned.processingStartedAt, null);
  assertEquals(returned.snapshot, null);
  assertEquals(returned.quotaRefusal, null);
  assertEquals(lockRefusalOf(returned), null);

  const rejected = await claimPostForActionProcessing(client, { ...AGENT_CLAIM, actionClaimId: "claim-2" });
  assertEquals(rejected.claimed, false);
  assertEquals(rejected.error, CLAIM_UNAVAILABLE_MESSAGE);
  assertEquals(rejected.reason, null);
  assertEquals(rejected.blocked, []);
  assertEquals(rejected.processingStartedAt, null);
  assertEquals(rejected.snapshot, null);
  assertEquals(rejected.quotaRefusal, null);
  assertEquals(lockRefusalOf(rejected), null);
  assertEquals(calls.length, 2);
});

Deno.test("#795: action claim transport rejection logs a fixed diagnostic without raw error text", async () => {
  const { client } = actionSequenceStub([
    { kind: "reject", error: new Error("fixture transport detail one") },
    { kind: "reject", error: "fixture transport detail two" },
  ]);
  const messages: string[] = [];
  const originalError = console.error;
  console.error = (...args) => { messages.push(args.map(String).join(" ")); };
  try {
    await claimPostForActionProcessing(client, AGENT_CLAIM);
    await claimPostForActionProcessing(client, AGENT_CLAIM);
  } finally {
    console.error = originalError;
  }
  assertEquals(messages.length, 2);
  assertEquals(messages.some((message) => message.includes("fixture transport detail")), false);
  assertEquals(messages[0], messages[1]);
  assertEquals(messages[0].includes("[post-processing-claim]"), true);
});

Deno.test("S9: action claim full TikTok cap keeps quotaRefusal and sets lockRefusal to null", async () => {
  const quota = {
    allowed: false,
    scope: "tiktok_daily",
    account_handle: "mybrand",
    limit: 10,
    used: 10,
    day: "2026-12-04",
    tiktok: [],
  };
  const { client } = actionStub({
    status: "refused",
    reason: "tiktok_daily_cap",
    quota,
  });
  const outcome = await claimPostForActionProcessing(client, AGENT_CLAIM);
  assertEquals(outcome.claimed, false);
  assertEquals(outcome.error, null);
  assertEquals(outcome.reason, "tiktok_daily_cap");
  assertEquals(outcome.quotaRefusal, { reason: "tiktok_daily_cap", quota });
  assertEquals(lockRefusalOf(outcome), null);
});

Deno.test("S10: non-lock errors in action claim return generic unavailable and lockRefusal null", async () => {
  for (const [label, fault] of NON_LOCK_FAULTS) {
    const { client, calls } = actionSequenceStub([
      { kind: "reply", data: null, error: fault as { message: string; code?: string; details?: string } },
    ]);
    const outcome = await claimPostForActionProcessing(client, AGENT_CLAIM);
    assertEquals(outcome.claimed, false, label);
    assertEquals(outcome.error, CLAIM_UNAVAILABLE_MESSAGE, label);
    assertEquals(outcome.reason, null, label);
    assertEquals(outcome.blocked, [], label);
    assertEquals(outcome.processingStartedAt, null, label);
    assertEquals(outcome.snapshot, null, label);
    assertEquals(outcome.quotaRefusal, null, label);
    assertEquals(lockRefusalOf(outcome), null, label);
    assertEquals(calls.length, 1, label);
  }
});

Deno.test("S11: after lock refusal, claim_not_live and targets_not_admissible remain ordinary refusals", async () => {
  const { client, calls } = actionSequenceStub([
    { kind: "reply", data: null, error: LOCK_ERROR },
    { kind: "reply", data: { status: "refused", reason: "claim_not_live" }, error: null },
    {
      kind: "reply",
      data: {
        status: "refused",
        reason: "targets_not_admissible",
        blocked: [{ account_id: "account-1", reason: "publish_outcome_protected" }],
      },
      error: null,
    },
  ]);

  const first = await claimPostForActionProcessing(client, { ...AGENT_CLAIM, actionClaimId: "claim-1" });
  assertEquals(lockRefusalOf(first), LOCK_CONFLICT);
  assertEquals(first.reason, null);

  const expired = await claimPostForActionProcessing(client, { ...AGENT_CLAIM, actionClaimId: "claim-2" });
  assertEquals(expired.claimed, false);
  assertEquals(expired.error, null);
  assertEquals(expired.reason, "claim_not_live");
  assertEquals(lockRefusalOf(expired), null);

  const blocked = await claimPostForActionProcessing(client, { ...AGENT_CLAIM, actionClaimId: "claim-3" });
  assertEquals(blocked.claimed, false);
  assertEquals(blocked.error, null);
  assertEquals(blocked.reason, "targets_not_admissible");
  assertEquals(blocked.blocked, [{ account_id: "account-1", reason: "publish_outcome_protected" }]);
  assertEquals(lockRefusalOf(blocked), null);
  assertEquals(calls.length, 3);
});

Deno.test("control: ordinary claim ignores lock-shaped errors and returns generic unavailable", async () => {
  const client = {
    rpc: () => Promise.resolve({ data: null, error: LOCK_ERROR }),
  };
  const outcome = await claimPostForProcessing(client, "post-1", "2026-11-06T10:00:00+00:00");
  assertEquals(outcome.claimed, false);
  assertEquals(outcome.error, CLAIM_UNAVAILABLE_MESSAGE);
  assertEquals(outcome.reason, null);
  assertEquals(outcome.snapshot, null);
  assertEquals("lockRefusal" in outcome, false);
});
