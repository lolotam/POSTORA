import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  GIVE_UP_LEASE_MS,
  MIN_CAROUSEL_PUBLISH_LEASE_MS,
  newDeferral,
  WORKER_LIFETIME_MS,
} from "./deferredPublish.ts";

const ORIGIN = "https://threads-carousel-checkpoint.invalid";
const CDN_ORIGIN = "https://media-fixture.invalid";
const SVC = "fixture-service";
const OWNER = "11000000-0000-4000-8000-000000000001";
const ACCOUNT = "22000000-0000-4000-8000-000000000001";
const POST = "33000000-0000-4000-8000-000000000001";
const ROW_ID = "44000000-0000-4000-8000-000000000001";
const M1 = "55000000-0000-4000-8000-000000000001";
const M2 = "55000000-0000-4000-8000-000000000002";

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((item, index) => deepEqualJson(item, b[index]));
  }
  if (typeof a === "object") {
    const keysA = Object.keys(a as Record<string, unknown>);
    const keysB = Object.keys(b as Record<string, unknown>);
    return keysA.length === keysB.length &&
      keysA.every((key) =>
        Object.prototype.hasOwnProperty.call(b, key) &&
        deepEqualJson((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
      );
  }
  return false;
}

function resolvePath(obj: unknown, pathParts: string[]): unknown {
  let current: unknown = obj;
  for (const part of pathParts) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function matchesCasFilters(
  row: { id: string; status: string; response_data: Record<string, unknown> },
  params: URLSearchParams,
): boolean {
  for (const [key, filter] of params.entries()) {
    if (key === "select") continue;
    const isNullFilter = filter === "is.null";
    const isEqFilter = filter.startsWith("eq.");
    if (!isNullFilter && !isEqFilter) continue;
    const expected = isNullFilter ? null : filter.slice(3);
    if (key === "id") {
      if (isNullFilter || row.id !== expected) return false;
      continue;
    }
    if (key === "status") {
      if (isNullFilter || row.status !== expected) return false;
      continue;
    }
    if (key === "response_data") {
      if (isNullFilter || !deepEqualJson(row.response_data, JSON.parse(expected!))) return false;
      continue;
    }
    if (!key.startsWith("response_data->")) continue;
    const rest = key.slice("response_data->".length);
    const textIdx = rest.lastIndexOf("->>");
    if (textIdx !== -1) {
      const val = resolvePath(row.response_data, [...rest.slice(0, textIdx).split("->"), rest.slice(textIdx + 3)]);
      if (isNullFilter) {
        if (val !== undefined && val !== null) return false;
      } else if (val === undefined || val === null || String(val) !== expected) {
        return false;
      }
      continue;
    }
    const val = resolvePath(row.response_data, rest.split("->"));
    if (isNullFilter) {
      if (val !== undefined && val !== null) return false;
    } else if (val === undefined || val === null || !deepEqualJson(val, JSON.parse(expected!))) {
      return false;
    }
  }
  return true;
}

interface CarouselRow {
  id: string;
  post_id: string;
  social_account_id: string;
  platform: string;
  status: string;
  platform_post_url: string | null;
  error_message: string | null;
  response_data: Record<string, unknown>;
}

function createCarouselHarness(
  nowMs: number,
  extraDeferred: Record<string, unknown>,
  hooks: {
    onParentCreate?: (row: CarouselRow) => void;
    onParentPoll?: (row: CarouselRow) => void;
    onPatchAttempt?: (attempt: number, row: CarouselRow) => boolean;
    onBeforePatch?: (attempt: number, row: CarouselRow) => Promise<void> | void;
    onCheckpointRead?: (readCount: number, row: CarouselRow) => Response | null;
    onPatchError?: (attempt: number) => string | null;
    onPublish?: (creationId: string | null, row: CarouselRow) => Response | Promise<Response>;
    finishParentOnSecondPoll?: boolean;
    finishParentImmediately?: boolean;
    extraPostMetadata?: Record<string, unknown>;
  } = {},
) {
  let parentCreates = 0;
  let parentPolls = 0;
  let childPolls = 0;
  let patchAttempts = 0;
  let rowReads = 0;
  let settleCalls = 0;
  const publishedCreationIds: Array<string | null> = [];
  const patchedDeferreds: Array<Record<string, unknown>> = [];
  const systemLogs: Array<Record<string, unknown>> = [];

  const deferred: Record<string, unknown> = {
    ...newDeferral("threads_carousel", "child-1", new Date(nowMs - 60_000)),
    carousel_children: ["child-1", "child-2"],
    claimed_until: new Date(nowMs + 120_000).toISOString(),
    ...extraDeferred,
  };
  if ("carousel_children" in extraDeferred && extraDeferred.carousel_children === undefined) {
    delete deferred.carousel_children;
  }

  let postStatus = "processing";
  let row: CarouselRow = {
    id: ROW_ID,
    post_id: POST,
    social_account_id: ACCOUNT,
    platform: "threads",
    status: "pending",
    platform_post_url: null,
    error_message: null,
    response_data: {
      deferred,
      account_username: "th_user",
      account_metadata: {},
    },
  };

  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname === "graph.threads.net") {
      if (req.method === "POST" && url.pathname === "/v1.0/th-user-1/threads") {
        if (url.searchParams.has("reply_to_id")) {
          return Response.json({ id: "reply-1" });
        }
        parentCreates += 1;
        hooks.onParentCreate?.(row);
        return Response.json({ id: "parent-1" });
      }
      if (req.method === "POST" && url.pathname === "/v1.0/th-user-1/threads_publish") {
        const creationId = url.searchParams.get("creation_id");
        if (creationId === "reply-1") {
          return Response.json({ id: "reply-pub-1" });
        }
        publishedCreationIds.push(creationId);
        if (hooks.onPublish) {
          return await hooks.onPublish(creationId, row);
        }
        if (creationId !== "parent-1") {
          return Response.json({ error: { message: `unexpected creation_id: ${creationId}` } }, { status: 400 });
        }
        return Response.json({ id: "pub-1" });
      }
      if (url.pathname === "/v1.0/child-1" || url.pathname === "/v1.0/child-2" || url.pathname === "/v1.0/reply-1") {
        if (url.pathname !== "/v1.0/reply-1") childPolls += 1;
        return Response.json({ status: "FINISHED" });
      }
      if (url.pathname === "/v1.0/parent-1") {
        parentPolls += 1;
        hooks.onParentPoll?.(row);
        const finished = hooks.finishParentImmediately || (hooks.finishParentOnSecondPoll && parentPolls > 1);
        return Response.json({ status: finished ? "FINISHED" : "IN_PROGRESS" });
      }
      if (url.pathname === "/v1.0/pub-1") {
        return Response.json({ id: "pub-1", permalink: "https://www.threads.com/@th_user/post/pub-1" });
      }
    }
    if (url.origin !== ORIGIN) throw new Error(`Unexpected fetch ${req.url}`);
    const table = url.pathname.replace("/rest/v1/", "");
    if (table === "platform_posts") {
      if (req.method === "PATCH") {
        patchAttempts += 1;
        const body = await req.json() as { response_data?: Record<string, unknown> };
        await hooks.onBeforePatch?.(patchAttempts, row);
        const patchErr = hooks.onPatchError?.(patchAttempts);
        if (patchErr) return Response.json({ message: patchErr }, { status: 500 });
        if (hooks.onPatchAttempt?.(patchAttempts, row)) return Response.json([]);
        if (!matchesCasFilters(row, url.searchParams)) return Response.json([]);
        if (body.response_data) {
          row = { ...row, response_data: body.response_data };
          patchedDeferreds.push(structuredClone(body.response_data.deferred as Record<string, unknown>));
        }
        return Response.json([row]);
      }
      if (url.searchParams.get("id") === `eq.${ROW_ID}`) {
        rowReads += 1;
        const customRead = hooks.onCheckpointRead?.(rowReads, row);
        if (customRead) return customRead;
        return Response.json(row);
      }
      return Response.json([row]);
    }
    if (table === "rpc/claim_post_processing") {
      // The claim of the database: it moves the row to `processing` under the
      // lock of the row and answers with the snapshot of the row.
      const payload = await req.json() as Record<string, unknown>;
      if (payload.p_post_id !== POST) return Response.json({ status: "refused", reason: "not_found" });
      if (!["pending", "scheduled"].includes(postStatus)) {
        return Response.json({ status: "refused", reason: "not_claimable" });
      }
      postStatus = "processing";
      return Response.json({
        status: "claimed",
        user_id: OWNER,
        platforms: ["threads"],
        metadata: { selected_account_ids: [ACCOUNT], ...hooks.extraPostMetadata },
        scheduled_at: null,
        publish_requested_at: null,
        retry_request_at: null,
        processing_started_at: new Date(nowMs).toISOString(),
        reservation_at: null,
        tiktok_reserved_account_ids: null,
        tiktok_allowlist_enforced: false,
      });
    }
    if (table === "posts") {
      if (req.method === "PATCH") return Response.json([{ id: POST }]);
      return Response.json({
        id: POST,
        user_id: OWNER,
        caption: "Threads carousel",
        status: postStatus,
        platforms: ["threads"],
        created_at: new Date(nowMs).toISOString(),
        media_file_ids: [M1, M2],
        metadata: { selected_account_ids: [ACCOUNT], ...hooks.extraPostMetadata },
      });
    }
    if (table === "social_accounts") {
      return Response.json([{
        id: ACCOUNT,
        user_id: OWNER,
        platform: "threads",
        platform_user_id: "th-user-1",
        platform_username: "th_user",
        access_token: "tok",
        is_active: true,
        account_metadata: {},
      }]);
    }
    if (table === "media_files") {
      return Response.json([
        { id: M1, user_id: OWNER, file_type: "image", mime_type: "image/jpeg", storage_bucket: "openinary", file_path: `${CDN_ORIGIN}/1.jpg` },
        { id: M2, user_id: OWNER, file_type: "image", mime_type: "image/jpeg", storage_bucket: "openinary", file_path: `${CDN_ORIGIN}/2.jpg` },
      ]);
    }
    if (table === "media_file_providers") return Response.json([]);
    if (table === "app_settings") {
      return Response.json(url.searchParams.get("key") === "eq.cdn_storage"
        ? { value: { openinary: { serverUrl: CDN_ORIGIN } } }
        : null);
    }
    if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
    if (table === "rpc/partner_settle_platform_post") {
      settleCalls += 1;
      const payload = await req.json() as Record<string, unknown>;
      row = { ...row, status: String(payload.p_status), platform_post_url: String(payload.p_provider_post_url ?? "") };
      return Response.json({ platform_post_id: ROW_ID, settled: true });
    }
    if (table === "system_logs") {
      systemLogs.push(await req.json() as Record<string, unknown>);
      return new Response(null, { status: 201 });
    }
    if (table === "api_logs") return req.method === "HEAD" ? new Response(null, { headers: { "content-range": "*/0" } }) : new Response(null, { status: 201 });
    return Response.json([]);
  };

  return {
    getRow: () => row,
    setRow: (next: CarouselRow) => { row = next; },
    setPostStatus: (next: string) => { postStatus = next; },
    getStats: () => ({ parentCreates, parentPolls, childPolls, patchAttempts, settleCalls, publishedCreationIds, patchedDeferreds, systemLogs }),
  };
}

Deno.test("Threads carousel checkpoint CAS, ownership fencing, and parent publish verification (#654)", async (test) => {
  const envSnapshot = new Map(
    ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY"].map((k) => [k, Deno.env.get(k)]),
  );
  const previousFetch = globalThis.fetch;
  const previousServe = Deno.serve;
  Deno.env.set("SUPABASE_URL", ORIGIN);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SVC);
  Deno.env.set("SUPABASE_ANON_KEY", "fixture-anon");
  Deno.serve = (() => ({ finished: Promise.resolve(), shutdown: () => Promise.resolve() })) as unknown as typeof Deno.serve;

  try {
    const workerImportFloorMs = Date.now();
    const { handleProcessPostRequest } = await import("./index.ts?threads-carousel-checkpoint");
    const workerImportCeilMs = Date.now();

    await test.step("checkpointContainer clears obsolete carousel_children, preserves custom keys, and publishes parent-1", async () => {
      let nowMs = Date.now();
      const customPreserve = { tag: "keep-me", nested: { count: 2 } };
      const harness = createCarouselHarness(nowMs, { custom_preserve: customPreserve }, { finishParentOnSecondPoll: true });

      const res1 = await handleProcessPostRequest(
        new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body: JSON.stringify({ post_id: POST, resume_platform_post_id: ROW_ID }),
        }),
        { now: () => nowMs },
      );
      assertEquals(res1.status, 200);
      const stats1 = harness.getStats();
      assertEquals(stats1.parentCreates, 1);
      assertEquals(stats1.publishedCreationIds, [], "must not publish during first resume while parent is still processing");
      assert(stats1.patchedDeferreds.length >= 3, "expected execution claim PATCH, parent checkpoint PATCH and still-processing reschedule PATCH");
      assertEquals(stats1.patchedDeferreds[0].container_id, "child-1");
      assertEquals(typeof stats1.patchedDeferreds[0].execution_id, "string");
      assertEquals(stats1.patchedDeferreds[1].container_id, "parent-1");
      assertEquals("carousel_children" in stats1.patchedDeferreds[1], false, "checkpointContainer must delete obsolete carousel_children");
      assertEquals(stats1.patchedDeferreds[1].custom_preserve, customPreserve);

      const finalDeferred = harness.getRow().response_data.deferred as Record<string, unknown>;
      assertEquals(finalDeferred.container_id, "parent-1");
      assertEquals("carousel_children" in finalDeferred, false);
      assertEquals(finalDeferred.custom_preserve, customPreserve);

      // Subsequent resume must reuse parent-1 without recreating another parent container.
      nowMs += 60_000;
      (harness.getRow().response_data.deferred as Record<string, unknown>).claimed_until = new Date(nowMs + 120_000).toISOString();
      const res2 = await handleProcessPostRequest(
        new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body: JSON.stringify({ post_id: POST, resume_platform_post_id: ROW_ID }),
        }),
        { now: () => nowMs },
      );
      assertEquals(res2.status, 200);
      const stats2 = harness.getStats();
      assertEquals(stats2.parentCreates, 1, "must reuse checkpointed parent-1 instead of creating a duplicate parent");
      assertEquals(stats2.publishedCreationIds, ["parent-1"], "must publish the checkpointed parent-1 container exactly once");
      assertEquals(harness.getRow().status, "success");
    });

    await test.step("checkpointContainer refuses stale snapshot on lease renewal and preserves concurrent live metadata", async () => {
      for (const mode of ["lease_renewed", "benign_cas_retry"] as const) {
        const nowMs = Date.now();
        const harness = createCarouselHarness(nowMs, { custom_preserve: "keep" }, {
          onParentCreate: (row) => {
            if (mode === "lease_renewed") {
              (row.response_data.deferred as Record<string, unknown>).claimed_until = new Date(nowMs + 900_000).toISOString();
            } else {
              row.response_data.live_note = "concurrent-top";
            }
          },
          onPatchAttempt: (attempt, row) => {
            if (mode === "benign_cas_retry" && attempt === 1) {
              (row.response_data.deferred as Record<string, unknown>).benign_extra = "added-during-cas";
              return true;
            }
            return false;
          },
        });

        const res = await handleProcessPostRequest(
          new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body: JSON.stringify({ post_id: POST, resume_platform_post_id: ROW_ID }),
          }),
          { now: () => nowMs },
        );

        const stats = harness.getStats();
        const row = harness.getRow();
        if (mode === "lease_renewed") {
          assertEquals(res.status, 503);
          assertEquals(stats.patchAttempts, 1, "only the execution claim wrote before the lease was found stolen");
          assertEquals(stats.publishedCreationIds, []);
          assertEquals((row.response_data.deferred as Record<string, unknown>).container_id, "child-1");
          assert(stats.systemLogs.some((l) => (l.metadata as Record<string, unknown>)?.event === "deferred_settlement_ownership_lost"));
        } else {
          assertEquals(res.status, 200);
          assertEquals(stats.publishedCreationIds, []);
          assertEquals(row.response_data.live_note, "concurrent-top");
          const savedDef = row.response_data.deferred as Record<string, unknown>;
          assertEquals(savedDef.container_id, "parent-1");
          assertEquals(savedDef.custom_preserve, "keep");
          assertEquals(savedDef.benign_extra, "added-during-cas");
          assertEquals("carousel_children" in savedDef, false);
        }
      }
    });

    await test.step("missing or expired lease refuses checkpoint with 503, and short lease renews through publish and follow-ups (PRRT_kwDOTBx00c7AGRK_)", async () => {
      for (const mode of ["missing_lease", "expired_before_checkpoint", "expired_across_retry"] as const) {
        let nowMs = Date.now();
        const extraDeferred = mode === "missing_lease"
          ? { claimed_until: undefined }
          : mode === "expired_before_checkpoint"
          ? { claimed_until: new Date(nowMs - 1_000).toISOString() }
          : { claimed_until: new Date(nowMs + 5_000).toISOString() };
        const harness = createCarouselHarness(nowMs, extraDeferred, {
          onPatchAttempt: (attempt, row) => {
            if (mode === "expired_across_retry" && attempt === 1) {
              row.response_data.live_note = "miss-before-expiry";
              nowMs += 5_000;
              return true;
            }
            return false;
          },
        });
        const res = await handleProcessPostRequest(
          new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body: JSON.stringify({ post_id: POST, resume_platform_post_id: ROW_ID }),
          }),
          { now: () => nowMs },
        );
        const stats = harness.getStats();
        assertEquals(res.status, 503, `${mode}: must return 503`);
        assertEquals(harness.getRow().status, "pending", `${mode}: row must stay pending`);
        assertEquals(stats.publishedCreationIds, [], `${mode}: 0 threads_publish calls`);
        assertEquals(stats.settleCalls, 0, `${mode}: 0 settlement RPC calls`);
        assert(stats.systemLogs.some((l) => (l.metadata as Record<string, unknown>)?.event === "deferred_settlement_ownership_lost"));
        assert(stats.systemLogs.some((l) => (l.metadata as Record<string, unknown>)?.event === "threads_checkpoint_refused"));
      }

      // Short lease renews on checkpoint and covers publish, markFollowUpsStarted, and settlement.
      const nowMs = Date.now();
      const shortLease = new Date(nowMs + 10_000).toISOString();
      const expectedRenewedLease = new Date(nowMs + GIVE_UP_LEASE_MS).toISOString();
      const harness = createCarouselHarness(nowMs, { claimed_until: shortLease }, {
        finishParentImmediately: true,
        extraPostMetadata: { threads_first_comment: "First comment!" },
      });
      const res = await handleProcessPostRequest(
        new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body: JSON.stringify({ post_id: POST, resume_platform_post_id: ROW_ID }),
        }),
        { now: () => nowMs },
      );
      const stats = harness.getStats();
      assertEquals(res.status, 200);
      assertEquals(stats.publishedCreationIds, ["parent-1"]);
      assertEquals(stats.settleCalls, 1);
      assertEquals(harness.getRow().status, "success");
      assertEquals(
        stats.patchedDeferreds.length,
        4,
        "execution claim PATCH + checkpoint PATCH + publish claim PATCH + markFollowUpsStarted PATCH",
      );
      assertEquals(stats.patchedDeferreds[0].claimed_until, shortLease, "the execution claim takes the lease it was given");
      assertEquals(stats.patchedDeferreds[1].claimed_until, expectedRenewedLease);
      assertEquals(stats.patchedDeferreds[2].claimed_until, expectedRenewedLease);
      assertEquals(stats.patchedDeferreds[3].claimed_until, expectedRenewedLease);
      assertEquals(typeof stats.patchedDeferreds[3].followups_started_at, "string");
    });

    await test.step("transient DB read/write errors and 3-attempt CAS exhaustion return 503 without settling failed (PRRT_kwDOTBx00c7AGRLG)", async () => {
      for (const mode of ["read_error", "patch_error", "three_cas_misses"] as const) {
        const nowMs = Date.now();
        const harness = createCarouselHarness(nowMs, {}, {
          onCheckpointRead: (readCount) => {
            if (mode === "read_error" && readCount >= 2) {
              return Response.json({ message: "checkpoint read timeout" }, { status: 500 });
            }
            return null;
          },
          onPatchError: () => mode === "patch_error" ? "checkpoint patch timeout" : null,
          onPatchAttempt: (attempt, row) => {
            if (mode === "three_cas_misses") {
              (row.response_data.deferred as Record<string, unknown>).concurrent_bump = attempt;
              return true;
            }
            return false;
          },
        });

        const res = await handleProcessPostRequest(
          new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body: JSON.stringify({ post_id: POST, resume_platform_post_id: ROW_ID }),
          }),
          { now: () => nowMs },
        );
        const stats = harness.getStats();
        assertEquals(res.status, 503, `${mode}: must return 503`);
        assertEquals(harness.getRow().status, "pending", `${mode}: must leave row pending, never failed`);
        assertEquals(stats.publishedCreationIds, [], `${mode}: 0 threads_publish calls`);
        assertEquals(stats.settleCalls, 0, `${mode}: 0 settlement calls`);
        if (mode === "three_cas_misses") {
          assertEquals(stats.patchAttempts, 3, "must exhaust 3 CAS attempts");
        }
        assert(
          stats.systemLogs.some((l) => (l.metadata as Record<string, unknown>)?.event === "threads_checkpoint_refused"),
          `${mode}: must log threads_checkpoint_refused`,
        );
      }
    });

    await test.step("already-checkpointed parent refuses publish on lease loss during poll and renews short lease (< MIN_CAROUSEL_PUBLISH_LEASE_MS) before publish (PRRT_kwDOTBx00c7AGocv/PRRT_kwDOTBx00c7AGoc3)", async () => {
      for (const mode of ["expired_during_poll", "stolen_during_poll"] as const) {
        let nowMs = Date.now();
        const harness = createCarouselHarness(
          nowMs,
          {
            container_id: "parent-1",
            carousel_children: undefined,
            claimed_until: new Date(nowMs + 45_000).toISOString(),
          },
          {
            finishParentImmediately: true,
            onParentPoll: (row) => {
              if (mode === "expired_during_poll") {
                nowMs += 45_000;
              } else {
                (row.response_data.deferred as Record<string, unknown>).claimed_until = new Date(nowMs + 300_000).toISOString();
              }
            },
          },
        );

        const res = await handleProcessPostRequest(
          new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body: JSON.stringify({ post_id: POST, resume_platform_post_id: ROW_ID }),
          }),
          { now: () => nowMs },
        );
        const stats = harness.getStats();
        assertEquals(res.status, 503, `${mode}: must return 503`);
        assertEquals(harness.getRow().status, "pending", `${mode}: row must stay pending`);
        assertEquals(stats.parentCreates, 0, `${mode}: must not recreate parent`);
        assertEquals(stats.publishedCreationIds, [], `${mode}: 0 threads_publish calls`);
        assertEquals(stats.settleCalls, 0, `${mode}: 0 settlement calls`);
        assert(
          stats.systemLogs.some((l) => (l.metadata as Record<string, unknown>)?.event === "threads_checkpoint_refused"),
          `${mode}: must log threads_checkpoint_refused`,
        );
        assert(
          stats.systemLogs.some((l) =>
            (l.metadata as Record<string, unknown>)?.event === "deferred_settlement_ownership_lost" &&
            (l.metadata as Record<string, unknown>)?.phase === "carousel_publish_guard"
          ),
          `${mode}: must log deferred_settlement_ownership_lost for carousel_publish_guard`,
        );
      }

      const nowMs = Date.now();
      const shortLease = new Date(nowMs + MIN_CAROUSEL_PUBLISH_LEASE_MS - 10_000).toISOString();
      const expectedRenewedLease = new Date(nowMs + GIVE_UP_LEASE_MS).toISOString();
      const harness = createCarouselHarness(
        nowMs,
        {
          container_id: "parent-1",
          carousel_children: undefined,
          claimed_until: shortLease,
        },
        { finishParentImmediately: true },
      );

      const res = await handleProcessPostRequest(
        new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body: JSON.stringify({ post_id: POST, resume_platform_post_id: ROW_ID }),
        }),
        { now: () => nowMs },
      );
      const stats = harness.getStats();
      assertEquals(res.status, 200);
      assertEquals(stats.parentCreates, 0, "must reuse already-checkpointed parent-1");
      assertEquals(stats.publishedCreationIds, ["parent-1"], "must publish once after renewing short lease");
      assertEquals(stats.settleCalls, 1);
      assertEquals(harness.getRow().status, "success");
      assertEquals(stats.patchAttempts, 2, "execution claim PATCH + beforeSend publish claim PATCH");
      assertEquals(stats.patchedDeferreds[1].claimed_until, expectedRenewedLease);
      assertEquals(typeof stats.patchedDeferreds[1].publish_attempt_id, "string");
    });

    await test.step("a dispatch whose reconciliation lease changed never reaches the provider (#681)", async () => {
      const nowMs = Date.now();
      const harness = createCarouselHarness(
        nowMs,
        { container_id: "parent-1", carousel_children: undefined },
        { finishParentImmediately: true },
      );
      const res = await handleProcessPostRequest(
        new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body: JSON.stringify({
            post_id: POST,
            resume_platform_post_id: ROW_ID,
            expected_claimed_until: new Date(nowMs - 60_000).toISOString(),
          }),
        }),
        { now: () => nowMs },
      );
      const stats = harness.getStats();
      assertEquals(res.status, 200);
      assertEquals(stats.publishedCreationIds, [], "a stale lease must never reach the provider");
      assertEquals(stats.parentPolls, 0, "a stale lease must stop before polling");
      assertEquals(stats.childPolls, 0);
      assertEquals(stats.parentCreates, 0);
      assertEquals(stats.settleCalls, 0);
      assert(
        stats.systemLogs.some((l) => (l.metadata as Record<string, unknown>)?.event === "deferred_resume_lease_mismatch"),
        "a changed lease must be audited",
      );
    });

    await test.step("concurrent threads_carousel resumes observing the same claimed_until (>= 30s remaining) publish only once (#681)", async () => {
      const nowMs = Date.now();
      const lease = new Date(nowMs + 120_000).toISOString();
      let initialReads = 0;
      let releaseBothReads!: () => void;
      const bothReadSamePendingRow = new Promise<void>((resolve) => { releaseBothReads = resolve; });
      const harness = createCarouselHarness(
        nowMs,
        { container_id: "parent-1", carousel_children: undefined, claimed_until: lease },
        {
          finishParentImmediately: true,
          onCheckpointRead: (readCount, currentRow) => {
            // Delay the first two initial reads only until both requests read the unowned pending row.
            if (readCount <= 2) {
              initialReads += 1;
              if (initialReads === 2) releaseBothReads();
              return null;
            }
            return Response.json(currentRow);
          },
          onBeforePatch: async (attempt) => {
            if (attempt <= 2 && initialReads < 2) {
              await bothReadSamePendingRow;
            }
          },
        },
      );
      const body = JSON.stringify({
        post_id: POST,
        resume_platform_post_id: ROW_ID,
        expected_claimed_until: lease,
      });
      const [resA, resB] = await Promise.all([
        handleProcessPostRequest(
          new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body,
          }),
          { now: () => nowMs },
        ),
        handleProcessPostRequest(
          new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body,
          }),
          { now: () => nowMs },
        ),
      ]);
      assertEquals(resA.status, 200);
      assertEquals(resB.status, 200);
      const stats = harness.getStats();
      assertEquals(stats.publishedCreationIds, ["parent-1"], "at most one worker may call threads_publish");
      assertEquals(stats.parentPolls, 1, "refused worker must not poll Meta");
      assertEquals(stats.settleCalls, 1);
      assertEquals(
        stats.patchedDeferreds.filter((d) => typeof d.publish_attempt_id === "string").length,
        1,
        "at most one worker may acquire publish_attempt_id",
      );
      assert(
        stats.systemLogs.some((l) => (l.metadata as Record<string, unknown>)?.event === "threads_carousel_execution_refused"),
        "the second concurrent resume must be refused cleanly",
      );
    });

    await test.step("omitting expected_claimed_until on direct recovery and matching offset lease both complete legitimately (#681)", async () => {
      const nowMs = Date.now();
      const utcLease = new Date(nowMs + 120_000).toISOString();
      const offsetLease = utcLease.replace("Z", "+00:00");
      for (const expectedClaimedUntil of [undefined, offsetLease]) {
        const harness = createCarouselHarness(
          nowMs,
          { container_id: "parent-1", carousel_children: undefined, claimed_until: utcLease },
          { finishParentImmediately: true },
        );
        const res = await handleProcessPostRequest(
          new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body: JSON.stringify({
              post_id: POST,
              resume_platform_post_id: ROW_ID,
              ...(expectedClaimedUntil ? { expected_claimed_until: expectedClaimedUntil } : {}),
            }),
          }),
          { now: () => nowMs },
        );
        const stats = harness.getStats();
        assertEquals(res.status, 200);
        assertEquals(stats.publishedCreationIds, ["parent-1"]);
        assertEquals(harness.getRow().status, "success");
      }
    });

    await test.step("pre-send deadline abort releases only matching publish_attempt_id; replaced marker stays fail-closed (#681)", async () => {
      const realNow = Date.now;
      try {
        // Case 1: matching publish_attempt_id is released cleanly when deadline expires after beforeSend.
        let clockMs = workerImportFloorMs + 80_000;
        Date.now = () => clockMs;
        const lease1 = new Date(clockMs + 120_000).toISOString();
        const harness1 = createCarouselHarness(
          clockMs,
          { container_id: "parent-1", carousel_children: undefined, claimed_until: lease1, custom_keep: "preserve" },
          {
            finishParentImmediately: true,
            onBeforePatch: (attempt) => {
              // Attempt 1 is claimDeferredExecution; attempt 2 is ensureCarouselPublishLease.
              if (attempt === 2) {
                clockMs = workerImportCeilMs + WORKER_LIFETIME_MS - 30_000 - 2_000;
              }
            },
          },
        );
        const res1 = await handleProcessPostRequest(
          new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body: JSON.stringify({ post_id: POST, resume_platform_post_id: ROW_ID, expected_claimed_until: lease1 }),
          }),
          { now: () => clockMs },
        );
        const stats1 = harness1.getStats();
        assertEquals(res1.status, 200);
        assertEquals(stats1.publishedCreationIds, [], "pre-send deadline abort must not call threads_publish");
        assertEquals(stats1.settleCalls, 0);
        const deferredAfterRelease = harness1.getRow().response_data.deferred as Record<string, unknown>;
        assertEquals(harness1.getRow().status, "pending");
        assertEquals("publish_attempt_id" in deferredAfterRelease, false, "matching publish_attempt_id must be released");
        assertEquals(deferredAfterRelease.publish_outcome, undefined);
        assertEquals(deferredAfterRelease.execution_id, null);
        assertEquals(deferredAfterRelease.custom_keep, "preserve");

        // Case 2: if publish_attempt_id was replaced concurrently before releasePublishUnsent runs, fail closed (503).
        clockMs = workerImportFloorMs + 80_000;
        const lease2 = new Date(clockMs + 120_000).toISOString();
        const harness2 = createCarouselHarness(
          clockMs,
          { container_id: "parent-1", carousel_children: undefined, claimed_until: lease2 },
          {
            finishParentImmediately: true,
            onBeforePatch: (attempt) => {
              if (attempt === 2) {
                clockMs = workerImportCeilMs + WORKER_LIFETIME_MS - 30_000 - 2_000;
              }
            },
            onCheckpointRead: (readCount, currentRow) => {
              // Read 4 is inside releasePublishUnsent (after initial resume read, claim read, and publish lease read).
              if (readCount >= 4) {
                const mutated = structuredClone(currentRow);
                (mutated.response_data.deferred as Record<string, unknown>).publish_attempt_id = "other-worker-attempt";
                harness2.setRow(mutated);
                return Response.json(mutated);
              }
              return null;
            },
          },
        );
        const res2 = await handleProcessPostRequest(
          new Request(`${ORIGIN}/functions/v1/process-post`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
            body: JSON.stringify({ post_id: POST, resume_platform_post_id: ROW_ID, expected_claimed_until: lease2 }),
          }),
          { now: () => clockMs },
        );
        const stats2 = harness2.getStats();
        assertEquals(res2.status, 503, "replaced publish_attempt_id must stay fail-closed with 503");
        assertEquals(stats2.publishedCreationIds, []);
        assertEquals(stats2.settleCalls, 0);
        assertEquals(
          (harness2.getRow().response_data.deferred as Record<string, unknown>).publish_attempt_id,
          "other-worker-attempt",
        );
      } finally {
        Date.now = realNow;
      }
    });

    await test.step("unanswered threads_publish marks publish_outcome=uncertain and refuses blind retries (#681)", async () => {
      let nowMs = Date.now();
      const lease1 = new Date(nowMs + 120_000).toISOString();
      const harness = createCarouselHarness(
        nowMs,
        { container_id: "parent-1", carousel_children: undefined, claimed_until: lease1 },
        {
          finishParentImmediately: true,
          onPublish: () => Promise.reject(new Error("socket hang up")),
        },
      );
      const res1 = await handleProcessPostRequest(
        new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body: JSON.stringify({ post_id: POST, resume_platform_post_id: ROW_ID, expected_claimed_until: lease1 }),
        }),
        { now: () => nowMs },
      );
      assertEquals(res1.status, 200);
      assertEquals(harness.getStats().publishedCreationIds, ["parent-1"]);
      assertEquals(harness.getStats().settleCalls, 0);
      const deferredAfterUnknown = harness.getRow().response_data.deferred as Record<string, unknown>;
      assertEquals(harness.getRow().status, "pending");
      assertEquals(deferredAfterUnknown.publish_outcome, "uncertain");
      assertEquals(typeof deferredAfterUnknown.publish_attempt_id, "string");
      assertEquals(deferredAfterUnknown.execution_id, null);
      assertEquals(deferredAfterUnknown.claimed_until, null);

      // Next reconciler pass with FINISHED status must refuse to call threads_publish again.
      nowMs += 60_001;
      const lease2 = new Date(nowMs + 120_000).toISOString();
      const row2 = structuredClone(harness.getRow());
      (row2.response_data.deferred as Record<string, unknown>).claimed_until = lease2;
      harness.setRow(row2);
      const res2 = await handleProcessPostRequest(
        new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body: JSON.stringify({ post_id: POST, resume_platform_post_id: ROW_ID, expected_claimed_until: lease2 }),
        }),
        { now: () => nowMs },
      );
      assertEquals(res2.status, 200);
      assertEquals(harness.getStats().publishedCreationIds, ["parent-1"], "must not resend after uncertain publish");

      // Past give_up_at settles failed with manual reconciliation message and preserves publish_outcome=uncertain.
      // Keep nowMs within the worker lifetime (adjust give_up_at into the past) so worker admission accepts the resume.
      const lease3 = new Date(nowMs + 120_000).toISOString();
      const row3 = structuredClone(harness.getRow());
      (row3.response_data.deferred as Record<string, unknown>).claimed_until = lease3;
      (row3.response_data.deferred as Record<string, unknown>).give_up_at = new Date(nowMs - 1_000).toISOString();
      harness.setRow(row3);
      const res3 = await handleProcessPostRequest(
        new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body: JSON.stringify({ post_id: POST, resume_platform_post_id: ROW_ID, expected_claimed_until: lease3 }),
        }),
        { now: () => nowMs },
      );
      assertEquals(res3.status, 200);
      assertEquals(harness.getRow().status, "failed");
      assertEquals((harness.getRow().response_data.deferred as Record<string, unknown>).publish_outcome, "uncertain");

      // Subsequent direct blind retry on the post must be refused with 409 without calling Meta.
      // The row is open, so the claim takes it and the publisher refuses the
      // retry of a post whose publish outcome is uncertain.
      harness.setPostStatus("pending");
      const res4 = await handleProcessPostRequest(
        new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body: JSON.stringify({ post_id: POST }),
        }),
        { now: () => nowMs },
      );
      assertEquals(res4.status, 409);
      assertEquals(harness.getStats().publishedCreationIds, ["parent-1"]);
      assert(
        harness.getStats().systemLogs.some((l) => (l.metadata as Record<string, unknown>)?.event === "threads_uncertain_retry_refused"),
        "blind retry after uncertain carousel publish must be refused and logged",
      );
    });

    await test.step("two resumes that share one lease publish the container only once (#681)", async () => {
      const nowMs = Date.now();
      const harness = createCarouselHarness(
        nowMs,
        { container_id: "parent-1", carousel_children: undefined },
        { finishParentImmediately: true },
      );
      const lease = new Date(nowMs + 120_000).toISOString();
      const body = JSON.stringify({
        post_id: POST,
        resume_platform_post_id: ROW_ID,
        expected_claimed_until: lease,
      });
      const first = await handleProcessPostRequest(
        new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body,
        }),
        { now: () => nowMs },
      );
      assertEquals(first.status, 200);
      assertEquals(harness.getStats().publishedCreationIds, ["parent-1"]);

      const second = await handleProcessPostRequest(
        new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body,
        }),
        { now: () => nowMs },
      );
      const stats = harness.getStats();
      assertEquals(second.status, 200);
      assertEquals(stats.publishedCreationIds, ["parent-1"], "the container must be published exactly once");
      assertEquals(stats.settleCalls, 1, "the row must be settled exactly once");
    });

    await test.step("a resume whose row another execution owns waits instead of publishing (#681)", async () => {
      const nowMs = Date.now();
      const harness = createCarouselHarness(
        nowMs,
        {
          container_id: "parent-1",
          carousel_children: undefined,
          execution_id: "other-execution",
          execution_claimed_until: new Date(nowMs + 120_000).toISOString(),
        },
        { finishParentImmediately: true },
      );
      const res = await handleProcessPostRequest(
        new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SVC}` },
          body: JSON.stringify({
            post_id: POST,
            resume_platform_post_id: ROW_ID,
            expected_claimed_until: new Date(nowMs + 120_000).toISOString(),
          }),
        }),
        { now: () => nowMs },
      );
      const stats = harness.getStats();
      assertEquals(res.status, 200);
      assertEquals(stats.publishedCreationIds, [], "another execution owns this lease, so this run publishes nothing");
      assertEquals(stats.settleCalls, 0);
      assert(
        stats.systemLogs.some((l) => (l.metadata as Record<string, unknown>)?.event === "threads_carousel_execution_refused"),
        "a refused execution claim must be audited",
      );
    });
  } finally {
    globalThis.fetch = previousFetch;
    Deno.serve = previousServe;
    for (const [k, v] of envSnapshot) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});
