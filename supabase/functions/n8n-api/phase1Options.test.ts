import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

const ORIGIN = "https://phase1-fixture.invalid";
const OWNER = "f1000000-0000-4000-8000-000000000001";
const OTHER_OWNER = "f1000000-0000-4000-8000-000000000002";
const POST_ID = "f3000000-0000-4000-8000-000000000001";
const MEDIA_ID = "f4000000-0000-4000-8000-000000000001";
const VIDEO_MEDIA_ID = "f4000000-0000-4000-8000-000000000002";
const SERVICE_KEY = "fixture-service-role";
const FIXTURE_CALLER = "postora-fixture-not-real";

const ACCOUNTS: Record<string, {
  id: string;
  user_id: string;
  platform: string;
  platform_user_id: string;
  platform_username: string;
  access_token: string;
  refresh_token?: string;
  token_expires_at?: string;
  is_active: boolean;
  auth_provider: string;
  account_metadata: Record<string, unknown>;
}> = {
  tiktok: {
    id: "f2000000-0000-4000-8000-000000000001",
    user_id: OWNER,
    platform: "tiktok",
    platform_user_id: "tt-user-1",
    platform_username: "tiktok_creator",
    access_token: "test-not-real-tt",
    is_active: true,
    auth_provider: "native",
    account_metadata: { tiktok_username: "tiktok_creator" },
  },
  reddit: {
    id: "f2000000-0000-4000-8000-000000000002",
    user_id: OWNER,
    platform: "reddit",
    platform_user_id: "rd-user-1",
    platform_username: "reddit_poster",
    access_token: "test-not-real-rd",
    is_active: true,
    auth_provider: "native",
    account_metadata: {},
  },
  instagram: {
    id: "f2000000-0000-4000-8000-000000000003",
    user_id: OWNER,
    platform: "instagram",
    platform_user_id: "ig-user-1",
    platform_username: "ig_poster",
    access_token: "test-not-real-ig",
    is_active: true,
    auth_provider: "native",
    account_metadata: {},
  },
  linkedin: {
    id: "f2000000-0000-4000-8000-000000000004",
    user_id: OWNER,
    platform: "linkedin",
    platform_user_id: "li-user-1",
    platform_username: "li_poster",
    access_token: "test-not-real-li",
    is_active: true,
    auth_provider: "native",
    account_metadata: {},
  },
  facebook: {
    id: "f2000000-0000-4000-8000-000000000005",
    user_id: OWNER,
    platform: "facebook",
    platform_user_id: "fb-page-1",
    platform_username: "fb_page",
    access_token: "test-not-real-fb",
    is_active: true,
    auth_provider: "native",
    account_metadata: { type: "page" },
  },
  pinterest: {
    id: "f2000000-0000-4000-8000-000000000006",
    user_id: OWNER,
    platform: "pinterest",
    platform_user_id: "pin-user-1",
    platform_username: "pin_poster",
    access_token: "test-not-real-pin",
    is_active: true,
    auth_provider: "native",
    account_metadata: {},
  },
  youtube: {
    id: "f2000000-0000-4000-8000-000000000007",
    user_id: OWNER,
    platform: "youtube",
    platform_user_id: "UCfixturechannel123",
    platform_username: "yt_poster",
    access_token: "test-not-real-yt",
    refresh_token: "test-yt-refresh",
    token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
    is_active: true,
    auth_provider: "native",
    account_metadata: {},
  },
  foreign: {
    id: "f2000000-0000-4000-8000-000000000099",
    user_id: OTHER_OWNER,
    platform: "facebook",
    platform_user_id: "fb-foreign",
    platform_username: "foreign_page",
    access_token: "test-not-real-foreign",
    is_active: true,
    auth_provider: "native",
    account_metadata: { type: "page" },
  },
};

type Handler = (req: Request) => Response | Promise<Response>;

interface StoredPost {
  id: string;
  user_id: string;
  caption: string;
  platforms: string[];
  media_file_ids: string[];
  scheduled_at: string | null;
  status: string;
  metadata: Record<string, unknown>;
  publish_requested_at?: string | null;
}

/**
 * The claim of the database, as the fixture answers it.
 *
 * The publisher claims the row before it dispatches it: the claim moves the row
 * to `processing` under the lock of the row and answers with the snapshot of
 * the row. The fixture answers from the row it holds, so the publisher sees the
 * post it just created.
 */
function claimedSnapshot(post: StoredPost): Record<string, unknown> {
  return {
    status: "claimed",
    user_id: post.user_id,
    platforms: post.platforms,
    metadata: post.metadata,
    scheduled_at: post.scheduled_at ?? null,
    publish_requested_at: post.publish_requested_at ?? null,
    retry_request_at: null,
    processing_started_at: null,
    reservation_at: null,
    tiktok_reserved_account_ids: null,
    tiktok_allowlist_enforced: false,
  };
}

Deno.test("Phase 1 end-to-end options, metadata persistence, publisher reads, D5, D7, list_posts, and webhook test", async (test) => {
  const prevFetch = globalThis.fetch;
  const prevServe = Deno.serve;
  const prevResolveDns = Deno.resolveDns;
  Deno.resolveDns = ((_query: string, recordType: Deno.RecordType) =>
    Promise.resolve(recordType === "A" ? ["93.184.216.34"] : []) as Promise<never>) as typeof Deno.resolveDns;
  const prevEnv = new Map(
    ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY", "PUBLIC_API_ORIGIN"].map((k) => [k, Deno.env.get(k)]),
  );

  Deno.env.set("SUPABASE_URL", ORIGIN);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE_KEY);
  Deno.env.set("SUPABASE_ANON_KEY", "fixture-anon");
  Deno.env.set("PUBLIC_API_ORIGIN", ORIGIN);

  let apiHandler: Handler | undefined;
  let processPostHandler: Handler | undefined;
  let mcpHandler: Handler | undefined;

  const insertedPosts: StoredPost[] = [];
  let currentPost: StoredPost | null = null;
  let platformRows: Record<string, unknown>[] = [];
  let platformPostsQueriedForAccount = false;
  let lastPostsRange: string | null = null;

  let creatorInfoMode: "all" | "self_only" | "unavailable" | "comment_disabled" | "missing_caps" = "all";
  let tikTokInitBodies: Record<string, unknown>[] = [];
  let redditSubmitBodies: Record<string, string>[] = [];
  let igMediaBodies: Record<string, unknown>[] = [];
  let linkedInUgcBodies: Record<string, unknown>[] = [];
  let fbFeedBodies: Record<string, unknown>[] = [];
  let ytPlaylistCalls: Array<Record<string, unknown>> = [];
  let ytUploadSession: Record<string, unknown> | null = null;
  const defaultPinterestBoards = [
    { id: "board-1", name: "First Board" },
    { id: "board-2", name: "Second Board" },
  ];
  const mockPinterestState = {
    boards: [...defaultPinterestBoards],
    boardRequests: [] as Array<string | null>,
  };
  let webhookReceivedPayloads: Record<string, unknown>[] = [];
  let hugeBodyChunksRead = 0;
  let readerCanceled = false;
  let externalMediaDownloadCount = 0;
  const recordedRefusals: Array<Record<string, unknown>> = [];

  function resetCaptures() {
    tikTokInitBodies = [];
    redditSubmitBodies = [];
    igMediaBodies = [];
    linkedInUgcBodies = [];
    fbFeedBodies = [];
    ytPlaylistCalls = [];
    ytUploadSession = null;
    mockPinterestState.boardRequests = [];
    platformRows = [];
    platformPostsQueriedForAccount = false;
    lastPostsRange = null;
    webhookReceivedPayloads = [];
    hugeBodyChunksRead = 0;
    readerCanceled = false;
    externalMediaDownloadCount = 0;
  }

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    // ---- Provider APIs ----
    if (url.hostname === "open.tiktokapis.com") {
      if (url.pathname.endsWith("/creator_info/query/")) {
        if (creatorInfoMode === "unavailable") {
          throw new Error("Simulated TikTok timeout");
        }
        return Response.json({
          data: creatorInfoMode === "missing_caps"
            ? {
              creator_username: "tiktok_creator",
              creator_nickname: "TikTok Creator",
              privacy_level_options: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"],
              max_video_post_duration_sec: 600,
            }
            : {
              creator_username: "tiktok_creator",
              creator_nickname: "TikTok Creator",
              privacy_level_options: creatorInfoMode === "self_only"
                ? ["SELF_ONLY"]
                : ["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"],
              comment_disabled: creatorInfoMode === "comment_disabled",
              duet_disabled: false,
              stitch_disabled: false,
              max_video_post_duration_sec: 600,
            },
          error: { code: "ok" },
        });
      }
      if (url.pathname.endsWith("/video/init/")) {
        tikTokInitBodies.push(await request.json());
        return Response.json({
          data: { publish_id: "tt-pub-1", upload_url: "https://open.tiktokapis.com/upload/tt-pub-1" },
          error: { code: "ok" },
        });
      }
      if (url.pathname.startsWith("/upload/")) {
        return new Response(null, { status: 200 });
      }
      if (url.pathname.endsWith("/status/fetch/")) {
        return Response.json({
          data: { status: "PUBLISH_COMPLETE", publicaly_available_post_id: ["777888"] },
          error: { code: "ok" },
        });
      }
    }

    if (url.hostname === "oauth.reddit.com" && url.pathname === "/api/submit") {
      const form = new URLSearchParams(await request.text());
      redditSubmitBodies.push(Object.fromEntries(form.entries()));
      return Response.json({
        json: { errors: [], data: { url: "https://reddit.com/r/test/comments/abc", id: "abc", name: "t3_abc" } },
      });
    }

    if (url.hostname === "graph.facebook.com") {
      if (url.pathname.endsWith("/media")) {
        const body = await request.json();
        igMediaBodies.push(body);
        return Response.json({ id: `ig-container-${igMediaBodies.length}` });
      }
      if (url.pathname.endsWith("/media_publish")) {
        return Response.json({ id: "ig-post-1" });
      }
      if (url.searchParams.get("fields")?.includes("is_eligible_for_location_tag")) {
        return Response.json({
          name: "Test Place",
          is_eligible_for_location_tag: true,
          location: { latitude: 30.0, longitude: 31.0 },
        });
      }
      if (url.searchParams.get("fields")?.includes("is_eligible_for_place_tag") || url.searchParams.get("fields")?.includes("checkins")) {
        return Response.json({
          id: "place-fb-1",
          name: "FB Place",
          location: { city: "Cairo" },
          category_list: [{ id: "1", name: "Local Business" }],
        });
      }
      if (url.searchParams.get("fields")?.includes("status_code")) {
        return Response.json({ status_code: "FINISHED" });
      }
      if (url.searchParams.get("fields")?.includes("permalink")) {
        return Response.json({ permalink: "https://www.instagram.com/p/fixture/" });
      }
      if (url.pathname.endsWith("/photos") || url.pathname.endsWith("/feed")) {
        const body = await request.json();
        fbFeedBodies.push(body);
        return Response.json({ id: "fb-post-1", post_id: "fb-page-1_fb-post-1" });
      }
      return Response.json({ id: "fb-ok" });
    }

    if (url.hostname === "api.linkedin.com" && url.pathname.endsWith("/ugcPosts")) {
      linkedInUgcBodies.push(await request.json());
      return Response.json({ id: "urn:li:share:123" }, { status: 201 });
    }

    if (url.hostname === "api.pinterest.com") {
      if (url.pathname === "/v5/boards") {
        const pageSize = Number(url.searchParams.get("page_size") ?? "25");
        const cursor = url.searchParams.get("bookmark");
        mockPinterestState.boardRequests.push(cursor);
        const start = cursor ? Number(cursor) : 0;
        const page = mockPinterestState.boards.slice(start, start + pageSize);
        const nextCursor = start + pageSize < mockPinterestState.boards.length ? String(start + pageSize) : null;
        return Response.json({ items: page, ...(nextCursor ? { bookmark: nextCursor } : {}) });
      }
      if (url.pathname === "/v5/pins") {
        const body = await request.json();
        return Response.json({ id: `pin-${body.board_id}` }, { status: 201 });
      }
    }

    if (url.hostname === "www.googleapis.com") {
      if (url.pathname === "/upload/youtube/v3/videos" && request.method === "POST") {
        return new Response(null, {
          status: 200,
          headers: { location: "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=yt-session-1" },
        });
      }
      if (url.pathname === "/upload/youtube/v3/videos" && request.method === "PUT") {
        return Response.json({ id: "ytVideo0001" }, { status: 200 });
      }
      if (url.pathname === "/youtube/v3/playlists") {
        const requestedId = url.searchParams.get("id");
        ytPlaylistCalls.push({ endpoint: "playlists", id: requestedId });
        return Response.json({
          items: [{ id: requestedId, snippet: { channelId: ACCOUNTS.youtube.platform_user_id } }],
        });
      }
      if (url.pathname === "/youtube/v3/playlistItems" && request.method === "POST") {
        const body = await request.json();
        ytPlaylistCalls.push({
          endpoint: "playlistItems",
          playlistId: body?.snippet?.playlistId ?? null,
          videoId: body?.snippet?.resourceId?.videoId ?? null,
        });
        return Response.json({ id: "pli-1" });
      }
    }

    if (url.hostname === "media-fixture.invalid") {
      const isMp4 = url.pathname.endsWith(".mp4");
      const bytes = new Uint8Array([0, 1, 2, 3]);
      if (request.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "Content-Type": isMp4 ? "video/mp4" : "image/jpeg",
            "Content-Length": String(bytes.byteLength),
            "Accept-Ranges": "bytes",
          },
        });
      }
      const range = request.headers.get("range");
      if (range) {
        return new Response(bytes, {
          status: 206,
          headers: {
            "Content-Type": isMp4 ? "video/mp4" : "image/jpeg",
            "Content-Length": String(bytes.byteLength),
            "Content-Range": `bytes 0-${bytes.byteLength - 1}/${bytes.byteLength}`,
            "Accept-Ranges": "bytes",
          },
        });
      }
      return new Response(bytes, {
        status: 200,
        headers: {
          "Content-Type": isMp4 ? "video/mp4" : "image/jpeg",
          "Content-Length": String(bytes.byteLength),
        },
      });
    }

    if (url.hostname === "upload-skip-fixture.invalid") {
      externalMediaDownloadCount++;
      return new Response(new Uint8Array([0, 1, 2, 3]), {
        status: 200,
        headers: { "Content-Type": "image/jpeg" },
      });
    }

    if (url.hostname === "hooks.public-fixture.example") {
      webhookReceivedPayloads.push(await request.json());
      if (url.pathname === "/fail502") {
        return new Response("upstream bad gateway", { status: 502 });
      }
      if (url.pathname === "/huge") {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            hugeBodyChunksRead++;
            if (hugeBodyChunksRead > 50) {
              controller.close();
              return;
            }
            controller.enqueue(new Uint8Array(1024).fill(65));
          },
          cancel() {
            readerCanceled = true;
          },
        });
        return new Response(stream, { status: 200 });
      }
      return new Response("OK", { status: 200 });
    }

    // ---- Internal Edge Functions ----
    if (url.pathname.startsWith("/functions/v1/n8n-api")) {
      url.pathname = url.pathname.replace("/functions/v1", "");
      return await apiHandler!(new Request(url, request));
    }
    if (url.pathname === "/functions/v1/process-post") {
      return await processPostHandler!(request);
    }

    // ---- PostgREST / Supabase REST ----
    assertEquals(url.origin, ORIGIN, `Unexpected external call: ${request.method} ${url.toString()}`);
    const table = url.pathname.replace("/rest/v1/", "");

    if (table === "profiles") {
      return Response.json({ id: OWNER, preferred_timezone: "UTC" });
    }
    if (["user_rate_limits", "user_subscriptions", "tier_rate_limits", "rate_limit_settings"].includes(table)) {
      return Response.json([]);
    }
    if (table === "api_logs") {
      return request.method === "HEAD"
        ? new Response(null, { headers: { "content-range": "*/0" } })
        : new Response(null, { status: 201 });
    }
    if (table === "system_logs") {
      if (request.method === "POST") {
        const logRow = await request.clone().json().catch(() => null);
        if (logRow && typeof logRow === "object") {
          recordedRefusals.push(logRow as Record<string, unknown>);
        }
      }
      return new Response(null, { status: 201 });
    }
    if (table === "app_settings") {
      if (url.searchParams.get("key") === "eq.cdn_storage") {
        return Response.json({
          value: { read_preference: "openinary", openinary: { serverUrl: "https://media-fixture.invalid" } },
        });
      }
      return Response.json([]);
    }
    if (table === "rpc/claim_post_processing") {
      if (!currentPost) return Response.json({ status: "refused", reason: "not_found" });
      return Response.json(claimedSnapshot(currentPost));
    }
    if (table === "rpc/partner_settle_platform_post") {
      const body = await request.json();
      const row = {
        id: `pp-${platformRows.length + 1}`,
        post_id: body.p_post_id,
        social_account_id: body.p_social_account_id,
        platform: body.p_platform,
        status: body.p_status,
        platform_post_id: body.p_provider_post_id ?? null,
        platform_post_url: body.p_provider_post_url ?? null,
        error_message: body.p_error_message ?? null,
        response_data: body.p_response_data ?? {},
        posted_at: body.p_status === "success" ? new Date().toISOString() : null,
      };
      platformRows.push(row);
      return Response.json({ platform_post_id: row.id, recorded: true });
    }
    if (table === "rpc/admit_youtube_upload") {
      const body = await request.json();
      const session = {
        id: "yt-sess-1",
        post_id: body.p_post_id ?? POST_ID,
        social_account_id: body.p_social_account_id ?? ACCOUNTS.youtube.id,
        user_id: body.p_user_id ?? OWNER,
        state: "open",
        lease_token: null,
        confirmed_bytes: 0,
        total_bytes: body.p_total_bytes ?? 4,
        bytes_sent: 0,
        session_uri: null,
        video_id: null,
        video_may_exist: false,
        attempt_started_at: body.p_attempt_started_at ?? new Date().toISOString(),
        session_expires_at: new Date(Date.now() + 3600_000).toISOString(),
        lease_expires_at: null,
        platform_post_id: "pp-yt-1",
        target_account_ids: body.p_target_account_ids ?? [ACCOUNTS.youtube.id],
        upload_body: body.p_upload_body ?? {},
        upload_settings: body.p_upload_settings ?? { part: "snippet,status", notifySubscribers: true, mimeType: "video/mp4" },
      };
      ytUploadSession = session;
      return Response.json({ session, platform_post_id: "pp-yt-1" });
    }
    if (table === "rpc/claim_youtube_upload_session") {
      const body = await request.json();
      ytUploadSession = {
        ...(ytUploadSession ?? {}),
        id: body.p_session_id ?? "yt-sess-1",
        post_id: POST_ID,
        social_account_id: ACCOUNTS.youtube.id,
        user_id: OWNER,
        state: "open",
        lease_token: body.p_lease_token ?? null,
        lease_expires_at: new Date(Date.now() + Number(body.p_lease_ms ?? 60_000)).toISOString(),
        platform_post_id: "pp-yt-1",
      };
      return Response.json(ytUploadSession);
    }
    if (
      table === "rpc/checkpoint_youtube_upload_session" ||
      table === "rpc/complete_youtube_upload_session" ||
      table === "rpc/release_youtube_upload_session"
    ) {
      return Response.json(true);
    }
    if (table === "rpc/youtube_upload_effect_authority") {
      return Response.json({ authorized: true, reason: null });
    }
    if (table === "rpc/settle_youtube_upload_session") {
      const body = await request.json();
      const row = {
        id: "pp-yt-1",
        post_id: POST_ID,
        social_account_id: ACCOUNTS.youtube.id,
        platform: "youtube",
        status: body.p_status,
        platform_post_id: body.p_video_id ?? null,
        platform_post_url: body.p_video_id ? `https://www.youtube.com/watch?v=${body.p_video_id}` : null,
        error_message: body.p_error_message ?? null,
        response_data: body.p_response_data ?? {},
        posted_at: body.p_status === "success" ? new Date().toISOString() : null,
      };
      platformRows.push(row);
      return Response.json({ settled: true });
    }
    if (table === "rpc/close_post_fanout") {
      return Response.json({ closed: true });
    }
    if (table === "rpc/check_weighted_rate_limit") {
      const body = await request.json();
      const cost = Number(body.p_cost ?? body.p_units ?? 50);
      return Response.json({ allowed: true, count: cost, retry_after: 0 });
    }
    if (table === "youtube_quota_daily") {
      return Response.json({ quota_units_used: 0 });
    }
    if (table === "social_accounts") {
      const idFilter = url.searchParams.get("id");
      const platformUserFilter = url.searchParams.get("platform_user_id");
      const userFilter = url.searchParams.get("user_id");
      const platformFilter = url.searchParams.get("platform");
      const all = Object.values(ACCOUNTS).filter((acc) => {
        if (userFilter && `eq.${acc.user_id}` !== userFilter) return false;
        if (idFilter?.startsWith("eq.") && `eq.${acc.id}` !== idFilter) return false;
        if (idFilter?.startsWith("in.(")) {
          const ids = idFilter.slice(4, -1).split(",");
          if (!ids.includes(acc.id)) return false;
        }
        if (platformUserFilter?.startsWith("eq.") && `eq.${acc.platform_user_id}` !== platformUserFilter) return false;
        if (platformUserFilter?.startsWith("in.(")) {
          const pIds = platformUserFilter.slice(4, -1).split(",");
          if (!pIds.includes(acc.platform_user_id)) return false;
        }
        if (platformFilter?.startsWith("eq.") && `eq.${acc.platform}` !== platformFilter) return false;
        if (platformFilter?.startsWith("in.(")) {
          const plats = platformFilter.slice(4, -1).split(",");
          if (!plats.includes(acc.platform)) return false;
        }
        return true;
      });
      if (request.headers.get("accept")?.includes("vnd.pgrst.object+json")) {
        return Response.json(all[0] ?? null);
      }
      return Response.json(all);
    }
    if (table === "media_files") {
      const idFilter = url.searchParams.get("id") ?? "";
      const isVideoId = idFilter.includes(VIDEO_MEDIA_ID);
      const isVideo = isVideoId ||
        currentPost?.platforms.includes("tiktok") ||
        currentPost?.platforms.includes("youtube") ||
        Boolean(currentPost?.metadata?.instagram_audio_name);
      const row = {
        id: isVideoId ? VIDEO_MEDIA_ID : MEDIA_ID,
        user_id: OWNER,
        file_path: isVideo ? "https://media-fixture.invalid/clip.mp4" : "https://media-fixture.invalid/photo.jpg",
        file_type: isVideo ? "video" : "image",
        file_size: 4,
        storage_bucket: "openinary",
        mime_type: isVideo ? "video/mp4" : "image/jpeg",
      };
      if (request.headers.get("accept")?.includes("vnd.pgrst.object+json")) {
        return Response.json(row);
      }
      return Response.json([row]);
    }
    if (table === "media_file_providers") {
      return Response.json([]);
    }
    if (table === "posts") {
      if (request.method === "POST") {
        const body = await request.json();
        const row: StoredPost = { ...body, id: POST_ID };
        insertedPosts.push(row);
        currentPost = row;
        return Response.json(row, { status: 201 });
      }
      if (request.method === "PATCH") {
        const patch = await request.json();
        if (currentPost) Object.assign(currentPost, patch);
        return Response.json([{ id: POST_ID }]);
      }
      if (request.method === "GET") {
        const rangeHeader = request.headers.get("range");
        if (rangeHeader) {
          lastPostsRange = rangeHeader;
        } else if (url.searchParams.has("limit")) {
          const off = Number(url.searchParams.get("offset") ?? "0");
          const lim = Number(url.searchParams.get("limit") ?? "0");
          lastPostsRange = `${off}-${off + lim - 1}`;
        } else {
          lastPostsRange = null;
        }
        if (request.headers.get("accept")?.includes("vnd.pgrst.object+json")) {
          return Response.json(
            url.searchParams.get("select")?.includes("platform_posts")
              ? { ...currentPost, platform_posts: platformRows }
              : currentPost,
          );
        }
        return Response.json(currentPost ? [{ ...currentPost, platform_posts: platformRows }] : []);
      }
    }
    if (table === "platform_posts") {
      if (url.searchParams.get("social_account_id")) {
        platformPostsQueriedForAccount = true;
      }
      if (request.method === "POST") {
        const body = await request.json();
        const row = { id: `pp-${platformRows.length + 1}`, ...body };
        platformRows.push(row);
        return Response.json(row, { status: 201 });
      }
      if (request.method === "PATCH") {
        return Response.json([]);
      }
      return Response.json(platformRows);
    }

    throw new Error(`Unexpected REST boundary: ${request.method} ${url.pathname}?${url.searchParams}`);
  };

  try {
    ({ handleRequest: apiHandler } = await import("./index.ts"));
    Deno.serve = ((registered: Handler) => {
      if (!processPostHandler) processPostHandler = registered;
      else mcpHandler = registered;
      return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
    }) as typeof Deno.serve;
    await import("../process-post/index.ts");
    await import("../mcp/index.ts");
    Deno.serve = prevServe;
    assert(typeof apiHandler === "function" && typeof processPostHandler === "function" && typeof mcpHandler === "function");

    const callCreatePost = (body: unknown) =>
      apiHandler!(new Request(`${ORIGIN}/n8n-api/api/v1/post`, {
        method: "POST",
        headers: { "x-api-key": FIXTURE_CALLER, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }));

    const callMcp = async (method: string, params?: unknown) => {
      const res = await mcpHandler!(new Request(`${ORIGIN}/functions/v1/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${FIXTURE_CALLER}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }));
      assertEquals(res.status, 200);
      return await res.json();
    };

    const runPublish = () =>
      processPostHandler!(new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ post_id: POST_ID }),
      }));

    // ---- D1: TikTok ----
    await test.step("D1 TikTok: explicit allowed privacy + allow_* + disclosure flow from API/MCP to publisher with no version field", async () => {
      resetCaptures();
      creatorInfoMode = "all";
      const res = await callCreatePost({
        platforms: ["tiktok"],
        account_ids: [ACCOUNTS.tiktok.id],
        media_file_ids: [MEDIA_ID],
        caption: "TikTok public post",
        tiktok_privacy: "PUBLIC_TO_EVERYONE",
        tiktok_allow_comments: false,
        tiktok_allow_duet: true,
        tiktok_allow_stitch: false,
        tiktok_disclose_content: true,
        tiktok_your_brand: true,
        tiktok_branded_content: false,
        // Even if an older version tag is sent, C1 ignores version and honours the privacy level
        tiktok_options_version: 1,
      });
      assertEquals(res.status, 201, await res.clone().text());
      const stored = insertedPosts.at(-1)!;
      assertEquals(stored.metadata.tiktok_privacy_level, "PUBLIC_TO_EVERYONE");
      assertEquals(stored.metadata.tiktok_allow_comment, false);
      assertEquals(stored.metadata.tiktok_allow_duet, true);
      assertEquals(stored.metadata.tiktok_allow_stitch, false);
      assertEquals(stored.metadata.tiktok_disclose_content, true);
      assertEquals(stored.metadata.tiktok_your_brand, true);
      assertEquals(stored.metadata.tiktok_branded_content, false);
      assertEquals(tikTokInitBodies.length, 1);
      assertEquals(tikTokInitBodies[0].post_info, {
        privacy_level: "PUBLIC_TO_EVERYONE",
        title: "TikTok public post",
        disable_comment: true,
        disable_duet: false,
        disable_stitch: true,
        brand_content_toggle: false,
        brand_organic_toggle: true,
      });

      // Also via MCP
      resetCaptures();
      const mcpRes = await callMcp("tools/call", {
        name: "create_post",
        arguments: {
          platforms: ["tiktok"],
          account_ids: [ACCOUNTS.tiktok.id],
          media_file_ids: [MEDIA_ID],
          caption: "TikTok via MCP",
          tiktok_privacy: "FOLLOWER_OF_CREATOR",
          tiktok_allow_comments: true,
        },
      });
      assertEquals(mcpRes.result?.isError, undefined, JSON.stringify(mcpRes));
      assertEquals(tikTokInitBodies.length, 1);
      assertEquals((tikTokInitBodies[0].post_info as Record<string, unknown>).privacy_level, "FOLLOWER_OF_CREATOR");
    });

    await test.step("D1 TikTok: omitted privacy stays SELF_ONLY", async () => {
      resetCaptures();
      creatorInfoMode = "self_only";
      const res = await callCreatePost({
        platforms: ["tiktok"],
        account_ids: [ACCOUNTS.tiktok.id],
        media_file_ids: [MEDIA_ID],
        caption: "TikTok default private",
      });
      assertEquals(res.status, 201, await res.clone().text());
      assertEquals(insertedPosts.at(-1)!.metadata.tiktok_privacy_level, "SELF_ONLY");
      assertEquals((tikTokInitBodies[0].post_info as Record<string, unknown>).privacy_level, "SELF_ONLY");
    });

    await test.step("D1 TikTok: refuses disallowed privacy, disabled interaction flag, and unavailable creator_info", async () => {
      resetCaptures();
      creatorInfoMode = "self_only";
      const disallowedPrivacy = await callCreatePost({
        platforms: ["tiktok"],
        account_ids: [ACCOUNTS.tiktok.id],
        media_file_ids: [MEDIA_ID],
        caption: "Should refuse",
        tiktok_privacy: "PUBLIC_TO_EVERYONE",
      });
      assertEquals(disallowedPrivacy.status, 400);
      const dpBody = await disallowedPrivacy.json();
      assertEquals(typeof dpBody.error, "string");
      assertEquals(dpBody.error_code, "TIKTOK_OPTION_NOT_ALLOWED");
      assertEquals(tikTokInitBodies.length, 0);

      creatorInfoMode = "comment_disabled";
      const disallowedComment = await callCreatePost({
        platforms: ["tiktok"],
        account_ids: [ACCOUNTS.tiktok.id],
        media_file_ids: [MEDIA_ID],
        caption: "Should refuse comment",
        tiktok_allow_comments: true,
      });
      assertEquals(disallowedComment.status, 400);
      assertEquals((await disallowedComment.json()).error_code, "TIKTOK_OPTION_NOT_ALLOWED");

      creatorInfoMode = "unavailable";
      const unavailable = await callCreatePost({
        platforms: ["tiktok"],
        account_ids: [ACCOUNTS.tiktok.id],
        media_file_ids: [MEDIA_ID],
        caption: "Should refuse unavailable",
        tiktok_privacy: "PUBLIC_TO_EVERYONE",
      });
      assertEquals(unavailable.status, 400);
      const uBody = await unavailable.json();
      assertEquals(typeof uBody.error, "string");
      assertEquals(uBody.error_code, "TIKTOK_CREATOR_INFO_UNAVAILABLE");

      // Disclosure-only request triggers creator_info check too (TKG5)
      const discloseUnavailable = await callCreatePost({
        platforms: ["tiktok"],
        account_ids: [ACCOUNTS.tiktok.id],
        media_file_ids: [MEDIA_ID],
        caption: "Disclosure unavailable",
        tiktok_disclose_content: true,
        tiktok_your_brand: true,
      });
      assertEquals(discloseUnavailable.status, 400);
      assertEquals((await discloseUnavailable.json()).error_code, "TIKTOK_CREATOR_INFO_UNAVAILABLE");

      // Conflicting TikTok aliases are refused cleanly with 400 INVALID_TIKTOK_OPTION (TKCa)
      creatorInfoMode = "all";
      const conflictPrivacy = await callCreatePost({
        platforms: ["tiktok"],
        account_ids: [ACCOUNTS.tiktok.id],
        media_file_ids: [MEDIA_ID],
        caption: "Conflicting privacy aliases",
        tiktok_privacy: "SELF_ONLY",
        tiktok_privacy_level: "PUBLIC_TO_EVERYONE",
      });
      assertEquals(conflictPrivacy.status, 400);
      assertEquals((await conflictPrivacy.json()).error_code, "INVALID_TIKTOK_OPTION");

      const conflictInteract = await callCreatePost({
        platforms: ["tiktok"],
        account_ids: [ACCOUNTS.tiktok.id],
        media_file_ids: [MEDIA_ID],
        caption: "Conflicting interaction aliases",
        tiktok_allow_comments: true,
        tiktok_disable_comment: true,
      });
      assertEquals(conflictInteract.status, 400);
      assertEquals((await conflictInteract.json()).error_code, "INVALID_TIKTOK_OPTION");

      // Unknown boolean capability in creator_info refuses explicit interaction enablement (TKHp)
      creatorInfoMode = "missing_caps";
      const missingCapRes = await callCreatePost({
        platforms: ["tiktok"],
        account_ids: [ACCOUNTS.tiktok.id],
        media_file_ids: [MEDIA_ID],
        caption: "Missing capability",
        tiktok_allow_comments: true,
      });
      assertEquals(missingCapRes.status, 400);
      assertEquals((await missingCapRes.json()).error_code, "TIKTOK_CREATOR_INFO_UNAVAILABLE");
    });

    await test.step("D1 TikTok: scheduled post with explicit options fails closed at dispatch, while omitted SELF_ONLY warns and continues", async () => {
      resetCaptures();
      creatorInfoMode = "all";
      const scheduledRes = await callCreatePost({
        platforms: ["tiktok"],
        account_ids: [ACCOUNTS.tiktok.id],
        media_file_ids: [MEDIA_ID],
        caption: "Scheduled TikTok explicit",
        tiktok_privacy: "PUBLIC_TO_EVERYONE",
        scheduled_at: "2099-01-01T12:00:00Z",
      });
      assertEquals(scheduledRes.status, 201, await scheduledRes.clone().text());
      assertEquals(tikTokInitBodies.length, 0);

      // Unavailable creator_info at dispatch for explicit option -> fails closed (Item 6)
      creatorInfoMode = "unavailable";
      const failClosedRes = await processPostHandler!(new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
        body: JSON.stringify({ post_id: POST_ID }),
      }));
      assertEquals(failClosedRes.status, 200);
      assertEquals(platformRows.at(-1)?.status, "failed");
      assertEquals(String(platformRows.at(-1)?.error_message).includes("TIKTOK_CREATOR_INFO_UNAVAILABLE"), true);
      assertEquals(tikTokInitBodies.length, 0);

      // Default SELF_ONLY (no explicit TikTok options) with unavailable creator_info -> warns and continues (Item 6)
      resetCaptures();
      creatorInfoMode = "self_only";
      const defaultScheduledRes = await callCreatePost({
        platforms: ["tiktok"],
        account_ids: [ACCOUNTS.tiktok.id],
        media_file_ids: [MEDIA_ID],
        caption: "Scheduled TikTok default",
        scheduled_at: "2099-01-01T12:00:00Z",
      });
      assertEquals(defaultScheduledRes.status, 201, await defaultScheduledRes.clone().text());
      assertEquals(insertedPosts.at(-1)!.metadata.tiktok_creator_info_required, false);
      creatorInfoMode = "unavailable";
      const warnContinueRes = await processPostHandler!(new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
        body: JSON.stringify({ post_id: POST_ID }),
      }));
      assertEquals(warnContinueRes.status, 200);
      assertEquals(platformRows.at(-1)?.status, "success");
      assertEquals(tikTokInitBodies.length, 1);
      assertEquals((tikTokInitBodies[0].post_info as Record<string, unknown>).privacy_level, "SELF_ONLY");

      // Explicit SELF_ONLY must fail closed when creator_info becomes unavailable at scheduled dispatch
      resetCaptures();
      creatorInfoMode = "self_only";
      const explicitSelfOnlySchedRes = await callCreatePost({
        platforms: ["tiktok"],
        account_ids: [ACCOUNTS.tiktok.id],
        media_file_ids: [MEDIA_ID],
        caption: "Scheduled TikTok explicit SELF_ONLY",
        tiktok_privacy: "SELF_ONLY",
        scheduled_at: "2099-01-01T12:00:00Z",
      });
      assertEquals(explicitSelfOnlySchedRes.status, 201, await explicitSelfOnlySchedRes.clone().text());
      assertEquals(insertedPosts.at(-1)!.metadata.tiktok_creator_info_required, true);
      creatorInfoMode = "unavailable";
      const explicitSelfOnlyFailRes = await processPostHandler!(new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
        body: JSON.stringify({ post_id: POST_ID }),
      }));
      assertEquals(explicitSelfOnlyFailRes.status, 200);
      assertEquals(platformRows.at(-1)?.status, "failed");
      assertEquals(
        String(platformRows.at(-1)?.error_message).includes("TIKTOK_CREATOR_INFO_UNAVAILABLE"),
        true,
      );
      assertEquals(tikTokInitBodies.length, 0);

      // Creator privacy options narrow before scheduled dispatch -> fail closed with zero video/init calls
      resetCaptures();
      creatorInfoMode = "all";
      await callCreatePost({
        platforms: ["tiktok"],
        account_ids: [ACCOUNTS.tiktok.id],
        media_file_ids: [MEDIA_ID],
        caption: "Scheduled TikTok narrowed",
        tiktok_privacy: "PUBLIC_TO_EVERYONE",
        scheduled_at: "2099-01-01T12:00:00Z",
      });
      creatorInfoMode = "self_only";
      const dispatchRes = await processPostHandler!(new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${SERVICE_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ post_id: insertedPosts.at(-1)!.id }),
      }));
      assertEquals(dispatchRes.status, 200);
      assertEquals(tikTokInitBodies.length, 0);
      const disallowedFailedRow = platformRows.find((r) => r.platform === "tiktok");
      assertEquals(disallowedFailedRow?.status, "failed");
      assertEquals(
        String(disallowedFailedRow?.error_message).includes("TIKTOK_OPTION_NOT_ALLOWED"),
        true,
      );

      // Now creator_info becomes unavailable at dispatch time
      creatorInfoMode = "unavailable";
      await runPublish();
      assertEquals(tikTokInitBodies.length, 0, "Nothing may publish to TikTok when creator_info fails");
      const failedRow = platformRows.at(-1) as Record<string, unknown>;
      assertEquals(failedRow?.status, "failed");
      assertEquals(String(failedRow?.error_message).includes("TIKTOK_CREATOR_INFO_UNAVAILABLE"), true);
    });

    // ---- D2: Reddit ----
    await test.step("D2 Reddit: persists reddit_subreddit and options and publisher sends them", async () => {
      resetCaptures();
      const res = await callCreatePost({
        platforms: ["reddit"],
        account_ids: [ACCOUNTS.reddit.id],
        caption: "Self post body",
        reddit_subreddit: "r/typescript",
        reddit_title: "Hello Reddit",
        reddit_post_type: "self",
        reddit_spoiler: true,
        reddit_nsfw: false,
        reddit_send_replies: false,
        reddit_flair: "Discussion",
      });
      assertEquals(res.status, 201, await res.clone().text());
      const stored = insertedPosts.at(-1)!;
      assertEquals(stored.metadata.reddit_subreddit, "typescript");
      assertEquals(stored.metadata.reddit_title, "Hello Reddit");
      assertEquals(redditSubmitBodies.length, 1);
      assertEquals(redditSubmitBodies[0].sr, "typescript");
      assertEquals(redditSubmitBodies[0].title, "Hello Reddit");
      assertEquals(redditSubmitBodies[0].spoiler, "true");
      assertEquals(redditSubmitBodies[0].sendreplies, "false");
      assertEquals(redditSubmitBodies[0].flair_text, "Discussion");
    });

    // ---- D3: Instagram ----
    await test.step("D3 Instagram: location_id, alt_text, audio_name stored flat and read by publisher", async () => {
      resetCaptures();
      const res = await callCreatePost({
        platforms: ["instagram"],
        account_ids: [ACCOUNTS.instagram.id],
        media_file_ids: [MEDIA_ID],
        caption: "IG with options",
        instagram_post_type: "reel",
        instagram_location_id: "loc-123",
        instagram_alt_text: "Sunset photo",
        instagram_audio_name: "Original Audio",
      });
      assertEquals(res.status, 201, await res.clone().text());
      const stored = insertedPosts.at(-1)!;
      assertEquals(stored.metadata.instagram_location_id, "loc-123");
      assertEquals(stored.metadata.instagram_alt_text, "Sunset photo");
      assertEquals(stored.metadata.instagram_audio_name, "Original Audio");
      assertEquals(igMediaBodies.length >= 1, true);
      assertEquals(igMediaBodies[0].location_id, "loc-123");
      assertEquals(igMediaBodies[0].audio_name, "Original Audio");

      // Also verify an image post forwards instagram_alt_text to Meta
      resetCaptures();
      const imgRes = await callCreatePost({
        platforms: ["instagram"],
        account_ids: [ACCOUNTS.instagram.id],
        media_file_ids: [MEDIA_ID],
        caption: "IG image alt text",
        instagram_post_type: "feed",
        instagram_alt_text: "Sunset photo",
      });
      assertEquals(imgRes.status, 201, await imgRes.clone().text());
      assertEquals(igMediaBodies[0].alt_text, "Sunset photo");
    });

    // ---- D4: LinkedIn & Facebook ----
    await test.step("D4 LinkedIn & Facebook: article_url -> linkedin_article_link and facebook_location -> facebook_location_id", async () => {
      resetCaptures();
      const liRes = await callCreatePost({
        platforms: ["linkedin"],
        account_ids: [ACCOUNTS.linkedin.id],
        caption: "LinkedIn article",
        linkedin_article_url: "https://example.com/article",
      });
      assertEquals(liRes.status, 201, await liRes.clone().text());
      assertEquals(insertedPosts.at(-1)!.metadata.linkedin_article_link, "https://example.com/article");
      assertEquals(linkedInUgcBodies.length, 1);
      const shareContent = (linkedInUgcBodies[0].specificContent as Record<string, Record<string, unknown>>)["com.linkedin.ugc.ShareContent"];
      assertEquals(shareContent.shareMediaCategory, "ARTICLE");

      resetCaptures();
      const fbRes = await callCreatePost({
        platforms: ["facebook"],
        account_ids: [ACCOUNTS.facebook.id],
        caption: "FB place post",
        facebook_location: "place-fb-1",
      });
      assertEquals(fbRes.status, 201, await fbRes.clone().text());
      assertEquals(insertedPosts.at(-1)!.metadata.facebook_location_id, "place-fb-1");
      assertEquals(fbFeedBodies.length, 1);
      assertEquals(fbFeedBodies[0].place, "place-fb-1");
    });

    // ---- D5: Pinterest ----
    await test.step("D5 Pinterest: refuses unknown board_id with 400; falls back only when absent and reports board used", async () => {
      resetCaptures();
      const badRes = await callCreatePost({
        platforms: ["pinterest"],
        account_ids: [ACCOUNTS.pinterest.id],
        media_file_ids: [MEDIA_ID],
        caption: "Bad board",
        pinterest_board_id: "unknown-board",
      });
      assertEquals(badRes.status, 400);
      const badBody = await badRes.json();
      assertEquals(typeof badBody.error, "string");
      assertEquals(badBody.error_code, "PINTEREST_BOARD_NOT_FOUND");

      resetCaptures();
      const omittedRes = await callCreatePost({
        platforms: ["pinterest"],
        account_ids: [ACCOUNTS.pinterest.id],
        media_file_ids: [MEDIA_ID],
        caption: "Auto board",
        scheduled_at: "2099-01-01T12:00:00Z",
      });
      assertEquals(omittedRes.status, 201, await omittedRes.clone().text());
      const omittedBody = await omittedRes.json();
      assertEquals(omittedBody.pinterest_board_id_used, "board-1");
      assertEquals(omittedBody.metadata_applied.pinterest_board_id, "board-1");

      // Paginated boards beyond 250 items (> 1 page) work at both creation and dispatch (Item 5 / TKHF)
      mockPinterestState.boards = Array.from({ length: 260 }, (_, idx) => ({
        id: `board-${idx + 1}`,
        name: `Board ${idx + 1}`,
      }));
      try {
        // Omitted and blank pinterest_board_id inspect page 1 ONLY (no multi-page scan)
        resetCaptures();
        const omittedMultiPageRes = await callCreatePost({
          platforms: ["pinterest"],
          account_ids: [ACCOUNTS.pinterest.id],
          media_file_ids: [MEDIA_ID],
          caption: "Omitted multi-page board",
          scheduled_at: "2099-01-01T12:00:00Z",
        });
        assertEquals(omittedMultiPageRes.status, 201, await omittedMultiPageRes.clone().text());
        assertEquals((await omittedMultiPageRes.json()).pinterest_board_id_used, "board-1");
        assertEquals(mockPinterestState.boardRequests, [null]);

        resetCaptures();
        const blankBoardRes = await callCreatePost({
          platforms: ["pinterest"],
          account_ids: [ACCOUNTS.pinterest.id],
          media_file_ids: [MEDIA_ID],
          caption: "Blank board treated as omitted",
          pinterest_board_id: "   ",
          scheduled_at: "2099-01-01T12:00:00Z",
        });
        assertEquals(blankBoardRes.status, 201, await blankBoardRes.clone().text());
        assertEquals((await blankBoardRes.json()).pinterest_board_id_used, "board-1");
        assertEquals(mockPinterestState.boardRequests, [null]);

        // Process-post omitted board dispatch also reads page 1 only when metadata.pinterest_board_id is null
        resetCaptures();
        insertedPosts.push({
          id: POST_ID,
          user_id: OWNER,
          caption: "Legacy omitted pin",
          platforms: ["pinterest"],
          media_file_ids: [MEDIA_ID],
          scheduled_at: null,
          status: "pending",
          metadata: { selected_account_ids: [ACCOUNTS.pinterest.id], pinterest_board_id: null },
        });
        currentPost = insertedPosts.at(-1)!;
        await processPostHandler!(new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
          body: JSON.stringify({ post_id: POST_ID }),
        }));
        assertEquals(platformRows.at(-1)?.status, "success");
        assertEquals(mockPinterestState.boardRequests, [null]);

        resetCaptures();
        const pagedRes = await callCreatePost({
          platforms: ["pinterest"],
          account_ids: [ACCOUNTS.pinterest.id],
          media_file_ids: [MEDIA_ID],
          caption: "Paginated board",
          pinterest_board_id: "board-260",
        });
        assertEquals(pagedRes.status, 201, await pagedRes.clone().text());
        const pagedBody = await pagedRes.json();
        assertEquals(pagedBody.pinterest_board_id_used, "board-260");
        assertEquals(platformRows.at(-1)?.status, "success");

        // Scheduled board removed before dispatch fails closed with PINTEREST_BOARD_NOT_FOUND (TKHO)
        resetCaptures();
        const schedPinRes = await callCreatePost({
          platforms: ["pinterest"],
          account_ids: [ACCOUNTS.pinterest.id],
          media_file_ids: [MEDIA_ID],
          caption: "Scheduled removed board",
          pinterest_board_id: "board-260",
          scheduled_at: "2099-01-01T12:00:00Z",
        });
        assertEquals(schedPinRes.status, 201, await schedPinRes.clone().text());
        mockPinterestState.boards = [{ id: "board-1", name: "First Board" }];
        await processPostHandler!(new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
          body: JSON.stringify({ post_id: POST_ID }),
        }));
        assertEquals(platformRows.at(-1)?.status, "failed");
        assertEquals(String(platformRows.at(-1)?.error_message).includes("PINTEREST_BOARD_NOT_FOUND"), true);

        // Empty board inventory fails with coded PINTEREST_BOARD_NOT_FOUND on explicit-deleted dispatch,
        // omitted dispatch, and omitted create_post
        mockPinterestState.boards = [];
        resetCaptures();
        insertedPosts.push({
          id: POST_ID,
          user_id: OWNER,
          caption: "Explicit board deleted when inventory empty",
          platforms: ["pinterest"],
          media_file_ids: [MEDIA_ID],
          scheduled_at: null,
          status: "pending",
          metadata: { selected_account_ids: [ACCOUNTS.pinterest.id], pinterest_board_id: "board-260" },
        });
        currentPost = insertedPosts.at(-1)!;
        await processPostHandler!(new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
          body: JSON.stringify({ post_id: POST_ID }),
        }));
        assertEquals(platformRows.at(-1)?.status, "failed");
        assertEquals(
          String(platformRows.at(-1)?.error_message).includes("PINTEREST_BOARD_NOT_FOUND"),
          true,
        );

        resetCaptures();
        insertedPosts.push({
          id: POST_ID,
          user_id: OWNER,
          caption: "Omitted board empty inventory at dispatch",
          platforms: ["pinterest"],
          media_file_ids: [MEDIA_ID],
          scheduled_at: null,
          status: "pending",
          metadata: { selected_account_ids: [ACCOUNTS.pinterest.id] },
        });
        currentPost = insertedPosts.at(-1)!;
        await processPostHandler!(new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
          body: JSON.stringify({ post_id: POST_ID }),
        }));
        assertEquals(platformRows.at(-1)?.status, "failed");
        assertEquals(
          String(platformRows.at(-1)?.error_message).includes("PINTEREST_BOARD_NOT_FOUND"),
          true,
        );

        resetCaptures();
        const emptyCreateRes = await callCreatePost({
          platforms: ["pinterest"],
          account_ids: [ACCOUNTS.pinterest.id],
          media_file_ids: [MEDIA_ID],
          caption: "Omitted board empty inventory at create",
        });
        assertEquals(emptyCreateRes.status, 400);
        assertEquals((await emptyCreateRes.json()).error_code, "PINTEREST_BOARD_NOT_FOUND");
      } finally {
        mockPinterestState.boards = [...defaultPinterestBoards];
      }
    });

    // ---- Three body parsers ----
    await test.step("Three body parsers (JSON, urlencoded, multipart) preserve new fields", async () => {
      creatorInfoMode = "all";
      const fields = {
        platforms: JSON.stringify(["tiktok", "reddit", "instagram", "linkedin", "facebook"]),
        account_ids: JSON.stringify([
          ACCOUNTS.tiktok.id,
          ACCOUNTS.reddit.id,
          ACCOUNTS.instagram.id,
          ACCOUNTS.linkedin.id,
          ACCOUNTS.facebook.id,
        ]),
        media_file_ids: JSON.stringify([MEDIA_ID]),
        caption: "Parser test",
        scheduled_at: "2099-01-01T12:00:00Z",
        tiktok_privacy: "PUBLIC_TO_EVERYONE",
        tiktok_allow_comments: "false",
        reddit_subreddit: "deno",
        reddit_spoiler: "true",
        instagram_location_id: "ig-loc-9",
        instagram_alt_text: "Alt text",
        instagram_audio_name: "Track 1",
        linkedin_article_url: "https://example.com/post",
        facebook_location_id: "place-fb-1",
      };

      for (const format of ["json", "urlencoded", "multipart"] as const) {
        let res: Response;
        if (format === "json") {
          res = await callCreatePost({
            ...fields,
            platforms: JSON.parse(fields.platforms),
            account_ids: JSON.parse(fields.account_ids),
            media_file_ids: JSON.parse(fields.media_file_ids),
            tiktok_allow_comments: false,
            reddit_spoiler: true,
          });
        } else if (format === "urlencoded") {
          res = await apiHandler!(new Request(`${ORIGIN}/n8n-api/api/v1/post`, {
            method: "POST",
            headers: { "x-api-key": FIXTURE_CALLER, "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams(fields),
          }));
        } else {
          const fd = new FormData();
          for (const [k, v] of Object.entries(fields)) fd.append(k, v);
          res = await apiHandler!(new Request(`${ORIGIN}/n8n-api/api/v1/post`, {
            method: "POST",
            headers: { "x-api-key": FIXTURE_CALLER },
            body: fd,
          }));
        }
        assertEquals(res.status, 201, `${format}: ${await res.clone().text()}`);
        const stored = insertedPosts.at(-1)!;
        assertEquals(stored.metadata.tiktok_privacy_level, "PUBLIC_TO_EVERYONE", format);
        assertEquals(stored.metadata.tiktok_allow_comment, false, format);
        assertEquals(stored.metadata.reddit_subreddit, "deno", format);
        assertEquals(stored.metadata.reddit_spoiler, true, format);
        assertEquals(stored.metadata.instagram_location_id, "ig-loc-9", format);
        assertEquals(stored.metadata.instagram_alt_text, "Alt text", format);
        assertEquals(stored.metadata.instagram_audio_name, "Track 1", format);
        assertEquals(stored.metadata.linkedin_article_link, "https://example.com/post", format);
        assertEquals(stored.metadata.facebook_location_id, "place-fb-1", format);
      }
    });

    // ---- D7 contract test + Codex P1 refusal logging + media skip on error ----
    await test.step("D7: every create-post 4xx refusal keeps string error, exact error_code, records system_logs, and skips media upload", async () => {
      recordedRefusals.length = 0;
      resetCaptures();
      const refusalCases: Array<{ payload: Record<string, unknown>; expectedCode: string; expectLogged?: boolean }> = [
        { payload: { platforms: [] }, expectedCode: "PLATFORMS_REQUIRED", expectLogged: true },
        { payload: { account_id: "bad", platforms: ["facebook"], account_ids: [ACCOUNTS.facebook.id] }, expectedCode: "INVALID_FIELD_NAME", expectLogged: true },
        { payload: { platforms: ["facebook"], account_ids: [ACCOUNTS.facebook.id], media_file_ids: ["not-a-uuid"] }, expectedCode: "INVALID_MEDIA_FILE_ID", expectLogged: true },
        { payload: { platforms: ["facebook"], account_ids: [ACCOUNTS.facebook.id], instagram_share_to_story: "nope" }, expectedCode: "INVALID_INSTAGRAM_STORY_OPTION", expectLogged: true },
        { payload: { platforms: ["reddit"], account_ids: [ACCOUNTS.reddit.id], caption: "missing subreddit", media_urls: ["https://upload-skip-fixture.invalid/pic.jpg"] }, expectedCode: "REDDIT_SUBREDDIT_REQUIRED", expectLogged: true },
        { payload: { platforms: ["reddit"], account_ids: [ACCOUNTS.reddit.id], reddit_subreddit: "deno", reddit_post_type: ["link"] }, expectedCode: "INVALID_REDDIT_OPTION", expectLogged: true },
        { payload: { platforms: ["tiktok"], account_ids: [ACCOUNTS.tiktok.id], tiktok_privacy: "INVALID_LEVEL" }, expectedCode: "INVALID_TIKTOK_OPTION", expectLogged: true },
        { payload: { platforms: ["pinterest"], account_ids: [ACCOUNTS.pinterest.id], media_file_ids: [MEDIA_ID], pinterest_board_id: "unknown-board" }, expectedCode: "PINTEREST_BOARD_NOT_FOUND", expectLogged: true },
        { payload: { platforms: ["youtube"], caption: "no declarations" }, expectedCode: "youtube_declaration_required", expectLogged: true },
        { payload: { platforms: ["youtube"], caption: "has caption", youtube_caption: { language: "en", name: "E", format: "srt", content: "1" } }, expectedCode: "youtube_caption_not_supported" },
      ];
      for (const { payload, expectedCode, expectLogged } of refusalCases) {
        const beforeLogs = recordedRefusals.length;
        const res = await callCreatePost(payload);
        assertEquals(res.status, 400, JSON.stringify(payload));
        const body = await res.json();
        assertEquals(typeof body.error, "string", JSON.stringify(body));
        assertEquals(body.error_code, expectedCode, JSON.stringify(body));
        if (expectLogged) {
          assertEquals(
            recordedRefusals.slice(beforeLogs).some((row) => (row.metadata as Record<string, unknown>)?.code === expectedCode),
            true,
            `Expected system_logs refusal row for ${expectedCode}`,
          );
        }
      }
      // Option validation happened before media URL download (TKGz)
      assertEquals(externalMediaDownloadCount, 0);

      // create_post validates webhook_url at boundary and preserves webhook_secret in authenticated REST 201 (Item 4)
      const badWebhookRes = await callCreatePost({
        platforms: ["instagram"],
        account_ids: [ACCOUNTS.instagram.id],
        caption: "Bad webhook",
        webhook_url: "http://127.0.0.1/internal",
      });
      assertEquals(badWebhookRes.status, 400);
      assertEquals((await badWebhookRes.json()).error_code, "INVALID_WEBHOOK_URL");

      const okWebhookRes = await callCreatePost({
        platforms: ["instagram"],
        account_ids: [ACCOUNTS.instagram.id],
        caption: "Scheduled with webhook",
        scheduled_at: "2099-01-01T12:00:00Z",
        webhook_url: "https://hooks.public-fixture.example/cb",
      });
      assertEquals(okWebhookRes.status, 201);
      const okWebhookBody = await okWebhookRes.json();
      const storedWebhookPost = insertedPosts.at(-1)!;
      assertEquals(typeof storedWebhookPost.metadata.webhook_secret, "string");
      assert((storedWebhookPost.metadata.webhook_secret as string).length > 0);
      assertEquals(okWebhookBody.post?.metadata?.webhook_secret, storedWebhookPost.metadata.webhook_secret);
      assertEquals(okWebhookBody.metadata_applied?.webhook_secret, storedWebhookPost.metadata.webhook_secret);

      // Form boolean aliases (multipart) preserve tiktok_disable_*, case-insensitive 'False'/'off', legacy fallback, and facebook_media_type array (Item 8 + TKHA)
      const aliasForm = new FormData();
      aliasForm.set("platforms", JSON.stringify(["tiktok", "facebook"]));
      aliasForm.set("account_ids", JSON.stringify([ACCOUNTS.tiktok.id, ACCOUNTS.facebook.id]));
      aliasForm.set("media_file_ids", JSON.stringify([VIDEO_MEDIA_ID]));
      aliasForm.set("caption", "Alias form");
      aliasForm.set("tiktok_privacy", "PUBLIC_TO_EVERYONE");
      aliasForm.set("tiktok_disable_comment", "true");
      aliasForm.set("tiktok_allow_duet", "False");
      aliasForm.set("tiktok_allow_stitch", "off");
      aliasForm.set("tiktok_brand_organic_toggle", "true");
      aliasForm.set("facebook_share_to_story", "False");
      aliasForm.set("facebook_media_type", JSON.stringify(["REELS"]));
      aliasForm.set("twitter_thread_mode", "not-a-bool");
      aliasForm.set("scheduled_at", "2099-01-01T12:00:00Z");
      creatorInfoMode = "all";
      const aliasFormRes = await apiHandler!(new Request(`${ORIGIN}/n8n-api/api/v1/post`, {
        method: "POST",
        headers: { "x-api-key": FIXTURE_CALLER },
        body: aliasForm,
      }));
      assertEquals(aliasFormRes.status, 201, await aliasFormRes.clone().text());
      const aliasStored = insertedPosts.at(-1)!;
      assertEquals(aliasStored.metadata.tiktok_allow_comment, false);
      assertEquals(aliasStored.metadata.tiktok_allow_duet, false);
      assertEquals(aliasStored.metadata.tiktok_allow_stitch, false);
      assertEquals(aliasStored.metadata.tiktok_your_brand, true);
      assertEquals(aliasStored.metadata.tiktok_disclose_content, true);
      assertEquals(aliasStored.metadata.facebook_share_to_story, false);
      assertEquals(aliasStored.metadata.facebook_post_type, ["reel"]);

      // Invalid string on tiktok_* or reddit_* form boolean returns 400, while valid case-insensitive values coerce
      const goodRedditForm = new URLSearchParams();
      goodRedditForm.set("platforms", "reddit");
      goodRedditForm.set("account_ids", ACCOUNTS.reddit.id);
      goodRedditForm.set("caption", "Case insensitive reddit form booleans");
      goodRedditForm.set("reddit_subreddit", "typescript");
      goodRedditForm.set("reddit_nsfw", "TRUE");
      goodRedditForm.set("reddit_spoiler", "No");
      goodRedditForm.set("reddit_send_replies", "1");
      goodRedditForm.set("scheduled_at", "2099-01-01T12:00:00Z");
      const goodRedditFormRes = await apiHandler!(new Request(`${ORIGIN}/n8n-api/api/v1/post`, {
        method: "POST",
        headers: {
          "x-api-key": FIXTURE_CALLER,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: goodRedditForm.toString(),
      }));
      assertEquals(goodRedditFormRes.status, 201, await goodRedditFormRes.clone().text());
      assertEquals(insertedPosts.at(-1)!.metadata.reddit_nsfw, true);
      assertEquals(insertedPosts.at(-1)!.metadata.reddit_spoiler, false);
      assertEquals(insertedPosts.at(-1)!.metadata.reddit_send_replies, true);

      const refusalsBeforeBadReddit = recordedRefusals.length;
      const badRedditBoolForm = new URLSearchParams();
      badRedditBoolForm.set("platforms", "reddit");
      badRedditBoolForm.set("account_ids", ACCOUNTS.reddit.id);
      badRedditBoolForm.set("caption", "Bad reddit bool form");
      badRedditBoolForm.set("reddit_subreddit", "typescript");
      badRedditBoolForm.set("reddit_nsfw", "maybe");
      const badRedditBoolRes = await apiHandler!(new Request(`${ORIGIN}/n8n-api/api/v1/post`, {
        method: "POST",
        headers: {
          "x-api-key": FIXTURE_CALLER,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: badRedditBoolForm.toString(),
      }));
      assertEquals(badRedditBoolRes.status, 400);
      assertEquals((await badRedditBoolRes.json()).error_code, "INVALID_REDDIT_OPTION");
      assertEquals(recordedRefusals.length, refusalsBeforeBadReddit + 1);
      assertEquals(
        (recordedRefusals.at(-1)!.metadata as Record<string, unknown>)?.code,
        "INVALID_REDDIT_OPTION",
      );

      // D1 Facebook multi-surface requests are rejected at creation with FACEBOOK_MULTI_SURFACE_UNSUPPORTED and recorded (PRRT_kwDOTBx00c6_Z_ge),
      // while single-surface arrays (["REELS"]) and scalars ("FEED") succeed.
      for (const multiPayload of [
        { facebook_media_type: ["FEED", "REELS"] },
        { facebook_media_type: ["STORIES", "REELS"] },
        { facebook_post_type: ["feed", "story"] },
        { facebook_post_type: "feed", facebook_media_type: "REELS" },
      ]) {
        const refusalsBeforeFbMulti = recordedRefusals.length;
        const fbMultiRes = await callCreatePost({
          platforms: ["facebook"],
          account_ids: [ACCOUNTS.facebook.id],
          media_file_ids: [MEDIA_ID],
          caption: "FB multi-surface",
          scheduled_at: "2099-01-01T12:00:00Z",
          ...multiPayload,
        });
        assertEquals(fbMultiRes.status, 400);
        assertEquals((await fbMultiRes.json()).error_code, "FACEBOOK_MULTI_SURFACE_UNSUPPORTED");
        assertEquals(recordedRefusals.length, refusalsBeforeFbMulti + 1);
        assertEquals(
          (recordedRefusals.at(-1)!.metadata as Record<string, unknown>)?.code,
          "FACEBOOK_MULTI_SURFACE_UNSUPPORTED",
        );
      }

      resetCaptures();
      const fbSingleFeedRes = await callCreatePost({
        platforms: ["facebook"],
        account_ids: [ACCOUNTS.facebook.id],
        caption: "FB single FEED",
        facebook_media_type: "FEED",
      });
      assertEquals(fbSingleFeedRes.status, 201, await fbSingleFeedRes.clone().text());
      assertEquals(insertedPosts.at(-1)!.metadata.facebook_post_type, "feed");
      assertEquals(fbFeedBodies.length, 1);

      // F3: Facebook Story without media fails closed at creation AND at dispatch without falling back to /feed
      for (const storyPayload of [
        { facebook_post_type: "story" },
        { facebook_media_type: "STORIES" },
        { facebook_media_type: ["STORIES"] },
      ]) {
        const refusalsBeforeStory = recordedRefusals.length;
        const fbStoryNoMediaRes = await callCreatePost({
          platforms: ["facebook"],
          account_ids: [ACCOUNTS.facebook.id],
          caption: "FB Story no media",
          ...storyPayload,
        });
        assertEquals(fbStoryNoMediaRes.status, 400);
        assertEquals((await fbStoryNoMediaRes.json()).error_code, "FACEBOOK_STORY_MEDIA_REQUIRED");
        assertEquals(recordedRefusals.length, refusalsBeforeStory + 1);
        assertEquals(
          (recordedRefusals.at(-1)!.metadata as Record<string, unknown>)?.code,
          "FACEBOOK_STORY_MEDIA_REQUIRED",
        );
      }
      for (const [surface, expectedErrCode] of [
        ["story", "FACEBOOK_STORY_MEDIA_REQUIRED"],
        ["reel", "FACEBOOK_REELS_MEDIA_REQUIRED"],
      ] as const) {
        resetCaptures();
        insertedPosts.push({
          id: POST_ID,
          user_id: OWNER,
          caption: `Stored ${surface} without media`,
          platforms: ["facebook"],
          media_file_ids: [],
          scheduled_at: null,
          status: "pending",
          metadata: { selected_account_ids: [ACCOUNTS.facebook.id], facebook_post_type: surface },
        });
        currentPost = insertedPosts.at(-1)!;
        const fbDispatchRes = await runPublish();
        assertEquals(fbDispatchRes.status, 200);
        assertEquals(fbFeedBodies.length, 0, `${surface} without media must never fall back to /feed`);
        assertEquals(platformRows.at(-1)?.status, "failed");
        assertEquals(String(platformRows.at(-1)?.error_message).includes(expectedErrCode), true);
      }

      // F1: TikTok MEDIA_UPLOAD (draft) is refused at creation (REST + MCP) and fails closed at dispatch
      creatorInfoMode = "all";
      const refusalsBeforeDraft = recordedRefusals.length;
      const draftCreateRes = await callCreatePost({
        platforms: ["tiktok"],
        account_ids: [ACCOUNTS.tiktok.id],
        media_file_ids: [MEDIA_ID],
        caption: "TikTok draft refusal",
        tiktok_post_mode: "MEDIA_UPLOAD",
      });
      assertEquals(draftCreateRes.status, 400);
      assertEquals((await draftCreateRes.json()).error_code, "INVALID_TIKTOK_OPTION");
      assertEquals(recordedRefusals.length, refusalsBeforeDraft + 1);
      assertEquals(
        (recordedRefusals.at(-1)!.metadata as Record<string, unknown>)?.code,
        "INVALID_TIKTOK_OPTION",
      );
      const draftMcpRes = await callMcp("tools/call", {
        name: "create_post",
        arguments: {
          platforms: ["tiktok"],
          account_ids: [ACCOUNTS.tiktok.id],
          media_file_ids: [MEDIA_ID],
          caption: "TikTok draft via MCP",
          tiktok_post_mode: "MEDIA_UPLOAD",
        },
      });
      assertEquals(draftMcpRes.result?.isError, true);
      assertEquals(String(draftMcpRes.result.content[0].text).includes("INVALID_TIKTOK_OPTION"), true);

      resetCaptures();
      insertedPosts.push({
        id: POST_ID,
        user_id: OWNER,
        caption: "Stored TikTok draft post",
        platforms: ["tiktok"],
        media_file_ids: [MEDIA_ID],
        scheduled_at: null,
        status: "pending",
        metadata: { selected_account_ids: [ACCOUNTS.tiktok.id], tiktok_post_mode: "MEDIA_UPLOAD" },
      });
      currentPost = insertedPosts.at(-1)!;
      const draftDispatchRes = await runPublish();
      assertEquals(draftDispatchRes.status, 200);
      assertEquals(tikTokInitBodies.length, 0, "Draft post must never call video/init/");
      assertEquals(platformRows.at(-1)?.status, "failed");
      assertEquals(String(platformRows.at(-1)?.error_message).includes("TIKTOK_OPTION_NOT_ALLOWED"), true);

      // F4: Reddit link post requires valid http/https reddit_link_url at creation and dispatch
      for (const badLinkUrl of [undefined, "", "ftp://example.com/file", "not-a-url"]) {
        const refusalsBeforeLink = recordedRefusals.length;
        const badRedditLinkRes = await callCreatePost({
          platforms: ["reddit"],
          account_ids: [ACCOUNTS.reddit.id],
          caption: "Bad reddit link",
          reddit_subreddit: "deno",
          reddit_post_type: "link",
          ...(badLinkUrl === undefined ? {} : { reddit_link_url: badLinkUrl }),
        });
        assertEquals(badRedditLinkRes.status, 400);
        assertEquals((await badRedditLinkRes.json()).error_code, "INVALID_REDDIT_OPTION");
        assertEquals(recordedRefusals.length, refusalsBeforeLink + 1);
      }
      resetCaptures();
      const goodRedditLinkRes = await callCreatePost({
        platforms: ["reddit"],
        account_ids: [ACCOUNTS.reddit.id],
        caption: "Good reddit link",
        reddit_subreddit: "deno",
        reddit_post_type: "link",
        reddit_link_url: "https://example.com/news",
      });
      assertEquals(goodRedditLinkRes.status, 201, await goodRedditLinkRes.clone().text());
      assertEquals(insertedPosts.at(-1)!.metadata.reddit_link_url, "https://example.com/news");
      assertEquals(redditSubmitBodies.length, 1);
      assertEquals(redditSubmitBodies[0].kind, "link");
      assertEquals(redditSubmitBodies[0].url, "https://example.com/news");

      resetCaptures();
      insertedPosts.push({
        id: POST_ID,
        user_id: OWNER,
        caption: "Stored Reddit link without URL",
        platforms: ["reddit"],
        media_file_ids: [],
        scheduled_at: null,
        status: "pending",
        metadata: { selected_account_ids: [ACCOUNTS.reddit.id], reddit_subreddit: "deno", reddit_post_type: "link" },
      });
      currentPost = insertedPosts.at(-1)!;
      const redditBadDispatchRes = await runPublish();
      assertEquals(redditBadDispatchRes.status, 200);
      assertEquals(redditSubmitBodies.length, 0, "Reddit link without URL must fail instead of falling back to self");
      assertEquals(platformRows.at(-1)?.status, "failed");
      assertEquals(String(platformRows.at(-1)?.error_message).includes("INVALID_REDDIT_OPTION"), true);

      // r4792583669: Reddit image post without media refuses at creation (400 INVALID_REDDIT_OPTION) and fails at dispatch instead of falling back to self
      const refusalsBeforeRedditImg = recordedRefusals.length;
      const redditImgNoMediaRes = await callCreatePost({
        platforms: ["reddit"],
        account_ids: [ACCOUNTS.reddit.id],
        caption: "Reddit image missing media",
        reddit_subreddit: "deno",
        reddit_post_type: "image",
      });
      assertEquals(redditImgNoMediaRes.status, 400);
      assertEquals((await redditImgNoMediaRes.json()).error_code, "INVALID_REDDIT_OPTION");
      assertEquals(recordedRefusals.length, refusalsBeforeRedditImg + 1);

      resetCaptures();
      const redditImgOkRes = await callCreatePost({
        platforms: ["reddit"],
        account_ids: [ACCOUNTS.reddit.id],
        media_file_ids: [MEDIA_ID],
        caption: "Reddit image with media",
        reddit_subreddit: "deno",
        reddit_post_type: "image",
      });
      assertEquals(redditImgOkRes.status, 201, await redditImgOkRes.clone().text());
      assertEquals(redditSubmitBodies.length, 1);
      assertEquals(redditSubmitBodies[0].kind, "link");

      resetCaptures();
      insertedPosts.push({
        id: POST_ID,
        user_id: OWNER,
        caption: "Stored Reddit image without media",
        platforms: ["reddit"],
        media_file_ids: [],
        scheduled_at: null,
        status: "pending",
        metadata: { selected_account_ids: [ACCOUNTS.reddit.id], reddit_subreddit: "deno", reddit_post_type: "image" },
      });
      currentPost = insertedPosts.at(-1)!;
      const redditImgBadDispatchRes = await runPublish();
      assertEquals(redditImgBadDispatchRes.status, 200);
      assertEquals(redditSubmitBodies.length, 0, "Reddit image without media must fail instead of falling back to self");
      assertEquals(platformRows.at(-1)?.status, "failed");
      assertEquals(String(platformRows.at(-1)?.error_message).includes("INVALID_REDDIT_OPTION"), true);

      // r4792583652: Facebook surface check rejects inherited object keys such as constructor / toString
      for (const inheritedKey of ["constructor", ["toString"]] as const) {
        const refusalsBeforeInherited = recordedRefusals.length;
        const fbInheritedRes = await callCreatePost({
          platforms: ["facebook"],
          account_ids: [ACCOUNTS.facebook.id],
          media_file_ids: [MEDIA_ID],
          caption: "Inherited key check",
          facebook_media_type: inheritedKey,
        });
        assertEquals(fbInheritedRes.status, 400);
        assertEquals((await fbInheritedRes.json()).error_code, "INVALID_REQUEST");
        assertEquals(recordedRefusals.length, refusalsBeforeInherited + 1);
      }

      // r4792583661: Odd stored warning objects without a callable toString classify safely via GET /api/v1/post/:id without throwing
      resetCaptures();
      currentPost = {
        id: POST_ID,
        user_id: OWNER,
        caption: "Odd warning row",
        platforms: ["facebook"],
        media_file_ids: [],
        scheduled_at: null,
        status: "completed",
        metadata: {},
      };
      platformRows = [{
        id: "pp-odd-warn",
        post_id: POST_ID,
        social_account_id: ACCOUNTS.facebook.id,
        platform: "facebook",
        status: "failed",
        platform_post_id: null,
        platform_post_url: null,
        error_message: "upstream failed",
        posted_at: null,
        response_data: { warnings: [{ toString: null }, "First comment failed: raw"] },
      }];
      const oddWarnGetRes = await apiHandler!(new Request(`${ORIGIN}/n8n-api/api/v1/post/${POST_ID}`, {
        method: "GET",
        headers: { "x-api-key": FIXTURE_CALLER },
      }));
      assertEquals(oddWarnGetRes.status, 200, await oddWarnGetRes.clone().text());
      const oddWarnBody = await oddWarnGetRes.json();
      assertEquals(oddWarnBody.post.platform_results[0].warning_codes, ["PLATFORM_WARNING", "FIRST_COMMENT_FAILED"]);

      // F5: YouTube playlist id validates format, persists from MCP -> n8n-api, and dispatches through process-post
      const refusalsBeforePlaylist = recordedRefusals.length;
      const badPlaylistRes = await callCreatePost({
        platforms: ["youtube"],
        account_ids: [ACCOUNTS.youtube.id],
        media_file_ids: [MEDIA_ID],
        caption: "Bad YouTube playlist",
        youtube_made_for_kids: false,
        youtube_contains_synthetic_media: false,
        youtube_playlist_id: "bad!id",
      });
      assertEquals(badPlaylistRes.status, 400);
      assertEquals((await badPlaylistRes.json()).error_code, "INVALID_REQUEST");
      assertEquals(recordedRefusals.length, refusalsBeforePlaylist + 1);

      resetCaptures();
      const mcpYtRes = await callMcp("tools/call", {
        name: "create_post",
        arguments: {
          platforms: ["youtube"],
          account_ids: [ACCOUNTS.youtube.id],
          media_file_ids: [MEDIA_ID],
          caption: "YouTube with playlist via MCP",
          youtube_title: "Playlist Video",
          youtube_made_for_kids: false,
          youtube_contains_synthetic_media: false,
          youtube_playlist_id: "PL1234567890abcdef",
        },
      });
      assertEquals(mcpYtRes.result?.isError, undefined, JSON.stringify(mcpYtRes));
      assertEquals(insertedPosts.at(-1)!.metadata.youtube_playlist_id, "PL1234567890abcdef");
      assertEquals(
        ytPlaylistCalls.some((c) => c.endpoint === "playlists" && c.id === "PL1234567890abcdef"),
        true,
        `Expected YouTube playlist precheck call, got ${JSON.stringify(ytPlaylistCalls)}`,
      );
      assertEquals(
        ytPlaylistCalls.some((c) => c.endpoint === "playlistItems" && c.playlistId === "PL1234567890abcdef" && c.videoId === "ytVideo0001"),
        true,
        `Expected YouTube playlistItems insert call, got ${JSON.stringify(ytPlaylistCalls)}`,
      );

      // Malformed/blank media_base64 entries must reach base64 pre-validation and return 400 INVALID_MEDIA_BASE64
      for (const badBase64 of [["   "], [123]]) {
        const badBase64Res = await callCreatePost({
          platforms: ["facebook"],
          account_ids: [ACCOUNTS.facebook.id],
          caption: "Invalid base64 must not drop silently",
          media_base64: badBase64,
        });
        assertEquals(badBase64Res.status, 400, JSON.stringify(badBase64));
        assertEquals((await badBase64Res.json()).error_code, "INVALID_MEDIA_BASE64");
      }

      const badTikTokBoolForm = new FormData();
      badTikTokBoolForm.set("platforms", "tiktok");
      badTikTokBoolForm.set("account_ids", ACCOUNTS.tiktok.id);
      badTikTokBoolForm.set("caption", "Bad bool form");
      badTikTokBoolForm.set("tiktok_allow_comments", "maybe");
      const badTikTokBoolRes = await apiHandler!(new Request(`${ORIGIN}/n8n-api/api/v1/post`, {
        method: "POST",
        headers: { "x-api-key": FIXTURE_CALLER },
        body: badTikTokBoolForm,
      }));
      assertEquals(badTikTokBoolRes.status, 400);
      assertEquals((await badTikTokBoolRes.json()).error_code, "INVALID_TIKTOK_OPTION");

      // Threads & Bluesky options are persisted when requested (Codex r4788873482)
      const tbRes = await callCreatePost({
        platforms: ["threads", "bluesky"],
        caption: "Threads and Bluesky options",
        scheduled_at: "2099-01-01T12:00:00Z",
        threads_reply_control: "followers",
        threads_location_id: "loc-th-1",
        threads_first_comment: "Thread reply",
        threads_cross_share_to_ig: true,
        threads_cross_share_to_ig_dark_mode: false,
        bluesky_alt_text: "Bsky alt",
        bluesky_language: "en",
        bluesky_embed_link: "https://example.com",
        bluesky_content_warning: "graphic-media",
        bluesky_adult_content: false,
        bluesky_reply_control: "mentioned",
      });
      assertEquals(tbRes.status, 201, await tbRes.clone().text());
      const tbStored = insertedPosts.at(-1)!;
      assertEquals(tbStored.metadata.threads_reply_control, "followers");
      assertEquals(tbStored.metadata.threads_location_id, "loc-th-1");
      assertEquals(tbStored.metadata.threads_first_comment, "Thread reply");
      assertEquals(tbStored.metadata.threads_cross_share_to_ig, true);
      assertEquals(tbStored.metadata.threads_cross_share_to_ig_dark_mode, false);
      assertEquals(tbStored.metadata.bluesky_alt_text, "Bsky alt");
      assertEquals(tbStored.metadata.bluesky_language, "en");
      assertEquals(tbStored.metadata.bluesky_embed_link, "https://example.com");
      assertEquals(tbStored.metadata.bluesky_content_warning, "graphic-media");
      assertEquals(tbStored.metadata.bluesky_adult_content, false);
      assertEquals(tbStored.metadata.bluesky_reply_control, "mentioned");
    });

    // ---- list_posts ownership + limit cap ----
    await test.step("list_posts caps limit at 100 and rejects foreign account_id with 404 before querying platform_posts", async () => {
      resetCaptures();
      const cappedRes = await apiHandler!(new Request(`${ORIGIN}/n8n-api/api/v1/posts?limit=500`, {
        method: "GET",
        headers: { "x-api-key": FIXTURE_CALLER },
      }));
      assertEquals(cappedRes.status, 200);
      const cappedBody = await cappedRes.json();
      assertEquals(cappedBody.limit, 100);
      assertEquals(lastPostsRange, "0-99");

      resetCaptures();
      const foreignRes = await apiHandler!(new Request(`${ORIGIN}/n8n-api/api/v1/posts?account_id=${ACCOUNTS.foreign.id}`, {
        method: "GET",
        headers: { "x-api-key": FIXTURE_CALLER },
      }));
      assertEquals(foreignRes.status, 404);
      assertEquals(platformPostsQueriedForAccount, false);
    });

    // ---- handleTestWebhook synthetic payload + byte cap + success/delivered on non-2xx ----
    await test.step("webhooks/test sends synthetic payload without owner id, stops reading huge bodies, and separates success from delivered", async () => {
      resetCaptures();
      const res = await apiHandler!(new Request(`${ORIGIN}/n8n-api/api/v1/webhooks/test`, {
        method: "POST",
        headers: { "x-api-key": FIXTURE_CALLER, "Content-Type": "application/json" },
        body: JSON.stringify({ webhook_url: "https://hooks.public-fixture.example/huge" }),
      }));
      assertEquals(res.status, 200);
      const body = await res.json();
      assertEquals(body.success, true);
      assertEquals(body.delivered, true);
      assertEquals(body.status, 200);
      assertEquals(webhookReceivedPayloads.length, 1);
      assertEquals(JSON.stringify(webhookReceivedPayloads).includes(OWNER), false);
      assertEquals(readerCanceled, true);
      assertEquals(hugeBodyChunksRead <= 5, true, `Expected early stream cancel, read ${hugeBodyChunksRead} chunks`);

      resetCaptures();
      const non2xxRes = await apiHandler!(new Request(`${ORIGIN}/n8n-api/api/v1/webhooks/test`, {
        method: "POST",
        headers: { "x-api-key": FIXTURE_CALLER, "Content-Type": "application/json" },
        body: JSON.stringify({ webhook_url: "https://hooks.public-fixture.example/fail502" }),
      }));
      assertEquals(non2xxRes.status, 200);
      const non2xxBody = await non2xxRes.json();
      assertEquals(non2xxBody.success, true);
      assertEquals(non2xxBody.delivered, false);
      assertEquals(non2xxBody.status, 502);
      assertEquals(non2xxBody.error_code, "WEBHOOK_HTTP_ERROR");
      assertEquals(webhookReceivedPayloads.length, 1);
    });
  } finally {
    globalThis.fetch = prevFetch;
    Deno.serve = prevServe;
    Deno.resolveDns = prevResolveDns;
    for (const [k, v] of prevEnv) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});
