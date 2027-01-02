import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { MEDIA_URL_NOT_ALLOWED } from "../_shared/mediaUrlSecurity.ts";

const SUPABASE_ORIGIN = "https://cloudinary-upload-fixture.invalid";
const SERVICE_KEY = "fixture-service-role-key";
const USER_ID = "f1000000-0000-4000-8000-000000000001";
const MEDIA_ID = "f2000000-0000-4000-8000-000000000001";
const OWNED_ACCOUNT = "f3000000-0000-4000-8000-000000000001";
const SECOND_OWNED_ACCOUNT = "f3000000-0000-4000-8000-000000000002";
const FOREIGN_ACCOUNT = "f3000000-0000-4000-8000-000000000003";
const FOREIGN_USER = "f1000000-0000-4000-8000-000000000002";
const MISSING_ACCOUNT = "f3000000-0000-4000-8000-000000000004";

import { getTodayFolder } from "./objectNaming.ts";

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

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes.slice().buffer as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const LEDGER_RPC = "/rest/v1/rpc/media_upload_key_621";
const CLAIM_ID = "f4000000-0000-4000-8000-000000000001";

type LedgerCall = {
  p_user_id: string;
  p_key: string;
  p_fingerprint: string;
  p_action: string;
  p_payload: Record<string, unknown>;
};
type LedgerResponder = (call: LedgerCall) => Response;

async function readLedgerCall(request: Request): Promise<LedgerCall> {
  assertEquals(request.method, "POST");
  assertEquals(request.headers.get("authorization"), `Bearer ${SERVICE_KEY}`);
  return await request.json();
}

function replayReceipt(row: {
  id: string;
  current_object_version: number;
  file_path: string;
  cloudinary_public_id: string | null;
}, storedIn: string[] = [], partial = false) {
  return {
    kind: "replay",
    mediaFileId: row.id,
    objectVersion: row.current_object_version,
    url: row.file_path,
    publicId: row.cloudinary_public_id,
    storedIn,
    partial,
  };
}

function createSupabaseFetchHandler(state: {
  systemLogs: Array<Record<string, unknown>>;
  insertedMedia: Array<Record<string, unknown>>;
  quotaRemaining?: number;
  writeProviders?: string[];
  recentCandidates?: Array<Record<string, unknown>>;
  mediaSelectUrls?: string[];
  mediaPatches?: Array<Record<string, unknown>>;
  socialAccountReads?: URLSearchParams[];
  ledger?: LedgerResponder;
  observeDbRequest?: (request: Request, url: URL) => void;
  /** When set, the media_files insert fails with this message (e.g. the quota trigger). */
  mediaInsertError?: string;
  /** Overrides `recentCandidates` per query string, so lookups and refetches can differ. */
  mediaGetResponder?: (search: string) => Array<Record<string, unknown>>;
}) {
  return async (request: Request, url: URL): Promise<Response> => {
    const path = url.pathname;
    state.observeDbRequest?.(request, url);
    if (path === LEDGER_RPC && state.ledger) {
      return state.ledger(await readLedgerCall(request));
    }
    if (path === "/auth/v1/user") {
      return Response.json({ id: USER_ID, aud: "authenticated", role: "authenticated", email: "user@example.com" });
    }
    if (path === "/rest/v1/profiles") {
      return Response.json({ id: USER_ID, email: "user@example.com" });
    }
    if (path === "/rest/v1/social_accounts" && request.method === "GET") {
      const params = url.searchParams;
      state.socialAccountReads?.push(params);
      const owner = params.get("user_id");
      const ids = params.get("id")?.match(/^in\.\((.*)\)$/)?.[1].split(",") ?? [];
      return Response.json([
        { id: OWNED_ACCOUNT, user_id: USER_ID },
        { id: SECOND_OWNED_ACCOUNT, user_id: USER_ID },
        { id: FOREIGN_ACCOUNT, user_id: FOREIGN_USER },
      ].filter((row) => ids.includes(row.id) && (!owner || owner === `eq.${row.user_id}`)));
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
        if (state.mediaGetResponder) return Response.json(state.mediaGetResponder(url.search));
        return Response.json(state.recentCandidates ?? []);
      }
      if (request.method === "PATCH") {
        if (state.mediaPatches) {
          state.mediaPatches.push(await request.json());
          return Response.json([{ id: MEDIA_ID }]);
        }
        return new Response(null, { status: 204 });
      }
      if (request.method === "POST") {
        if (state.mediaInsertError) return Response.json({ message: state.mediaInsertError }, { status: 400 });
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

Deno.test("handleCloudinaryUpload ingests single-use externalUrl once and uploads Blob bytes to Cloudinary, and logs initial SSRF refusals", async (t) => {
  const prevFetch = globalThis.fetch;
  const prevServe = Deno.serve;
  const prevDns = Deno.resolveDns;
  const restoreEnv = setFixtureEnv();

  let handler: ((req: Request, deps?: unknown) => Promise<Response>) | undefined;
  // The pinned transport is exercised by mediaUrlSecurity.test.ts; here the origin fetch
  // and DNS are injected so this suite stays hermetic under `--allow-env` with no `--allow-net`.
  const uploadDeps = {
    externalFetcher: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init),
    resolveDns: (host: string, recordType: "A" | "AAAA") => Deno.resolveDns(host, recordType),
  };
  let call: (req: Request) => Promise<Response>;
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
  const baseMockFetch = globalThis.fetch;

  try {
    Deno.serve = ((registered: ServeHandler) => {
      handler = registered as unknown as (req: Request, deps?: unknown) => Promise<Response>;
      return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
    }) as typeof Deno.serve;
    const mod = await import("./index.ts?cloudinary-upload-test");
    Deno.serve = prevServe;
    assert(handler);
    call = (req: Request) => mod.handleCloudinaryUpload(req, uploadDeps);

    // 1. Single-use signed URL -> origin gets 1 GET total, Cloudinary receives Blob (not externalUrl)
    const singleUseUrl = "https://signed.example.com/single-use?sig=secret-one-time";
    const singleUseRes = await call(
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
    const misleadingRes = await call(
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
    const ssrfRes = await call(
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
    const nonMatchingRes = await call(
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
    const quotaStreamRes = await call(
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

    // 6. Single-pass DNS validation (#10): externalUrl resolves DNS only once (1 A + 1 AAAA)
    let dnsRoundA = 0;
    let dnsRoundAAAA = 0;
    Deno.resolveDns = ((_host: string, rt: Deno.RecordType) => {
      if (rt === "A") {
        dnsRoundA++;
        return Promise.resolve(["93.184.216.34"]);
      }
      dnsRoundAAAA++;
      return Promise.resolve([]);
    }) as unknown as typeof Deno.resolveDns;
    Deno.env.delete("OPENINARY_SERVER_URL");
    Deno.env.delete("OPENINARY_API_KEY");
    const singleDnsState = {
      systemLogs: [] as Array<Record<string, unknown>>,
      insertedMedia: [] as Array<Record<string, unknown>>,
    };
    const singleDnsSupabase = createSupabaseFetchHandler(singleDnsState);
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === SUPABASE_ORIGIN) return await singleDnsSupabase(request, url);
      return await baseMockFetch(request);
    };
    const singleDnsRes = await call(
      new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
        body: JSON.stringify({
          userId: USER_ID,
          externalUrl: "https://cdn.example.com/single-dns.mp4",
          fileName: "single-dns.mp4",
          fileType: "video",
        }),
      }),
    );
    assertEquals(singleDnsRes.status, 200);
    assertEquals(dnsRoundA, 1);
    assertEquals(dnsRoundAAAA, 1);

    // 7. Deduplication (#11): same filename/size/mime with different SHA-256 does NOT dedupe;
    //    matching SHA-256 DOES dedupe; streamed >10 MiB URL without idempotencyKey skips dedupe.
    const sameBytesHash = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", mp4Bytes)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
    assertEquals(
      (singleDnsState.insertedMedia[0].metadata as Record<string, unknown>).content_sha256,
      sameBytesHash,
    );

    const diffBytesState = {
      systemLogs: [] as Array<Record<string, unknown>>,
      insertedMedia: [] as Array<Record<string, unknown>>,
      mediaSelectUrls: [] as string[],
      recentCandidates: [
        {
          id: "different-digest-row",
          file_path: "https://res.cloudinary.com/fixture-cloud/video/upload/v1/other",
          cloudinary_public_id: "other_vid",
          file_size: mp4Bytes.length,
          file_type: "video",
          mime_type: "video/mp4",
          platforms: ["facebook"],
          social_account_ids: [OWNED_ACCOUNT],
          metadata: { content_sha256: "0".repeat(64) },
        },
      ],
    };
    const diffBytesSupabase = createSupabaseFetchHandler(diffBytesState);
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === SUPABASE_ORIGIN) return await diffBytesSupabase(request, url);
      return await baseMockFetch(request);
    };
    const diffRes = await call(
      new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
        body: JSON.stringify({
          userId: USER_ID,
          externalUrl: "https://cdn.example.com/same-size.mp4",
          fileName: "same-size.mp4",
          fileType: "video",
        }),
      }),
    );
    assertEquals(diffRes.status, 200);
    assertEquals((await diffRes.json()).isDuplicate, false);
    assertEquals(diffBytesState.insertedMedia.length, 1);

    // Same digest matches & merges associations cleanly
    let patchReturnRows = true;
    const matchDigestState = {
      systemLogs: [] as Array<Record<string, unknown>>,
      insertedMedia: [] as Array<Record<string, unknown>>,
      recentCandidates: [
        {
          id: "matching-digest-row",
          file_path: "https://res.cloudinary.com/fixture-cloud/video/upload/v1/same",
          cloudinary_public_id: "same_vid",
          file_size: mp4Bytes.length,
          file_type: "video",
          mime_type: "video/mp4",
          platforms: ["facebook"],
          social_account_ids: [OWNED_ACCOUNT],
          metadata: { content_sha256: sameBytesHash },
        },
      ],
    };
    const matchDigestSupabase = createSupabaseFetchHandler(matchDigestState);
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === SUPABASE_ORIGIN) {
        if (url.pathname === "/rest/v1/media_files" && request.method === "PATCH" && patchReturnRows) {
          return Response.json([{ id: "matching-digest-row" }]);
        }
        return await matchDigestSupabase(request, url);
      }
      return await baseMockFetch(request);
    };
    const matchRes = await call(
      new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
        body: JSON.stringify({
          userId: USER_ID,
          externalUrl: "https://cdn.example.com/same-size.mp4",
          fileName: "same-size.mp4",
          fileType: "video",
          platforms: ["instagram"],
          socialAccountIds: [SECOND_OWNED_ACCOUNT],
        }),
      }),
    );
    assertEquals(matchRes.status, 200);
    const matchBody = await matchRes.json();
    assertEquals(matchBody.isDuplicate, true);
    assertEquals(matchBody.mediaFileId, "matching-digest-row");

    // 8. Streamed upload (#11 & #13): skips dedupe without idempotencyKey AND aborts/cancels origin when Openinary fails
    Deno.env.set("OPENINARY_SERVER_URL", "https://openinary-fixture.invalid");
    Deno.env.set("OPENINARY_API_KEY", "fixture-openinary-key");
    let failedStreamCanceled = false;
    let failedStreamAborted = false;
    let failedPrefixSent = false;
    const streamFailState = {
      systemLogs: [] as Array<Record<string, unknown>>,
      insertedMedia: [] as Array<Record<string, unknown>>,
      mediaSelectUrls: [] as string[],
      writeProviders: ["openinary"],
      recentCandidates: [
        {
          id: "stream-candidate-must-not-match",
          file_path: "https://openinary-fixture.invalid/t/old.mp4",
          cloudinary_public_id: null,
          file_size: 15 * 1024 * 1024,
          file_type: "video",
          mime_type: "video/mp4",
          platforms: [],
          social_account_ids: [],
          metadata: { content_sha256: sameBytesHash },
        },
      ],
    };
    const streamFailSupabase = createSupabaseFetchHandler(streamFailState);
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === SUPABASE_ORIGIN) return await streamFailSupabase(request, url);
      if (url.hostname === "openinary-fixture.invalid") {
        if (request.method === "GET" && url.pathname === "/api/storage") {
          return Response.json({ folders: [], files: [] });
        }
        if (request.method === "POST" && url.pathname === "/api/upload") {
          return Response.json({ success: false, error: "storage error" }, { status: 500 });
        }
      }
      if (url.hostname === "stream-fail.example.com") {
        init?.signal?.addEventListener("abort", () => {
          failedStreamAborted = true;
        });
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!failedPrefixSent) {
              failedPrefixSent = true;
              const prefix = new Uint8Array(4096);
              prefix.set(mp4Bytes, 0);
              controller.enqueue(prefix);
              return;
            }
            return new Promise(() => {});
          },
          cancel() {
            failedStreamCanceled = true;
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
      throw new Error(`Unexpected fetch during stream failure test: ${request.method} ${url.toString()}`);
    };
    const streamFailRes = await call(
      new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
        body: JSON.stringify({
          userId: USER_ID,
          externalUrl: "https://stream-fail.example.com/huge.mp4",
          fileName: "huge.mp4",
          fileType: "video",
        }),
      }),
    );
    assertEquals(streamFailRes.status, 500);
    assertEquals(streamFailState.mediaSelectUrls.length, 0);
    assertEquals(failedStreamCanceled, true);
    assertEquals(failedStreamAborted, true);

    // 9. A keyed retry is answered from storage WITHOUT re-opening the single-use origin URL.
    Deno.env.delete("OPENINARY_SERVER_URL");
    Deno.env.delete("OPENINARY_API_KEY");
    const keyedUrl = "https://cdn.example.com/single-use.png";
    const keyedFingerprint = await sha256Hex(
      new TextEncoder().encode(`url:image\0single-use.png\0${keyedUrl}`),
    );
    const keyedRow = {
      id: MEDIA_ID,
      file_path: "https://openinary-fixture.invalid/t/kept.png",
      cloudinary_public_id: null,
      file_size: pngBytes.length,
      file_type: "image",
      mime_type: "image/png",
      platforms: ["facebook"],
      social_account_ids: [OWNED_ACCOUNT],
      current_object_version: 3,
      retention_state: null,
      metadata: {
        original_filename: "single-use.png",
        idempotency_key: "retry-key-1",
        idempotency_fingerprint: keyedFingerprint,
      },
    };
    const keyedCalls: LedgerCall[] = [];
    const keyedState = {
      systemLogs: [] as Array<Record<string, unknown>>,
      insertedMedia: [] as Array<Record<string, unknown>>,
      mediaSelectUrls: [] as string[],
      recentCandidates: [keyedRow],
      ledger: (call: LedgerCall) => {
        keyedCalls.push(call);
        if (call.p_action === "lookup") return Response.json({ kind: "miss" });
        assertEquals(call.p_action, "bind");
        return Response.json(replayReceipt(keyedRow));
      },
    };
    const keyedSupabase = createSupabaseFetchHandler(keyedState);
    let keyedOriginFetches = 0;
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === SUPABASE_ORIGIN) return await keyedSupabase(request, url);
      if (url.hostname === "cdn.example.com") {
        keyedOriginFetches++;
        return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
      }
      throw new Error(`Unexpected fetch during keyed retry test: ${request.method} ${url.toString()}`);
    };
    const keyedRes = await call(
      new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
        body: JSON.stringify({
          userId: USER_ID,
          externalUrl: keyedUrl,
          fileName: "single-use.png",
          fileType: "image",
          idempotencyKey: "retry-key-1",
          platforms: ["facebook"],
          socialAccountIds: [OWNED_ACCOUNT],
        }),
      }),
    );
    assertEquals(keyedRes.status, 200);
    const keyedBody = await keyedRes.json();
    assertEquals(keyedBody.isDuplicate, true);
    assertEquals(keyedBody.mediaFileId, MEDIA_ID);
    assertEquals(keyedOriginFetches, 0, "a matching keyed retry must not re-fetch the origin URL");
    assertEquals(keyedState.insertedMedia.length, 0);
    assertEquals(keyedCalls.map((call) => call.p_action), ["lookup", "bind"]);
    assertEquals(keyedCalls[1].p_payload, {
      mediaFileId: MEDIA_ID,
      objectVersion: 3,
      allowObjectChanged: true,
      platforms: ["facebook"],
      socialAccountIds: [OWNED_ACCOUNT],
    });

    // The lookup must use a bound equality filter on the caller-controlled key, never .or(...).
    const keyedLookup = keyedState.mediaSelectUrls[0] ?? "";
    assertEquals(keyedLookup.includes("or="), false, keyedLookup);
    assertEquals(
      new URLSearchParams(keyedLookup).get("metadata->>idempotency_key"),
      "eq.retry-key-1",
      keyedLookup,
    );

    // 10. Reusing a key for different inputs is a 409 and still never fetches the URL.
    const conflictState = {
      systemLogs: [] as Array<Record<string, unknown>>,
      insertedMedia: [] as Array<Record<string, unknown>>,
      mediaSelectUrls: [] as string[],
      recentCandidates: [keyedRow],
      ledger: (call: LedgerCall) => {
        assertEquals(call.p_action, "lookup");
        return Response.json({ kind: "miss" });
      },
    };
    const conflictSupabase = createSupabaseFetchHandler(conflictState);
    let conflictOriginFetches = 0;
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === SUPABASE_ORIGIN) return await conflictSupabase(request, url);
      conflictOriginFetches++;
      return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
    };
    const conflictRes = await call(
      new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
        body: JSON.stringify({
          userId: USER_ID,
          externalUrl: "https://cdn.example.com/a-different-object.png",
          fileName: "single-use.png",
          fileType: "image",
          idempotencyKey: "retry-key-1",
        }),
      }),
    );
    assertEquals(conflictRes.status, 409);
    assertEquals(conflictOriginFetches, 0, "a key conflict must not fetch the origin URL");
    assertEquals(conflictState.insertedMedia.length, 0);

    // 11. An idempotencyKey over the bound is refused before any work.
    const longKeyRes = await call(
      new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
        body: JSON.stringify({
          userId: USER_ID,
          externalUrl: keyedUrl,
          fileName: "single-use.png",
          fileType: "image",
          idempotencyKey: "k".repeat(256),
        }),
      }),
    );
    assertEquals(longKeyRes.status, 400);

    // 12. A duplicate row whose object version drifted is not reused: upload fresh instead.
    const driftCalls: LedgerCall[] = [];
    const freshMediaId = "f2000000-0000-4000-8000-000000000002";
    const driftState = {
      systemLogs: [] as Array<Record<string, unknown>>,
      insertedMedia: [] as Array<Record<string, unknown>>,
      mediaSelectUrls: [] as string[],
      ledger: (call: LedgerCall) => {
        driftCalls.push(call);
        switch (call.p_action) {
          case "lookup": return Response.json({ kind: "miss" });
          case "bind": return Response.json({
            kind: call.p_payload.allowObjectChanged === true ? "object_changed" : "stale",
          });
          case "claim": return Response.json({ kind: "claimed", claimId: CLAIM_ID });
          case "finish": {
            const media = call.p_payload.media as { file_path: string; cloudinary_public_id: string };
            return Response.json({
              ...replayReceipt({ ...media, id: freshMediaId, current_object_version: 1 }, ["cloudinary"]),
              kind: "completed",
            });
          }
          default: throw new Error(`Unexpected ledger action: ${call.p_action}`);
        }
      },
      mediaGetResponder: (search: string) => {
        const params = new URLSearchParams(search);
        // The CAS refetch selects by row id; report a bumped version there.
        if (params.get("id")) return [{ ...keyedRow, current_object_version: 9 }];
        return params.has("metadata->>idempotency_key") ? [keyedRow] : [];
      },
    };
    const driftSupabase = createSupabaseFetchHandler(driftState);
    let driftOriginFetches = 0;
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === SUPABASE_ORIGIN) return await driftSupabase(request, url);
      if (url.hostname === "cdn.example.com") {
        driftOriginFetches++;
        return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
      }
      return await baseMockFetch(request);
    };
    const driftRes = await call(
      new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
        body: JSON.stringify({
          userId: USER_ID,
          externalUrl: keyedUrl,
          fileName: "single-use.png",
          fileType: "image",
          idempotencyKey: "retry-key-1",
          platforms: ["tiktok"],
          socialAccountIds: [SECOND_OWNED_ACCOUNT],
        }),
      }),
    );
    assertEquals(driftRes.status, 200);
    const driftBody = await driftRes.json();
    assertEquals(driftBody.isDuplicate === true, false);
    assertEquals(driftBody.mediaFileId, freshMediaId);
    assertEquals(driftOriginFetches, 1, "an object_changed duplicate must fall through to a real upload");
    assertEquals(driftCalls.map((call) => call.p_action), ["lookup", "bind", "claim", "finish"]);
    assertEquals(driftCalls[1].p_payload.objectVersion, keyedRow.current_object_version);
    assertEquals(driftCalls[3].p_payload.claimId, CLAIM_ID);
    assertEquals(driftState.insertedMedia.length, 0);

    // 13. An Openinary adoption stores nothing and never reads the stream, so the origin
    //     connection must still be aborted instead of being left open.
    Deno.env.set("OPENINARY_SERVER_URL", "https://openinary-fixture.invalid");
    Deno.env.set("OPENINARY_API_KEY", "fixture-openinary-key");
    const adoptedBaseName = `postora_${getTodayFolder()}_${USER_ID}_1`;
    const adoptedPath = `postora.cloud/media/user_at_example_com/${getTodayFolder()}/${adoptedBaseName}.mp4`;
    let adoptedStreamAborted = false;
    let adoptedStreamCanceled = false;
    let adoptedPrefixSent = false;
    let adoptedUploadPosts = 0;
    const adoptState = {
      systemLogs: [] as Array<Record<string, unknown>>,
      insertedMedia: [] as Array<Record<string, unknown>>,
      mediaSelectUrls: [] as string[],
      writeProviders: ["openinary"],
      recentCandidates: [],
    };
    const adoptSupabase = createSupabaseFetchHandler(adoptState);
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === SUPABASE_ORIGIN) return await adoptSupabase(request, url);
      if (url.hostname === "openinary-fixture.invalid") {
        if (request.method === "GET" && url.pathname === "/api/storage") {
          return Response.json({
            folders: [],
            files: [{ name: `${adoptedBaseName}.mp4`, path: adoptedPath, size: 15 * 1024 * 1024 }],
          });
        }
        if (request.method === "POST" && url.pathname === "/api/upload") {
          adoptedUploadPosts++;
          return Response.json({ success: true });
        }
      }
      if (url.hostname === "stream-adopt.example.com") {
        init?.signal?.addEventListener("abort", () => {
          adoptedStreamAborted = true;
        });
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!adoptedPrefixSent) {
              adoptedPrefixSent = true;
              const prefix = new Uint8Array(4096);
              prefix.set(mp4Bytes, 0);
              controller.enqueue(prefix);
              return;
            }
            return new Promise(() => {});
          },
          cancel() {
            adoptedStreamCanceled = true;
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
      throw new Error(`Unexpected fetch during adoption test: ${request.method} ${url.toString()}`);
    };
    const adoptRes = await call(
      new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
        body: JSON.stringify({
          userId: USER_ID,
          externalUrl: "https://stream-adopt.example.com/huge.mp4",
          fileName: "huge.mp4",
          fileType: "video",
        }),
      }),
    );
    assertEquals(adoptRes.status, 200);
    assertEquals(adoptedUploadPosts, 0, "an adopted upload must not post bytes");
    assertEquals(adoptedStreamCanceled, true, "the unused origin stream must be cancelled");
    assertEquals(adoptedStreamAborted, true, "the origin connection must be aborted on adoption");

    // 14. Supplying both fileData and externalUrl is refused up front with 400 + refusal log,
    //     zero external fetch calls, and zero media_files inserts (nj2K).
    const conflictSourceState = {
      systemLogs: [] as Array<Record<string, unknown>>,
      insertedMedia: [] as Array<Record<string, unknown>>,
    };
    const conflictSourceSupabase = createSupabaseFetchHandler(conflictSourceState);
    let conflictSourceExternalFetches = 0;
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === SUPABASE_ORIGIN) return await conflictSourceSupabase(request, url);
      conflictSourceExternalFetches++;
      return await baseMockFetch(request);
    };
    const bothSourcesRes = await call(
      new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
        body: JSON.stringify({
          userId: USER_ID,
          fileData: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          externalUrl: "https://cdn.example.com/other.png",
          fileName: "both.png",
          fileType: "image",
        }),
      }),
    );
    assertEquals(bothSourcesRes.status, 400);
    assertEquals(conflictSourceExternalFetches, 0, "ambiguous sources must not open externalUrl");
    assertEquals(conflictSourceState.insertedMedia.length, 0);
    assertEquals(conflictSourceState.systemLogs.length, 1);
    assertEquals(
      (conflictSourceState.systemLogs[0].metadata as Record<string, unknown>).reason,
      "conflicting_upload_sources",
    );

    patchReturnRows = false;

    function box(tag: string, payload: string): string {
      return String.fromCharCode(0, 0, 0, payload.length + 8) + tag + payload;
    }
    const confirmedMp4 = Uint8Array.from(
      box("ftyp", "isom\0\0\0\0isommp42") +
        box("moov", box("trak", box("mdia", box("hdlr", "\0".repeat(8) + "vide" + "\0".repeat(4))))),
      (byte) => byte.charCodeAt(0),
    );
    for (const [label, bytes, confirmed] of [
      ["complete video track", confirmedMp4, true],
      ["header-only video MIME", mp4Bytes, false],
    ] as const) {
      await t.step(`persists only confirmed track evidence from the original GET: ${label}`, async () => {
        let originRequests = 0;
        const insertIndex = state.insertedMedia.length;
        const externalUrl = "https://cdn.example.com/versioned-track.bin";
        globalThis.fetch = (input, init) => {
          const request = new Request(input, init);
          if (request.url === externalUrl) {
            originRequests++;
            assertEquals(request.method, "GET");
            return Promise.resolve(new Response(bytes, { headers: { "content-type": "video/mp4" } }));
          }
          return baseMockFetch(request);
        };
        const response = await call(new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
          body: JSON.stringify({ userId: USER_ID, externalUrl, fileName: "versioned-track.bin", fileType: "video" }),
        }));
        assertEquals(response.status, 200);
        assertEquals(originRequests, 1);
        assertEquals(state.insertedMedia.length, insertIndex + 1);
        const row = state.insertedMedia[insertIndex];
        const track = row.metadata as Record<string, unknown> | undefined;
        assertEquals(track?.video_track_confirmed === true, confirmed);
        if (confirmed) {
          assertEquals(track?.video_track_version, row.current_object_version ?? 1);
        }
      });
    }

  } finally {
    globalThis.fetch = prevFetch;
    Deno.serve = prevServe;
    Deno.resolveDns = prevDns;
    restoreEnv();
  }
});

const fixturePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const fixtureFile = { fileName: "asset.png", fileType: "image" };
const fixtureFileData = btoa(String.fromCharCode(...fixturePng));
const fixtureExternalUrl = "https://cdn.example.com/asset.png";
const fixtureIdempotencyKey = "fixture-asset-key";

async function uploaderFixture(options: { ledger?: LedgerResponder; failOpeninary?: boolean } = {}) {
  const prevFetch = globalThis.fetch;
  const prevServe = Deno.serve;
  const restoreEnv = setFixtureEnv();
  const ledger = options.ledger;
  if (options.failOpeninary) {
    Deno.env.set("OPENINARY_SERVER_URL", "https://openinary-fixture.invalid");
    Deno.env.set("OPENINARY_API_KEY", "fixture-openinary-key");
  }
  const state = {
    ledgerCalls: [] as LedgerCall[],
    trace: [] as string[],
    directWrites: [] as string[],
    mediaSelectUrls: [] as string[],
    writeProviders: options.failOpeninary ? ["cloudinary", "openinary"] : undefined,
    ledger: ledger && ((call: LedgerCall): Response => {
      state.ledgerCalls.push(call);
      state.trace.push(call.p_action);
      return ledger(call);
    }),
    observeDbRequest: (request: Request, url: URL) => {
      if (url.pathname === "/rest/v1/rpc/media_upload_quota_remaining") state.trace.push("quota");
      if (request.method !== "GET" && ["/rest/v1/media_files", "/rest/v1/media_file_providers"].includes(url.pathname)) {
        state.directWrites.push(`${request.method} ${url.pathname}`);
      }
    },
    systemLogs: [] as Array<Record<string, unknown>>,
    insertedMedia: [] as Array<Record<string, unknown>>,
    mediaPatches: [] as Array<Record<string, unknown>>,
    socialAccountReads: [] as URLSearchParams[],
    originOpens: 0,
    providerFolders: [] as string[],
    keyedRows: [] as Array<Record<string, unknown>>,
    digestRows: [] as Array<Record<string, unknown>>,
    mediaGetResponder: (search: string): Array<Record<string, unknown>> => {
      const params = new URLSearchParams(search);
      if (params.get("user_id") !== `eq.${USER_ID}`) return [];
      if (params.has("metadata->>idempotency_key")) return state.keyedRows;
      return state.digestRows;
    },
  };
  const handleSupabase = createSupabaseFetchHandler(state);
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === SUPABASE_ORIGIN) return handleSupabase(request, url);
    if (url.hostname === "openinary-fixture.invalid" && options.failOpeninary) {
      if (url.pathname === "/api/storage" && request.method === "GET") return Response.json({ files: [] });
      if (url.pathname === "/api/upload" && request.method === "POST") {
        state.trace.push("write:openinary");
        return Response.json({ error: "synthetic-provider-error" }, { status: 500 });
      }
    }
    if (url.hostname === "api.cloudinary.com" && request.method === "POST") {
      state.trace.push("write:cloudinary");
      state.providerFolders.push(String((await request.formData()).get("folder")));
      return Response.json({
        secure_url: "https://res.cloudinary.com/fixture-cloud/image/upload/v1/asset.png",
        public_id: "fixture-public-id",
        bytes: fixturePng.length,
        format: "png",
      });
    }
    throw new Error(`Unexpected fetch: ${request.method} ${url.hostname}${url.pathname}`);
  };
  Deno.serve = (() => ({})) as unknown as typeof Deno.serve;
  const close = () => {
    Deno.serve = prevServe;
    globalThis.fetch = prevFetch;
    restoreEnv();
  };
  try {
    const { handleCloudinaryUpload } = await import("./index.ts");
    const send = (body: Record<string, unknown>, bearer = SERVICE_KEY) => handleCloudinaryUpload(
      new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ userId: USER_ID, ...fixtureFile, ...body }),
      }),
      {
        externalFetcher: () => {
          state.trace.push("origin");
          state.originOpens++;
          return Promise.resolve(new Response(fixturePng, { headers: { "content-type": "image/png" } }));
        },
        resolveDns: (_host, recordType) => Promise.resolve(recordType === "A" ? ["93.184.216.34"] : []),
      },
    );
    return { state, send, close };
  } catch (error) {
    close();
    throw error;
  }
}

function fixtureMediaRow(metadata: Record<string, unknown> = {}) {
  return {
    id: MEDIA_ID,
    file_path: "https://res.cloudinary.com/fixture-cloud/image/upload/v1/asset.png",
    cloudinary_public_id: "fixture-public-id",
    file_size: fixturePng.length,
    file_type: "image",
    mime_type: "image/png",
    platforms: [],
    social_account_ids: [],
    current_object_version: 1,
    retention_state: null,
    metadata: { original_filename: fixtureFile.fileName, ...metadata },
  };
}

Deno.test("#621 uploader legacy keyed rows require two nonempty matching content digests", async (t) => {
  const digest = await sha256Hex(fixturePng);
  const cases = [
    { name: "base64, missing stored digest", source: { fileData: fixtureFileData }, stored: undefined, status: 409 },
    { name: "base64, blank stored digest", source: { fileData: fixtureFileData }, stored: "", status: 409 },
    { name: "base64, different digest", source: { fileData: fixtureFileData }, stored: "0".repeat(64), status: 409 },
    { name: "base64, matching digest", source: { fileData: fixtureFileData }, stored: digest, status: 200 },
    { name: "URL, neither digest available", source: { externalUrl: fixtureExternalUrl }, stored: undefined, status: 409 },
    { name: "URL, only stored digest available", source: { externalUrl: fixtureExternalUrl }, stored: digest, status: 409 },
  ];
  for (const scenario of cases) {
    await t.step(scenario.name, async () => {
      const row = fixtureMediaRow({
        idempotency_key: fixtureIdempotencyKey,
        content_sha256: scenario.stored,
      });
      const { state, send, close } = await uploaderFixture({
        ledger: (call) => {
          if (call.p_action === "lookup") return Response.json({ kind: "miss" });
          assertEquals(call.p_action, "bind");
          return Response.json(replayReceipt(row));
        },
      });
      try {
        state.keyedRows.push(row);
        const response = await send({ ...scenario.source, idempotencyKey: fixtureIdempotencyKey });
        assertEquals(state.originOpens, 0, "legacy conflict must not open the URL");
        assertEquals(state.providerFolders, []);
        assertEquals(state.insertedMedia, []);
        assertEquals(response.status, scenario.status);
        const matched = scenario.status === 200;
        assertEquals(state.ledgerCalls.map((call) => call.p_action), matched ? ["lookup", "bind"] : ["lookup"]);
        assertEquals(state.directWrites, []);
        if (matched) assertEquals((await response.json()).isDuplicate, true);
      } finally {
        close();
      }
    });
  }
});

function completedKeyFixture(): LedgerResponder {
  const receipt = replayReceipt(fixtureMediaRow(), ["cloudinary"]);
  let pendingFingerprint: string | undefined;
  let completed: { fingerprint: string; expiresAt: number } | undefined;
  return (call) => {
    if (completed && Date.now() >= completed.expiresAt) completed = undefined;
    switch (call.p_action) {
      case "lookup": return Response.json(completed
        ? call.p_fingerprint === completed.fingerprint ? receipt : { kind: "conflict" }
        : { kind: "miss" });
      case "claim":
        assertEquals(completed, undefined);
        assertEquals(pendingFingerprint, undefined);
        pendingFingerprint = call.p_fingerprint;
        return Response.json({ kind: "claimed", claimId: CLAIM_ID });
      case "finish":
        assertEquals(call.p_payload.claimId, CLAIM_ID);
        assertEquals(call.p_fingerprint, pendingFingerprint);
        completed = { fingerprint: call.p_fingerprint, expiresAt: Date.now() + 5 * 60_000 };
        pendingFingerprint = undefined;
        return Response.json({ ...receipt, kind: "completed" });
      default: throw new Error(`Unexpected ledger action: ${call.p_action}`);
    }
  };
}

Deno.test("#621 uploader binds normalized explicit folders to keyed identity and not the default date", async (t) => {
  for (const scenario of [
    { name: "equivalent folder spelling replays", subfolder: "  campaign/assets  ", retry: "campaign/assets", status: 200 },
    { name: "different explicit folder conflicts", subfolder: "campaign/assets", retry: "campaign/other", status: 409 },
  ]) {
    await t.step(scenario.name, async () => {
      const { state, send, close } = await uploaderFixture({ ledger: completedKeyFixture() });
      try {
        const input = { fileData: fixtureFileData, idempotencyKey: fixtureIdempotencyKey };
        assertEquals((await send({ ...input, subfolder: scenario.subfolder })).status, 200);
        const retry = await send({ ...input, subfolder: scenario.retry });
        assertEquals(retry.status, scenario.status);
        if (scenario.status === 200) assertEquals((await retry.json()).isDuplicate, true);
        assertEquals(state.providerFolders, ["media/user_at_example_com/campaign/assets"]);
        assertEquals(state.ledgerCalls.map((call) => call.p_action), ["lookup", "claim", "finish", "lookup"]);
        assertEquals(state.directWrites, []);
      } finally {
        close();
      }
    });
  }
  await t.step("default folder changes on a new day but the fingerprint does not", async () => {
    const { state, send, close } = await uploaderFixture({ ledger: completedKeyFixture() });
    const RealDate = globalThis.Date;
    let now = new RealDate(2026, 11, 30, 23, 58).getTime();
    globalThis.Date = new Proxy(RealDate, {
      construct(target, args) {
        return Reflect.construct(target, args.length ? args : [now]);
      },
      get(target, prop, receiver) {
        return prop === "now" ? () => now : Reflect.get(target, prop, receiver);
      },
    });
    try {
      const input = { fileData: fixtureFileData, idempotencyKey: fixtureIdempotencyKey };
      assertEquals((await send(input)).status, 200);
      now += 3 * 60_000;
      const retry = await send(input);
      assertEquals(retry.status, 200);
      assertEquals((await retry.json()).isDuplicate, true);
      assertEquals(state.providerFolders, ["media/user_at_example_com/2026-12-30"]);
      now += 3 * 60_000;
      assertEquals((await send(input)).status, 200);
      assertEquals(state.providerFolders, ["media/user_at_example_com/2026-12-30", "media/user_at_example_com/2026-12-31"]);
      assertEquals(state.ledgerCalls.map((call) => call.p_action), ["lookup", "claim", "finish", "lookup", "lookup", "claim", "finish"]);
      const fingerprints = state.ledgerCalls.map((call) => call.p_fingerprint);
      assert(/^[a-f0-9]{64}$/.test(fingerprints[0]));
      assertEquals([...new Set(fingerprints)], [fingerprints[0]]);
      assertEquals(state.directWrites, []);
    } finally {
      globalThis.Date = RealDate;
      close();
    }
  });
});

Deno.test("#621 ledger lookup resolves keyed URL retries without opening the source", async (t) => {
  const receipt = replayReceipt({ ...fixtureMediaRow(), current_object_version: 3 }, ["cloudinary"], true);
  for (const [outcome, status] of [
    [receipt, 200],
    [{ kind: "busy" }, 503],
    [{ kind: "conflict" }, 409],
    [{ kind: "stale" }, 409],
    [{ kind: "unexpected" }, 503],
  ] as const) {
    await t.step(outcome.kind, async () => {
      const { state, send, close } = await uploaderFixture({ ledger: () => Response.json(outcome) });
      try {
        const response = await send({ externalUrl: fixtureExternalUrl, idempotencyKey: fixtureIdempotencyKey });
        assertEquals(response.status, status);
        const body = await response.json();
        if (status === 200) {
          assertEquals(body.success, true);
          assertEquals(body.isDuplicate, true);
          assertEquals(body.mediaFileId, receipt.mediaFileId);
          assertEquals(body.url, receipt.url);
          assertEquals(body.publicId, receipt.publicId);
          assertEquals(body.storedIn, receipt.storedIn);
          assertEquals(body.partial, receipt.partial);
        } else {
          assertEquals(body.success, false);
          if (status === 503) assertEquals(body.retryable, true);
        }
        assertEquals(state.ledgerCalls.map((call) => call.p_action), ["lookup"]);
        assertEquals(state.originOpens, 0);
        assertEquals(state.providerFolders, []);
        assertEquals(state.directWrites, []);
        assertEquals(state.mediaSelectUrls, [], "only a miss may fall back to the legacy lookup");
      } finally {
        close();
      }
    });
  }
});

Deno.test("#845 ledger lookup exceptions await one sanitized owner refusal log", async (t) => {
  const sqlDetail = "SELECT synthetic_private_ledger_detail";
  const providerDetail = "synthetic-private-provider-detail";
  for (const [message, reason, status] of [
    ["MEDIA_UPLOAD_KEY_INVALID_INPUT", "invalid_input", 400],
    ["MEDIA_UPLOAD_KEY_INVALID_ASSOCIATION", "invalid_association", 403],
  ] as const) {
    await t.step(reason, async () => {
      const { state, send, close } = await uploaderFixture({
        ledger: () => Response.json({ code: "P0001", message, details: sqlDetail, hint: providerDetail }, { status: 400 }),
      });
      const fixtureFetch = globalThis.fetch;
      let logWrite: Promise<Response> | undefined;
      let logAcknowledged = false;
      globalThis.fetch = (input, init) => {
        const request = new Request(input, init);
        if (request.method !== "POST" || request.url !== `${SUPABASE_ORIGIN}/rest/v1/system_logs`) {
          return fixtureFetch(request);
        }
        logWrite = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(async () => {
          const response = await fixtureFetch(request);
          logAcknowledged = true;
          return response;
        });
        return logWrite;
      };
      try {
        const response = await send({
          externalUrl: fixtureExternalUrl,
          idempotencyKey: fixtureIdempotencyKey,
          platforms: ["instagram"],
          socialAccountIds: [OWNED_ACCOUNT],
        });
        assertEquals(response.status, status);
        assertEquals(state.ledgerCalls.map((call) => call.p_action), ["lookup"]);
        assertEquals(state.systemLogs.length, 1);
        assert(logAcknowledged, "the refusal response must wait for the log insert");
        const [log] = state.systemLogs;
        assertEquals(log.user_id, USER_ID);
        const { user: _user, ...metadata } = log.metadata as Record<string, unknown>;
        assertEquals(metadata, { reason, action: "lookup" });
        const serialized = JSON.stringify(log);
        for (const value of [fixtureIdempotencyKey, fixtureExternalUrl, "instagram", OWNED_ACCOUNT, sqlDetail, providerDetail]) {
          assert(!serialized.includes(value), "refusal log exposed raw request or gateway detail");
        }
      } finally {
        await logWrite;
        close();
      }
    });
  }
});

Deno.test("#621 ledger race: claim replays a peer completion after lookup misses", async () => {
  const receipt = replayReceipt({
    ...fixtureMediaRow(),
    file_path: "https://res.cloudinary.com/fixture-cloud/image/upload/v1/peer.png",
    cloudinary_public_id: "fixture-peer-id",
  }, ["cloudinary"]);
  const { state, send, close } = await uploaderFixture({
    ledger: (call) => {
      if (call.p_action === "lookup") return Response.json({ kind: "miss" });
      assertEquals(call.p_action, "claim");
      return Response.json(receipt);
    },
  });
  try {
    const response = await send({ fileData: fixtureFileData, idempotencyKey: fixtureIdempotencyKey });
    assertEquals(state.ledgerCalls.map((call) => call.p_action), ["lookup", "claim"]);
    assertEquals(state.trace.filter((event) => event.startsWith("write:")), []);
    assertEquals(state.directWrites, []);
    assertEquals(response.status, 200);
    const body = await response.json();
    assertEquals(body.success, true);
    assertEquals(body.isDuplicate, true);
    assertEquals(body.mediaFileId, receipt.mediaFileId);
    assertEquals(body.url, receipt.url);
    assertEquals(body.publicId, receipt.publicId);
  } finally {
    close();
  }
});

Deno.test("#621 ledger race: finish preserves the confirmed daily quota refusal", async () => {
  const { state, send, close } = await uploaderFixture({
    ledger: (call) => {
      if (call.p_action === "lookup") return Response.json({ kind: "miss" });
      if (call.p_action === "claim") return Response.json({ kind: "claimed", claimId: CLAIM_ID });
      assertEquals(call.p_action, "finish");
      return Response.json({
        code: "23514",
        details: null,
        hint: null,
        message: "MEDIA_QUOTA_DAILY_EXCEEDED: Daily upload limit of 5 reached. Upgrade your plan or try again tomorrow.",
      }, { status: 400 });
    },
  });
  try {
    const response = await send({ fileData: fixtureFileData, idempotencyKey: fixtureIdempotencyKey });
    assertEquals(state.ledgerCalls.map((call) => call.p_action), ["lookup", "claim", "finish"]);
    assertEquals(state.directWrites, []);
    assertEquals(response.status, 429);
    assertEquals((await response.json()).code, "MEDIA_QUOTA_DAILY_EXCEEDED");
  } finally {
    close();
  }
});

Deno.test("#621 keyed upload claims before transfer and replays an atomic finish after a lost reply", async () => {
  const row = fixtureMediaRow();
  const receipt = replayReceipt(row, ["cloudinary"], true);
  const sourceUrl = `${fixtureExternalUrl}?ticket=synthetic-single-use`;
  let committed = false;
  const { state, send, close } = await uploaderFixture({
    failOpeninary: true,
    ledger: (call) => {
      switch (call.p_action) {
        case "lookup": return Response.json(committed ? receipt : { kind: "miss" });
        case "claim": return Response.json({ kind: "claimed", claimId: CLAIM_ID });
        case "finish":
          committed = true;
          throw new TypeError("synthetic connection loss after commit");
        default: throw new Error(`Unexpected ledger action: ${call.p_action}`);
      }
    },
  });
  try {
    const input = {
      externalUrl: sourceUrl,
      idempotencyKey: fixtureIdempotencyKey,
      platforms: ["facebook"],
      socialAccountIds: [OWNED_ACCOUNT],
    };
    const first = await send(input);
    assertEquals(first.status, 503);
    const refusal = await first.json();
    assertEquals(refusal.success, false);
    assertEquals(refusal.retryable, true);

    const retry = await send(input);
    assertEquals(retry.status, 200);
    const replay = await retry.json();
    assertEquals(replay.success, true);
    assertEquals(replay.isDuplicate, true);
    assertEquals(replay.mediaFileId, row.id);
    assertEquals(replay.url, row.file_path);
    assertEquals(replay.publicId, row.cloudinary_public_id);
    assertEquals(replay.storedIn, ["cloudinary"]);
    assertEquals(replay.partial, true);

    assertEquals(state.originOpens, 1);
    assertEquals(state.providerFolders.length, 1);
    assertEquals(state.directWrites, []);
    assertEquals(state.trace.filter((event) => event !== "quota" && !event.startsWith("write:")), [
      "lookup", "origin", "claim", "finish", "lookup",
    ]);
    const claimAt = state.trace.indexOf("claim");
    const finishAt = state.trace.indexOf("finish");
    const quotaAt = state.trace.indexOf("quota");
    assert(quotaAt >= 0 && quotaAt < claimAt, "quota preflight must precede the claim");
    const writes = state.trace.filter((event) => event.startsWith("write:"));
    assertEquals(writes.sort(), ["write:cloudinary", "write:openinary"]);
    for (const write of writes) {
      assert(claimAt < state.trace.indexOf(write) && state.trace.indexOf(write) < finishAt);
    }

    const expectedFingerprint = await sha256Hex(new TextEncoder().encode(`url:image\0asset.png\0${sourceUrl}`));
    const [lookup, claim, finish, retryLookup] = state.ledgerCalls;
    assertEquals(state.ledgerCalls.map((call) => [call.p_action, call.p_user_id, call.p_key, call.p_fingerprint]),
      ["lookup", "claim", "finish", "lookup"].map((action) => [action, USER_ID, fixtureIdempotencyKey, expectedFingerprint]));
    const associations = { platforms: ["facebook"], socialAccountIds: [OWNED_ACCOUNT] };
    for (const call of [lookup, claim, retryLookup]) assertEquals(call.p_payload, associations);
    assertEquals(finish.p_payload.claimId, CLAIM_ID);
    assertEquals(finish.p_payload.platforms, associations.platforms);
    assertEquals(finish.p_payload.socialAccountIds, associations.socialAccountIds);
    assertEquals(finish.p_payload.partial, true);
    const media = finish.p_payload.media as Record<string, unknown>;
    assertEquals(media.file_path, row.file_path);
    assertEquals(media.cloudinary_public_id, row.cloudinary_public_id);
    assertEquals(media.file_size, fixturePng.length);
    assertEquals(media.mime_type, "image/png");
    for (const field of ["id", "user_id", "platforms", "social_account_ids"]) assert(!(field in media));
    const providers = finish.p_payload.providers as Array<Record<string, unknown>>;
    assertEquals(providers.map(({ provider, status }) => ({ provider, status })).sort((a, b) =>
      String(a.provider).localeCompare(String(b.provider))
    ), [
      { provider: "cloudinary", status: "ready" },
      { provider: "openinary", status: "failed" },
    ]);
    const ready = providers.find((provider) => provider.provider === "cloudinary");
    assertEquals(ready?.object_key, row.cloudinary_public_id);
    assertEquals(ready?.delivery_url, row.file_path);
    assertEquals(ready?.bytes, fixturePng.length);
    assertEquals(ready?.mime_type, "image/png");
    assert(!JSON.stringify(state.ledgerCalls).includes("synthetic-single-use"));
    assert(!JSON.stringify(state.ledgerCalls).includes("synthetic-provider-error"));
  } finally {
    close();
  }
});

Deno.test("#621 a second key binds a matching digest without rewriting original metadata", async () => {
  const digest = await sha256Hex(fixturePng);
  const row = {
    ...fixtureMediaRow({ idempotency_key: "original-key", content_sha256: digest }),
    current_object_version: 3,
  };
  const receipt = replayReceipt(row, ["cloudinary"]);
  let bound = false;
  const { state, send, close } = await uploaderFixture({
    ledger: (call) => {
      if (call.p_action === "lookup") return Response.json(bound ? receipt : { kind: "miss" });
      assertEquals(call.p_action, "bind");
      bound = true;
      return Response.json(receipt);
    },
  });
  try {
    state.digestRows.push(row);
    const input = {
      fileData: fixtureFileData,
      idempotencyKey: "additional-key",
      platforms: ["facebook"],
      socialAccountIds: [OWNED_ACCOUNT],
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await send(input);
      assertEquals(response.status, 200);
      const body = await response.json();
      assertEquals(body.isDuplicate, true);
      assertEquals(body.mediaFileId, row.id);
      assertEquals(body.url, row.file_path);
    }
    assertEquals(state.ledgerCalls.map((call) => [call.p_action, call.p_key]), [
      ["lookup", "additional-key"], ["bind", "additional-key"], ["lookup", "additional-key"],
    ]);
    assertEquals(state.ledgerCalls[1].p_payload, {
      mediaFileId: row.id,
      objectVersion: row.current_object_version,
      allowObjectChanged: true,
      platforms: input.platforms,
      socialAccountIds: input.socialAccountIds,
    });
    assert(state.mediaSelectUrls.some((query) =>
      new URLSearchParams(query).get("metadata->>content_sha256") === `eq.${digest}`
    ));
    assertEquals(state.providerFolders, []);
    assertEquals(state.directWrites, [], "the alias must neither patch metadata nor insert another media row");
  } finally {
    close();
  }
});

Deno.test("#621 uploader validates every social account against the effective owner before attaching it", async (t) => {
  const encode = (value: unknown) => btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const ownerJwt = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
    sub: USER_ID,
    role: "authenticated",
    aud: "authenticated",
    email: "user@example.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}.fixture-signature-abcd`;
  const digest = await sha256Hex(fixturePng);
  const cases = [
    { name: "service fresh upload rejects a partially resolved set", bearer: SERVICE_KEY, merge: false, ids: [OWNED_ACCOUNT, MISSING_ACCOUNT], accepted: false },
    { name: "service digest merge rejects a foreign account", bearer: SERVICE_KEY, merge: true, ids: [OWNED_ACCOUNT, FOREIGN_ACCOUNT], accepted: false },
    { name: "service fresh upload records both owned accounts", bearer: SERVICE_KEY, merge: false, ids: [OWNED_ACCOUNT, SECOND_OWNED_ACCOUNT], accepted: true },
    { name: "browser cannot attach a foreign account by claiming its owner in the body", bearer: ownerJwt, merge: false, ids: [FOREIGN_ACCOUNT], accepted: false },
    { name: "browser digest merge accepts an owned account", bearer: ownerJwt, merge: true, ids: [OWNED_ACCOUNT], accepted: true },
  ];
  for (const scenario of cases) {
    await t.step(scenario.name, async () => {
      const { state, send, close } = await uploaderFixture();
      try {
        if (scenario.merge) state.digestRows.push(fixtureMediaRow({ content_sha256: digest }));
        const response = await send({
          ...(scenario.merge || scenario.accepted ? { fileData: fixtureFileData } : { externalUrl: fixtureExternalUrl }),
          userId: scenario.bearer === SERVICE_KEY ? USER_ID : FOREIGN_USER,
          socialAccountIds: scenario.ids,
        }, scenario.bearer);
        if (scenario.accepted) {
          assertEquals(response.status, 200);
          assertEquals((await response.json()).isDuplicate === true, scenario.merge);
          const rows = scenario.merge ? state.mediaPatches : state.insertedMedia;
          assertEquals(rows.map((row) => row.social_account_ids), [scenario.ids]);
          assertEquals(state.providerFolders.length, scenario.merge ? 0 : 1);
          assertEquals((scenario.merge ? state.insertedMedia : state.mediaPatches).length, 0);
        } else {
          assertEquals(state.originOpens, 0);
          assertEquals(state.providerFolders, []);
          assertEquals(state.insertedMedia, []);
          assertEquals(state.mediaPatches, []);
          assert(response.status >= 400 && response.status < 500, `expected ownership refusal, got ${response.status}`);
        }
        assertEquals(state.socialAccountReads.map((params) => params.get("user_id")), [`eq.${USER_ID}`]);
        const idFilter = state.socialAccountReads[0].get("id");
        assert(idFilter?.startsWith("in.(") && idFilter.endsWith(")"));
        assertEquals(idFilter!.slice(4, -1).split(",").sort(), [...scenario.ids].sort());
      } finally {
        close();
      }
    });
  }
});

Deno.test("an unreadable or malformed idempotency lookup returns a retryable 503 before any origin fetch or upload", async (t) => {
  const prevFetch = globalThis.fetch;
  const prevServe = Deno.serve;
  const restoreEnv = setFixtureEnv();

  type Handler = (request: Request, url: URL) => Response | Promise<Response>;

  const makeSupabaseHandler = (state: {
    systemLogs: Array<Record<string, unknown>>;
    insertedMedia: Array<Record<string, unknown>>;
    lookup: () => Response | Promise<Response>;
    lookupTrace: string[];
  }): Handler => async (request, url) => {
    const path = url.pathname;
    if (path === LEDGER_RPC) {
      const call = await readLedgerCall(request);
      assertEquals(call.p_action, "lookup");
      state.lookupTrace.push("ledger");
      return Response.json({ kind: "miss" });
    }
    if (path === "/rest/v1/profiles") {
      return Response.json({ id: USER_ID, email: "user@example.com", full_name: "Fixture" });
    }
    if (path === "/rest/v1/system_logs" && request.method === "POST") {
      state.systemLogs.push(await request.json());
      return new Response(null, { status: 201 });
    }
    if (path === "/rest/v1/user_subscriptions" || path === "/rest/v1/user_roles") {
      return Response.json(null);
    }
    if (path === "/rest/v1/app_settings") return Response.json(null);
    if (path === "/rest/v1/rpc/media_upload_quota_remaining") return Response.json(10);
    if (path === "/rest/v1/rpc/effective_user_quotas") return Response.json({ max_media_uploads_per_day: 5 });
    if (path === "/rest/v1/rpc/next_media_seq") return Response.json(1);
    if (path === "/rest/v1/media_files") {
      if (request.method === "GET") {
        state.lookupTrace.push("legacy");
        return state.lookup();
      }
      if (request.method === "POST") {
        state.insertedMedia.push(await request.json());
        return Response.json({ id: MEDIA_ID });
      }
      return new Response(null, { status: 204 });
    }
    if (path === "/rest/v1/media_file_providers") {
      return request.method === "POST" ? new Response(null, { status: 201 }) : Response.json([]);
    }
    throw new Error(`Unexpected Supabase request: ${request.method} ${path}`);
  };

  const base64Png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  try {
    Deno.serve = (() => ({})) as unknown as typeof Deno.serve;
    const { handleCloudinaryUpload } = await import("./index.ts?cloudinary-upload-idempotency-lookup-test");
    Deno.serve = prevServe;

    const scenarios: Array<{
      name: string;
      lookup: () => Response | Promise<Response>;
      source: "url" | "base64";
    }> = [
      {
        name: "lookup query returns a database error",
        source: "url",
        lookup: () => Response.json({ message: "db unavailable" }, { status: 500 }),
      },
      {
        name: "lookup query rejects",
        source: "url",
        lookup: () => Promise.reject(new Error("network down")),
      },
      {
        name: "lookup returns a non-array body",
        source: "url",
        lookup: () => Response.json({ unexpected: true }),
      },
      {
        name: "row with missing id",
        source: "url",
        lookup: () => Response.json([{
          file_path: "https://cdn.example.com/old.png",
          cloudinary_public_id: null,
          file_type: "image",
          platforms: [],
          social_account_ids: [],
          current_object_version: 1,
          retention_state: null,
          metadata: { idempotency_key: "lookup-key-1" },
        }]),
      },
      {
        name: "row with empty file_path",
        source: "url",
        lookup: () => Response.json([{
          id: "row-1",
          file_path: "",
          cloudinary_public_id: null,
          file_type: "image",
          platforms: [],
          social_account_ids: [],
          current_object_version: 1,
          retention_state: null,
          metadata: { idempotency_key: "lookup-key-1" },
        }]),
      },
      {
        name: "row with array metadata",
        source: "url",
        lookup: () => Response.json([{
          id: "row-1",
          file_path: "https://cdn.example.com/old.png",
          cloudinary_public_id: null,
          file_type: "image",
          platforms: [],
          social_account_ids: [],
          current_object_version: 1,
          retention_state: null,
          metadata: ["lookup-key-1"],
        }]),
      },
      {
        name: "row whose stored key does not match the requested key",
        source: "url",
        lookup: () => Response.json([{
          id: "row-1",
          file_path: "https://cdn.example.com/old.png",
          cloudinary_public_id: null,
          file_type: "image",
          platforms: [],
          social_account_ids: [],
          current_object_version: 1,
          retention_state: null,
          metadata: { idempotency_key: "other-key" },
        }]),
      },
      {
        name: "row with empty fingerprint",
        source: "url",
        lookup: () => Response.json([{
          id: "row-1",
          file_path: "https://cdn.example.com/old.png",
          cloudinary_public_id: null,
          file_type: "image",
          platforms: [],
          social_account_ids: [],
          current_object_version: 1,
          retention_state: null,
          metadata: { idempotency_key: "lookup-key-1", idempotency_fingerprint: "" },
        }]),
      },
      {
        name: "row with non-integer current_object_version",
        source: "url",
        lookup: () => Response.json([{
          id: "row-1",
          file_path: "https://cdn.example.com/old.png",
          cloudinary_public_id: null,
          file_type: "image",
          platforms: [],
          social_account_ids: [],
          current_object_version: "1",
          retention_state: null,
          metadata: { idempotency_key: "lookup-key-1" },
        }]),
      },
      {
        name: "row with non-string platform entry",
        source: "url",
        lookup: () => Response.json([{
          id: "row-1",
          file_path: "https://cdn.example.com/old.png",
          cloudinary_public_id: null,
          file_type: "image",
          platforms: ["facebook", 5],
          social_account_ids: [],
          current_object_version: 1,
          retention_state: null,
          metadata: { idempotency_key: "lookup-key-1" },
        }]),
      },
      {
        name: "base64 upload with failed lookup",
        source: "base64",
        lookup: () => Response.json({ message: "db unavailable" }, { status: 500 }),
      },
    ];

    for (const scenario of scenarios) {
      await t.step(scenario.name, async () => {
        const state = {
          systemLogs: [] as Array<Record<string, unknown>>,
          insertedMedia: [] as Array<Record<string, unknown>>,
          lookup: scenario.lookup,
          lookupTrace: [] as string[],
        };
        const handleSupabase = makeSupabaseHandler(state);
        let originFetches = 0;
        let cloudinaryUploads = 0;
        globalThis.fetch = async (input, init) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          if (url.origin === SUPABASE_ORIGIN) return await handleSupabase(request, url);
          if (url.hostname === "cdn.example.com") {
            originFetches++;
            return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { "content-type": "image/png" } });
          }
          if (url.hostname === "api.cloudinary.com") {
            cloudinaryUploads++;
            return Response.json({ secure_url: "https://res.cloudinary.com/fixture-cloud/upload/v1/x", public_id: "x" });
          }
          throw new Error(`Unexpected fetch: ${request.method} ${url.toString()}`);
        };

        const body = scenario.source === "url"
          ? {
            userId: USER_ID,
            externalUrl: "https://cdn.example.com/retry.png",
            fileName: "retry.png",
            fileType: "image",
            idempotencyKey: "lookup-key-1",
          }
          : {
            userId: USER_ID,
            fileData: base64Png,
            fileName: "retry.png",
            fileType: "image",
            idempotencyKey: "lookup-key-1",
          };
        const response = await handleCloudinaryUpload(
          new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
            body: JSON.stringify(body),
          }),
          {
            externalFetcher: (input, init) => globalThis.fetch(input, init),
            resolveDns: (_host, recordType) => Promise.resolve(recordType === "A" ? ["93.184.216.34"] : []),
          },
        );
        assertEquals(state.lookupTrace, ["ledger", "legacy"], scenario.name);
        assertEquals(response.status, 503, scenario.name);
        const payload = await response.json();
        assertEquals(payload.success, false, scenario.name);
        assertEquals(payload.code, "idempotency_lookup_unavailable", scenario.name);
        assertEquals(payload.retryable, true, scenario.name);
        assertEquals(originFetches, 0, scenario.name);
        assertEquals(cloudinaryUploads, 0, scenario.name);
        assertEquals(state.insertedMedia.length, 0, scenario.name);
        assertEquals(state.systemLogs.length, 1, scenario.name);
        assertEquals(
          (state.systemLogs[0].metadata as Record<string, unknown>).reason,
          "idempotency_lookup_unavailable",
          scenario.name,
        );
      });
    }
  } finally {
    globalThis.fetch = prevFetch;
    Deno.serve = prevServe;
    restoreEnv();
  }
});

Deno.test("browser-authenticated video insert writes track evidence through the service client with caller identity and owner-scoped read", async () => {
  const prevFetch = globalThis.fetch;
  const prevServe = Deno.serve;
  const prevDns = Deno.resolveDns;
  const restoreEnv = setFixtureEnv();
  const ANON_KEY = "fixture-anon-key";
  const encode = (value: unknown) => btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const ownerJwt = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
    sub: USER_ID,
    role: "authenticated",
    aud: "authenticated",
    email: "user@example.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}.fixture-signature-abcd`;

  type Handler = (request: Request, url: URL) => Response | Promise<Response>;
  const events: Array<{ method: string; path: string; apiKey: string | null; bearer: string | null }> = [];
  const insertedMedia: Array<Record<string, unknown>> = [];

  function box(tag: string, payload: string): string {
    return String.fromCharCode(0, 0, 0, payload.length + 8) + tag + payload;
  }
  const confirmedMp4 = Uint8Array.from(
    box("ftyp", "isom\0\0\0\0isommp42") +
      box("moov", box("trak", box("mdia", box("hdlr", "\0".repeat(8) + "vide" + "\0".repeat(4))))),
    (byte) => byte.charCodeAt(0),
  );

  const handler: Handler = async (request, url) => {
    const path = url.pathname;
    const apiKey = request.headers.get("apikey");
    const bearer = request.headers.get("authorization");
    events.push({ method: request.method, path, apiKey, bearer });
    if (path === "/auth/v1/user") {
      return Response.json({ id: USER_ID, aud: "authenticated", role: "authenticated", email: "user@example.com" });
    }
    if (path === "/rest/v1/profiles") {
      return Response.json({ id: USER_ID, email: "user@example.com" });
    }
    if (path === "/rest/v1/system_logs" && request.method === "POST") {
      return new Response(null, { status: 201 });
    }
    if (path === "/rest/v1/app_settings") {
      if (url.searchParams.get("key") === "eq.cdn_storage") {
        return Response.json({
          value: { write_policy: { providers: ["cloudinary"], required: ["cloudinary"] }, read_preference: "cloudinary" },
        });
      }
      return Response.json(null);
    }
    if (path === "/rest/v1/rpc/media_upload_quota_remaining") return Response.json(10);
    if (path === "/rest/v1/rpc/effective_user_quotas") return Response.json({ max_media_uploads_per_day: 5 });
    if (path === "/rest/v1/rpc/next_media_seq") return Response.json(1);
    if (path === "/rest/v1/media_files") {
      if (request.method === "GET") return Response.json([]);
      if (request.method === "POST") {
        insertedMedia.push(await request.json());
        return Response.json({ id: MEDIA_ID });
      }
    }
    if (path === "/rest/v1/media_file_providers") {
      return request.method === "POST" ? new Response(null, { status: 201 }) : Response.json([]);
    }
    throw new Error(`Unexpected Supabase request: ${request.method} ${url.pathname}`);
  };

  Deno.resolveDns = ((_host: string, rt: Deno.RecordType) =>
    Promise.resolve(rt === "A" ? ["93.184.216.34"] : [])) as unknown as typeof Deno.resolveDns;

  let call: ((req: Request) => Response | Promise<Response>) | undefined;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === SUPABASE_ORIGIN) return await handler(request, url);
    if (url.hostname === "cdn.example.com") {
      return new Response(confirmedMp4, { status: 200, headers: { "content-type": "video/mp4" } });
    }
    if (url.hostname === "api.cloudinary.com") {
      return Response.json({
        secure_url: "https://res.cloudinary.com/fixture-cloud/video/upload/v1/asset",
        public_id: "fixture-public-id",
        bytes: confirmedMp4.length,
        format: "mp4",
        video: { codec: "h264" },
      });
    }
    throw new Error(`Unexpected fetch: ${request.method} ${url.toString()}`);
  };

  try {
    Deno.serve = ((registered: (req: Request) => Response | Promise<Response>) => {
      call = registered;
      return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
    }) as typeof Deno.serve;
    await import("./index.ts?cloudinary-upload-browser-writer-test");
    Deno.serve = prevServe;
    assert(call);
    const invoke = call;

    const browserMp4 = `data:video/mp4;base64,${btoa(String.fromCharCode(...confirmedMp4))}`;
    const response = await invoke(new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerJwt}`, apikey: ANON_KEY },
      body: JSON.stringify({
        fileData: browserMp4,
        fileName: "browser-reel.mp4",
        fileType: "video",
        // Request-selected ownership must be ignored for a browser-authenticated caller.
        userId: "f1000000-0000-4000-8000-000000000099",
      }),
    }));
    assertEquals(response.status, 200, await response.clone().text());
    assertEquals(insertedMedia.length, 1);
    const row = insertedMedia[0];
    assertEquals(row.user_id, USER_ID);
    assertEquals(row.storage_bucket, "cloudinary");
    const metadata = row.metadata as Record<string, unknown>;
    assertEquals(metadata.video_track_confirmed, true);
    assertEquals(metadata.video_track_version, 1);

    // The evidence-bearing insert is issued by the service client, never the caller's user client.
    const mediaInsert = events.find((event) => event.path === "/rest/v1/media_files" && event.method === "POST");
    assert(mediaInsert);
    assertEquals(mediaInsert.apiKey, SERVICE_KEY);
    assertEquals(mediaInsert.bearer, `Bearer ${SERVICE_KEY}`);
    // The caller's bearer never reaches the evidence write.
    assertEquals(mediaInsert.bearer?.includes(ownerJwt), false);
    // Identity was still derived from the authenticated caller's own JWT.
    const userLookup = events.find((event) => event.path === "/auth/v1/user");
    assert(userLookup);
    assertEquals(userLookup.bearer, `Bearer ${ownerJwt}`);
    // Owner-scoped reads stay on the caller's user client.
    const mediaRead = events.find((event) => event.path === "/rest/v1/media_files" && event.method === "GET");
    assert(mediaRead);
    assertEquals(mediaRead.bearer, `Bearer ${ownerJwt}`);
    assertEquals(mediaRead.apiKey, ANON_KEY);
  } finally {
    globalThis.fetch = prevFetch;
    Deno.serve = prevServe;
    Deno.resolveDns = prevDns;
    restoreEnv();
  }
});

Deno.test("an adopted Openinary video copy records negative track evidence at the new version while fresh objects keep positive evidence", async () => {
  const prevFetch = globalThis.fetch;
  const prevServe = Deno.serve;
  const prevDns = Deno.resolveDns;
  const restoreEnv = setFixtureEnv();
  const prevPrefix = Deno.env.get("OPENINARY_FOLDER_PREFIX");
  Deno.env.set("OPENINARY_SERVER_URL", "https://openinary-fixture.invalid");
  Deno.env.set("OPENINARY_API_KEY", "fixture-openinary-key");
  Deno.env.delete("OPENINARY_FOLDER_PREFIX");

  function box(tag: string, payload: string): string {
    return String.fromCharCode(0, 0, 0, payload.length + 8) + tag + payload;
  }
  const confirmedMp4 = Uint8Array.from(
    box("ftyp", "isom\0\0\0\0isommp42") +
      box("moov", box("trak", box("mdia", box("hdlr", "\0".repeat(8) + "vide" + "\0".repeat(4))))),
    (byte) => byte.charCodeAt(0),
  );
  const today = getTodayFolder();
  const baseName = `postora_${today}_${USER_ID}_1`;
  const folder = `postora.cloud/media/user_at_example_com/${today}`;
  const requestedPath = `${folder}/${baseName}.mp4`;
  const STREAM_BYTES = 15 * 1024 * 1024;

  type Scenario = {
    providers: string[];
    listedSize: number | null;
    streamed?: boolean;
    insertError?: string;
  };

  Deno.resolveDns = ((_host: string, rt: Deno.RecordType) =>
    Promise.resolve(rt === "A" ? ["93.184.216.34"] : [])) as unknown as typeof Deno.resolveDns;
  const uploadDeps = {
    externalFetcher: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init),
    resolveDns: (host: string, recordType: "A" | "AAAA") => Deno.resolveDns(host, recordType),
  };

  let invoke: ((req: Request) => Promise<Response>) | undefined;

  async function run(scenario: Scenario) {
    const state = {
      systemLogs: [] as Array<Record<string, unknown>>,
      insertedMedia: [] as Array<Record<string, unknown>>,
      mediaSelectUrls: [] as string[],
      recentCandidates: [] as Array<Record<string, unknown>>,
      writeProviders: scenario.providers,
      ...(scenario.insertError ? { mediaInsertError: scenario.insertError } : {}),
    };
    const handleSupabase = createSupabaseFetchHandler(state);
    const providerInserts: Array<Record<string, unknown>> = [];
    const openinary = { posts: 0, deletes: [] as string[] };
    let originFetches = 0;
    let streamCanceled = false;
    let streamAborted = false;
    let prefixSent = false;

    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === SUPABASE_ORIGIN) {
        if (url.pathname === "/rest/v1/media_file_providers" && request.method === "POST") {
          const body = await request.json();
          providerInserts.push(...(Array.isArray(body) ? body : [body]));
          return new Response(null, { status: 201 });
        }
        return await handleSupabase(request, url);
      }
      if (url.hostname === "openinary-fixture.invalid") {
        if (request.method === "GET" && url.pathname === "/api/storage") {
          const files = scenario.listedSize === null
            ? []
            : [{ name: `${baseName}.mp4`, path: requestedPath, size: scenario.listedSize }];
          return Response.json({ folders: [], files });
        }
        if (request.method === "POST" && url.pathname === "/api/upload") {
          openinary.posts++;
          const form = await request.formData();
          const fileEntry = form.get("files");
          const name = fileEntry instanceof File ? fileEntry.name : "";
          return Response.json({ success: true, files: [{ path: `${String(form.get("folder"))}/${name}` }] });
        }
        if (request.method === "DELETE" && url.pathname.startsWith("/api/storage/")) {
          openinary.deletes.push(decodeURIComponent(url.pathname.slice("/api/storage/".length)));
          return Response.json({ success: true });
        }
      }
      if (url.hostname === "cdn.example.com") {
        originFetches++;
        if (scenario.streamed) {
          init?.signal?.addEventListener("abort", () => {
            streamAborted = true;
          });
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!prefixSent) {
                prefixSent = true;
                const prefix = new Uint8Array(4096);
                prefix.set(confirmedMp4, 0);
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
            headers: { "content-type": "video/mp4", "content-length": String(STREAM_BYTES) },
          });
        }
        return new Response(confirmedMp4, { status: 200, headers: { "content-type": "video/mp4" } });
      }
      if (url.hostname === "api.cloudinary.com") {
        return Response.json({
          secure_url: "https://res.cloudinary.com/fixture-cloud/video/upload/v1/fresh",
          public_id: "fresh-public-id",
          bytes: confirmedMp4.length,
          format: "mp4",
          video: { codec: "h264" },
        });
      }
      throw new Error(`Unexpected fetch during adopted evidence test: ${request.method} ${url.toString()}`);
    };

    assert(invoke);
    const response = await invoke(new Request(`${SUPABASE_ORIGIN}/functions/v1/cloudinary-upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}` },
      body: JSON.stringify({
        userId: USER_ID,
        externalUrl: scenario.streamed ? "https://cdn.example.com/streamed.mp4" : "https://cdn.example.com/adopted.mp4",
        fileName: "adopted.mp4",
        fileType: "video",
      }),
    }));
    return {
      response,
      state,
      providerInserts,
      openinary,
      originFetches: () => originFetches,
      streamCleanup: () => ({ streamCanceled, streamAborted }),
    };
  }

  try {
    Deno.serve = ((_registered: ServeHandler) => {
      return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
    }) as typeof Deno.serve;
    const mod = await import("./index.ts?cloudinary-upload-adopted-evidence-test");
    Deno.serve = prevServe;
    invoke = (req: Request) => mod.handleCloudinaryUpload(req, uploadDeps);

    // Equal path and size at the destination is adoption, not proof of the same bytes:
    // the positive source inspection must not certify the pre-existing Openinary object.
    const adopted = await run({ providers: ["openinary"], listedSize: confirmedMp4.length });
    assertEquals(adopted.response.status, 200);
    assertEquals((await adopted.response.json()).storedIn, ["openinary"]);
    assertEquals(adopted.openinary.posts, 0, "an adopted upload must not post bytes");
    assertEquals(adopted.originFetches(), 1, "adoption must not fetch the source a second time");
    assertEquals(adopted.state.insertedMedia.length, 1);
    assertEquals(adopted.state.insertedMedia[0].storage_bucket, "openinary");
    const adoptedMeta = adopted.state.insertedMedia[0].metadata as Record<string, unknown>;
    assertEquals(adoptedMeta.video_track_confirmed, false, "an adopted Openinary copy must not record positive evidence");
    assertEquals(adoptedMeta.video_track_version, 1);
    const adoptedOpeninaryRow = adopted.providerInserts.find((row) => row.provider === "openinary");
    assert(adoptedOpeninaryRow);
    assertEquals(adoptedOpeninaryRow.object_key, requestedPath);
    assertEquals(adoptedOpeninaryRow.object_version, 1);

    // Another provider's codec cannot certify an adopted Openinary copy either.
    const mixed = await run({ providers: ["openinary", "cloudinary"], listedSize: confirmedMp4.length });
    assertEquals(mixed.response.status, 200);
    assertEquals((await mixed.response.json()).storedIn, ["openinary", "cloudinary"]);
    assertEquals(mixed.openinary.posts, 0);
    const mixedMeta = mixed.state.insertedMedia[0].metadata as Record<string, unknown>;
    assertEquals(mixedMeta.video_track_confirmed, false, "a mixed-provider write with an adopted copy must record negative evidence");
    assertEquals(mixedMeta.video_track_version, 1);

    // Fresh-object control: a real Openinary upload keeps the positive track evidence.
    const fresh = await run({ providers: ["openinary"], listedSize: null });
    assertEquals(fresh.response.status, 200);
    assertEquals(fresh.openinary.posts, 1);
    const freshMeta = fresh.state.insertedMedia[0].metadata as Record<string, unknown>;
    assertEquals(freshMeta.video_track_confirmed, true);
    assertEquals(freshMeta.video_track_version, 1);

    // Streamed adoption keeps the stream cleanup and records negative evidence.
    const streamed = await run({ providers: ["openinary"], listedSize: STREAM_BYTES, streamed: true });
    assertEquals(streamed.response.status, 200);
    assertEquals(streamed.openinary.posts, 0, "an adopted stream must not post bytes");
    assertEquals(streamed.streamCleanup(), { streamCanceled: true, streamAborted: true });
    const streamedMeta = streamed.state.insertedMedia[0].metadata as Record<string, unknown>;
    assertEquals(streamedMeta.video_track_confirmed, false, "a streamed prefix inspection must not certify an adopted copy");
    assertEquals(streamedMeta.video_track_version, 1);

    // Quota refusal after adoption must not delete the pre-existing adopted object.
    const refused = await run({
      providers: ["openinary"],
      listedSize: confirmedMp4.length,
      insertError: "MEDIA_QUOTA_DAILY_EXCEEDED: Daily upload limit of 5 reached. Upgrade your plan or try again tomorrow.",
    });
    assertEquals(refused.response.status, 429);
    assertEquals((await refused.response.json()).code, "MEDIA_QUOTA_DAILY_EXCEEDED");
    assertEquals(refused.openinary.posts, 0);
    assertEquals(refused.openinary.deletes, [], "quota cleanup must not delete an adopted object");
  } finally {
    globalThis.fetch = prevFetch;
    Deno.serve = prevServe;
    Deno.resolveDns = prevDns;
    restoreEnv();
    if (prevPrefix === undefined) Deno.env.delete("OPENINARY_FOLDER_PREFIX");
    else Deno.env.set("OPENINARY_FOLDER_PREFIX", prevPrefix);
  }
});
