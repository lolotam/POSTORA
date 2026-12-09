import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

const ORIGIN = "https://fb-reel-media-fixture.invalid";
const OWNER = "e1000000-0000-4000-8000-000000000031";
const ACCOUNT = "e2000000-0000-4000-8000-000000000031";
const POST = "e3000000-0000-4000-8000-000000000031";
const IMAGE_ID = "e4000000-0000-4000-8000-000000000001";
const VIDEO_ID = "e4000000-0000-4000-8000-000000000002";
const SERVICE = "fixture-service";

type Handler = (request: Request) => Response | Promise<Response>;

Deno.test("Facebook Reel dispatch selects the first video media URL when [image, video] are attached (metadata, mime_type, or video extension)", async () => {
  const previousFetch = globalThis.fetch;
  const previousServe = Deno.serve;
  const environment = new Map(
    ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY"].map((k) => [k, Deno.env.get(k)]),
  );
  Deno.env.set("SUPABASE_URL", ORIGIN);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE);
  Deno.env.set("SUPABASE_ANON_KEY", "fixture-anon");

  const videoVariants = [
    {
      name: "explicit file_type and mime_type without extension",
      cover_file_path: "https://media-fixture.invalid/cover-image.jpg",
      file_path: "https://media-fixture.invalid/reel-stream-asset",
      file_type: "video",
      mime_type: "video/mp4",
    },
    {
      name: "image row with video-like URL does not beat explicit video row",
      cover_file_path: "https://media-fixture.invalid/cover-looks-like.mp4",
      file_path: "https://media-fixture.invalid/real-reel-asset",
      file_type: "video",
      mime_type: null,
    },
    {
      name: "mime_type video/* without file_type or extension",
      cover_file_path: "https://media-fixture.invalid/cover-image.jpg",
      file_path: "https://media-fixture.invalid/reel-mime-only",
      file_type: null,
      mime_type: "video/quicktime",
    },
    {
      name: "legacy .ogv extension without file_type or mime_type",
      cover_file_path: "https://media-fixture.invalid/cover-image.jpg",
      file_path: "https://media-fixture.invalid/reel-legacy.ogv",
      file_type: null,
      mime_type: null,
    },
  ];

  let currentVideoVariant = videoVariants[0];
  const downloadedUrls: string[] = [];
  const settledRows: Array<Record<string, unknown>> = [];
  let post = {
    id: POST,
    user_id: OWNER,
    caption: "Reel with cover image and video",
    status: "pending",
    platforms: ["facebook"],
    created_at: new Date().toISOString(),
    media_file_ids: [IMAGE_ID, VIDEO_ID],
    metadata: { selected_account_ids: [ACCOUNT], facebook_post_type: "reel" },
  };

  let handler: Handler | undefined;

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.hostname === "media-fixture.invalid") {
      downloadedUrls.push(url.toString());
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "content-type": "video/mp4" },
      });
    }

    if (url.hostname === "graph.facebook.com") {
      if (url.pathname.endsWith("/video_reels")) {
        const body = await request.json() as Record<string, unknown>;
        if (body.upload_phase === "start") {
          return Response.json({
            video_id: "fb-reel-vid-1",
            upload_url: "https://rupload.facebook.com/video-upload/v18.0/fb-reel-vid-1",
          });
        }
        return Response.json({ success: true, video_id: "fb-reel-vid-1" });
      }
      return Response.json({});
    }

    if (url.hostname === "rupload.facebook.com") {
      return Response.json({ success: true });
    }

    assertEquals(url.origin, ORIGIN, `Unexpected fetch origin ${url.origin}`);
    const table = url.pathname.replace("/rest/v1/", "");
    if (table === "rpc/claim_post_processing") {
      // The claim of the database: it moves the row to `processing` under the
      // lock of the row and answers with the snapshot of the row.
      const payload = await request.json() as Record<string, unknown>;
      if (payload.p_post_id !== POST) return Response.json({ status: "refused", reason: "not_found" });
      const row = post as unknown as Record<string, unknown>;
      if (!["pending", "scheduled"].includes(String(row.status))) {
        return Response.json({ status: "refused", reason: "not_claimable" });
      }
      row.status = "processing";
      return Response.json({
        status: "claimed",
        user_id: row.user_id,
        platforms: row.platforms,
        metadata: row.metadata,
        scheduled_at: row.scheduled_at ?? null,
        publish_requested_at: row.publish_requested_at ?? null,
        retry_request_at: row.retry_request_at ?? null,
        processing_started_at: null,
        reservation_at: row.reservation_at ?? null,
        tiktok_reserved_account_ids: row.tiktok_reserved_account_ids ?? null,
        tiktok_allowlist_enforced: false,
      });
    }
    if (table === "posts") {
      if (request.method === "PATCH") {
        Object.assign(post, await request.json());
        return Response.json([{ id: POST }]);
      }
      return Response.json(post);
    }
    if (table === "media_files") {
      return Response.json([
        {
          id: IMAGE_ID,
          user_id: OWNER,
          file_path: currentVideoVariant.cover_file_path,
          file_type: "image",
          storage_bucket: "openinary",
          mime_type: "image/jpeg",
        },
        {
          id: VIDEO_ID,
          user_id: OWNER,
          file_path: currentVideoVariant.file_path,
          file_type: currentVideoVariant.file_type,
          storage_bucket: "openinary",
          mime_type: currentVideoVariant.mime_type,
        },
      ]);
    }
    if (table === "media_file_providers") return Response.json([]);
    if (table === "app_settings") {
      return Response.json(
        url.searchParams.get("key") === "eq.cdn_storage"
          ? { value: { read_preference: "openinary", openinary: { serverUrl: "https://media-fixture.invalid" } } }
          : null,
      );
    }
    if (table === "social_accounts") {
      return Response.json([{
        id: ACCOUNT,
        user_id: OWNER,
        platform: "facebook",
        platform_user_id: "fb-page-1",
        platform_username: "fb_page",
        access_token: "fb-t1",
        is_active: true,
        auth_provider: "native",
        account_metadata: { type: "page" },
      }]);
    }
    if (table === "rpc/partner_settle_platform_post") {
      settledRows.push(await request.json());
      post.status = "completed";
      return Response.json({ platform_post_id: "result-1", recorded: true });
    }
    if (table === "platform_posts") return Response.json([]);
    if (table === "system_logs") return new Response(null, { status: 201 });
    if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
    if (["user_rate_limits", "user_subscriptions", "tier_rate_limits", "rate_limit_settings"].includes(table)) {
      return Response.json([]);
    }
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
    await import("./index.ts?fb-reel-media-test");
    Deno.serve = previousServe;
    assert(handler);

    for (const variant of videoVariants) {
      currentVideoVariant = variant;
      downloadedUrls.length = 0;
      settledRows.length = 0;
      post = {
        id: POST,
        user_id: OWNER,
        caption: "Reel with cover image and video",
        status: "pending",
        platforms: ["facebook"],
        created_at: new Date().toISOString(),
        media_file_ids: [IMAGE_ID, VIDEO_ID],
        metadata: { selected_account_ids: [ACCOUNT], facebook_post_type: "reel" },
      };

      const response = await handler(
        new Request(`${ORIGIN}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE}` },
          body: JSON.stringify({ post_id: POST }),
        }),
      );

      assertEquals(response.status, 200, `${variant.name}: ${await response.clone().text()}`);
      assertEquals(downloadedUrls, [variant.file_path], variant.name);
      assertEquals(settledRows.length, 1, variant.name);
      assertEquals(settledRows[0].p_status, "success", variant.name);
    }
  } finally {
    globalThis.fetch = previousFetch;
    Deno.serve = previousServe;
    for (const [key, previous] of environment) {
      if (previous === undefined) Deno.env.delete(key);
      else Deno.env.set(key, previous);
    }
  }
});
