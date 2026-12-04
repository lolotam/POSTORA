import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { MEDIA_URL_NOT_ALLOWED } from "../_shared/mediaUrlSecurity.ts";

const SUPABASE_ORIGIN = "https://cloudinary-upload-fixture.invalid";
const SERVICE_KEY = "fixture-service-role-key";
const USER_ID = "f1000000-0000-4000-8000-000000000001";
const MEDIA_ID = "f2000000-0000-4000-8000-000000000001";

type ServeHandler = (req: Request) => Response | Promise<Response>;

function setFixtureEnv() {
  const keys = [
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "CLOUDINARY_CLOUD_NAME",
    "CLOUDINARY_API_KEY",
    "CLOUDINARY_API_SECRET",
    "OPENINARY_SERVER_URL",
    "OPENINARY_API_KEY",
  ];
  const prev = new Map(keys.map((k) => [k, Deno.env.get(k)]));
  Deno.env.set("SUPABASE_URL", SUPABASE_ORIGIN);
  Deno.env.set("SUPABASE_ANON_KEY", "fixture-anon-key");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE_KEY);
  Deno.env.set("CLOUDINARY_CLOUD_NAME", "fixture-cloud");
  Deno.env.set("CLOUDINARY_API_KEY", "fixture-api-key");
  Deno.env.set("CLOUDINARY_API_SECRET", "fixture-api-secret");
  Deno.env.delete("OPENINARY_SERVER_URL");
  Deno.env.delete("OPENINARY_API_KEY");
  return () => {
    for (const [k, v] of prev) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  };
}

function createSupabaseFetchHandler(state: {
  systemLogs: Array<Record<string, unknown>>;
  insertedMedia: Array<Record<string, unknown>>;
  quotaRemaining?: number;
  writeProviders?: string[];
  recentCandidates?: Array<Record<string, unknown>>;
  mediaSelectUrls?: string[];
}) {
  return async (request: Request, url: URL): Promise<Response> => {
    const path = url.pathname;
    if (path === "/rest/v1/profiles") {
      return Response.json({ id: USER_ID, email: "user@example.com" });
    }
    if (path === "/rest/v1/system_logs" && request.method === "POST") {
      state.systemLogs.push(await request.json());
      return new Response(null, { status: 201 });
    }
    if (path === "/rest/v1/app_settings") {
      const keyFilter = url.searchParams.get("key");
      if (keyFilter === "eq.cdn_storage") {
        const providers = state.writeProviders ?? ["cloudinary"];
        return Response.json({
          value: {
            write_policy: { providers, required: providers },
            read_preference: providers[0],
            openinary: { enabled: providers.includes("openinary") },
          },
        });
      }
      if (keyFilter === "eq.media_upload_limits") {
        return Response.json({ value: { image_max_mb: 20, video_max_mb: 500 } });
      }
      return Response.json(null);
    }
    if (path === "/rest/v1/rpc/media_upload_quota_remaining") {
      return Response.json(state.quotaRemaining ?? 10);
    }
    if (path === "/rest/v1/rpc/effective_user_quotas") {
      return Response.json({ max_media_uploads_per_day: 5 });
    }
    if (path === "/rest/v1/rpc/next_media_seq") {
      return Response.json(1);
    }
    if (path === "/rest/v1/media_files") {
      if (request.method === "GET") {
        state.mediaSelectUrls?.push(url.search);
        return Response.json(state.recentCandidates ?? []);
      }
      if (request.method === "PATCH") {
        return new Response(null, { status: 204 });
      }
      if (request.method === "POST") {
        state.insertedMedia.push(await request.json());
        return Response.json({ id: MEDIA_ID });
      }
    }
    if (path === "/rest/v1/media_file_providers") {
      return request.method === "POST"
        ? new Response(null, { status: 201 })
        : Response.json([]);
    }
    throw new Error(`Unexpected Supabase request: ${request.method} ${url.pathname}`);
  };
}

Deno.test("handleCloudinaryUpload ingests single-use externalUrl once and uploads Blob bytes to Cloudinary, and logs initial SSRF refusals", async () => {
  const prevFetch = globalThis.fetch;
  const prevServe = Deno.serve;
  const prevDns = Deno.resolveDns;
  const restoreEnv = setFixtureEnv();

  let handler: ServeHandler | undefined;
  const state = {
    systemLogs: [] as Array<Record<string, unknown>>,
    insertedMedia: [] as Array<Record<string, unknown>>,
    originHeadCount: 0,
    originGetCount: 0,
    cloudinaryUploads: [] as Array<{ url: string; fileEntry: unknown; fileType: string }>,
  };
  const handleSupabase = createSupabaseFetchHandler(state);

  Deno.resolveDns = ((_host: string, rt: Deno.RecordType) =>
    Promise.resolve(rt === "A" ? ["93.184.216.34"] : [])) as unknown as typeof Deno.resolveDns;

  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.origin === SUPABASE_ORIGIN) {
      return await handleSupabase(request, url);
    }

    if (url.hostname === "signed.example.com") {
      if (request.method === "HEAD") {
        state.originHeadCount++;
        return new Response(null, { status: 405 });
      }
      state.originGetCount++;
      if (state.originGetCount > 1) {
        return new Response("Gone", { status: 410 });
      }
      return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
    }

    if (url.hostname === "cdn.example.com") {
      return new Response(mp4Bytes, { status: 200, headers: { "content-type": "video/mp4" } });
    }

    if (url.hostname === "api.cloudinary.com") {
      const form = await request.formData();
      const fileEntry = form.get("file");
      state.cloudinaryUploads.push({
        url: url.pathname,
        fileEntry,
        fileType: fileEntry instanceof Blob ? fileEntry.type : typeof fileEntry,
      });
      return Response.json({
        secure_url: "https://res.cloudinary.com/fixture-cloud/upload/v1/asset",
        public_id: String(form.get("public_id")),
        bytes: fileEntry instanceof Blob ? fileEntry.size : 0,
        format: url.pathname.includes("/video/") ? "mp4" : "png",
      });
    }

    throw new Error(`Unexpected fetch: ${request.method} ${url.toString()}`);
  };

  try {
    Deno.serve = ((registered: ServeHandler) => {
      handler = registered;
      return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
    }) as typeof Deno.serve;
    await import("./index.ts?cloudinary-upload-test");
    Deno.serve = prevServe;
    assert(handler);

    // 1. Single-use signed URL -> origin gets 1 GET total, Cloudinary receives Blob (not externalUrl)
    const singleUseUrl = "https://signed.example.com/single-use?sig=secret-one-time";
    const singleUseRes = await handler(
      new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${SERVICE_KEY}`,
        },
        body: JSON.stringify({
          userId: USER_ID,
          externalUrl: singleUseUrl,
          fileName: "uuid-only",
          fileType: "image",
        }),
      }),
    );
    assertEquals(singleUseRes.status, 200);
    const singleUseBody = await singleUseRes.json();
    assertEquals(singleUseBody.success, true);
    assertEquals(singleUseBody.storedIn, ["cloudinary"]);
    assertEquals(state.originHeadCount, 0);
    assertEquals(state.originGetCount, 1);
    assertEquals(state.cloudinaryUploads.length, 1);
    assertEquals(state.cloudinaryUploads[0].fileEntry instanceof Blob, true);
    assertEquals(state.cloudinaryUploads[0].fileType, "image/png");
    assertEquals(typeof state.cloudinaryUploads[0].fileEntry === "string", false);

    // 2. Misleading /preview.jpg (or /asset.v1.bin) serving MP4 bytes uploads as video/mp4 Blob
    const misleadingRes = await handler(
      new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${SERVICE_KEY}`,
        },
        body: JSON.stringify({
          userId: USER_ID,
          externalUrl: "https://cdn.example.com/asset.v1.bin",
          fileName: "asset.v1.bin",
          fileType: "image",
        }),
      }),
    );
    assertEquals(misleadingRes.status, 200);
    assertEquals(state.cloudinaryUploads[1].url.includes("/video/upload"), true);
    assertEquals(state.cloudinaryUploads[1].fileType, "video/mp4");
    assertEquals(state.insertedMedia.length, 2);
    assertEquals(state.insertedMedia[0].file_type, "image");
    assertEquals(state.insertedMedia[1].file_type, "video");

    // 3. Initial assertPublicMediaUrl refusal writes a refusal log row without leaking caller URL
    const ssrfRes = await handler(
      new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${SERVICE_KEY}`,
        },
        body: JSON.stringify({
          userId: USER_ID,
          externalUrl: "http://127.0.0.1/internal.jpg?secret=dont-log-me",
          fileName: "internal.jpg",
          fileType: "image",
        }),
      }),
    );
    assertEquals(ssrfRes.status, 400);
    const ssrfBody = await ssrfRes.json();
    assertEquals(ssrfBody.code, MEDIA_URL_NOT_ALLOWED);
    assertEquals(state.systemLogs.length, 1);
    assertEquals(state.systemLogs[0].source, "cloudinary-upload");
    assertEquals(state.systemLogs[0].user_id, USER_ID);
    assertEquals((state.systemLogs[0].metadata as Record<string, unknown>).reason, MEDIA_URL_NOT_ALLOWED);
    assertEquals(JSON.stringify(state.systemLogs[0]).includes("dont-log-me"), false);

    // 4. Deduplication rejects same filename + same size when resolved file_type/mime_type differ (ghHN)
    const dedupeState = {
      systemLogs: [] as Array<Record<string, unknown>>,
      insertedMedia: [] as Array<Record<string, unknown>>,
      mediaSelectUrls: [] as string[],
      recentCandidates: [
        {
          id: "wrong-type-candidate",
          file_path: "https://res.cloudinary.com/fixture-cloud/image/upload/v1/old",
          cloudinary_public_id: "old_img",
          file_size: mp4Bytes.length,
          file_type: "image",
          mime_type: "image/png",
          platforms: [],
          social_account_ids: [],
        },
      ],
    };
    const dedupeSupabase = createSupabaseFetchHandler(dedupeState);
    const prevFetchForDedupe = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === SUPABASE_ORIGIN) return await dedupeSupabase(request, url);
      return await prevFetchForDedupe(request);
    };
    const nonMatchingRes = await handler(
      new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${SERVICE_KEY}`,
        },
        body: JSON.stringify({
          userId: USER_ID,
          externalUrl: "https://cdn.example.com/asset.v1.bin",
          fileName: "asset.v1.bin",
          fileType: "image",
        }),
      }),
    );
    assertEquals(nonMatchingRes.status, 200);
    const nonMatchingBody = await nonMatchingRes.json();
    assertEquals(nonMatchingBody.isDuplicate, false);
    assertEquals(dedupeState.insertedMedia.length, 1);
    assertEquals(dedupeState.mediaSelectUrls.some((q) => q.includes("file_type=eq.video") && q.includes("mime_type=eq.video")), true);

    // 5. Early post-prefix refusal on streamed externalUrl cancels reader and aborts fetch cleanly (ghHC)
    Deno.env.set("OPENINARY_SERVER_URL", "https://openinary-fixture.invalid");
    Deno.env.set("OPENINARY_API_KEY", "fixture-openinary-key");
    let streamCanceled = false;
    let fetchAborted = false;
    let prefixSent = false;
    const quotaState = {
      systemLogs: [] as Array<Record<string, unknown>>,
      insertedMedia: [] as Array<Record<string, unknown>>,
      quotaRemaining: 0,
      writeProviders: ["openinary", "cloudinary"],
    };
    const quotaSupabase = createSupabaseFetchHandler(quotaState);
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === SUPABASE_ORIGIN) return await quotaSupabase(request, url);
      if (url.hostname === "stream-refusal.example.com") {
        init?.signal?.addEventListener("abort", () => {
          fetchAborted = true;
        });
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!prefixSent) {
              prefixSent = true;
              const prefix = new Uint8Array(4096);
              prefix.set(mp4Bytes, 0);
              controller.enqueue(prefix);
              return;
            }
            return new Promise(() => {});
          },
          cancel() {
            streamCanceled = true;
          },
        });
        return new Response(body, {
          status: 200,
          headers: {
            "content-type": "video/mp4",
            "content-length": String(15 * 1024 * 1024),
          },
        });
      }
      throw new Error(`Unexpected fetch during stream refusal: ${request.method} ${url.toString()}`);
    };
    const quotaStreamRes = await handler(
      new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${SERVICE_KEY}`,
        },
        body: JSON.stringify({
          userId: USER_ID,
          externalUrl: "https://stream-refusal.example.com/huge.mp4",
          fileName: "huge.mp4",
          fileType: "video",
        }),
      }),
    );
    assertEquals(quotaStreamRes.status, 429);
    assertEquals(streamCanceled, true);
    assertEquals(fetchAborted, true);
  } finally {
    globalThis.fetch = prevFetch;
    Deno.serve = prevServe;
    Deno.resolveDns = prevDns;
    restoreEnv();
  }
});
