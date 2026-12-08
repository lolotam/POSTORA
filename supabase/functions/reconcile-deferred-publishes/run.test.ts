import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  type ClaimedRow,
  type ReconcilePorts,
  type ResumeOutcome,
  isWellFormedClaimRow,
  resumePayload,
  runReconcile,
} from "./run.ts";
import {
  createReconcilePorts,
  discoverCandidateLessNotificationRetries,
  hydrateDeferredClaimLeases,
  NOTIFICATION_RETRY_LEASE_MS,
} from "./deps.ts";
import {
  CANDIDATE_LESS_RETRY_KEY,
  isCandidateLessNotificationPostEligible,
} from "../_shared/candidateLessNotification.ts";

function ports(options: {
  claimed?: ClaimedRow[];
  outcomes?: Record<string, ResumeOutcome | Error>;
  sweep?: { posts: number; rows_failed: number } | Error;
  claimError?: Error;
} = {}) {
  const logs: { level: string; message: string; metadata: Record<string, unknown> }[] = [];
  const resumed: string[] = [];
  const fake: ReconcilePorts = {
    claim: (limit) => {
      if (options.claimError) return Promise.reject(options.claimError);
      return Promise.resolve((options.claimed ?? []).slice(0, limit));
    },
    resume: (row) => {
      const id = row.platform_post_id ?? row.candidate_id ?? row.post_id;
      resumed.push(id);
      const outcome = options.outcomes?.[id] ?? { ok: true, status: "processing" };
      return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
    },
    sweep: () => options.sweep instanceof Error ? Promise.reject(options.sweep) : Promise.resolve(options.sweep ?? { posts: 0, rows_failed: 0 }),
    log: (level, message, metadata) => {
      logs.push({ level, message, metadata });
      return Promise.resolve();
    },
  };
  return { fake, logs, resumed };
}

const ROW = (id: string): ClaimedRow => ({ platform_post_id: id, post_id: `post-${id}` });

Deno.test("each claimed row is resumed and the outcomes are counted", async () => {
  const { fake, logs, resumed } = ports({
    claimed: [ROW("a"), ROW("b"), ROW("c")],
    outcomes: { a: { ok: true, status: "completed" }, b: { ok: true, status: "processing" }, c: { ok: true, status: "completed" } },
  });
  const summary = await runReconcile(fake);
  assertEquals(resumed, ["a", "b", "c"]);
  assertEquals(summary.resumed, { completed: 2, processing: 1 });
  assertEquals(summary.resume_errors, 0);
  assertEquals(logs.map((l) => l.level), ["info"]);
});

Deno.test("a failed resume is logged and does not stop the others or the sweep", async () => {
  const { fake, logs } = ports({
    claimed: [ROW("a"), ROW("b")],
    outcomes: { a: new Error("process-post HTTP 503"), b: { ok: true, status: "failed" } },
    sweep: { posts: 1, rows_failed: 2 },
  });
  const summary = await runReconcile(fake);
  assertEquals(summary.resume_errors, 1);
  assertEquals(summary.resumed, { failed: 1 });
  assertEquals(summary.swept_rows, 2);
  assertEquals(logs[0].level, "error");
  assertEquals(logs[0].metadata.failures, [{ platform_post_id: "a", error: "process-post HTTP 503" }]);
});

Deno.test("the sweep runs even when nothing is due, and a sweep error is logged", async () => {
  const { fake, logs } = ports({ sweep: new Error("sweep_stale_processing_posts failed: timeout") });
  const summary = await runReconcile(fake);
  assertEquals(summary.sweep_error, "sweep_stale_processing_posts failed: timeout");
  assertEquals(logs.length, 1);
  assertEquals(logs[0].level, "error");
});

Deno.test("a quiet minute writes no log row", async () => {
  const { fake, logs } = ports();
  await runReconcile(fake);
  assertEquals(logs.length, 0);
});

Deno.test("a failed claim is not reported as nothing due", async () => {
  const { fake, resumed } = ports({ claimError: new Error("claim_deferred_publishes failed: permission denied") });
  await assertRejects(() => runReconcile(fake), Error, "permission denied");
  assertEquals(resumed, []);
});

Deno.test("no more than the limit is resumed per run", async () => {
  const { fake, resumed } = ports({ claimed: [ROW("a"), ROW("b"), ROW("c")] });
  await runReconcile(fake, 2);
  assertEquals(resumed, ["a", "b"]);
});


Deno.test("claimed image rows finish before the stale sweep even when one resume is retryable", async () => {
  const events: string[] = [];
  const { fake } = ports({
    claimed: [ROW("image-a"), ROW("image-b")],
    outcomes: { "image-a": { ok: true, status: "completed" }, "image-b": { ok: false, error: "HTTP 503" } },
    sweep: { posts: 0, rows_failed: 0 },
  });
  const resume = fake.resume;
  const sweep = fake.sweep;
  fake.resume = async (row) => {
    events.push(`resume:${row.platform_post_id}`);
    return await resume(row);
  };
  fake.sweep = async () => {
    events.push("sweep");
    return await sweep();
  };
  const summary = await runReconcile(fake);
  assertEquals(events, ["resume:image-a", "resume:image-b", "sweep"]);
  assertEquals(summary.resumed, { completed: 1 });
  assertEquals(summary.resume_errors, 1);
});

Deno.test("reconciler resumes notification_only work items and aggregates outcomes", async () => {
  const notifRow: ClaimedRow = {
    kind: "notification_only",
    post_id: "post-notif-1",
    attempt_started_at: "2026-11-17T12:00:00Z",
    candidate_id: "cand-1",
    claim_id: "claim-1",
  };
  const { fake, logs } = ports({
    claimed: [notifRow],
  });
  fake.resume = (_row) => {
    return Promise.resolve({ ok: true, status: "completed" });
  };
  const summary = await runReconcile(fake);
  assertEquals(summary.claimed, 1);
  assertEquals(summary.resumed, { completed: 1 });
  assertEquals(summary.resume_errors, 0);
  assertEquals(logs.map((l) => l.level), ["info"]);
});

const UPLOAD_ROW: ClaimedRow = {
  kind: "youtube_upload_continuation",
  post_id: "post-upload-1",
  attempt_started_at: "2026-11-18T00:00:00Z",
  candidate_id: "session-1",
  claim_id: "lease-token-1",
};

Deno.test("an upload continuation is dispatched with the token and not the session uri", () => {
  const payload = resumePayload(UPLOAD_ROW);
  assertEquals(payload.post_id, "post-upload-1");
  assertEquals(payload.resume_youtube_upload_session_id, "session-1");
  assertEquals(payload.resume_youtube_upload_lease_token, "lease-token-1");
  assertEquals(payload.attempt_started_at, "2026-11-18T00:00:00Z");
  // The session URI is the credential. It stays in the private session table
  // and must never travel in the dispatch body.
  assert(!("session_uri" in payload));
  assert(!JSON.stringify(payload).includes("upload_id"));
});

Deno.test("a deferred publish is dispatched with its public row", () => {
  assertEquals(resumePayload(ROW("pp-1")), {
    post_id: "post-pp-1",
    resume_platform_post_id: "pp-1",
  });
});

Deno.test("a claimed upload continuation is a well formed row", () => {
  assert(isWellFormedClaimRow(UPLOAD_ROW));
});

Deno.test("a continuation claim must have nonempty string identifiers", () => {
  for (const malformed of [
    { claim_id: "" }, { claim_id: 17 }, { candidate_id: [] },
    { attempt_started_at: {} }, { post_id: " " },
  ]) {
    assert(!isWellFormedClaimRow({ ...UPLOAD_ROW, ...malformed }));
  }
});

Deno.test("a claimed row that carries a public row id it should not have is refused", () => {
  assert(!isWellFormedClaimRow({
    kind: "youtube_upload_continuation",
    post_id: "post-upload-1",
    attempt_started_at: "2026-11-18T00:00:00Z",
    candidate_id: "session-1",
    claim_id: "lease-token-1",
    platform_post_id: "public-row-1",
  }));
});

Deno.test("a row of an unknown kind is refused", () => {
  assert(!isWellFormedClaimRow({ kind: "something_else", post_id: "post-1", platform_post_id: "pp-1" }));
  assert(!isWellFormedClaimRow(null));
});

Deno.test("the claimed lease travels with the resume so a changed lease is refused", () => {
  assertEquals(resumePayload({
    kind: "deferred_publish",
    platform_post_id: "pp-1",
    post_id: "post-1",
    claimed_until: "2026-11-19T12:00:00.000Z",
  }), {
    post_id: "post-1",
    resume_platform_post_id: "pp-1",
    expected_claimed_until: "2026-11-19T12:00:00.000Z",
  });
  // A row claimed before it carried a lease still resumes.
  assertEquals(resumePayload(ROW("pp-1")), { post_id: "post-pp-1", resume_platform_post_id: "pp-1" });
});

Deno.test("a deferred row is well formed with a lease, without one, or with none", () => {
  assert(isWellFormedClaimRow({ kind: "deferred_publish", platform_post_id: "pp-1", post_id: "post-1", claimed_until: "2026-11-19T12:00:00.000Z" }));
  assert(isWellFormedClaimRow({ kind: "deferred_publish", platform_post_id: "pp-1", post_id: "post-1" }));
  assert(isWellFormedClaimRow({ kind: "deferred_publish", platform_post_id: "pp-1", post_id: "post-1", claimed_until: null }));
  assert(!isWellFormedClaimRow({ kind: "deferred_publish", platform_post_id: "pp-1", post_id: "post-1", claimed_until: "" }));
});

Deno.test("the lease of every claimed deferred row is read back and unleased rows are dropped", async () => {
  const admin = {
    from: () => ({
      select: () => ({
        in: () => ({
          limit: () => Promise.resolve({
            data: [
              { id: "pp-1", response_data: { deferred: { claimed_until: "2026-11-19T12:00:00.000Z" } } },
              { id: "pp-2", response_data: { deferred: {} } },
            ],
            error: null,
          }),
        }),
      }),
    }),
  };
  const rows = await hydrateDeferredClaimLeases(admin, [
    { kind: "deferred_publish", platform_post_id: "pp-1", post_id: "post-1" },
    { kind: "deferred_publish", platform_post_id: "pp-2", post_id: "post-2" },
    { kind: "notification_only", post_id: "post-3", attempt_started_at: "a", candidate_id: "c", claim_id: "k" },
  ]);
  assertEquals(rows.length, 2);
  const leased = rows[0] as { platform_post_id?: string | null; claimed_until?: string | null };
  assertEquals(leased.platform_post_id, "pp-1");
  assertEquals(leased.claimed_until, "2026-11-19T12:00:00.000Z");
  assertEquals(rows[1].post_id, "post-3");
  assertEquals("claimed_until" in rows[1], false);
});

Deno.test("a failed lease read throws instead of dropping the lease", async () => {
  const admin = {
    from: () => ({
      select: () => ({
        in: () => ({
          limit: () => Promise.resolve({ data: null, error: { message: "permission denied" } }),
        }),
      }),
    }),
  };
  await assertRejects(
    () => hydrateDeferredClaimLeases(admin, [{ kind: "deferred_publish", platform_post_id: "pp-1", post_id: "post-1" }]),
    Error,
    "permission denied",
  );
});

interface RetryRow {
  id: string;
  post_id: string;
  status: string;
  response_data: Record<string, unknown>;
}

/** A service-role client stand-in that enforces CAS predicates on candidate-less retry leases and retirements. */
function retryAdmin(
  options: { platformPosts: RetryRow[]; posts: Record<string, unknown>[] },
  hooks: { onBeforeLeaseUpdate?: (row: RetryRow) => void } = {},
) {
  const rows = options.platformPosts.map((r) => structuredClone(r));
  const leases: Array<{ id: string; response_data: Record<string, unknown> }> = [];
  const retirements: Array<{ id: string; response_data: Record<string, unknown> }> = [];
  const matchesRetryFilter = (
    row: RetryRow,
    op: "eq" | "in" | "is" | "not",
    column: string,
    value: unknown,
  ): boolean => {
    if (column === "id") return op === "eq" && row.id === value;
    if (column === "status") return op === "in" && Array.isArray(value) && value.includes(row.status);
    const retry = row.response_data[CANDIDATE_LESS_RETRY_KEY] as Record<string, unknown> | undefined;
    if (column === `response_data->${CANDIDATE_LESS_RETRY_KEY}`) {
      return op === "not" && value === null ? retry != null : true;
    }
    if (column === `response_data->${CANDIDATE_LESS_RETRY_KEY}->>attempts`) {
      if (op === "is") return value === null && (retry?.attempts === undefined || retry?.attempts === null);
      return op === "eq" && String(retry?.attempts ?? "") === value;
    }
    if (column === `response_data->${CANDIDATE_LESS_RETRY_KEY}->>claimed_until`) {
      const current = retry?.claimed_until ?? null;
      return op === "is" ? current === null : current === value;
    }
    return true;
  };
  const admin = {
    from: (table: string) => {
      if (table === "posts") {
        return {
          select: () => ({
            in: (_col: string, ids: string[]) => ({
              limit: (count: number) => {
                const matched = options.posts
                  .filter((post) => ids.includes(String((post as { id?: unknown }).id ?? "")))
                  .slice(0, count);
                return Promise.resolve({ data: structuredClone(matched), error: null });
              },
            }),
          }),
        };
      }
      return {
        select: () => {
          let allowedStatuses: string[] | null = null;
          let requireRetryKey = false;
          let afterId: string | null = null;
          let ascending = true;
          const selectChain = {
            in: (column: string, values: string[]) => {
              if (column === "status") allowedStatuses = values;
              return selectChain;
            },
            not: (column: string, operator: string, value: unknown) => {
              if (column === `response_data->${CANDIDATE_LESS_RETRY_KEY}` && operator === "is" && value === null) {
                requireRetryKey = true;
              }
              return selectChain;
            },
            gt: (column: string, value: string) => {
              if (column === "id") afterId = value;
              return selectChain;
            },
            order: (_column: string, opts: { ascending: boolean }) => {
              ascending = opts.ascending;
              return selectChain;
            },
            limit: (count: number) => {
              let filtered = rows.filter((row) => {
                if (allowedStatuses && !allowedStatuses.includes(row.status)) return false;
                if (requireRetryKey && row.response_data[CANDIDATE_LESS_RETRY_KEY] == null) return false;
                if (afterId !== null && !(row.id > afterId)) return false;
                return true;
              });
              filtered = filtered.sort((a, b) => ascending ? a.id.localeCompare(b.id) : b.id.localeCompare(a.id));
              return Promise.resolve({ data: structuredClone(filtered.slice(0, count)), error: null });
            },
          };
          return selectChain;
        },
        update: (values: { response_data: Record<string, unknown> }) => {
          const filters: Array<{ op: "eq" | "in" | "is" | "not"; column: string; value: unknown }> = [];
          const chain: Record<string, unknown> = {};
          chain.eq = (column: string, value: string) => {
            filters.push({ op: "eq", column, value });
            return chain;
          };
          chain.in = (column: string, value: string[]) => {
            filters.push({ op: "in", column, value });
            return chain;
          };
          chain.is = (column: string, value: null) => {
            filters.push({ op: "is", column, value });
            return chain;
          };
          chain.not = (column: string, _operator: string, value: unknown) => {
            filters.push({ op: "not", column, value });
            return chain;
          };
          chain.select = () => {
            const id = filters.find((f) => f.column === "id")?.value;
            const row = rows.find((candidate) => candidate.id === id);
            if (!row) return Promise.resolve({ data: [], error: null });
            hooks.onBeforeLeaseUpdate?.(row);
            if (!filters.every((f) => matchesRetryFilter(row, f.op, f.column, f.value))) {
              return Promise.resolve({ data: [], error: null });
            }
            row.response_data = structuredClone(values.response_data);
            if (CANDIDATE_LESS_RETRY_KEY in values.response_data) {
              leases.push({ id: row.id, response_data: row.response_data });
            } else {
              retirements.push({ id: row.id, response_data: row.response_data });
            }
            return Promise.resolve({ data: [{ id: row.id }], error: null });
          };
          return chain;
        },
      };
    },
  };
  return { admin, leases, retirements, getRows: () => rows };
}

const NOW_MS = Date.parse("2026-11-19T12:00:00.000Z");

function retryState(overrides: Record<string, unknown> = {}) {
  return {
    first_withheld_at: "2026-11-19T11:40:00.000Z",
    give_up_at: "2026-11-19T12:10:00.000Z",
    next_check_at: "2026-11-19T11:59:00.000Z",
    claimed_until: null,
    attempts: 2,
    ...overrides,
  };
}

Deno.test("a due candidate-less notification retry is discovered and leased", async () => {
  const due: RetryRow = {
    id: "pp-retry",
    post_id: "post-retry",
    status: "failed",
    response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() },
  };
  const { admin, leases } = retryAdmin({
    platformPosts: [due],
    posts: [{ id: "post-retry", status: "failed", processing_started_at: "2026-11-19T11:00:00.000Z", metadata: {} }],
  });
  const claimed = await discoverCandidateLessNotificationRetries(admin, { limit: 5, nowMs: NOW_MS });
  assertEquals(claimed, [{ kind: "deferred_publish", platform_post_id: "pp-retry", post_id: "post-retry" }]);
  assertEquals(leases.length, 1);
  const stored = leases[0].response_data[CANDIDATE_LESS_RETRY_KEY] as Record<string, unknown>;
  assertEquals(stored.claimed_until, new Date(NOW_MS + NOTIFICATION_RETRY_LEASE_MS).toISOString());
  assertEquals(stored.attempts, 2);
});

Deno.test("a retry that is not due, or whose post has its own recovery path, is left alone or retired cleanly", async () => {
  const { admin, leases, retirements, getRows } = retryAdmin({
    platformPosts: [
      {
        id: "pp-later",
        post_id: "post-later",
        status: "failed",
        response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState({ next_check_at: "2026-11-19T12:05:00.000Z" }) },
      },
      {
        id: "pp-leased",
        post_id: "post-leased",
        status: "failed",
        response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState({ claimed_until: "2026-11-19T12:02:00.000Z" }) },
      },
      {
        id: "pp-given-up",
        post_id: "post-given-up",
        status: "failed",
        response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState({ give_up_at: "2026-11-19T11:50:00.000Z" }) },
      },
      {
        id: "pp-enrolled",
        post_id: "post-enrolled",
        status: "failed",
        response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() },
      },
    ],
    posts: [
      { id: "post-later", status: "failed", processing_started_at: null, metadata: {} },
      { id: "post-leased", status: "failed", processing_started_at: null, metadata: {} },
      { id: "post-given-up", status: "failed", processing_started_at: null, metadata: {} },
      {
        id: "post-enrolled",
        status: "failed",
        processing_started_at: "2026-11-19T11:00:00.000Z",
        metadata: { legacy_notification_candidate: { candidate_id: "cand-1" } },
      },
    ],
  });
  const giveUps: Array<{ post_id: string; platform_post_id: string; attempts: number }> = [];
  const claimed = await discoverCandidateLessNotificationRetries(admin, {
    limit: 5,
    nowMs: NOW_MS,
    onGiveUp: (entry) => {
      giveUps.push(entry);
    },
  });
  assertEquals(claimed, []);
  assertEquals(leases.length, 0);
  assertEquals(retirements.map((r) => r.id).sort(), ["pp-enrolled", "pp-given-up"]);
  assertEquals(giveUps, [{ post_id: "post-given-up", platform_post_id: "pp-given-up", attempts: 2 }]);
  const rowMap = new Map(getRows().map((r) => [r.id, r]));
  assertEquals(CANDIDATE_LESS_RETRY_KEY in rowMap.get("pp-later")!.response_data, true);
  assertEquals(CANDIDATE_LESS_RETRY_KEY in rowMap.get("pp-leased")!.response_data, true);
  assertEquals(CANDIDATE_LESS_RETRY_KEY in rowMap.get("pp-given-up")!.response_data, false);
  assertEquals(CANDIDATE_LESS_RETRY_KEY in rowMap.get("pp-enrolled")!.response_data, false);
});

Deno.test("a post already claimed in the same pass is not claimed again", async () => {
  const { admin, leases } = retryAdmin({
    platformPosts: [{
      id: "pp-retry",
      post_id: "post-retry",
      status: "failed",
      response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() },
    }],
    posts: [{ id: "post-retry", status: "failed", processing_started_at: null, metadata: {} }],
  });
  const claimed = await discoverCandidateLessNotificationRetries(admin, {
    limit: 5,
    excludedPostIds: ["post-retry"],
    nowMs: NOW_MS,
  });
  assertEquals(claimed, []);
  assertEquals(leases.length, 0);
});

Deno.test("concurrent reconciler passes racing on one candidate-less retry obey CAS lease exclusion", async () => {
  const due: RetryRow = {
    id: "pp-retry",
    post_id: "post-retry",
    status: "failed",
    response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() },
  };
  const { admin, leases } = retryAdmin({
    platformPosts: [due],
    posts: [{ id: "post-retry", status: "failed", processing_started_at: "2026-11-19T11:00:00.000Z", metadata: {} }],
  });
  const [passA, passB] = await Promise.all([
    discoverCandidateLessNotificationRetries(admin, { limit: 5, nowMs: NOW_MS }),
    discoverCandidateLessNotificationRetries(admin, { limit: 5, nowMs: NOW_MS + 1 }),
  ]);
  const claims = [passA, passB];
  assertEquals(claims.filter((c) => c.length === 1).length, 1);
  assertEquals(claims.filter((c) => c.length === 0).length, 1);
  assertEquals(leases.length, 1);
});

Deno.test("a claimed_until mismatch during candidate-less retry lease loses cleanly without overwriting", async () => {
  const competingLease = new Date(NOW_MS + NOTIFICATION_RETRY_LEASE_MS + 5_000).toISOString();
  const { admin, leases, getRows } = retryAdmin(
    {
      platformPosts: [{
        id: "pp-retry",
        post_id: "post-retry",
        status: "failed",
        response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() },
      }],
      posts: [{ id: "post-retry", status: "failed", processing_started_at: "2026-11-19T11:00:00.000Z", metadata: {} }],
    },
    {
      onBeforeLeaseUpdate: (row) => {
        // Another pass took the lease between discovery read and CAS update.
        (row.response_data[CANDIDATE_LESS_RETRY_KEY] as Record<string, unknown>).claimed_until = competingLease;
      },
    },
  );
  const claimed = await discoverCandidateLessNotificationRetries(admin, { limit: 5, nowMs: NOW_MS });
  assertEquals(claimed, []);
  assertEquals(leases.length, 0);
  const stored = getRows()[0].response_data[CANDIDATE_LESS_RETRY_KEY] as Record<string, unknown>;
  assertEquals(stored.claimed_until, competingLease);
});

Deno.test("runReconcile with createReconcilePorts fails claim when hydrateDeferredClaimLeases errors instead of dispatching un-leased rows", async () => {
  const previousFetch = globalThis.fetch;
  let processPostDispatches = 0;

  try {
    globalThis.fetch = (input) => {
      const req = new Request(input);
      const url = new URL(req.url);
      if (url.pathname === "/functions/v1/process-post") {
        processPostDispatches += 1;
        return Promise.resolve(Response.json({ success: true }));
      }
      if (url.pathname === "/rest/v1/rpc/claim_post_completion_work") {
        return Promise.resolve(Response.json([
          { kind: "deferred_publish", platform_post_id: "pp-1", post_id: "post-1" },
        ]));
      }
      if (url.pathname === "/rest/v1/platform_posts") {
        return Promise.resolve(Response.json({ message: "lease query timeout" }, { status: 500 }));
      }
      return Promise.resolve(Response.json([]));
    };

    await assertRejects(
      () => runReconcile(createReconcilePorts({ supabaseUrl: "https://reconcile-lease-fail.invalid", serviceRoleKey: "svc-key" })),
      Error,
      "platform_posts lease read failed",
    );
    assertEquals(processPostDispatches, 0);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

Deno.test("hydrateDeferredClaimLeases throws when a claimed deferred row is missing from the SELECT result", async () => {
  const admin = {
    from: () => ({
      select: () => ({
        in: () => ({
          limit: () => Promise.resolve({
            data: [
              { id: "pp-1", response_data: { deferred: { claimed_until: "2026-11-19T12:00:00.000Z" } } },
            ],
            error: null,
          }),
        }),
      }),
    }),
  };
  await assertRejects(
    () =>
      hydrateDeferredClaimLeases(admin, [
        { kind: "deferred_publish", platform_post_id: "pp-1", post_id: "post-1" },
        { kind: "deferred_publish", platform_post_id: "pp-2", post_id: "post-2" },
      ]),
    Error,
    "platform_posts lease read incomplete: missing row pp-2",
  );
});

Deno.test("discoverCandidateLessNotificationRetries paginates past expired and ineligible rows without starving due retries (PRRT_kwDOTBx00c7A42gi)", async () => {
  const { admin, leases, retirements, getRows } = retryAdmin({
    platformPosts: [
      { id: "pp-1", post_id: "post-1", status: "failed", response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState({ give_up_at: "2026-11-19T11:50:00.000Z" }) } },
      { id: "pp-2", post_id: "post-2", status: "failed", response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState({ give_up_at: "2026-11-19T11:51:00.000Z" }) } },
      { id: "pp-3", post_id: "post-3", status: "failed", response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState({ give_up_at: "2026-11-19T11:52:00.000Z" }) } },
      { id: "pp-4", post_id: "post-4", status: "failed", response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState({ give_up_at: "2026-11-19T11:53:00.000Z" }) } },
      { id: "pp-5", post_id: "post-5", status: "failed", response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState({ next_check_at: "2026-11-19T12:05:00.000Z" }) } },
      { id: "pp-6", post_id: "post-6", status: "failed", response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState({ next_check_at: "2026-11-19T12:06:00.000Z" }) } },
      { id: "pp-7", post_id: "post-7", status: "failed", response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() } },
      { id: "pp-8", post_id: "post-8", status: "failed", response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() } },
      { id: "pp-9", post_id: "post-9", status: "success", response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() } },
    ],
    posts: [
      { id: "post-7", status: "processing", processing_started_at: "2026-11-19T11:00:00.000Z", metadata: {} },
      { id: "post-8", status: "processing", processing_started_at: "2026-11-19T11:00:00.000Z", metadata: {} },
      { id: "post-9", status: "completed", processing_started_at: "2026-11-19T11:00:00.000Z", metadata: {} },
    ],
  });
  const giveUps: string[] = [];
  const claimed = await discoverCandidateLessNotificationRetries(admin, {
    limit: 1,
    nowMs: NOW_MS,
    onGiveUp: (entry) => {
      giveUps.push(entry.platform_post_id);
    },
  });
  assertEquals(claimed, [{ kind: "deferred_publish", platform_post_id: "pp-9", post_id: "post-9" }]);
  assertEquals(leases.length, 1);
  assertEquals(leases[0].id, "pp-9");
  assertEquals(giveUps, ["pp-1", "pp-2", "pp-3", "pp-4"]);
  assertEquals(retirements.map((r) => r.id), ["pp-1", "pp-2", "pp-3", "pp-4"]);
  const rowMap = new Map(getRows().map((r) => [r.id, r]));
  for (const keptId of ["pp-5", "pp-6", "pp-7", "pp-8"]) {
    assertEquals(CANDIDATE_LESS_RETRY_KEY in rowMap.get(keptId)!.response_data, true);
  }
});

Deno.test("discoverCandidateLessNotificationRetries retires obsolete terminal markers and protects active retry leases", async () => {
  const { admin, leases, retirements, getRows } = retryAdmin({
    platformPosts: [
      {
        id: "pp-notified",
        post_id: "post-notified",
        status: "success",
        response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() },
      },
      {
        id: "pp-notified-failed-row",
        post_id: "post-notified-2",
        status: "failed",
        response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() },
      },
      {
        id: "pp-expired-active-lease",
        post_id: "post-expired-leased",
        status: "failed",
        response_data: {
          [CANDIDATE_LESS_RETRY_KEY]: retryState({
            give_up_at: "2026-11-19T11:50:00.000Z",
            claimed_until: "2026-11-19T12:02:00.000Z",
          }),
        },
      },
    ],
    posts: [
      {
        id: "post-notified",
        status: "completed",
        processing_started_at: "2026-11-19T11:00:00.000Z",
        metadata: { final_notified_at: "2026-11-19T11:30:00.000Z" },
      },
      {
        id: "post-notified-2",
        status: "failed",
        processing_started_at: "2026-11-19T11:00:00.000Z",
        metadata: { legacy_notification_candidate: { candidate_id: "cand-9" } },
      },
      {
        id: "post-expired-leased",
        status: "failed",
        processing_started_at: "2026-11-19T11:00:00.000Z",
        metadata: {},
      },
    ],
  });
  const giveUps: string[] = [];
  const claimed = await discoverCandidateLessNotificationRetries(admin, {
    limit: 5,
    nowMs: NOW_MS,
    onGiveUp: (entry) => {
      giveUps.push(entry.platform_post_id);
    },
  });
  assertEquals(claimed, []);
  assertEquals(leases.length, 0);
  assertEquals(retirements.map((r) => r.id).sort(), ["pp-notified", "pp-notified-failed-row"]);
  assertEquals(giveUps, []);
  const rowMap = new Map(getRows().map((r) => [r.id, r]));
  assertEquals(CANDIDATE_LESS_RETRY_KEY in rowMap.get("pp-expired-active-lease")!.response_data, true);
});

Deno.test("createReconcilePorts.claim reserves a slot so a full deferred backlog never starves due retries (PRRT_kwDOTBx00c7A6ftI/ft9)", async () => {
  const previousFetch = globalThis.fetch;
  try {
    for (const hasDueRetry of [true, false]) {
      const rpcLimits: number[] = [];
      let rpcOffset = 0;
      let retryRowLeased = false;
      const now = Date.now();
      const dueRetryRow = {
        id: "pp-retry-1",
        post_id: "post-retry-1",
        status: "failed",
        response_data: {
          [CANDIDATE_LESS_RETRY_KEY]: {
            first_withheld_at: new Date(now - 120_000).toISOString(),
            give_up_at: new Date(now + 600_000).toISOString(),
            next_check_at: new Date(now - 10_000).toISOString(),
            claimed_until: null,
            attempts: 1,
          },
        },
      };
      const deferredLease = new Date(now + 180_000).toISOString();
      const deferredRows = ["1", "2", "3", "4", "5"].map((n) => ({
        id: `pp-def-${n}`,
        post_id: `post-def-${n}`,
        status: "pending",
        response_data: { deferred: { claimed_until: deferredLease } },
      }));

      globalThis.fetch = async (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        if (url.pathname === "/rest/v1/rpc/claim_post_completion_work") {
          const payload = await req.json() as { p_limit: number };
          rpcLimits.push(payload.p_limit);
          const slice = deferredRows.slice(rpcOffset, rpcOffset + payload.p_limit);
          rpcOffset += slice.length;
          return Response.json(
            slice.map((r) => ({
              kind: "deferred_publish",
              platform_post_id: r.id,
              post_id: r.post_id,
            })),
          );
        }
        if (url.pathname === "/rest/v1/platform_posts") {
          if (req.method === "PATCH") {
            retryRowLeased = true;
            return Response.json([{ id: dueRetryRow.id }]);
          }
          if (url.searchParams.get("id")?.startsWith("in.")) {
            return Response.json(deferredRows);
          }
          return Response.json(hasDueRetry && !retryRowLeased ? [dueRetryRow] : []);
        }
        if (url.pathname === "/rest/v1/posts") {
          return Response.json([{
            id: "post-retry-1",
            status: "failed",
            processing_started_at: new Date(now - 300_000).toISOString(),
            metadata: {},
          }]);
        }
        return Response.json([]);
      };

      const claimed = await createReconcilePorts({
        supabaseUrl: "https://reconcile-slot-reserve.invalid",
        serviceRoleKey: "svc-key",
      }).claim(5);

      if (hasDueRetry) {
        assertEquals(rpcLimits, [4]);
        assertEquals(claimed.length, 5);
        assertEquals(claimed.some((r) => r.platform_post_id === "pp-retry-1"), true);
      } else {
        assertEquals(rpcLimits, [4, 1]);
        assertEquals(claimed.length, 5);
      }
    }
  } finally {
    globalThis.fetch = previousFetch;
  }
});

Deno.test("retry-discovery errors are logged and never discard rows already leased by claim RPC (PRRT_kwDOTBx00c7A6ftn)", async () => {
  const previousFetch = globalThis.fetch;
  const dispatchedIds: string[] = [];
  const systemLogs: Array<Record<string, unknown>> = [];
  let swept = false;
  try {
    const activeLease = new Date(Date.now() + 180_000).toISOString();
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/functions/v1/process-post") {
        const body = await req.json() as { resume_platform_post_id?: string };
        if (body.resume_platform_post_id) dispatchedIds.push(body.resume_platform_post_id);
        return Response.json({ status: "completed" });
      }
      if (url.pathname === "/rest/v1/rpc/claim_post_completion_work") {
        return Response.json([
          { kind: "deferred_publish", platform_post_id: "pp-1", post_id: "post-1" },
        ]);
      }
      if (url.pathname === "/rest/v1/platform_posts") {
        if (url.searchParams.get("id")?.startsWith("in.")) {
          return Response.json([
            { id: "pp-1", response_data: { deferred: { claimed_until: activeLease } } },
          ]);
        }
        return Response.json({ message: "statement timeout on candidate_less scan" }, { status: 500 });
      }
      if (url.pathname === "/rest/v1/rpc/sweep_stale_processing_posts") {
        swept = true;
        return Response.json({ posts: 1, rows_failed: 0 });
      }
      if (url.pathname === "/rest/v1/system_logs") {
        systemLogs.push(await req.json() as Record<string, unknown>);
        return new Response(null, { status: 201 });
      }
      return Response.json([]);
    };

    const summary = await runReconcile(
      createReconcilePorts({
        supabaseUrl: "https://reconcile-discovery-isolated.invalid",
        serviceRoleKey: "svc-key",
      }),
    );
    assertEquals(summary.claimed, 1);
    assertEquals(summary.resumed, { completed: 1 });
    assertEquals(summary.swept_posts, 1);
    assertEquals(dispatchedIds, ["pp-1"]);
    assertEquals(swept, true);
    assert(
      systemLogs.some((l) =>
        l.level === "error" &&
        (l.metadata as Record<string, unknown>)?.event === "candidate_less_notification_discovery_failed"
      ),
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
});

Deno.test("createReconcilePorts.resume immediately retries 503 only when retryable_notification_unpersisted is set (PRRT_kwDOTBx00c7A6ftT)", async () => {
  const previousFetch = globalThis.fetch;
  try {
    let calls = 0;
    globalThis.fetch = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          Response.json({ error: "transient", retryable_notification_unpersisted: true }, { status: 503 }),
        );
      }
      return Promise.resolve(Response.json({ status: "completed" }));
    };
    const reconcilePorts = createReconcilePorts({
      supabaseUrl: "https://reconcile-retry-503.invalid",
      serviceRoleKey: "svc-key",
      retryBackoffMs: [1, 1],
    });
    const okOutcome = await reconcilePorts.resume({
      kind: "deferred_publish",
      platform_post_id: "pp-1",
      post_id: "post-1",
    });
    assertEquals(okOutcome, { ok: true, status: "completed" });
    assertEquals(calls, 2);

    calls = 0;
    globalThis.fetch = () => {
      calls += 1;
      return Promise.resolve(Response.json({ error: "plain 503" }, { status: 503 }));
    };
    const plainOutcome = await reconcilePorts.resume({
      kind: "deferred_publish",
      platform_post_id: "pp-1",
      post_id: "post-1",
    });
    assertEquals(plainOutcome, { ok: false, error: "process-post HTTP 503: plain 503" });
    assertEquals(calls, 1);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

Deno.test("isCandidateLessNotificationPostEligible ignores stale-cycle intents and refuses active-cycle recovery", () => {
  const startedAt = "2026-11-19T12:00:00.000Z";
  assertEquals(
    isCandidateLessNotificationPostEligible({
      status: "failed",
      processing_started_at: startedAt,
      metadata: { final_notification_intent: { attempt_started_at: "2026-11-19T11:00:00.000Z" } },
    }),
    true,
  );
  assertEquals(
    isCandidateLessNotificationPostEligible({
      status: "completed",
      processing_started_at: startedAt,
      metadata: { legacy_notification_candidate: { attempt_started_at: "2026-11-19T11:00:00.000Z", candidate_id: "old" } },
    }),
    true,
  );
  assertEquals(
    isCandidateLessNotificationPostEligible({
      status: "completed",
      processing_started_at: startedAt,
      metadata: { legacy_notification_candidate: { attempt_started_at: startedAt, candidate_id: "cur" } },
    }),
    false,
  );
});

Deno.test("createReconcilePorts.claim never leases candidate-less retries when claim RPC fails (PRRT_kwDOTBx00c7A7goz)", async () => {
  const previousFetch = globalThis.fetch;
  let patchCalls = 0;
  try {
    globalThis.fetch = (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (req.method === "PATCH") patchCalls += 1;
      if (url.pathname === "/rest/v1/rpc/claim_post_completion_work") {
        return Promise.resolve(Response.json({ message: "rpc down" }, { status: 500 }));
      }
      return Promise.resolve(Response.json([]));
    };
    await assertRejects(
      () =>
        createReconcilePorts({
          supabaseUrl: "https://reconcile-rpc-fail.invalid",
          serviceRoleKey: "svc-key",
        }).claim(5),
      Error,
      "claim_post_completion_work failed",
    );
    assertEquals(patchCalls, 0);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

Deno.test("createReconcilePorts.claim logs deferred_claim_lease_missing when a claimed deferred row lacks a stored lease (PRRT_kwDOTBx00c7A7gow)", async () => {
  const previousFetch = globalThis.fetch;
  const systemLogs: Array<Record<string, unknown>> = [];
  try {
    const activeLease = new Date(Date.now() + 180_000).toISOString();
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/rest/v1/rpc/claim_post_completion_work") {
        return Response.json([
          { kind: "deferred_publish", platform_post_id: "pp-1", post_id: "post-1" },
          { kind: "deferred_publish", platform_post_id: "pp-no-lease", post_id: "post-2" },
        ]);
      }
      if (url.pathname === "/rest/v1/platform_posts") {
        if (url.searchParams.get("id")?.startsWith("in.")) {
          return Response.json([
            { id: "pp-1", response_data: { deferred: { claimed_until: activeLease } } },
            { id: "pp-no-lease", response_data: { deferred: {} } },
          ]);
        }
        return Response.json([]);
      }
      if (url.pathname === "/rest/v1/system_logs" && req.method === "POST") {
        systemLogs.push(await req.json() as Record<string, unknown>);
        return new Response(null, { status: 201 });
      }
      return Response.json([]);
    };
    const claimed = await createReconcilePorts({
      supabaseUrl: "https://reconcile-missing-lease.invalid",
      serviceRoleKey: "svc-key",
    }).claim(5);
    assertEquals(claimed.map((r) => r.platform_post_id), ["pp-1"]);
    assert(
      systemLogs.some((entry) => {
        const meta = entry.metadata as Record<string, unknown> | undefined;
        return entry.level === "warn" &&
          meta?.event === "deferred_claim_lease_missing" &&
          meta?.platform_post_id === "pp-no-lease" &&
          meta?.post_id === "post-2";
      }),
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
});

