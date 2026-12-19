import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { createTikTokRecoveryPorts } from "./deps.ts";
import {
  type ClaimedAttempt,
  type EventReplayResult,
  isPastHorizon,
  nextCheckDelayMs,
  observationOf,
  type PublishStatusRead,
  runTikTokPublishRecovery,
  safeErrorCode,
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
    eventOnly: false,
    fanoutOnly: false,
    pollingStoppedAt: null,
    eventChecks: 0,
    fanoutChecks: 0,
    postUserId: "user-1",
    frozenIdentity: "open-1",
    ...overrides,
  };
}

interface FakeOptions {
  claimed?: ClaimedAttempt[];
  eventWork?: ClaimedAttempt[];
  fanoutWork?: ClaimedAttempt[];
  replay?: EventReplayResult | Error;
  replayApplied?: number;
  terminal?: boolean | Error;
  token?: string | null;
  /** The stable reason the account read refused with. */
  accountRefused?: string | null;
  budget?: boolean;
  status?: PublishStatusRead | Error;
  settle?: "settled" | "already_terminal" | "refused" | Error;
  reschedule?: boolean;
  rescheduleEvent?: boolean;
  stopPolling?: boolean;
  recoverFanout?: Error;
  claimError?: Error;
  claimEventError?: Error;
  claimFanoutError?: Error;
  claimReceiptError?: Error;
  /** The publish ids of saved events whose result row went with the account. */
  receiptPublishIds?: string[];
}

function fakePorts(options: FakeOptions = {}) {
  const calls = {
    replay: [] as string[],
    status: [] as string[],
    reserve: [] as string[],
    account: [] as { socialAccountId: string; expectedUserId: string | null; expectedPlatformUserId: string | null }[],
    settle: [] as SettleInput[],
    reschedule: [] as {
      platformPostId: string;
      leaseToken: string;
      nextCheckAt: string;
      observation: string;
      checkPerformed: boolean;
    }[],
    rescheduleEvent: [] as { platformPostId: string; leaseToken: string; nextEventCheckAt: string; observation: string }[],
    stop: [] as { platformPostId: string; leaseToken: string; observation: string }[],
    fanout: [] as { postId: string; platformPostId: string }[],
    released: [] as { platformPostId: string; leaseToken: string; nextCheckAt: string; reason: string }[],
  };
  const logs: { level: string; message: string; metadata: Record<string, unknown> }[] = [];

  const ports: TikTokRecoveryPorts = {
    claim: () => options.claimError
      ? Promise.reject(options.claimError)
      : Promise.resolve(options.claimed ?? [attempt()]),
    claimEventWork: () => options.claimEventError
      ? Promise.reject(options.claimEventError)
      : Promise.resolve(options.eventWork ?? []),
    claimFanoutWork: () => options.claimFanoutError
      ? Promise.reject(options.claimFanoutError)
      : Promise.resolve(options.fanoutWork ?? []),
    claimReceiptEvents: () => options.claimReceiptError
      ? Promise.reject(options.claimReceiptError)
      : Promise.resolve(options.receiptPublishIds ?? []),
    replayEvents: (publishId) => {
      calls.replay.push(publishId);
      if (options.replay instanceof Error) return Promise.reject(options.replay);
      return Promise.resolve({ outcome: options.replay ?? "none", applied: options.replayApplied ?? 0 });
    },
    isTerminal: () => options.terminal instanceof Error
      ? Promise.reject(options.terminal)
      : Promise.resolve(options.terminal ?? false),
    readAccount: (input) => {
      calls.account.push(input);
      const refused = options.accountRefused ?? null;
      return Promise.resolve({
        token: refused !== null ? null : (options.token === undefined ? "tok" : options.token),
        handle: "tt_a",
        refused,
      });
    },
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
    rescheduleEventCheck: (input) => {
      calls.rescheduleEvent.push(input);
      return Promise.resolve(options.rescheduleEvent ?? true);
    },
    stopPolling: (input) => {
      calls.stop.push(input);
      return Promise.resolve(options.stopPolling ?? true);
    },
    recoverFanout: (input) => {
      calls.fanout.push(input);
      return options.recoverFanout ? Promise.reject(options.recoverFanout) : Promise.resolve({ recovered: true });
    },
    releaseFanoutClaim: (input) => {
      calls.released.push(input);
      return Promise.resolve(true);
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
    leaseToken: "lease-1",
  });
});

Deno.test("a saved event of a disconnected attempt is replayed with no row and no token", async () => {
  const { ports, calls } = fakePorts({
    claimed: [],
    receiptPublishIds: ["pub-receipt"],
    replay: "applied",
    replayApplied: 1,
  });
  const summary = await run(ports);
  assertEquals(summary.receipt_events, 1);
  assertEquals(summary.events_applied, 1);
  assertEquals(calls.replay, ["pub-receipt"]);
  assertEquals(calls.status, []);
  assertEquals(calls.account, []);
  assertEquals(calls.reserve, []);
});

Deno.test("a detached success is applied even when four status reads exhaust the pass", async () => {
  const { ports, calls } = fakePorts({
    claimed: [1, 2, 3, 4].map((id) => attempt({ platformPostId: `pp-${id}`, publishId: `live-${id}` })),
    receiptPublishIds: ["detached"],
  });
  let now = NOW;
  ports.now = () => now;
  const fetch = ports.fetchStatus;
  ports.fetchStatus = (token, publishId) => {
    now += 10_000;
    return fetch(token, publishId);
  };
  const replay = ports.replayEvents;
  ports.replayEvents = (id) => id === "detached"
    ? Promise.resolve({ outcome: "applied", applied: 1 })
    : replay(id);

  const summary = await run(ports, { deadlineMs: NOW + 40_000 });
  assertEquals(summary.events_applied, 1);
  assertEquals(summary.skipped, 0);
  assertEquals(calls.status, ["live-1", "live-2", "live-3", "live-4"]);
});

Deno.test("slow detached replays leave time to check live rows in a mixed pass", async () => {
  const { ports, calls } = fakePorts({ receiptPublishIds: ["detached-a", "detached-b"] });
  let now = NOW;
  ports.now = () => now;
  const replay = ports.replayEvents;
  ports.replayEvents = (id) => {
    if (id.startsWith("detached")) now += 20_000;
    return replay(id);
  };

  const summary = await run(ports, { deadlineMs: NOW + 40_000 });
  assertEquals(calls.replay, ["detached-a", "publish-1"]);
  assertEquals(summary.skipped, 1);
  assertEquals(calls.status, ["publish-1"]);
});

Deno.test("a detached receipt lookup failure is reported without blocking live polling", async () => {
  const { ports, calls, logs } = fakePorts({ claimReceiptError: new Error("receipt_read_failed") });
  const summary = await run(ports);
  assertEquals(summary.errors, 1);
  assertEquals(calls.status, ["publish-1"]);
  assert(logs.some((entry) => entry.metadata.event === "tiktok_publish_recovery_receipt_claim_failed"));
});

Deno.test("a receipt replay that fails is reported and never stops the pass", async () => {
  const { ports, logs } = fakePorts({
    claimed: [],
    receiptPublishIds: ["pub-receipt"],
    replay: new Error("receipt settle failed"),
  });
  const summary = await run(ports);
  assertEquals(summary.errors, 1);
  assertEquals(summary.events_applied, 0);
  assert(
    logs.some((entry) => entry.metadata.event === "tiktok_publish_recovery_receipt_event_failed"),
    "the failed replay is reported",
  );
});
Deno.test("a stored complete event settles the row with no status call at all", async () => {
  const { ports, calls } = fakePorts({ replay: "applied", replayApplied: 2, terminal: true });
  const summary = await run(ports);
  assertEquals(summary.already_terminal, 1);
  assertEquals(summary.events_applied, 2);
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
    assertEquals(calls.reschedule[0].checkPerformed, true);
  }
});

Deno.test("a missing token and an exhausted budget make no provider call and count no check", async () => {
  const noToken = fakePorts({ token: null });
  const noTokenSummary = await run(noToken.ports);
  assertEquals(noToken.calls.status, []);
  assertEquals(noToken.calls.reserve, []);
  assertEquals(noTokenSummary.rescheduled, 1);
  assertEquals(noToken.calls.reschedule[0].observation, "no_token");
  assertEquals(noToken.calls.reschedule[0].checkPerformed, false);

  const noBudget = fakePorts({ budget: false });
  const noBudgetSummary = await run(noBudget.ports);
  assertEquals(noBudget.calls.status, []);
  // The budget is consulted BEFORE the provider call, and an exhausted one
  // stops the row there without counting a check.
  assertEquals(noBudget.calls.reserve, ["acct-1"]);
  assertEquals(noBudgetSummary.rescheduled, 1);
  assertEquals(noBudget.calls.reschedule[0].observation, "budget_exhausted");
  assertEquals(noBudget.calls.reschedule[0].checkPerformed, false);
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

Deno.test("at the horizon replay still runs but no token, budget or status is requested", async () => {
  const { ports, calls, logs } = fakePorts({
    claimed: [attempt({ giveUpAt: new Date(NOW).toISOString(), checks: 9 })],
    status: { kind: "complete", providerPostId: "unreachable" },
  });
  const summary = await run(ports);
  assertEquals(calls.replay, ["publish-1"]);
  assertEquals(calls.account, []);
  assertEquals(calls.reserve, []);
  assertEquals(calls.status, []);
  assertEquals(summary.stopped, 1);
  assertEquals(calls.settle, []);
  assertEquals(calls.reschedule, []);
  assertEquals(calls.stop[0].observation, "polling_horizon_reached");
  assertEquals(logs.length, 1);
  assertEquals(logs[0].level, "error");
  assertEquals(logs[0].metadata.event, "tiktok_publish_polling_stopped");
});

for (const boundary of ["account", "budget"]) {
  Deno.test(`polling stops when the horizon passes during the ${boundary} lookup`, async () => {
    const { ports, calls } = fakePorts({ claimed: [attempt({ giveUpAt: new Date(NOW + 1).toISOString() })] });
    const readAccount = ports.readAccount;
    const reserve = ports.reserveStatusQuery;
    ports.readAccount = async (id) => {
      const account = await readAccount(id);
      if (boundary === "account") ports.now = () => NOW + 1;
      return account;
    };
    ports.reserveStatusQuery = async (id) => {
      const reserved = await reserve(id);
      ports.now = () => NOW + 1;
      return reserved;
    };
    const summary = await run(ports);
    assertEquals(summary.stopped, 1);
    assertEquals(calls.reserve.length, boundary === "account" ? 0 : 1);
    assertEquals(calls.status, []);
  });
}

Deno.test("a saved result wins over the cutoff on an expired polling claim", async () => {
  const { ports, calls } = fakePorts({
    claimed: [attempt({ giveUpAt: new Date(NOW - 1).toISOString() })],
    replay: "applied",
    replayApplied: 1,
    terminal: true,
  });
  const summary = await run(ports);
  assertEquals(summary.already_terminal, 1);
  assertEquals(summary.events_applied, 1);
  assertEquals(calls.stop, []);
  assertEquals(calls.account, []);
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

// ---------------------------------------------------------------------------
// The saved-event work (D2c).
// ---------------------------------------------------------------------------

Deno.test("an event-only row is drained with NO provider call at all", async () => {
  const { ports, calls } = fakePorts({
    claimed: [],
    eventWork: [attempt({ platformPostId: "pp-event", publishId: "publish-event", eventOnly: true })],
    replay: "none",
  });
  const summary = await run(ports);
  assertEquals(summary.event_work, 1);
  assertEquals(summary.rescheduled, 1);
  assertEquals(calls.account, []);
  assertEquals(calls.reserve, []);
  assertEquals(calls.status, []);
  assertEquals(calls.settle, []);
  assertEquals(calls.reschedule, []);
  assertEquals(calls.rescheduleEvent.length, 1);
  assertEquals(calls.rescheduleEvent[0].observation, "event_work");
});

Deno.test("an event-only row past the horizon stops the polling and alerts, even with an invalid token", async () => {
  const { ports, calls, logs } = fakePorts({
    claimed: [],
    eventWork: [attempt({
      eventOnly: true,
      giveUpAt: new Date(NOW - 1000).toISOString(),
      pollingStoppedAt: null,
    })],
    replay: "none",
  });
  const summary = await run(ports);
  assertEquals(summary.stopped, 1);
  assertEquals(calls.status, []);
  assertEquals(calls.stop.length, 1);
  assertEquals(logs[0].metadata.event, "tiktok_publish_polling_stopped");
});

Deno.test("a delayed event beyond 24 hours still settles the row, with no provider call", async () => {
  const { ports, calls } = fakePorts({
    claimed: [],
    eventWork: [attempt({
      eventOnly: true,
      giveUpAt: new Date(NOW - 60 * 60 * 1000).toISOString(),
      pollingStoppedAt: new Date(NOW - 30 * 60 * 1000).toISOString(),
    })],
    replay: "applied",
    terminal: true,
  });
  const summary = await run(ports);
  assertEquals(summary.already_terminal, 1);
  assertEquals(calls.status, []);
  assertEquals(calls.stop, []);
  assertEquals(calls.rescheduleEvent, []);
});

Deno.test("a stopped row that is still pending is only rescheduled on the event clock", async () => {
  const { ports, calls } = fakePorts({
    claimed: [],
    eventWork: [attempt({
      eventOnly: true,
      giveUpAt: new Date(NOW - 1000).toISOString(),
      pollingStoppedAt: new Date(NOW - 1000).toISOString(),
    })],
    replay: "none",
  });
  const summary = await run(ports);
  assertEquals(summary.rescheduled, 1);
  assertEquals(calls.stop, []);
  assertEquals(calls.rescheduleEvent.length, 1);
});

Deno.test("a failed apply is replayed again after the polling stopped", async () => {
  const { ports, calls } = fakePorts({
    claimed: [],
    eventWork: [attempt({
      eventOnly: true,
      pollingStoppedAt: new Date(NOW - 1000).toISOString(),
    })],
    replay: "unmatched",
  });
  const summary = await run(ports);
  assertEquals(summary.rescheduled, 1);
  assertEquals(calls.replay, ["publish-1"]);
  assertEquals(calls.status, []);
});

Deno.test("the event backoff uses the event check count, not the polling one", async () => {
  const { ports, calls } = fakePorts({
    claimed: [],
    eventWork: [attempt({
      eventOnly: true,
      pollingStoppedAt: new Date(NOW - 1000).toISOString(),
      checks: 9,
      eventChecks: 0,
    })],
    replay: "none",
  });
  await run(ports);
  const scheduled = Date.parse(calls.rescheduleEvent[0].nextEventCheckAt);
  assertEquals(scheduled - NOW, 60_000);
});

// ---------------------------------------------------------------------------
// The fan-out a dead worker never closed (D7).
// ---------------------------------------------------------------------------

Deno.test("a fan-out row is recovered with no provider call and its claim is handed back", async () => {
  const { ports, calls } = fakePorts({
    claimed: [],
    fanoutWork: [attempt({ platformPostId: "pp-fanout", fanoutOnly: true })],
  });
  const summary = await run(ports);
  assertEquals(summary.fanout_work, 1);
  assertEquals(summary.fanout_recovered, 1);
  assertEquals(calls.replay, []);
  assertEquals(calls.status, []);
  assertEquals(calls.account, []);
  assertEquals(calls.fanout, [{ postId: "post-1", platformPostId: "pp-fanout" }]);
  assertEquals(calls.released.length, 1);
  assertEquals(calls.released[0].platformPostId, "pp-fanout");
  assertEquals(calls.released[0].leaseToken, "lease-1");
  assertEquals(calls.released[0].nextCheckAt, "2026-12-16T12:01:00.000Z");
  assertEquals(calls.released[0].reason, "recovered");
});

function fanoutRpc(answer: unknown) {
  const client = createClient("https://example.invalid", "fixture", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      fetch: (url) => {
        assert(String(url).endsWith("/rest/v1/rpc/recover_tiktok_publish_fanout"));
        return Promise.resolve(Response.json(answer));
      },
    },
  });
  return createTikTokRecoveryPorts(client).recoverFanout;
}

Deno.test("a refused fan-out releases its lease and reports the SQL reason without claiming success", async () => {
  const { ports, calls, logs } = fakePorts({
    claimed: [],
    fanoutWork: [attempt({ fanoutOnly: true })],
  });
  ports.recoverFanout = fanoutRpc({ recovered: false, reason: "active_provider_session", detail: "private" });
  const summary = await run(ports);
  assertEquals(summary.fanout_recovered, 0);
  assertEquals(summary.refused, 1);
  assertEquals(summary.errors, 0);
  assertEquals(calls.released.length, 1);
  assertEquals(calls.released[0].platformPostId, "pp-1");
  assertEquals(calls.released[0].reason, "refused");
  assertEquals(logs[0].metadata, {
    event: "tiktok_publish_fanout_recovery_refused",
    post_id: "post-1",
    platform_post_id: "pp-1",
    reason: "active_provider_session",
  });
});

Deno.test("a fan-out refusal on a polling row is logged without losing the status result", async () => {
  const { ports, logs } = fakePorts({ status: { kind: "complete", providerPostId: "video-1" } });
  ports.recoverFanout = fanoutRpc({ recovered: false, reason: "content_changed" });
  const summary = await run(ports);
  assertEquals(summary.settled, 1);
  assertEquals(summary.fanout_recovered, 0);
  assertEquals(logs[0].metadata.reason, "content_changed");
});

Deno.test("a malformed fan-out RPC reply is an error and never a successful recovery", async () => {
  const { ports, calls } = fakePorts({ claimed: [], fanoutWork: [attempt({ fanoutOnly: true })] });
  ports.recoverFanout = fanoutRpc({ recovered: "false" });
  const summary = await run(ports);
  assertEquals(summary.fanout_recovered, 0);
  assertEquals(summary.errors, 1);
  assertEquals(calls.released.length, 1);
});

Deno.test("every drained row asks for the fan-out recovery, and its failure is isolated", async () => {
  const { ports, calls } = fakePorts({ status: { kind: "pending" } });
  await run(ports);
  assertEquals(calls.fanout, [{ postId: "post-1", platformPostId: "pp-1" }]);

  const failing = fakePorts({
    status: { kind: "pending" },
    recoverFanout: new Error("recover_tiktok_publish_fanout failed"),
  });
  const summary = await run(failing.ports);
  assertEquals(summary.rescheduled, 1);
  assertEquals(summary.errors, 0);
  assertEquals(failing.logs.some((log) => log.metadata.event === "tiktok_publish_fanout_recovery_failed"), true);
});

// ---------------------------------------------------------------------------
// The refusals.
// ---------------------------------------------------------------------------

Deno.test("an ambiguous replay is refused: nothing is polled and nothing is settled", async () => {
  const { ports, calls, logs } = fakePorts({
    replay: "ambiguous",
    status: { kind: "complete", providerPostId: "video-2" },
  });
  const summary = await run(ports);
  assertEquals(summary.refused, 1);
  assertEquals(calls.status, []);
  assertEquals(calls.reserve, []);
  assertEquals(calls.settle, []);
  assertEquals(logs[0].metadata.event, "tiktok_publish_recovery_ambiguous_events");
  assertEquals(calls.rescheduleEvent, []);
  assertEquals(calls.reschedule[0].observation, "events:ambiguous");
  assertEquals(calls.reschedule[0].checkPerformed, false);
});

Deno.test("a saved event that contradicts the stored winner is refused too", async () => {
  const { ports, calls, logs } = fakePorts({ replay: "conflict", terminal: true });
  const summary = await run(ports);
  assertEquals(summary.refused, 1);
  assertEquals(calls.settle, []);
  assertEquals(logs[0].metadata.event, "tiktok_publish_recovery_conflicting_events");
});

Deno.test("a refused settlement is an error, never a silent success", async () => {
  const { ports, logs, calls } = fakePorts({ status: { kind: "complete", providerPostId: "v" }, settle: "refused" });
  const summary = await run(ports);
  assertEquals(summary.settled, 0);
  assertEquals(summary.errors, 1);
  assertEquals(logs[0].metadata.event, "tiktok_publish_recovery_settle_refused");
  assertEquals(calls.reschedule[0].observation, "settlement_refused");
  assertEquals(calls.reschedule[0].checkPerformed, true);
});

// ---------------------------------------------------------------------------
// A row that fails must not starve the rows behind it.
// ---------------------------------------------------------------------------

Deno.test("a replay error delays the next poll without counting a status request", async () => {
  const { ports, calls } = fakePorts({
    claimed: [attempt({ checks: 2, eventChecks: 0 })],
    replay: new Error("tiktok_webhook_events_read_failed"),
  });
  const summary = await run(ports);
  assertEquals(summary.errors, 1);
  assertEquals(calls.rescheduleEvent, []);
  assertEquals(calls.reschedule, [{
    platformPostId: "pp-1",
    leaseToken: "lease-1",
    observation: "row_failed",
    nextCheckAt: new Date(NOW + 5 * 60_000).toISOString(),
    checkPerformed: false,
  }]);
});

Deno.test("a settlement exception delays the next poll and counts the completed status request", async () => {
  const { ports, calls } = fakePorts({
    status: { kind: "complete", providerPostId: "video-1" },
    settle: new Error("settlement failed"),
  });
  const summary = await run(ports);
  assertEquals(summary.errors, 1);
  assertEquals(calls.rescheduleEvent, []);
  assertEquals(calls.reschedule[0].checkPerformed, true);
  assertEquals(Date.parse(calls.reschedule[0].nextCheckAt), NOW + 60_000);
});

Deno.test("an event-only replay error delays events without reopening polling", async () => {
  const { ports, calls } = fakePorts({
    claimed: [],
    eventWork: [attempt({ eventOnly: true, eventChecks: 1, pollingStoppedAt: new Date(NOW).toISOString() })],
    replay: new Error("tiktok_webhook_events_read_failed"),
  });
  await run(ports);
  assertEquals(calls.rescheduleEvent.length, 1);
  assertEquals(Date.parse(calls.rescheduleEvent[0].nextEventCheckAt), NOW + 2 * 60_000);
  assertEquals(calls.rescheduleEvent[0].observation, "row_failed");
  assertEquals(calls.reschedule, []);
});

Deno.test("a row that keeps failing past the horizon stops the polling and alerts", async () => {
  const { ports, calls, logs } = fakePorts({
    claimed: [attempt({ giveUpAt: new Date(NOW - 1000).toISOString() })],
    replay: new Error("tiktok_webhook_events_read_failed"),
  });
  const summary = await run(ports);
  assertEquals(summary.errors, 1);
  assertEquals(calls.stop.length, 1);
  assertEquals(calls.stop[0].observation, "row_failed");
  assertEquals(calls.rescheduleEvent, []);
  assertEquals(logs.some((log) => log.metadata.event === "tiktok_publish_polling_stopped"), true);
});

Deno.test("a fan-out row whose recovery throws releases its claim", async () => {
  const { ports, calls } = fakePorts({
    claimed: [],
    fanoutWork: [attempt({ platformPostId: "pp-fanout", fanoutOnly: true })],
    recoverFanout: new Error("recover_tiktok_publish_fanout failed"),
  });
  const summary = await run(ports);
  assertEquals(summary.errors, 1);
  assertEquals(calls.released.length, 1);
  assertEquals(calls.released[0].platformPostId, "pp-fanout");
  assertEquals(calls.released[0].leaseToken, "lease-1");
  assertEquals(calls.released[0].nextCheckAt, "2026-12-16T12:01:00.000Z");
  assertEquals(calls.released[0].reason, "row_failed");
});

// ---------------------------------------------------------------------------
// The pass as a whole.
// ---------------------------------------------------------------------------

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
    return Promise.resolve({ outcome: "none" as EventReplayResult, applied: 0 });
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

Deno.test("a failed event claim is not reported as nothing due either", async () => {
  const { ports } = fakePorts({ claimEventError: new Error("claim_tiktok_publish_event_work failed") });
  let thrown: unknown = null;
  try {
    await run(ports);
  } catch (error) {
    thrown = error;
  }
  assert(thrown instanceof Error);
  assertEquals((thrown as Error).message, "claim_tiktok_publish_event_work failed");
});

Deno.test("a failed fan-out claim is not reported as nothing due either", async () => {
  const { ports } = fakePorts({ claimFanoutError: new Error("claim_tiktok_publish_fanout_work failed") });
  let thrown: unknown = null;
  try {
    await run(ports);
  } catch (error) {
    thrown = error;
  }
  assert(thrown instanceof Error);
  assertEquals((thrown as Error).message, "claim_tiktok_publish_fanout_work failed");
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

// ---------------------------------------------------------------------------
// The identity a poll may use, and the order of the work.
// ---------------------------------------------------------------------------

Deno.test("the poll read is bound to the owner and identity of its claim", async () => {
  const { ports, calls } = fakePorts({ status: { kind: "pending" } });
  await run(ports);
  assertEquals(calls.account, [{
    socialAccountId: "acct-1",
    expectedUserId: "user-1",
    expectedPlatformUserId: "open-1",
  }]);
});

Deno.test("an account that was re-bound between the claim and the read is never queried", async () => {
  const { ports, calls, logs } = fakePorts({ accountRefused: "account_rebound" });
  const summary = await run(ports);
  assertEquals(calls.status, []);
  assertEquals(calls.reserve, []);
  assertEquals(calls.settle, []);
  assertEquals(summary.rescheduled, 1);
  assertEquals(calls.reschedule[0].observation, "account_rebound");
  assertEquals(calls.reschedule[0].checkPerformed, false);
  assertEquals(logs.some((log) => log.metadata.event === "tiktok_publish_recovery_account_refused"), true);
});

Deno.test("provider-independent work is drained before any status call", async () => {
  const order: string[] = [];
  const { ports } = fakePorts({
    claimed: [attempt({ platformPostId: "pp-poll", publishId: "publish-poll" })],
    eventWork: [attempt({ platformPostId: "pp-event", publishId: "publish-event", eventOnly: true })],
    fanoutWork: [attempt({ platformPostId: "pp-fanout", publishId: "publish-fanout", fanoutOnly: true })],
    status: { kind: "pending" },
  });
  const replay = ports.replayEvents;
  ports.replayEvents = (publishId) => {
    order.push(`replay:${publishId}`);
    return replay(publishId);
  };
  const fanout = ports.recoverFanout;
  ports.recoverFanout = (input) => {
    order.push(`fanout:${input.platformPostId}`);
    return fanout(input);
  };
  const status = ports.fetchStatus;
  ports.fetchStatus = (token, publishId) => {
    order.push(`status:${publishId}`);
    return status(token, publishId);
  };

  await run(ports);

  const firstStatus = order.indexOf("status:publish-poll");
  assert(firstStatus >= 0, "Expected the polling row to be drained");
  const before = order.slice(0, firstStatus);
  assertEquals(before.includes("replay:publish-event"), true);
  assertEquals(before.includes("fanout:pp-fanout"), true);
});

Deno.test("a stopped row with saved evidence is drained without any provider request", async () => {
  const { ports, calls } = fakePorts({
    claimed: [],
    eventWork: [attempt({
      platformPostId: "pp-stopped",
      publishId: "publish-stopped",
      eventOnly: true,
      pollingStoppedAt: new Date(NOW - 1000).toISOString(),
    })],
    replay: "applied",
    replayApplied: 1,
    terminal: true,
  });
  const summary = await run(ports);
  assertEquals(summary.already_terminal, 1);
  assertEquals(summary.events_applied, 1);
  assertEquals(calls.account, []);
  assertEquals(calls.reserve, []);
  assertEquals(calls.status, []);
});

Deno.test("a log row never carries a provider body", () => {
  assertEquals(safeErrorCode(new Error("tiktok_webhook_events_read_failed")), "tiktok_webhook_events_read_failed");
  assertEquals(
    safeErrorCode(new Error('{"error":{"code":"internal_error","message":"raw provider body"}}')),
    "tiktok_publish_recovery_unexpected_error",
  );
  assertEquals(safeErrorCode(new Error("https://open.tiktokapis.com/v2/post/publish/status/fetch/")), "tiktok_publish_recovery_unexpected_error");
  assertEquals(safeErrorCode("not an error"), "tiktok_publish_recovery_unexpected_error");
  assertEquals(safeErrorCode(null), "tiktok_publish_recovery_unexpected_error");
});
