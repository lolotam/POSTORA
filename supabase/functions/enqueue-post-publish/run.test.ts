import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { type EnqueueDependencies, type KickPayload, run } from "./run.ts";
import { createDependencies, handleRequest } from "./index.ts";

const POST = "e3000000-0000-4000-8000-000000000001";
const OWNER = "e1000000-0000-4000-8000-000000000001";
const ACCOUNT = "e2000000-0000-4000-8000-000000000001";
const STAMP = "2026-11-06T11:00:00.123456+00:00";

function fixture(overrides: Partial<EnqueueDependencies> = {}) {
  const kicks: KickPayload[] = [];
  const logs: Record<string, unknown>[] = [];
  const calls: unknown[][] = [];
  const deps: EnqueueDependencies = {
    requestImmediatePublish: (postId, userId) => {
      calls.push(["publish_now", postId, userId]);
      return Promise.resolve(STAMP);
    },
    requestPostRetry: (postId, userId, accountIds, mediaIds) => {
      calls.push(["retry", postId, userId, accountIds, ...(mediaIds ? [mediaIds] : [])]);
      return Promise.resolve({ status: "accepted", requested_at: STAMP, account_ids: [ACCOUNT], platforms: ["instagram"] });
    },
    readPostStatus: () => Promise.resolve("pending"),
    kick: (payload) => { kicks.push(payload); return Promise.resolve(); },
    logRefusal: (row) => { logs.push(row); return Promise.resolve(); },
    ...overrides,
  };
  return { deps, kicks, logs, calls };
}

Deno.test("Story retry uses its exact result and never kicks the primary publisher", async () => {
  const seen: unknown[] = [];
  const f = fixture({ requestStoryRetry: async (...args) => { seen.push(args); return true; } });
  const response = await run(f.deps, { callerId: OWNER, body: { post_id: POST, mode: "retry_story", result_id: ACCOUNT } });
  assertEquals(response.status, 202);
  assertEquals(seen, [[POST, ACCOUNT, OWNER]]);
  assertEquals(f.kicks, []);
  assertEquals(f.calls, []);
});

Deno.test("a refused Story retry logs the refusal and never falls back to generic retry", async () => {
  const f = fixture({ requestStoryRetry: async () => false });
  assertEquals((await run(f.deps, { callerId: OWNER, body: { post_id: POST, mode: "retry_story", result_id: ACCOUNT } })).status, 409);
  assertEquals(f.calls, []);
  assertEquals(f.kicks, []);
  assertEquals(f.logs.length, 1);
});

Deno.test("publish_now accepts the owner RPC stamp verbatim and kicks once", async () => {
  const f = fixture();
  assertEquals(await run(f.deps, { callerId: OWNER, body: { post_id: POST, mode: "publish_now" } }), {
    status: 202, body: { accepted: true, post_id: POST, status: "processing" },
  });
  assertEquals(f.calls, [["publish_now", POST, OWNER]]);
  assertEquals(f.kicks, [{ post_id: POST, expected_publish_requested_at: STAMP }]);
  assertEquals(f.logs, []);
});

Deno.test("an existing server stamp is reused verbatim, so a replay never restamps the post", async () => {
  const f = fixture({
    readPublishRequest: () => Promise.resolve({
      stamp: STAMP, status: "pending", source: null, isRetry: false,
    }),
    requestImmediatePublish: () => {
      throw new Error("a stamped post must not be restamped");
    },
  });
  const body = { post_id: POST, mode: "publish_now" as const };
  const first = await run(f.deps, { callerId: OWNER, body });
  const second = await run(f.deps, { callerId: OWNER, body });
  assertEquals(first.status, 202);
  assertEquals(second.status, 202);
  assertEquals(f.calls, []);
  assertEquals(f.kicks, [
    { post_id: POST, expected_publish_requested_at: STAMP },
    { post_id: POST, expected_publish_requested_at: STAMP },
  ]);
});

Deno.test("a stamp on a terminal, review, retry or scheduled row is not reused out of contract", async () => {
  for (const row of [
    { status: "completed", source: null, isRetry: false },
    { status: "failed", source: null, isRetry: false },
    { status: "pending", source: "tiktok_review", isRetry: false },
    { status: "pending", source: null, isRetry: true },
    { status: "scheduled", source: null, isRetry: false },
  ]) {
    const f = fixture({
      readPublishRequest: () => Promise.resolve({ stamp: STAMP, ...row }),
      requestImmediatePublish: () => Promise.resolve(null),
      readPostStatus: () => Promise.resolve(row.status),
    });
    const response = await run(f.deps, { callerId: OWNER, body: { post_id: POST, mode: "publish_now" } });
    assertEquals(f.kicks, [], `no kick for ${row.status}/${row.source ?? "native"}/retry=${row.isRetry}`);
    // Terminal rows keep the explicit refusal; scheduled rows keep the RPC.
    assertEquals(response.status === 202, false);
    assertEquals(f.calls, []);
  }
});

Deno.test("an already processing post is accepted without a second kick", async () => {
  const f = fixture({
    requestImmediatePublish: () => Promise.resolve(null),
    readPostStatus: (postId, userId) => {
      assertEquals([postId, userId], [POST, OWNER]);
      return Promise.resolve("processing");
    },
  });
  assertEquals(await run(f.deps, { callerId: OWNER, body: { post_id: POST, mode: "publish_now" } }), {
    status: 202, body: { accepted: true, post_id: POST, status: "processing", already: true },
  });
  assertEquals(f.kicks, []);
  assertEquals(f.logs.length, 1);
});

for (const [postStatus, status, reason] of [
  ["completed", 409, "not_publishable"],
  ["pending", 409, "not_publishable"],
  [null, 404, "not_found"],
] as const) {
  Deno.test(`publish_now refused RPC and status ${postStatus} returns ${status} and logs once`, async () => {
    const f = fixture({ requestImmediatePublish: () => Promise.resolve(null), readPostStatus: () => Promise.resolve(postStatus) });
    assertEquals(await run(f.deps, { callerId: OWNER, body: { post_id: POST, mode: "publish_now" } }), {
      status, body: { error: reason },
    });
    assertEquals(f.kicks, []);
    assertEquals(f.logs.length, 1);
    assertEquals(f.logs[0].message, reason);
  });
}

Deno.test("retry accepts the RPC stamp and sends only owner-scoped selected accounts to the RPC", async () => {
  const f = fixture();
  assertEquals(await run(f.deps, { callerId: OWNER, body: { post_id: POST, mode: "retry", account_ids: [ACCOUNT] } }), {
    status: 202, body: { accepted: true, post_id: POST, status: "processing" },
  });
  assertEquals(f.calls, [["retry", POST, OWNER, [ACCOUNT]]]);
  assertEquals(f.kicks, [{ post_id: POST, expected_publish_requested_at: STAMP }]);
  assertEquals(f.logs, []);
});

Deno.test("retry submits the replacement IDs to the owner-scoped admission before kicking", async () => {
  const f = fixture();
  const response = await run(f.deps, {
    callerId: OWNER, body: { post_id: POST, mode: "retry", replacement_media_ids: [ACCOUNT] },
  });
  assertEquals(response.status, 202);
  assertEquals(f.calls, [["retry", POST, OWNER, undefined, [ACCOUNT]]]);
  assertEquals(f.kicks, [{ post_id: POST, expected_publish_requested_at: STAMP }]);
});

for (const reason of ["not_found", "not_retryable", "no_targets", "invalid_media"] as const) {
  Deno.test(`retry refusal ${reason} maps to its HTTP status and logs once`, async () => {
    const f = fixture({ requestPostRetry: () => Promise.resolve({ status: "refused", reason }) });
    const body = { post_id: POST, mode: "retry", ...(reason === "invalid_media" ? { replacement_media_ids: [ACCOUNT] } : {}) };
    assertEquals(await run(f.deps, { callerId: OWNER, body }), {
      status: reason === "not_found" ? 404 : 409, body: { error: reason },
    });
    assertEquals(f.kicks, []);
    assertEquals(f.logs.length, 1);
  });
}

Deno.test("a rejected kick leaves the durable request accepted and records a sanitized warning", async () => {
  const f = fixture({ kick: () => Promise.reject(new Error('permission denied for table "posts"')) });
  assertEquals(await run(f.deps, { callerId: OWNER, body: { post_id: POST, mode: "publish_now" } }), {
    status: 202, body: { accepted: true, post_id: POST, status: "processing" },
  });
  assertEquals(f.logs.length, 1);
  assertEquals(f.logs[0].message, "publish_kick_failed");
  assertEquals(JSON.stringify(f.logs).includes("permission denied"), false);
});

Deno.test("invalid enqueue bodies refuse before any RPC and log once", async () => {
  for (const body of [
    { post_id: POST, mode: "publish_now", account_ids: [ACCOUNT] },
    { post_id: POST, mode: "retry", account_ids: [] },
    { post_id: POST, mode: "retry", account_ids: Array(51).fill(ACCOUNT) },
    { post_id: POST, mode: "retry", user_id: OWNER },
    { post_id: POST, mode: "retry", platforms: ["instagram"] },
    { post_id: "invalid", mode: "publish_now" },
  ]) {
    const f = fixture();
    assertEquals((await run(f.deps, { callerId: OWNER, body })).status, 400);
    assertEquals(f.calls, []);
    assertEquals(f.kicks, []);
    assertEquals(f.logs.length, 1);
  }
});

Deno.test("an unreadable owner status is a sanitized failure, never a missing post", async () => {
  const f = fixture({
    requestImmediatePublish: () => Promise.resolve(null),
    readPostStatus: () => Promise.reject(new Error('permission denied for table "posts"')),
  });
  const response = await run(f.deps, { callerId: OWNER, body: { post_id: POST, mode: "publish_now" } });
  assertEquals(response.status, 500);
  assertEquals(JSON.stringify(response).includes("permission denied"), false);
  assertEquals(f.kicks, []);
  assertEquals(f.logs.length, 1);
});

Deno.test("a quota refusal of publish_now is a typed refusal with the quota", async () => {
  // The database refused the request and said why. The refusal is an answer
  // the browser can show, so it travels with the quota object.
  const quota = {
    allowed: false,
    scope: "daily",
    plan_name: "Pro",
    daily: { limit: 30, used: 30, day: "2026-12-04" },
    monthly: { limit: 900, used: 412, month: "2026-12" },
    tiktok: [],
  };
  const f = fixture({
    requestImmediatePublish: () => Promise.reject({
      message: "POST_QUOTA_DAILY_EXCEEDED: Daily post limit reached.",
      details: JSON.stringify(quota),
    }),
  });
  const response = await run(f.deps, { callerId: OWNER, body: { post_id: POST, mode: "publish_now" } });
  assertEquals(response.status, 409);
  assertEquals(response.body.error, "quota_exceeded");
  // The code names the window the database refused on, so a caller that only
  // reads the code can tell a daily limit from a monthly one.
  assertEquals(response.body.code, "POST_QUOTA_DAILY_EXCEEDED");
  assertEquals((response.body.quota as { daily?: { day?: string } })?.daily?.day, "2026-12-04");
  // Nothing was kicked: the request never reached a publisher.
  assertEquals(f.kicks, []);
  assertEquals(f.logs.length, 1);
});

Deno.test("a monthly quota refusal of publish_now keeps the monthly code", async () => {
  const quota = {
    allowed: false,
    scope: "monthly",
    plan_name: "Pro",
    daily: { limit: 30, used: 12, day: "2026-12-04" },
    monthly: { limit: 900, used: 900, month: "2026-12" },
    tiktok: [],
  };
  const f = fixture({
    requestImmediatePublish: () => Promise.reject({
      message: "POST_QUOTA_MONTHLY_EXCEEDED: Monthly post limit reached.",
      details: JSON.stringify(quota),
    }),
  });
  const response = await run(f.deps, { callerId: OWNER, body: { post_id: POST, mode: "publish_now" } });
  assertEquals(response.status, 409);
  assertEquals(response.body.error, "quota_exceeded");
  assertEquals(response.body.code, "POST_QUOTA_MONTHLY_EXCEEDED");
  assertEquals(f.kicks, []);
});

Deno.test("a past schedule is not a quota refusal", async () => {
  // A time that has passed is a DIFFERENT fact from a full day, so it gets
  // its own reason: a caller told "quota exceeded" for a past time would
  // look at the wrong limit (Appendix A r4805463559).
  const f = fixture({
    requestImmediatePublish: () => Promise.reject({
      message: "POST_SCHEDULE_IN_PAST: scheduled_at must be in the future.",
    }),
  });
  const response = await run(f.deps, { callerId: OWNER, body: { post_id: POST, mode: "publish_now" } });
  assertEquals(response.status, 409);
  assertEquals(response.body.error, "SCHEDULED_AT_IN_PAST");
  assertEquals(f.kicks, []);
});

Deno.test("a closed post is refused with its own code, not as a quota refusal", async () => {
  // A post that may no longer change state is NOT a limit that was reached,
  // so it keeps its own code: a caller that reads the code can tell "try
  // again later" from "this post is closed".
  const f = fixture({
    requestImmediatePublish: () => Promise.reject({
      message: "POST_TRANSITION_NOT_ALLOWED: this post can no longer change state.",
    }),
  });
  const response = await run(f.deps, { callerId: OWNER, body: { post_id: POST, mode: "publish_now" } });
  assertEquals(response.status, 409);
  assertEquals(response.body.error, "POST_TRANSITION_NOT_ALLOWED");
  assertEquals(response.body.code, "POST_TRANSITION_NOT_ALLOWED");
  // No quota is invented for a refusal that is not a limit.
  assertEquals(response.body.quota, undefined);
  assertEquals(f.kicks, []);
  assertEquals(f.logs.length, 1);
});

Deno.test("a retry refused by the TikTok cap is a typed refusal with the quota", async () => {
  const quota = {
    allowed: false,
    scope: "tiktok_daily",
    account_handle: "mybrand",
    limit: 10,
    used: 10,
    day: "2026-12-04",
    tiktok: [],
  };
  const f = fixture({
    requestPostRetry: () => Promise.resolve({
      status: "refused",
      reason: "tiktok_daily_cap",
      quota,
    }),
  });
  const response = await run(f.deps, {
    callerId: OWNER,
    body: { post_id: POST, mode: "retry", account_ids: [ACCOUNT] },
  });
  assertEquals(response.status, 409);
  assertEquals(response.body.error, "quota_exceeded");
  // The TikTok cap is a limit of its own, so it keeps its own code: a caller
  // that only reads the code can tell it from a daily or a monthly limit.
  assertEquals(response.body.code, "TIKTOK_DAILY_CAP_EXCEEDED");
  assertEquals((response.body.quota as { account_handle?: string })?.account_handle, "mybrand");
  assertEquals(f.kicks, []);
  assertEquals(f.logs.length, 1);
});

Deno.test("a fault that is not a refusal stays a 500", async () => {
  const f = fixture({
    requestImmediatePublish: () => Promise.reject(new Error("connection reset by peer")),
  });
  const response = await run(f.deps, { callerId: OWNER, body: { post_id: POST, mode: "publish_now" } });
  assertEquals(response.status, 500);
  assertEquals(f.kicks, []);
});

Deno.test("HTTP refusals are logged once and use restricted CORS without reaching an RPC", async () => {
  for (const [method, body, authFails, status] of [
    ["GET", undefined, false, 405],
    ["POST", "{}", true, 401],
    ["POST", "not-json", false, 400],
    ["POST", JSON.stringify({ post_id: POST, mode: "publish_now", account_ids: [ACCOUNT] }), false, 400],
  ] as const) {
    const f = fixture();
    const response = await handleRequest(new Request("https://fixture.invalid", {
      method, body, headers: { Origin: "https://postora.cloud" },
    }), () => ({ ...f.deps, authenticate: () => authFails
      ? Promise.reject(new Error("private auth details")) : Promise.resolve({ userId: OWNER }) }));
    assertEquals(response.status, status);
    assertEquals(response.headers.get("Access-Control-Allow-Origin"), "https://postora.cloud");
    assertEquals((await response.text()).includes("private"), false);
    assertEquals(f.logs.length, 1);
    assertEquals(f.calls, []);
  }
  const preflight = await handleRequest(new Request("https://fixture.invalid", {
    method: "OPTIONS", headers: { Origin: "https://untrusted.invalid" },
  }), () => { throw new Error("Preflight must not construct privileged dependencies"); });
  assertEquals(preflight.status, 204);
  assertEquals(preflight.headers.get("Access-Control-Allow-Origin"), null);
});

Deno.test("the real adapter scopes the fallback read by owner and rejects malformed RPC acceptance", async () => {
  const oldFetch = globalThis.fetch;
  const oldUrl = Deno.env.get("SUPABASE_URL");
  const oldKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  Deno.env.set("SUPABASE_URL", "https://enqueue-fixture.invalid");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture-service");
  const logs: unknown[] = [];
  let rpcBody: unknown = null;
  let missing = true;
  let kicks = 0;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    assertEquals(url.origin, "https://enqueue-fixture.invalid");
    if (url.pathname === "/rest/v1/rpc/request_immediate_publish") {
      assertEquals(await req.json(), { p_post_id: POST, p_user_id: OWNER });
      return Response.json(rpcBody);
    }
    if (url.pathname === "/rest/v1/posts") {
      assertEquals(url.searchParams.get("id"), `eq.${POST}`);
      assertEquals(url.searchParams.get("user_id"), `eq.${OWNER}`);
      return missing ? Response.json(null) : Response.json({ message: "db unavailable" }, { status: 500 });
    }
    if (url.pathname === "/rest/v1/system_logs") {
      logs.push(await req.json());
      return new Response(null, { status: 201 });
    }
    kicks++;
    return new Response(null, { status: 200 });
  };
  try {
    const deps = createDependencies();
    const execute = () => run(deps, { callerId: OWNER, body: { post_id: POST, mode: "publish_now" } });
    assertEquals(await execute(), { status: 404, body: { error: "not_found" } });
    missing = false;
    assertEquals((await execute()).status, 500);
    rpcBody = { unexpected: "not a timestamp" };
    assertEquals((await execute()).status, 500);
    assertEquals(kicks, 0);
    assertEquals(logs.length, 3);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldUrl === undefined) Deno.env.delete("SUPABASE_URL"); else Deno.env.set("SUPABASE_URL", oldUrl);
    if (oldKey === undefined) Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY"); else Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", oldKey);
  }
});

Deno.test("background kicks return 202 before completion, drain responses, and log only unexpected outcomes", async () => {
  const oldFetch = globalThis.fetch;
  const oldUrl = Deno.env.get("SUPABASE_URL");
  const oldKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const runtime = globalThis as typeof globalThis & { EdgeRuntime?: { waitUntil(promise: Promise<unknown>): void } };
  const oldRuntime = runtime.EdgeRuntime;
  const pending: Promise<unknown>[] = [];
  runtime.EdgeRuntime = { waitUntil: (promise) => pending.push(promise) };
  Deno.env.set("SUPABASE_URL", "https://enqueue-fixture.invalid");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture-service");
  try {
    for (const outcome of [200, 409, 503, 500, "network"] as const) {
      const logs: Record<string, unknown>[] = [];
      let finish!: () => void;
      const blocked = new Promise<void>((resolve) => { finish = resolve; });
      let drained = false;
      globalThis.fetch = async (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        assertEquals(url.origin, "https://enqueue-fixture.invalid");
        if (url.pathname === "/rest/v1/posts") return Response.json([{
          status: "pending", source: null, publish_requested_at: null, metadata: {},
        }]);
        if (url.pathname === "/rest/v1/rpc/request_immediate_publish") return Response.json(STAMP);
        if (url.pathname === "/rest/v1/system_logs") {
          logs.push(await req.json());
          return new Response(null, { status: 201 });
        }
        assertEquals(url.pathname, "/functions/v1/process-post");
        assertEquals(req.headers.get("Authorization"), "Bearer fixture-service");
        assertEquals(await req.json(), { post_id: POST, expected_publish_requested_at: STAMP });
        await blocked;
        if (outcome === "network") throw new Error("credential-like private detail");
        const response = new Response("private body", { status: outcome });
        const read = response.text.bind(response);
        response.text = async () => { const body = await read(); drained = true; return body; };
        return response;
      };
      const response = await run(createDependencies(), { callerId: OWNER, body: { post_id: POST, mode: "publish_now" } });
      assertEquals(response.status, 202);
      assertEquals(drained, false);
      finish();
      await Promise.all(pending.splice(0));
      assertEquals(drained, outcome !== "network");
      assertEquals(logs.length, outcome === 500 || outcome === "network" ? 1 : 0);
      if (logs.length) {
        assertEquals(logs[0].message, "publish_kick_failed");
        assertEquals(logs[0].metadata, { post_id: POST, status: outcome === "network" ? null : outcome });
        assertEquals(JSON.stringify(logs).includes("private"), false);
      }
    }
  } finally {
    globalThis.fetch = oldFetch;
    if (oldRuntime === undefined) delete runtime.EdgeRuntime; else runtime.EdgeRuntime = oldRuntime;
    if (oldUrl === undefined) Deno.env.delete("SUPABASE_URL"); else Deno.env.set("SUPABASE_URL", oldUrl);
    if (oldKey === undefined) Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY"); else Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", oldKey);
  }
});
