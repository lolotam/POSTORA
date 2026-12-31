import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

const ORIGIN = "https://openinary-backfill-fixture.invalid";
const SERVICE_KEY = "fixture-backfill-service-role-key";
const ANON_KEY = "fixture-backfill-anon-key";
const OPENINARY_API_KEY = "fixture-backfill-openinary-key";
const OWNER = "c3000000-0000-4000-8000-000000000001";
const OWNER_EMAIL = "backfill-owner@example.invalid";
const MEDIA_FILE_ID = "c4000000-0000-4000-8000-000000000001";
const OWNER_JWT = (() => {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
    sub: OWNER,
    role: "authenticated",
    aud: "authenticated",
    email: OWNER_EMAIL,
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}.fixture-signature-abcd`;
})();
const DELIVERY_URL = "https://res.cloudinary.com/fixture-cloud/video/upload/v1/media/old-reel.mp4";
const OBJECT_KEY = "media/old-reel";
const OPENINARY_PATH = "postora.cloud/media/old-reel.mp4";
const OPENINARY_NAME = "old-reel.mp4";
const FILE_SIZE = 4321;
const OBJECT_VERSION = 2;
const DB_FAILURE_DETAIL = "fixture_db_failure_detail_9f3a";

type Handler = (request: Request) => Response | Promise<Response>;

type Scenario = {
  name: string;
  mediaRow: "positive" | "keyless" | "version_mismatch" | "missing" | "failed_read";
  adopt: boolean;
  retryConflict?: "failed" | "competing_ready";
};

function mediaRowFor(kind: Scenario["mediaRow"]): Record<string, unknown> | null {
  const base = {
    id: MEDIA_FILE_ID,
    user_id: OWNER,
    storage_bucket: "cloudinary",
    cloudinary_public_id: OBJECT_KEY,
    file_path: DELIVERY_URL,
    file_type: "video",
    mime_type: "video/mp4",
    file_size: FILE_SIZE,
  };
  switch (kind) {
    case "positive":
      return {
        ...base,
        current_object_version: OBJECT_VERSION,
        metadata: { kind: "video", video_track_confirmed: true, video_track_version: OBJECT_VERSION },
      };
    case "keyless":
      return {
        ...base,
        current_object_version: OBJECT_VERSION,
        metadata: { kind: "video" },
      };
    case "version_mismatch":
      return {
        ...base,
        current_object_version: OBJECT_VERSION + 1,
        metadata: { kind: "video", video_track_confirmed: true, video_track_version: OBJECT_VERSION + 1 },
      };
    default:
      return null;
  }
}

function respondRows(rows: Array<Record<string, unknown>>, request: Request): Response {
  const accept = request.headers.get("accept") ?? "";
  if (accept.includes("application/vnd.pgrst.object+json")) {
    if (rows.length === 1) return Response.json(rows[0]);
    return Response.json({
      code: "PGRST116",
      details: `Results contain ${rows.length} rows, application/vnd.pgrst.object+json requires 1 row`,
      hint: null,
      message: "JSON object requested, multiple (or no) rows returned",
    }, { status: 406 });
  }
  return Response.json(rows);
}

function retryProviderFixture(competingReady: boolean) {
  const key = ["media_file_id", "provider", "object_version"];
  const failed = {
    media_file_id: MEDIA_FILE_ID,
    provider: "openinary",
    object_version: OBJECT_VERSION,
    object_key: "postora.cloud/media/old-reel",
    status: "failed",
    error: "Previous upload failed",
  };
  const ready = {
    ...failed,
    status: "ready",
    error: null,
    object_key: OPENINARY_PATH,
    delivery_url: `https://openinary-fixture.invalid/${OPENINARY_PATH}`,
  };
  const untouched = [
    { ...failed, object_version: OBJECT_VERSION - 1 },
    { ...failed, media_file_id: "c4000000-0000-4000-8000-000000000002" },
    { ...failed, provider: "cloudinary", status: "ready", object_key: OBJECT_KEY, delivery_url: DELIVERY_URL, error: null },
  ];
  const rows: Array<Record<string, unknown>> = structuredClone([failed, ...untouched]);
  let raced = false;

  function finishCompetingWrite() {
    if (!competingReady || raced) return;
    raced = true;
    rows[0] = { ...ready };
  }

  function requestRows(request: Request, url: URL, body: Record<string, unknown> | null): Response {
    const prefer = request.headers.get("prefer")?.split(",") ?? [];
    const ignore = prefer.includes("resolution=ignore-duplicates");
    const returnRows = prefer.includes("return=representation");
    if (request.method === "POST") {
      assert(body);
      if (!ignore) finishCompetingWrite();
      const existing = rows.find((row) => key.every((column) => row[column] === body[column]));
      if (!existing) rows.push({ ...body });
      else {
        const conflict = url.searchParams.get("on_conflict")?.split(",") ?? [];
        assertEquals([...conflict].sort(), [...key].sort());
        if (!ignore) Object.assign(existing, body);
      }
      if (returnRows) return respondRows(existing && ignore ? [] : [existing ?? body], request);
      return new Response(null, { status: 201 });
    }

    if (request.method === "PATCH") finishCompetingWrite();
    const matching = rows.filter((row) => [...url.searchParams].every(([column, filter]) => {
      if (column === "select") return true;
      const [operator, ...value] = filter.split(".");
      assert(operator === "eq" || operator === "neq", `Unsupported PostgREST filter: ${filter}`);
      const equal = String(row[column]) === value.join(".");
      return operator === "eq" ? equal : !equal;
    }));
    if (request.method === "GET") return respondRows(matching, request);
    assertEquals(request.method, "PATCH");
    assert(body);
    for (const row of matching) Object.assign(row, body);
    return returnRows ? respondRows(matching, request) : new Response(null, { status: 204 });
  }

  return { rows, untouched, ready, finishCompetingWrite, requestRows };
}

async function runScenario(scenario: Scenario) {
  const prevFetch = globalThis.fetch;
  const prevServe = Deno.serve;
  const envKeys = [
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "OPENINARY_SERVER_URL",
    "OPENINARY_API_KEY",
    "OPENINARY_FOLDER_PREFIX",
    "OPENINARY_UPLOAD_URL",
  ];
  const previousEnv = new Map(envKeys.map((key) => [key, Deno.env.get(key)]));
  Deno.env.set("SUPABASE_URL", ORIGIN);
  Deno.env.set("SUPABASE_ANON_KEY", ANON_KEY);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE_KEY);
  Deno.env.set("OPENINARY_SERVER_URL", "https://openinary-fixture.invalid");
  Deno.env.set("OPENINARY_API_KEY", OPENINARY_API_KEY);
  Deno.env.delete("OPENINARY_FOLDER_PREFIX");
  Deno.env.delete("OPENINARY_UPLOAD_URL");

  const mediaFileReads: URL[] = [];
  const mediaFileWrites: Array<{ method: string; url: URL }> = [];
  const providerWrites: Array<{ method: string; url: URL; body: Record<string, unknown> | null }> = [];
  const systemLogs: Array<Record<string, unknown>> = [];
  const retry = scenario.retryConflict && retryProviderFixture(scenario.retryConflict === "competing_ready");
  const openinary = { lists: 0, uploads: 0, deletes: 0 };
  let cloudinaryFetches = 0;
  let cloudinaryMutations = 0;
  let handler: Handler | undefined;

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.origin === ORIGIN) {
      if (url.pathname === "/auth/v1/user") {
        return Response.json({ id: OWNER, aud: "authenticated", role: "authenticated", email: OWNER_EMAIL });
      }
      if (url.pathname === "/rest/v1/rpc/get_openinary_backfill_batch") {
        if (retry && (await request.json()).p_retry_failed !== true) return Response.json([]);
        return Response.json([{
          media_file_id: MEDIA_FILE_ID,
          object_version: OBJECT_VERSION,
          object_key: OBJECT_KEY,
          delivery_url: DELIVERY_URL,
        }]);
      }
      if (url.pathname === "/rest/v1/rpc/count_openinary_backfill_remaining") {
        if (retry) {
          retry.finishCompetingWrite();
          return Response.json(retry.rows[0].status === "ready" ? 0 : 1);
        }
        return Response.json(1);
      }
      const table = url.pathname.replace("/rest/v1/", "");
      if (table === "user_roles") {
        return respondRows([{ role: "admin" }], request);
      }
      if (table === "media_files") {
        if (request.method === "GET") {
          mediaFileReads.push(url);
          if (scenario.mediaRow === "failed_read") {
            return Response.json({ code: "XX000", message: DB_FAILURE_DETAIL, details: DB_FAILURE_DETAIL, hint: null }, { status: 500 });
          }
          const row = mediaRowFor(scenario.mediaRow);
          if (!row) return respondRows([], request);
          const idFilter = url.searchParams.get("id");
          if (idFilter && idFilter !== `eq.${MEDIA_FILE_ID}`) return respondRows([], request);
          const versionFilter = url.searchParams.get("current_object_version");
          if (versionFilter && versionFilter !== `eq.${row.current_object_version}`) return respondRows([], request);
          return respondRows([row], request);
        }
        mediaFileWrites.push({ method: request.method, url });
        return new Response(null, { status: 204 });
      }
      if (table === "media_file_providers") {
        if (retry) {
          assert(request.method !== "DELETE", "provider rows must not be deleted");
          const body = request.method === "GET" ? null : await request.json();
          if (request.method !== "GET") providerWrites.push({ method: request.method, url, body });
          return retry.requestRows(request, url, body);
        }
        if (request.method === "POST") {
          const body = await request.json().catch(() => null) as Record<string, unknown> | null;
          providerWrites.push({ method: request.method, url, body });
          return new Response(null, { status: 201 });
        }
        if (request.method === "PATCH" || request.method === "DELETE") {
          providerWrites.push({ method: request.method, url, body: null });
          return new Response(null, { status: 204 });
        }
        return Response.json([]);
      }
      if (table === "system_logs" && request.method === "POST") {
        systemLogs.push(await request.json().catch(() => ({})));
        return new Response(null, { status: 201 });
      }
      if (table === "app_settings") {
        return Response.json({ value: { write_policy: { providers: ["cloudinary", "openinary"] } } });
      }
      throw new Error(`Unexpected Supabase request: ${request.method} ${url.pathname}`);
    }

    if (url.hostname === "res.cloudinary.com" && url.pathname === new URL(DELIVERY_URL).pathname) {
      cloudinaryFetches++;
      return new Response(new Uint8Array(FILE_SIZE).fill(0x21), {
        status: 200,
        headers: { "content-type": "video/mp4" },
      });
    }
    if (url.hostname === "api.cloudinary.com") {
      cloudinaryMutations++;
      return Response.json({ result: "ok" });
    }
    if (url.hostname === "openinary-fixture.invalid") {
      if (request.method === "GET" && url.pathname === "/api/storage") {
        openinary.lists++;
        const files = scenario.adopt
          ? [{ name: OPENINARY_NAME, path: OPENINARY_PATH, size: FILE_SIZE }]
          : [];
        return Response.json({ folders: [], files });
      }
      if (request.method === "POST" && url.pathname === "/api/upload") {
        openinary.uploads++;
        const form = await request.formData();
        const folder = String(form.get("folder"));
        const file = form.get("files");
        const name = file instanceof File ? file.name : "";
        return Response.json({ success: true, files: [{ path: `${folder}/${name}` }] });
      }
      if (request.method === "DELETE" && url.pathname.startsWith("/api/storage/")) {
        openinary.deletes++;
        return Response.json({ success: true });
      }
    }
    throw new Error(`Unexpected fetch: ${request.method} ${url.toString()}`);
  };

  try {
    Deno.serve = ((registered: Handler) => {
      handler = registered;
      return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
    }) as typeof Deno.serve;
    await import(`./index.ts?openinary-backfill-${scenario.name}`);
    Deno.serve = prevServe;
    assert(handler);
    const invoke = handler;

    const response = await invoke(new Request(`${ORIGIN}/functions/v1/openinary-backfill`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${OWNER_JWT}`, apikey: ANON_KEY },
      body: JSON.stringify({ limit: 15, ...(retry ? { retry_failed: true } : {}) }),
    }));
    const body = await response.json();

    // No provider deletion or Cloudinary/evidence modification on any path.
    assertEquals(openinary.deletes, 0, "no Openinary DELETE");
    assertEquals(cloudinaryMutations, 0, "no Cloudinary mutation");
    assertEquals(mediaFileWrites, [], "media_files must not be modified");
    if (!retry) {
      assertEquals(providerWrites.filter((w) => w.method === "PATCH" || w.method === "DELETE"), [], "provider rows must not be patched or deleted");
      assertEquals(providerWrites.filter((w) => w.body && w.body.provider !== "openinary"), [], "only Openinary provider rows may be written");
    }
    assertEquals(cloudinaryFetches, 1, "source is fetched once, no extra content download");
    assertEquals(openinary.lists, 1, "one adopt-check listing");
    assertEquals(providerWrites.filter((w) => w.method === "POST" && w.body?.status === "ready"), [], "no ready row may be created");

    assertEquals(response.status, 200);
    assertEquals(body.succeeded, 0);
    assertEquals(body.failed, 1);
    assertEquals(body.processed, 1);
    assertEquals(body.errors.length, 1);
    assertEquals(body.errors[0].media_file_id, MEDIA_FILE_ID);

    const failedRow = providerWrites.find((w) =>
      w.method === "POST" && w.body?.provider === "openinary" && w.body?.media_file_id === MEDIA_FILE_ID &&
      w.body?.object_version === OBJECT_VERSION && w.body?.status === "failed" &&
      typeof w.body?.error === "string" && w.body.error.length > 0
    );
    const refusalLog = systemLogs.find((log) => {
      const serialized = JSON.stringify(log);
      return serialized.includes(MEDIA_FILE_ID) &&
        (serialized.includes(`"object_version":${OBJECT_VERSION}`) || serialized.includes(`"object_version":"${OBJECT_VERSION}"`));
    });
    if (retry) {
      const reason = "Openinary adoption cannot verify the confirmed video track";
      assertEquals(body.errors, [{ media_file_id: MEDIA_FILE_ID, error: reason }]);
      assertEquals(openinary.uploads, 0, "refusal must not upload another copy");
      assertEquals(retry.rows.slice(1), retry.untouched, "other versions, other media and Cloudinary evidence must be unchanged");
      if (scenario.retryConflict === "competing_ready") {
        assertEquals(retry.rows[0], retry.ready, "a competing ready result must remain unchanged");
      } else {
        assertEquals(retry.rows[0].media_file_id, MEDIA_FILE_ID);
        assertEquals(retry.rows[0].provider, "openinary");
        assertEquals(retry.rows[0].object_version, OBJECT_VERSION);
        assertEquals(retry.rows[0].status, "failed");
        assertEquals(retry.rows[0].error, reason, "retry must replace the stale refusal in the stored row");
      }
    } else {
      assert(failedRow || refusalLog, "refusal for the Openinary version must be recorded");
    }

    // Sanitized refusal: no URLs, secrets, tokens, emails or raw DB failure detail.
    const serializedRefusal = JSON.stringify([body.errors, failedRow?.body ?? null, systemLogs]);
    for (const forbidden of [
      DELIVERY_URL,
      "https://",
      "res.cloudinary.com",
      "openinary-fixture.invalid",
      OPENINARY_API_KEY,
      SERVICE_KEY,
      ANON_KEY,
      OWNER_JWT,
      OWNER_EMAIL,
      DB_FAILURE_DETAIL,
    ]) {
      assertEquals(serializedRefusal.includes(forbidden), false, `refusal must not contain ${forbidden}`);
    }

    assert(mediaFileReads.length >= 1, "media row must be read before refusing an adopted copy");
    assert(
      mediaFileReads.some((u) => u.searchParams.get("id") === `eq.${MEDIA_FILE_ID}`),
      "media read must be scoped to the media ID",
    );
  } finally {
    globalThis.fetch = prevFetch;
    Deno.serve = prevServe;
    for (const [key, value] of previousEnv) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
}

async function runControl(scenario: Scenario) {
  const prevFetch = globalThis.fetch;
  const prevServe = Deno.serve;
  const envKeys = [
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "OPENINARY_SERVER_URL",
    "OPENINARY_API_KEY",
    "OPENINARY_FOLDER_PREFIX",
    "OPENINARY_UPLOAD_URL",
  ];
  const previousEnv = new Map(envKeys.map((key) => [key, Deno.env.get(key)]));
  Deno.env.set("SUPABASE_URL", ORIGIN);
  Deno.env.set("SUPABASE_ANON_KEY", ANON_KEY);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE_KEY);
  Deno.env.set("OPENINARY_SERVER_URL", "https://openinary-fixture.invalid");
  Deno.env.set("OPENINARY_API_KEY", OPENINARY_API_KEY);
  Deno.env.delete("OPENINARY_FOLDER_PREFIX");
  Deno.env.delete("OPENINARY_UPLOAD_URL");

  const mediaFileWrites: Array<{ method: string; url: URL }> = [];
  const providerWrites: Array<{ method: string; url: URL; body: Record<string, unknown> | null }> = [];
  const openinary = { lists: 0, uploads: 0, deletes: 0 };
  let cloudinaryFetches = 0;
  let cloudinaryMutations = 0;
  let handler: Handler | undefined;

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.origin === ORIGIN) {
      if (url.pathname === "/auth/v1/user") {
        return Response.json({ id: OWNER, aud: "authenticated", role: "authenticated", email: OWNER_EMAIL });
      }
      if (url.pathname === "/rest/v1/rpc/get_openinary_backfill_batch") {
        return Response.json([{
          media_file_id: MEDIA_FILE_ID,
          object_version: OBJECT_VERSION,
          object_key: OBJECT_KEY,
          delivery_url: DELIVERY_URL,
        }]);
      }
      if (url.pathname === "/rest/v1/rpc/count_openinary_backfill_remaining") {
        return Response.json(0);
      }
      const table = url.pathname.replace("/rest/v1/", "");
      if (table === "user_roles") {
        return respondRows([{ role: "admin" }], request);
      }
      if (table === "media_files") {
        if (request.method === "GET") {
          const row = mediaRowFor(scenario.mediaRow);
          if (!row) return respondRows([], request);
          const idFilter = url.searchParams.get("id");
          if (idFilter && idFilter !== `eq.${MEDIA_FILE_ID}`) return respondRows([], request);
          const versionFilter = url.searchParams.get("current_object_version");
          if (versionFilter && versionFilter !== `eq.${row.current_object_version}`) return respondRows([], request);
          return respondRows([row], request);
        }
        mediaFileWrites.push({ method: request.method, url });
        return new Response(null, { status: 204 });
      }
      if (table === "media_file_providers") {
        if (request.method === "POST") {
          const body = await request.json().catch(() => null) as Record<string, unknown> | null;
          providerWrites.push({ method: request.method, url, body });
          return new Response(null, { status: 201 });
        }
        if (request.method === "PATCH" || request.method === "DELETE") {
          providerWrites.push({ method: request.method, url, body: null });
          return new Response(null, { status: 204 });
        }
        return Response.json([]);
      }
      if (table === "system_logs" && request.method === "POST") {
        return new Response(null, { status: 201 });
      }
      if (table === "app_settings") {
        return Response.json({ value: { write_policy: { providers: ["cloudinary", "openinary"] } } });
      }
      throw new Error(`Unexpected Supabase request: ${request.method} ${url.pathname}`);
    }

    if (url.hostname === "res.cloudinary.com" && url.pathname === new URL(DELIVERY_URL).pathname) {
      cloudinaryFetches++;
      return new Response(new Uint8Array(FILE_SIZE).fill(0x21), {
        status: 200,
        headers: { "content-type": "video/mp4" },
      });
    }
    if (url.hostname === "api.cloudinary.com") {
      cloudinaryMutations++;
      return Response.json({ result: "ok" });
    }
    if (url.hostname === "openinary-fixture.invalid") {
      if (request.method === "GET" && url.pathname === "/api/storage") {
        openinary.lists++;
        const files = scenario.adopt
          ? [{ name: OPENINARY_NAME, path: OPENINARY_PATH, size: FILE_SIZE }]
          : [];
        return Response.json({ folders: [], files });
      }
      if (request.method === "POST" && url.pathname === "/api/upload") {
        openinary.uploads++;
        const form = await request.formData();
        const folder = String(form.get("folder"));
        const file = form.get("files");
        const name = file instanceof File ? file.name : "";
        return Response.json({ success: true, files: [{ path: `${folder}/${name}` }] });
      }
      if (request.method === "DELETE" && url.pathname.startsWith("/api/storage/")) {
        openinary.deletes++;
        return Response.json({ success: true });
      }
    }
    throw new Error(`Unexpected fetch: ${request.method} ${url.toString()}`);
  };

  try {
    Deno.serve = ((registered: Handler) => {
      handler = registered;
      return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
    }) as typeof Deno.serve;
    await import(`./index.ts?openinary-backfill-${scenario.name}`);
    Deno.serve = prevServe;
    assert(handler);
    const invoke = handler;

    const response = await invoke(new Request(`${ORIGIN}/functions/v1/openinary-backfill`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${OWNER_JWT}`, apikey: ANON_KEY },
      body: JSON.stringify({ limit: 15 }),
    }));
    const body = await response.json();

    assertEquals(response.status, 200);
    assertEquals(body.succeeded, 1);
    assertEquals(body.failed, 0);
    assertEquals(body.processed, 1);
    assertEquals(body.errors, []);
    assertEquals(openinary.deletes, 0);
    assertEquals(cloudinaryMutations, 0);
    assertEquals(mediaFileWrites, [], "media_files evidence must not be modified");
    assertEquals(openinary.lists, 1);
    assertEquals(cloudinaryFetches, 1);

    const readyRow = providerWrites.find((w) =>
      w.method === "POST" && w.body?.provider === "openinary" && w.body?.media_file_id === MEDIA_FILE_ID &&
      w.body?.object_version === OBJECT_VERSION && w.body?.status === "ready"
    );
    assert(readyRow, "successful backfill must create the ready Openinary row");
    assertEquals(readyRow.body?.object_key, OPENINARY_PATH);
    assertEquals(readyRow.body?.error, null);
  } finally {
    globalThis.fetch = prevFetch;
    Deno.serve = prevServe;
    for (const [key, value] of previousEnv) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
}

Deno.test("#815 retries persist the adoption refusal without overwriting a competing ready version", async () => {
  await runScenario({ name: "retry-competing-ready", mediaRow: "positive", adopt: true, retryConflict: "competing_ready" });
  await runScenario({ name: "retry-stale-failure", mediaRow: "positive", adopt: true, retryConflict: "failed" });
});

Deno.test("adopted Openinary copy with matching positive video evidence is refused as a failed version", async () => {
  await runScenario({ name: "adopted-positive-evidence", mediaRow: "positive", adopt: true });
});

Deno.test("adopted Openinary copy is refused when the media row read fails", async () => {
  await runScenario({ name: "adopted-read-failure", mediaRow: "failed_read", adopt: true });
});

Deno.test("adopted Openinary copy is refused when the media row is missing", async () => {
  await runScenario({ name: "adopted-missing-row", mediaRow: "missing", adopt: true });
});

Deno.test("adopted Openinary copy is refused when the media row does not match the expected object version", async () => {
  await runScenario({ name: "adopted-version-mismatch", mediaRow: "version_mismatch", adopt: true });
});

Deno.test("fresh Openinary upload keeps positive video evidence and becomes ready", async () => {
  await runControl({ name: "fresh-positive-evidence", mediaRow: "positive", adopt: false });
});

Deno.test("keyless Library adoption without video evidence keys still becomes ready", async () => {
  await runControl({ name: "keyless-adoption", mediaRow: "keyless", adopt: true });
});
