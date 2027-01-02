// deno-lint-ignore-file no-import-prefix
import { assert, assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { handleGenerateImageRequest, type GenerateImageHandlerDeps } from "./handler.ts";

type Calls = {
  inserts: Array<[string, unknown]>;
  updates: Array<[string, unknown]>;
  rpcs: Array<[string, unknown]>;
  fetches: string[];
  /** The provider tools that were called, by name. */
  tools: string[];
};

const ADMITTED = {
  outcome: "admitted",
  admission_id: "adm-1",
  job_id: null,
  access_mode: "paid",
  plan_slug: "pro",
  limit_hour: 10,
  limit_day: 20,
  remaining_hour: 9,
  remaining_day: 19,
  trial: null,
};

interface FakeOptions {
  calls: Calls;
  admission?: unknown;
  admissionError?: string | null;
  byoConnected?: boolean;
  byoModels?: unknown[];
  byoAdmission?: { data: unknown; error: { message: string } | null };
  forceNewLookup?: boolean;
  onGenerate?: (calls: Calls) => void;
  googleOk?: boolean;
  higgsfieldUnknown?: boolean;
  /** The Higgsfield tool call answers with a finished image instead of timing out. */
  higgsfieldSucceed?: boolean;
  /** Image request IDs share a single reservation map across sync and async. */
  byoReservations?: Map<string, string>;
}

const BYO_RPC = "reserve_byo_generation_697";

function fakeClient(opts: FakeOptions) {
  const byoReservations = opts.byoReservations ?? new Map<string, string>();
  let nextByoJob = 0;
  const tableData: Record<string, unknown> = {
    user_roles: { role: "admin" },
    // The chain only runs models the administrator kept active.
    ai_models: {
      model_id: "gemini-2.5-flash-image",
      metadata: {},
      admin_params: {},
      ai_providers: {
        provider_code: "gemini",
        api_endpoint: "https://generativelanguage.googleapis.com/v1beta",
        api_key_env_var: "GOOGLE_AI_STUDIO_KEY",
        api_type: "google",
        is_active: true,
      },
    },
    provider_api_keys: { access_token: "test-token" },
    higgsfield_connections: opts.byoConnected
      ? {
        access_token: "user-token",
        refresh_token: null,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        scope: null,
        account_id: "acct",
        account_email: null,
        meta: { redirect_uri: "https://postora.cloud/settings" },
      }
      : null,
    higgsfield_user_model_cache: {
      models: opts.byoModels ?? [],
      fetched_at: new Date().toISOString(),
    },
  };
  if (opts.higgsfieldUnknown) {
    Object.assign(tableData, {
      system_settings: { value: { provider_code: "higgsfield", model_id: "nano_banana_2" } },
      ai_models: {
        model_id: "nano_banana_2",
        metadata: {},
        admin_params: {},
        ai_providers: { provider_code: "higgsfield", api_type: "higgsfield", is_active: true },
      },
    });
  }
  const builder = (table: string) => {
    const result = {
      data: tableData[table] ?? null,
      error: null,
      count: 0,
    };
    const b = new Proxy({}, {
      get(_t, prop) {
        if (prop === "then") return (res: (v: unknown) => void) => res(result);
        if (prop === "maybeSingle" || prop === "single") return () => Promise.resolve(result);
        if (prop === "insert") {
          return (row: unknown) => {
            opts.calls.inserts.push([table, row]);
            return b;
          };
        }
        if (prop === "update") {
          return (row: unknown) => {
            opts.calls.updates.push([table, row]);
            return b;
          };
        }
        return () => b;
      },
    });
    return b;
  };
  return {
    from: builder,
    rpc: (name: string, args: unknown) => {
      opts.calls.rpcs.push([name, args]);
      if (name === "admit_ai_image_request") {
        if (opts.admissionError) {
          return Promise.resolve({ data: null, error: { message: opts.admissionError } });
        }
        return Promise.resolve({ data: opts.admission ?? ADMITTED, error: null });
      }
      if (name === "settle_ai_image_admission") return Promise.resolve({ data: true, error: null });
      if (name === "enqueue_ai_image_job") return Promise.resolve({ data: "job-1", error: null });
      if (name === BYO_RPC) {
        const { p_kind, p_request_id, p_job_id } = args as {
          p_kind: string;
          p_request_id?: string | null;
          p_job_id?: string;
        };
        const existing = p_request_id ? byoReservations.get(p_request_id) : undefined;
        if (p_kind === "lookup" && (!existing || opts.forceNewLookup)) {
          return Promise.resolve({ data: { outcome: "new" }, error: null });
        }
        if (existing) return Promise.resolve({ data: { outcome: "replayed", job_id: existing }, error: null });
        if (opts.byoAdmission) return Promise.resolve(opts.byoAdmission);
        if (p_kind === "worker") {
          return Promise.resolve({ data: { outcome: "reserved", job_id: p_job_id }, error: null });
        }
        if (p_kind !== "image_async" && p_kind !== "image_sync") {
          throw new Error(`unexpected BYO kind ${p_kind}`);
        }
        // Record the reservation before answering, so a competing admission replays it.
        const jobId = `22222222-2222-4222-8222-${String(++nextByoJob).padStart(12, "0")}`;
        if (p_request_id) byoReservations.set(p_request_id, jobId);
        return Promise.resolve({
          data: { outcome: p_kind === "image_async" ? "queued" : "reserved", job_id: jobId },
          error: null,
        });
      }
      return Promise.resolve({ data: null, error: null });
    },
    auth: {
      getUser: () =>
        Promise.resolve({ data: { user: { id: "11111111-1111-4111-8111-111111111111" } }, error: null }),
    },
    storage: { from: () => ({ remove: () => Promise.resolve({ error: null }) }) },
  };
}

/**
 * The fake world one test runs in: one client, one fetch stub, one set of
 * counters. The counters are shared, so the calls of several concurrent
 * attempts are counted together.
 */
function harness(body: unknown, opts: Partial<FakeOptions>, calls: Calls) {
  const client = fakeClient({ ...opts, calls }) as unknown as GenerateImageHandlerDeps["admin"];
  const originalKey = Deno.env.get("GOOGLE_AI_STUDIO_KEY");
  Deno.env.set("GOOGLE_AI_STUDIO_KEY", "test-key");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.fetches.push(url);
    if (url.endsWith("/functions/v1/ai-image-worker")) return new Response("{}", { status: 202 });
    if (url === "https://mcp.higgsfield.ai/mcp") {
      const rpc = JSON.parse(String(init?.body));
      if (rpc.method === "tools/call") {
        // The provider tool that was called, by name: one generation is one
        // "generate_image" call.
        calls.tools.push(String(rpc.params?.name ?? ""));
        opts.onGenerate?.(calls);
        if (!opts.higgsfieldSucceed) throw new DOMException("generation timed out", "TimeoutError");
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            structuredContent: {
              generation: {
                id: "0d9d0f2c-1c4a-4a1a-9f0e-3a6b1d2c4e5f",
                status: "completed",
                results: { rawUrl: "https://cdn.higgsfield.ai/generated.png" },
              },
            },
          },
        });
      }
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: {} });
    }
    if (!url.includes(":generateContent")) throw new Error(`unexpected fetch ${url}`);
    return opts.googleOk === false
      ? new Response("boom", { status: 500 })
      : Response.json({
        candidates: [{ content: { parts: [{ inline_data: { mime_type: "image/png", data: "AAAA" } }, { text: "a cat" }] } }],
      });
  }) as typeof fetch;
  const request = () =>
    new Request("http://local/generate-image", {
      method: "POST",
      headers: { Authorization: "Bearer user-jwt", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const restore = () => {
    globalThis.fetch = realFetch;
    if (originalKey === undefined) Deno.env.delete("GOOGLE_AI_STUDIO_KEY");
    else Deno.env.set("GOOGLE_AI_STUDIO_KEY", originalKey);
  };
  return {
    calls,
    request,
    restore,
    deps: {
      admin: client,
      userClient: () => client,
      serviceRoleCallerUserId: async () => null,
    },
  };
}

function run(body: unknown, opts: Partial<FakeOptions> = {}) {
  const calls: Calls = { inserts: [], updates: [], rpcs: [], fetches: [], tools: [] };
  const world = harness(body, opts, calls);
  return handleGenerateImageRequest(world.request(), world.deps)
    .then(async (res) => ({ res, json: await res.json(), calls }))
    .finally(() => world.restore());
}

/**
 * The same request sent `times` times at once.
 *
 * One fake, one fetch stub and one set of counters: the attempts really do
 * overlap, so a provider call that both attempts would make is counted
 * once and not twice.
 */
function runConcurrent(body: unknown, times: number, opts: Partial<FakeOptions> = {}) {
  const calls: Calls = { inserts: [], updates: [], rpcs: [], fetches: [], tools: [] };
  const world = harness(body, opts, calls);
  const attempts = Array.from({ length: times }, async () => {
    const res = await handleGenerateImageRequest(world.request(), world.deps);
    return { res, json: await res.json() };
  });
  return Promise.all(attempts)
    .then((results) => ({ results, calls }))
    .finally(() => world.restore());
}

const rpcArgs = (calls: Calls, name: string) => calls.rpcs.find(([n]) => n === name)?.[1] as
  Record<string, unknown> | undefined;

const byoCalls = (calls: Calls) =>
  calls.rpcs.filter(([name]) => name === BYO_RPC).map(([, args]) => args as Record<string, unknown>);

/** The refusal rows the handler writes, newest last. */
const refusalLogs = (calls: Calls) =>
  calls.inserts
    .filter(([table]) => table === "system_logs")
    .map(([, row]) => row as { level: string; metadata: { error_code?: string; reason?: string } });

Deno.test("sync success: 200 { imageUrl, description } with rate-limit headers", async () => {
  const { res, json, calls } = await run({ prompt: "a cat" });
  assertEquals(res.status, 200);
  assertEquals(json, { imageUrl: "data:image/png;base64,AAAA", description: "a cat" });
  for (const h of ["X-RateLimit-Limit-Hour", "X-RateLimit-Limit-Day", "X-RateLimit-Remaining-Hour", "X-RateLimit-Remaining-Day"]) {
    assert(/^\d+$/.test(res.headers.get(h) ?? ""), `${h} present`);
  }
  assertEquals(calls.inserts.filter(([t]) => t === "ai_generation_jobs").length, 0);
});

Deno.test("a sync success settles the admission without a refund", async () => {
  const { calls } = await run({ prompt: "a cat" });
  const settle = rpcArgs(calls, "settle_ai_image_admission");
  assertEquals(settle, { p_admission_id: "adm-1", p_refund: false });
});

Deno.test("a sync provider failure refunds the trial unit", async () => {
  const { res, json, calls } = await run({ prompt: "a cat" }, { googleOk: false });
  assertEquals(res.status, 200);
  assertEquals(json.success, false);
  assertEquals(json.error_code, "ai_not_configured");
  assertEquals(rpcArgs(calls, "settle_ai_image_admission"), { p_admission_id: "adm-1", p_refund: true });
});

Deno.test("an unknown provider outcome is not refunded", async () => {
  const { res, json, calls } = await run({ prompt: "a cat" }, { higgsfieldUnknown: true });
  assertEquals(res.status, 200);
  assertEquals(json.error_code, "ai_outcome_unknown");
  assertEquals(rpcArgs(calls, "settle_ai_image_admission"), { p_admission_id: "adm-1", p_refund: false });
});

// An untagged request runs on the user's own Higgsfield account when they
// have one, so no Free trial unit may be spent on it. An explicit platform
// request always spends the unit: the platform was asked to pay.

Deno.test("an untagged request paid by the user's own account refunds the trial unit", async () => {
  const { res, json, calls } = await run({ prompt: "a cat" }, {
    higgsfieldUnknown: true,
    higgsfieldSucceed: true,
    byoConnected: true,
  });
  assertEquals(res.status, 200);
  assertEquals(json.imageUrl, "https://cdn.higgsfield.ai/generated.png");
  assertEquals(rpcArgs(calls, "settle_ai_image_admission"), { p_admission_id: "adm-1", p_refund: true });
  assertEquals(byoCalls(calls).map(({ p_kind }) => p_kind), ["image_sync"]);
  assertEquals(calls.inserts.filter(([table]) => table === "ai_generation_jobs"), []);
  assertEquals(calls.updates.filter(([table]) => table === "ai_generation_jobs").length, 1);
});

Deno.test("an untagged request paid by the user's own account with an unknown outcome refunds the trial unit", async () => {
  // The provider may have billed the USER, but Postora paid nothing for that
  // image, so no trial unit may be spent on it.
  const { res, json, calls } = await run({ prompt: "a cat" }, {
    higgsfieldUnknown: true,
    byoConnected: true,
  });
  assertEquals(res.status, 200);
  assertEquals(json.error_code, "ai_outcome_unknown");
  assertEquals(rpcArgs(calls, "settle_ai_image_admission"), { p_admission_id: "adm-1", p_refund: true });
});

Deno.test("an explicit platform request that succeeds does not refund the trial unit", async () => {
  const { res, json, calls } = await run({ prompt: "a cat", source: "platform" }, {
    higgsfieldUnknown: true,
    higgsfieldSucceed: true,
    byoConnected: true,
  });
  assertEquals(res.status, 200);
  assertEquals(json.imageUrl, "https://cdn.higgsfield.ai/generated.png");
  assertEquals(rpcArgs(calls, "settle_ai_image_admission"), { p_admission_id: "adm-1", p_refund: false });
  assertEquals(byoCalls(calls), []);
});

Deno.test("async: the admission queues the job, the handler only kicks the worker", async () => {
  const { res, json, calls } = await run({ prompt: "a cat", async: true }, {
    admission: { ...ADMITTED, job_id: "job-9" },
  });
  assertEquals(res.status, 202);
  assertEquals(json, { success: true, jobId: "job-9", status: "queued" });
  assertEquals(calls.rpcs.filter(([name]) => name === "enqueue_ai_image_job").length, 0);
  assertEquals(calls.rpcs.filter(([name]) => name === "admit_ai_image_request").length, 1);
});

Deno.test("the Free trial is used up: 403 with the upgrade path", async () => {
  const { res, json, calls } = await run({ prompt: "a cat" }, {
    admission: { outcome: "trial_exhausted", trial_limit: 3, trial_used: 3 },
  });
  assertEquals(res.status, 403);
  assertEquals(json.success, false);
  assertEquals(json.error_code, "ai_image_trial_exhausted");
  assertEquals(json.upgrade_url, "/pricing");
  assertEquals(json.trial, { limit: 3, used: 3, remaining: 0 });
  assertEquals(calls.fetches.filter((url) => url.includes(":generateContent")).length, 0);
});

Deno.test("a closed plan window: 429 with the real retry time", async () => {
  const { res, json } = await run({ prompt: "a cat" }, {
    admission: {
      outcome: "rate_limited",
      block_reason: "daily",
      limit_hour: 10,
      limit_day: 20,
      remaining_hour: 4,
      remaining_day: 0,
      retry_after_seconds: 900,
    },
  });
  assertEquals(res.status, 429);
  assertEquals(json.error, "Rate limit exceeded");
  assertEquals(json.error_code, "ai_rate_limited");
  assertEquals(json.block_reason, "daily");
  assertEquals(json.retry_after_seconds, 900);
  assertEquals(res.headers.get("Retry-After"), "900");
});

Deno.test("a replayed request is not charged twice", async () => {
  const replay = { outcome: "replayed", admission_id: "adm-1", job_id: "job-9", access_mode: "paid", state: "reserved" };
  const asyncRun = await run({ prompt: "a cat", async: true }, { admission: replay });
  assertEquals(asyncRun.res.status, 202);
  assertEquals(asyncRun.json, { success: true, jobId: "job-9", status: "queued", replayed: true });
  const syncRun = await run({ prompt: "a cat" }, { admission: replay });
  assertEquals(syncRun.res.status, 409);
  assertEquals(syncRun.json.error_code, "ai_duplicate_request");
  assertEquals(syncRun.calls.rpcs.filter(([name]) => name === "settle_ai_image_admission").length, 0);
});

Deno.test("an admission error fails closed: 503 and no provider call", async () => {
  const { res, json, calls } = await run({ prompt: "a cat" }, { admissionError: "connection reset" });
  assertEquals(res.status, 503);
  assertEquals(json.error_code, "ai_admission_unavailable");
  assertEquals(calls.fetches, []);
});

Deno.test("an unreadable admission answer fails closed", async () => {
  const { res, json } = await run({ prompt: "a cat" }, { admission: { outcome: "admitted" } });
  assertEquals(res.status, 503);
  assertEquals(json.error_code, "ai_admission_unavailable");
});

Deno.test("an untagged request is admitted without a source", async () => {
  const { calls } = await run({ prompt: "a cat" });
  const args = rpcArgs(calls, "admit_ai_image_request");
  const params = args?.p_params as Record<string, unknown>;
  assertEquals("image_source" in params, false);
  assertEquals(args?.p_async, false);
});

Deno.test("a platform request is admitted with the platform source", async () => {
  const { calls } = await run({ prompt: "a cat", source: "platform" });
  const args = rpcArgs(calls, "admit_ai_image_request");
  const params = args?.p_params as Record<string, unknown>;
  assertEquals(params.image_source, "platform");
});

Deno.test("invalid body: 400 before any admission", async () => {
  const { res, calls } = await run({ prompt: "" });
  assertEquals(res.status, 400);
  assertEquals(calls.rpcs, []);
});

Deno.test("an own-account request skips the admission and the plan windows", async () => {
  const { res, json, calls } = await run({ prompt: "a cat", source: "byo", model: "my-model", async: true, request_id: "req-abcdefgh" }, {
    byoConnected: true,
    byoModels: [{ id: "my-model", name: "My Model", aspectRatios: ["1:1"], metadata: {} }],
  });
  assertEquals(res.status, 202);
  assertEquals(json.success, true);
  assertEquals(calls.rpcs.filter(([name]) => name === "admit_ai_image_request").length, 0);
  assertEquals(calls.rpcs.filter(([name]) => name === "settle_ai_image_admission").length, 0);
  assertEquals(calls.inserts.filter(([table]) => table === "api_logs").length, 0);
  assertEquals(byoCalls(calls).map((args) => args.p_kind), ["lookup", "image_async"]);
  const enqueue = byoCalls(calls)[1];
  assertEquals((enqueue?.p_params as Record<string, unknown>).image_source, "byo");
  assertEquals(enqueue?.p_request_id, "req-abcdefgh");
});

// The own account is paid by the user, so a retry must not start a second
// generation on it: the request id is reserved BEFORE the provider is called,
// and the reservation is what refuses the second attempt.

Deno.test("an own-account request replayed answers the same job and queues nothing new", async () => {
  const byoReservations = new Map<string, string>();
  const options = {
    byoConnected: true,
    byoModels: [{ id: "my-model", name: "My Model", aspectRatios: ["1:1"], metadata: {} }],
    byoReservations,
  };
  const body = { prompt: "a cat", source: "byo", model: "my-model", async: true, request_id: "req-abcdefgh" };

  const first = await run(body, options);
  assertEquals(first.res.status, 202);
  assertEquals(first.json.success, true);
  const jobId = first.json.jobId;
  assert(jobId, "the first attempt queues a job");

  const replay = await run(body, { byoReservations, byoConnected: false });
  assertEquals(replay.res.status, 202);
  assertEquals(replay.json.jobId, jobId);
  assertEquals(replay.json.replayed, true);
  assertEquals(byoCalls(replay.calls).map((args) => args.p_kind), ["lookup"]);
  assertEquals(replay.calls.fetches, []);
  const syncReplay = await run({ ...body, async: false }, { byoReservations, byoConnected: false });
  assertEquals(syncReplay.res.status, 409);
  assertEquals(syncReplay.json.error_code, "ai_duplicate_request");
  assertEquals(syncReplay.calls.fetches, []);
  // Neither replay created a second job.
  assertEquals(byoReservations.size, 1);
});

Deno.test("a replayed own-account request id is a duplicate and never reaches the provider", async () => {
  // The id was already reserved by an earlier attempt.
  const byoReservations = new Map([["req-abcdefgh", "33333333-3333-4333-8333-333333333333"]]);
  const { res, json, calls } = await run({ prompt: "a cat", source: "byo", model: "my-model", request_id: "req-abcdefgh" }, {
    byoConnected: true,
    byoModels: [{ id: "my-model", name: "My Model", aspectRatios: ["1:1"], metadata: {} }],
    byoReservations,
    higgsfieldSucceed: true,
  });
  assertEquals(res.status, 409);
  assertEquals(json.error_code, "ai_duplicate_request");
  // No provider was called and no job row was written.
  assertEquals(calls.tools, []);
  assertEquals(calls.fetches, []);
  assertEquals(calls.inserts.filter(([table]) => table === "ai_generation_jobs").length, 0);
  assertEquals(calls.updates.filter(([table]) => table === "ai_generation_jobs").length, 0);
  // The refusal is in the log, not only in the console.
  const logs = refusalLogs(calls);
  assertEquals(logs.length, 1);
  assertEquals(logs[0].metadata.error_code, "ai_duplicate_request");
});

Deno.test("two concurrent own-account attempts with the same request id pay once", async () => {
  // The user's own account pays for the generation, so the second attempt
  // must not reach the provider: the request id is reserved before the call.
  const byoReservations = new Map<string, string>();
  const body = { prompt: "a cat", source: "byo", model: "my-model", request_id: "req-abcdefgh" };
  const { results, calls } = await runConcurrent(body, 2, {
    byoConnected: true,
    byoModels: [{ id: "my-model", name: "My Model", aspectRatios: ["1:1"], metadata: {} }],
    byoReservations,
    forceNewLookup: true,
    higgsfieldSucceed: true,
  });

  assertEquals(byoCalls(calls).filter(({ p_kind }) => p_kind === "image_sync").length, 2);
  // ONE paid generation, not two.
  assertEquals(calls.tools.filter((tool) => tool === "generate_image").length, 1);
  // The other attempt was refused with the duplicate request.
  assertEquals(results.map((r) => r.res.status).sort(), [200, 409]);
  const duplicate = results.find((r) => r.res.status === 409);
  assertEquals(duplicate?.json.error_code, "ai_duplicate_request");
  // One reservation for the id: the second attempt did not take it.
  assertEquals(byoReservations.size, 1);
});

Deno.test("a synchronous own-account success settles the reserved row and inserts nothing", async () => {
  const byoReservations = new Map<string, string>();
  const { res, calls } = await run({ prompt: "a cat", source: "byo", model: "my-model", request_id: "req-abcdefgh" }, {
    byoConnected: true,
    byoModels: [{ id: "my-model", name: "My Model", aspectRatios: ["1:1"], metadata: {} }],
    byoReservations,
    higgsfieldSucceed: true,
  });
  assertEquals(res.status, 200);

  // The id was reserved before the provider was called.
  const reservation = byoCalls(calls).find(({ p_kind }) => p_kind === "image_sync");
  assertEquals(reservation?.p_request_id, "req-abcdefgh");
  assertEquals(byoReservations.size, 1);

  // The reserved row was settled: no second insert, which is what used to
  // hit the unique index after the provider had already billed the user.
  assertEquals(calls.inserts.filter(([table]) => table === "ai_generation_jobs").length, 0);
  const settled = calls.updates.find(([table]) => table === "ai_generation_jobs")?.[1] as
    { status?: string; result_url?: string } | undefined;
  assertEquals(settled?.status, "succeeded");
  assertEquals(settled?.result_url, "https://cdn.higgsfield.ai/generated.png");
});

Deno.test("a synchronous own-account request without an id reserves before dispatch", async () => {
  let atDispatch: ReturnType<typeof byoCalls> | undefined;
  const { res, calls } = await run({ prompt: "a cat", source: "byo", model: "my-model" }, {
    byoConnected: true,
    byoModels: [{ id: "my-model", name: "My Model", aspectRatios: ["1:1"], metadata: {} }],
    higgsfieldSucceed: true,
    onGenerate: (calls) => { atDispatch = byoCalls(calls); },
  });
  assertEquals(res.status, 200);
  assertEquals(atDispatch?.map(({ p_kind }) => p_kind), ["image_sync"]);
  assertEquals(atDispatch?.[0]?.p_request_id ?? null, null);
  assertEquals(calls.inserts.filter(([table]) => table === "ai_generation_jobs"), []);
  assertEquals(calls.updates.filter(([table]) => table === "ai_generation_jobs").length, 1);
});

for (const [label, byoAdmission] of [
  ["RPC error", { data: null, error: { message: "connection reset" } }],
  ["malformed grant", { data: { outcome: "reserved" }, error: null }],
  ["non-UUID job id", { data: { outcome: "reserved", job_id: "not-a-uuid" }, error: null }],
] as const) {
  Deno.test(`own-account admission ${label} fails closed`, async () => {
    const { res, json, calls } = await run({ prompt: "a cat", source: "byo", model: "my-model" }, {
      byoConnected: true,
      byoModels: [{ id: "my-model", name: "My Model", aspectRatios: ["1:1"], metadata: {} }],
      byoAdmission,
    });
    assertEquals(res.status, 503);
    assertEquals(json.error_code, "ai_reservation_unavailable");
    assertEquals(calls.tools, []);
    assertEquals(calls.fetches, []);
  });
}

Deno.test("an own-account queue grant with a non-UUID job id never wakes the worker", async () => {
  const { res, json, calls } = await run({ prompt: "a cat", source: "byo", model: "my-model", async: true }, {
    byoConnected: true,
    byoModels: [{ id: "my-model", name: "My Model", aspectRatios: ["1:1"], metadata: {} }],
    byoAdmission: { data: { outcome: "queued", job_id: "not-a-uuid" }, error: null },
  });
  assertEquals(byoCalls(calls).map(({ p_kind }) => p_kind), ["image_async"]);
  assertEquals(res.status, 503);
  assertEquals(json.error_code, "ai_reservation_unavailable");
  assertEquals(calls.fetches, []);
});

Deno.test("a failed own-account attempt settles the reserved row with the error code", async () => {
  const byoReservations = new Map<string, string>();
  const { res, json, calls } = await run({ prompt: "a cat", source: "byo", model: "my-model", request_id: "req-abcdefgh" }, {
    byoConnected: true,
    byoModels: [{ id: "my-model", name: "My Model", aspectRatios: ["1:1"], metadata: {} }],
    byoReservations,
    // The provider never confirms the generation.
    higgsfieldSucceed: false,
  });
  assertEquals(res.status, 200);
  assertEquals(json.error_code, "ai_outcome_unknown");

  const settled = calls.updates.find(([table]) => table === "ai_generation_jobs")?.[1] as
    { status?: string; params?: { error_code?: string; failure_class?: string } } | undefined;
  assertEquals(settled?.status, "failed");
  assertEquals(settled?.params?.error_code, "ai_outcome_unknown");
  assertEquals(settled?.params?.failure_class, undefined);
  assertEquals(calls.inserts.filter(([table]) => table === "ai_generation_jobs").length, 0);
});

Deno.test("an own-account request without a connection answers 409 and queues nothing", async () => {
  const { res, json, calls } = await run({ prompt: "a cat", source: "byo", model: "my-model" }, {
    byoConnected: false,
  });
  assertEquals(res.status, 409);
  assertEquals(json.error_code, "ai_byo_not_connected");
  assertEquals(byoCalls(calls), []);
});

Deno.test("an own-account request for an unknown model answers 400", async () => {
  const { res, json, calls } = await run({ prompt: "a cat", source: "byo", model: "other-model" }, {
    byoConnected: true,
    byoModels: [{ id: "my-model", name: "My Model", aspectRatios: ["1:1"], metadata: {} }],
  });
  assertEquals(res.status, 400);
  assertEquals(json.error_code, "ai_model_not_available");
  assertEquals(byoCalls(calls), []);
});

Deno.test("an own-account request without a model answers 400", async () => {
  const { res, json } = await run({ prompt: "a cat", source: "byo" }, { byoConnected: true });
  assertEquals(res.status, 400);
  assertEquals(json.error_code, "ai_model_required");
});

Deno.test("an own-account request over the cap answers 429", async () => {
  const { res, json, calls } = await run({ prompt: "a cat", source: "byo", model: "my-model" }, {
    byoConnected: true,
    byoModels: [{ id: "my-model", name: "My Model", aspectRatios: ["1:1"], metadata: {} }],
    byoAdmission: { data: { outcome: "limited", reason: "concurrent" }, error: null },
  });
  assertEquals(res.status, 429);
  assertEquals(json.error_code, "ai_rate_limited");
  assertEquals(byoCalls(calls).map(({ p_kind }) => p_kind), ["image_sync"]);
  assertEquals(calls.tools, []);
});

// AGENTS.md rule 4: every early return that refuses work writes a log row.
// Without one the refusal exists only in the console.

Deno.test("an own-account request without a model writes a refusal log", async () => {
  const { calls } = await run({ prompt: "a cat", source: "byo" }, { byoConnected: true });

  const logs = refusalLogs(calls);
  assertEquals(logs.length, 1);
  assertEquals(logs[0].metadata.error_code, "ai_model_required");
  assertEquals(logs[0].metadata.reason, "own_account_model_missing");
});

Deno.test("an own-account request for an unknown model writes a refusal log", async () => {
  const { calls } = await run({ prompt: "a cat", source: "byo", model: "other-model" }, {
    byoConnected: true,
    byoModels: [{ id: "my-model", name: "My Model", aspectRatios: ["1:1"], metadata: {} }],
  });

  const logs = refusalLogs(calls);
  assertEquals(logs.length, 1);
  assertEquals(logs[0].metadata.error_code, "ai_model_not_available");
  assertEquals(logs[0].metadata.reason, "own_account_model_unavailable");
});

Deno.test("an own-account request without a connection writes a refusal log", async () => {
  const { calls } = await run({ prompt: "a cat", source: "byo", model: "my-model" }, {
    byoConnected: false,
  });

  const logs = refusalLogs(calls);
  assertEquals(logs.length, 1);
  assertEquals(logs[0].metadata.error_code, "ai_byo_not_connected");
});

Deno.test("a spent Free trial writes a refusal log", async () => {
  const { calls } = await run({ prompt: "a cat" }, {
    admission: { outcome: "trial_exhausted", trial_limit: 3, trial_used: 3 },
  });

  const logs = refusalLogs(calls);
  assertEquals(logs.length, 1);
  assertEquals(logs[0].metadata.error_code, "ai_image_trial_exhausted");
});

Deno.test("a closed plan window writes a refusal log", async () => {
  const { calls } = await run({ prompt: "a cat" }, {
    admission: {
      outcome: "rate_limited",
      block_reason: "daily",
      limit_hour: 10,
      limit_day: 20,
      remaining_hour: 4,
      remaining_day: 0,
      retry_after_seconds: 900,
    },
  });

  const logs = refusalLogs(calls);
  assertEquals(logs.length, 1);
  assertEquals(logs[0].metadata.error_code, "ai_rate_limited");
});

Deno.test("an admission error writes a refusal log", async () => {
  const { calls } = await run({ prompt: "a cat" }, { admissionError: "connection reset" });

  const logs = refusalLogs(calls);
  assertEquals(logs.length, 1);
  assertEquals(logs[0].metadata.error_code, "ai_admission_unavailable");
});
