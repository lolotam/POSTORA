import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  type ClaimedAttempt,
  type EventReplayResult,
  isPastHorizon,
  nextCheckDelayMs,
  observationOf,
  type PublishStatusRead,
  runTikTokPublishRecovery,
  type SettleInput,
  type TikTokRecoveryPorts,
} from "./tiktokPublishRecovery.ts";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");

function attempt(overrides: Partial<ClaimedAttempt> = {}): ClaimedAttempt {
  return {
    platformPostId: "pp-1",
    postId: "post-1",
    socialAccountId: "acct-1",
    publishId: "publish-1",
    leaseToken: "lease-1",
    checks: 0,
    giveUpAt: new Date(NOW + 60 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

interface FakeOptions {
  claimed?: ClaimedAttempt[];
  replay?: EventReplayResult | Error;
  terminal?: boolean | Error;
  token?: string | null;
  budget?: boolean;
  status?: PublishStatusRead | Error;
  settle?: "settled" | "already_terminal" | "refused" | Error;
  reschedule?: boolean;
  stopPolling?: boolean;
  claimError?: Error;
}

function fakePorts(options: FakeOptions = {}) {
  const calls = {
    replay: [] as string[],
    status: [] as string[],
    reserve: [] as string[],
    settle: [] as SettleInput[],
    reschedule: [] as { platformPostId: string; leaseToken: string; nextCheckAt: string; observation: string }[],
    stop: [] as { platformPostId: string; leaseToken: string; observation: string }[],
  };
  const logs: { level: string; message: string; metadata: Record<string, unknown> }[] = [];

  const ports: TikTokRecoveryPorts = {
    claim: () => options.claimError
      ? Promise.reject(options.claimError)
      : Promise.resolve(options.claimed ?? [attempt()]),
    replayEvents: (publishId) => {
      calls.replay.push(publishId);
      return options.replay instanceof Error
        ? Promise.reject(options.replay)
        : Promise.resolve(options.replay ?? "none");
    },
    isTerminal: () => options.terminal instanceof Error
      ? Promise.reject(options.terminal)
      : Promise.resolve(options.terminal ?? false),
    readAccount: () => Promise.resolve({ token: options.token === undefined ? "tok" : options.token, handle: "tt_a" }),
    reserveStatusQuery: (accountId) => {
      calls.reserve.push(accountId);
      return Promise.resolve(options.budget ?? true);
    },
    fetchStatus: (_token, publishId) => {
      calls.status.push(publishId);
      return options.status instanceof Error
        ? Promise.reject(options.status)
        : Promise.resolve(options.status ?? { kind: "pending" });
    },
    settle: (input) => {
      calls.settle.push(input);
      return options.settle instanceof Error
        ? Promise.reject(options.settle)
        : Promise.resolve(options.settle ?? "settled");
    },
    reschedule: (input) => {
      calls.reschedule.push(input);
      return Promise.resolve(options.reschedule ?? true);
    },
    stopPolling: (input) => {
      calls.stop.push(input);
      return Promise.resolve(options.stopPolling ?? true);
    },
    log: (level, message, metadata) => {
      logs.push({ level, message, metadata });
      return Promise.resolve();
    },
    now: () => NOW,
  };
  return { ports, calls, logs };
}

const run = (ports: TikTokRecoveryPorts, extra: { deadlineMs?: number } = {}) =>
  runTikTokPublishRecovery(ports, { random: () => 0.5, ...extra });

Deno.test("a worker that died after the upload is settled from the status endpoint", async () => {
  const { ports, calls } = fakePorts({
    status: { kind: "complete", providerPostId: "video-1" },
  });
  const summary = await run(ports);
  assertEquals(summary.settled, 1);
  assertEquals(calls.status, ["publish-1"]);
  assertEquals(calls.settle[0], {
    platformPostId: "pp-1",
    publishId: "publish-1",
    socialAccountId: "acct-1",
    status: "success",
    providerPostId: "video-1",
    providerPostUrl: "https://www.tiktok.com/@tt_a/video/video-1",
    errorMessage: null,
  });
});

Deno.test("a stored complete event settles the row with no status call at all", async () => {
  const { ports, calls } = fakePorts({ replay: "applied", terminal: true });
  const summary = await run(ports);
  assertEquals(summary.already_terminal, 1);
  assertEquals(calls.status, []);
  assertEquals(calls.reserve, []);
  assertEquals(calls.settle, []);
});

Deno.test("a confirmed provider failure settles the same row as failed with TikTok's reason", async () => {
  const { ports, calls } = fakePorts({ status: { kind: "failed", reason: "picture_size_check_failed" } });
  const summary = await run(ports);
  assertEquals(summary.settled, 1);
  assertEquals(calls.settle[0].status, "failed");
  assertEquals(calls.settle[0].errorMessage, "TikTok publish failed: picture_size_check_failed");
  assertEquals(calls.settle[0].providerPostId, null);
});

Deno.test("an error envelope, a timeout and an invalid token never settle", async () => {
  for (const status of [
    { kind: "unavailable", code: "PROVIDER_UNAVAILABLE" },
    { kind: "unavailable", code: "TOKEN_INVALID" },
    { kind: "pending" },
  ] as PublishStatusRead[]) {
    const { ports, calls } = fakePorts({ status });
    const summary = await run(ports);
    assertEquals(calls.settle, []);
    assertEquals(summary.rescheduled, 1);
    assertEquals(calls.reschedule[0].observation, observationOf(status));
  }
});

Deno.test("a missing token and an exhausted budget make no provider call", async () => {
  const noToken = fakePorts({ token: null });
  const noTokenSummary = await run(noToken.ports);
  assertEquals(noToken.calls.status, []);
  assertEquals(noToken.calls.reserve, []);
  assertEquals(noTokenSummary.rescheduled, 1);
  assertEquals(noToken.calls.reschedule[0].observation, "no_token");

  const noBudget = fakePorts({ budget: false });
  const noBudgetSummary = await run(noBudget.ports);
  assertEquals(noBudget.calls.status, []);
  assertEquals(noBudgetSummary.rescheduled, 1);
  assertEquals(noBudget.calls.reschedule[0].observation, "budget_exhausted");
});

Deno.test("the backoff is bounded and jittered", () => {
  assertEquals(nextCheckDelayMs(0, 0.5), 60_000);
  assertEquals(nextCheckDelayMs(4, 0.5), 30 * 60_000);
  assertEquals(nextCheckDelayMs(99, 0.5), 30 * 60_000);
  assertEquals(nextCheckDelayMs(0, 0), 48_000);
  assertEquals(nextCheckDelayMs(0, 1), 72_000);
  assertEquals(nextCheckDelayMs(-5, 0.5), 60_000);
});

Deno.test("a lost lease writes nothing and the row is counted as skipped", async () => {
  const { ports, calls } = fakePorts({ status: { kind: "pending" }, reschedule: false });
  const summary = await run(ports);
  assertEquals(summary.rescheduled, 0);
  assertEquals(summary.skipped, 1);
  assertEquals(calls.reschedule.length, 1);
});

Deno.test("past the horizon the pass stops polling, alerts, and never settles", async () => {
  const { ports, calls, logs } = fakePorts({
    claimed: [attempt({ giveUpAt: new Date(NOW - 1000).toISOString(), checks: 9 })],
    status: { kind: "pending" },
  });
  const summary = await run(ports);
  assertEquals(summary.stopped, 1);
  assertEquals(calls.settle, []);
  assertEquals(calls.reschedule, []);
  assertEquals(calls.stop[0].observation, "pending");
  assertEquals(logs.length, 1);
  assertEquals(logs[0].level, "error");
  assertEquals(logs[0].metadata.event, "tiktok_publish_polling_stopped");
});

Deno.test("a stopped row that lost its lease is not counted as stopped", async () => {
  const { ports } = fakePorts({
    claimed: [attempt({ giveUpAt: new Date(NOW - 1000).toISOString() })],
    status: { kind: "pending" },
    stopPolling: false,
  });
  const summary = await run(ports);
  assertEquals(summary.stopped, 0);
  assertEquals(summary.skipped, 1);
});

Deno.test("ambiguous saved events are reported and the exact row is still read", async () => {
  const { ports, calls, logs } = fakePorts({
    replay: "ambiguous",
    status: { kind: "complete", providerPostId: "video-2" },
  });
  const summary = await run(ports);
  assertEquals(logs[0].metadata.event, "tiktok_publish_recovery_ambiguous_events");
  assertEquals(calls.status, ["publish-1"]);
  assertEquals(summary.settled, 1);
});

Deno.test("a refused settlement is an error, never a silent success", async () => {
  const { ports, logs } = fakePorts({ status: { kind: "complete", providerPostId: "v" }, settle: "refused" });
  const summary = await run(ports);
  assertEquals(summary.settled, 0);
  assertEquals(summary.errors, 1);
  assertEquals(logs[0].metadata.event, "tiktok_publish_recovery_settle_refused");
});

Deno.test("one failing row does not cost the pass the others", async () => {
  const { ports, calls } = fakePorts({
    claimed: [attempt({ platformPostId: "pp-bad", publishId: "publish-bad" }), attempt()],
    replay: "none",
    status: { kind: "complete", providerPostId: "video-3" },
  });
  // The first row's replay fails; the second must still be drained.
  let first = true;
  ports.replayEvents = (publishId) => {
    calls.replay.push(publishId);
    if (first) {
      first = false;
      return Promise.reject(new Error("tiktok_webhook_events_read_failed"));
    }
    return Promise.resolve("none");
  };
  const summary = await run(ports);
  assertEquals(summary.errors, 1);
  assertEquals(summary.settled, 1);
  assertEquals(calls.settle.length, 1);
  assertEquals(calls.settle[0].platformPostId, "pp-1");
});

Deno.test("a failed claim is not reported as nothing due", async () => {
  const { ports } = fakePorts({ claimError: new Error("claim_tiktok_publish_checks failed") });
  let thrown: unknown = null;
  try {
    await run(ports);
  } catch (error) {
    thrown = error;
  }
  assert(thrown instanceof Error);
  assertEquals((thrown as Error).message, "claim_tiktok_publish_checks failed");
});

Deno.test("a passed deadline leaves the remaining rows to the next pass", async () => {
  const { ports, calls } = fakePorts({
    claimed: [attempt({ platformPostId: "pp-1" }), attempt({ platformPostId: "pp-2" })],
    status: { kind: "complete", providerPostId: "video-4" },
  });
  const summary = await runTikTokPublishRecovery(ports, { deadlineMs: NOW, random: () => 0.5 });
  assertEquals(summary.claimed, 2);
  assertEquals(summary.skipped, 2);
  assertEquals(calls.status, []);
});

Deno.test("the horizon comparison is total", () => {
  assertEquals(isPastHorizon(null, NOW), false);
  assertEquals(isPastHorizon("not a date", NOW), false);
  assertEquals(isPastHorizon(new Date(NOW - 1).toISOString(), NOW), true);
  assertEquals(isPastHorizon(new Date(NOW + 1).toISOString(), NOW), false);
});
