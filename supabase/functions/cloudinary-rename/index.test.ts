import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

const ORIGIN = "https://cloudinary-rename-fixture.invalid";
const SERVICE_KEY = "fixture-rename-service-role-key";
const ANON_KEY = "fixture-rename-anon-key";
const CLOUDINARY_API_KEY = "fixture-cloudinary-api-key";
const CLOUDINARY_API_SECRET = "fixture-cloudinary-api-secret";
const OPENINARY_API_KEY = "fixture-openinary-api-key";
const OWNER = "c1000000-0000-4000-8000-000000000001";
const OWNER_EMAIL = "rename-owner@example.invalid";
const FILE_ID = "c2000000-0000-4000-8000-000000000001";
const OLD_PUBLIC_ID = "media/old-private-name";
const OLD_FILE_PATH = "https://res.cloudinary.com/fixture-cloud/image/upload/v1/media/old-private-name.png";
const NEW_NAME = "renamed-secret-name";
const NEW_PUBLIC_ID = `media/${NEW_NAME}`;
const NEW_SECURE_URL = `https://res.cloudinary.com/fixture-cloud/image/upload/v1/${NEW_PUBLIC_ID}`;

type Handler = (request: Request) => Response | Promise<Response>;

Deno.test("rename conflict returns 409 and logs one sanitized refusal before responding", async () => {
  const prevFetch = globalThis.fetch;
  const prevServe = Deno.serve;
  const envKeys = [
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "CLOUDINARY_CLOUD_NAME",
    "CLOUDINARY_API_KEY",
    "CLOUDINARY_API_SECRET",
    "OPENINARY_SERVER_URL",
    "OPENINARY_API_KEY",
    "OPENINARY_FOLDER_PREFIX",
  ];
  const previousEnv = new Map(envKeys.map((key) => [key, Deno.env.get(key)]));
  Deno.env.set("SUPABASE_URL", ORIGIN);
  Deno.env.set("SUPABASE_ANON_KEY", ANON_KEY);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE_KEY);
  Deno.env.set("CLOUDINARY_CLOUD_NAME", "fixture-cloud");
  Deno.env.set("CLOUDINARY_API_KEY", CLOUDINARY_API_KEY);
  Deno.env.set("CLOUDINARY_API_SECRET", CLOUDINARY_API_SECRET);
  Deno.env.set("OPENINARY_SERVER_URL", "https://openinary-fixture.invalid");
  Deno.env.set("OPENINARY_API_KEY", OPENINARY_API_KEY);
  Deno.env.delete("OPENINARY_FOLDER_PREFIX");

  const events: string[] = [];
  const systemLogs: Array<Record<string, unknown>> = [];
  const mediaPatches: URL[] = [];
  let cloudinaryRenames = 0;
  let openinaryUploads = 0;
  let handler: Handler | undefined;

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.origin === ORIGIN) {
      if (url.pathname === "/auth/v1/user") {
        return Response.json({ id: OWNER, aud: "authenticated", role: "authenticated", email: OWNER_EMAIL });
      }
      const table = url.pathname.replace("/rest/v1/", "");
      if (table === "media_files" && request.method === "GET") {
        return Response.json({
          id: FILE_ID,
          user_id: OWNER,
          file_path: OLD_FILE_PATH,
          storage_bucket: "cloudinary",
          cloudinary_public_id: OLD_PUBLIC_ID,
          file_type: "image",
          mime_type: "image/png",
          file_size: 1234,
          current_object_version: 2,
          metadata: { original_filename: "old-private-name.png", kind: "image" },
        });
      }
      if (table === "media_files" && request.method === "PATCH") {
        events.push("media_files_patch");
        mediaPatches.push(url);
        // Zero rows returned by the owner/version filtered PATCH: the file changed concurrently.
        return Response.json([]);
      }
      if (table === "app_settings") {
        return Response.json({ value: { write_policy: { providers: ["cloudinary", "openinary"] } } });
      }
      if (table === "media_file_providers") {
        if (request.method === "POST") {
          events.push("media_file_providers_insert");
          return new Response(null, { status: 201 });
        }
        if (url.searchParams.get("select")?.includes("object_key")) {
          return Response.json({ object_version: 2, object_key: OLD_PUBLIC_ID });
        }
        return Response.json([{ object_version: 2 }]);
      }
      if (table === "system_logs" && request.method === "POST") {
        events.push("system_logs");
        systemLogs.push(await request.json());
        return new Response(null, { status: 201 });
      }
      if (["profiles", "user_subscriptions", "user_roles"].includes(table)) {
        return Response.json(null);
      }
      throw new Error(`Unexpected Supabase request: ${request.method} ${url.pathname}`);
    }

    if (url.hostname === "res.cloudinary.com" && url.pathname === new URL(OLD_FILE_PATH).pathname) {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    if (url.hostname === "openinary-fixture.invalid") {
      if (request.method === "GET" && url.pathname === "/api/storage") {
        return Response.json({ folders: [], files: [] });
      }
      if (request.method === "POST" && url.pathname === "/api/upload") {
        openinaryUploads++;
        const form = await request.formData();
        const folder = String(form.get("folder"));
        const file = form.get("files");
        const name = file instanceof File ? file.name : "";
        return Response.json({ success: true, files: [{ path: `${folder}/${name}` }] });
      }
    }
    if (url.hostname === "api.cloudinary.com" && url.pathname.endsWith("/image/rename")) {
      cloudinaryRenames++;
      return Response.json({ secure_url: NEW_SECURE_URL, public_id: NEW_PUBLIC_ID });
    }
    throw new Error(`Unexpected fetch: ${request.method} ${url.toString()}`);
  };

  try {
    Deno.serve = ((registered: Handler) => {
      handler = registered;
      return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
    }) as typeof Deno.serve;
    await import("./index.ts?cloudinary-rename-conflict-test");
    Deno.serve = prevServe;
    assert(handler);
    const invoke = handler;

    const response = await invoke(new Request(`${ORIGIN}/functions/v1/cloudinary-rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer fixture-owner-token" },
      body: JSON.stringify({ fileId: FILE_ID, newName: NEW_NAME }),
    }));

    // Provider rename and Openinary staging both succeeded before the DB swap.
    assertEquals(cloudinaryRenames, 1);
    assertEquals(openinaryUploads, 1);
    // The PATCH is filtered by owner and observed version.
    assertEquals(mediaPatches.length, 1);
    assertEquals(mediaPatches[0].searchParams.get("id"), `eq.${FILE_ID}`);
    assertEquals(mediaPatches[0].searchParams.get("user_id"), `eq.${OWNER}`);
    assertEquals(mediaPatches[0].searchParams.get("current_object_version"), "eq.2");

    assertEquals(response.status, 409);
    const body = await response.json();
    assertEquals(body.success, false);

    // One sanitized refusal audit row is written before the response.
    assertEquals(systemLogs.length, 1);
    assertEquals(events[events.length - 1], "system_logs");
    const log = systemLogs[0];
    assertEquals(log.source, "cloudinary-rename");
    assertEquals(log.user_id, OWNER);
    const metadata = (log.metadata ?? {}) as Record<string, unknown>;
    assertEquals(metadata.media_file_id, FILE_ID);
    assertEquals(metadata.reason, "rename_version_conflict");

    const serialized = JSON.stringify(log);
    for (const forbidden of [
      NEW_NAME,
      OLD_PUBLIC_ID,
      NEW_PUBLIC_ID,
      OLD_FILE_PATH,
      NEW_SECURE_URL,
      "res.cloudinary.com",
      "https://",
      CLOUDINARY_API_SECRET,
      CLOUDINARY_API_KEY,
      SERVICE_KEY,
      ANON_KEY,
      OPENINARY_API_KEY,
      OWNER_EMAIL,
      "fixture-owner-token",
      "old-private-name.png",
    ]) {
      assertEquals(serialized.includes(forbidden), false, `log must not contain ${forbidden}`);
    }
  } finally {
    globalThis.fetch = prevFetch;
    Deno.serve = prevServe;
    for (const [key, value] of previousEnv) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
});

Deno.test("browser-authenticated video rename writes evidence through the service client and keeps owner-scoped reads and version CAS", async () => {
  const prevFetch = globalThis.fetch;
  const prevServe = Deno.serve;
  const envKeys = [
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "CLOUDINARY_CLOUD_NAME",
    "CLOUDINARY_API_KEY",
    "CLOUDINARY_API_SECRET",
    "OPENINARY_SERVER_URL",
    "OPENINARY_API_KEY",
    "OPENINARY_FOLDER_PREFIX",
  ];
  const previousEnv = new Map(envKeys.map((key) => [key, Deno.env.get(key)]));
  Deno.env.set("SUPABASE_URL", ORIGIN);
  Deno.env.set("SUPABASE_ANON_KEY", ANON_KEY);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE_KEY);
  Deno.env.set("CLOUDINARY_CLOUD_NAME", "fixture-cloud");
  Deno.env.set("CLOUDINARY_API_KEY", CLOUDINARY_API_KEY);
  Deno.env.set("CLOUDINARY_API_SECRET", CLOUDINARY_API_SECRET);
  Deno.env.delete("OPENINARY_SERVER_URL");
  Deno.env.delete("OPENINARY_API_KEY");
  Deno.env.delete("OPENINARY_FOLDER_PREFIX");

  const encode = (value: unknown) => btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const ownerJwt = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
    sub: OWNER,
    role: "authenticated",
    aud: "authenticated",
    email: OWNER_EMAIL,
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}.fixture-signature-abcd`;

  const VIDEO_FILE_ID = "c2000000-0000-4000-8000-000000000002";
  const OLD_VIDEO_PUBLIC_ID = "media/old-private-reel";
  const OLD_VIDEO_PATH = "https://res.cloudinary.com/fixture-cloud/video/upload/v1/media/old-private-reel.mp4";
  const NEW_VIDEO_PUBLIC_ID = `media/${NEW_NAME}`;
  const NEW_VIDEO_URL = `https://res.cloudinary.com/fixture-cloud/video/upload/v1/${NEW_VIDEO_PUBLIC_ID}.mp4`;

  type Handler = (request: Request) => Response | Promise<Response>;
  const events: Array<{ method: string; path: string; apiKey: string | null; bearer: string | null }> = [];
  const mediaPatches: Array<{ url: URL; body: Record<string, unknown> }> = [];
  let handler: Handler | undefined;

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const apiKey = request.headers.get("apikey");
    const bearer = request.headers.get("authorization");

    if (url.origin === ORIGIN) {
      events.push({ method: request.method, path: url.pathname, apiKey, bearer });
      if (url.pathname === "/auth/v1/user") {
        return Response.json({ id: OWNER, aud: "authenticated", role: "authenticated", email: OWNER_EMAIL });
      }
      const table = url.pathname.replace("/rest/v1/", "");
      if (table === "media_files" && request.method === "GET") {
        return Response.json({
          id: VIDEO_FILE_ID,
          user_id: OWNER,
          file_path: OLD_VIDEO_PATH,
          storage_bucket: "cloudinary",
          cloudinary_public_id: OLD_VIDEO_PUBLIC_ID,
          file_type: "video",
          mime_type: "video/mp4",
          file_size: 4321,
          current_object_version: 2,
          metadata: {
            original_filename: "old-private-reel.mp4",
            kind: "video",
            video_track_confirmed: true,
            video_track_version: 2,
          },
        });
      }
      if (table === "media_files" && request.method === "PATCH") {
        mediaPatches.push({ url, body: await request.json() });
        return Response.json([{ id: VIDEO_FILE_ID }]);
      }
      if (table === "app_settings") {
        return Response.json({ value: { write_policy: { providers: ["cloudinary"] } } });
      }
      if (table === "media_file_providers") {
        if (request.method === "POST") return new Response(null, { status: 201 });
        if (url.searchParams.get("select")?.includes("object_key")) {
          return Response.json({ object_version: 2, object_key: OLD_VIDEO_PUBLIC_ID });
        }
        return Response.json([{ object_version: 2 }]);
      }
      if (table === "system_logs" && request.method === "POST") {
        return new Response(null, { status: 201 });
      }
      if (["profiles", "user_subscriptions", "user_roles"].includes(table)) {
        return Response.json(null);
      }
      throw new Error(`Unexpected Supabase request: ${request.method} ${url.pathname}`);
    }

    if (url.hostname === "api.cloudinary.com" && url.pathname.endsWith("/video/rename")) {
      return Response.json({ secure_url: NEW_VIDEO_URL, public_id: NEW_VIDEO_PUBLIC_ID });
    }
    throw new Error(`Unexpected fetch: ${request.method} ${url.toString()}`);
  };

  try {
    Deno.serve = ((registered: Handler) => {
      handler = registered;
      return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
    }) as typeof Deno.serve;
    await import("./index.ts?cloudinary-rename-browser-writer-test");
    Deno.serve = prevServe;
    assert(handler);
    const invoke = handler;

    const response = await invoke(new Request(`${ORIGIN}/functions/v1/cloudinary-rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerJwt}`, apikey: ANON_KEY },
      body: JSON.stringify({ fileId: VIDEO_FILE_ID, newName: NEW_NAME }),
    }));

    assertEquals(response.status, 200);
    assertEquals(mediaPatches.length, 1);
    // Version compare-and-swap and owner scope are preserved on the swap.
    assertEquals(mediaPatches[0].url.searchParams.get("id"), `eq.${VIDEO_FILE_ID}`);
    assertEquals(mediaPatches[0].url.searchParams.get("user_id"), `eq.${OWNER}`);
    assertEquals(mediaPatches[0].url.searchParams.get("current_object_version"), "eq.2");
    const metadata = mediaPatches[0].body.metadata as Record<string, unknown>;
    assertEquals(metadata.video_track_confirmed, true);
    assertEquals(metadata.video_track_version, 3);

    // The evidence-bearing swap is issued by the service client, never the caller's user client.
    const mediaPatchEvent = events.find((event) => event.path === "/rest/v1/media_files" && event.method === "PATCH");
    assert(mediaPatchEvent);
    assertEquals(mediaPatchEvent.apiKey, SERVICE_KEY);
    assertEquals(mediaPatchEvent.bearer, `Bearer ${SERVICE_KEY}`);
    assertEquals(mediaPatchEvent.bearer?.includes(ownerJwt), false);

    // The owner-scoped read still runs on the caller's user client.
    const mediaRead = events.find((event) => event.path === "/rest/v1/media_files" && event.method === "GET");
    assert(mediaRead);
    assertEquals(mediaRead.apiKey, ANON_KEY);
    assertEquals(mediaRead.bearer, `Bearer ${ownerJwt}`);
  } finally {
    globalThis.fetch = prevFetch;
    Deno.serve = prevServe;
    for (const [key, value] of previousEnv) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
});
