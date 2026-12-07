import { assert, assertEquals, assertInstanceOf } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";
import { CHECK_ONCE_DEADLINE, pollContainer } from "../_shared/metaContainerStatus.ts";
import { CHECK_TIMEOUT_MS } from "./instagramPublish.ts";
import {
  abandonReason,
  accountTiming,
  applyDeferredRowCasFilters,
  checkpointDeferredContainer,
  claimDeferredExecution,
  claimFollowUps,
  FOLLOW_UP_REQUEST_MS,
  followUpTimeoutMs,
  RECORD_RESERVE_MS,
  bufferAfterFinishedMs,
  ContainerStillProcessing,
  DEFERRAL_GIVE_UP_MS,
  type Deferral,
  GIVE_UP_LEASE_MS,
  MIN_CAROUSEL_PUBLISH_LEASE_MS,
  deferrableDeadline,
  deferralGiveUpMessage,
  ensureCarouselPublishLease,
  PUBLISH_RESERVE_MS,
  refuseOnSpentWorker,
  FOLLOW_UP_RESERVE_MS,
  WORKER_LIFETIME_MS,
  withFollowUpsStarted,
  workerPublishDeadline,
  FIRST_RUN_POLL_BUDGET_MS,
  giveUpMessage,
  isPastGiveUp,
  newDeferral,
  nextDeferral,
  ownContainerDeadline,
  STORY_RECOVERY_GRACE_MS,
  storyRecoveryExhausted,
  threadsMediaType,
  pollDeadline,
  readDeferral,
  recordStillProcessing,
  settleResumedDeferredFailure,
  unfinishedError,
  withTerminalErrorMessage,
  withUnresolvedThreadsPublish,
} from "./deferredPublish.ts";

const NOW = new Date("2026-10-29T12:00:00.000Z");

Deno.test("a new deferral is checked in a minute and given up after thirty", () => {
  const deferral = newDeferral("ig_reel", "c-1", NOW);
  assertEquals(deferral, {
    kind: "ig_reel",
    container_id: "c-1",
    attempts: 0,
    first_deferred_at: "2026-10-29T12:00:00.000Z",
    give_up_at: "2026-10-29T12:30:00.000Z",
    next_check_at: "2026-10-29T12:01:00.000Z",
  });
});

Deno.test("each further check counts an attempt and drops the lease", () => {
  const later = new Date("2026-10-29T12:05:00.000Z");
  const next = nextDeferral({ ...newDeferral("threads", "c-2", NOW), claimed_until: "2026-10-29T12:08:00.000Z" }, later);
  assertEquals(next.attempts, 1);
  assertEquals(next.next_check_at, "2026-10-29T12:06:00.000Z");
  assertEquals(next.claimed_until, null);
  assertEquals(next.give_up_at, "2026-10-29T12:30:00.000Z");
});

Deno.test("the deadline is passed at give_up_at, not before", () => {
  const deferral = newDeferral("ig_business_reel", "c-3", NOW);
  assertEquals(isPastGiveUp(deferral, new Date(NOW.getTime() + DEFERRAL_GIVE_UP_MS - 1)), false);
  assertEquals(isPastGiveUp(deferral, new Date(NOW.getTime() + DEFERRAL_GIVE_UP_MS)), true);
  assertEquals(giveUpMessage("threads"), "Threads did not finish processing the video within 30 minutes. Safe to retry.");
});

Deno.test("a resumed run is abandoned past its deadline or once the post has changed", () => {
  const deferral = newDeferral("ig_reel", "c-5", NOW);
  const inTime = new Date(NOW.getTime() + DEFERRAL_GIVE_UP_MS - 1);
  assertEquals(abandonReason(deferral, "processing", inTime), null);
  assertEquals(abandonReason(deferral, "processing", new Date(NOW.getTime() + DEFERRAL_GIVE_UP_MS)), giveUpMessage("ig_reel"));
  assertEquals(abandonReason(deferral, "failed", inTime), "The post was changed while the media was processing. Safe to retry.");
});

Deno.test("a resumed run checks once; a first run waits within its budget", () => {
  assertEquals(pollDeadline(1_000, true), 0);
  assertEquals(pollDeadline(1_000, false), 1_000 + FIRST_RUN_POLL_BUDGET_MS);
});

// Regression, 2026-11-06 post 52af4f1a: Threads, Pinterest and an Instagram story used the whole
// request budget, so the Instagram feed image after them failed before Meta was asked once.
Deno.test("a later account gets its own poll budget, cut to what its worker can still publish", () => {
  const worker = 0;
  const run = { resume: null, deadlineMs: pollDeadline(worker, false), startedAtMs: worker };
  const accountStart = worker + 42_000;
  assertEquals(accountTiming(run, accountStart, worker).deadlineMs, accountStart + FIRST_RUN_POLL_BUDGET_MS);
  const lateStart = worker + 70_000;
  assertEquals(accountTiming(run, lateStart, worker).deadlineMs, worker + WORKER_LIFETIME_MS - PUBLISH_RESERVE_MS);
});

Deno.test("an account starting inside the publish reserve waits for nothing it could not record", () => {
  const worker = 0;
  const spentStart = worker + WORKER_LIFETIME_MS - PUBLISH_RESERVE_MS + 5_000;
  const spent = accountTiming({ resume: null, deadlineMs: pollDeadline(spentStart, false) }, spentStart, worker);
  assertEquals(spent.deadlineMs <= spentStart, true);
});

Deno.test("a resumed run and a run with no deadline keep their own timing per account", () => {
  const resumed = { resume: {} as never, deadlineMs: pollDeadline(0, true), startedAtMs: 0 };
  assertEquals(accountTiming(resumed, 42_000, 0), resumed);
  const unbounded = { resume: null, deadlineMs: Infinity };
  assertEquals(accountTiming(unbounded, 42_000, 0), unbounded);
});

Deno.test("a container this run creates and finishes gets a real bound even on a resumed run", () => {
  // The resumed run's own deadline is check-once; the mirror story container has no later check,
  // so it gets the budget a first run would have, counted from when this request began.
  assertEquals(ownContainerDeadline(pollDeadline(1_000, true), 1_000), 1_000 + FIRST_RUN_POLL_BUDGET_MS);
  // A first run keeps its deadline, so the mirror never outlasts the worker.
  const first = pollDeadline(1_000, false);
  assertEquals(ownContainerDeadline(first, 1_000), first);
  assertEquals(ownContainerDeadline(Infinity, 1_000), Infinity);
});

Deno.test("an abandon may retry an unrecordable story only for the grace window past give-up", () => {
  const deferral = newDeferral("ig_reel", "c1", new Date(0));
  const giveUp = Date.parse(deferral.give_up_at);
  assertEquals(storyRecoveryExhausted(deferral, new Date(giveUp)), false);
  assertEquals(storyRecoveryExhausted(deferral, new Date(giveUp + STORY_RECOVERY_GRACE_MS - 1)), false);
  assertEquals(storyRecoveryExhausted(deferral, new Date(giveUp + STORY_RECOVERY_GRACE_MS)), true);
});

Deno.test("only a well-formed deferral is read off a row", () => {
  const deferral = newDeferral("ig_reel", "c-4", NOW);
  assertEquals(readDeferral({ deferred: deferral, account_username: "x" }), deferral);
  assertEquals(readDeferral({ tiktok_publish_id: "p" }), null);
  assertEquals(readDeferral({ deferred: { kind: "ig_reel" } }), null);
  assertEquals(readDeferral(null), null);
});

function fakeDb(
  error: string | null = null,
  returnedId?: string,
  conditional = false,
  returnedData: unknown[] = [{ id: "pp-1" }],
  liveRow: { status: string; response_data: Record<string, unknown> } | null = null,
  readError: string | null = null,
) {
  const writes: { op: string; values: unknown; filters: [string, unknown][] }[] = [];
  const db = {
    rpc: (fn: string, args: unknown) => {
      writes.push({ op: `rpc:${fn}`, values: args, filters: [] });
      return Promise.resolve({ data: returnedId ?? null, error: error ? { message: error } : null });
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: () => Promise.resolve({
            data: readError ? null : liveRow,
            error: readError ? { message: readError } : null,
          }),
        }),
      }),
      update: (values: unknown) => {
        const write = { op: "update", values, filters: [] as [string, unknown][] };
        writes.push(write);
        const chain = {
          eq: (column: string, value: unknown) => {
            write.filters.push([column, value]);
            return !conditional && write.filters.length === 2 ? Promise.resolve({ error: error ? { message: error } : null }) : chain;
          },
          is: (column: string, value: unknown) => {
            write.filters.push([column, value]);
            return chain;
          },
          select: () => Promise.resolve({ data: returnedData, error: error ? { message: error } : null }),
        };
        return chain;
      },
    }),
  };
  return { db, writes };
}

const ACCOUNT = { id: "acct-1", platform: "instagram", platform_username: "shop" };
const SIGNAL = new ContainerStillProcessing("ig_reel", "c-9");
const noSettle = () => Promise.reject(new Error("settle must not be called"));

Deno.test("a first run records its pending row through the tenancy-checking SQL function", async () => {
  const { db, writes } = fakeDb();
  const result = await recordStillProcessing(db, noSettle, { postId: "post-1", account: ACCOUNT, signal: SIGNAL, resume: null, resumeResponseData: null }, NOW);
  assertEquals(result, { gaveUp: false, error: null });
  assertEquals(writes.length, 1);
  assertEquals(writes[0].op, "rpc:record_deferred_platform_post");
  const args = writes[0].values as { p_post_id: string; p_social_account_id: string; p_response_data: Record<string, unknown> };
  assertEquals([args.p_post_id, args.p_social_account_id], ["post-1", "acct-1"]);
  assertEquals(args.p_response_data.deferred, newDeferral("ig_reel", "c-9", NOW));
  assertEquals(args.p_response_data.account_username, "shop");
});

Deno.test("a Threads child checkpoint is persisted with all original IDs for the next worker", async () => {
  const { db, writes } = fakeDb();
  const signal = new ContainerStillProcessing("threads_carousel", "child-a");
  signal.carouselChildren = ["child-a", "child-b", "child-c"];
  await recordStillProcessing(db, noSettle, {
    postId: "post-1", account: { ...ACCOUNT, platform: "threads" }, signal,
    resume: null, resumeResponseData: null,
  }, NOW);
  const payload = (writes[0].values as { p_response_data: { deferred: unknown } }).p_response_data;
  assertEquals(readDeferral(payload), {
    ...newDeferral("threads_carousel", "child-a", NOW), carousel_children: signal.carouselChildren,
  });
});

Deno.test("a story the first run could not record travels on the pending row", async () => {
  const { db, writes } = fakeDb();
  const signal = new ContainerStillProcessing("ig_reel", "c-9");
  signal.unrecordedStory = { id: "story-1", url: "https://ig/s/1" };
  await recordStillProcessing(db, noSettle, { postId: "post-1", account: ACCOUNT, signal, resume: null, resumeResponseData: null }, NOW);
  const data = (writes[0].values as { p_response_data: Record<string, unknown> }).p_response_data;
  assertEquals(data.unrecorded_story, { id: "story-1", url: "https://ig/s/1" });
});

Deno.test("with no story to carry the pending row has no story field", async () => {
  const { db, writes } = fakeDb();
  await recordStillProcessing(db, noSettle, { postId: "post-1", account: ACCOUNT, signal: SIGNAL, resume: null, resumeResponseData: null }, NOW);
  assertEquals("unrecorded_story" in (writes[0].values as { p_response_data: object }).p_response_data, false);
});

Deno.test("a cross-tenant refusal from the SQL function is an error, never a recorded row", async () => {
  const { db } = fakeDb("record_deferred_platform_post: account a does not belong to the owner of post p (cross-tenant pairing refused)");
  const result = await recordStillProcessing(db, noSettle, { postId: "post-1", account: ACCOUNT, signal: SIGNAL, resume: null, resumeResponseData: null }, NOW);
  assertEquals(result.gaveUp, false);
  assertEquals(result.error?.includes("cross-tenant pairing refused"), true);
});

Deno.test("a resumed run before the deadline moves the next check out and keeps the row's data", async () => {
  const deferral = newDeferral("ig_reel", "c-9", NOW);
  const later = new Date(NOW.getTime() + 5 * 60 * 1000);
  const rowData = { deferred: deferral, account_username: "shop" };
  const { db, writes } = fakeDb(null, undefined, true, [{ id: "pp-1" }], {
    status: "pending",
    response_data: rowData,
  });
  const result = await recordStillProcessing(db, noSettle, {
    postId: "post-1", account: ACCOUNT, signal: SIGNAL,
    resume: { platformPostId: "pp-1", deferral },
    resumeResponseData: rowData,
  }, later);
  assertEquals(result, { gaveUp: false, error: null });
  assertEquals(writes[0].filters, [
    ["id", "pp-1"],
    ["status", "pending"],
    ["response_data", JSON.stringify(rowData)],
    ["response_data->deferred->>container_id", "c-9"],
    ["response_data->deferred->>claimed_until", null],
    ["response_data->deferred->>next_check_at", deferral.next_check_at],
    ["response_data->deferred->>attempts", "0"],
    ["response_data->deferred->>followups_started_at", null],
    ["response_data->deferred->>terminal_error_message", null],
    ["response_data->deferred->>publish_outcome", null],
    ["response_data->deferred->>execution_id", null],
    ["response_data->deferred->>execution_claimed_until", null],
    ["response_data->deferred->>publish_attempt_id", null],
    ["response_data->unrecorded_story->>id", null],
    ["response_data->unrecorded_story->>url", null],
  ]);
  const values = writes[0].values as { response_data: Record<string, unknown> };
  assertEquals(values.response_data.account_username, "shop");
  assertEquals(values.response_data.deferred, nextDeferral(deferral, later));
});

Deno.test("a resumed run past the deadline settles the row failed instead", async () => {
  const deferral = newDeferral("threads", "c-9", NOW);
  const pastGiveUp = new Date(NOW.getTime() + DEFERRAL_GIVE_UP_MS);
  const { db, writes } = fakeDb(null, undefined, true, [{ id: "pp-1" }], {
    status: "pending",
    response_data: { deferred: deferral },
  });
  const settled: unknown[] = [];
  const settle = (_db: unknown, args: unknown) => {
    settled.push(args);
    return Promise.resolve({ id: "pp-1", error: null });
  };
  const result = await recordStillProcessing(db, settle, {
    postId: "post-1", account: { ...ACCOUNT, platform: "threads" }, signal: SIGNAL,
    resume: { platformPostId: "pp-1", deferral }, resumeResponseData: null,
  }, pastGiveUp);
  assertEquals(result, {
    gaveUp: true,
    error: null,
    settledErrorMessage: giveUpMessage("threads"),
    alreadyTerminal: false,
  });
  assertEquals(writes.length, 1);
  assertEquals(
    ((writes[0].values as { response_data: { deferred: { claimed_until?: string } } }).response_data.deferred.claimed_until),
    new Date(pastGiveUp.getTime() + GIVE_UP_LEASE_MS).toISOString(),
  );
  assertEquals(settled, [{
    platformPostId: "pp-1", postId: "post-1", socialAccountId: "acct-1", platform: "threads",
    status: "failed", errorMessage: giveUpMessage("threads"),
  }]);
});

Deno.test("a failed write is reported, not swallowed", async () => {
  const { db } = fakeDb("permission denied");
  const result = await recordStillProcessing(db, noSettle, { postId: "post-1", account: ACCOUNT, signal: SIGNAL, resume: null, resumeResponseData: null }, NOW);
  assertEquals(result, { gaveUp: false, error: "permission denied" });
});

Deno.test("a deferrable container that runs out of time is left for the reconciler", () => {
  const error = unfinishedError({ deadlineMs: 5_000, deferKind: "ig_reel" }, "c-1", "Instagram");
  assertInstanceOf(error, ContainerStillProcessing);
  assertEquals([(error as ContainerStillProcessing).kind, (error as ContainerStillProcessing).containerId], ["ig_reel", "c-1"]);
});

Deno.test("any other container that runs out of time fails with a clear, retryable error", () => {
  for (const wait of [{ deadlineMs: 5_000 }, { deadlineMs: Number.POSITIVE_INFINITY, deferKind: "threads" as const }]) {
    const error = unfinishedError(wait, "c-2", "Threads");
    assertEquals(error instanceof ContainerStillProcessing, false);
    assertEquals(error.message, "Threads did not finish processing the media in time. Safe to retry.");
  }
});

Deno.test("a non-deferrable wait over a slow Meta ends by the deadline, then fails retryably", async () => {
  let t = 1_000_000;
  const deadlineMs = t + 35_000;
  const timeouts: number[] = [];
  const container = await pollContainer("instagram", "https://x", {
    maxAttempts: 60, intervalMs: 2000, checkFirst: true, deadlineMs, now: () => t,
    sleep: (ms) => { t += ms; return Promise.resolve(); },
    fetcher: (_url, timeoutMs) => { timeouts.push(timeoutMs); t += timeoutMs; return Promise.reject(new DOMException("timed out", "TimeoutError")); },
  });
  assertEquals(container, { state: "waiting" });
  assertEquals(t <= deadlineMs, true);
  assertEquals(unfinishedError({ deadlineMs }, "c-3", "Instagram").message, "Instagram did not finish processing the media in time. Safe to retry.");
});

Deno.test("the pause after FINISHED counts against the deadline", () => {
  assertEquals(bufferAfterFinishedMs(10_000, 1_000), 3000);
  assertEquals(bufferAfterFinishedMs(10_000, 8_500), 1500);
  assertEquals(bufferAfterFinishedMs(10_000, 10_000), 0);
  assertEquals(bufferAfterFinishedMs(10_000, 12_000), 0);
});

Deno.test("a resumed run, with a worker of its own, and a wait with no deadline keep the whole pause", () => {
  assertEquals(bufferAfterFinishedMs(CHECK_ONCE_DEADLINE, 1_000_000), 3000);
  assertEquals(bufferAfterFinishedMs(Number.POSITIVE_INFINITY, 1_000_000), 3000);
});

Deno.test("a deferrable wait on a reused worker ends early enough for the publish to fit", () => {
  const workerStart = 1_000_000;
  const latest = workerStart + WORKER_LIFETIME_MS - PUBLISH_RESERVE_MS;
  // Fresh worker: the request's own budget stands.
  assertEquals(deferrableDeadline(workerStart + FIRST_RUN_POLL_BUDGET_MS, workerStart), workerStart + FIRST_RUN_POLL_BUDGET_MS);
  // A request that starts late in the worker's life is cut to what the worker can still fit.
  assertEquals(deferrableDeadline(workerStart + 100_000 + FIRST_RUN_POLL_BUDGET_MS, workerStart), latest);
  // A resumed run checks once, and a run nobody can resume has no deadline: both left alone.
  assertEquals(deferrableDeadline(CHECK_ONCE_DEADLINE, workerStart), CHECK_ONCE_DEADLINE);
  assertEquals(deferrableDeadline(Number.POSITIVE_INFINITY, workerStart), Number.POSITIVE_INFINITY);
  // The publish deadline keeps room for the follow-ups and recording the outcome.
  assertEquals(workerPublishDeadline(workerStart), workerStart + WORKER_LIFETIME_MS - FOLLOW_UP_RESERVE_MS);
  // After the latest a wait can end, the slowest publish (Business Login, 30 s) and its check still fit.
  assertEquals(workerPublishDeadline(workerStart) - latest >= 30_000 + CHECK_TIMEOUT_MS, true);
});

Deno.test("a deferrable wait whose worker has no time left defers without checking again", async () => {
  let checks = 0;
  const state = await pollContainer("instagram", "https://graph.invalid/c", {
    maxAttempts: 60,
    intervalMs: 2000,
    checkFirst: true,
    deadlineMs: deferrableDeadline(Date.now() + FIRST_RUN_POLL_BUDGET_MS, Date.now() - WORKER_LIFETIME_MS),
    fetcher: () => {
      checks++;
      return Promise.resolve(new Response(JSON.stringify({ status_code: "IN_PROGRESS" })));
    },
  });
  assertEquals(state, { state: "waiting" });
  assertEquals(checks, 0);
  assertInstanceOf(unfinishedError({ deadlineMs: 1, deferKind: "ig_reel" }, "c1", "Instagram"), ContainerStillProcessing);
});

Deno.test("a published reel's follow-ups run once: a first run, or the resumed run that marks the row first", async () => {
  const deferral = newDeferral("ig_reel", "c1", new Date("2026-10-30T15:00:00Z"));
  assertEquals(await claimFollowUps(null), true);

  const marks: string[] = [];
  const fresh = { platformPostId: "row", deferral, markFollowUpsStarted: () => (marks.push("mark"), Promise.resolve({ claimed: true })) };
  assertEquals(await claimFollowUps(fresh), true);
  assertEquals(marks, ["mark"]);

  // An earlier run started them and stopped before settling: they are not repeated.
  const started = { platformPostId: "row", deferral: { ...deferral, followups_started_at: "2026-10-30T15:03:30Z" } };
  assertEquals(await claimFollowUps(started), false);
  // An overlapping run marked the row between our read and our write: the compare-and-set says so.
  assertEquals(await claimFollowUps({ platformPostId: "row", deferral, markFollowUpsStarted: () => Promise.resolve({ claimed: false }) }), false);

  // A mark that cannot be written, or that throws, cannot promise "once": skipped, never thrown.
  assertEquals(await claimFollowUps({ platformPostId: "row", deferral, markFollowUpsStarted: () => Promise.resolve({ error: "db down" }) }), false);
  assertEquals(await claimFollowUps({ platformPostId: "row", deferral, markFollowUpsStarted: () => Promise.reject(new Error("network")) }), false);
});

Deno.test("a request after a publish gets what is left before the record reserve, at most 8 s, or none", () => {
  const start = 1_000_000;
  const end = start + WORKER_LIFETIME_MS - RECORD_RESERVE_MS;
  assertEquals(followUpTimeoutMs(start, start), FOLLOW_UP_REQUEST_MS);
  assertEquals(followUpTimeoutMs(start, end - 3000), 3000);
  assertEquals(followUpTimeoutMs(start, end - 500), 0);
});

Deno.test("marking the follow-ups keeps the rest of the row's response data and deferral", () => {
  const data = { warnings: ["w"], deferred: { kind: "ig_reel", container_id: "c1" } };
  assertEquals(withFollowUpsStarted(data, new Date("2026-10-30T15:03:30Z")), {
    warnings: ["w"],
    deferred: { kind: "ig_reel", container_id: "c1", followups_started_at: "2026-10-30T15:03:30.000Z" },
  });
});

Deno.test("only a run its caller retries on its own is refused on a worker near its end", () => {
  const start = 1_000_000;
  const late = start + WORKER_LIFETIME_MS - PUBLISH_RESERVE_MS + 1;
  const early = start + WORKER_LIFETIME_MS - PUBLISH_RESERVE_MS - 1;
  // The reconciler's resume and the scheduler's run come back on their own: refused late.
  assertEquals(refuseOnSpentWorker({ resume: true, scheduled: false }, start, late), true);
  assertEquals(refuseOnSpentWorker({ resume: false, scheduled: true }, start, late), true);
  assertEquals(refuseOnSpentWorker({ resume: true, scheduled: false }, start, early), false);
  // Every other caller would not retry a refusal: always started, bounded by the deadlines.
  assertEquals(refuseOnSpentWorker({ resume: false, scheduled: false }, start, late), false);
});

Deno.test("a deferred carousel is read off its row and given up by name", () => {
  const deferral = newDeferral("ig_carousel", "c-7", NOW);
  assertEquals(readDeferral({ deferred: deferral }), deferral);
  assertEquals(giveUpMessage("ig_carousel"), "Instagram did not finish processing the carousel within 30 minutes. Safe to retry.");
});


Deno.test("explicit Threads IMAGE identity round-trips while a legacy row stays VIDEO", () => {
  const image = newDeferral("threads", "image-container", NOW, { mediaType: "IMAGE", attemptStartedAt: NOW.toISOString() });
  assertEquals(readDeferral({ deferred: image }), image);
  assertEquals(nextDeferral(image, NOW).media_type, "IMAGE");
  assertEquals(nextDeferral(image, NOW).attempt_started_at, NOW.toISOString());
  assertEquals(readDeferral({ deferred: { ...image, media_type: "CAROUSEL" } }), null);
  assertEquals(threadsMediaType(newDeferral("threads", "legacy-video", NOW)), "VIDEO");
});

Deno.test("an unresolved image publish has a manual-review outcome, never a safe-retry message", () => {
  const image = {
    ...newDeferral("threads", "image-container", NOW, { mediaType: "IMAGE" }),
    publish_attempt_id: "execution-1",
  };
  const uncertain = withUnresolvedThreadsPublish(image);
  assertEquals(uncertain.publish_outcome, "uncertain");
  assertEquals(nextDeferral(uncertain, NOW).publish_attempt_id, "execution-1");
  assert(deferralGiveUpMessage(uncertain).includes("Manual reconciliation"));
  assert(!deferralGiveUpMessage(uncertain).includes("Safe to retry"));
  assert(abandonReason(uncertain, "failed", NOW)?.includes("Manual reconciliation"));
});

Deno.test("the deferred recorder retains the stable row UUID returned by SQL", async () => {
  const { db } = fakeDb(null, "row-uuid-1");
  const result = await recordStillProcessing(db, noSettle, {
    postId: "post-1", account: ACCOUNT, signal: SIGNAL, resume: null, resumeResponseData: null,
  }, NOW);
  assertEquals(result.platformPostId, "row-uuid-1");
});

Deno.test("an image reschedule checks its execution, lease and container predicates", async () => {
  const { db, writes } = fakeDb(null, undefined, true);
  const deferral = {
    ...newDeferral("threads", "image-container", NOW, { mediaType: "IMAGE" }),
    claimed_until: "2026-10-29T12:03:00.000Z",
    execution_id: "execution-1",
    execution_claimed_until: "2026-10-29T12:03:00.000Z",
  };
  const result = await recordStillProcessing(db, noSettle, {
    postId: "post-1",
    account: { ...ACCOUNT, platform: "threads" },
    signal: new ContainerStillProcessing("threads", "image-container"),
    resume: { platformPostId: "pp-1", deferral },
    resumeResponseData: { deferred: deferral },
  }, NOW);
  assertEquals(result.error, null);
  assertEquals(writes[0].filters, [
    ["id", "pp-1"],
    ["status", "pending"],
    ["response_data->deferred->>execution_id", "execution-1"],
    ["response_data->deferred->>claimed_until", "2026-10-29T12:03:00.000Z"],
    ["response_data->deferred->>execution_claimed_until", "2026-10-29T12:03:00.000Z"],
    ["response_data->deferred->>container_id", "image-container"],
  ]);
  const next = (writes[0].values as { response_data: { deferred: { execution_id?: string; claimed_until?: string } } }).response_data.deferred;
  assertEquals(next.execution_id, null);
  assertEquals(next.claimed_until, null);
});

Deno.test("a stale image owner update with 0 affected rows returns ownership changed error", async () => {
  const { db } = fakeDb(null, undefined, true, []); // 0 rows affected
  const deferral = {
    ...newDeferral("threads", "image-container", NOW, { mediaType: "IMAGE" }),
    claimed_until: "2026-10-29T12:03:00.000Z",
    execution_id: "execution-stale",
    execution_claimed_until: "2026-10-29T12:03:00.000Z",
  };
  const result = await recordStillProcessing(db, noSettle, {
    postId: "post-1",
    account: { ...ACCOUNT, platform: "threads" },
    signal: new ContainerStillProcessing("threads", "image-container"),
    resume: { platformPostId: "pp-1", deferral },
    resumeResponseData: { deferred: deferral },
  }, NOW);
  assertEquals(result.error, "Threads image execution ownership changed");
  assertEquals(result.gaveUp, false);
});

Deno.test("carried_cover persists on deferral and survives rescheduling", async () => {
  const { db, writes } = fakeDb();
  const signal = new ContainerStillProcessing("ig_reel", "c-cover");
  signal.carriedCover = false;
  await recordStillProcessing(db, noSettle, {
    postId: "post-1", account: ACCOUNT, signal, resume: null, resumeResponseData: null,
  }, NOW);
  const payload = (writes[0].values as { p_response_data: { deferred: unknown } }).p_response_data;
  const saved = readDeferral(payload);
  assertEquals(saved?.carried_cover, false);
  assertEquals(nextDeferral(saved!, NOW).carried_cover, false);
});

Deno.test("accountTiming keeps the 35 s polling cutoff while granting create retries the worker cutoff", () => {
  const workerStart = 1_000_000;
  const accountStart = workerStart + 10_000;
  const timing = accountTiming({ resume: null, deadlineMs: pollDeadline(workerStart, false) }, accountStart, workerStart);
  assertEquals(timing.deadlineMs, accountStart + FIRST_RUN_POLL_BUDGET_MS);
  assertEquals(timing.createDeadlineMs, workerStart + WORKER_LIFETIME_MS - RECORD_RESERVE_MS);
  const resumed = accountTiming({ resume: { platformPostId: "pp-1", deferral: newDeferral("ig_reel", "c-1", NOW) }, deadlineMs: CHECK_ONCE_DEADLINE }, accountStart, workerStart);
  assertEquals(resumed.createDeadlineMs, undefined);
});

Deno.test("accountTiming gives an interactive run a fresh create and poll budget on a warm isolate past WORKER_LIFETIME_MS", () => {
  const oldWorkerStart = 1_000_000;
  const requestStart = oldWorkerStart + WORKER_LIFETIME_MS + 25_000;
  const accountStart = requestStart + 5_000;
  const timing = accountTiming(
    { resume: null, deadlineMs: pollDeadline(requestStart, false), startedAtMs: requestStart },
    accountStart,
    oldWorkerStart,
  );
  assertEquals(timing.deadlineMs, accountStart + FIRST_RUN_POLL_BUDGET_MS);
  assertEquals(timing.createDeadlineMs, requestStart + WORKER_LIFETIME_MS - RECORD_RESERVE_MS);
  assertEquals(timing.createDeadlineMs! > accountStart, true);

  // Without startedAtMs, interactive budget anchors cleanly to accountStart.
  const withoutRequestStart = accountTiming(
    { resume: null, deadlineMs: pollDeadline(accountStart, false) },
    accountStart,
    oldWorkerStart,
  );
  assertEquals(withoutRequestStart.createDeadlineMs, accountStart + WORKER_LIFETIME_MS - RECORD_RESERVE_MS);
});

Deno.test("recordStillProcessing refuses to settle failed past give_up_at when an unrecorded live story is carried", async () => {
  const { db, writes } = fakeDb();
  let settleCalled = false;
  const settle = () => {
    settleCalled = true;
    return Promise.resolve({ id: "pp-1", error: null });
  };
  const deferral = newDeferral("ig_reel", "c-9", NOW);
  const result = await recordStillProcessing(db, settle, {
    postId: "post-1",
    account: ACCOUNT,
    signal: SIGNAL,
    resume: { platformPostId: "pp-1", deferral },
    resumeResponseData: { deferred: deferral, unrecorded_story: { id: "story-1", url: "https://ig/s/1" } },
  }, new Date(NOW.getTime() + DEFERRAL_GIVE_UP_MS));
  assertEquals(result.gaveUp, true);
  assertEquals(result.error !== null, true);
  assertEquals(settleCalled, false);
  assertEquals(writes.length, 0);
});

Deno.test("withTerminalErrorMessage preserves confirmed terminal failure across abandonReason", () => {
  const deferral = newDeferral("ig_reel", "c-9", NOW);
  const payload = withTerminalErrorMessage(
    { deferred: deferral, unrecorded_story: { id: "story-1", url: "https://ig/s/1" } },
    "Instagram rejected the Reel after processing (ERROR: bad cover). If the post has a cover image, retry without a cover.",
  );
  const updatedDeferral = readDeferral(payload);
  assert(updatedDeferral);
  assertEquals(
    abandonReason(updatedDeferral, "processing", new Date(NOW.getTime() + DEFERRAL_GIVE_UP_MS)),
    "Instagram rejected the Reel after processing (ERROR: bad cover). If the post has a cover image, retry without a cover.",
  );
});

function deepJsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepJsonEqual(v, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    const aKeys = Object.keys(aObj).filter((k) => aObj[k] !== undefined);
    const bKeys = Object.keys(bObj).filter((k) => bObj[k] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((k) => Object.prototype.hasOwnProperty.call(bObj, k) && deepJsonEqual(aObj[k], bObj[k]));
  }
  return false;
}

function formatPgJsonbText(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map((item) => formatPgJsonbText(item)).join(", ")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}: ${formatPgJsonbText(v)}`);
    return `{${entries.join(", ")}}`;
  }
  return "null";
}

function resolveJsonPathValue(root: unknown, pathSegments: string[]): unknown {
  let current = root;
  for (const seg of pathSegments) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[seg];
  }
  return current;
}

function matchesPgCasFilter(
  row: { id: string; status: string; response_data: Record<string, unknown> },
  column: string,
  op: "eq" | "is",
  expected: string | null,
): boolean {
  if (column === "id") return op === "is" ? false : row.id === expected;
  if (column === "status") return op === "is" ? false : row.status === expected;
  if (column === "response_data") {
    if (op === "is" && expected === null) return row.response_data === undefined || row.response_data === null;
    if (op === "eq" && expected !== null) {
      if (row.response_data === undefined || row.response_data === null) return false;
      try {
        return deepJsonEqual(row.response_data, JSON.parse(expected));
      } catch {
        return false;
      }
    }
    return false;
  }
  if (!column.startsWith("response_data->")) return true;

  const rest = column.slice("response_data->".length);
  const textIdx = rest.lastIndexOf("->>");
  if (textIdx !== -1) {
    const prefix = rest.slice(0, textIdx);
    const textKey = rest.slice(textIdx + 3);
    const val = resolveJsonPathValue(row.response_data, [...prefix.split("->"), textKey]);
    if (op === "is" && expected === null) return val === undefined || val === null;
    if (op === "eq" && expected !== null) {
      if (val === undefined || val === null) return false;
      const actualText = typeof val === "object" ? formatPgJsonbText(val) : String(val);
      return actualText === expected;
    }
    return false;
  }

  const val = resolveJsonPathValue(row.response_data, rest.split("->"));
  if (op === "is" && expected === null) return val === undefined;
  if (op === "eq" && expected !== null) {
    if (val === undefined) return false;
    try {
      return deepJsonEqual(val, JSON.parse(expected));
    } catch {
      return false;
    }
  }
  return false;
}

function casRowDb(
  initialRow: { id: string; status: string; response_data: Record<string, unknown> },
  onBeforeUpdate?: (attempt: number, row: { id: string; status: string; response_data: Record<string, unknown> }) => void,
  opts: {
    updateError?: string;
    commitBeforeErrorOnAttempt?: number;
    onAfterUpdateSuccess?: (row: { id: string; status: string; response_data: Record<string, unknown> }) => void;
  } = {},
) {
  let row = structuredClone(initialRow);
  let updateAttempt = 0;
  let reads = 0;
  const db = {
    rpc: () => Promise.resolve({ data: null, error: null }),
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: () => {
            reads += 1;
            return Promise.resolve({ data: structuredClone(row), error: null });
          },
        }),
      }),
      update: (values: { response_data?: Record<string, unknown> }) => {
        const filters: Array<{ column: string; op: "eq" | "is"; expected: string | null }> = [];
        const chain = {
          eq: (column: string, value: string) => {
            filters.push({ column, op: "eq", expected: value });
            return chain;
          },
          is: (column: string, value: null) => {
            filters.push({ column, op: "is", expected: value });
            return chain;
          },
          select: () => {
            updateAttempt += 1;
            onBeforeUpdate?.(updateAttempt, row);
            if (opts.commitBeforeErrorOnAttempt === updateAttempt) {
              const matches = filters.every(({ column, op, expected }) =>
                matchesPgCasFilter(row, column, op, expected)
              );
              if (matches && values.response_data) {
                row = { ...row, response_data: structuredClone(values.response_data) };
              }
              return Promise.resolve({ data: null, error: { message: opts.updateError ?? "commit error" } });
            }
            if (opts.updateError && opts.commitBeforeErrorOnAttempt === undefined) {
              return Promise.resolve({ data: null, error: { message: opts.updateError } });
            }
            const matches = filters.every(({ column, op, expected }) =>
              matchesPgCasFilter(row, column, op, expected)
            );
            if (!matches) return Promise.resolve({ data: [], error: null });
            if (values.response_data) row = { ...row, response_data: structuredClone(values.response_data) };
            opts.onAfterUpdateSuccess?.(row);
            return Promise.resolve({ data: [{ id: row.id }], error: null });
          },
        };
        return chain;
      },
    }),
  };
  return {
    db,
    getRow: () => row,
    getCounts: () => ({ reads, updateAttempt }),
  };
}

Deno.test("legacy reschedule aborts without clobbering when claimed_until or attempts change concurrently", async () => {
  const claimedAt = "2026-10-29T12:03:00.000Z";
  const baseDeferral = { ...newDeferral("ig_reel", "c-9", NOW), claimed_until: claimedAt };
  const later = new Date(NOW.getTime() + 2 * 60 * 1000);

  for (const mutation of ["claimed_until", "attempts"] as const) {
    const newerClaim = "2026-10-29T12:06:00.000Z";
    const { db, getRow, getCounts } = casRowDb(
      { id: "pp-1", status: "pending", response_data: { deferred: baseDeferral } },
      (attempt, row) => {
        if (attempt === 1) {
          const cur = row.response_data.deferred as Record<string, unknown>;
          if (mutation === "claimed_until") cur.claimed_until = newerClaim;
          else cur.attempts = 2;
        }
      },
    );
    const result = await recordStillProcessing(db, noSettle, {
      postId: "post-1",
      account: ACCOUNT,
      signal: SIGNAL,
      resume: { platformPostId: "pp-1", deferral: baseDeferral },
      resumeResponseData: { deferred: baseDeferral },
    }, later);
    assertEquals(result, { gaveUp: false, error: null });
    assertEquals(getCounts(), { reads: 2, updateAttempt: 1 });
    const saved = readDeferral(getRow().response_data);
    assertEquals(saved?.claimed_until, mutation === "claimed_until" ? newerClaim : claimedAt);
    assertEquals(saved?.attempts, mutation === "attempts" ? 2 : 0);
  }
});

Deno.test("legacy reschedule retries CAS when terminal_error_message lands between read and write and preserves it", async () => {
  const claimedAt = "2026-10-29T12:03:00.000Z";
  const baseDeferral = { ...newDeferral("ig_reel", "c-9", NOW), claimed_until: claimedAt };
  const later = new Date(NOW.getTime() + 2 * 60 * 1000);
  const checkpointMsg = "Instagram rejected the Reel after processing (ERROR: bad cover).";

  const { db, getRow, getCounts } = casRowDb(
    {
      id: "pp-1",
      status: "pending",
      response_data: {
        deferred: baseDeferral,
        unrecorded_story: { id: "story-1", url: "https://ig/s/1" },
      },
    },
    (attempt, row) => {
      if (attempt === 1) {
        const cur = row.response_data.deferred as Record<string, unknown>;
        cur.terminal_error_message = checkpointMsg;
        cur.followups_started_at = "2026-10-29T12:01:30.000Z";
      }
    },
  );

  // Story was recorded during this execution so resumeResponseData no longer carries it.
  const result = await recordStillProcessing(db, noSettle, {
    postId: "post-1",
    account: ACCOUNT,
    signal: SIGNAL,
    resume: {
      platformPostId: "pp-1",
      deferral: baseDeferral,
      unrecordedStory: { id: "story-1", url: "https://ig/s/1" },
    },
    resumeResponseData: { deferred: baseDeferral },
  }, later);

  assertEquals(result, { gaveUp: false, error: null });
  assertEquals(getCounts(), { reads: 2, updateAttempt: 2 });
  const saved = readDeferral(getRow().response_data);
  assertEquals(saved?.attempts, 1);
  assertEquals(saved?.claimed_until, null);
  assertEquals(saved?.terminal_error_message, checkpointMsg);
  assertEquals(saved?.followups_started_at, "2026-10-29T12:01:30.000Z");
  assertEquals("unrecorded_story" in getRow().response_data, false);
});

Deno.test("legacy reschedule preserves a malformed or non-matching unrecorded_story while fencing on its raw id", async () => {
  const baseDeferral = newDeferral("ig_reel", "c-9", NOW);
  const later = new Date(NOW.getTime() + 2 * 60 * 1000);
  const malformedStory = { id: "story-legacy-no-url" };
  const { db, getRow } = casRowDb({
    id: "pp-1",
    status: "pending",
    response_data: { deferred: baseDeferral, unrecorded_story: malformedStory },
  });

  const result = await recordStillProcessing(db, noSettle, {
    postId: "post-1",
    account: ACCOUNT,
    signal: SIGNAL,
    resume: { platformPostId: "pp-1", deferral: baseDeferral },
    resumeResponseData: { deferred: baseDeferral },
  }, later);

  assertEquals(result, { gaveUp: false, error: null });
  assertEquals(getRow().response_data.unrecorded_story, malformedStory);
});

Deno.test("legacy giveUp branch hands off without settling failed when ownership was lost or DB read errors", async (test) => {
  const claimedAt = "2026-10-29T12:03:00.000Z";
  const baseDeferral = { ...newDeferral("ig_reel", "c-9", NOW), claimed_until: claimedAt };
  const pastGiveUp = new Date(NOW.getTime() + DEFERRAL_GIVE_UP_MS);

  await test.step("ownership lost (status/lease/attempt/container changed) hands off without settling", async () => {
    const staleStates: Array<{ status: string; response_data: Record<string, unknown> }> = [
      { status: "success", response_data: { deferred: baseDeferral } },
      { status: "pending", response_data: { deferred: { ...baseDeferral, claimed_until: "2026-10-29T12:09:00.000Z" } } },
      { status: "pending", response_data: { deferred: { ...baseDeferral, attempts: 1 } } },
      { status: "pending", response_data: { deferred: { ...baseDeferral, container_id: "c-newer" } } },
    ];
    for (const liveRow of staleStates) {
      let settleCalled = false;
      const { db } = fakeDb(null, undefined, true, [{ id: "pp-1" }], liveRow);
      const result = await recordStillProcessing(db, () => {
        settleCalled = true;
        return Promise.resolve({ id: "pp-1", error: null });
      }, {
        postId: "post-1",
        account: ACCOUNT,
        signal: SIGNAL,
        resume: { platformPostId: "pp-1", deferral: baseDeferral },
        resumeResponseData: { deferred: baseDeferral },
      }, pastGiveUp);
      assertEquals(settleCalled, false);
      assertEquals(result, { gaveUp: false, error: null });
    }
  });

  await test.step("DB read error returns retryable error without settling failed from stale snapshot", async () => {
    let settleCalled = false;
    const { db } = fakeDb(null, undefined, true, [{ id: "pp-1" }], null, "live row read timeout");
    const result = await recordStillProcessing(db, () => {
      settleCalled = true;
      return Promise.resolve({ id: "pp-1", error: null });
    }, {
      postId: "post-1",
      account: ACCOUNT,
      signal: SIGNAL,
      resume: { platformPostId: "pp-1", deferral: baseDeferral },
      resumeResponseData: { deferred: baseDeferral },
    }, pastGiveUp);
    assertEquals(settleCalled, false);
    assertEquals(result, { gaveUp: false, error: "live row read timeout" });
  });
});

Deno.test("legacy giveUp CAS fences lease, followups_started_at, renewal, and settlement errors (issue #602)", async (test) => {
  const claimedAt = "2026-10-29T12:03:00.000Z";
  const baseDeferral = { ...newDeferral("ig_reel", "c-9", NOW), claimed_until: claimedAt };
  const pastGiveUp = new Date(NOW.getTime() + DEFERRAL_GIVE_UP_MS);

  await test.step("lease change or followups_started_at appearing between read and CAS aborts without calling settle", async () => {
    for (const race of ["claimed_until", "followups_started_at"] as const) {
      let settleCalls = 0;
      const { db, getCounts, getRow } = casRowDb(
        { id: "pp-1", status: "pending", response_data: { deferred: baseDeferral } },
        (attempt, row) => {
          if (attempt === 1) {
            const cur = row.response_data.deferred as Record<string, unknown>;
            if (race === "claimed_until") cur.claimed_until = "2026-10-29T12:45:00.000Z";
            else cur.followups_started_at = "2026-10-29T12:30:05.000Z";
          }
        },
      );
      const result = await recordStillProcessing(db, () => {
        settleCalls += 1;
        return Promise.resolve({ id: "pp-1", error: null });
      }, {
        postId: "post-1",
        account: ACCOUNT,
        signal: SIGNAL,
        resume: { platformPostId: "pp-1", deferral: baseDeferral },
        resumeResponseData: { deferred: baseDeferral },
      }, pastGiveUp);

      assertEquals(settleCalls, 0);
      assertEquals(result, { gaveUp: false, error: null });
      assertEquals(getCounts(), { reads: 2, updateAttempt: 1 });
      const saved = readDeferral(getRow().response_data);
      if (race === "claimed_until") assertEquals(saved?.claimed_until, "2026-10-29T12:45:00.000Z");
      else assertEquals(saved?.followups_started_at, "2026-10-29T12:30:05.000Z");
    }
  });

  await test.step("renewal succeeds, picks up concurrent terminal_error_message, and calls settle", async () => {
    const newerMsg = "Instagram rejected the Reel after processing (ERROR: bad cover). If the post has a cover image, retry without a cover.";
    const settlements: Array<{ errorMessage?: string | null }> = [];
    const { db, getRow, getCounts } = casRowDb(
      { id: "pp-1", status: "pending", response_data: { deferred: baseDeferral } },
      (attempt, row) => {
        if (attempt === 1) {
          (row.response_data.deferred as Record<string, unknown>).terminal_error_message = newerMsg;
        }
      },
    );

    const result = await recordStillProcessing(db, (_db, args) => {
      settlements.push({ errorMessage: args.errorMessage });
      return Promise.resolve({ id: "pp-1", error: null });
    }, {
      postId: "post-1",
      account: ACCOUNT,
      signal: SIGNAL,
      resume: { platformPostId: "pp-1", deferral: baseDeferral },
      resumeResponseData: { deferred: baseDeferral },
    }, pastGiveUp);

    assertEquals(getCounts(), { reads: 2, updateAttempt: 2 });
    assertEquals(settlements, [{ errorMessage: newerMsg }]);
    assertEquals(readDeferral(getRow().response_data)?.claimed_until, new Date(pastGiveUp.getTime() + GIVE_UP_LEASE_MS).toISOString());
    assertEquals(result, {
      gaveUp: true,
      error: null,
      settledErrorMessage: newerMsg,
      alreadyTerminal: false,
    });
  });

  await test.step("renewal expired before sending RPC returns handoff without calling settle", async () => {
    let clockMs = pastGiveUp.getTime();
    let settleCalls = 0;
    const { db } = casRowDb(
      { id: "pp-1", status: "pending", response_data: { deferred: baseDeferral } },
      undefined,
      {
        onAfterUpdateSuccess: () => {
          clockMs += GIVE_UP_LEASE_MS;
        },
      },
    );
    const result = await recordStillProcessing(db, () => {
      settleCalls += 1;
      return Promise.resolve({ id: "pp-1", error: null });
    }, {
      postId: "post-1",
      account: ACCOUNT,
      signal: SIGNAL,
      resume: { platformPostId: "pp-1", deferral: baseDeferral },
      resumeResponseData: { deferred: baseDeferral },
    }, () => new Date(clockMs));

    assertEquals(settleCalls, 0);
    assertEquals(result, { gaveUp: false, error: null });
  });

  await test.step("renewal write error or retry exhaustion while still owning returns retryable error without calling settle", async () => {
    let settleCalls = 0;
    const { db: writeErrDb } = casRowDb(
      { id: "pp-1", status: "pending", response_data: { deferred: baseDeferral } },
      undefined,
      { updateError: "renewal write timeout" },
    );
    const writeErrRes = await recordStillProcessing(writeErrDb, () => {
      settleCalls += 1;
      return Promise.resolve({ id: "pp-1", error: null });
    }, {
      postId: "post-1",
      account: ACCOUNT,
      signal: SIGNAL,
      resume: { platformPostId: "pp-1", deferral: baseDeferral },
      resumeResponseData: { deferred: baseDeferral },
    }, pastGiveUp);
    assertEquals(settleCalls, 0);
    assertEquals(writeErrRes, { gaveUp: false, error: "renewal write timeout" });

    const { db: conflictDb, getCounts } = casRowDb(
      { id: "pp-1", status: "pending", response_data: { deferred: baseDeferral } },
      (attempt, row) => {
        (row.response_data.deferred as Record<string, unknown>).terminal_error_message = `msg-${attempt}`;
      },
    );
    const conflictRes = await recordStillProcessing(conflictDb, () => {
      settleCalls += 1;
      return Promise.resolve({ id: "pp-1", error: null });
    }, {
      postId: "post-1",
      account: ACCOUNT,
      signal: SIGNAL,
      resume: { platformPostId: "pp-1", deferral: baseDeferral },
      resumeResponseData: { deferred: baseDeferral },
    }, pastGiveUp);
    assertEquals(settleCalls, 0);
    assertEquals(getCounts(), { reads: 3, updateAttempt: 3 });
    assertEquals(conflictRes.gaveUp, false);
    assertEquals(conflictRes.error !== null, true);
  });
});

Deno.test("CAS predicates and carry handling cover non-string IDs, url/publish_outcome mutations, and carry replacement (issue #602)", async (test) => {
  const baseDeferral = newDeferral("ig_reel", "c-9", NOW);
  const later = new Date(NOW.getTime() + 2 * 60 * 1000);
  const pastGiveUp = new Date(NOW.getTime() + DEFERRAL_GIVE_UP_MS);

  await test.step("numeric, boolean, and composite JSON unrecorded_story.id preserve carry across reschedule", async () => {
    for (const rawId of [42, true, { key: "story-obj", nested: [1, 2] }] as const) {
      const storyCarry = { id: rawId, url: "https://ig/s/1" };
      const { db, getRow } = casRowDb({
        id: "pp-1",
        status: "pending",
        response_data: { deferred: baseDeferral, unrecorded_story: storyCarry },
      });
      const res = await recordStillProcessing(db, noSettle, {
        postId: "post-1",
        account: ACCOUNT,
        signal: SIGNAL,
        resume: { platformPostId: "pp-1", deferral: baseDeferral, unrecordedStory: { id: "42", url: "https://ig/s/1" } },
        resumeResponseData: { deferred: baseDeferral },
        recordedStoryIds: ["42", "true"],
      }, later);
      assertEquals(res, { gaveUp: false, error: null });
      assertEquals(getRow().response_data.unrecorded_story, storyCarry);
    }
  });

  await test.step("concurrent mutation of unrecorded_story.url and deferred.publish_outcome retries CAS and preserves both", async () => {
    const threadsImage = {
      ...newDeferral("threads", "img-1", NOW, { mediaType: "IMAGE" }),
      publish_attempt_id: "exec-1",
    };
    const { db, getRow, getCounts } = casRowDb(
      {
        id: "pp-1",
        status: "pending",
        response_data: {
          deferred: threadsImage,
          unrecorded_story: { id: "story-1", url: "https://ig/s/initial" },
        },
      },
      (attempt, row) => {
        if (attempt === 1) {
          (row.response_data.deferred as Record<string, unknown>).publish_outcome = "uncertain";
          (row.response_data.unrecorded_story as Record<string, unknown>).url = "https://ig/s/mutated";
        }
      },
    );
    const res = await recordStillProcessing(db, noSettle, {
      postId: "post-1",
      account: ACCOUNT,
      signal: SIGNAL,
      resume: { platformPostId: "pp-1", deferral: { ...threadsImage, media_type: undefined } },
      resumeResponseData: { deferred: threadsImage },
    }, later);
    assertEquals(res, { gaveUp: false, error: null });
    assertEquals(getCounts(), { reads: 2, updateAttempt: 2 });
    assertEquals(readDeferral(getRow().response_data)?.publish_outcome, "uncertain");
    assertEquals(getRow().response_data.unrecorded_story, { id: "story-1", url: "https://ig/s/mutated" });
  });

  await test.step("give-up strips matching confirmed story carry and blocks when carry was replaced concurrently", async () => {
    const settlements: unknown[] = [];
    const { db: matchedDb, getRow: matchedRow } = casRowDb({
      id: "pp-1",
      status: "pending",
      response_data: {
        deferred: baseDeferral,
        unrecorded_story: { id: "story-1", url: "https://ig/s/1" },
      },
    });
    const matchedRes = await recordStillProcessing(matchedDb, (_db, args) => {
      settlements.push(args);
      return Promise.resolve({ id: "pp-1", error: null });
    }, {
      postId: "post-1",
      account: ACCOUNT,
      signal: SIGNAL,
      resume: { platformPostId: "pp-1", deferral: baseDeferral, unrecordedStory: { id: "story-1", url: "https://ig/s/1" } },
      resumeResponseData: { deferred: baseDeferral },
      recordedStoryIds: ["story-1"],
    }, pastGiveUp);
    assertEquals(matchedRes.error, null);
    assertEquals(matchedRes.gaveUp, true);
    assertEquals(settlements.length, 1);
    assertEquals("unrecorded_story" in matchedRow().response_data, false);

    let replacedSettleCalls = 0;
    const { db: replacedDb, getRow: replacedRow } = casRowDb({
      id: "pp-1",
      status: "pending",
      response_data: {
        deferred: baseDeferral,
        unrecorded_story: { id: "story-concurrent", url: "https://ig/s/2" },
      },
    });
    const replacedRes = await recordStillProcessing(replacedDb, () => {
      replacedSettleCalls += 1;
      return Promise.resolve({ id: "pp-1", error: null });
    }, {
      postId: "post-1",
      account: ACCOUNT,
      signal: SIGNAL,
      resume: { platformPostId: "pp-1", deferral: baseDeferral, unrecordedStory: { id: "story-1", url: "https://ig/s/1" } },
      resumeResponseData: { deferred: baseDeferral },
      recordedStoryIds: ["story-1"],
    }, pastGiveUp);
    assertEquals(replacedSettleCalls, 0);
    assertEquals(replacedRes, { gaveUp: true, error: "carried live story must be recovered before giving up" });
    assertEquals(replacedRow().response_data.unrecorded_story, { id: "story-concurrent", url: "https://ig/s/2" });
  });
});

Deno.test("legacy and Threads IMAGE give-up treat missing settled.id as retryable failure and propagate alreadyTerminal (issue #602)", async () => {
  const pastGiveUp = new Date(NOW.getTime() + DEFERRAL_GIVE_UP_MS);
  const legacyDeferral = newDeferral("ig_reel", "c-legacy", NOW);
  const imageDeferral = newDeferral("threads", "c-image", NOW, { mediaType: "IMAGE" });

  for (const kind of ["legacy", "image"] as const) {
    const deferral = kind === "legacy" ? legacyDeferral : imageDeferral;
    const account = kind === "legacy" ? ACCOUNT : { ...ACCOUNT, platform: "threads" };

    const { db: missingIdDb } = casRowDb({
      id: "pp-1",
      status: "pending",
      response_data: { deferred: deferral },
    });
    const missingIdRes = await recordStillProcessing(
      missingIdDb,
      () => Promise.resolve({ id: null, error: null }),
      {
        postId: "post-1",
        account,
        signal: SIGNAL,
        resume: { platformPostId: "pp-1", deferral },
        resumeResponseData: { deferred: deferral },
      },
      pastGiveUp,
    );
    assertEquals(missingIdRes.gaveUp, true);
    assertEquals(missingIdRes.error !== null, true);

    const { db: alreadyTerminalDb } = casRowDb({
      id: "pp-1",
      status: "pending",
      response_data: { deferred: deferral },
    });
    const alreadyRes = await recordStillProcessing(
      alreadyTerminalDb,
      () => Promise.resolve({ id: "pp-1", error: null, alreadyTerminal: true }),
      {
        postId: "post-1",
        account,
        signal: SIGNAL,
        resume: { platformPostId: "pp-1", deferral },
        resumeResponseData: { deferred: deferral },
      },
      pastGiveUp,
    );
    assertEquals(alreadyRes, {
      gaveUp: true,
      error: null,
      settledErrorMessage: deferralGiveUpMessage(deferral),
      alreadyTerminal: true,
    });
  }
});

Deno.test("CAS fences non-null string unrecorded_story.id with JSONB equality against numeric replacement (issue #623 / rKHW)", async (test) => {
  const baseDeferral = newDeferral("ig_reel", "c-9", NOW);
  const later = new Date(NOW.getTime() + 2 * 60 * 1000);
  const pastGiveUp = new Date(NOW.getTime() + DEFERRAL_GIVE_UP_MS);

  await test.step("concurrent string '42' -> numeric 42 replacement fails give-up CAS and preserves numeric 42", async () => {
    let settleCalls = 0;
    const { db, getRow, getCounts } = casRowDb(
      {
        id: "pp-1",
        status: "pending",
        response_data: {
          deferred: baseDeferral,
          unrecorded_story: { id: "42", url: "https://ig/s/42" },
        },
      },
      (attempt, row) => {
        if (attempt === 1) {
          (row.response_data.unrecorded_story as Record<string, unknown>).id = 42;
        }
      },
    );

    const res = await recordStillProcessing(db, () => {
      settleCalls += 1;
      return Promise.resolve({ id: "pp-1", error: null });
    }, {
      postId: "post-1",
      account: ACCOUNT,
      signal: SIGNAL,
      resume: { platformPostId: "pp-1", deferral: baseDeferral, unrecordedStory: { id: "42", url: "https://ig/s/42" } },
      resumeResponseData: { deferred: baseDeferral },
      recordedStoryIds: ["42"],
    }, pastGiveUp);

    assertEquals(settleCalls, 1);
    assertEquals(getCounts(), { reads: 2, updateAttempt: 2 });
    assertEquals(res.gaveUp, true);
    assertEquals(res.error, null);
    assertEquals(getRow().response_data.unrecorded_story, { id: 42, url: "https://ig/s/42" });
  });

  await test.step("concurrent string '42' -> numeric 42 replacement fails reschedule CAS and retries preserving numeric 42", async () => {
    const { db, getRow, getCounts } = casRowDb(
      {
        id: "pp-1",
        status: "pending",
        response_data: {
          deferred: baseDeferral,
          unrecorded_story: { id: "42", url: "https://ig/s/42" },
        },
      },
      (attempt, row) => {
        if (attempt === 1) {
          (row.response_data.unrecorded_story as Record<string, unknown>).id = 42;
        }
      },
    );

    const res = await recordStillProcessing(db, noSettle, {
      postId: "post-1",
      account: ACCOUNT,
      signal: SIGNAL,
      resume: { platformPostId: "pp-1", deferral: baseDeferral, unrecordedStory: { id: "42", url: "https://ig/s/42" } },
      resumeResponseData: { deferred: baseDeferral },
      recordedStoryIds: ["42"],
    }, later);

    assertEquals(res, { gaveUp: false, error: null });
    assertEquals(getCounts(), { reads: 2, updateAttempt: 2 });
    assertEquals(getRow().response_data.unrecorded_story, { id: 42, url: "https://ig/s/42" });
  });
});

Deno.test("settleResumedDeferredFailure fences live pending row, story carries, and ownership (issue #623 / rKHd)", async (test) => {
  const claimedAt = "2026-10-29T12:03:00.000Z";
  const baseDeferral = { ...newDeferral("ig_business_reel", "c-bl", NOW), claimed_until: claimedAt };

  await test.step("detects concurrent Story replacement on live row even when initial story was recorded", async () => {
    let settleCalls = 0;
    const { db, getCounts } = casRowDb(
      {
        id: "pp-1",
        status: "pending",
        response_data: {
          deferred: baseDeferral,
          unrecorded_story: { id: "story-1", url: "https://ig/s/1" },
        },
      },
      (attempt, row) => {
        if (attempt === 1) {
          row.response_data.unrecorded_story = { id: "story-2", url: "https://ig/s/2" };
        }
      },
    );

    const res = await settleResumedDeferredFailure(db, () => {
      settleCalls += 1;
      return Promise.resolve({ id: "pp-1", error: null });
    }, {
      postId: "post-1",
      account: ACCOUNT,
      resume: { platformPostId: "pp-1", deferral: baseDeferral, unrecordedStory: { id: "story-1", url: "https://ig/s/1" } },
      rawErrorMessage: "Reel failed",
      isTerminalFailure: true,
      recordedStoryIds: ["story-1"],
    }, NOW);

    assertEquals(settleCalls, 0);
    assertEquals(getCounts(), { reads: 2, updateAttempt: 1 });
    assertEquals(res.kind, "unrecorded_story");
    if (res.kind === "unrecorded_story") {
      assertEquals(res.unrecordedCarriedStory, { id: "story-2", url: "https://ig/s/2" });
    }
  });

  await test.step("stops with ownership_lost when lease or followups_started_at changed concurrently", async () => {
    for (const race of ["claimed_until", "attempts", "followups_started_at"] as const) {
      let settleCalls = 0;
      const { db } = casRowDb(
        {
          id: "pp-1",
          status: "pending",
          response_data: { deferred: baseDeferral },
        },
        (attempt, row) => {
          if (attempt === 1) {
            const d = row.response_data.deferred as Record<string, unknown>;
            if (race === "claimed_until") d.claimed_until = "2026-10-29T12:15:00.000Z";
            else if (race === "attempts") d.attempts = 2;
            else d.followups_started_at = "2026-10-29T12:04:00.000Z";
          }
        },
      );
      const res = await settleResumedDeferredFailure(db, () => {
        settleCalls += 1;
        return Promise.resolve({ id: "pp-1", error: null });
      }, {
        postId: "post-1",
        account: ACCOUNT,
        resume: { platformPostId: "pp-1", deferral: baseDeferral },
        rawErrorMessage: "Reel failed",
        isTerminalFailure: true,
        recordedStoryIds: [],
      }, NOW);
      assertEquals(settleCalls, 0);
      assertEquals(res, { kind: "ownership_lost" });
    }
  });

  await test.step("strips only confirmed Story carry from fresh row while preserving concurrent metadata", async () => {
    const settlements: Array<Record<string, unknown>> = [];
    const { db, getRow } = casRowDb(
      {
        id: "pp-1",
        status: "pending",
        response_data: {
          deferred: baseDeferral,
          unrecorded_story: { id: "story-1", url: "https://ig/s/1" },
          account_username: "shop",
        },
      },
      (attempt, row) => {
        if (attempt === 1) {
          (row.response_data.deferred as Record<string, unknown>).terminal_error_message = "Confirmed earlier";
          row.response_data.extra_marker = "keep";
        }
      },
    );

    const res = await settleResumedDeferredFailure(db, (_db, args) => {
      settlements.push(args as unknown as Record<string, unknown>);
      return Promise.resolve({ id: "pp-1", error: null });
    }, {
      postId: "post-1",
      account: ACCOUNT,
      resume: { platformPostId: "pp-1", deferral: baseDeferral, unrecordedStory: { id: "story-1", url: "https://ig/s/1" } },
      rawErrorMessage: "Session expired",
      isTerminalFailure: false,
      recordedStoryIds: ["story-1"],
    }, NOW);

    assertEquals(res, { kind: "settled", settledId: "pp-1", errorMessage: "Confirmed earlier" });
    assertEquals(settlements.length, 1);
    assertEquals(settlements[0].errorMessage, "Confirmed earlier");
    assertEquals(settlements[0].responseData, undefined);
    assertEquals(getRow().response_data.extra_marker, "keep");
    assertEquals("unrecorded_story" in getRow().response_data, false);
  });
});

Deno.test("full response_data JSONB CAS detects unguarded mutations and preserves unknown nested deferred keys (PR #634 round 2)", async (test) => {
  const claimedAt = "2026-10-29T12:03:00.000Z";
  const baseDeferral = { ...newDeferral("ig_reel", "c-9", NOW), claimed_until: claimedAt };
  const later = new Date(NOW.getTime() + 2 * 60 * 1000);
  const pastGiveUp = new Date(NOW.getTime() + DEFERRAL_GIVE_UP_MS);

  await test.step("concurrent mutation outside GUARDED_DEFERRED_FIELDS triggers CAS retry and survives across reschedule, give-up, and failure settlement", async () => {
    for (const mode of ["reschedule", "give_up", "resumed_failure"] as const) {
      const preExistingUnknown = { nested: { flag: true, tags: ["a+b&c=d", "unicode-✓"] } };
      const concurrentAddedUnknown = { step: "v2", note: "chars?=#\"quoted\"\nline2" };
      const { db, getRow, getCounts } = casRowDb(
        {
          id: "pp-1",
          status: "pending",
          response_data: {
            deferred: { ...baseDeferral, custom_preexisting: preExistingUnknown },
            account_username: "shop",
            extra_meta: { region: "eu", flags: [1, 2] },
          },
        },
        (attempt, row) => {
          if (attempt === 1) {
            row.response_data.extra_meta = { region: "us", flags: [1, 2, 3] };
            (row.response_data.deferred as Record<string, unknown>).custom_concurrent = concurrentAddedUnknown;
          }
        },
      );

      if (mode === "reschedule") {
        const res = await recordStillProcessing(db, noSettle, {
          postId: "post-1",
          account: ACCOUNT,
          signal: SIGNAL,
          resume: { platformPostId: "pp-1", deferral: baseDeferral },
          resumeResponseData: { deferred: baseDeferral },
        }, later);
        assertEquals(res, { gaveUp: false, error: null });
      } else if (mode === "give_up") {
        const res = await recordStillProcessing(
          db,
          () => Promise.resolve({ id: "pp-1", error: null }),
          {
            postId: "post-1",
            account: ACCOUNT,
            signal: SIGNAL,
            resume: { platformPostId: "pp-1", deferral: baseDeferral },
            resumeResponseData: { deferred: baseDeferral },
          },
          pastGiveUp,
        );
        assertEquals(res.gaveUp, true);
        assertEquals(res.error, null);
      } else {
        const res = await settleResumedDeferredFailure(
          db,
          () => Promise.resolve({ id: "pp-1", error: null }),
          {
            postId: "post-1",
            account: ACCOUNT,
            resume: { platformPostId: "pp-1", deferral: baseDeferral },
            rawErrorMessage: "Reel failed",
            isTerminalFailure: true,
            recordedStoryIds: [],
          },
          NOW,
        );
        assertEquals(res.kind, "settled");
      }

      assertEquals(getCounts(), { reads: 2, updateAttempt: 2 });
      const savedData = getRow().response_data;
      assertEquals(savedData.extra_meta, { region: "us", flags: [1, 2, 3] });
      const savedDeferred = savedData.deferred as Record<string, unknown>;
      assertEquals(savedDeferred.custom_preexisting, preExistingUnknown);
      assertEquals(savedDeferred.custom_concurrent, concurrentAddedUnknown);
    }
  });

  await test.step("reordered keys in DB JSONB still pass semantic full-JSONB CAS without spurious misses", async () => {
    const { db, getCounts } = casRowDb({
      id: "pp-1",
      status: "pending",
      response_data: {
        account_username: "shop",
        nested: { b: 2, a: 1 },
        deferred: {
          next_check_at: baseDeferral.next_check_at,
          kind: baseDeferral.kind,
          container_id: baseDeferral.container_id,
          attempts: baseDeferral.attempts,
          first_deferred_at: baseDeferral.first_deferred_at,
          give_up_at: baseDeferral.give_up_at,
          claimed_until: claimedAt,
        },
      },
    });
    const res = await settleResumedDeferredFailure(
      db,
      () => Promise.resolve({ id: "pp-1", error: null }),
      {
        postId: "post-1",
        account: ACCOUNT,
        resume: { platformPostId: "pp-1", deferral: baseDeferral },
        rawErrorMessage: "Reel failed",
        isTerminalFailure: true,
        recordedStoryIds: [],
      },
      NOW,
    );
    assertEquals(res.kind, "settled");
    assertEquals(getCounts(), { reads: 1, updateAttempt: 1 });
  });

  await test.step("real supabase-js query serializes response_data eq filter cleanly with special chars and bounded URL length", async () => {
    const capturedUrls: string[] = [];
    const realisticPayload = {
      deferred: {
        ...newDeferral("threads_carousel", "c-realistic-1", NOW),
        claimed_until: claimedAt,
        carousel_children: Array.from({ length: 10 }, (_, idx) => `child_1789000000000_${idx}`),
        terminal_error_message: "Error with +plus &amp =eq ?q #hash \"quotes\" and unicode ✓",
        custom_nested: { meta: { key: "val&other=1" } },
      },
      account_username: "brand_handle+special",
      account_metadata: { account_type: "business_login", page_name: "Brand & Co." },
      unrecorded_story: { id: "story_1789001", url: "https://www.instagram.com/stories/brand/123/?a=1&b=2" },
    };
    const mockClient = createClient("https://postgrest-fixture.invalid", "anon-key", {
      global: {
        fetch: (input) => {
          const req = input instanceof Request ? input : new Request(input);
          capturedUrls.push(req.url);
          return Promise.resolve(new Response(JSON.stringify([{ id: "pp-1" }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }));
        },
      },
    });

    const query = applyDeferredRowCasFilters(
      mockClient
        .from("platform_posts")
        .update({ response_data: realisticPayload })
        .eq("id", "pp-1")
        .eq("status", "pending"),
      realisticPayload,
      realisticPayload.deferred as unknown as Record<string, unknown>,
    );
    const { data, error } = await query.select("id");
    assertEquals(error, null);
    assertEquals(data, [{ id: "pp-1" }]);
    assertEquals(capturedUrls.length, 1);
    const parsedUrl = new URL(capturedUrls[0]);
    assert(capturedUrls[0].length < 4096, `Expected serialized URL < 4096 bytes, got ${capturedUrls[0].length}`);
    const responseDataFilter = parsedUrl.searchParams.get("response_data");
    assert(responseDataFilter && responseDataFilter.startsWith("eq."));
    assertEquals(JSON.parse(responseDataFilter!.slice(3)), realisticPayload);
  });
});

Deno.test("checkpointDeferredContainer fences carousel checkpoint against live row ownership and concurrent metadata (#654)", async (test) => {
  const claimedAt = "2026-10-29T12:03:00.000Z";
  const childDeferral = {
    ...newDeferral("threads_carousel", "child-1", NOW),
    carousel_children: ["child-1", "child-2"],
    claimed_until: claimedAt,
  };
  const nextParentDeferral = {
    ...newDeferral("threads_carousel", "parent-1", NOW),
    claimed_until: claimedAt,
  };

  await test.step("refuses with ownership_lost when lease or attempts changed concurrently", async () => {
    for (const race of ["claimed_until", "attempts", "terminal"] as const) {
      const { db, getCounts, getRow } = casRowDb({
        id: "pp-1",
        status: race === "terminal" ? "failed" : "pending",
        response_data: {
          deferred: {
            ...childDeferral,
            ...(race === "claimed_until" ? { claimed_until: "2026-10-29T12:10:00.000Z" } : {}),
            ...(race === "attempts" ? { attempts: 1 } : {}),
          },
        },
      });
      const res = await checkpointDeferredContainer(db, "pp-1", childDeferral, nextParentDeferral, NOW);
      assertEquals(res.ok, false);
      if (!res.ok) assertEquals(res.reason, "ownership_lost");
      assertEquals(getCounts(), { reads: 1, updateAttempt: 0 });
      assertEquals((getRow().response_data.deferred as Record<string, unknown>).container_id, "child-1");
    }
  });

  await test.step("merges onto live row, survives benign CAS retry, preserves metadata, and removes carousel_children", async () => {
    const { db, getCounts, getRow } = casRowDb(
      {
        id: "pp-1",
        status: "pending",
        response_data: {
          deferred: { ...childDeferral, custom_preserve: { keep: true } },
          account_username: "th_user",
        },
      },
      (attempt, row) => {
        if (attempt === 1) {
          row.response_data.concurrent_top_level = "preserved";
          (row.response_data.deferred as Record<string, unknown>).concurrent_nested = { v: 2 };
        }
      },
    );
    const res = await checkpointDeferredContainer(db, "pp-1", childDeferral, nextParentDeferral, NOW);
    assertEquals(res.ok, true);
    assertEquals(getCounts(), { reads: 2, updateAttempt: 2 });
    const saved = getRow().response_data;
    assertEquals(saved.concurrent_top_level, "preserved");
    const savedDef = saved.deferred as Record<string, unknown>;
    assertEquals(savedDef.container_id, "parent-1");
    assertEquals(savedDef.custom_preserve, { keep: true });
    assertEquals(savedDef.concurrent_nested, { v: 2 });
    assertEquals("carousel_children" in savedDef, false);
    if (res.ok) {
      assertEquals(res.deferral.container_id, "parent-1");
      assertEquals("carousel_children" in res.deferral, false);
    }
  });

  await test.step("rejects missing or expired lease before reading and across retries, and renews short leases", async () => {
    for (const badLease of [undefined, null, NOW.toISOString(), new Date(NOW.getTime() - 1).toISOString()]) {
      const badDeferral = { ...childDeferral, claimed_until: badLease };
      const { db, getCounts, getRow } = casRowDb({
        id: "pp-1",
        status: "pending",
        response_data: { deferred: badDeferral },
      });
      const res = await checkpointDeferredContainer(db, "pp-1", badDeferral, nextParentDeferral, NOW);
      assertEquals(res.ok, false);
      if (!res.ok) assertEquals(res.reason, "ownership_lost");
      assertEquals(getCounts(), { reads: 0, updateAttempt: 0 });
      assertEquals((getRow().response_data.deferred as Record<string, unknown>).container_id, "child-1");
    }

    // Valid at start, expires across CAS retry after benign concurrent edit.
    let retryClockMs = NOW.getTime();
    const shortLease = new Date(NOW.getTime() + 60_000).toISOString();
    const shortDeferral = { ...childDeferral, claimed_until: shortLease };
    const { db: retryExpiredDb, getCounts: retryCounts } = casRowDb(
      {
        id: "pp-1",
        status: "pending",
        response_data: { deferred: shortDeferral },
      },
      (attempt, row) => {
        if (attempt === 1) {
          row.response_data.concurrent_note = "miss-1";
          retryClockMs = NOW.getTime() + 60_000;
        }
      },
    );
    const retryExpiredRes = await checkpointDeferredContainer(
      retryExpiredDb,
      "pp-1",
      shortDeferral,
      nextParentDeferral,
      () => new Date(retryClockMs),
    );
    assertEquals(retryExpiredRes.ok, false);
    if (!retryExpiredRes.ok) assertEquals(retryExpiredRes.reason, "ownership_lost");
    assertEquals(retryCounts(), { reads: 1, updateAttempt: 1 });

    // Renewed lease expires during CAS write -> ownership_lost.
    let postWriteClockMs = NOW.getTime();
    const { db: postWriteExpiredDb } = casRowDb(
      {
        id: "pp-1",
        status: "pending",
        response_data: { deferred: shortDeferral },
      },
      undefined,
      {
        onAfterUpdateSuccess: () => {
          postWriteClockMs += GIVE_UP_LEASE_MS;
        },
      },
    );
    const postWriteExpiredRes = await checkpointDeferredContainer(
      postWriteExpiredDb,
      "pp-1",
      shortDeferral,
      nextParentDeferral,
      () => new Date(postWriteClockMs),
    );
    assertEquals(postWriteExpiredRes.ok, false);
    if (!postWriteExpiredRes.ok) assertEquals(postWriteExpiredRes.reason, "ownership_lost");

    // Short lease renews to NOW + GIVE_UP_LEASE_MS; longer lease is preserved via Math.max.
    for (const [label, initialOffsetMs, expectedOffsetMs] of [
      ["short", 60_000, GIVE_UP_LEASE_MS],
      ["long", 5 * 60_000, 5 * 60_000],
    ] as const) {
      const leaseIso = new Date(NOW.getTime() + initialOffsetMs).toISOString();
      const deferralWithLease = { ...childDeferral, claimed_until: leaseIso };
      const { db: renewDb, getRow: getRenewRow } = casRowDb({
        id: "pp-1",
        status: "pending",
        response_data: { deferred: deferralWithLease },
      });
      const renewRes = await checkpointDeferredContainer(renewDb, "pp-1", deferralWithLease, nextParentDeferral, NOW);
      assertEquals(renewRes.ok, true, `${label} lease must succeed`);
      const expectedLeaseIso = new Date(NOW.getTime() + expectedOffsetMs).toISOString();
      assertEquals((getRenewRow().response_data.deferred as Record<string, unknown>).claimed_until, expectedLeaseIso);
      if (renewRes.ok) {
        assertEquals(renewRes.deferral.claimed_until, expectedLeaseIso);
      }
    }
  });
});

Deno.test("ensureCarouselPublishLease enforces live ownership and MIN_CAROUSEL_PUBLISH_LEASE_MS headroom (#654)", async (test) => {
  const longLeaseIso = new Date(NOW.getTime() + MIN_CAROUSEL_PUBLISH_LEASE_MS).toISOString();
  const execution: Deferral = {
    ...newDeferral("threads_carousel", "parent-1", NOW),
    claimed_until: longLeaseIso,
  };

  await test.step("rejects expired or missing execution lease without DB I/O", async () => {
    for (const badLease of [undefined, null, NOW.toISOString(), new Date(NOW.getTime() - 1).toISOString()]) {
      const { db, getCounts } = casRowDb({
        id: "pp-1",
        status: "pending",
        response_data: { deferred: { ...execution, claimed_until: badLease } },
      });
      const res = await ensureCarouselPublishLease(db, "pp-1", { ...execution, claimed_until: badLease }, "parent-1", NOW);
      assertEquals(res.ok, false);
      if (!res.ok) assertEquals(res.reason, "ownership_lost");
      assertEquals(getCounts(), { reads: 0, updateAttempt: 0 });
    }
  });

  await test.step("claims the one send with an exclusive publish_attempt_id under CAS", async () => {
    const { db, getCounts, getRow } = casRowDb({
      id: "pp-1",
      status: "pending",
      response_data: { deferred: execution, account_username: "th_user" },
    });
    const res = await ensureCarouselPublishLease(db, "pp-1", execution, "parent-1", NOW);
    assertEquals(res.ok, true);
    assertEquals(getCounts(), { reads: 1, updateAttempt: 1 });
    const expectedRenewed = new Date(NOW.getTime() + GIVE_UP_LEASE_MS).toISOString();
    const stored = getRow().response_data.deferred as Record<string, unknown>;
    assertEquals(stored.claimed_until, expectedRenewed);
    assertEquals(typeof stored.publish_attempt_id, "string");
    if (res.ok) {
      assertEquals(res.deferral.container_id, "parent-1");
      assertEquals(res.deferral.claimed_until, expectedRenewed);
      assertEquals(res.deferral.publish_attempt_id, stored.publish_attempt_id);
    }
  });

  await test.step("refuses a second send once the row carries a publish_attempt_id", async () => {
    const { db, getCounts } = casRowDb({
      id: "pp-1",
      status: "pending",
      response_data: { deferred: { ...execution, publish_attempt_id: "attempt-1" } },
    });
    const res = await ensureCarouselPublishLease(db, "pp-1", execution, "parent-1", NOW);
    assertEquals(res.ok, false);
    if (!res.ok) assertEquals(res.reason, "ownership_lost");
    assertEquals(getCounts(), { reads: 1, updateAttempt: 0 });
  });

  await test.step("renews short lease (< MIN_CAROUSEL_PUBLISH_LEASE_MS) under CAS", async () => {
    const shortLeaseIso = new Date(NOW.getTime() + MIN_CAROUSEL_PUBLISH_LEASE_MS - 1).toISOString();
    const shortExec: Deferral = { ...execution, claimed_until: shortLeaseIso };
    const { db, getCounts, getRow } = casRowDb({
      id: "pp-1",
      status: "pending",
      response_data: { deferred: shortExec, custom_keep: "yes" },
    });
    const res = await ensureCarouselPublishLease(db, "pp-1", shortExec, "parent-1", NOW);
    assertEquals(res.ok, true);
    assertEquals(getCounts(), { reads: 1, updateAttempt: 1 });
    const expectedRenewed = new Date(NOW.getTime() + GIVE_UP_LEASE_MS).toISOString();
    assertEquals((getRow().response_data.deferred as Record<string, unknown>).claimed_until, expectedRenewed);
    assertEquals((getRow().response_data as Record<string, unknown>).custom_keep, "yes");
    if (res.ok) assertEquals(res.deferral.claimed_until, expectedRenewed);
  });

  await test.step("refuses with ownership_lost when live row ownership changed or post-CAS headroom < MIN_CAROUSEL_PUBLISH_LEASE_MS", async () => {
    const staleVariants: Array<{ status: string; deferred: Record<string, unknown> }> = [
      { status: "success", deferred: execution },
      { status: "pending", deferred: { ...execution, container_id: "parent-other" } },
      { status: "pending", deferred: { ...execution, carousel_children: ["c-1"] } },
      { status: "pending", deferred: { ...execution, claimed_until: new Date(NOW.getTime() + 120_000).toISOString() } },
      { status: "pending", deferred: { ...execution, attempts: 1 } },
    ];
    for (const variant of staleVariants) {
      const { db, getCounts } = casRowDb({
        id: "pp-1",
        status: variant.status,
        response_data: { deferred: variant.deferred },
      });
      const res = await ensureCarouselPublishLease(db, "pp-1", execution, "parent-1", NOW);
      assertEquals(res.ok, false);
      if (!res.ok) assertEquals(res.reason, "ownership_lost");
      assertEquals(getCounts(), { reads: 1, updateAttempt: 0 });
    }

    const shortLeaseIso = new Date(NOW.getTime() + 10_000).toISOString();
    const shortExec: Deferral = { ...execution, claimed_until: shortLeaseIso };
    let postCasClockMs = NOW.getTime();
    const { db: thinHeadroomDb, getRow: getThinRow } = casRowDb(
      {
        id: "pp-1",
        status: "pending",
        response_data: { deferred: shortExec },
      },
      undefined,
      {
        onAfterUpdateSuccess: () => {
          postCasClockMs += GIVE_UP_LEASE_MS - MIN_CAROUSEL_PUBLISH_LEASE_MS + 1;
        },
      },
    );
    const thinHeadroomRes = await ensureCarouselPublishLease(
      thinHeadroomDb,
      "pp-1",
      shortExec,
      "parent-1",
      () => new Date(postCasClockMs),
    );
    assertEquals(thinHeadroomRes.ok, false);
    if (!thinHeadroomRes.ok) assertEquals(thinHeadroomRes.reason, "ownership_lost");
    assertEquals((getThinRow().response_data.deferred as Record<string, unknown>).publish_attempt_id, undefined);
  });

  await test.step("releases matching publish_attempt_id if CAS commits before returning an error", async () => {
    const { db, getCounts, getRow } = casRowDb(
      {
        id: "pp-1",
        status: "pending",
        response_data: { deferred: execution, account_username: "th_user" },
      },
      undefined,
      {
        commitBeforeErrorOnAttempt: 1,
        updateError: "connection reset after commit",
      },
    );
    const res = await ensureCarouselPublishLease(db, "pp-1", execution, "parent-1", NOW);
    assertEquals(res, { ok: false, reason: "error", error: "connection reset after commit" });
    assertEquals(getCounts(), { reads: 2, updateAttempt: 2 });
    assertEquals((getRow().response_data.deferred as Record<string, unknown>).publish_attempt_id, undefined);
  });

  await test.step("returns error when live row read fails", async () => {
    const { db } = fakeDb(null, undefined, true, [{ id: "pp-1" }], null, "read timeout");
    const res = await ensureCarouselPublishLease(db, "pp-1", execution, "parent-1", NOW);
    assertEquals(res, { ok: false, reason: "error", error: "read timeout" });
  });
});

Deno.test("claimDeferredExecution takes the one execution owner of a pending row", async (test) => {
  const leaseIso = new Date(NOW.getTime() + 120_000).toISOString();
  const execution: Deferral = { ...newDeferral("threads_carousel", "parent-1", NOW), claimed_until: leaseIso };

  await test.step("writes an exclusive execution owner under CAS", async () => {
    const { db, getCounts, getRow } = casRowDb({
      id: "pp-1",
      status: "pending",
      response_data: { deferred: execution, account_username: "th_user" },
    });
    const res = await claimDeferredExecution(db, "pp-1", execution, NOW);
    assertEquals(res.ok, true);
    assertEquals(getCounts(), { reads: 1, updateAttempt: 1 });
    if (res.ok) {
      assertEquals(typeof res.deferral.execution_id, "string");
      assertEquals(res.deferral.execution_claimed_until, leaseIso);
    }
    const stored = getRow().response_data.deferred as Record<string, unknown>;
    assertEquals(typeof stored.execution_id, "string");
    assertEquals(stored.execution_claimed_until, leaseIso);
    assertEquals((getRow().response_data as Record<string, unknown>).account_username, "th_user");
  });

  await test.step("refuses a row another execution already owns on the current live lease", async () => {
    const { db, getCounts } = casRowDb({
      id: "pp-1",
      status: "pending",
      response_data: {
        deferred: {
          ...execution,
          execution_id: "other-run",
          execution_claimed_until: leaseIso,
        },
      },
    });
    const res = await claimDeferredExecution(db, "pp-1", execution, NOW);
    assertEquals(res.ok, false);
    if (!res.ok) assertEquals(res.reason, "already_owned");
    assertEquals(getCounts(), { reads: 1, updateAttempt: 0 });
  });

  await test.step("reclaims a stale execution_id when execution_claimed_until is missing, expired, or from an older lease (PRRT_kwDOTBx00c7A6ftQ)", async () => {
    const staleVariants = [
      undefined,
      new Date(NOW.getTime() - 1_000).toISOString(),
      new Date(NOW.getTime() + 60_000).toISOString(),
    ];
    for (const staleExecLease of staleVariants) {
      const { db, getCounts, getRow } = casRowDb({
        id: "pp-1",
        status: "pending",
        response_data: {
          deferred: {
            ...execution,
            execution_id: "crashed-run",
            ...(staleExecLease !== undefined ? { execution_claimed_until: staleExecLease } : {}),
          },
        },
      });
      const res = await claimDeferredExecution(db, "pp-1", execution, NOW);
      assertEquals(res.ok, true);
      assertEquals(getCounts(), { reads: 1, updateAttempt: 1 });
      const stored = getRow().response_data.deferred as Record<string, unknown>;
      assertEquals(stored.execution_claimed_until, leaseIso);
      if (res.ok) {
        assert(res.deferral.execution_id && res.deferral.execution_id !== "crashed-run");
        assertEquals(stored.execution_id, res.deferral.execution_id);
      }
    }
  });

  await test.step("refuses a missing or expired lease without DB I/O", async () => {
    for (const badLease of [undefined, new Date(NOW.getTime() - 1).toISOString()]) {
      const { db, getCounts } = casRowDb({
        id: "pp-1",
        status: "pending",
        response_data: { deferred: { ...execution, claimed_until: badLease } },
      });
      const res = await claimDeferredExecution(db, "pp-1", { ...execution, claimed_until: badLease }, NOW);
      assertEquals(res.ok, false);
      if (!res.ok) assertEquals(res.reason, "ownership_lost");
      assertEquals(getCounts(), { reads: 0, updateAttempt: 0 });
    }
  });

  await test.step("concurrent claimDeferredExecution calls on one lease admit at most one execution owner", async () => {
    const { db, getRow } = casRowDb({
      id: "pp-1",
      status: "pending",
      response_data: { deferred: execution, account_username: "th_user" },
    });
    const [a, b] = await Promise.all([
      claimDeferredExecution(db, "pp-1", execution, NOW),
      claimDeferredExecution(db, "pp-1", execution, NOW),
    ]);
    const winners = [a, b].filter((r) => r.ok);
    const losers = [a, b].filter((r) => !r.ok);
    assertEquals(winners.length, 1);
    assertEquals(losers.length, 1);
    if (!losers[0].ok) assertEquals(losers[0].reason, "already_owned");
    const stored = getRow().response_data.deferred as Record<string, unknown>;
    if (winners[0].ok) {
      assertEquals(stored.execution_id, winners[0].deferral.execution_id);
    }
  });

  await test.step("concurrent ensureCarouselPublishLease calls on one lease admit at most one publish_attempt_id", async () => {
    const { db, getRow } = casRowDb({
      id: "pp-1",
      status: "pending",
      response_data: { deferred: execution, account_username: "th_user" },
    });
    const [a, b] = await Promise.all([
      ensureCarouselPublishLease(db, "pp-1", execution, "parent-1", NOW),
      ensureCarouselPublishLease(db, "pp-1", execution, "parent-1", NOW),
    ]);
    const winners = [a, b].filter((r) => r.ok);
    const losers = [a, b].filter((r) => !r.ok);
    assertEquals(winners.length, 1);
    assertEquals(losers.length, 1);
    if (!losers[0].ok) assertEquals(losers[0].reason, "ownership_lost");
    const stored = getRow().response_data.deferred as Record<string, unknown>;
    if (winners[0].ok) {
      assertEquals(stored.publish_attempt_id, winners[0].deferral.publish_attempt_id);
    }
  });
});
