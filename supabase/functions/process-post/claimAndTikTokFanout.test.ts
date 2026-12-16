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

Deno.test("process-post enrolls full fanout before settling allowlist-dropped TikTok targets and preserves guard-off expectations", async () => {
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

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.hostname === "graph.facebook.com") {
      providerCalls++;
      events.push("provider:facebook");
      return Response.json({ id: "fb-post-99" });
    }

    assertEquals(url.origin, ORIGIN, `Unexpected fetch origin ${url.origin}`);
    const table = url.pathname.replace("/rest/v1/", "");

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
      cand.ready = scoped.length === closedExactIds.length && enrolledTargets.every((tid) =>
        scoped.some((r) => r.social_account_id === tid)
      );
      if (cand.ready) post.status = finalStatus;
      return Response.json({ closed: cand.ready, ready: cand.ready, status: post.status, authorized_platform_post_ids: closedExactIds });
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
  } finally {
    globalThis.fetch = previousFetch;
    Deno.serve = previousServe;
    for (const [key, previous] of environment) {
      if (previous === undefined) Deno.env.delete(key);
      else Deno.env.set(key, previous);
    }
  }
});
