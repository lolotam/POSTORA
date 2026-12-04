import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { handleCreatePost, handleUploadMedia } from "./index.ts";
import { isUploadedMediaVideo, parseStrictMediaBase64, parseStrictMediaUrls, probeMediaUrlBatch } from "./mediaIntake.ts";
import { MEDIA_URL_NOT_ALLOWED, MEDIA_URL_TIMEOUT, MEDIA_URL_TOO_LARGE, MediaUrlSecurityError } from "../_shared/mediaUrlSecurity.ts";
import { safeFetchExternal } from "../cloudinary-upload/urlIngest.ts";
import { resolveUpload } from "../cloudinary-upload/uploadPolicy.ts";

const ORIGIN = "https://postora-fixture.invalid";
const OWNER = "a1000000-0000-4000-8000-000000000001";
const OTHER_OWNER = "a1000000-0000-4000-8000-000000000002";
const ACCOUNT = "a2000000-0000-4000-8000-000000000001";
const VIDEO_ID = "a3000000-0000-4000-8000-000000000001";
const IMAGE_ID = "a3000000-0000-4000-8000-000000000002";
const FOREIGN_VIDEO_ID = "a3000000-0000-4000-8000-000000000003";
const STALE_ID = "a3000000-0000-4000-8000-000000000099";
const UPLOADED_VIDEO_ID = "a4000000-0000-4000-8000-000000000001";
const UPLOADED_IMAGE_ID = "a4000000-0000-4000-8000-000000000002";

interface MediaRow {
  id: string;
  user_id: string;
  file_type: string | null;
  mime_type: string | null;
  file_path: string;
}

function createFixtureSupabase(options: {
  mediaRows?: MediaRow[];
  mediaLookupError?: boolean;
  onCloudinaryUpload?: (
    body: Record<string, unknown>,
    callIndex: number,
  ) => { id: string; fileType: string | null; mimeType?: string | null; error?: string; code?: string };
} = {}) {
  const refusals: Array<Record<string, unknown>> = [];
  const insertedPosts: Array<Record<string, unknown>> = [];
  const cloudinaryPayloads: Array<Record<string, unknown>> = [];
  const rows: MediaRow[] = options.mediaRows ?? [
    {
      id: VIDEO_ID,
      user_id: OWNER,
      file_type: "video",
      mime_type: "video/mp4",
      file_path: "https://cdn.example.com/clip.mp4",
    },
    {
      id: IMAGE_ID,
      user_id: OWNER,
      file_type: "image",
      mime_type: "image/jpeg",
      file_path: "https://cdn.example.com/photo.jpg",
    },
    {
      id: FOREIGN_VIDEO_ID,
      user_id: OTHER_OWNER,
      file_type: "video",
      mime_type: "video/mp4",
      file_path: "https://cdn.example.com/other-user-clip.mp4",
    },
  ];
  const uploadedStore = new Map<string, MediaRow>();

  const supabase = {
    rpc: (_fn: string) => Promise.resolve({ data: true, error: null }),
    functions: {
      invoke: (_name: string, opts: { body: Record<string, unknown> }) => {
        const callIndex = cloudinaryPayloads.length;
        cloudinaryPayloads.push(opts.body);
        const uploaded = options.onCloudinaryUpload
          ? options.onCloudinaryUpload(opts.body, callIndex)
          : {
            id: opts.body.fileType === "video" ? UPLOADED_VIDEO_ID : UPLOADED_IMAGE_ID,
            fileType: String(opts.body.fileType || "image"),
            mimeType: opts.body.fileType === "video" ? "video/mp4" : "image/jpeg",
          };
        if (uploaded.error) {
          return Promise.resolve({
            data: { success: false, error: uploaded.error, ...(uploaded.code ? { code: uploaded.code } : {}) },
            error: null,
          });
        }
        uploadedStore.set(uploaded.id, {
          id: uploaded.id,
          user_id: OWNER,
          file_type: uploaded.fileType,
          mime_type: uploaded.mimeType === undefined
            ? (uploaded.fileType === "video" ? "video/mp4" : uploaded.fileType ? "image/jpeg" : null)
            : uploaded.mimeType,
          file_path: String(opts.body.externalUrl || "https://cdn.example.com/uploaded"),
        });
        return Promise.resolve({
          data: { success: true, mediaFileId: uploaded.id, url: "https://cdn.example.com/stored" },
          error: null,
        });
      },
    },
    from: (table: string) => {
      if (table === "system_logs") {
        return {
          insert: (row: Record<string, unknown>) => {
            refusals.push(row);
            return Promise.resolve({ error: null });
          },
        };
      }
      if (table === "social_accounts") {
        const result = [{ id: ACCOUNT, platform: "facebook", platform_user_id: "pg-1", account_metadata: {} }];
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => Promise.resolve({ data: result, error: null }),
          then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: result, error: null }).then(resolve),
        };
        return chain;
      }
      if (table === "media_files") {
        const filters: { userId?: string; ids?: string[]; id?: string } = {};
        const chain = {
          select: () => chain,
          eq: (col: string, val: unknown) => {
            if (col === "user_id") filters.userId = String(val);
            if (col === "id") filters.id = String(val);
            return chain;
          },
          in: (_col: string, vals: string[]) => {
            filters.ids = vals;
            if (options.mediaLookupError) {
              return Promise.resolve({ data: null, error: { message: "statement timeout" } });
            }
            const matched = rows.filter(
              (r) =>
                (!filters.userId || r.user_id === filters.userId) &&
                (!filters.ids || filters.ids.includes(r.id)),
            );
            return Promise.resolve({ data: matched, error: null });
          },
          single: () => {
            const found = (filters.id ? uploadedStore.get(filters.id) : undefined) ?? rows[0];
            return Promise.resolve({ data: found, error: null });
          },
        };
        return chain;
      }
      if (table === "posts") {
        return {
          insert: (row: Record<string, unknown>) => {
            insertedPosts.push(row);
            return {
              select: () => ({
                single: () => Promise.resolve({ data: { ...row, id: "post-1" }, error: null }),
              }),
            };
          },
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  };

  return { supabase, refusals, insertedPosts, cloudinaryPayloads };
}

function postRequest(body: Record<string, unknown>): Request {
  return new Request(`${ORIGIN}/functions/v1/n8n-api/api/v1/post`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

Deno.test("parseStrictMediaUrls preserves Cloudinary path commas (including single-option segments) and query-bearing URLs while rejecting malformed inputs", () => {
  assertEquals(
    parseStrictMediaUrls("https://res.cloudinary.com/demo/image/upload/c_fill,w_300/sample.jpg", undefined),
    { ok: true, urls: ["https://res.cloudinary.com/demo/image/upload/c_fill,w_300/sample.jpg"] },
  );
  assertEquals(
    parseStrictMediaUrls("https://res.cloudinary.com/demo/image/upload/c_fill/w_100,h_100/sample.jpg", undefined),
    { ok: true, urls: ["https://res.cloudinary.com/demo/image/upload/c_fill/w_100,h_100/sample.jpg"] },
  );
  assertEquals(
    parseStrictMediaUrls("https://res.cloudinary.com/demo/image/upload/v1234/c_fill/w_100,h_100/q_auto/sample.jpg", undefined),
    { ok: true, urls: ["https://res.cloudinary.com/demo/image/upload/v1234/c_fill/w_100,h_100/q_auto/sample.jpg"] },
  );
  assertEquals(
    parseStrictMediaUrls(
      "https://res.cloudinary.com/demo/image/upload/c_fill/w_100,h_100/a.jpg,https://res.cloudinary.com/demo/image/upload/c_scale/w_200,h_200/b.jpg",
      undefined,
    ),
    {
      ok: true,
      urls: [
        "https://res.cloudinary.com/demo/image/upload/c_fill/w_100,h_100/a.jpg",
        "https://res.cloudinary.com/demo/image/upload/c_scale/w_200,h_200/b.jpg",
      ],
    },
  );
  const queryBearingUrl = "https://media.example.com/clip.mp4?sources=https://first.example.com/a,https://second.example.com/b";
  assertEquals(
    parseStrictMediaUrls(queryBearingUrl, undefined),
    { ok: true, urls: [queryBearingUrl] },
  );
  assertEquals(
    parseStrictMediaUrls(undefined, queryBearingUrl),
    { ok: true, urls: [queryBearingUrl] },
  );
  assertEquals(
    parseStrictMediaUrls(undefined, "https://cdn.example.com/a.mp4,https://cdn.example.com/b.mp4"),
    { ok: true, urls: ["https://cdn.example.com/a.mp4,https://cdn.example.com/b.mp4"] },
  );
  assertEquals(
    parseStrictMediaUrls("https://example.com/a.jpg,missing-scheme", undefined),
    {
      ok: false,
      errorCode: "INVALID_MEDIA_URL",
      error: 'Invalid media URL: "[invalid-url]".',
    },
  );
  assertEquals(parseStrictMediaUrls([], undefined), { ok: true, urls: [] });
  assertEquals(parseStrictMediaUrls("[]", undefined), { ok: true, urls: [] });

  for (const bad of [[123], [""], ["   "], [null], [false], false, 0, "", {}, "[123]", "[unclosed"]) {
    const res = parseStrictMediaUrls(bad, undefined);
    assertEquals(res.ok, false, `Expected malformed rejection for ${JSON.stringify(bad)}`);
  }
  assertEquals(parseStrictMediaBase64(false), [false]);
  assertEquals(parseStrictMediaBase64(0), [0]);
  assertEquals(parseStrictMediaBase64(""), [""]);
});

Deno.test("handleCreatePost rejects SSRF destinations and mixed failing batches before uploading while letting cloudinary-upload enforce redirect/timeout/404", async () => {
  const prevFetch = globalThis.fetch;
  const prevDns = Deno.resolveDns;
  const prevEnv = new Map(["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"].map((k) => [k, Deno.env.get(k)]));
  Deno.env.set("SUPABASE_URL", ORIGIN);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture-service");

  const fetchedTargets: string[] = [];
  Deno.resolveDns = ((host: string, recordType: Deno.RecordType) => {
    if (host === "private-dns.example.com") {
      return Promise.resolve(recordType === "A" ? ["127.0.0.1"] : []) as Promise<never>;
    }
    if (host === "mapped-dns.example.com") {
      return Promise.resolve(recordType === "AAAA" ? ["::ffff:10.0.0.5"] : []) as Promise<never>;
    }
    return Promise.resolve(recordType === "A" ? ["93.184.216.34"] : []) as Promise<never>;
  }) as unknown as typeof Deno.resolveDns;

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    fetchedTargets.push(url);
    if (url === "https://redirect-private.example.com/clip.mp4") {
      return Promise.resolve(
        new Response(null, { status: 302, headers: { location: "http://127.0.0.1/secret" } }),
      );
    }
    if (url === "https://large-video.example.com/huge.mp4") {
      if (init?.method === "HEAD") return Promise.resolve(new Response(null, { status: 405 }));
      return Promise.resolve(
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": String(20 * 1024 * 1024) },
        }),
      );
    }
    if (url === "https://timeout.example.com/slow.mp4") {
      return Promise.reject(new DOMException("Probe timed out", "TimeoutError"));
    }
    if (url === "https://cdn.example.com/ok.jpg") {
      return Promise.resolve(
        new Response(null, { status: 200, headers: { "content-type": "image/jpeg" } }),
      );
    }
    if (url === "https://cdn.example.com/missing.jpg") {
      return Promise.resolve(new Response(null, { status: 404 }));
    }
    throw new Error(`Unexpected fetch to ${url}`);
  }) as typeof fetch;

  try {
    // 1. Static and DNS-level SSRF checks fail upfront with zero HTTP fetch and zero cloudinary-upload calls
    const upfrontCases: Array<{ name: string; mediaUrls: unknown; expectedCode: string; extra?: Record<string, unknown> }> = [
      { name: "private IPv4", mediaUrls: ["http://127.0.0.1/a.jpg"], expectedCode: "MEDIA_URL_NOT_ALLOWED" },
      { name: "private IPv6", mediaUrls: ["http://[::1]/a.jpg"], expectedCode: "MEDIA_URL_NOT_ALLOWED" },
      { name: "mapped IPv6", mediaUrls: ["http://[::ffff:169.254.169.254]/a.jpg"], expectedCode: "MEDIA_URL_NOT_ALLOWED" },
      { name: "DNS private IPv4", mediaUrls: ["https://private-dns.example.com/a.jpg"], expectedCode: "MEDIA_URL_NOT_ALLOWED" },
      { name: "DNS mapped IPv6", mediaUrls: ["https://mapped-dns.example.com/a.jpg"], expectedCode: "MEDIA_URL_NOT_ALLOWED" },
      { name: "credentials URL", mediaUrls: ["https://user:secret@cdn.example.com/a.jpg"], expectedCode: "MEDIA_URL_NOT_ALLOWED" },
      { name: "non-http scheme", mediaUrls: ["ftp://cdn.example.com/a.jpg"], expectedCode: "MEDIA_URL_NOT_ALLOWED" },
      {
        name: "mixed valid URL followed by SSRF URL must not upload item 1",
        mediaUrls: ["https://cdn.example.com/ok.jpg", "http://127.0.0.1/internal.jpg"],
        expectedCode: "MEDIA_URL_NOT_ALLOWED",
      },
      {
        name: "mixed valid media_file_ids with unsafe URL must still refuse",
        mediaUrls: ["http://10.0.0.1/internal.jpg"],
        expectedCode: "MEDIA_URL_NOT_ALLOWED",
        extra: { media_file_ids: [IMAGE_ID] },
      },
    ];

    for (const c of upfrontCases) {
      fetchedTargets.length = 0;
      const { supabase, refusals, insertedPosts, cloudinaryPayloads } = createFixtureSupabase();
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: c.name,
          scheduled_at: "2099-01-01T12:00:00Z",
          media_urls: c.mediaUrls,
          ...(c.extra ?? {}),
        },
        "UTC",
      );
      assertEquals(res.status, 400, c.name);
      const body = await res.json();
      assertEquals(body.error_code, c.expectedCode, c.name);
      assertEquals(insertedPosts.length, 0, c.name);
      assertEquals(cloudinaryPayloads.length, 0, c.name);
      assertEquals(refusals.length, 1, c.name);
      assertEquals((refusals[0].metadata as Record<string, unknown>).code, c.expectedCode, c.name);
      assertEquals(fetchedTargets, [], c.name);
    }

    // 2. Downstream cloudinary-upload SSRF redirect, timeout, and 404 errors propagate coded 400s
    const downstreamCases: Array<{
      name: string;
      mediaUrls: string[];
      expectedCode: string;
      onCloudinaryUpload: (body: Record<string, unknown>) => { id: string; fileType: string | null; error?: string; code?: string };
    }> = [
      {
        name: "redirect to private IP",
        mediaUrls: ["https://redirect-private.example.com/clip.mp4"],
        expectedCode: "MEDIA_URL_NOT_ALLOWED",
        onCloudinaryUpload: () => ({ id: "", fileType: null, code: MEDIA_URL_NOT_ALLOWED, error: "External URL rejected" }),
      },
      {
        name: "timeout fetch",
        mediaUrls: ["https://timeout.example.com/slow.mp4"],
        expectedCode: "MEDIA_URL_TIMEOUT",
        onCloudinaryUpload: () => ({ id: "", fileType: null, code: MEDIA_URL_TIMEOUT, error: "Timed out fetching external URL" }),
      },
      {
        name: "404 URL",
        mediaUrls: ["https://cdn.example.com/missing.jpg"],
        expectedCode: "MEDIA_UPLOAD_FAILED",
        onCloudinaryUpload: () => ({ id: "", fileType: null, error: "Could not fetch the external file" }),
      },
    ];
    for (const c of downstreamCases) {
      const { supabase, refusals, insertedPosts } = createFixtureSupabase({
        onCloudinaryUpload: (body) => c.onCloudinaryUpload(body),
      });
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: c.name,
          scheduled_at: "2099-01-01T12:00:00Z",
          media_urls: c.mediaUrls,
        },
        "UTC",
      );
      assertEquals(res.status, 400, c.name);
      const body = await res.json();
      assertEquals(body.error_code, c.expectedCode, c.name);
      assertEquals(insertedPosts.length, 0, c.name);
      assertEquals(refusals.length, 1, c.name);
    }

    // Large (>10 MiB) video URL reaches cloudinary-upload without pre-probe fetch
    fetchedTargets.length = 0;
    const largeOk = createFixtureSupabase();
    const largeRes = await handleCreatePost(
      postRequest({}),
      largeOk.supabase,
      OWNER,
      {
        platforms: ["facebook"],
        account_ids: [ACCOUNT],
        caption: "Large >10MiB video",
        scheduled_at: "2099-01-01T12:00:00Z",
        media_urls: ["https://large-video.example.com/huge.mp4"],
      },
      "UTC",
    );
    assertEquals(largeRes.status, 201);
    assertEquals(fetchedTargets, []);
    assertEquals(largeOk.cloudinaryPayloads.length, 1);
    assertEquals(largeOk.insertedPosts.length, 1);
  } finally {
    globalThis.fetch = prevFetch;
    Deno.resolveDns = prevDns;
    for (const [k, v] of prevEnv) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});

Deno.test("handleCreatePost rejects malformed media_urls and falsy media_base64 scalars up front with coded 400", async () => {
  const prevFetch = globalThis.fetch;
  const prevDns = Deno.resolveDns;
  Deno.resolveDns = ((_h: string, rt: Deno.RecordType) =>
    Promise.resolve(rt === "A" ? ["93.184.216.34"] : [])) as unknown as typeof Deno.resolveDns;
  globalThis.fetch = (() => {
    throw new Error("Must not probe URLs when base64 pre-validation fails");
  }) as typeof fetch;

  try {
    const badUrlInputs = [[123], [""], ["   "], [null], [false], false, 0, "", {}, "[123]"];
    for (const mediaUrls of badUrlInputs) {
      const { supabase, refusals, insertedPosts } = createFixtureSupabase();
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "Malformed media_urls",
          scheduled_at: "2099-01-01T12:00:00Z",
          media_urls: mediaUrls,
        },
        "UTC",
      );
      assertEquals(res.status, 400, `media_urls=${JSON.stringify(mediaUrls)}`);
      assertEquals((await res.json()).error_code, "INVALID_MEDIA_URL");
      assertEquals(insertedPosts.length, 0);
      assertEquals(refusals.length, 1);
    }

    for (const badBase64 of [false, 0, "", "   ", [false], [0], [""], [123]]) {
      const { supabase, refusals, insertedPosts, cloudinaryPayloads } = createFixtureSupabase();
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "Falsy/malformed media_base64 alongside valid URL",
          scheduled_at: "2099-01-01T12:00:00Z",
          media_file_ids: [IMAGE_ID],
          media_urls: ["https://cdn.example.com/ok.jpg"],
          media_base64: badBase64,
        },
        "UTC",
      );
      assertEquals(res.status, 400, `media_base64=${JSON.stringify(badBase64)}`);
      assertEquals((await res.json()).error_code, "INVALID_MEDIA_BASE64");
      assertEquals(cloudinaryPayloads.length, 0);
      assertEquals(insertedPosts.length, 0);
      assertEquals(refusals.length, 1);
    }
  } finally {
    globalThis.fetch = prevFetch;
    Deno.resolveDns = prevDns;
  }
});

Deno.test("handleCreatePost Reel preflight rejects stale/unowned/foreign media_file_ids, image-only Reels, and DB read failures with refusal logs, while allowing canonicalized video Reels", async () => {
  const prevFetch = globalThis.fetch;
  const prevDns = Deno.resolveDns;
  Deno.resolveDns = ((_h: string, rt: Deno.RecordType) =>
    Promise.resolve(rt === "A" ? ["93.184.216.34"] : [])) as unknown as typeof Deno.resolveDns;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("opaque-video")) {
      return Promise.resolve(
        new Response(null, { status: 200, headers: { "content-type": "video/mp4" } }),
      );
    }
    if (url.includes("misleading.mp4")) {
      return Promise.resolve(
        new Response(null, { status: 200, headers: { "content-type": "application/octet-stream" } }),
      );
    }
    return Promise.resolve(
      new Response(null, { status: 200, headers: { "content-type": "image/jpeg" } }),
    );
  }) as typeof fetch;

  try {
    // 1. Stale media_file_id
    {
      const { supabase, refusals, insertedPosts } = createFixtureSupabase();
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "Stale Reel",
          facebook_post_type: "reel",
          media_file_ids: [STALE_ID],
          scheduled_at: "2099-01-01T12:00:00Z",
        },
        "UTC",
      );
      assertEquals(res.status, 400);
      assertEquals((await res.json()).error_code, "FACEBOOK_REELS_MEDIA_REQUIRED");
      assertEquals(insertedPosts.length, 0);
      assertEquals(refusals.length, 1);
    }

    // 1b. Existing video owned by another user (F8)
    {
      const { supabase, refusals, insertedPosts } = createFixtureSupabase();
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "Foreign video Reel",
          facebook_post_type: "reel",
          media_file_ids: [FOREIGN_VIDEO_ID],
          scheduled_at: "2099-01-01T12:00:00Z",
        },
        "UTC",
      );
      assertEquals(res.status, 400);
      assertEquals((await res.json()).error_code, "FACEBOOK_REELS_MEDIA_REQUIRED");
      assertEquals(insertedPosts.length, 0);
      assertEquals(refusals.length, 1);
    }

    // 2. Image-only media_file_id
    {
      const { supabase, refusals, insertedPosts } = createFixtureSupabase();
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "Image Reel",
          facebook_media_type: "REELS",
          media_file_ids: [IMAGE_ID],
          scheduled_at: "2099-01-01T12:00:00Z",
        },
        "UTC",
      );
      assertEquals(res.status, 400);
      assertEquals((await res.json()).error_code, "FACEBOOK_REELS_MEDIA_REQUIRED");
      assertEquals(insertedPosts.length, 0);
      assertEquals(refusals.length, 1);
    }

    // 2b. Image-only base64 batch rejects BEFORE uploading (F3)
    {
      const { supabase, refusals, insertedPosts, cloudinaryPayloads } = createFixtureSupabase();
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "Image base64 Reel",
          facebook_post_type: "reel",
          media_base64: ["data:image/png;base64,iVBORw0KGgo="],
          scheduled_at: "2099-01-01T12:00:00Z",
        },
        "UTC",
      );
      assertEquals(res.status, 400);
      assertEquals((await res.json()).error_code, "FACEBOOK_REELS_MEDIA_REQUIRED");
      assertEquals(cloudinaryPayloads.length, 0);
      assertEquals(insertedPosts.length, 0);
      assertEquals(refusals.length, 1);
    }

    // 3. Image-only URL Reel
    {
      const { supabase, refusals, insertedPosts } = createFixtureSupabase();
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "Image URL Reel",
          facebook_post_type: "reel",
          media_urls: ["https://cdn.example.com/photo.jpg"],
          scheduled_at: "2099-01-01T12:00:00Z",
        },
        "UTC",
      );
      assertEquals(res.status, 400);
      assertEquals((await res.json()).error_code, "FACEBOOK_REELS_MEDIA_REQUIRED");
      assertEquals(insertedPosts.length, 0);
      assertEquals(refusals.length, 1);
    }

    // 3b. Misleading .mp4 URL whose uploaded row has image metadata (or omits metadata with non-video Content-Type) is rejected (dgnZ, dgnb)
    for (
      const uploadOverride of [
        { id: UPLOADED_IMAGE_ID, fileType: "image", mimeType: "image/jpeg" },
        { id: UPLOADED_IMAGE_ID, fileType: null, mimeType: null },
      ]
    ) {
      const { supabase, refusals, insertedPosts } = createFixtureSupabase({
        onCloudinaryUpload: () => uploadOverride,
      });
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "Misleading .mp4 Reel",
          facebook_post_type: "reel",
          media_urls: ["https://cdn.example.com/misleading.mp4"],
          scheduled_at: "2099-01-01T12:00:00Z",
        },
        "UTC",
      );
      assertEquals(res.status, 400);
      assertEquals((await res.json()).error_code, "FACEBOOK_REELS_MEDIA_REQUIRED");
      assertEquals(insertedPosts.length, 0);
      assertEquals(refusals.length, 1);
    }

    // 3c. Persisted video row metadata or verified video/* base64 bytes confirm Reel video (dgnb)
    {
      const { supabase, insertedPosts } = createFixtureSupabase({
        onCloudinaryUpload: () => ({ id: UPLOADED_VIDEO_ID, fileType: "video", mimeType: "video/mp4" }),
      });
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "Persisted video metadata Reel",
          facebook_post_type: "reel",
          media_urls: ["https://cdn.example.com/opaque-video"],
          scheduled_at: "2099-01-01T12:00:00Z",
        },
        "UTC",
      );
      assertEquals(res.status, 201);
      assertEquals(insertedPosts.length, 1);
      assertEquals(isUploadedMediaVideo({ file_type: null, mime_type: null }, "video/mp4"), true);
      assertEquals(isUploadedMediaVideo({ file_type: null, mime_type: null }, "video/ogg"), false);
    }
    {
      const validMp4DataUrl = `data:video/mp4;base64,${
        btoa(String.fromCharCode(0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d))
      }`;
      const { supabase, insertedPosts } = createFixtureSupabase({
        onCloudinaryUpload: () => ({ id: UPLOADED_VIDEO_ID, fileType: null, mimeType: null }),
      });
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "Verified base64 video MIME Reel",
          facebook_post_type: "reel",
          media_base64: [validMp4DataUrl],
          scheduled_at: "2099-01-01T12:00:00Z",
        },
        "UTC",
      );
      assertEquals(res.status, 201);
      assertEquals(insertedPosts.length, 1);
    }

    // 3e. OggS container declared as video/ogg does NOT grant Reel video eligibility (ghHK)
    {
      const oggDataUrl = `data:video/ogg;base64,${btoa("OggS\x00\x02\x00\x00")}`;
      for (
        const scenario of [
          { label: "solo video/ogg", mediaUrls: undefined, uploadOverride: { id: UPLOADED_VIDEO_ID, fileType: null, mimeType: null } },
          { label: "with image URL and null metadata", mediaUrls: ["https://cdn.example.com/photo.jpg"], uploadOverride: { id: UPLOADED_VIDEO_ID, fileType: null, mimeType: null } },
          { label: "with image URL and audio/ogg metadata", mediaUrls: ["https://cdn.example.com/photo.jpg"], uploadOverride: { id: UPLOADED_IMAGE_ID, fileType: "audio", mimeType: "audio/ogg" } },
        ]
      ) {
        const { supabase, refusals, insertedPosts } = createFixtureSupabase({
          onCloudinaryUpload: () => scenario.uploadOverride,
        });
        const res = await handleCreatePost(
          postRequest({}),
          supabase,
          OWNER,
          {
            platforms: ["facebook"],
            account_ids: [ACCOUNT],
            caption: `OggS Reel (${scenario.label})`,
            facebook_post_type: "reel",
            ...(scenario.mediaUrls ? { media_urls: scenario.mediaUrls } : {}),
            media_base64: [oggDataUrl],
            scheduled_at: "2099-01-01T12:00:00Z",
          },
          "UTC",
        );
        assertEquals(res.status, 400, scenario.label);
        assertEquals((await res.json()).error_code, "FACEBOOK_REELS_MEDIA_REQUIRED", scenario.label);
        assertEquals(insertedPosts.length, 0, scenario.label);
        assertEquals(refusals.length, 1, scenario.label);
      }
    }

    // 3d. PNG bytes disguised as data:video/mp4 on a Reel request reject with 400 INVALID_MEDIA_BASE64 (F1)
    {
      const { supabase, refusals, insertedPosts, cloudinaryPayloads } = createFixtureSupabase();
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "Disguised PNG as video/mp4 Reel",
          facebook_post_type: "reel",
          media_base64: ["data:video/mp4;base64,iVBORw0KGgo="],
          scheduled_at: "2099-01-01T12:00:00Z",
        },
        "UTC",
      );
      assertEquals(res.status, 400);
      assertEquals((await res.json()).error_code, "INVALID_MEDIA_BASE64");
      assertEquals(cloudinaryPayloads.length, 0);
      assertEquals(insertedPosts.length, 0);
      assertEquals(refusals.length, 1);
    }

    // 4. DB lookup error fails closed (500) AND records a refusal log row (F7, dhEZ)
    {
      const { supabase, refusals, insertedPosts } = createFixtureSupabase({ mediaLookupError: true });
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "DB error Reel",
          facebook_post_type: "reel",
          media_file_ids: [VIDEO_ID],
          scheduled_at: "2099-01-01T12:00:00Z",
        },
        "UTC",
      );
      assertEquals(res.status, 500);
      assertEquals(insertedPosts.length, 0);
      assertEquals(refusals.length, 1);
      assertEquals((refusals[0].metadata as Record<string, unknown>).code, "INTERNAL_ERROR");
      assertEquals((refusals[0].metadata as Record<string, unknown>).status, 500);
    }

    // 5. Valid uppercase UUID video Reel canonicalizes and succeeds (F5)
    {
      const { supabase, insertedPosts } = createFixtureSupabase();
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "Uppercase UUID video Reel",
          facebook_post_type: "reel",
          media_file_ids: [VIDEO_ID.toUpperCase()],
          scheduled_at: "2099-01-01T12:00:00Z",
        },
        "UTC",
      );
      assertEquals(res.status, 201);
      assertEquals(insertedPosts.length, 1);
      assertEquals(insertedPosts[0].media_file_ids, [VIDEO_ID]);
    }
  } finally {
    globalThis.fetch = prevFetch;
    Deno.resolveDns = prevDns;
  }
});

Deno.test("handleCreatePost passes original URL on redirect, surfaces mid-batch committed IDs, redacts URLs, and never misclassifies URL text as quota", async () => {
  const prevFetch = globalThis.fetch;
  const prevDns = Deno.resolveDns;
  Deno.resolveDns = ((_h: string, rt: Deno.RecordType) =>
    Promise.resolve(rt === "A" ? ["93.184.216.34"] : [])) as unknown as typeof Deno.resolveDns;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("https://short.example.com/start")) {
      return Promise.resolve(
        new Response(null, { status: 302, headers: { location: "https://cdn.example.com/redirect-target.mp4" } }),
      );
    }
    return Promise.resolve(new Response(null, { status: 200, headers: { "content-type": "image/jpeg" } }));
  }) as typeof fetch;

  try {
    // 1. Original URL passed to uploadToCloudinary even when HEAD/GET followed a redirect (dgni)
    {
      const originalUrl = "https://short.example.com/start?token=secret-sig";
      const { supabase, cloudinaryPayloads } = createFixtureSupabase();
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "Redirect externalUrl check",
          scheduled_at: "2099-01-01T12:00:00Z",
          media_urls: [originalUrl],
        },
        "UTC",
      );
      assertEquals(res.status, 201);
      assertEquals(cloudinaryPayloads[0].externalUrl, originalUrl);
    }

    // 2. Mid-batch uploadToCloudinary failure surfaces committed uploaded_media_file_ids/media_files, redacts query params, and avoids quota false-positive (F3, dgnD, dgnr)
    {
      const { supabase, refusals, insertedPosts } = createFixtureSupabase({
        onCloudinaryUpload: (_body, idx) =>
          idx === 0
            ? { id: UPLOADED_IMAGE_ID, fileType: "image" }
            : { id: "", fileType: null, error: "Upstream storage 502" },
      });
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "Mid-batch failure",
          scheduled_at: "2099-01-01T12:00:00Z",
          media_urls: [
            "https://cdn.example.com/ok.jpg",
            "https://cdn.example.com/MEDIA_QUOTA_DAILY_EXCEEDED/fail.jpg?token=super-secret#frag",
          ],
        },
        "UTC",
      );
      assertEquals(res.status, 400);
      const body = await res.json();
      assertEquals(body.error_code, "MEDIA_UPLOAD_FAILED");
      assertEquals(body.uploaded_media_file_ids, [UPLOADED_IMAGE_ID]);
      assertEquals(body.media_files.length, 1);
      assertEquals(body.media_files[0].id, UPLOADED_IMAGE_ID);
      const serialized = JSON.stringify(body);
      assertEquals(serialized.includes("super-secret"), false);
      assertEquals(serialized.includes("#frag"), false);
      assertEquals(insertedPosts.length, 0);
      assertEquals(refusals.length, 1);
    }
  } finally {
    globalThis.fetch = prevFetch;
    Deno.resolveDns = prevDns;
  }
});

Deno.test("handleUploadMedia pre-validates base64 and probes all URLs before uploading, and passes original URLs", async () => {
  const prevFetch = globalThis.fetch;
  const prevDns = Deno.resolveDns;
  Deno.resolveDns = ((host: string, rt: Deno.RecordType) =>
    Promise.resolve(
      rt === "A"
        ? [host === "private.example.com" ? "127.0.0.1" : "93.184.216.34"]
        : [],
    )) as unknown as typeof Deno.resolveDns;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("https://short.example.com/start")) {
      return Promise.resolve(
        new Response(null, { status: 302, headers: { location: "https://cdn.example.com/target.mp4" } }),
      );
    }
    if (url === "https://cdn.example.com/target.mp4") {
      return Promise.resolve(new Response(null, { status: 200, headers: { "content-type": "video/mp4" } }));
    }
    if (url === "https://cdn.example.com/ok.jpg") {
      return Promise.resolve(new Response(null, { status: 200, headers: { "content-type": "image/jpeg" } }));
    }
    throw new Error(`Must not fetch blocked destination: ${url}`);
  }) as typeof fetch;

  try {
    const ssrf = createFixtureSupabase();
    const ssrfRes = await handleUploadMedia(
      ssrf.supabase,
      OWNER,
      new Request(`${ORIGIN}/functions/v1/n8n-api/api/v1/upload-media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          media_urls: ["https://cdn.example.com/ok.jpg", "https://private.example.com/a.jpg"],
        }),
      }),
    );
    assertEquals(ssrfRes.status, 400);
    assertEquals((await ssrfRes.json()).error_code, "MEDIA_URL_NOT_ALLOWED");
    assertEquals(ssrf.cloudinaryPayloads.length, 0);
    assertEquals(ssrf.refusals.length, 1);

    const badUrl = createFixtureSupabase();
    const badUrlRes = await handleUploadMedia(
      badUrl.supabase,
      OWNER,
      new Request(`${ORIGIN}/functions/v1/n8n-api/api/v1/upload-media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ media_urls: [123] }),
      }),
    );
    assertEquals(badUrlRes.status, 400);
    assertEquals((await badUrlRes.json()).error_code, "INVALID_MEDIA_URL");
    assertEquals(badUrl.refusals.length, 1);

    const badB64 = createFixtureSupabase();
    const badB64Res = await handleUploadMedia(
      badB64.supabase,
      OWNER,
      new Request(`${ORIGIN}/functions/v1/n8n-api/api/v1/upload-media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          media_url: "https://cdn.example.com/ok.jpg",
          file_data: "data:image/png;base64,iVBORw0KGgo=",
          media_base64: false,
        }),
      }),
    );
    assertEquals(badB64Res.status, 400);
    assertEquals((await badB64Res.json()).error_code, "INVALID_MEDIA_BASE64");
    assertEquals(badB64.cloudinaryPayloads.length, 0);
    assertEquals(badB64.refusals.length, 1);

    const originalRedirect = createFixtureSupabase();
    const originalUrl = "https://short.example.com/start?token=secret";
    const okRes = await handleUploadMedia(
      originalRedirect.supabase,
      OWNER,
      new Request(`${ORIGIN}/functions/v1/n8n-api/api/v1/upload-media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ media_url: originalUrl }),
      }),
    );
    assertEquals(okRes.status, 201);
    assertEquals(originalRedirect.cloudinaryPayloads.length, 1);
    assertEquals(originalRedirect.cloudinaryPayloads[0].externalUrl, originalUrl);
  } finally {
    globalThis.fetch = prevFetch;
    Deno.resolveDns = prevDns;
  }
});

Deno.test("handleUploadMedia preserves single-use signed URLs (no pre-probe) and supports partial batch success while rejecting unsafe URLs", async () => {
  const prevFetch = globalThis.fetch;
  const prevDns = Deno.resolveDns;
  Deno.resolveDns = ((_host: string, rt: Deno.RecordType) =>
    Promise.resolve(rt === "A" ? ["93.184.216.34"] : [])) as unknown as typeof Deno.resolveDns;

  let headCalls = 0;
  let getCalls = 0;
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "HEAD") headCalls++;
    else getCalls++;
    throw new Error("handleUploadMedia must not pre-probe URLs before cloudinary-upload");
  }) as typeof fetch;

  try {
    // 1. Single-use signed URL that rejects HEAD (405) and allows only 1 GET: succeeds with 1 GET total
    let singleUseGetCount = 0;
    const singleUseUrl = "https://signed.example.com/single-use?sig=one-time";
    const singleUseFetcher: typeof fetch = (_input, init) => {
      if (init?.method === "HEAD") {
        headCalls++;
        return Promise.resolve(new Response(null, { status: 405 }));
      }
      getCalls++;
      singleUseGetCount++;
      if (singleUseGetCount > 1) {
        return Promise.resolve(new Response("Gone", { status: 410 }));
      }
      return Promise.resolve(
        new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      );
    };
    let resolvedUploadExt = "";
    const singleUse = createFixtureSupabase({
      onCloudinaryUpload: (body) => {
        // Simulate cloudinary-upload fetching the external URL once via safeFetchExternal
        return {
          id: UPLOADED_IMAGE_ID,
          fileType: String(body.fileType || "image"),
          mimeType: "image/png",
        };
      },
    });
    const singleUseRes = await handleUploadMedia(
      singleUse.supabase,
      OWNER,
      new Request(`${ORIGIN}/functions/v1/n8n-api/api/v1/upload-media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ media_url: singleUseUrl }),
      }),
    );
    assertEquals(singleUseRes.status, 201);
    assertEquals(headCalls, 0);
    assertEquals(getCalls, 0);
    assertEquals(singleUse.cloudinaryPayloads.length, 1);
    assertEquals(singleUse.cloudinaryPayloads[0].externalUrl, singleUseUrl);
    assertEquals(String(singleUse.cloudinaryPayloads[0].fileName).includes("."), false);
    // Now run the downstream fetch + classification step against the single-use server
    const downstreamRes = await safeFetchExternal(String(singleUse.cloudinaryPayloads[0].externalUrl), {
      fetcher: singleUseFetcher,
    });
    assertEquals(downstreamRes.status, 200);
    const downstreamBytes = new Uint8Array(await downstreamRes.arrayBuffer());
    const resolvedSingle = resolveUpload({
      fileName: String(singleUse.cloudinaryPayloads[0].fileName),
      fileType: String(singleUse.cloudinaryPayloads[0].fileType),
      bytes: downstreamBytes,
      contentType: downstreamRes.headers.get("content-type"),
      isExternalUrl: true,
    });
    if (resolvedSingle.ok) resolvedUploadExt = resolvedSingle.upload.ext;
    assertEquals(resolvedUploadExt, "png");
    assertEquals(headCalls, 0);
    assertEquals(getCalls, 1);

    // 2. 2-URL public batch where URL #1 succeeds and URL #2 returns 404 from uploader -> 201 partial success
    const partialBatch = createFixtureSupabase({
      onCloudinaryUpload: (body) =>
        String(body.externalUrl).includes("missing.jpg")
          ? { id: "", fileType: null, error: "Could not fetch the external file" }
          : { id: UPLOADED_IMAGE_ID, fileType: "image" },
    });
    const partialRes = await handleUploadMedia(
      partialBatch.supabase,
      OWNER,
      new Request(`${ORIGIN}/functions/v1/n8n-api/api/v1/upload-media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          media_urls: ["https://cdn.example.com/ok.jpg", "https://cdn.example.com/missing.jpg"],
        }),
      }),
    );
    assertEquals(partialRes.status, 201);
    const partialBody = await partialRes.json();
    assertEquals(partialBody.success, true);
    assertEquals(partialBody.total_uploaded, 1);
    assertEquals(partialBody.total_failed, 1);
    assertEquals(partialBody.media_file_ids, [UPLOADED_IMAGE_ID]);
    assertEquals(partialBody.errors.length, 1);
    assertEquals(partialBody.errors[0].index, 1);

    // 3. Batch with public URL + loopback/metadata IP refuses upfront with 400 MEDIA_URL_NOT_ALLOWED
    for (const badUrl of ["http://127.0.0.1/internal.jpg", "http://169.254.169.254/latest/meta-data/"]) {
      const blocked = createFixtureSupabase();
      const blockedRes = await handleUploadMedia(
        blocked.supabase,
        OWNER,
        new Request(`${ORIGIN}/functions/v1/n8n-api/api/v1/upload-media`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            media_urls: ["https://cdn.example.com/ok.jpg", badUrl],
          }),
        }),
      );
      assertEquals(blockedRes.status, 400);
      assertEquals((await blockedRes.json()).error_code, MEDIA_URL_NOT_ALLOWED);
      assertEquals(blocked.cloudinaryPayloads.length, 0);
      assertEquals(blocked.refusals.length, 1);
    }
  } finally {
    globalThis.fetch = prevFetch;
    Deno.resolveDns = prevDns;
  }
});

Deno.test("handleUploadMedia handles multiline base64 data URLs and structured MEDIA_QUOTA_DAILY_EXCEEDED codes", async () => {
  const pngPayload =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const multilineDataUrl = `data:image/png;base64,${pngPayload.slice(0, 24)}\n  ${pngPayload.slice(24)}`;
  const multilineUpload = createFixtureSupabase();
  const multilineRes = await handleUploadMedia(
    multilineUpload.supabase,
    OWNER,
    new Request(`${ORIGIN}/functions/v1/n8n-api/api/v1/upload-media`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file_data: multilineDataUrl }),
    }),
  );
  assertEquals(multilineRes.status, 201);
  assertEquals(multilineUpload.cloudinaryPayloads.length, 1);
  assertEquals(multilineUpload.cloudinaryPayloads[0].fileData, `data:image/png;base64,${pngPayload}`);

  const quotaUpload = createFixtureSupabase({
    onCloudinaryUpload: () => ({
      id: "",
      fileType: null,
      code: "MEDIA_QUOTA_DAILY_EXCEEDED",
      error: "Quota reached",
    }),
  });
  const quotaRes = await handleUploadMedia(
    quotaUpload.supabase,
    OWNER,
    new Request(`${ORIGIN}/functions/v1/n8n-api/api/v1/upload-media`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file_data: multilineDataUrl }),
    }),
  );
  assertEquals(quotaRes.status, 429);
  assertEquals((await quotaRes.json()).error_code, "MEDIA_QUOTA_DAILY_EXCEEDED");
});

Deno.test("handleCreatePost uses extension-free fileName when HEAD redirects to /preview.jpg while GET returns MP4", async () => {
  const prevFetch = globalThis.fetch;
  const prevDns = Deno.resolveDns;
  Deno.resolveDns = ((_host: string, rt: Deno.RecordType) =>
    Promise.resolve(rt === "A" ? ["93.184.216.34"] : [])) as unknown as typeof Deno.resolveDns;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "HEAD") {
      if (url === "https://cdn.example.com/opaque-asset") {
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: "https://cdn.example.com/preview.jpg" } }),
        );
      }
      return Promise.resolve(new Response(null, { status: 200, headers: { "content-type": "image/jpeg" } }));
    }
    return Promise.resolve(new Response(null, { status: 200, headers: { "content-type": "video/mp4" } }));
  }) as typeof fetch;

  try {
    const fixture = createFixtureSupabase({
      onCloudinaryUpload: () => ({ id: UPLOADED_VIDEO_ID, fileType: "video", mimeType: "video/mp4" }),
    });
    const res = await handleCreatePost(
      postRequest({}),
      fixture.supabase,
      OWNER,
      {
        platforms: ["facebook"],
        account_ids: [ACCOUNT],
        caption: "Extensionless URL with HEAD redirect to preview.jpg",
        facebook_post_type: "reel",
        scheduled_at: "2099-01-01T12:00:00Z",
        media_urls: ["https://cdn.example.com/opaque-asset"],
      },
      "UTC",
    );
    assertEquals(res.status, 201);
    assertEquals(fixture.cloudinaryPayloads.length, 1);
    assertEquals(fixture.cloudinaryPayloads[0].externalUrl, "https://cdn.example.com/opaque-asset");
    assertEquals(String(fixture.cloudinaryPayloads[0].fileName).includes("."), false);
  } finally {
    globalThis.fetch = prevFetch;
    Deno.resolveDns = prevDns;
  }
});

Deno.test("mixed quota and non-quota failures exclude MEDIA_QUOTA_DAILY_EXCEEDED from top-level 400 error_code", async () => {
  const prevFetch = globalThis.fetch;
  const prevDns = Deno.resolveDns;
  Deno.resolveDns = ((_host: string, rt: Deno.RecordType) =>
    Promise.resolve(rt === "A" ? ["93.184.216.34"] : [])) as unknown as typeof Deno.resolveDns;
  globalThis.fetch = (() =>
    Promise.resolve(new Response(null, { status: 200, headers: { "content-type": "image/jpeg" } }))) as typeof fetch;

  try {
    const mixedPost = createFixtureSupabase({
      onCloudinaryUpload: (_body, idx) =>
        idx === 0
          ? { id: "", fileType: null, code: "MEDIA_QUOTA_DAILY_EXCEEDED", error: "Quota reached" }
          : { id: "", fileType: null, error: "Upstream storage 502" },
    });
    const postRes = await handleCreatePost(
      postRequest({}),
      mixedPost.supabase,
      OWNER,
      {
        platforms: ["facebook"],
        account_ids: [ACCOUNT],
        caption: "Mixed quota + upload failure",
        scheduled_at: "2099-01-01T12:00:00Z",
        media_urls: ["https://cdn.example.com/a.jpg", "https://cdn.example.com/b.jpg"],
      },
      "UTC",
    );
    assertEquals(postRes.status, 400);
    assertEquals((await postRes.json()).error_code, "MEDIA_UPLOAD_FAILED");

    const mixedUpload = createFixtureSupabase({
      onCloudinaryUpload: (_body, idx) =>
        idx === 0
          ? { id: "", fileType: null, code: "MEDIA_QUOTA_DAILY_EXCEEDED", error: "Quota reached" }
          : { id: "", fileType: null, error: "Upstream storage 502" },
    });
    const uploadRes = await handleUploadMedia(
      mixedUpload.supabase,
      OWNER,
      new Request(`${ORIGIN}/functions/v1/n8n-api/api/v1/upload-media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          media_urls: ["https://cdn.example.com/a.jpg", "https://cdn.example.com/b.jpg"],
        }),
      }),
    );
    assertEquals(uploadRes.status, 400);
    assertEquals((await uploadRes.json()).error_code, "MEDIA_UPLOAD_FAILED");
  } finally {
    globalThis.fetch = prevFetch;
    Deno.resolveDns = prevDns;
  }
});

Deno.test("probeMediaUrlBatch shares one batch deadline and fails fast on timeout or disallowed URL", async () => {
  const publicDns = (_host: string, rt: "A" | "AAAA") =>
    Promise.resolve(rt === "A" ? ["93.184.216.34"] : []);

  // 1. Fails fast on SSRF without probing subsequent URLs
  const ssrfCalls: string[] = [];
  const ssrfBatch = await probeMediaUrlBatch(
    ["http://127.0.0.1/secret.jpg", "https://cdn.example.com/second.jpg"],
    {
      resolveDns: publicDns,
      fetcher: (input) => {
        ssrfCalls.push(String(input));
        return Promise.resolve(new Response(null, { status: 200 }));
      },
    },
  );
  assertEquals(ssrfBatch.ok, false);
  if (!ssrfBatch.ok) {
    assertEquals(ssrfBatch.errorCode, MEDIA_URL_NOT_ALLOWED);
    assertEquals(ssrfBatch.errors.length, 1);
  }
  assertEquals(ssrfCalls, []);

  // 2. Fails fast on timeout without probing subsequent URLs
  const timeoutCalls: string[] = [];
  const timeoutBatch = await probeMediaUrlBatch(
    ["https://slow.example.com/one.mp4", "https://cdn.example.com/two.mp4"],
    {
      resolveDns: publicDns,
      timeoutMs: 25,
      fetcher: (input, init) => {
        timeoutCalls.push(String(input));
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      },
    },
  );
  assertEquals(timeoutBatch.ok, false);
  if (!timeoutBatch.ok) {
    assertEquals(timeoutBatch.errorCode, MEDIA_URL_TIMEOUT);
    assertEquals(timeoutBatch.errors.length, 1);
  }
  assertEquals(timeoutCalls, ["https://slow.example.com/one.mp4"]);

  // 3. Shared deadline bounds cumulative time across multiple URLs
  const sharedBatch = await probeMediaUrlBatch(
    ["https://cdn.example.com/first.mp4", "https://cdn.example.com/second.mp4"],
    {
      resolveDns: publicDns,
      timeoutMs: 40,
      fetcher: (_input, init) =>
        new Promise<Response>((resolve, reject) => {
          const t = setTimeout(() => resolve(new Response(null, { status: 200, headers: { "content-type": "video/mp4" } })), 28);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(init.signal?.reason);
          });
        }),
    },
  );
  assertEquals(sharedBatch.ok, false);
  if (!sharedBatch.ok) {
    assertEquals(sharedBatch.errorCode, MEDIA_URL_TIMEOUT);
    assertEquals(sharedBatch.errors[0].index, 1);
  }

  // 4. MEDIA_URL_TIMEOUT overrides an earlier MEDIA_UPLOAD_FAILED (f1wO)
  const overrideBatch = await probeMediaUrlBatch(
    ["https://cdn.example.com/missing.jpg", "https://slow.example.com/two.mp4"],
    {
      resolveDns: publicDns,
      timeoutMs: 25,
      fetcher: (input, init) => {
        if (String(input).includes("missing.jpg")) {
          return Promise.resolve(new Response(null, { status: 404 }));
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      },
    },
  );
  assertEquals(overrideBatch.ok, false);
  if (!overrideBatch.ok) {
    assertEquals(overrideBatch.errorCode, MEDIA_URL_TIMEOUT);
    assertEquals(overrideBatch.errors.length, 2);
  }
});

Deno.test("handleCreatePost preserves single-use signed URLs, honors failure code priority, and uses deterministic extension-free filenames on retries", async () => {
  const prevFetch = globalThis.fetch;
  const prevDns = Deno.resolveDns;
  Deno.resolveDns = ((_host: string, rt: Deno.RecordType) =>
    Promise.resolve(rt === "A" ? ["93.184.216.34"] : [])) as unknown as typeof Deno.resolveDns;

  let headCalls = 0;
  let getCalls = 0;
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "HEAD") headCalls++;
    else getCalls++;
    throw new Error("handleCreatePost must not pre-probe URLs before cloudinary-upload");
  }) as typeof fetch;

  try {
    // 1. Single-use signed GET URL succeeds with 0 HEADs and 1 GET total (ghHY)
    let singleUseGetCount = 0;
    const singleUseUrl = "https://signed.example.com/single-use?sig=one-time";
    const singleUseFetcher: typeof fetch = (_input, init) => {
      if (init?.method === "HEAD") {
        headCalls++;
        return Promise.resolve(new Response(null, { status: 405 }));
      }
      getCalls++;
      singleUseGetCount++;
      if (singleUseGetCount > 1) {
        return Promise.resolve(new Response("Gone", { status: 410 }));
      }
      return Promise.resolve(
        new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      );
    };

    const singleUse = createFixtureSupabase();
    const singleUseRes = await handleCreatePost(
      postRequest({}),
      singleUse.supabase,
      OWNER,
      {
        platforms: ["facebook"],
        account_ids: [ACCOUNT],
        caption: "Single-use URL post",
        scheduled_at: "2099-01-01T12:00:00Z",
        media_urls: [singleUseUrl],
      },
      "UTC",
    );
    assertEquals(singleUseRes.status, 201);
    assertEquals(headCalls, 0);
    assertEquals(getCalls, 0);
    assertEquals(singleUse.cloudinaryPayloads.length, 1);

    const downstreamRes = await safeFetchExternal(String(singleUse.cloudinaryPayloads[0].externalUrl), {
      fetcher: singleUseFetcher,
    });
    assertEquals(downstreamRes.status, 200);
    const bytes = new Uint8Array(await downstreamRes.arrayBuffer());
    const resolved = resolveUpload({
      fileName: String(singleUse.cloudinaryPayloads[0].fileName),
      fileType: String(singleUse.cloudinaryPayloads[0].fileType),
      bytes,
      contentType: downstreamRes.headers.get("content-type"),
      isExternalUrl: true,
    });
    assertEquals(resolved.ok, true);
    if (resolved.ok) assertEquals(resolved.upload.ext, "png");
    assertEquals(headCalls, 0);
    assertEquals(getCalls, 1);

    // 2. Batch error priority: MEDIA_URL_NOT_ALLOWED > MEDIA_URL_TIMEOUT > MEDIA_URL_TOO_LARGE > MEDIA_UPLOAD_FAILED (ghHY)
    const priorityCases = [
      { codes: ["MEDIA_UPLOAD_FAILED", MEDIA_URL_TOO_LARGE], expected: MEDIA_URL_TOO_LARGE },
      { codes: [MEDIA_URL_TOO_LARGE, MEDIA_URL_TIMEOUT], expected: MEDIA_URL_TIMEOUT },
      { codes: [MEDIA_URL_TIMEOUT, MEDIA_URL_NOT_ALLOWED], expected: MEDIA_URL_NOT_ALLOWED },
    ];
    for (const pc of priorityCases) {
      const fixture = createFixtureSupabase({
        onCloudinaryUpload: (_body, idx) => ({
          id: "",
          fileType: null,
          code: pc.codes[idx],
          error: `Error ${pc.codes[idx]}`,
        }),
      });
      const res = await handleCreatePost(
        postRequest({}),
        fixture.supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: `Priority ${pc.expected}`,
          scheduled_at: "2099-01-01T12:00:00Z",
          media_urls: ["https://cdn.example.com/a.jpg", "https://cdn.example.com/b.jpg"],
        },
        "UTC",
      );
      assertEquals(res.status, 400);
      assertEquals((await res.json()).error_code, pc.expected);
    }

    // 3. Two retries of the same extensionless URL produce identical deterministic extension-free fileNames (ghHg)
    const retryNames: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const retryPost = createFixtureSupabase();
      const res = await handleCreatePost(
        postRequest({}),
        retryPost.supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "Retry dedupe filename",
          scheduled_at: "2099-01-01T12:00:00Z",
          media_urls: [
            "https://cdn.example.com/media/hero-banner",
            "https://cdn.example.com/asset.v1.bin",
            "https://cdn.example.com/",
          ],
        },
        "UTC",
      );
      assertEquals(res.status, 201);
      retryNames.push(...retryPost.cloudinaryPayloads.map((p) => String(p.fileName)));
    }
    assertEquals(retryNames.slice(0, 3), ["hero-banner", "asset_v1", retryNames[2]]);
    assertEquals(retryNames.slice(0, 3), retryNames.slice(3, 6));
    assertEquals(retryNames.every((name) => !name.includes(".")), true);

    // 4. Photoshop PSD accepted via both data URL and raw base64 + mime_type (ghHF)
    const psdB64 = btoa(String.fromCharCode(0x38, 0x42, 0x50, 0x53, 0x00, 0x01, 0x00, 0x00));
    const psdDataUrl = `data:image/vnd.adobe.photoshop;base64,${psdB64}`;
    const psdUpload1 = createFixtureSupabase();
    const psdRes1 = await handleUploadMedia(
      psdUpload1.supabase,
      OWNER,
      new Request(`${ORIGIN}/functions/v1/n8n-api/api/v1/upload-media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file_data: psdDataUrl }),
      }),
    );
    assertEquals(psdRes1.status, 201);
    assertEquals(psdUpload1.cloudinaryPayloads[0].fileData, psdDataUrl);

    const psdUpload2 = createFixtureSupabase();
    const psdRes2 = await handleUploadMedia(
      psdUpload2.supabase,
      OWNER,
      new Request(`${ORIGIN}/functions/v1/n8n-api/api/v1/upload-media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file_data: psdB64, mime_type: "image/vnd.adobe.photoshop" }),
      }),
    );
    assertEquals(psdRes2.status, 201);
    assertEquals(psdUpload2.cloudinaryPayloads[0].fileData, psdDataUrl);
  } finally {
    globalThis.fetch = prevFetch;
    Deno.resolveDns = prevDns;
  }
});
