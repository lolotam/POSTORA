import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { handleCreatePost, handleUploadMedia } from "./index.ts";
import { parseStrictMediaBase64, parseStrictMediaUrls } from "./mediaIntake.ts";

const ORIGIN = "https://postora-fixture.invalid";
const OWNER = "a1000000-0000-4000-8000-000000000001";
const ACCOUNT = "a2000000-0000-4000-8000-000000000001";
const VIDEO_ID = "a3000000-0000-4000-8000-000000000001";
const IMAGE_ID = "a3000000-0000-4000-8000-000000000002";
const STALE_ID = "a3000000-0000-4000-8000-000000000099";
const UPLOADED_VIDEO_ID = "a4000000-0000-4000-8000-000000000001";
const UPLOADED_IMAGE_ID = "a4000000-0000-4000-8000-000000000002";

interface MediaRow {
  id: string;
  user_id: string;
  file_type: string;
  mime_type: string;
  file_path: string;
}

function createFixtureSupabase(options: {
  mediaRows?: MediaRow[];
  mediaLookupError?: boolean;
  onCloudinaryUpload?: (body: Record<string, unknown>) => { id: string; fileType: string };
} = {}) {
  const refusals: Array<Record<string, unknown>> = [];
  const insertedPosts: Array<Record<string, unknown>> = [];
  const cloudinaryPayloads: Array<Record<string, unknown>> = [];
  const rows = options.mediaRows ?? [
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
  ];
  const uploadedStore = new Map<string, MediaRow>();

  const supabase = {
    rpc: (_fn: string) => Promise.resolve({ data: true, error: null }),
    functions: {
      invoke: (_name: string, opts: { body: Record<string, unknown> }) => {
        cloudinaryPayloads.push(opts.body);
        const uploaded = options.onCloudinaryUpload
          ? options.onCloudinaryUpload(opts.body)
          : {
            id: opts.body.fileType === "video" ? UPLOADED_VIDEO_ID : UPLOADED_IMAGE_ID,
            fileType: String(opts.body.fileType || "image"),
          };
        uploadedStore.set(uploaded.id, {
          id: uploaded.id,
          user_id: OWNER,
          file_type: uploaded.fileType,
          mime_type: uploaded.fileType === "video" ? "video/mp4" : "image/jpeg",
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

Deno.test("parseStrictMediaUrls preserves Cloudinary path commas while rejecting malformed inputs", () => {
  assertEquals(
    parseStrictMediaUrls("https://res.cloudinary.com/demo/image/upload/c_fill,w_300/sample.jpg", undefined),
    { ok: true, urls: ["https://res.cloudinary.com/demo/image/upload/c_fill,w_300/sample.jpg"] },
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

Deno.test("handleCreatePost rejects SSRF destinations, redirects, timeouts, and oversize probes without uploading", async () => {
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
    if (url === "https://oversize.example.com/huge.mp4") {
      if (init?.method === "HEAD") return Promise.resolve(new Response(null, { status: 405 }));
      return Promise.resolve(
        new Response(null, {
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
    throw new Error(`Unexpected fetch to ${url}`);
  }) as typeof fetch;

  try {
    const cases: Array<{ name: string; mediaUrls: unknown; expectedCode: string; extra?: Record<string, unknown> }> = [
      { name: "private IPv4", mediaUrls: ["http://127.0.0.1/a.jpg"], expectedCode: "MEDIA_URL_NOT_ALLOWED" },
      { name: "private IPv6", mediaUrls: ["http://[::1]/a.jpg"], expectedCode: "MEDIA_URL_NOT_ALLOWED" },
      { name: "mapped IPv6", mediaUrls: ["http://[::ffff:169.254.169.254]/a.jpg"], expectedCode: "MEDIA_URL_NOT_ALLOWED" },
      { name: "DNS private IPv4", mediaUrls: ["https://private-dns.example.com/a.jpg"], expectedCode: "MEDIA_URL_NOT_ALLOWED" },
      { name: "DNS mapped IPv6", mediaUrls: ["https://mapped-dns.example.com/a.jpg"], expectedCode: "MEDIA_URL_NOT_ALLOWED" },
      { name: "redirect to private IP", mediaUrls: ["https://redirect-private.example.com/clip.mp4"], expectedCode: "MEDIA_URL_NOT_ALLOWED" },
      { name: "credentials URL", mediaUrls: ["https://user:secret@cdn.example.com/a.jpg"], expectedCode: "MEDIA_URL_NOT_ALLOWED" },
      { name: "non-http scheme", mediaUrls: ["ftp://cdn.example.com/a.jpg"], expectedCode: "MEDIA_URL_NOT_ALLOWED" },
      { name: "timeout probe", mediaUrls: ["https://timeout.example.com/slow.mp4"], expectedCode: "MEDIA_URL_TIMEOUT" },
      { name: "oversize response", mediaUrls: ["https://oversize.example.com/huge.mp4"], expectedCode: "MEDIA_URL_TOO_LARGE" },
      {
        name: "mixed valid media_file_ids with unsafe URL must still refuse",
        mediaUrls: ["http://10.0.0.1/internal.jpg"],
        expectedCode: "MEDIA_URL_NOT_ALLOWED",
        extra: { media_file_ids: [IMAGE_ID] },
      },
    ];

    for (const c of cases) {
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
      assertEquals(fetchedTargets.includes("http://127.0.0.1/secret"), false, c.name);
    }
  } finally {
    globalThis.fetch = prevFetch;
    Deno.resolveDns = prevDns;
    for (const [k, v] of prevEnv) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});

Deno.test("handleCreatePost rejects malformed media_urls and falsy media_base64 scalars with coded 400", async () => {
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
    const { supabase, refusals, insertedPosts } = createFixtureSupabase();
    const res = await handleCreatePost(
      postRequest({}),
      supabase,
      OWNER,
      {
        platforms: ["facebook"],
        account_ids: [ACCOUNT],
        caption: "Falsy/malformed media_base64",
        scheduled_at: "2099-01-01T12:00:00Z",
        media_file_ids: [IMAGE_ID],
        media_base64: badBase64,
      },
      "UTC",
    );
    assertEquals(res.status, 400, `media_base64=${JSON.stringify(badBase64)}`);
    assertEquals((await res.json()).error_code, "MEDIA_UPLOAD_FAILED");
    assertEquals(insertedPosts.length, 0);
    assertEquals(refusals.length, 1);
  }
});

Deno.test("handleCreatePost Reel preflight rejects stale/unowned media_file_ids, image-only Reels, and DB read failures, while allowing video Reels", async () => {
  const prevFetch = globalThis.fetch;
  const prevDns = Deno.resolveDns;
  Deno.resolveDns = ((_h: string, rt: Deno.RecordType) =>
    Promise.resolve(rt === "A" ? ["93.184.216.34"] : [])) as unknown as typeof Deno.resolveDns;
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(null, { status: 200, headers: { "content-type": "image/jpeg" } }),
    )) as typeof fetch;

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

    // 4. DB lookup error fails closed (500), never treated as empty
    {
      const { supabase, insertedPosts } = createFixtureSupabase({ mediaLookupError: true });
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
    }

    // 5. Valid video Reel succeeds
    {
      const { supabase, insertedPosts } = createFixtureSupabase();
      const res = await handleCreatePost(
        postRequest({}),
        supabase,
        OWNER,
        {
          platforms: ["facebook"],
          account_ids: [ACCOUNT],
          caption: "Valid video Reel",
          facebook_post_type: "reel",
          media_file_ids: [VIDEO_ID],
          scheduled_at: "2099-01-01T12:00:00Z",
        },
        "UTC",
      );
      assertEquals(res.status, 201);
      assertEquals(insertedPosts.length, 1);
    }
  } finally {
    globalThis.fetch = prevFetch;
    Deno.resolveDns = prevDns;
  }
});

Deno.test("handleUploadMedia rejects SSRF destinations, malformed media_urls, and falsy media_base64 scalars", async () => {
  const prevFetch = globalThis.fetch;
  const prevDns = Deno.resolveDns;
  Deno.resolveDns = ((_h: string, rt: Deno.RecordType) =>
    Promise.resolve(rt === "A" ? ["127.0.0.1"] : [])) as unknown as typeof Deno.resolveDns;
  globalThis.fetch = (() => {
    throw new Error("Must not fetch blocked destination");
  }) as typeof fetch;

  try {
    const ssrf = createFixtureSupabase();
    const ssrfRes = await handleUploadMedia(
      ssrf.supabase,
      OWNER,
      new Request(`${ORIGIN}/functions/v1/n8n-api/api/v1/upload-media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ media_url: "https://private.example.com/a.jpg" }),
      }),
    );
    assertEquals(ssrfRes.status, 400);
    assertEquals((await ssrfRes.json()).error_code, "MEDIA_URL_NOT_ALLOWED");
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
        body: JSON.stringify({ media_base64: false }),
      }),
    );
    assertEquals(badB64Res.status, 400);
    assertEquals((await badB64Res.json()).error_code, "MEDIA_UPLOAD_FAILED");
    assertEquals(badB64.refusals.length, 1);
  } finally {
    globalThis.fetch = prevFetch;
    Deno.resolveDns = prevDns;
  }
});
