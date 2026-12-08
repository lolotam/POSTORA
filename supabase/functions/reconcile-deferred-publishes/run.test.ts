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
  type CandidateLessScanCursor,
  candidateLessScanCursor,
  createReconcilePorts,
  discoverCandidateLessNotificationRetries,
  hydrateDeferredClaimLeases,
  NOTIFICATION_RETRY_LEASE_MS,
} from "./deps.ts";
import {
  CANDIDATE_LESS_RETRY_KEY,
  isCandidateLessNotificationPostEligible,
} from "../_shared/candidateLessNotification.ts";

/**
 * A scan cursor of its own.
 *
 * The cursor every pass shares lives in the module, so a test that does not
 * name its own cursor would depend on the pass before it.
 */
const ownCursor = (): CandidateLessScanCursor => ({ afterId: null });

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

/** The stored retry timestamps the candidate-less scan filters on. */
const RETRY_TIMESTAMP_COLUMNS = new Set([
  `response_data->${CANDIDATE_LESS_RETRY_KEY}->>claimed_until`,
  `response_data->${CANDIDATE_LESS_RETRY_KEY}->>next_check_at`,
  `response_data->${CANDIDATE_LESS_RETRY_KEY}->>give_up_at`,
]);

interface RetryFilterTerm {
  column: string;
  operator: string;
  value: string;
}

type RetryFilterNode =
  | { kind: "and"; children: RetryFilterNode[] }
  | { kind: "or"; children: RetryFilterNode[] }
  | { kind: "term"; term: RetryFilterTerm };

/**
 * Parses the PostgREST filter the candidate-less scan sends.
 *
 * Only the shape the scan builds is accepted: nested `and`/`or` groups of
 * terms over the three stored retry timestamps. Any other syntax throws, so a
 * filter that drifts from the one the scan sends fails loudly instead of
 * being quietly ignored.
 */
function parseRetryFilter(filter: string): RetryFilterNode {
  let cursor = 0;

  const readTerm = (): RetryFilterNode => {
    const match = /^([A-Za-z0-9_>-]+)\.([A-Za-z.]+)\.("(?:[^"\\]|\\.)*"|[^,)]+)/.exec(filter.slice(cursor));
    if (!match) throw new Error(`unexpected candidate-less retry filter at ${cursor}: ${filter}`);
    cursor += match[0].length;
    const rawValue = match[3];
    const value = rawValue.startsWith("\"")
      ? rawValue.slice(1, -1).replace(/\\(.)/g, "$1")
      : rawValue;
    return { kind: "term", term: { column: match[1], operator: match[2], value } };
  };

  const readNode = (): RetryFilterNode => {
    const group = /^(and|or)\(/.exec(filter.slice(cursor));
    if (!group) return readTerm();
    const operator = group[1] as "and" | "or";
    cursor += group[0].length;
    const children: RetryFilterNode[] = [];
    for (;;) {
      children.push(readNode());
      const next = filter[cursor];
      if (next === ",") {
        cursor += 1;
        continue;
      }
      if (next === ")") {
        cursor += 1;
        return { kind: operator, children };
      }
      throw new Error(`unexpected candidate-less retry filter at ${cursor}: ${filter}`);
    }
  };

  const node = readNode();
  if (cursor !== filter.length) {
    throw new Error(`unexpected candidate-less retry filter at ${cursor}: ${filter}`);
  }
  return node;
}

/**
 * Whether a row satisfies the parsed filter, the way the database would.
 *
 * A null timestamp never compares: it is in the filter only when the filter
 * asks for null.
 */
function retryFilterMatches(row: RetryRow, node: RetryFilterNode): boolean {
  if (node.kind === "and") return node.children.every((child) => retryFilterMatches(row, child));
  if (node.kind === "or") return node.children.some((child) => retryFilterMatches(row, child));
  const { column, operator, value } = node.term;
  if (!RETRY_TIMESTAMP_COLUMNS.has(column)) {
    throw new Error(`unexpected candidate-less retry filter column ${column}`);
  }
  const key = column.slice(column.indexOf("->>") + 3);
  const retry = row.response_data[CANDIDATE_LESS_RETRY_KEY] as Record<string, unknown> | undefined;
  const current = retry?.[key];
  if (operator === "is") {
    if (value !== "null") throw new Error(`unexpected candidate-less retry filter value ${value}`);
    return current === undefined || current === null;
  }
  if (operator === "not.match") {
    if (typeof current !== "string") return false;
    return !new RegExp(value).test(current);
  }
  if (operator === "lte") {
    if (typeof current !== "string") return false;
    return current <= value;
  }
  throw new Error(`unexpected candidate-less retry filter operator ${operator}`);
}

/**
 * Canonical JSON text, so two documents compare the way PostgreSQL compares
 * two JSONB values: by content, not by key order.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

/** A service-role client stand-in that enforces CAS predicates on candidate-less retry leases and retirements. */
function retryAdmin(
  options: { platformPosts: RetryRow[]; posts: Record<string, unknown>[] },
  hooks: {
    onBeforeLeaseUpdate?: (row: RetryRow) => void;
    onPlatformPostsRead?: (readIndex: number) => void;
    onPostsRead?: (readIndex: number) => void;
  } = {},
) {
  const rows = options.platformPosts.map((r) => structuredClone(r));
  const leases: Array<{ id: string; response_data: Record<string, unknown> }> = [];
  const retirements: Array<{ id: string; response_data: Record<string, unknown> }> = [];
  const selectFilters: string[] = [];
  let platformPostsReads = 0;
  let postsReads = 0;
  const matchesRetryFilter = (
    row: RetryRow,
    op: "eq" | "in" | "is" | "not",
    column: string,
    value: unknown,
  ): boolean => {
    if (column === "id") return op === "eq" && row.id === value;
    if (column === "status") {
      if (op === "in") return Array.isArray(value) && value.includes(row.status);
      return op === "eq" && row.status === value;
    }
    if (column === "response_data") {
      if (op !== "eq") return false;
      return canonicalJson(row.response_data) === canonicalJson(JSON.parse(String(value)));
    }
    const retry = row.response_data[CANDIDATE_LESS_RETRY_KEY] as Record<string, unknown> | undefined;
    if (column === `response_data->${CANDIDATE_LESS_RETRY_KEY}`) {
      return op === "not" && value === null ? retry != null : true;
    }
    const jsonTextField = (record: Record<string, unknown> | undefined, key: string): string | null => {
      const raw = record?.[key];
      if (raw === undefined || raw === null) return null;
      if (typeof raw === "string") return raw;
      return JSON.stringify(raw);
    };
    if (column === `response_data->${CANDIDATE_LESS_RETRY_KEY}->>attempts`) {
      const current = jsonTextField(retry, "attempts");
      return op === "is" ? value === null && current === null : op === "eq" && current === value;
    }
    if (column === `response_data->${CANDIDATE_LESS_RETRY_KEY}->>claimed_until`) {
      const current = jsonTextField(retry, "claimed_until");
      return op === "is" ? value === null && current === null : op === "eq" && current === value;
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
                hooks.onPostsRead?.(postsReads);
                postsReads += 1;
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
          let retryFilter: RetryFilterNode | null = null;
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
            or: (filter: string) => {
              selectFilters.push(filter);
              retryFilter = parseRetryFilter(filter);
              return selectChain;
            },
            order: (_column: string, opts: { ascending: boolean }) => {
              ascending = opts.ascending;
              return selectChain;
            },
            limit: (count: number) => {
              hooks.onPlatformPostsRead?.(platformPostsReads);
              platformPostsReads += 1;
              let filtered = rows.filter((row) => {
                if (allowedStatuses && !allowedStatuses.includes(row.status)) return false;
                if (requireRetryKey && row.response_data[CANDIDATE_LESS_RETRY_KEY] == null) return false;
                if (afterId !== null && !(row.id > afterId)) return false;
                if (retryFilter && !retryFilterMatches(row, retryFilter)) return false;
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
  return {
    admin,
    leases,
    retirements,
    getRows: () => rows,
    getFilters: () => [...selectFilters],
    getPlatformPostsReads: () => platformPostsReads,
    getPostsReads: () => postsReads,
  };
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
  const claimed = await discoverCandidateLessNotificationRetries(admin, { limit: 5, nowMs: NOW_MS, cursor: ownCursor() });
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
    cursor: ownCursor(),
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
    cursor: ownCursor(),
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
    discoverCandidateLessNotificationRetries(admin, { limit: 5, nowMs: NOW_MS, cursor: ownCursor() }),
    discoverCandidateLessNotificationRetries(admin, { limit: 5, nowMs: NOW_MS + 1, cursor: ownCursor() }),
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
  const claimed = await discoverCandidateLessNotificationRetries(admin, { limit: 5, nowMs: NOW_MS, cursor: ownCursor() });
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
    cursor: ownCursor(),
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
    cursor: ownCursor(),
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

/**
 * A retry row the scan must not read: the pass that holds its lease has not
 * finished with it yet.
 */
function leasedBlockedRow(index: number): RetryRow {
  return {
    id: `pp-${String(index + 1).padStart(4, "0")}`,
    post_id: `post-${index + 1}`,
    status: "failed",
    response_data: {
      [CANDIDATE_LESS_RETRY_KEY]: retryState({
        // Half of the rows are not due yet, half are due but still leased.
        next_check_at: index % 2 === 0 ? "2026-11-19T12:30:00.000Z" : "2026-11-19T11:59:00.000Z",
        give_up_at: "2026-11-19T13:00:00.000Z",
        claimed_until: "2026-11-19T12:10:00.000Z",
      }),
    },
  };
}

/** A retry row that is due, but whose post is still being processed. */
function dueButProcessingRow(index: number): RetryRow {
  return {
    id: `pp-${String(index + 1).padStart(4, "0")}`,
    post_id: `post-${index + 1}`,
    status: "failed",
    response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() },
  };
}

Deno.test("a sibling field changed after discovery makes the candidate-less retry lease lose cleanly (PRRT_kwDOTBx00c7A8XSy)", async () => {
  const due: RetryRow = {
    id: "pp-retry",
    post_id: "post-retry",
    status: "failed",
    response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState(), publish_outcome: "pending" },
  };
  const { admin, leases, getRows } = retryAdmin(
    {
      platformPosts: [due],
      posts: [{ id: "post-retry", status: "failed", processing_started_at: "2026-11-19T11:00:00.000Z", metadata: {} }],
    },
    {
      onBeforeLeaseUpdate: (row) => {
        // Another writer changed a sibling field of the same document.
        row.response_data.publish_outcome = "published";
      },
    },
  );
  const claimed = await discoverCandidateLessNotificationRetries(admin, {
    limit: 5,
    nowMs: NOW_MS,
    cursor: ownCursor(),
  });
  assertEquals(claimed, []);
  assertEquals(leases.length, 0);
  assertEquals(getRows()[0].response_data.publish_outcome, "published");
});

Deno.test("a status changed after discovery makes the candidate-less retry lease lose cleanly (PRRT_kwDOTBx00c7A8XSy)", async () => {
  const due: RetryRow = {
    id: "pp-retry",
    post_id: "post-retry",
    status: "failed",
    response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() },
  };
  const { admin, leases, getRows } = retryAdmin(
    {
      platformPosts: [due],
      posts: [{ id: "post-retry", status: "failed", processing_started_at: "2026-11-19T11:00:00.000Z", metadata: {} }],
    },
    {
      onBeforeLeaseUpdate: (row) => {
        // Another writer settled the row under a different status.
        row.status = "success";
      },
    },
  );
  const claimed = await discoverCandidateLessNotificationRetries(admin, {
    limit: 5,
    nowMs: NOW_MS,
    cursor: ownCursor(),
  });
  assertEquals(claimed, []);
  assertEquals(leases.length, 0);
  assertEquals(getRows()[0].status, "success");
});

Deno.test("a sibling field changed after discovery makes the candidate-less retry retirement lose cleanly (PRRT_kwDOTBx00c7A8XSy)", async () => {
  const expired: RetryRow = {
    id: "pp-expired",
    post_id: "post-expired",
    status: "failed",
    response_data: {
      [CANDIDATE_LESS_RETRY_KEY]: retryState({ give_up_at: "2026-11-19T11:50:00.000Z" }),
      publish_outcome: "pending",
    },
  };
  const { admin, retirements, getRows } = retryAdmin(
    { platformPosts: [expired], posts: [] },
    {
      onBeforeLeaseUpdate: (row) => {
        row.response_data.publish_outcome = "published";
      },
    },
  );
  const claimed = await discoverCandidateLessNotificationRetries(admin, {
    limit: 5,
    nowMs: NOW_MS,
    cursor: ownCursor(),
  });
  assertEquals(claimed, []);
  assertEquals(retirements.length, 0);
  const stored = getRows()[0].response_data;
  assertEquals(stored.publish_outcome, "published");
  assertEquals(CANDIDATE_LESS_RETRY_KEY in stored, true);
});

Deno.test("the candidate-less scan filters blocked rows in the database so a due retry behind 220 blocked rows is still found (PRRT_kwDOTBx00c7A8XS2)", async () => {
  const blocked = Array.from({ length: 220 }, (_, index) => leasedBlockedRow(index));
  const malformed: RetryRow = {
    id: "pp-0000",
    post_id: "post-0000",
    status: "failed",
    response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState({ next_check_at: "not-a-date" }) },
  };
  const due: RetryRow = {
    id: "pp-0999",
    post_id: "post-0999",
    status: "failed",
    response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() },
  };
  const { admin, leases, retirements, getFilters, getPlatformPostsReads } = retryAdmin({
    platformPosts: [malformed, due, ...blocked],
    posts: [
      { id: "post-0999", status: "failed", processing_started_at: "2026-11-19T11:00:00.000Z", metadata: {} },
    ],
  });
  const giveUps: string[] = [];
  const claimed = await discoverCandidateLessNotificationRetries(admin, {
    limit: 1,
    nowMs: NOW_MS,
    cursor: ownCursor(),
    onGiveUp: (entry) => {
      giveUps.push(entry.platform_post_id);
    },
  });
  assertEquals(claimed, [{ kind: "deferred_publish", platform_post_id: "pp-0999", post_id: "post-0999" }]);
  assertEquals(leases.map((lease) => lease.id), ["pp-0999"]);
  // A malformed timestamp still reaches the scan, so it can be retired.
  assertEquals(retirements.map((retirement) => retirement.id), ["pp-0000"]);
  assertEquals(giveUps, ["pp-0000"]);
  // The filter ran in the database, so one page was enough.
  assertEquals(getFilters().length, 1);
  assertEquals(getPlatformPostsReads(), 1);
});

Deno.test("consecutive candidate-less passes with a shared cursor advance past a backlog of due rows whose posts are still processing (PRRT_kwDOTBx00c7A8XS2)", async () => {
  const blocked = Array.from({ length: 220 }, (_, index) => dueButProcessingRow(index));
  const due: RetryRow = {
    id: "pp-0999",
    post_id: "post-0999",
    status: "failed",
    response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() },
  };
  const { admin, leases } = retryAdmin({
    platformPosts: [...blocked, due],
    posts: [
      ...blocked.map((row) => ({
        id: row.post_id,
        status: "processing",
        processing_started_at: "2026-11-19T11:00:00.000Z",
        metadata: {},
      })),
      { id: "post-0999", status: "failed", processing_started_at: "2026-11-19T11:00:00.000Z", metadata: {} },
    ],
  });
  try {
    // The cursor every pass shares is the one the isolate keeps between runs.
    candidateLessScanCursor.afterId = null;
    const first = await discoverCandidateLessNotificationRetries(admin, { limit: 1, nowMs: NOW_MS });
    assertEquals(first, []);
    // The pass stopped at the page cap, so the cursor carries on from there.
    assert(candidateLessScanCursor.afterId !== null);
    const second = await discoverCandidateLessNotificationRetries(admin, { limit: 1, nowMs: NOW_MS });
    assertEquals(second, [{ kind: "deferred_publish", platform_post_id: "pp-0999", post_id: "post-0999" }]);
    assertEquals(leases.map((lease) => lease.id), ["pp-0999"]);
  } finally {
    candidateLessScanCursor.afterId = null;
  }
});

Deno.test("the candidate-less scan cursor wraps around the table so rows below it are checked again (PRRT_kwDOTBx00c7A8XS2)", async () => {
  const rows: RetryRow[] = Array.from({ length: 6 }, (_, index) => ({
    id: `pp-0${index + 1}`,
    post_id: `post-0${index + 1}`,
    status: "failed",
    response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() },
  }));
  const { admin, leases } = retryAdmin({
    platformPosts: rows,
    posts: rows.map((row, index) => ({
      id: row.post_id,
      status: index >= 4 ? "processing" : "failed",
      processing_started_at: "2026-11-19T11:00:00.000Z",
      metadata: {},
    })),
  });
  const cursor: CandidateLessScanCursor = { afterId: null };
  const first = await discoverCandidateLessNotificationRetries(admin, { limit: 1, nowMs: NOW_MS, cursor });
  assertEquals(first.map((row) => row.platform_post_id), ["pp-01"]);
  assertEquals(cursor.afterId, "pp-04");
  const second = await discoverCandidateLessNotificationRetries(admin, { limit: 1, nowMs: NOW_MS, cursor });
  // The second pass reads past the cursor, wraps around, and finds the row
  // below it that the first pass left behind.
  assertEquals(second.map((row) => row.platform_post_id), ["pp-02"]);
  assertEquals(leases.map((lease) => lease.id), ["pp-01", "pp-02"]);
});

Deno.test("a row that fails mid-pass does not cost the pass the rows it already leased (PRRT_kwDOTBx00c7A8XS7)", async () => {
  const rows: RetryRow[] = [
    { id: "pp-1", post_id: "post-1", status: "failed", response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() } },
    { id: "pp-2", post_id: "post-2", status: "failed", response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() } },
  ];
  const { admin, leases } = retryAdmin(
    {
      platformPosts: rows,
      posts: rows.map((row) => ({
        id: row.post_id,
        status: "failed",
        processing_started_at: "2026-11-19T11:00:00.000Z",
        metadata: {},
      })),
    },
    {
      onBeforeLeaseUpdate: (row) => {
        if (row.id === "pp-2") throw new Error("connection reset by peer");
      },
    },
  );
  const errors: Array<{ stage: string; platform_post_id?: string; post_id?: string }> = [];
  const claimed = await discoverCandidateLessNotificationRetries(admin, {
    limit: 5,
    nowMs: NOW_MS,
    cursor: ownCursor(),
    onError: (_error, context) => {
      errors.push(context);
    },
  });
  assertEquals(claimed.map((row) => row.platform_post_id), ["pp-1"]);
  assertEquals(leases.map((lease) => lease.id), ["pp-1"]);
  assertEquals(errors.length, 1);
  assertEquals(errors[0].stage, "lease_candidate_less_retry");
  assertEquals(errors[0].platform_post_id, "pp-2");
  assertEquals(errors[0].post_id, "post-2");
});

Deno.test("a read that fails after a claim hands back the rows the pass already leased (PRRT_kwDOTBx00c7A8XS7)", async () => {
  const rows: RetryRow[] = Array.from({ length: 10 }, (_, index) => ({
    id: `pp-${String(index + 1).padStart(2, "0")}`,
    post_id: `post-${index + 1}`,
    status: "failed",
    response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() },
  }));
  const { admin, leases } = retryAdmin(
    {
      platformPosts: rows,
      posts: rows.map((row, index) => ({
        id: row.post_id,
        status: index === 0 ? "failed" : "processing",
        processing_started_at: "2026-11-19T11:00:00.000Z",
        metadata: {},
      })),
    },
    {
      onPostsRead: (readIndex) => {
        if (readIndex === 1) throw new Error("statement timeout");
      },
    },
  );
  const errors: Array<{ stage: string; platform_post_id?: string; post_id?: string }> = [];
  const claimed = await discoverCandidateLessNotificationRetries(admin, {
    limit: 2,
    nowMs: NOW_MS,
    cursor: ownCursor(),
    onError: (_error, context) => {
      errors.push(context);
    },
  });
  assertEquals(claimed.map((row) => row.platform_post_id), ["pp-01"]);
  assertEquals(leases.map((lease) => lease.id), ["pp-01"]);
  assertEquals(errors.length, 1);
  assertEquals(errors[0].stage, "posts_read");
});

Deno.test("createReconcilePorts.claim logs the scan error and still returns the row the pass leased (PRRT_kwDOTBx00c7A8XS7)", async () => {
  const previousFetch = globalThis.fetch;
  const systemLogs: Array<Record<string, unknown>> = [];
  const now = Date.now();
  const retryState = {
    first_withheld_at: new Date(now - 120_000).toISOString(),
    give_up_at: new Date(now + 600_000).toISOString(),
    next_check_at: new Date(now - 10_000).toISOString(),
    claimed_until: null,
    attempts: 1,
  };
  const rows = ["pp-1", "pp-2"].map((id) => ({
    id,
    post_id: `post-${id}`,
    status: "failed",
    response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState },
  }));
  try {
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/rest/v1/rpc/claim_post_completion_work") {
        return Response.json([]);
      }
      if (url.pathname === "/rest/v1/platform_posts") {
        if (req.method === "PATCH") {
          const id = url.searchParams.get("id")?.replace(/^eq\./, "");
          if (id === "pp-2") {
            return Response.json({ message: "connection reset by peer" }, { status: 500 });
          }
          return Response.json([{ id }]);
        }
        return Response.json(rows);
      }
      if (url.pathname === "/rest/v1/posts") {
        return Response.json(rows.map((row) => ({
          id: row.post_id,
          status: "failed",
          processing_started_at: null,
          metadata: {},
        })));
      }
      if (url.pathname === "/rest/v1/system_logs") {
        systemLogs.push(await req.json() as Record<string, unknown>);
        return new Response(null, { status: 201 });
      }
      return Response.json([]);
    };

    const claimed = await createReconcilePorts({
      supabaseUrl: "https://reconcile-scan-error.invalid",
      serviceRoleKey: "svc-key",
    }).claim(5);
    assertEquals(claimed.map((row) => row.platform_post_id), ["pp-1"]);
    assert(
      systemLogs.some((entry) => {
        const meta = entry.metadata as Record<string, unknown> | undefined;
        return entry.level === "error" &&
          meta?.event === "candidate_less_notification_scan_error" &&
          meta?.stage === "lease_candidate_less_retry" &&
          meta?.platform_post_id === "pp-2";
      }),
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
});

Deno.test("wrapped candidate-less scan reaches past the first wrapped page and stops at initialAfterId", async () => {
  const rows: RetryRow[] = Array.from({ length: 12 }, (_, index) => ({
    id: `pp-${String(index + 1).padStart(4, "0")}`,
    post_id: `post-${index + 1}`,
    status: "failed",
    response_data: { [CANDIDATE_LESS_RETRY_KEY]: retryState() },
  }));

  const hitAdmin = retryAdmin({
    platformPosts: rows.slice(0, 10),
    posts: rows.slice(0, 10).map((row, index) => ({
      id: row.post_id,
      status: index === 5 ? "failed" : "processing",
      processing_started_at: "2026-11-19T11:00:00.000Z",
      metadata: {},
    })),
  });
  const hitCursor: CandidateLessScanCursor = { afterId: "pp-0010" };
  const hitClaimed = await discoverCandidateLessNotificationRetries(hitAdmin.admin, {
    limit: 1,
    nowMs: NOW_MS,
    cursor: hitCursor,
  });
  assertEquals(hitClaimed, [{ kind: "deferred_publish", platform_post_id: "pp-0006", post_id: "post-6" }]);
  assertEquals(hitCursor.afterId, "pp-0008");

  const fullWrapAdmin = retryAdmin({
    platformPosts: rows,
    posts: rows.map((row) => ({
      id: row.post_id,
      status: "processing",
      processing_started_at: "2026-11-19T11:00:00.000Z",
      metadata: {},
    })),
  });
  const wrapCursor: CandidateLessScanCursor = { afterId: "pp-0010" };
  const wrapClaimed = await discoverCandidateLessNotificationRetries(fullWrapAdmin.admin, {
    limit: 1,
    nowMs: NOW_MS,
    cursor: wrapCursor,
  });
  assertEquals(wrapClaimed, []);
  assertEquals(wrapCursor.afterId, null);
  assertEquals(fullWrapAdmin.getPlatformPostsReads(), 4);
});

Deno.test("second-precision ISO retry timestamps remain actionable against sub-second nowIso in PostgREST filter", async () => {
  const secondPrecisionNowMs = Date.parse("2026-11-19T12:00:00.500Z");
  const { admin, leases } = retryAdmin({
    platformPosts: [{
      id: "pp-sec",
      post_id: "post-sec",
      status: "failed",
      response_data: {
        [CANDIDATE_LESS_RETRY_KEY]: retryState({
          next_check_at: "2026-11-19T12:00:00Z",
          give_up_at: "2026-11-19T12:10:00Z",
        }),
      },
    }],
    posts: [{ id: "post-sec", status: "failed", processing_started_at: "2026-11-19T11:00:00Z", metadata: {} }],
  });
  const claimed = await discoverCandidateLessNotificationRetries(admin, {
    limit: 5,
    nowMs: secondPrecisionNowMs,
    cursor: ownCursor(),
  });
  assertEquals(claimed, [{ kind: "deferred_publish", platform_post_id: "pp-sec", post_id: "post-sec" }]);
  assertEquals(leases.length, 1);
});

Deno.test("raw JSONB field CAS retires empty claimed_until or non-numeric attempts and leases omitted attempts", async () => {
  const { admin, leases, retirements, getRows } = retryAdmin({
    platformPosts: [
      {
        id: "pp-malformed",
        post_id: "post-malformed",
        status: "failed",
        response_data: {
          [CANDIDATE_LESS_RETRY_KEY]: {
            first_withheld_at: "2026-11-19T11:20:00.000Z",
            give_up_at: "2026-11-19T11:50:00.000Z",
            next_check_at: "not-a-date",
            claimed_until: "",
            attempts: "two",
          },
        },
      },
      {
        id: "pp-omitted-attempts",
        post_id: "post-omitted-attempts",
        status: "failed",
        response_data: {
          [CANDIDATE_LESS_RETRY_KEY]: {
            first_withheld_at: "2026-11-19T11:40:00.000Z",
            give_up_at: "2026-11-19T12:10:00.000Z",
            next_check_at: "2026-11-19T11:59:00.000Z",
            claimed_until: "",
          },
        },
      },
    ],
    posts: [
      { id: "post-omitted-attempts", status: "failed", processing_started_at: "2026-11-19T11:00:00.000Z", metadata: {} },
    ],
  });
  const claimed = await discoverCandidateLessNotificationRetries(admin, {
    limit: 5,
    nowMs: NOW_MS,
    cursor: ownCursor(),
  });
  assertEquals(retirements.map((r) => r.id), ["pp-malformed"]);
  assertEquals(claimed, [{ kind: "deferred_publish", platform_post_id: "pp-omitted-attempts", post_id: "post-omitted-attempts" }]);
  assertEquals(leases.map((l) => l.id), ["pp-omitted-attempts"]);
  const rowMap = new Map(getRows().map((r) => [r.id, r]));
  assertEquals(CANDIDATE_LESS_RETRY_KEY in rowMap.get("pp-malformed")!.response_data, false);
  assertEquals(CANDIDATE_LESS_RETRY_KEY in rowMap.get("pp-omitted-attempts")!.response_data, true);
});

