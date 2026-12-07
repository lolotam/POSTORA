// deno-lint-ignore-file no-import-prefix
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.7.1";
import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { McpError } from "../_shared/higgsfield-mcp.ts";
import { HiggsfieldAuthError } from "../_shared/higgsfield-oauth.ts";
import {
  defaultImageRunDeps, generateWithAtlasCloud, generateWithModel, runImageGeneration, isDefinitiveHiggsfieldRejection, ProviderOutcomeUnknownError, PROVIDER_MIN_MS,
  type ImageRunDeps, type ResolvedModel,
} from "./runImageGeneration.ts";
import { describeImageFailure } from "./imageFailure.ts";
import type { CallBudget } from "./callBudget.ts";

const google = { provider_code: "google", api_type: "google", model_id: "gemini-2.5-flash-image", api_endpoint: "https://g.invalid",
  api_key_env_var: "GOOGLE_AI_STUDIO_KEY", admin_params: {}, source: "primary" } as unknown as ResolvedModel;
const openai = { ...google, provider_code: "openai", api_type: "openai", model_id: "gpt-image-1" } as unknown as ResolvedModel;
const higgs = { ...google, provider_code: "higgsfield", api_type: "higgsfield", model_id: "hf-img" } as unknown as ResolvedModel;
const clock = { now: 0 };
const budget = (deadlineMs: number): CallBudget => ({ deadlineMs, now: () => clock.now, signal: () => new AbortController().signal });

function fakeDeps(over: Partial<ImageRunDeps> = {}, opts: { credential?: "platform" | "byo" } = {}) {
  const calls: string[] = [];
  const credRequires: (string | undefined)[] = [];
  const deps: ImageRunDeps = {
    onDispatch: async () => { calls.push("dispatch"); return true; },
    resolveChain: async () => [google],
    getApiKey: async () => "key",
    generateWithModel: async (m) => { calls.push(`gen:${m.model_id}`); return { imageUrl: "data:image/png;base64,AA", description: "d" }; },
    resolveHiggsfieldCredential: async (_userId, o) => { credRequires.push(o?.require); return { source: opts.credential ?? "platform" }; },
    checkByoLimits: async () => { calls.push("byolimit"); return { allowed: true }; },
    generateWithHiggsfield: async () => { calls.push("hf"); return { url: "https://hf.invalid/i.png", params: {} }; },
    recordHiggsfieldSuccess: async () => { calls.push("record"); },
    ...over,
  };
  return { deps, calls, credRequires };
}
const job = (deadlineMs = Number.POSITIVE_INFINITY) => ({ userId: "u", prompt: "p", references: [], budget: budget(deadlineMs) });

Deno.test("first provider succeeds: one dispatch, no quota", async () => {
  clock.now = 0;
  const { deps, calls } = fakeDeps();
  assertEquals((await runImageGeneration(deps, job())).kind, "succeeded");
  assertEquals(calls, ["dispatch", "gen:gemini-2.5-flash-image"]);
});
Deno.test("B1: confirmed Higgsfield refusal falls back without touching a quota", async () => {
  const { deps, calls } = fakeDeps({
    resolveChain: async () => [higgs, google],
    generateWithHiggsfield: async () => { calls.push("hf"); throw new McpError("rejected", undefined, "rejected"); },
  });
  assertEquals((await runImageGeneration(deps, job())).kind, "succeeded");
  assertEquals(calls, ["dispatch", "hf", "gen:gemini-2.5-flash-image"]);
});
Deno.test("B1: timeout after acceptance: no quota call, no second provider", async () => {
  const { deps, calls } = fakeDeps({
    resolveChain: async () => [higgs, google],
    generateWithHiggsfield: async () => { calls.push("hf"); throw new ProviderOutcomeUnknownError("Higgsfield did not respond within 30s"); },
  });
  const r = await runImageGeneration(deps, job());
  assertEquals(r.kind, "outcome_unknown");
  assertEquals(calls, ["dispatch", "hf"]);
});
Deno.test("B1: a produced image is returned even if its bookkeeping insert fails", async () => {
  const { deps, calls } = fakeDeps({ resolveChain: async () => [higgs], recordHiggsfieldSuccess: async () => { throw new Error("db"); } });
  assertEquals((await runImageGeneration(deps, job())).kind, "succeeded");
  assert(!calls.includes("reserve"));
});
Deno.test("B1: classification", () => {
  assert(isDefinitiveHiggsfieldRejection(new McpError("x", undefined, "rejected")));
  assert(isDefinitiveHiggsfieldRejection(new HiggsfieldAuthError("HIGGSFIELD_REAUTH_REQUIRED", "x")));
  assert(!isDefinitiveHiggsfieldRejection(new McpError("Higgsfield did not respond within 30s")));
  assert(!isDefinitiveHiggsfieldRejection(new TypeError("network")));
});
Deno.test("D6: the platform path reserves no second quota", async () => {
  const { deps, calls } = fakeDeps({ resolveChain: async () => [higgs] });
  assertEquals((await runImageGeneration(deps, job())).kind, "succeeded");
  assertEquals(calls, ["dispatch", "hf", "record"]);
});
Deno.test("BYO limit refused before any dispatch", async () => {
  const { deps, calls } = fakeDeps({ resolveChain: async () => [higgs], resolveHiggsfieldCredential: async () => ({ source: "byo" }),
    checkByoLimits: async () => { calls.push("byolimit"); return { allowed: false, error: "Too many BYO jobs" }; } });
  assertEquals(await runImageGeneration(deps, job()), { kind: "refused", status: 429, message: "Too many BYO jobs", errorCode: "ai_rate_limited" });
  assertEquals(calls, ["byolimit"]);
});
Deno.test("lost lease aborts before any billable call", async () => {
  const { deps, calls } = fakeDeps({ onDispatch: async () => false });
  assertEquals((await runImageGeneration(deps, job())).kind, "lease_lost");
  assertEquals(calls, []);
});
Deno.test("B2: a fallback that would start near the end is skipped", async () => {
  clock.now = 0;
  const { deps, calls } = fakeDeps({
    resolveChain: async () => [openai, google],
    generateWithModel: async (m) => { calls.push(`gen:${m.model_id}`); clock.now = 95_000; throw new Error("OpenAI 500"); },
  });
  const r = await runImageGeneration(deps, job(95_000 + PROVIDER_MIN_MS.google - 1));
  assertEquals(r.kind, "failed");
  assertEquals(calls, ["dispatch", "gen:gpt-image-1"]);
});
Deno.test("B2: the first candidate is skipped when its minimum does not fit", async () => {
  clock.now = 0;
  const { deps, calls } = fakeDeps({ resolveChain: async () => [openai, google] });
  await runImageGeneration(deps, job(PROVIDER_MIN_MS.openai - 1));
  assertEquals(calls, ["dispatch", "gen:gemini-2.5-flash-image"]);
});
Deno.test("every candidate failing reports today's message", async () => {
  clock.now = 0;
  const { deps } = fakeDeps({ getApiKey: async () => null });
  const r = await runImageGeneration(deps, job());
  assert(r.kind === "failed" && r.message.startsWith("All image providers failed. Attempts: "));
});

// ── Active models only [D3] ───────────────────────────────────────────

Deno.test("D3: an empty chain is refused with ai_no_active_image_model", async () => {
  const { deps, calls } = fakeDeps({ resolveChain: async () => [] });
  const r = await runImageGeneration(deps, job());
  assertEquals(r, { kind: "refused", status: 503,
    message: "No image model is active. An administrator must activate an image model in Admin › AI Configuration.",
    errorCode: "ai_no_active_image_model" });
  assertEquals(calls, []);
});

/** A database fake that answers the chain lookups the model resolver makes. */
function chainDatabase(models: Array<{ model_id: string; provider_code: string; is_active: boolean; provider_active?: boolean }>) {
  const builder = (table: string) => {
    const filters: Record<string, unknown> = {};
    const b: Record<string, unknown> = {};
    b.select = () => b;
    b.eq = (column: string, value: unknown) => { filters[column] = value; return b; };
    b.contains = () => b;
    b.maybeSingle = async () => {
      if (table === "system_settings") return { data: null, error: null };
      const rows = models.filter((m) =>
        (filters.model_id === undefined || m.model_id === filters.model_id) &&
        (filters["ai_providers.provider_code"] === undefined || m.provider_code === filters["ai_providers.provider_code"]) &&
        (filters.is_active === undefined || m.is_active === filters.is_active));
      const row = rows[0];
      return {
        data: row ? {
          model_id: row.model_id, admin_params: {},
          ai_providers: { provider_code: row.provider_code, api_endpoint: "https://p.invalid", api_key_env_var: "PK",
            api_type: "openai", is_active: row.provider_active !== false },
        } : null,
        error: null,
      };
    };
    return b;
  };
  return { from: builder } as unknown as Parameters<typeof defaultImageRunDeps>[0];
}
const chainDeps = (admin: Parameters<typeof defaultImageRunDeps>[0]) =>
  defaultImageRunDeps(admin, { onDispatch: async () => true, recordHiggsfieldSuccess: async () => {} });

Deno.test("D3: the hardcoded floor is used only while that model row is active", async () => {
  const inactive = chainDeps(chainDatabase([{ model_id: "gemini-2.5-flash-image", provider_code: "gemini", is_active: false }]));
  assertEquals(await inactive.resolveChain(), []);
  const inactiveProvider = chainDeps(chainDatabase([
    { model_id: "gemini-2.5-flash-image", provider_code: "gemini", is_active: true, provider_active: false },
  ]));
  assertEquals(await inactiveProvider.resolveChain(), []);
  const active = chainDeps(chainDatabase([{ model_id: "gemini-2.5-flash-image", provider_code: "gemini", is_active: true }]));
  assertEquals((await active.resolveChain()).map((m) => `${m.source}:${m.provider_code}/${m.model_id}`),
    ["hardcoded:gemini/gemini-2.5-flash-image"]);
});

// ── Credential by source [D5][D12] ────────────────────────────────────

Deno.test("a platform source asks for the platform credential only", async () => {
  const { deps, calls, credRequires } = fakeDeps({ resolveChain: async () => [higgs] }, { credential: "platform" });
  const r = await runImageGeneration(deps, { ...job(), source: "platform" });
  assertEquals(r.kind, "succeeded");
  assertEquals(credRequires, ["platform"]);
  assertEquals(calls, ["dispatch", "hf", "record"]);
});

Deno.test("legacy routing keeps the user's own credential and the in-run limit check", async () => {
  const { deps, calls, credRequires } = fakeDeps({ resolveChain: async () => [higgs] }, { credential: "byo" });
  const r = await runImageGeneration(deps, job());
  assertEquals(r.kind, "succeeded");
  assertEquals((r as { credentialSource: string }).credentialSource, "byo");
  assertEquals(credRequires, [undefined]);
  assertEquals(calls, ["byolimit", "dispatch", "hf", "record"]);
});

Deno.test("an own-account job runs exactly one model and never another provider", async () => {
  let chainResolved = false;
  const { deps, calls, credRequires } = fakeDeps({
    resolveChain: async () => { chainResolved = true; return [google]; },
  }, { credential: "byo" });
  const r = await runImageGeneration(deps, {
    ...job(), source: "byo", byoLimitsChecked: true, byoModel: { modelId: "my-model", metadata: null },
  });
  assertEquals(r.kind, "succeeded");
  assertEquals((r as { usedModel: ResolvedModel }).usedModel.model_id, "my-model");
  assertEquals(chainResolved, false);
  assertEquals(credRequires, ["byo"]);
  assertEquals(calls, ["dispatch", "hf", "record"]);
});

Deno.test("an own-account job without a connection is refused with ai_byo_not_connected", async () => {
  const { deps, calls } = fakeDeps({
    resolveChain: async () => { throw new Error("the admin chain must not be resolved"); },
    resolveHiggsfieldCredential: async () => { throw new HiggsfieldAuthError("HIGGSFIELD_NOT_CONNECTED", "not connected"); },
  });
  const r = await runImageGeneration(deps, { ...job(), source: "byo", byoModel: { modelId: "my-model", metadata: null } });
  assertEquals(r, { kind: "refused", status: 409,
    message: "Connect your Higgsfield account in Settings to use your own models.",
    errorCode: "ai_byo_not_connected" });
  assertEquals(calls, []);
});

Deno.test("an own-account job that resolves a platform credential is refused", async () => {
  const { deps, calls } = fakeDeps({ resolveChain: async () => { throw new Error("the admin chain must not be resolved"); } },
    { credential: "platform" });
  const r = await runImageGeneration(deps, { ...job(), source: "byo", byoModel: { modelId: "my-model", metadata: null } });
  assertEquals(r.kind, "refused");
  assertEquals((r as { errorCode: string }).errorCode, "ai_byo_not_connected");
  assertEquals(calls, []);
});

Deno.test("D10: an unknown outcome in a platform provider stops the chain", async () => {
  const { deps, calls } = fakeDeps({
    resolveChain: async () => [google, openai],
    generateWithModel: async (m) => { calls.push(`gen:${m.model_id}`); throw new ProviderOutcomeUnknownError("the provider accepted the request"); },
  });
  const r = await runImageGeneration(deps, job());
  assertEquals(r.kind, "outcome_unknown");
  assertEquals(calls, ["dispatch", "gen:gemini-2.5-flash-image"]);
});

Deno.test("B2: slow references: the Google signal is taken after they are read", async () => {
  const originalFetch = globalThis.fetch;
  const seen: number[] = [];
  clock.now = 0;
  const callBudget: CallBudget = { deadlineMs: 100_000, now: () => clock.now,
    signal: (ms) => { seen.push(ms); return new AbortController().signal; } };
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).includes(":generateContent")) {
      return Response.json({ candidates: [{ content: { parts: [{ inline_data: { mime_type: "image/png", data: "AAAA" } }] } }] });
    }
    clock.now = 30_000;
    return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "Content-Type": "image/png" } });
  }) as typeof fetch;
  try {
    const result = await generateWithModel(google, "key", "p", "1:1", [{ url: "https://cdn.example/a.png", type: "style", priority: 1 }], callBudget);
    assertEquals(result.imageUrl, "data:image/png;base64,AAAA");
    assertEquals(seen, [20_000, 70_000]);
  } finally { globalThis.fetch = originalFetch; }
});

// Real routing, credentials, MCP and quota adapters; only database/HTTP/clock are faked.
function higgsfieldDatabase(rpcs: string[]) {
  // The chain reads the catalogue, so the fake has to answer per model and per
  // provider: the hardcoded floor only exists while its own row is active.
  const aiModels = [
    { model_id: "nano_banana_2", provider_code: "higgsfield", api_type: "higgsfield", metadata: {}, admin_params: {} },
    { model_id: "gemini-2.5-flash-image", provider_code: "gemini", api_type: "google", metadata: {}, admin_params: {} },
  ];
  return {
    from(table: string) {
      const filters: Record<string, unknown> = {};
      const b = new Proxy({}, { get: (_target, prop) => {
        if (prop === "maybeSingle") {
          return () => {
            if (table === "ai_models") {
              const row = aiModels.find((m) =>
                (filters.model_id === undefined || m.model_id === filters.model_id) &&
                (filters["ai_providers.provider_code"] === undefined || m.provider_code === filters["ai_providers.provider_code"]));
              return Promise.resolve({ data: row ? {
                model_id: row.model_id, metadata: row.metadata, admin_params: row.admin_params,
                ai_providers: { provider_code: row.provider_code, api_endpoint: "https://p.invalid", api_key_env_var: "PK",
                  api_type: row.api_type, is_active: true },
              } : null, error: null });
            }
            const rows: Record<string, unknown> = {
              system_settings: { value: { provider_code: "higgsfield", model_id: "nano_banana_2" } },
              provider_api_keys: { access_token: ["test", "token"].join("-"), api_key: ["test", "key"].join("-") },
            };
            return Promise.resolve({ data: rows[table] ?? null, error: null });
          };
        }
        if (prop === "eq") return (column: string, value: unknown) => { filters[column] = value; return b; };
        return () => b;
      } });
      return b;
    },
    rpc(name: string) { rpcs.push(name); return Promise.resolve({ data: { allowed: true }, error: null }); },
  } as unknown as Parameters<typeof defaultImageRunDeps>[0];
}

for (const reset of [false, true]) {
  for (const failure of ["timeout", "5xx", "network"] as const) {
    Deno.test(`HIGH-1: real initialize ${failure}${reset ? " after 401" : ""} refunds and falls back`, async () => {
      const realFetch = globalThis.fetch;
      const rpcs: string[] = []; let initializes = 0; let generationCalls = 0; let fallbackCalls = 0;
      globalThis.fetch = (async (input, init) => {
        if (String(input).includes(":generateContent")) {
          fallbackCalls++;
          return Response.json({ candidates: [{ content: { parts: [{ inline_data: { mime_type: "image/png", data: "AAAA" } }] } }] });
        }
        const rpc = JSON.parse(String(init?.body));
        if (rpc.method === "initialize" && (++initializes > (reset ? 1 : 0))) {
          if (failure === "5xx") return new Response("unavailable", { status: 503 });
          throw failure === "timeout" ? new DOMException("initialize timed out", "TimeoutError") : new TypeError("network failed");
        }
        if (rpc.method === "tools/call") { generationCalls++; return new Response("expired", { status: 401 }); }
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: {} });
      }) as typeof fetch;
      try {
        const deps = defaultImageRunDeps(higgsfieldDatabase(rpcs), { onDispatch: async () => true, recordHiggsfieldSuccess: async () => {} });
        const result = await runImageGeneration(deps, job());
        assertEquals(result.kind, "succeeded"); // must never map to ai_outcome_unknown
        assertEquals(fallbackCalls, 1);
        assertEquals(generationCalls, reset ? 1 : 0);
        assertEquals(rpcs, []);
      } finally { globalThis.fetch = realFetch; }
    });
  }
}

for (const worker of [false, true]) {
  Deno.test(`MEDIUM-5: real Higgsfield ${worker ? "worker uses remaining budget" : "sync keeps 30 seconds"}`, async () => {
    const realFetch = globalThis.fetch; const realNow = Date.now; const realTimeout = AbortSignal.timeout;
    let now = 1_000_000; let lastTimeout = 0;
    const seen: Array<[string, number]> = [];
    Date.now = () => now;
    AbortSignal.timeout = (ms) => { lastTimeout = ms; return new AbortController().signal; };
    globalThis.fetch = (async (_input, init) => {
      const rpc = JSON.parse(String(init?.body));
      seen.push([rpc.method, lastTimeout]);
      now += 1_000;
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { url: "https://hf.invalid/image.png" } });
    }) as typeof fetch;
    try {
      const deps = defaultImageRunDeps(higgsfieldDatabase([]), { onDispatch: async () => true, recordHiggsfieldSuccess: async () => {} });
      const result = await runImageGeneration(deps, { ...job(), budget: {
        deadlineMs: worker ? now + 140_000 : Infinity, now: () => now, signal: (ms) => AbortSignal.timeout(ms),
      } });
      assertEquals(result.kind, "succeeded");
      assertEquals(seen, [["initialize", 30_000], ["notifications/initialized", 30_000], ["tools/call", worker ? 138_000 : 30_000]]);
    } finally { globalThis.fetch = realFetch; Date.now = realNow; AbortSignal.timeout = realTimeout; }
  });
}

for (const scenario of ['provider-metadata', 'storage-error'] as const) {
  Deno.test(`Higgsfield image ${scenario} never uses a colliding provider's metadata`, async () => {
    let queried = false;
    const admin = createClient('https://database.example.test', ["fixture"].join(""), { global: { fetch: (async (input) => {
      const url = new URL(String(input));
      queried = true;
      assertEquals(url.searchParams.get('ai_providers.provider_code'), 'eq.higgsfield');
      assertEquals(url.searchParams.get('auth_method'), 'eq.api_key');
      assertEquals(url.searchParams.get('model_id'), 'eq.shared-image-model');
      if (scenario === 'storage-error') return Response.json({ message: 'fixture storage failure' }, { status: 503 });
      return Response.json({ metadata: { parameters: [{ name: 'vendor_required', type: 'string', required: true }] } });
    }) as typeof fetch } });
    const deps = defaultImageRunDeps(admin, { onDispatch: async () => true, recordHiggsfieldSuccess: async () => {} });
    await assertRejects(() => deps.generateWithHiggsfield({ m: { ...higgs, model_id: 'shared-image-model' },
      cred: {}, prompt: 'p', rawPrompt: 'p', references: [], userId: ["fixture"].join(""), budget: budget(Infinity) }), Error,
      scenario === 'storage-error' ? 'Image model configuration could not be read' : 'needs vendor_required');
    assert(queried);
  });
}

// ── AtlasCloud ────────────────────────────────────────────────────────

const atlas = { provider_code: "atlascloud", api_type: "atlascloud", model_id: "google/nano-banana-2/text-to-image",
  api_endpoint: "https://api.atlascloud.ai/api/v1", api_key_env_var: "ATLASCLOUD_API_KEY", admin_params: {}, source: "primary" } as unknown as ResolvedModel;

/** PNG bytes: enough for the type sniffing the output download does. */
function pngBytes() {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  return bytes;
}

const atlasBudget = (now: () => number, deadlineMs = 200_000): CallBudget =>
  ({ deadlineMs, now, signal: () => new AbortController().signal });

/** The Atlas calls of one test, in order. */
function atlasFetch(answer: (url: string) => Response | Promise<Response>) {
  const urls: string[] = [];
  const bodies: string[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input));
    bodies.push(String(init?.body ?? ""));
    return await answer(String(input));
  }) as typeof fetch;
  return { fetchFn, urls, bodies };
}

/** The Atlas answers of a job that finishes: a prediction id, then the image. */
const atlasFinished = (predictionId: string, outputUrl: string) => (url: string) => {
  if (url.includes("/generateImage")) return Response.json({ code: 200, data: { id: predictionId } });
  if (url.includes("/prediction/")) return Response.json({ data: { status: "completed", outputs: [outputUrl] } });
  return new Response(pngBytes(), { headers: { "Content-Type": "image/png" } });
};

Deno.test("Atlas: one submit and one poll, and the image comes back as a data URL", async () => {
  const { fetchFn, urls, bodies } = atlasFetch(atlasFinished("pred-1", "https://cdn.atlascloud.ai/out.png"));
  const result = await generateWithAtlasCloud(atlas, "key", "a cat", "16:9", [], atlasBudget(() => 0), {}, { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 });
  assertEquals(result.imageUrl.startsWith("data:image/png;base64,"), true);
  assertEquals(urls.filter((u) => u.includes("generateImage")).length, 1);
  const body = JSON.parse(bodies[0]);
  assertEquals([body.model, body.prompt, body.aspect_ratio, body.output_format, body.enable_sync_mode, body.enable_base64_output],
    ["google/nano-banana-2/text-to-image", "a cat", "16:9", "png", false, false]);
});

Deno.test("Atlas: an aspect ratio it does not support is left out of the request", async () => {
  const { fetchFn, bodies } = atlasFetch(atlasFinished("pred-1", "https://cdn.atlascloud.ai/out.png"));
  await generateWithAtlasCloud(atlas, "key", "a cat", "2:1", [], atlasBudget(() => 0), {}, { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 });
  assertEquals(JSON.parse(bodies[0]).aspect_ratio, undefined);
});

Deno.test("Atlas: a model that takes a size gets a size, and no aspect ratio", async () => {
  // gpt-image-2 refused the aspect_ratio field outright ("Unknown parameter:
  // aspect_ratio", live test on 2026-12-06), so the shape has to travel as the
  // size the model accepts.
  const sizeModel = { ...atlas, model_id: "openai/gpt-image-2/text-to-image" };
  const { fetchFn, bodies } = atlasFetch(atlasFinished("pred-1", "https://cdn.atlascloud.ai/out.png"));
  await generateWithAtlasCloud(sizeModel, "key", "a cat", "16:9", [], atlasBudget(() => 0), {}, { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 });
  const body = JSON.parse(bodies[0]);
  assertEquals(body.size, "2048x1152");
  assertEquals(body.aspect_ratio, undefined);
});

Deno.test("Atlas: Seedream gets its own size format, skips its thinking pass, and no aspect ratio", async () => {
  // Seedream writes its sizes with an asterisk, and its outputs come from a
  // Volcengine host (live test on 2026-12-06). The request stays in the
  // 1.5K tier and asks for no thinking pass: both are what keep the call
  // inside the request budget (live test on 2026-12-07).
  const seedream = { ...atlas, model_id: "bytedance/seedream-v5.0-pro/text-to-image" };
  const { fetchFn, bodies } = atlasFetch(atlasFinished("pred-1", "https://cdn.atlascloud.ai/out.png"));
  await generateWithAtlasCloud(seedream, "key", "a cat", "9:16", [], atlasBudget(() => 0), {}, { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 });
  const body = JSON.parse(bodies[0]);
  assertEquals(body.size, "1152*2048");
  assertEquals(body.thinking, "disabled");
  assertEquals(body.aspect_ratio, undefined);
});

// ── A row whose schema could not be read ────────────────────────────────────

/**
 * A row whose schema could not be read still asks for the shape the user chose.
 *
 * The sync stores the catalogue facts (categories, edit, schema_url) even when
 * the schema read failed, so the row has a `metadata.atlas` object but no
 * `ratio_field` in it. The request path must not read that object as the
 * model's facts: `buildAtlasModelBody` would see a fact set with no shape
 * field and send NO shape at all, dropping the aspect ratio the user chose.
 *
 * The fallback that the same module documents ("a model whose facts are not
 * stored falls back to the table above") only runs when the row carries no
 * facts at all.
 *
 * About: supabase/functions/generate-image/runImageGeneration.ts
 *   (atlasFactsFromMetadata) and supabase/functions/generate-image/atlasModelBody.ts
 *   (buildAtlasModelBody).
 */
Deno.test("a row whose schema could not be read must still ask for the shape the user chose", async () => {
  const rowWithoutFacts = {
    ...atlas,
    metadata: { atlas: { categories: ["TEXT-TO-IMAGE"], edit: false, schema_url: "https://static.atlascloud.ai/model/schema/x.json" } },
  } as unknown as ResolvedModel;
  const { fetchFn, bodies } = atlasFetch(atlasFinished("pred-nofacts", "https://cdn.atlascloud.ai/out.png"));
  await generateWithAtlasCloud(rowWithoutFacts, "key", "a cat", "16:9", [], atlasBudget(() => 0), {},
    { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 });
  const body = JSON.parse(bodies[0]);
  // The user asked for 16:9, so the request must carry it.
  assertEquals(body.aspect_ratio, "16:9");
});

Deno.test("Atlas: a reference image is refused before any request", async () => {
  let called = false;
  const fetchFn = (async () => { called = true; return new Response("{}"); }) as typeof fetch;
  await assertRejects(
    () => generateWithAtlasCloud(atlas, "key", "p", "1:1", [{ url: "https://cdn.example/a.png", type: "style", priority: 1 }],
      atlasBudget(() => 0), {}, { fetchFn }),
    Error, "cannot take a reference image");
  assertEquals(called, false);
});

Deno.test("Atlas: a refused submit is definite, costs one request, and says the balance is empty", async () => {
  const { fetchFn, urls } = atlasFetch(() => new Response("insufficient balance", { status: 402 }));
  const error = await assertRejects(
    () => generateWithAtlasCloud(atlas, "key", "p", "1:1", [], atlasBudget(() => 0), {}, { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 }),
    Error) as unknown as Error;
  assertEquals(urls.length, 1);
  assert(!(error instanceof ProviderOutcomeUnknownError));
  assertEquals(describeImageFailure(error.message).code, "ai_credits_exhausted");
});

Deno.test("Atlas: a submit that timed out is an unknown outcome", async () => {
  const fetchFn = (async () => { throw new DOMException("timed out", "TimeoutError"); }) as typeof fetch;
  await assertRejects(
    () => generateWithAtlasCloud(atlas, "key", "p", "1:1", [], atlasBudget(() => 0), {}, { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 }),
    ProviderOutcomeUnknownError);
});

Deno.test("Atlas: a submit the provider never confirmed is an unknown outcome, not a definite failure", async () => {
  // A 2xx without a prediction id and without an error of its own: the job may
  // have been accepted and billed, so the chain must not move on to another model.
  for (const body of [{ code: 200, data: {} }, { data: {} }, { code: 200 }]) {
    const { fetchFn, urls } = atlasFetch(() => Response.json(body));
    const error = await assertRejects(
      () => generateWithAtlasCloud(atlas, "key", "p", "1:1", [], atlasBudget(() => 0), {}, { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 }),
      ProviderOutcomeUnknownError) as unknown as Error;
    assert(error instanceof ProviderOutcomeUnknownError, JSON.stringify(body));
    assertEquals(urls.length, 1, JSON.stringify(body));
  }
});

Deno.test("Atlas: a submit with an explicit error code stays a definite failure", async () => {
  const { fetchFn, urls } = atlasFetch(() => Response.json({ code: 400, message: "the model is not available" }));
  const error = await assertRejects(
    () => generateWithAtlasCloud(atlas, "key", "p", "1:1", [], atlasBudget(() => 0), {}, { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 }),
    Error) as unknown as Error;
  assert(!(error instanceof ProviderOutcomeUnknownError));
  assertEquals(urls.length, 1);
});

Deno.test("Atlas: an unconfirmed submit stops the chain, so no second image is billed", async () => {
  clock.now = 0;
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    requests.push(url);
    // 2xx, but the provider never confirmed the job.
    return Response.json({ code: 200, data: {} });
  }) as typeof fetch;
  try {
    const attempted: string[] = [];
    const { deps } = fakeDeps({
      resolveChain: async () => [atlas, google],
      generateWithModel: (m, apiKey, prompt, ratio, refs, b, ctx) => {
        attempted.push(m.model_id);
        return generateWithModel(m, apiKey, prompt, ratio, refs, b, ctx);
      },
    });
    const result = await runImageGeneration(deps, job(200_000));
    assertEquals(result.kind, "outcome_unknown");
    assertEquals(attempted, ["google/nano-banana-2/text-to-image"]);
    assertEquals(requests.filter((u) => u.includes("generateImage")).length, 1);
  } finally { globalThis.fetch = originalFetch; clock.now = 0; }
});

Deno.test("Atlas: a prediction that never confirms is an unknown outcome", async () => {
  const { fetchFn } = atlasFetch((url) => url.includes("/generateImage")
    ? Response.json({ code: 200, data: { id: "pred-2" } })
    : Response.json({ data: { status: "processing" } }));
  await assertRejects(
    () => generateWithAtlasCloud(atlas, "key", "p", "1:1", [], atlasBudget(() => 0), {}, { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 }),
    ProviderOutcomeUnknownError);
});

Deno.test("Atlas: a redirect on the output is not followed and the URL is handed over", async () => {
  const { fetchFn, urls } = atlasFetch((url) => url.includes("/generateImage")
    ? Response.json({ code: 200, data: { id: "pred-3" } })
    : url.includes("/prediction/")
      ? Response.json({ data: { status: "completed", outputs: ["https://cdn.atlascloud.ai/out.png"] } })
      : new Response(null, { status: 302, headers: { location: "https://elsewhere.example/out.png" } }));
  const result = await generateWithAtlasCloud(atlas, "key", "p", "1:1", [], atlasBudget(() => 0), {}, { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 });
  assertEquals(result.imageUrl, "https://cdn.atlascloud.ai/out.png");
  assertEquals(urls.some((u) => u.includes("elsewhere.example")), false);
});

Deno.test("Atlas: a failed download hands the URL over, because the image was already billed", async () => {
  const { fetchFn } = atlasFetch((url) => url.includes("/generateImage")
    ? Response.json({ code: 200, data: { id: "pred-4" } })
    : url.includes("/prediction/")
      ? Response.json({ data: { status: "completed", outputs: ["https://cdn.atlascloud.ai/out.png"] } })
      : new Response("gone", { status: 500 }));
  const result = await generateWithAtlasCloud(atlas, "key", "p", "1:1", [], atlasBudget(() => 0), {}, { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 });
  assertEquals(result.imageUrl, "https://cdn.atlascloud.ai/out.png");
});

Deno.test("Atlas: a connection that broke after the submit stops the chain, so no second image is billed", async () => {
  clock.now = 0;
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    requests.push(url);
    // The request was sent and the connection broke before the answer came.
    throw new TypeError("connection reset by peer");
  }) as typeof fetch;
  try {
    const attempted: string[] = [];
    const { deps } = fakeDeps({
      resolveChain: async () => [atlas, google],
      generateWithModel: (m, apiKey, prompt, ratio, refs, b, ctx) => {
        attempted.push(m.model_id);
        return generateWithModel(m, apiKey, prompt, ratio, refs, b, ctx);
      },
    });
    const result = await runImageGeneration(deps, job(200_000));
    assertEquals(result.kind, "outcome_unknown");
    assertEquals(attempted, ["google/nano-banana-2/text-to-image"]);
    assertEquals(requests.filter((u) => u.includes("generateImage")).length, 1);
  } finally { globalThis.fetch = originalFetch; clock.now = 0; }
});

Deno.test("Atlas: a prediction that cannot be read after it was accepted stops the chain", async () => {
  clock.now = 0;
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    requests.push(url);
    if (url.includes("/generateImage")) return Response.json({ code: 200, data: { id: "pred-404" } });
    // The job was accepted, but the status query says nothing about it: the
    // prediction may still be running and billing.
    return new Response("no such prediction", { status: 404 });
  }) as typeof fetch;
  try {
    const attempted: string[] = [];
    const { deps } = fakeDeps({
      resolveChain: async () => [atlas, google],
      generateWithModel: (m, apiKey, prompt, ratio, refs, b, ctx) => {
        attempted.push(m.model_id);
        return generateWithModel(m, apiKey, prompt, ratio, refs, b, ctx);
      },
    });
    const result = await runImageGeneration(deps, job(200_000));
    assertEquals(result.kind, "outcome_unknown");
    assertEquals(attempted, ["google/nano-banana-2/text-to-image"]);
    assertEquals(requests.filter((u) => u.includes("generateImage")).length, 1);
  } finally { globalThis.fetch = originalFetch; clock.now = 0; }
});

// ── Adversarial: the edit-model reference path and the output allowlist ──

/** An edit model: its schema declares the field its input image goes in. */
const atlasEdit = {
  ...atlas,
  model_id: "google/nano-banana-2/edit",
  metadata: {
    atlas: {
      ratio_field: "aspect_ratio",
      aspect_ratio_values: ["1:1", "16:9"],
      input_image_field: "images",
      input_image_is_array: true,
      input_image_max: 2,
      allows_base64_output: false,
    },
  },
} as unknown as ResolvedModel;

/** A model whose schema declares no input image field at all. */
const atlasNoInput = {
  ...atlas,
  metadata: { atlas: { ratio_field: "aspect_ratio", aspect_ratio_values: ["1:1", "16:9"] } },
} as unknown as ResolvedModel;

/** The reference is staged, so the staged URL is what the provider is given. */
const stagedAs = (url: string) => ({ stageReference: async () => url });

Deno.test("Atlas: an edit model sends its reference in the field its schema declares", async () => {
  const { fetchFn, bodies } = atlasFetch(atlasFinished("pred-ref", "https://cdn.atlascloud.ai/out.png"));
  await generateWithAtlasCloud(atlasEdit, "key", "a cat", "16:9",
    [{ url: "https://cdn.example/a.png", type: "style", priority: 1 }],
    atlasBudget(() => 0), stagedAs("https://media.example/staged.png"),
    { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 });
  const body = JSON.parse(bodies[0]);
  assertEquals(body.images, ["https://media.example/staged.png"]);
  assertEquals(body.aspect_ratio, "16:9");
});

Deno.test("Atlas: a reference that is not a public https URL is refused before any request", async () => {
  // The staged value is what reaches the provider, so a data: URL, an http://
  // URL or a private host must all be refused here, before anything is sent.
  const refused = [
    "data:image/png;base64,AAAA",
    "http://cdn.example/a.png",
    "https://127.0.0.1/a.png",
    "https://localhost/a.png",
    "https://10.0.0.5/a.png",
    "https://169.254.169.254/latest/meta-data",
  ];
  for (const url of refused) {
    let called = false;
    const fetchFn = (async () => { called = true; return new Response("{}"); }) as typeof fetch;
    await assertRejects(
      () => generateWithAtlasCloud(atlasEdit, "key", "p", "1:1",
        [{ url: "https://cdn.example/a.png", type: "style", priority: 1 }],
        atlasBudget(() => 0), stagedAs(url), { fetchFn }),
      Error, "cannot take a reference image");
    assertEquals(called, false, url);
  }
});

Deno.test("Atlas: a model whose schema declares no input image cannot take a reference", async () => {
  let called = false;
  const fetchFn = (async () => { called = true; return new Response("{}"); }) as typeof fetch;
  await assertRejects(
    () => generateWithAtlasCloud(atlasNoInput, "key", "p", "1:1",
      [{ url: "https://cdn.example/a.png", type: "style", priority: 1 }],
      atlasBudget(() => 0), stagedAs("https://media.example/staged.png"), { fetchFn }),
    Error, "cannot take a reference image");
  assertEquals(called, false);
});

Deno.test("Atlas: the schema's own limit on the input images is respected", async () => {
  const { fetchFn, bodies } = atlasFetch(atlasFinished("pred-limit", "https://cdn.atlascloud.ai/out.png"));
  await generateWithAtlasCloud(atlasEdit, "key", "p", "1:1",
    [
      { url: "https://cdn.example/a.png", type: "style", priority: 1 },
      { url: "https://cdn.example/b.png", type: "style", priority: 2 },
      { url: "https://cdn.example/c.png", type: "style", priority: 3 },
    ],
    atlasBudget(() => 0), stagedAs("https://media.example/staged.png"),
    { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 });
  const body = JSON.parse(bodies[0]);
  // The schema says maxItems 2, so a third reference is not sent.
  assertEquals((body.images as string[]).length, 2);
});

Deno.test("Atlas: a single-image field carries one image, not an array", async () => {
  const single = {
    ...atlas,
    metadata: {
      atlas: {
        ratio_field: "aspect_ratio",
        aspect_ratio_values: ["1:1"],
        input_image_field: "image",
        input_image_is_array: false,
      },
    },
  } as unknown as ResolvedModel;
  const { fetchFn, bodies } = atlasFetch(atlasFinished("pred-single", "https://cdn.atlascloud.ai/out.png"));
  await generateWithAtlasCloud(single, "key", "p", "1:1",
    [{ url: "https://cdn.example/a.png", type: "style", priority: 1 }],
    atlasBudget(() => 0), stagedAs("https://media.example/staged.png"),
    { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 });
  const body = JSON.parse(bodies[0]);
  assertEquals(body.image, "https://media.example/staged.png");
  assertEquals(body.images, undefined);
});

/** An edit model: its schema says it cannot run without an input image. */
const atlasEditRequired = {
  ...atlas,
  model_id: "google/nano-banana-2/edit",
  metadata: {
    atlas: {
      ratio_field: "aspect_ratio",
      aspect_ratio_values: ["1:1", "16:9"],
      input_image_field: "images",
      input_image_is_array: true,
      input_image_max: 2,
      input_image_required: true,
      allows_base64_output: false,
    },
  },
} as unknown as ResolvedModel;

Deno.test("Atlas: an edit model without a reference is refused before any request", async () => {
  // The provider refuses such a request AFTER it was billed, so it must never
  // leave the platform.
  let called = false;
  const fetchFn = (() => { called = true; return Promise.resolve(new Response("{}")); }) as unknown as typeof fetch;
  await assertRejects(
    () => generateWithAtlasCloud(atlasEditRequired, "key", "p", "1:1", [], atlasBudget(() => 0), {}, { fetchFn }),
    Error, "needs an input image");
  assertEquals(called, false);
});

Deno.test("Atlas: a catalogue edit model without a reference is refused before any request", async () => {
  // The catalogue lists the model as an edit model, so it cannot run from a
  // prompt alone even when its schema was never read.
  const editModel = {
    ...atlas,
    model_id: "google/nano-banana-2/edit",
    metadata: { atlas: { categories: ["IMAGE-TO-IMAGE"], edit: true } },
  } as unknown as ResolvedModel;
  let called = false;
  const fetchFn = (() => { called = true; return Promise.resolve(new Response("{}")); }) as unknown as typeof fetch;
  await assertRejects(
    () => generateWithAtlasCloud(editModel, "key", "p", "1:1", [], atlasBudget(() => 0), {}, { fetchFn }),
    Error, "needs an input image");
  assertEquals(called, false);
});

Deno.test("Atlas: an edit model without a reference is skipped by the chain, and the next model runs", async () => {
  const { deps, calls } = fakeDeps({
    resolveChain: () => Promise.resolve([atlasEditRequired, google]),
    generateWithModel: (m) => {
      calls.push(`gen:${m.model_id}`);
      return Promise.resolve({ imageUrl: "data:image/png;base64,AA", description: "d" });
    },
  });
  const r = await runImageGeneration(deps, job());
  assertEquals(r.kind, "succeeded");
  // The edit model was never run, so nothing was billed for it.
  assertEquals(calls.some((c) => c.includes("nano-banana-2/edit")), false);
  assertEquals(calls.includes("gen:gemini-2.5-flash-image"), true);
});

Deno.test("Atlas: a schema that says no limit still carries at most five references", async () => {
  // A schema that does not say how many images it takes is given the platform's
  // own limit, so a request never carries more references than the platform
  // stages and pays for.
  const noLimit = {
    ...atlas,
    metadata: {
      atlas: {
        ratio_field: "aspect_ratio",
        aspect_ratio_values: ["1:1"],
        input_image_field: "images",
        input_image_is_array: true,
      },
    },
  } as unknown as ResolvedModel;
  const { fetchFn, bodies } = atlasFetch(atlasFinished("pred-cap", "https://cdn.atlascloud.ai/out.png"));
  await generateWithAtlasCloud(noLimit, "key", "p", "1:1",
    Array.from({ length: 8 }, (_, i) => ({ url: `https://cdn.example/${i}.png`, type: "style", priority: i + 1 })),
    atlasBudget(() => 0), stagedAs("https://media.example/staged.png"),
    { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 });
  const body = JSON.parse(bodies[0]);
  assertEquals((body.images as string[]).length, 5);
});

Deno.test("Atlas: a model that allows base64 output asks for it and downloads nothing", async () => {
  const base64Model = {
    ...atlas,
    metadata: { atlas: { ratio_field: "aspect_ratio", aspect_ratio_values: ["1:1"], allows_base64_output: true } },
  } as unknown as ResolvedModel;
  // A real PNG, so the payload is an image by its bytes and not by what the
  // provider says about it.
  const payload = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const { fetchFn, urls, bodies } = atlasFetch((url) => url.includes("/generateImage")
    ? Response.json({ code: 200, data: { id: "pred-b64" } })
    : url.includes("/prediction/")
      ? Response.json({ data: { status: "completed", outputs: [payload] } })
      : new Response(pngBytes(), { headers: { "Content-Type": "image/png" } }));
  const result = await generateWithAtlasCloud(base64Model, "key", "p", "1:1", [], atlasBudget(() => 0), {},
    { fetchFn, now: () => 0, sleep: async () => {}, intervalMs: 0 });
  assertEquals(JSON.parse(bodies[0]).enable_base64_output, true);
  assertEquals(result.imageUrl.startsWith("data:image/png;base64,"), true);
  // The image came back inside the answer, so no output was fetched.
  assertEquals(urls.length, 2);
});

Deno.test("Atlas: an output on a host that is not allowed leaves the outcome unknown, and no second provider runs", async () => {
  // The job finished, so it was billed: an output we may not fetch is not a
  // definite failure, and the chain must not bill a second image.
  const hosts = [
    "https://elsewhere.example/out.png",
    "https://atlascloud.ai.evil.example/out.png",
    "https://notatlascloud.ai/out.png",
    "https://127.0.0.1/out.png",
    "https://[::1]/out.png",
  ];
  for (const host of hosts) {
    clock.now = 0;
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.includes("/generateImage")) return Response.json({ code: 200, data: { id: "pred-host" } });
      return Response.json({ data: { status: "completed", outputs: [host] } });
    }) as typeof fetch;
    try {
      const attempted: string[] = [];
      const { deps } = fakeDeps({
        resolveChain: async () => [atlas, google],
        generateWithModel: (m, apiKey, prompt, ratio, refs, b, ctx) => {
          attempted.push(m.model_id);
          return generateWithModel(m, apiKey, prompt, ratio, refs, b, ctx);
        },
      });
      const result = await runImageGeneration(deps, job(200_000));
      assertEquals(result.kind, "outcome_unknown", host);
      assertEquals(attempted, ["google/nano-banana-2/text-to-image"], host);
      assertEquals(requests.filter((u) => u.includes("generateImage")).length, 1, host);
    } finally { globalThis.fetch = originalFetch; clock.now = 0; }
  }
});

Deno.test("Atlas: a submit that answers with a server error is an unknown outcome, so the chain stops", async () => {
  clock.now = 0;
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input) => {
    requests.push(String(input));
    return new Response("gateway error", { status: 502 });
  }) as typeof fetch;
  try {
    const attempted: string[] = [];
    const { deps } = fakeDeps({
      resolveChain: async () => [atlas, google],
      generateWithModel: (m, apiKey, prompt, ratio, refs, b, ctx) => {
        attempted.push(m.model_id);
        return generateWithModel(m, apiKey, prompt, ratio, refs, b, ctx);
      },
    });
    const result = await runImageGeneration(deps, job(200_000));
    assertEquals(result.kind, "outcome_unknown");
    assertEquals(attempted, ["google/nano-banana-2/text-to-image"]);
    assertEquals(requests.filter((u) => u.includes("generateImage")).length, 1);
  } finally { globalThis.fetch = originalFetch; clock.now = 0; }
});

Deno.test("Atlas: a prediction that never confirms stops the chain", async () => {
  clock.now = 0;
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    requests.push(url);
    if (url.includes("/generateImage")) return Response.json({ code: 200, data: { id: "pred-5" } });
    // The clock moves past the polling deadline, so the job is still pending.
    clock.now += 100_000;
    return Response.json({ data: { status: "processing" } });
  }) as typeof fetch;
  try {
    const attempted: string[] = [];
    const { deps } = fakeDeps({
      resolveChain: async () => [atlas, google],
      generateWithModel: (m, apiKey, prompt, ratio, refs, b, ctx) => {
        attempted.push(m.model_id);
        return generateWithModel(m, apiKey, prompt, ratio, refs, b, ctx);
      },
    });
    const result = await runImageGeneration(deps, job(200_000));
    assertEquals(result.kind, "outcome_unknown");
    assertEquals(attempted, ["google/nano-banana-2/text-to-image"]);
    assertEquals(requests.filter((u) => u.includes("generateImage")).length, 1);
  } finally { globalThis.fetch = originalFetch; clock.now = 0; }
});
