import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

const ORIGIN = "https://claim-tiktok-fanout-fixture.invalid";
const OWNER = "f1000000-0000-4000-8000-000000000041";
const FB_ACCOUNT = "f2000000-0000-4000-8000-000000000041";
const TT_ALLOWED = "f2000000-0000-4000-8000-000000000042";
const TT_DROPPED = "f2000000-0000-4000-8000-000000000043";
const POST = "f3000000-0000-4000-8000-000000000041";
const SERVICE = "fixture-service-claim-fanout";

type Handler = (request: Request) => Response | Promise<Response>;

interface StoredPost {
  id: string;
  user_id: string;
  caption: string;
  status: string;
  platforms: string[];
  created_at: string;
  media_file_ids: string[];
  scheduled_at: string | null;
  publish_requested_at: string | null;
  retry_request_at: string | null;
  processing_started_at: string | null;
  reservation_at: string | null;
  tiktok_reserved_account_ids: string[] | null;
  metadata: Record<string, unknown>;
}

Deno.test("process-post honors TikTok allowlists, durable attempts and fan-out closure", async (test) => {
  const previousFetch = globalThis.fetch;
  const previousServe = Deno.serve;
  const environment = new Map(
    ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY"].map((k) => [k, Deno.env.get(k)]),
  );
  Deno.env.set("SUPABASE_URL", ORIGIN);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE);
  Deno.env.set("SUPABASE_ANON_KEY", "fixture-anon");

  let handler: Handler | undefined;
  let events: string[] = [];
  let providerCalls = 0;
  let enrolledTargets: string[] = [];
  let closedExactIds: string[] = [];
  let logs: Array<Record<string, unknown>> = [];
  let patchOps: Array<{ body: Record<string, unknown>; params: Record<string, string> }> = [];
  let rows: Array<Record<string, unknown>> = [];
  let rpcClaimCalls = 0;
  let concurrentUnscheduleInClaim = false;

  function makePost(overrides: Partial<StoredPost> = {}): StoredPost {
    return {
      id: POST,
      user_id: OWNER,
      caption: "Mixed Facebook + TikTok post",
      status: "scheduled",
      platforms: ["facebook", "tiktok"],
      created_at: "2026-12-09T10:00:00.000000+00:00",
      media_file_ids: [],
      scheduled_at: "2026-12-09T12:00:00.000000+00:00",
      publish_requested_at: null,
      retry_request_at: null,
      processing_started_at: null,
      reservation_at: "2026-12-09T12:00:00.000000+00:00",
      tiktok_reserved_account_ids: [TT_ALLOWED],
      metadata: { selected_account_ids: [FB_ACCOUNT, TT_DROPPED] },
      ...overrides,
    };
  }

  let post: StoredPost = makePost();

  function resetPost(overrides: Partial<StoredPost> = {}) {
    events = [];
    providerCalls = 0;
    enrolledTargets = [];
    closedExactIds = [];
    logs = [];
    patchOps = [];
    rows = [];
    rpcClaimCalls = 0;
    concurrentUnscheduleInClaim = false;
    post = makePost(overrides);
  }

  const attemptId = "c2000000-0000-4000-8000-000000000041";
  type VideoScenario = "refused" | "readFailed" | "lostPut" | "lostAck" | "lostBoth" | "unknown" | "confirmedDuringRestore" | "success" | "failed";
  let videoScenario: VideoScenario | undefined;

  async function registerAttempt(request: Request) {
    const input = await request.json();
    if (input.p_social_account_id !== TT_ALLOWED || input.p_post_id !== POST ||
      input.p_expected_processing_started_at !== post.processing_started_at ||
      input.p_expected_account_platform_user_id !== "tt-allowed" || input.p_publish_id !== "publish-fixture") {
      return Response.json({ recorded: false, reason: "attempt_changed" });
    }
    events.push("register");
    if (videoScenario === "refused") return Response.json({ recorded: false, reason: "account_binding_changed" });
    if (videoScenario === "unknown") throw new TypeError("registration unavailable");
    if (rows.length) {
      if (videoScenario === "lostBoth") throw new TypeError("replay lost");
      return Response.json({ recorded: false, reason: "replay", platform_post_id: attemptId, status: "pending" });
    }
    rows.push({
      id: attemptId, post_id: POST, social_account_id: TT_ALLOWED, platform: "tiktok", status: "pending",
      response_data: { ...input.p_response_data, tiktok_publish_id: "publish-fixture", tiktok_attempt: {} },
    });
    if (videoScenario === "lostAck" || videoScenario === "lostBoth") throw new TypeError("response lost after commit");
    return Response.json({ recorded: true, platform_post_id: attemptId });
  }

  async function videoRequest(url: URL, request: Request) {
    const { method } = request;
    if (url.hostname === "media-fixture.invalid") {
      return new Response(new Uint8Array(10000), { headers: { "content-type": "video/mp4", "content-length": "10000" } });
    }
    if (url.hostname === "upload.invalid") {
      events.push(method);
      if (videoScenario === "lostPut") throw new TypeError("final upload response lost");
      return new Response(null, { status: 201 });
    }
    if (url.pathname.endsWith("/creator_info/query/")) {
      return Response.json({ error: { code: "ok" }, data: {
        privacy_level_options: ["SELF_ONLY", "PUBLIC_TO_EVERYONE"], creator_username: "fixture", creator_nickname: "Fixture",
        max_video_post_duration_sec: 600, comment_disabled: false, duet_disabled: false, stitch_disabled: false,
      } });
    }
    if (url.pathname.endsWith("/video/init/")) {
      const { post_info } = await request.json();
      if (post_info.privacy_level !== post.metadata.tiktok_privacy_level) {
        throw new Error("Unexpected TikTok visibility");
      }
      events.push("init");
      return Response.json({ error: { code: "ok" }, data: {
        publish_id: "publish-fixture", upload_url: "https://upload.invalid/video",
      } });
    }
    if (url.pathname.endsWith("/status/fetch/")) {
      events.push("poll");
      if (videoScenario === "success" || videoScenario === "failed") {
        const data = videoScenario === "success" ? { status: "PUBLISH_COMPLETE" } : { status: "FAILED", fail_reason: "media_check_failed" };
        return Response.json({ error: { code: "ok" }, data });
      }
      return Response.json({ error: { code: "internal_error" } });
    }
    throw new Error(`Unexpected video request: ${method} ${url.pathname}`);
  }

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (videoScenario && url.origin !== ORIGIN) return videoRequest(url, request);
    if (url.hostname === "graph.facebook.com") {
      providerCalls++;
      events.push("provider:facebook");
      return Response.json({ id: "fb-post-99" });
    }

    assertEquals(url.origin, ORIGIN, `Unexpected fetch origin ${url.origin}`);
    const table = url.pathname.replace("/rest/v1/", "");

    if (videoScenario) {
      if (table === "social_accounts") {
        return Response.json([{
          id: TT_ALLOWED, user_id: OWNER, platform: "tiktok", platform_user_id: "tt-allowed",
          platform_username: "fixture", access_token: "fixture-token", is_active: true,
          auth_provider: "native", account_metadata: {},
        }]);
      }
      if (table === "media_files") {
        return Response.json([{
          id: post.media_file_ids[0], user_id: OWNER, file_type: "video", storage_bucket: "openinary",
          file_path: "https://media-fixture.invalid/test.mp4", mime_type: "video/mp4",
        }]);
      }
      if (table === "media_file_providers" || table === "tiktok_webhook_events") return Response.json([]);
      if (table === "app_settings" && url.searchParams.get("key") === "eq.cdn_storage") {
        return Response.json({ value: { read_preference: "openinary", openinary: { serverUrl: "https://media-fixture.invalid" } } });
      }
      if (table === "rpc/record_tiktok_publish_attempt") return registerAttempt(request);
      if (table === "rpc/settle_tiktok_publish_attempt") {
        const payload = await request.json();
        events.push(`settle:${payload.p_status}`);
        if (payload.p_platform_post_id !== attemptId || payload.p_social_account_id !== TT_ALLOWED ||
          payload.p_publish_id !== "publish-fixture") {
          return Response.json({ settled: false, reason: "attempt_changed" });
        }
        rows[0].status = payload.p_status;
        rows[0].error_message = payload.p_error_message;
        return Response.json({ settled: true, status: payload.p_status });
      }
      if (table === "rpc/reserve_tiktok_status_query") return Response.json(!events.includes("poll"));
      if (table === "rpc/restore_legacy_pending_post") {
        events.push("restore");
        // Model the webhook committing after the first close and before restore returns.
        if (videoScenario === "confirmedDuringRestore") rows[0].status = "success";
        return Response.json({ restored: true, already_processing: true });
      }
    }

    if (table === "rpc/claim_post_processing") {
      rpcClaimCalls++;
      events.push("rpc:claim_post_processing");
      if (concurrentUnscheduleInClaim) {
        // Simulates a concurrent unschedule right before claim_post_processing
        // locks the row while `public_guard: false` falls through to CLAIMED.
        post.scheduled_at = null;
        post.status = "pending";
      }
      if (!["pending", "scheduled"].includes(post.status)) {
        return Response.json({ status: "refused", reason: "not_claimable" });
      }
      post.status = "processing";
      post.processing_started_at = "2026-12-09T12:00:01.123456+00:00";
      return Response.json({
        status: "claimed",
        user_id: post.user_id,
        platforms: post.platforms,
        metadata: post.metadata,
        scheduled_at: post.scheduled_at,
        publish_requested_at: post.publish_requested_at,
        retry_request_at: post.retry_request_at,
        processing_started_at: post.processing_started_at,
        reservation_at: post.reservation_at,
        tiktok_reserved_account_ids: post.tiktok_reserved_account_ids,
        tiktok_allowlist_enforced: true,
      });
    }

    if (table === "posts") {
      if (request.method === "PATCH") {
        const body = await request.json() as Record<string, unknown>;
        const params = Object.fromEntries(url.searchParams.entries());
        patchOps.push({ body, params });
        events.push(`posts:patch:${String(body.status ?? "metadata")}`);
        const idOk = !params.id || params.id === `eq.${post.id}`;
        const statusOk = !params.status || params.status === `eq.${post.status}`;
        const fenceOk = !params.processing_started_at ||
          params.processing_started_at === `eq.${post.processing_started_at}`;
        if (idOk && statusOk && fenceOk) {
          Object.assign(post, body);
          return Response.json([{ id: post.id }]);
        }
        return Response.json([]);
      }
      if (url.searchParams.get("select") === "metadata,processing_started_at") {
        return Response.json({ metadata: post.metadata, processing_started_at: post.processing_started_at });
      }
      return Response.json(post);
    }

    if (table === "social_accounts") {
      return Response.json([
        {
          id: FB_ACCOUNT,
          user_id: OWNER,
          platform: "facebook",
          platform_user_id: "fb-page-41",
          platform_username: "fb_page_41",
          access_token: "fb-token-41",
          is_active: true,
          auth_provider: "native",
          account_metadata: { type: "page" },
        },
        {
          id: TT_DROPPED,
          user_id: OWNER,
          platform: "tiktok",
          platform_user_id: "tt-user-43",
          platform_username: "tt_dropped_43",
          access_token: "tt-token-43",
          is_active: true,
          auth_provider: "native",
          account_metadata: {},
        },
      ]);
    }

    if (table === "platform_posts") {
      if (request.method === "GET") {
        if (videoScenario === "readFailed" && url.searchParams.get("select") === "id,status,response_data") {
          events.push("attemptReadTimeout");
          return Response.json({ code: "57014", message: "statement timeout" }, { status: 500 });
        }
        const statusFilter = url.searchParams.get("status")?.replace(/^eq\./, "");
        return Response.json(statusFilter ? rows.filter((r) => r.status === statusFilter) : rows);
      }
      return Response.json([]);
    }

    if (table === "rpc/enroll_post_notification_recovery") {
      const payload = await request.json() as Record<string, unknown>;
      events.push(`rpc:enroll:${post.status}`);
      if (post.status !== "processing") {
        return Response.json({ enrolled: false, error: "stale_attempt_or_not_processing", current_status: post.status });
      }
      enrolledTargets = [...(payload.p_target_account_ids as string[] ?? [])];
      const candidateId = "c1000000-0000-4000-8000-000000000041";
      post.metadata = {
        ...post.metadata,
        attempt_started_at: payload.p_expected_processing_started_at,
        attempt_target_account_ids: enrolledTargets,
        legacy_notification_candidate: {
          candidate_id: candidateId,
          attempt_started_at: payload.p_expected_processing_started_at,
          ready: false,
          fanout_closed: false,
          requires_image_fanout_closure: false,
        },
      };
      return Response.json({ enrolled: true, candidate_id: candidateId, requires_image_fanout_closure: false });
    }

    if (table === "rpc/partner_settle_platform_post") {
      const payload = await request.json() as Record<string, unknown>;
      const rowId = `pp-${rows.length + 1}`;
      rows.push({
        id: rowId,
        post_id: payload.p_post_id,
        social_account_id: payload.p_social_account_id,
        platform: payload.p_platform,
        status: payload.p_status,
        error_message: payload.p_error_message ?? null,
      });
      events.push(`rpc:settle:${String(payload.p_platform)}:${String(payload.p_status)}`);
      // Mirror SQL partner_settle_platform_post_legacy premature rollup when
      // called before enroll_post_notification_recovery sets legacy_notification_candidate.
      if (!post.metadata.legacy_notification_candidate) {
        const anySuccess = rows.some((r) => r.status === "success");
        post.status = anySuccess ? "completed" : "failed";
      }
      return Response.json({ platform_post_id: rowId, settled: true });
    }

    if (table === "rpc/close_post_fanout") {
      const payload = await request.json() as Record<string, unknown>;
      closedExactIds = [...(payload.p_exact_platform_post_ids as string[] ?? [])];
      events.push("rpc:close_post_fanout");
      const cand = (post.metadata.legacy_notification_candidate ?? {}) as Record<string, unknown>;
      cand.fanout_closed = true;
      cand.exact_platform_post_ids = closedExactIds;
      cand.authorized_platform_post_ids = closedExactIds;
      const scoped = rows.filter((r) => closedExactIds.includes(String(r.id)));
      const finalStatus = scoped.some((r) => r.status === "success") ? "completed" : "failed";
      const pending = scoped.some((r) => r.status === "pending");
      cand.ready = !pending && scoped.length === closedExactIds.length && enrolledTargets.every((tid) =>
        scoped.some((r) => r.social_account_id === tid)
      );
      if (cand.ready) post.status = finalStatus;
      return Response.json({ closed: cand.ready || pending, ready: cand.ready, status: post.status, authorized_platform_post_ids: closedExactIds });
    }

    if (table === "rpc/tiktok_detached_results") return Response.json([]);
    if (table === "rpc/claim_legacy_notification_snapshot") {
      events.push("rpc:claim_legacy_notification_snapshot");
      return Response.json({ claimed: true, detached_results: [], status: post.status, authorized_platform_post_ids: closedExactIds });
    }

    if (table === "system_logs") {
      logs.push(await request.json() as Record<string, unknown>);
      return new Response(null, { status: 201 });
    }
    if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC", email_notifications_enabled: false });
    if (["user_rate_limits", "user_subscriptions", "tier_rate_limits", "rate_limit_settings"].includes(table)) {
      return Response.json([]);
    }
    if (table === "app_settings") return Response.json(null);
    if (table === "api_logs") {
      return request.method === "HEAD"
        ? new Response(null, { headers: { "content-range": "*/0" } })
        : new Response(null, { status: 201 });
    }
    throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
  };

  try {
    Deno.serve = ((registered: Handler) => {
      handler = registered;
      return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
    }) as typeof Deno.serve;
    await import("./index.ts?claim-tiktok-fanout-test");
    Deno.serve = previousServe;
    assert(handler);

    // Scenario 1: Mixed Facebook + allowlist-dropped TikTok post.
    // Enrollment MUST occur while parent is `processing` BEFORE any settlement,
    // cover BOTH FB_ACCOUNT and TT_DROPPED, publish Facebook, settle TikTok
    // afterward, and pass both row IDs to close_post_fanout.
    resetPost();
    const fanoutRes = await handler(
      new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE}` },
        body: JSON.stringify({
          post_id: POST,
          expected_scheduled_at: "2026-12-09T12:00:00Z",
        }),
      }),
    );
    assertEquals(fanoutRes.status, 200, await fanoutRes.clone().text());
    assertEquals(providerCalls, 1);
    assertEquals(enrolledTargets, [FB_ACCOUNT, TT_DROPPED]);
    assertEquals(events.indexOf("rpc:enroll:processing") > -1, true);
    assertEquals(events.indexOf("rpc:enroll:processing") < events.indexOf("rpc:settle:facebook:success"), true);
    assertEquals(events.indexOf("rpc:settle:facebook:success") < events.indexOf("rpc:settle:tiktok:failed"), true);
    assertEquals(events.indexOf("rpc:settle:tiktok:failed") < events.indexOf("rpc:close_post_fanout"), true);
    assertEquals(closedExactIds, ["pp-1", "pp-2"]);
    assertEquals(post.status, "completed");

    // Scenario 2A: Pre-claim guard-off check catches a post moved to next week
    // without calling claim_post_processing or publishing.
    resetPost({ scheduled_at: "2026-12-16T12:00:00+00:00", status: "scheduled" });
    const preClaimStaleRes = await handler(
      new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE}` },
        body: JSON.stringify({
          post_id: POST,
          expected_scheduled_at: "2026-12-09T12:00:00Z",
        }),
      }),
    );
    assertEquals(preClaimStaleRes.status, 409);
    assertEquals(rpcClaimCalls, 0);
    assertEquals(providerCalls, 0);
    assertEquals(post.status, "scheduled");
    assertEquals(
      logs.some((entry) =>
        (entry.metadata as Record<string, unknown> | undefined)?.event === "claim_declined" &&
        (entry.metadata as Record<string, unknown> | undefined)?.reason === "schedule_mismatch"
      ),
      true,
    );

    // Scenario 2B: Concurrent unschedule during claim_post_processing while
    // `public_guard: false` falls through to `claimed` -> post-claim snapshot
    // mismatch triggers fenced restore to `pending` and returns 409 without dispatch.
    resetPost({ scheduled_at: "2026-12-09T12:00:00+00:00", status: "scheduled" });
    concurrentUnscheduleInClaim = true;
    const raceStaleRes = await handler(
      new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE}` },
        body: JSON.stringify({
          post_id: POST,
          expected_scheduled_at: "2026-12-09T12:00:00Z",
        }),
      }),
    );
    assertEquals(raceStaleRes.status, 409);
    assertEquals(rpcClaimCalls, 1);
    assertEquals(providerCalls, 0);
    assertEquals(post.status, "pending");
    assertEquals(
      patchOps.some((op) =>
        op.body.status === "pending" &&
        op.params.status === "eq.processing" &&
        op.params.processing_started_at === "eq.2026-12-09T12:00:01.123456+00:00"
      ),
      true,
    );

    const invoke = handler;
    async function publishVideo(scenario: VideoScenario, interactive = false) {
      videoScenario = scenario;
      resetPost({
        ...(interactive ? { status: "pending", scheduled_at: null } : {}),
        platforms: ["tiktok"],
        media_file_ids: ["d1000000-0000-4000-8000-000000000001"],
        metadata: {
          selected_account_ids: [TT_ALLOWED],
          tiktok_privacy_level: scenario === "success" ? "PUBLIC_TO_EVERYONE" : "SELF_ONLY",
        },
      });
      return invoke(new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE}` },
        body: JSON.stringify(interactive ? { post_id: POST } : { post_id: POST, expected_scheduled_at: "2026-12-09T12:00:00Z" }),
      }));
    }

    await test.step("a reused worker refuses scheduled work but uploads and polls an interactive TikTok request", async () => {
      const realNow = Date.now;
      try {
        Date.now = () => realNow() + 180_000;
        const scheduled = await publishVideo("success");
        assertEquals(scheduled.status, 503);
        assertEquals(rpcClaimCalls, 0);
        assertEquals(rows, []);
        const interactive = await publishVideo("success", true);
        assertEquals(interactive.status, 200);
        assertEquals(events.filter((e) => ["register", "PUT", "poll", "settle:success"].includes(e)),
          ["register", "PUT", "poll", "settle:success"]);
        assertEquals((await interactive.json()).status, "completed");
        assertEquals(rows.map((row) => row.status), ["success"]);
      } finally {
        Date.now = realNow;
      }
    });

    for (const outcome of ["success", "failed"] as const) {
      await test.step(`TikTok ${outcome} settles only the registered row`, async () => {
        const response = await publishVideo(outcome);
        const body = await response.json();
        assertEquals(response.status, 200);
        assertEquals(events.filter((event) => ["init", "register", "PUT", "poll"].includes(event) || event.startsWith("settle:")),
          ["init", "register", "PUT", "poll", `settle:${outcome}`]);
        assertEquals(rows.map((r) => [r.id, r.status]), [[attemptId, outcome]]);
        assertEquals(closedExactIds, [attemptId]);
        assertEquals(post.status, outcome === "success" ? "completed" : "failed");
        assertEquals(body.status, post.status);
        assertEquals(body.hasFailed, outcome === "failed");
        assertEquals(body.platform_results[0].status, outcome);
      });
    }

    await test.step("a changed TikTok account leaves the original attempt for reconciliation", async () => {
      const response = await publishVideo("refused");
      assertEquals(response.status, 503);
      assert(!(await response.text()).includes("TIKTOK_ATTEMPT_REFUSED"));
      assert(events.includes("register"));
      assert(!events.includes("PUT"));
      assert(!events.includes("rpc:claim_legacy_notification_snapshot"));
      assertEquals(rows, []);
      assertEquals(post.status, "processing");
      assert(logs.some((log) => (log.metadata as Record<string, unknown>)?.event === "tiktok_attempt_refused"));
    });

    await test.step("an unreadable attempt never creates a new result or a failure notice", async () => {
      const response = await publishVideo("readFailed");
      assert(events.includes("attemptReadTimeout"));
      assert(logs.some((log) => (log.metadata as Record<string, unknown>)?.event === "tiktok_attempt_read_failed"));
      assert(!events.includes("init"));
      assert(!events.includes("PUT"));
      assertEquals(rows, []);
      assert(!events.includes("rpc:claim_legacy_notification_snapshot"));
      assertEquals(post.status, "processing");
      assertEquals(response.status, 503);
    });

    await test.step("a lost final PUT response leaves one pending attempt for reconciliation", async () => {
      const response = await publishVideo("lostPut");
      const body = await response.json();
      assertEquals(response.status, 200);
      assertEquals(events.filter((event) => ["init", "register", "PUT"].includes(event)), ["init", "register", "PUT"]);
      assertEquals(rows.map((r) => [r.id, r.status]), [[attemptId, "pending"]]);
      assertEquals(closedExactIds, [attemptId]);
      assertEquals(post.status, "processing");
      assertEquals(body.hasFailed, false);
      assertEquals(body.platform_results[0].status, "pending");
      assert(!events.includes("rpc:claim_legacy_notification_snapshot"));
    });

    await test.step("a lost registration acknowledgement never authorizes an upload on replay", async () => {
      const response = await publishVideo("lostAck");
      assertEquals(response.status, 200);
      assertEquals((await response.json()).hasFailed, true);
      assertEquals(events.filter((event) => ["init", "register", "PUT", "poll", "settle:failed"].includes(event)),
        ["init", "register", "register", "settle:failed"]);
      assertEquals(rows.map((r) => r.status), ["failed"]);
      assertEquals(closedExactIds, [attemptId]);
      assertEquals(post.status, "failed");
    });

    await test.step("a matching registration read proves non-dispatch after both answers are lost", async () => {
      const response = await publishVideo("lostBoth");
      assertEquals(response.status, 200);
      assertEquals((await response.json()).hasFailed, true);
      assertEquals(events.filter((event) => ["register", "PUT", "poll", "settle:failed"].includes(event)),
        ["register", "register", "settle:failed"]);
      assertEquals(closedExactIds, [attemptId]);
      assertEquals(rows.map((r) => r.status), ["failed"]);
    });

    await test.step("two missing registration responses cannot report a failed publication", async () => {
      const response = await publishVideo("unknown");
      const body = await response.json();
      assertEquals(events.filter((event) => ["init", "register", "PUT", "poll"].includes(event)),
        ["init", "register", "register"]);
      assertEquals(rows, []);
      assertEquals(post.status, "processing");
      assert(!events.includes("rpc:claim_legacy_notification_snapshot"));
      assertEquals(response.status, 503);
      assert(String(body.error).includes("reconciliation"));
      assert(body.hasFailed !== true);
    });

    await test.step("confirmation during restore closes the same TikTok target without another upload", async () => {
      const response = await publishVideo("confirmedDuringRestore");
      assertEquals(response.status, 200);
      assertEquals(events.filter((event) => ["init", "register", "PUT", "poll"].includes(event)),
        ["init", "register", "PUT", "poll"]);
      assertEquals(rows.map((r) => r.status), ["success"]);
      assertEquals(closedExactIds, [attemptId]);
      assertEquals(post.status, "completed");
      const body = await response.json();
      assertEquals(body.status, "completed");
      assertEquals(body.hasSuccess, true);
      assertEquals(body.hasFailed, false);
      assertEquals(body.platform_results.map((r: { status: string }) => r.status), ["success"]);
    });
  } finally {
    globalThis.fetch = previousFetch;
    Deno.serve = previousServe;
    for (const [key, previous] of environment) {
      if (previous === undefined) Deno.env.delete(key);
      else Deno.env.set(key, previous);
    }
  }
});
