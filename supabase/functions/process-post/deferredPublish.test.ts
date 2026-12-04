import { assert, assertEquals, assertInstanceOf } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { CHECK_ONCE_DEADLINE, pollContainer } from "../_shared/metaContainerStatus.ts";
import { CHECK_TIMEOUT_MS } from "./instagramPublish.ts";
import {
  abandonReason,
  accountTiming,
  claimFollowUps,
  FOLLOW_UP_REQUEST_MS,
  followUpTimeoutMs,
  RECORD_RESERVE_MS,
  bufferAfterFinishedMs,
  ContainerStillProcessing,
  DEFERRAL_GIVE_UP_MS,
  deferrableDeadline,
  deferralGiveUpMessage,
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
    ["response_data->deferred->>container_id", "c-9"],
    ["response_data->deferred->>claimed_until", null],
    ["response_data->deferred->>next_check_at", deferral.next_check_at],
    ["response_data->deferred->>attempts", "0"],
    ["response_data->deferred->>followups_started_at", null],
    ["response_data->deferred->>terminal_error_message", null],
    ["response_data->unrecorded_story->>id", null],
  ]);
  const values = writes[0].values as { response_data: Record<string, unknown> };
  assertEquals(values.response_data.account_username, "shop");
  assertEquals(values.response_data.deferred, nextDeferral(deferral, later));
});

Deno.test("a resumed run past the deadline settles the row failed instead", async () => {
  const deferral = newDeferral("threads", "c-9", NOW);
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
  }, new Date(NOW.getTime() + DEFERRAL_GIVE_UP_MS));
  assertEquals(result, { gaveUp: true, error: null });
  assertEquals(writes.length, 0);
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

function casRowDb(
  initialRow: { id: string; status: string; response_data: Record<string, unknown> },
  onBeforeUpdate?: (attempt: number, row: { id: string; status: string; response_data: Record<string, unknown> }) => void,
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
        const filters: Array<[string, string | null]> = [];
        const chain = {
          eq: (column: string, value: string) => {
            filters.push([column, value]);
            return chain;
          },
          is: (column: string, value: null) => {
            filters.push([column, value]);
            return chain;
          },
          select: () => {
            updateAttempt += 1;
            onBeforeUpdate?.(updateAttempt, row);
            const deferred = (row.response_data.deferred as Record<string, unknown> | undefined) ?? {};
            const story = row.response_data.unrecorded_story as Record<string, unknown> | undefined;
            const matches = filters.every(([column, expected]) => {
              let actual: unknown;
              if (column === "id") actual = row.id;
              else if (column === "status") actual = row.status;
              else if (column.startsWith("response_data->deferred->>")) {
                actual = deferred[column.slice("response_data->deferred->>".length)] ?? null;
              } else if (column === "response_data->unrecorded_story->>id") {
                actual = story && typeof story === "object" ? story.id ?? null : null;
              }
              return actual == null ? expected === null : String(actual) === expected;
            });
            if (!matches) return Promise.resolve({ data: [], error: null });
            if (values.response_data) row = { ...row, response_data: structuredClone(values.response_data) };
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
