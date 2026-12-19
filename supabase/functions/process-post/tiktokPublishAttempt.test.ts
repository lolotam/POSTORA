/**
 * The TikTok publish-attempt producer.
 *
 * The suite drives the REAL worker (`postToTikTok`) with a fake provider and
 * a fake database, because the incident this change exists to remove was
 * produced by the interaction of the two: a completed upload, a status error
 * afterwards, and a failed row with no publish id.
 *
 * What is proved here:
 *   - the attempt is recorded BEFORE the first upload byte;
 *   - a lost registration acknowledgement answers with the row that exists,
 *     and the upload still happens exactly once;
 *   - a status error after a completed upload leaves the row PENDING: there is
 *     no failed row and no false failure;
 *   - a signed webhook settles that same row, in either order;
 *   - a confirmed provider failure settles the same row as failed;
 *   - an ambiguous final upload leaves the row pending for the recovery pass;
 *   - a refusal allows no upload and writes no row.
 *
 * The suite needs no network: the provider is a stub and the database is a
 * fake. It runs in its own process, like every other process-post suite.
 *
 * WHY THE ARGUMENTS OF THE REGISTRATION ARE ASSERTED. The database is a
 * system boundary and the admission is a CONTRACT: the runbook states which
 * snapshot, which identity and which attempt stamp the worker has to send, and
 * a wrong one is refused by the database. Asserting that contract is what
 * catches the regression; asserting the call of an internal helper would not.
 */

import {
  assert,
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";
import {
  classifyUploadFailure,
  decideExistingAttempt,
  decideRegistration,
  isTransportFailure,
  recordPublishAttempt,
} from "./tiktokPublishAttempt.ts";
import { applyTikTokPublishOutcome } from "../_shared/tiktokPublishOutcome.ts";

// The worker registers its HTTP handler when the module loads, so the
// registration is stubbed for the load and restored right after: the suite
// drives the worker function, not the server.
const previousServe = Deno.serve;
Deno.serve = (() => ({
  finished: Promise.resolve(),
  shutdown: () => Promise.resolve(),
})) as unknown as typeof Deno.serve;
const { postToTikTok } = await import("./index.ts?tiktok-publish-attempt-test");
Deno.serve = previousServe;

const OWNER = "f1000000-0000-4000-8000-000000000041";
const ACCOUNT = "f2000000-0000-4000-8000-000000000042";
const POST = "f3000000-0000-4000-8000-000000000043";
const ATTEMPT_ROW = "f4000000-0000-4000-8000-000000000044";
const PUBLISH_ID = "v_pub_tiktok_0000000000000001";
const MEDIA_URL = "https://res.cloudinary.com/demo/video/upload/v123/postora/clip.mp4";
const UPLOAD_URL = "https://upload.tiktokapis.invalid/signed/upload/abc";
const PROCESSING_STARTED_AT = "2026-12-19T12:00:01.123456+00:00";

// ── the pure decisions ──────────────────────────────────────────────────────

Deno.test("a chunk before the last one proves that the bytes never reached TikTok", () => {
  assertEquals(classifyUploadFailure({ chunkIndex: 0, totalChunks: 3, status: 403, transportError: false }), {
    kind: "proven_non_send",
    code: "chunk_before_last_failed",
  });
  assertEquals(classifyUploadFailure({ chunkIndex: 1, totalChunks: 3, status: 500, transportError: false }), {
    kind: "proven_non_send",
    code: "chunk_before_last_failed",
  });
  assertEquals(classifyUploadFailure({ chunkIndex: 0, totalChunks: 3, status: null, transportError: true }), {
    kind: "proven_non_send",
    code: "chunk_before_last_failed",
  });
});

Deno.test("the final chunk is ambiguous whatever the answer is", () => {
  // A 416, any other 4xx, a 5xx and a lost answer all leave the row pending.
  assertEquals(classifyUploadFailure({ chunkIndex: 0, totalChunks: 1, status: 416, transportError: false }).kind, "ambiguous");
  assertEquals(classifyUploadFailure({ chunkIndex: 0, totalChunks: 1, status: 403, transportError: false }).kind, "ambiguous");
  assertEquals(classifyUploadFailure({ chunkIndex: 0, totalChunks: 1, status: 500, transportError: false }).kind, "ambiguous");
  assertEquals(classifyUploadFailure({ chunkIndex: 0, totalChunks: 1, status: null, transportError: true }).kind, "ambiguous");
});

Deno.test("the admission answer decides whether the upload may start", () => {
  assertEquals(decideRegistration({ recorded: true, platform_post_id: ATTEMPT_ROW }), {
    kind: "upload",
    platformPostId: ATTEMPT_ROW,
  });
  // A replay grants NO dispatch authority: the row may already have sent its
  // bytes, so it is adopted for the recovery and nothing is uploaded.
  assertEquals(decideRegistration({ recorded: false, reason: "replay", status: "pending", platform_post_id: ATTEMPT_ROW }), {
    kind: "adopt",
    platformPostId: ATTEMPT_ROW,
  });
  assertEquals(decideRegistration({ recorded: false, reason: "replay", status: "success", platform_post_id: ATTEMPT_ROW }), {
    kind: "already_published",
    platformPostId: ATTEMPT_ROW,
  });
  assertEquals(decideRegistration({ recorded: false, reason: "attempt_open", platform_post_id: ATTEMPT_ROW }), {
    kind: "adopt",
    platformPostId: ATTEMPT_ROW,
  });
  assertEquals(decideRegistration({ recorded: false, reason: "already_published", platform_post_id: ATTEMPT_ROW }), {
    kind: "already_published",
    platformPostId: ATTEMPT_ROW,
  });
  // Every other refusal writes nothing and uploads nothing.
  assertEquals(decideRegistration({ recorded: false, reason: "attempt_changed" }), {
    kind: "refuse",
    reason: "attempt_changed",
  });
  assertEquals(decideRegistration({ recorded: false, reason: "target_scope_mismatch" }), {
    kind: "refuse",
    reason: "target_scope_mismatch",
  });
  assertEquals(decideRegistration({}), { kind: "refuse", reason: "unrecorded" });
});

Deno.test("the rows already on the destination decide whether it may be published to", () => {
  assertEquals(decideExistingAttempt([]), { kind: "none" });
  assertEquals(decideExistingAttempt([{ id: ATTEMPT_ROW, status: "pending", publishOutcome: null, publishId: PUBLISH_ID }]), {
    kind: "adopt",
    platformPostId: ATTEMPT_ROW,
  });
  assertEquals(decideExistingAttempt([{ id: ATTEMPT_ROW, status: "failed", publishOutcome: "uncertain", publishId: PUBLISH_ID }]), {
    kind: "protected",
    platformPostId: ATTEMPT_ROW,
  });
  // Two open rows are never guessed.
  assertEquals(decideExistingAttempt([
    { id: ATTEMPT_ROW, status: "pending", publishOutcome: null, publishId: PUBLISH_ID },
    { id: "other", status: "pending", publishOutcome: null, publishId: "other-publish" },
  ]), { kind: "ambiguous" });
});

// ── the fake database ───────────────────────────────────────────────────────

interface FakeRow {
  id: string;
  post_id: string;
  social_account_id: string;
  platform: string;
  status: string;
  platform_post_id: string | null;
  platform_post_url: string | null;
  error_message: string | null;
  response_data: Record<string, unknown>;
  /** The joined account of the row, as the webhook reader needs it. */
  social_accounts?: {
    platform_user_id: string | null;
    platform_username: string | null;
    account_metadata: Record<string, unknown> | null;
  };
}

interface AdminCall {
  kind: "rpc" | "select" | "update";
  table?: string;
  name?: string;
  args?: Record<string, unknown>;
  filters?: Record<string, unknown>;
}

interface FakeAdminOptions {
  rows?: FakeRow[];
  events?: Array<Record<string, unknown>>;
  /** The answers of the registration, in order. "transport" loses the call. */
  registrations?: Array<Record<string, unknown> | "transport">;
  /** How many status queries the shared budget allows. */
  statusBudget?: number;
  budgetFailure?: "throw" | "error" | "malformed";
  /** The settled answer the first settlement answers with. */
  firstSettlement?: Record<string, unknown>;
  settlementFailure?: "throw" | "error";
  /** The read of the destination rows fails, as a database timeout does. */
  platformPostsReadError?: boolean;
}

function createFakeAdmin(options: FakeAdminOptions = {}) {
  const calls: AdminCall[] = [];
  const rows: FakeRow[] = [...(options.rows ?? [])];
  const events: Array<Record<string, unknown>> = [...(options.events ?? [])];
  const registrations = [...(options.registrations ?? [])];
  const logs: Array<Record<string, unknown>> = [];
  let registrationIndex = 0;
  let budgetUsed = 0;
  let settlementCalls = 0;

  function matchRow(row: FakeRow, filters: Record<string, unknown>): boolean {
    for (const [key, value] of Object.entries(filters)) {
      if (key === "id") {
        if (row.id !== value) return false;
        continue;
      }
      if (key === "post_id") {
        if (row.post_id !== value) return false;
        continue;
      }
      if (key === "social_account_id") {
        if (row.social_account_id !== value) return false;
        continue;
      }
      if (key === "platform") {
        if (row.platform !== value) return false;
        continue;
      }
      if (key === "response_data->>tiktok_publish_id") {
        if (row.response_data?.tiktok_publish_id !== value) return false;
        continue;
      }
    }
    return true;
  }

  const client = {
    from: (table: string) => {
      const filters: Record<string, unknown> = {};
      let updatePayload: Record<string, unknown> | null = null;
      let single = false;

      const builder = {
        select: (cols?: string) => {
          calls.push({ kind: "select", table, args: { cols }, filters: { ...filters } });
          return builder;
        },
        eq: (col: string, val: unknown) => {
          filters[col] = val;
          return builder;
        },
        in: (col: string, vals: unknown) => {
          filters[`in:${col}`] = vals;
          return builder;
        },
        is: (col: string, val: unknown) => {
          filters[`is:${col}`] = val;
          return builder;
        },
        order: () => builder,
        limit: () => builder,
        update: (values: unknown) => {
          updatePayload = values as Record<string, unknown>;
          calls.push({ kind: "update", table, args: values as Record<string, unknown>, filters: { ...filters } });
          if (table === "system_logs") logs.push(updatePayload);
          return builder;
        },
        insert: (values: unknown) => {
          const payload = values as Record<string, unknown>;
          calls.push({ kind: "update", table, args: payload, filters: { ...filters } });
          if (table === "system_logs") logs.push(payload);
          return builder;
        },
        maybeSingle: () => {
          single = true;
          return builder;
        },
        then: (resolve: (value: unknown) => void, reject: (error: unknown) => void) => {
          let result: unknown;
          if (table === "platform_posts") {
            if (options.platformPostsReadError) {
              // The database answered with a timeout: the rows of the
              // destination could not be read.
              return Promise.resolve({
                data: null,
                error: { message: "canceling statement due to statement timeout", code: "57014" },
              }).then(resolve, reject);
            }
            const matched = rows.filter((row) => matchRow(row, filters));
            result = single ? (matched[0] ?? null) : matched;
          } else if (table === "tiktok_webhook_events") {
            const publishId = filters["publish_id"];
            const matched = events.filter((event) =>
              publishId === undefined || event.publish_id === publishId
            );
            result = matched;
          } else if (table === "tiktok_review_submissions") {
            if (updatePayload) {
              // The claim of the submission, before the attempt is recorded.
              result = [{ id: "sub-1" }];
            } else {
              result = single
                ? {
                  id: "sub-1",
                  dispatch_state: "publishing",
                  provider_publish_id: null,
                  social_account_id: ACCOUNT,
                  mode: "now",
                  scheduled_at: null,
                  snapshot: {
                    caption: post.caption,
                    media_file_id: "media-1",
                    media_duration_sec: 45,
                    settings: {
                      privacy: "SELF_ONLY",
                      allowComment: true,
                      allowDuet: true,
                      allowStitch: true,
                      disclose: false,
                      yourBrand: false,
                      brandedContent: false,
                      aiGenerated: false,
                    },
                  },
                }
                : [];
            }
          } else if (table === "posts") {
            result = single
              ? {
                caption: post.caption,
                media_file_ids: post.media_file_ids,
                scheduled_at: null,
                status: "processing",
                metadata: { selected_account_ids: [ACCOUNT] },
              }
              : [];
          } else if (table === "media_files") {
            result = single ? { metadata: { duration: 45 } } : [];
          } else {
            result = single ? null : [];
          }
          return Promise.resolve({ data: result, error: null }).then(resolve, reject);
        },
      };
      return builder;
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      calls.push({ kind: "rpc", name, args: { ...args } });

      if (name === "record_tiktok_publish_attempt" || name === "record_tiktok_review_publish_attempt") {
        const scripted = registrations[registrationIndex];
        registrationIndex++;
        if (scripted === "transport") {
          return Promise.reject(new Error("transport failure"));
        }
        const answer = scripted ?? { recorded: false, reason: "attempt_changed" };
        if (answer.recorded === true || answer.reason === "replay") {
          const rowId = String(answer.platform_post_id ?? ATTEMPT_ROW);
          const existing = rows.find((row) => row.id === rowId);
          if (!existing) {
            rows.push({
              id: rowId,
              post_id: String(args.p_post_id),
              social_account_id: String(args.p_social_account_id),
              platform: "tiktok",
              status: answer.status === "success" ? "success" : "pending",
              platform_post_id: String(args.p_publish_id),
              platform_post_url: null,
              error_message: null,
              response_data: {
                tiktok_publish_id: String(args.p_publish_id),
                tiktok_attempt: { attempt_started_at: String(args.p_expected_processing_started_at) },
                // An existing row retains its original worker identity on replay.
                ...(answer.reason === "replay"
                  ? { tiktok_registration_id: "different-worker" }
                  : args.p_response_data as Record<string, unknown> ?? {}),
              },
              social_accounts: {
                platform_user_id: "tt-user-42",
                platform_username: "tt_user_42",
                account_metadata: { tiktok_username: "tt_user_42" },
              },
            });
          }
        }
        return Promise.resolve({ data: answer, error: null });
      }

      if (name === "reserve_tiktok_status_query") {
        const message = "private budget response";
        if (options.budgetFailure === "throw") throw new Error(message);
        if (options.budgetFailure === "error") return Promise.resolve({ data: null, error: { message } });
        if (options.budgetFailure === "malformed") return Promise.resolve({ data: null, error: null });
        const limit = options.statusBudget ?? 30;
        budgetUsed++;
        return Promise.resolve({ data: budgetUsed <= limit, error: null });
      }

      if (name === "settle_tiktok_publish_attempt") {
        settlementCalls++;
        const message = "private settlement payload";
        if (options.settlementFailure === "throw") throw new Error(message);
        if (options.settlementFailure === "error") return Promise.resolve({ data: null, error: { message } });
        const row = rows.find((candidate) => candidate.id === args.p_platform_post_id);
        if (!row) {
          return Promise.resolve({
            data: { settled: false, reason: "target_refused" },
            error: null,
          });
        }
        const answer = settlementCalls === 1
          ? (options.firstSettlement ?? null)
          : null;
        if (answer) {
          // The scripted answer is the state the row was already in.
          if (answer.status === "success" || answer.status === "failed") {
            row.status = String(answer.status);
          }
          if (typeof answer.provider_post_id === "string") {
            row.platform_post_id = answer.provider_post_id;
          }
          if (typeof answer.provider_post_url === "string") {
            row.platform_post_url = answer.provider_post_url;
          }
          return Promise.resolve({ data: answer, error: null });
        }
        if (row.status === "success" || row.status === "failed") {
          return Promise.resolve({
            data: { settled: false, reason: "already_terminal", status: row.status },
            error: null,
          });
        }
        row.status = String(args.p_status);
        row.platform_post_id = (args.p_provider_post_id as string | null) ?? row.platform_post_id;
        row.platform_post_url = (args.p_provider_post_url as string | null) ?? row.platform_post_url;
        row.error_message = (args.p_error_message as string | null) ?? row.error_message;
        return Promise.resolve({
          data: { settled: true, platform_post_id: row.id, status: row.status },
          error: null,
        });
      }

      return Promise.resolve({ data: null, error: null });
    },
  };

  return {
    client: client as unknown as SupabaseClient,
    calls,
    rows,
    events,
    logs,
    get budgetUsed() {
      return budgetUsed;
    },
    get settlementCalls() {
      return settlementCalls;
    },
  };
}

// ── the fake provider ───────────────────────────────────────────────────────

interface ProviderScript {
  /** The answer of the creator_info query. */
  creator?: unknown;
  /** The answers of the status endpoint, in order. */
  statusAnswers?: unknown[];
  /** The status of the upload PUT, or "throw" for a lost answer. */
  putStatus?: number | "throw";
  /** The publish id the init answers with. */
  publishId?: string;
  /** Runs before the n-th status answer is returned. */
  beforeStatusRead?: (index: number) => Promise<void>;
}

/** A creator answer a review publish may be admitted with. */
const CREATOR_OK = {
  data: {
    privacy_level_options: ["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "SELF_ONLY"],
    max_video_post_duration_sec: 600,
    comment_disabled: false,
    duet_disabled: false,
    stitch_disabled: false,
  },
  error: { code: "ok" },
};

interface ProviderLog {
  requests: number;
  boundedPut: boolean;
  cancelled: boolean;
  uploads: number;
  statusReads: number;
  initCalls: number;
  uploadUrls: string[];
}

async function withProvider<T>(
  script: ProviderScript,
  log: ProviderLog,
  fn: () => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  let statusIndex = 0;

  globalThis.fetch = ((input: RequestInfo | URL, _init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

    log.requests++;
    if (url === MEDIA_URL) {
      const bytes = new Uint8Array(1024);
      return Promise.resolve(
        new Response(bytes, { status: 200, headers: { "content-type": "video/mp4" } }),
      );
    }
    if (url.includes("/post/publish/creator_info/query/")) {
      return Promise.resolve(
        Response.json(script.creator ?? { error: { code: "ok", message: "" } }),
      );
    }
    if (url.includes("/post/publish/video/init/")) {
      log.initCalls++;
      return Promise.resolve(
        Response.json({
          data: {
            publish_id: script.publishId ?? PUBLISH_ID,
            upload_url: UPLOAD_URL,
          },
        }),
      );
    }
    if (url === UPLOAD_URL) {
      log.uploads++;
      log.boundedPut = _init?.signal instanceof AbortSignal && _init.redirect === "manual";
      if (script.putStatus === 416) {
        const body = new ReadableStream<Uint8Array>({
          pull(controller) { controller.close(); },
          cancel() { log.cancelled = true; },
        }, { highWaterMark: 0 });
        return Promise.resolve(new Response(body, { status: 416 }));
      }
      log.uploadUrls.push(url);
      if (script.putStatus === "throw") {
        return Promise.reject(new Error("the upload answer was lost"));
      }
      return Promise.resolve(new Response(null, { status: script.putStatus ?? 200 }));
    }
    if (url.includes("/post/publish/status/fetch/")) {
      const index = statusIndex;
      const answer = script.statusAnswers?.[index];
      statusIndex++;
      log.statusReads++;
      const answerPromise = Promise.resolve(
        Response.json(answer ?? { error: { code: "internal_error", message: "internal" } }),
      );
      if (!script.beforeStatusRead) return answerPromise;
      return script.beforeStatusRead(index).then(() => answerPromise);
    }
    return Promise.reject(new Error(`Unexpected fetch: ${url}`));
  }) as typeof fetch;

  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// ── the worker under test ───────────────────────────────────────────────────

const account = {
  id: ACCOUNT,
  platform: "tiktok",
  platform_user_id: "tt-user-42",
  platform_username: "tt_user_42",
  access_token: "tt-token-42",
  refresh_token: null,
  account_metadata: { tiktok_username: "tt_user_42" },
};

const post = {
  id: POST,
  user_id: OWNER,
  caption: "A durable TikTok publish",
  media_file_ids: ["media-1"],
  scheduled_at: null,
  publish_requested_at: null,
  platforms: ["tiktok"],
  source: "api",
  metadata: { selected_account_ids: [ACCOUNT] },
};

/** A poll that never waits: the provider answers immediately in the suite. */
const fastPoll = { sleep: async () => {} };

function attemptContext(overrides: Partial<{ reviewSubmissionId: string | null }> = {}) {
  return {
    processingStartedAt: PROCESSING_STARTED_AT,
    deadlineMs: Date.now() + 120_000,
    reviewSubmissionId: overrides.reviewSubmissionId ?? null,
    ...fastPoll,
  };
}

function makeLog(): ProviderLog {
  return { requests: 0, boundedPut: false, cancelled: false, uploads: 0, statusReads: 0, initCalls: 0, uploadUrls: [] };
}

for (const mode of ["throw", "error", "malformed", "exhausted"] as const) {
  Deno.test(`status budget ${mode} logs the scoped refusal and leaves one pending upload`, async () => {
    const admin = createFakeAdmin({
      registrations: [{ recorded: true, platform_post_id: ATTEMPT_ROW }],
      ...(mode === "exhausted" ? { statusBudget: 0 } : { budgetFailure: mode }),
    });
    const log = makeLog();
    const result = await withProvider({ statusAnswers: [] }, log, () =>
      postToTikTok(account as never, post as never, [MEDIA_URL], admin.client, attemptContext())
    );
    assertEquals(log.uploads, 1);
    assertEquals(log.statusReads, 0);
    assertEquals(admin.settlementCalls, 0);
    assertEquals(result.pendingContinuation, true);
    assertEquals(admin.rows.map((row) => row.status), ["pending"]);
    const event = mode === "exhausted" ? "tiktok_status_budget_exhausted" : "tiktok_status_budget_unavailable";
    const entries = admin.logs.filter((row) => (row.metadata as Record<string, unknown>)?.event === event);
    assertEquals(entries.length, 1);
    assertEquals(entries[0].user_id, OWNER);
    assertEquals(entries[0].metadata, {
      event, post_id: POST, social_account_id: ACCOUNT, platform_post_id: ATTEMPT_ROW,
    });
    assert(!JSON.stringify(entries).includes("private budget response"));
    assert(!JSON.stringify(entries).includes(account.access_token));
  });
}

Deno.test("the attempt is recorded before the first upload byte, and a status error afterwards leaves the row pending", async () => {
  const admin = createFakeAdmin({
    registrations: [{ recorded: true, platform_post_id: ATTEMPT_ROW }],
    // Two status queries, then the shared budget is spent.
    statusBudget: 2,
  });
  const log = makeLog();

  const result = await withProvider(
    {
      statusAnswers: [
        { data: { status: "PROCESSING_UPLOAD" } },
        { error: { code: "internal_error", message: "internal" } },
      ],
    },
    log,
    () =>
      postToTikTok(
        account as never,
        post as never,
        [MEDIA_URL],
        admin.client,
        attemptContext(),
      ),
  );

  // The row stays open: the destination is pending, not failed.
  assertEquals(result.pendingContinuation, true);
  assertEquals(result.pendingPlatformPostId, ATTEMPT_ROW);
  assertEquals(result.settledStatus, undefined);
  assertEquals(admin.rows.length, 1);
  assertEquals(admin.rows[0].status, "pending");
  assertEquals(admin.rows[0].platform_post_id, PUBLISH_ID);
  // ONE upload, and the attempt was registered before it.
  assertEquals(log.uploads, 1);
  const registration = admin.calls.find((call) => call.name === "record_tiktok_publish_attempt");
  assert(registration, "Expected the attempt to be recorded");
  assertEquals(registration.args?.p_publish_id, PUBLISH_ID);
  assertEquals(registration.args?.p_expected_processing_started_at, PROCESSING_STARTED_AT);
  assertEquals(registration.args?.p_expected_account_platform_user_id, "tt-user-42");
  assertEquals(admin.settlementCalls, 0, "A pending attempt must not be settled");
});

Deno.test("a signed webhook settles the pending row while the worker polls, and the worker reports the stored winner", async () => {
  const admin = createFakeAdmin({
    registrations: [{ recorded: true, platform_post_id: ATTEMPT_ROW }],
    statusBudget: 2,
  });
  const log = makeLog();

  const result = await withProvider(
    {
      statusAnswers: [
        { data: { status: "PROCESSING_UPLOAD" } },
        { data: { status: "PUBLISH_COMPLETE", publicaly_available_post_id: ["7499999999"] } },
      ],
      // The webhook lands BEFORE the worker's terminal read: it settles the
      // row, and the worker's own settlement then reads the stored winner.
      beforeStatusRead: async (index) => {
        if (index !== 0) return;
        const applied = await applyTikTokPublishOutcome(admin.client, {
          publishId: PUBLISH_ID,
          userOpenId: "tt-user-42",
          outcome: { kind: "published", providerPostId: "7499999999" },
        });
        assertEquals(applied, "applied");
      },
    },
    log,
    () =>
      postToTikTok(
        account as never,
        post as never,
        [MEDIA_URL],
        admin.client,
        attemptContext(),
      ),
  );

  assertEquals(admin.rows.length, 1, "One publish id, one row");
  assertEquals(admin.rows[0].status, "success");
  assertEquals(log.uploads, 1);
  assertEquals(result.settledStatus, "success");
  assertEquals(result.pendingPlatformPostId, ATTEMPT_ROW);
});

Deno.test("a signed webhook that lands after the worker returned pending settles the same row", async () => {
  const admin = createFakeAdmin({
    registrations: [{ recorded: true, platform_post_id: ATTEMPT_ROW }],
    statusBudget: 2,
  });
  const log = makeLog();

  const result = await withProvider(
    {
      statusAnswers: [
        { data: { status: "PROCESSING_UPLOAD" } },
        { error: { code: "internal_error", message: "internal" } },
      ],
    },
    log,
    () =>
      postToTikTok(
        account as never,
        post as never,
        [MEDIA_URL],
        admin.client,
        attemptContext(),
      ),
  );

  assertEquals(result.pendingContinuation, true);
  assertEquals(admin.rows[0].status, "pending");

  const applied = await applyTikTokPublishOutcome(admin.client, {
    publishId: PUBLISH_ID,
    userOpenId: "tt-user-42",
    outcome: { kind: "published", providerPostId: "7499999999" },
  });

  assertEquals(applied, "applied");
  assertEquals(admin.rows.length, 1);
  assertEquals(admin.rows[0].status, "success");
});

Deno.test("a duplicate webhook changes nothing, and a contradicting one stays unapplied", async () => {
  const admin = createFakeAdmin({
    registrations: [{ recorded: true, platform_post_id: ATTEMPT_ROW }],
    statusBudget: 2,
  });
  const log = makeLog();

  await withProvider(
    {
      statusAnswers: [
        { data: { status: "PROCESSING_UPLOAD" } },
        { error: { code: "internal_error", message: "internal" } },
      ],
    },
    log,
    () =>
      postToTikTok(
        account as never,
        post as never,
        [MEDIA_URL],
        admin.client,
        attemptContext(),
      ),
  );

  const first = await applyTikTokPublishOutcome(admin.client, {
    publishId: PUBLISH_ID,
    userOpenId: "tt-user-42",
    outcome: { kind: "published", providerPostId: "7499999999" },
  });
  assertEquals(first, "applied");

  // The same evidence again: the stored winner is read back, not re-derived.
  const duplicate = await applyTikTokPublishOutcome(admin.client, {
    publishId: PUBLISH_ID,
    userOpenId: "tt-user-42",
    outcome: { kind: "published", providerPostId: "7499999999" },
  });
  assertEquals(duplicate, "already_terminal");

  // The contradicting evidence: nothing changes and it stays unapplied.
  const conflicting = await applyTikTokPublishOutcome(admin.client, {
    publishId: PUBLISH_ID,
    userOpenId: "tt-user-42",
    outcome: { kind: "failed", reason: "late_failure_event" },
  });
  assertEquals(conflicting, "conflict");

  assertEquals(admin.rows.length, 1);
  assertEquals(admin.rows[0].status, "success");
});

Deno.test("a replay from a different registration never authorizes an upload or a non-send settlement", async () => {
  const admin = createFakeAdmin({
    registrations: [
      "transport",
      { recorded: false, reason: "replay", status: "pending", platform_post_id: ATTEMPT_ROW },
    ],
    statusBudget: 2,
  });
  const log = makeLog();

  const result = await withProvider(
    { statusAnswers: [{ data: { status: "PUBLISH_COMPLETE", publicaly_available_post_id: ["7499999999"] } }] },
    log,
    () =>
      postToTikTok(
        account as never,
        post as never,
        [MEDIA_URL],
        admin.client,
        attemptContext(),
      ),
  );

  // The row exists, so it is adopted for the recovery: no upload, no second
  // init, no row of its own.
  assertEquals(result.pendingContinuation, true);
  assertEquals(result.pendingPlatformPostId, ATTEMPT_ROW);
  assertEquals(result.settledStatus, undefined);
  assertEquals(log.uploads, 0, "A replay never authorizes an upload");
  assertEquals(log.initCalls, 1, "The init of this publish id is not repeated");
  assertEquals(admin.rows.length, 1, "No generic row is written");
  assertEquals(admin.rows[0].status, "pending");
  assertEquals(admin.settlementCalls, 0);
});

Deno.test("two lost registration replies leave the destination indeterminate, never failed", async () => {
  const admin = createFakeAdmin({
    registrations: ["transport", "transport"],
    statusBudget: 2,
  });
  const log = makeLog();

  const result = await withProvider(
    { statusAnswers: [] },
    log,
    () =>
      postToTikTok(
        account as never,
        post as never,
        [MEDIA_URL],
        admin.client,
        attemptContext(),
      ),
  );

  // The commit state of the registration is unknown, so the destination is
  // PENDING: it is never a confirmed failure.
  assertEquals(result.pendingContinuation, true);
  assertEquals(result.settledStatus, undefined);
  assertEquals(log.uploads, 0);
  assertEquals(log.statusReads, 0);
  assertEquals(admin.rows.length, 0, "No generic row is written");
  assertEquals(admin.settlementCalls, 0);
});

for (const mode of ["throw", "error", "refused", "malformed"] as const) {
  Deno.test(`a ${mode} settlement leaves a scoped diagnostic and one pending attempt`, async () => {
    const admin = createFakeAdmin({
      registrations: [{ recorded: true, platform_post_id: ATTEMPT_ROW }],
      ...(mode === "throw" || mode === "error"
        ? { settlementFailure: mode }
        : { firstSettlement: mode === "refused" ? { settled: false, reason: "stale_lease" } : {} }),
    });
    const log = makeLog();
    const result = await withProvider(
      { statusAnswers: [{ data: { status: "PUBLISH_COMPLETE" } }] },
      log,
      () => postToTikTok(account as never, post as never, [MEDIA_URL], admin.client, attemptContext()),
    );
    assertEquals(result.pendingContinuation, true);
    assertEquals(result.pendingPlatformPostId, ATTEMPT_ROW);
    assertEquals(admin.rows.map((row) => row.status), ["pending"]);
    assertEquals(admin.settlementCalls, 1);
    assertEquals(log.uploads, 1);
    const event = mode === "throw" || mode === "error"
      ? "tiktok_attempt_settlement_unavailable"
      : "tiktok_attempt_settlement_refused";
    const diagnostics = admin.logs.filter((row) => String((row.metadata as Record<string, unknown>)?.event).startsWith("tiktok_attempt_settlement_"));
    assertEquals(diagnostics.length, 1);
    assertEquals(diagnostics[0].user_id, OWNER);
    assertEquals(diagnostics[0].metadata, {
      event, post_id: POST, social_account_id: ACCOUNT, platform_post_id: ATTEMPT_ROW,
    });
    assert(!JSON.stringify(diagnostics).includes("private settlement payload"));
    assert(!JSON.stringify(diagnostics).includes(account.access_token));
  });
}

Deno.test("a settlement race answers with the stored winner, not the losing outcome", async () => {
  const admin = createFakeAdmin({
    registrations: [{ recorded: true, platform_post_id: ATTEMPT_ROW }],
    statusBudget: 2,
    // The webhook settled the row as published before the worker's own
    // settlement arrived.
    firstSettlement: {
      settled: false,
      reason: "already_terminal",
      status: "success",
      provider_post_id: "7499999999",
      provider_post_url: "https://www.tiktok.com/@tt_user_42/video/7499999999",
      error_message: null,
    },
  });
  const log = makeLog();

  const result = await withProvider(
    { statusAnswers: [{ data: { status: "FAILED", fail_reason: "some_reason" } }] },
    log,
    () =>
      postToTikTok(
        account as never,
        post as never,
        [MEDIA_URL],
        admin.client,
        attemptContext(),
      ),
  );

  // The stored winner is a published one, so it decides: the losing outcome
  // is never reported and no generic failure is written.
  assertEquals(result.settledStatus, "success");
  assertEquals(result.pendingPlatformPostId, ATTEMPT_ROW);
  assertEquals(result.providerPostId, "7499999999");
  assertEquals(admin.rows.length, 1);
  assertEquals(admin.rows[0].status, "success");
});

Deno.test("a token that answers invalid is not polled again", async () => {
  const admin = createFakeAdmin({
    registrations: [{ recorded: true, platform_post_id: ATTEMPT_ROW }],
    statusBudget: 30,
  });
  const log = makeLog();

  const result = await withProvider(
    { statusAnswers: [{ error: { code: "access_token_invalid", message: "invalid" } }] },
    log,
    () =>
      postToTikTok(
        account as never,
        post as never,
        [MEDIA_URL],
        admin.client,
        attemptContext(),
      ),
  );

  assertEquals(result.pendingContinuation, true);
  assertEquals(log.statusReads, 1, "An invalid token is polled once, not again");
  assert(admin.logs.some((row) => (row.metadata as Record<string, unknown>)?.event === "tiktok_status_token_invalid"));
  assertEquals(admin.rows[0].status, "pending");
});

Deno.test("a transport error envelope is a transport error, not a refusal", () => {
  assertEquals(isTransportFailure({ status: 0, message: "" }), true);
  assertEquals(isTransportFailure({ message: "TypeError: Failed to fetch", code: "" }), true);
  assertEquals(isTransportFailure({ message: "network error", code: "" }), true);
  // A refusal that came from the database always carries a code.
  assertEquals(isTransportFailure({ message: "duplicate key", code: "23505" }), false);
  assertEquals(isTransportFailure({ message: "permission denied", code: "42501" }), false);
  assertEquals(isTransportFailure(null), false);
});

Deno.test("a confirmed provider failure settles the same row as failed", async () => {
  const admin = createFakeAdmin({
    registrations: [{ recorded: true, platform_post_id: ATTEMPT_ROW }],
    statusBudget: 2,
  });
  const log = makeLog();

  const result = await withProvider(
    { statusAnswers: [{ data: { status: "FAILED", fail_reason: "picture_size_check_failed" } }] },
    log,
    () =>
      postToTikTok(
        account as never,
        post as never,
        [MEDIA_URL],
        admin.client,
        attemptContext(),
      ),
  );

  assertEquals(result.settledStatus, "failed");
  assertEquals(result.pendingPlatformPostId, ATTEMPT_ROW);
  assertEquals(admin.rows.length, 1);
  assertEquals(admin.rows[0].status, "failed");
  assert(
    String(admin.rows[0].error_message).includes("dimensions"),
    "The picture-size message stays",
  );
});

Deno.test("an ambiguous final upload leaves the row pending for the recovery pass", async () => {
  const admin = createFakeAdmin({
    registrations: [{ recorded: true, platform_post_id: ATTEMPT_ROW }],
    statusBudget: 2,
  });
  const log = makeLog();

  const result = await withProvider(
    { putStatus: "throw", statusAnswers: [] },
    log,
    () =>
      postToTikTok(
        account as never,
        post as never,
        [MEDIA_URL],
        admin.client,
        attemptContext(),
      ),
  );

  assertEquals(result.pendingContinuation, true);
  assertEquals(result.pendingPlatformPostId, ATTEMPT_ROW);
  assertEquals(admin.rows.length, 1);
  assertEquals(admin.rows[0].status, "pending", "The row must not be failed");
  assertEquals(admin.settlementCalls, 0);
});

Deno.test("a rejected final PUT is bounded and its response is cancelled without draining", async () => {
  const admin = createFakeAdmin({
    registrations: [{ recorded: true, platform_post_id: ATTEMPT_ROW }],
    statusBudget: 2,
  });
  const log = makeLog();
  const result = await withProvider({ putStatus: 416 }, log, () =>
    postToTikTok(account as never, post as never, [MEDIA_URL], admin.client, attemptContext())
  );
  assertEquals(result.pendingContinuation, true);
  assertEquals(log.uploads, 1);
  assertEquals(log.boundedPut, true);
  assertEquals(log.cancelled, true);
  assertEquals(admin.settlementCalls, 0);
});

Deno.test("a refusal of the admission allows no upload and writes no row", async () => {
  const admin = createFakeAdmin({
    registrations: [{ recorded: false, reason: "attempt_changed" }],
    statusBudget: 2,
  });
  const log = makeLog();

  await assertRejects(
    () =>
      withProvider({ statusAnswers: [] }, log, () =>
        postToTikTok(
          account as never,
          post as never,
          [MEDIA_URL],
          admin.client,
          attemptContext(),
        )
      ),
    Error,
    "TIKTOK_ATTEMPT_REFUSED:attempt_changed",
  );

  assertEquals(log.uploads, 0, "A refused dispatch uploads nothing");
  assertEquals(log.statusReads, 0);
  assertEquals(admin.rows.length, 0, "A refused dispatch writes no row");
});

Deno.test("an open attempt of the destination is adopted and no provider is called", async () => {
  const admin = createFakeAdmin({
    rows: [{
      id: ATTEMPT_ROW,
      post_id: POST,
      social_account_id: ACCOUNT,
      platform: "tiktok",
      status: "pending",
      platform_post_id: PUBLISH_ID,
      platform_post_url: null,
      error_message: null,
      response_data: { tiktok_publish_id: PUBLISH_ID },
    }],
    statusBudget: 2,
  });
  const log = makeLog();

  const result = await withProvider({ statusAnswers: [] }, log, () =>
    postToTikTok(
      account as never,
      post as never,
      [MEDIA_URL],
      admin.client,
      attemptContext(),
    )
  );

  assertEquals(result.pendingContinuation, true);
  assertEquals(result.pendingPlatformPostId, ATTEMPT_ROW);
  assertEquals(log.requests, 0, "No preflight, download or other request");
  assertEquals(log.initCalls, 0, "An adopted destination is never initialised");
  assertEquals(log.uploads, 0);
  assertEquals(admin.rows.length, 1, "The adopted row is left exactly as it was");
});

Deno.test("a destination whose rows cannot be read stays unconfirmed: no upload, no generic failure, no claim", async () => {
  const admin = createFakeAdmin({
    platformPostsReadError: true,
    statusBudget: 2,
  });
  const log = makeLog();

  const result = await withProvider({ statusAnswers: [] }, log, () =>
    postToTikTok(
      account as never,
      post as never,
      [MEDIA_URL],
      admin.client,
      attemptContext(),
    )
  );

  // A read that cannot be answered is not an empty destination: the
  // publication stays pending and nothing is written.
  assertEquals(result.pendingContinuation, true);
  assertEquals(result.settledStatus, undefined);
  assertEquals(log.initCalls, 0, "An unreadable destination is never initialised");
  assertEquals(log.uploads, 0);
  assertEquals(admin.settlementCalls, 0, "No generic failure row is written");
  assertEquals(admin.rows.length, 0);

  // The refusal is persisted, sanitized: an operator has to see it.
  const persisted = admin.logs.find((entry) =>
    (entry.metadata as Record<string, unknown> | undefined)?.event === "tiktok_attempt_read_failed"
  );
  assert(persisted, "Expected the unreadable destination to be logged");
  assertEquals(persisted.level, "error");
  assertEquals(persisted.user_id, OWNER);
  assertEquals(
    String(persisted.message).includes("57014"),
    false,
    "The database text never reaches the log",
  );
});

Deno.test("a review post records its publish id atomically with the attempt", async () => {
  const admin = createFakeAdmin({
    registrations: [{ recorded: true, platform_post_id: ATTEMPT_ROW }],
    statusBudget: 2,
  });
  const log = makeLog();

  await withProvider(
    {
      creator: CREATOR_OK,
      statusAnswers: [{ data: { status: "PUBLISH_COMPLETE", publicaly_available_post_id: ["7499999999"] } }],
    },
    log,
    () =>
      postToTikTok(
        account as never,
        post as never,
        [MEDIA_URL],
        admin.client,
        attemptContext({ reviewSubmissionId: "sub-1" }),
      ),
  );

  const registration = admin.calls.find((call) =>
    call.name === "record_tiktok_review_publish_attempt"
  );
  assert(registration, "Expected the atomic review registration");
  assertEquals(registration.args?.p_submission_id, "sub-1");
  assertEquals(registration.args?.p_publish_id, PUBLISH_ID);
});

Deno.test("the registration carries the content the worker read before the init", async () => {
  const admin = createFakeAdmin({
    registrations: [{ recorded: true, platform_post_id: ATTEMPT_ROW }],
    statusBudget: 2,
  });
  const log = makeLog();

  await withProvider(
    { statusAnswers: [{ data: { status: "PUBLISH_COMPLETE", publicaly_available_post_id: ["7499999999"] } }] },
    log,
    () =>
      postToTikTok(
        account as never,
        post as never,
        [MEDIA_URL],
        admin.client,
        attemptContext(),
      ),
  );

  const registration = admin.calls.find((call) => call.name === "record_tiktok_publish_attempt");
  const content = registration?.args?.p_expected_content as Record<string, unknown> | undefined;
  assert(content, "Expected the canonical content of the post");
  assertEquals(content.caption, post.caption);
  assertEquals(content.user_id, OWNER);
  assertEquals(content.media_file_ids, post.media_file_ids);
});

Deno.test("the registration of a review post refuses a submission it cannot verify", async () => {
  const admin = createFakeAdmin({
    registrations: [{ recorded: false, reason: "submission_superseded" }],
    statusBudget: 2,
  });
  const log = makeLog();

  await assertRejects(
    () =>
      withProvider({ creator: CREATOR_OK, statusAnswers: [] }, log, () =>
        postToTikTok(
          account as never,
          post as never,
          [MEDIA_URL],
          admin.client,
          attemptContext({ reviewSubmissionId: "sub-1" }),
        )
      ),
    Error,
    "TIKTOK_ATTEMPT_REFUSED:submission_superseded",
  );

  assertEquals(log.uploads, 0);
  assertEquals(admin.rows.length, 0);
});

Deno.test("the registration never sends the caller-supplied scope: the database holds it", async () => {
  const admin = createFakeAdmin({
    registrations: [{ recorded: true, platform_post_id: ATTEMPT_ROW }],
    statusBudget: 2,
  });
  const log = makeLog();

  await withProvider(
    { statusAnswers: [{ data: { status: "PUBLISH_COMPLETE", publicaly_available_post_id: ["7499999999"] } }] },
    log,
    () =>
      postToTikTok(
        account as never,
        post as never,
        [MEDIA_URL],
        admin.client,
        attemptContext(),
      ),
  );

  const registration = admin.calls.find((call) => call.name === "record_tiktok_publish_attempt");
  assertEquals(registration?.args?.p_expected_target_account_ids, null);
});

Deno.test("the registration of an attempt answers with the row that exists when the acknowledgement is lost", async () => {
  const admin = createFakeAdmin({
    registrations: [
      "transport",
      { recorded: false, reason: "replay", status: "pending", platform_post_id: ATTEMPT_ROW },
    ],
  });

  const admission = await recordPublishAttempt(admin.client, {
    postId: POST,
    socialAccountId: ACCOUNT,
    processingStartedAt: PROCESSING_STARTED_AT,
    publishId: PUBLISH_ID,
    content: { caption: post.caption },
    accountPlatformUserId: "tt-user-42",
    reviewSubmissionId: null,
    responseData: {},
  });

  // The row exists, so it is adopted for the recovery. It never authorizes a
  // second dispatch.
  assertEquals(admission, { kind: "adopt", platformPostId: ATTEMPT_ROW });
});
