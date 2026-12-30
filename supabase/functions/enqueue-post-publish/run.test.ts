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

Deno.test("a rejected kick leaves the durable request accepted and records a sanitized warning", async (t) => {
  for (const postStatus of ["pending", null] as const) {
    await t.step(postStatus ?? "status read fails", async () => {
      const f = fixture({
        kick: async (payload) => {
          f.calls.push(["kick", payload]);
          await Promise.resolve();
          f.calls.push(["kick rejected"]);
          throw new Error('permission denied for table "posts"');
        },
        readPostStatus: (postId, userId) => {
          f.calls.push(["status", postId, userId]);
          return postStatus === null
            ? Promise.reject(new Error("private lookup detail"))
            : Promise.resolve(postStatus);
        },
      });
      assertEquals(await run(f.deps, { callerId: OWNER, body: { post_id: POST, mode: "publish_now" } }), {
        status: 202, body: { accepted: true, post_id: POST, status: "processing" },
      });
      assertEquals(f.logs.length, 1);
      assertEquals(f.logs[0].message, "publish_kick_failed");
      assertEquals(JSON.stringify(f.logs).includes("permission denied"), false);
      assertEquals(JSON.stringify(f.logs).includes("private lookup detail"), false);
      const { error, ...metadata } = f.logs[0].metadata as Record<string, unknown>;
      assertEquals(typeof error, "string");
      assertEquals(metadata, {
        post_id: POST, status: null, post_status: postStatus, stale_processing_threshold_minutes: 20,
      });
      assertEquals(f.calls, [
        ["publish_now", POST, OWNER],
        ["kick", { post_id: POST, expected_publish_requested_at: STAMP }],
        ["kick rejected"],
        ["status", POST, OWNER],
      ]);
    });
  }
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

Deno.test("background kicks return 202 before completion, drain responses, and log only unexpected outcomes", async (t) => {
  const oldFetch = globalThis.fetch;
  const oldUrl = Deno.env.get("SUPABASE_URL");
  const oldKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const runtime = globalThis as typeof globalThis & { EdgeRuntime?: { waitUntil(promise: Promise<unknown>): void } };
  const oldRuntime = runtime.EdgeRuntime;
  const pending: Promise<unknown>[] = [];
  Deno.env.set("SUPABASE_URL", "https://enqueue-fixture.invalid");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture-service");
  try {
    for (const outcome of [200, 409, 503, 500, "network", "waitUntil throws before HTTP 500"] as const) {
      await t.step(String(outcome), async () => {
        const registrationFails = outcome === "waitUntil throws before HTTP 500";
        runtime.EdgeRuntime = {
          waitUntil: (promise) => {
            pending.push(promise);
            if (registrationFails) throw new Error("private waitUntil registration detail");
          },
        };
        const logs: Record<string, unknown>[] = [];
        const statusReads: unknown[][] = [];
        let kicks = 0;
        let finish!: () => void;
        const blocked = new Promise<void>((resolve) => { finish = resolve; });
        let drained = false;
        let networkFailed = false;
        globalThis.fetch = async (input, init) => {
          const req = new Request(input, init);
          const url = new URL(req.url);
          assertEquals(url.origin, "https://enqueue-fixture.invalid");
          if (url.pathname === "/rest/v1/posts") {
            if (url.searchParams.get("select") === "status") {
              statusReads.push([req.method, url.searchParams.get("id"), url.searchParams.get("user_id"), drained || networkFailed]);
              return outcome === "network"
                ? Response.json({ message: "private lookup detail" }, { status: 400 })
                : Response.json([{ status: "processing" }]);
            }
            return Response.json([{
              status: "pending", source: null, publish_requested_at: null, metadata: {},
            }]);
          }
          if (url.pathname === "/rest/v1/rpc/request_immediate_publish") return Response.json(STAMP);
          if (url.pathname === "/rest/v1/system_logs") {
            logs.push(await req.json());
            return new Response(null, { status: 201 });
          }
          assertEquals(url.pathname, "/functions/v1/process-post");
          kicks++;
          assertEquals(req.headers.get("Authorization"), "Bearer fixture-service");
          assertEquals(await req.json(), { post_id: POST, expected_publish_requested_at: STAMP });
          await blocked;
          if (outcome === "network") {
            networkFailed = true;
            throw new Error("credential-like private detail");
          }
          const response = new Response("private body", { status: registrationFails ? 500 : outcome });
          const read = response.text.bind(response);
          response.text = async () => { const body = await read(); drained = true; return body; };
          return response;
        };
        try {
          const response = await run(createDependencies(), { callerId: OWNER, body: { post_id: POST, mode: "publish_now" } });
          assertEquals(response, { status: 202, body: { accepted: true, post_id: POST, status: "processing" } });
          assertEquals(drained, false);
          if (registrationFails) {
            assertEquals(kicks, 1);
          } else {
            assertEquals(statusReads.length, 0);
          }
          assertEquals(pending.length, 1);
        } finally {
          finish();
          await Promise.all(pending.splice(0));
        }
        if (registrationFails) {
          assertEquals(kicks, 1);
          assertEquals(drained, true);
          assertEquals({ warnings: logs.length, reads: statusReads.length }, { warnings: 1, reads: 1 });
          assertEquals(statusReads[0].slice(0, 3), ["GET", `eq.${POST}`, `eq.${OWNER}`]);
          assertEquals(logs[0].level, "warn");
          assertEquals(logs[0].message, "publish_kick_failed");
          assertEquals(JSON.stringify(logs).includes("private"), false);
          assertEquals(JSON.stringify(logs).includes("fixture-service"), false);
          const metadata = logs[0].metadata as Record<string, unknown>;
          assertEquals(metadata.status === null || metadata.status === 500, true);
          assertEquals(metadata.post_id, POST);
          assertEquals(metadata.post_status, "processing");
          assertEquals(metadata.stale_processing_threshold_minutes, 20);
          return;
        }
        const failed = outcome === 500 || outcome === "network";
        assertEquals(kicks, 1);
        assertEquals(drained, outcome !== "network");
        assertEquals(logs.length, failed ? 1 : 0);
        if (failed) {
          assertEquals(logs[0].message, "publish_kick_failed");
          assertEquals(JSON.stringify(logs).includes("private"), false);
          assertEquals(logs[0].metadata, {
            post_id: POST,
            status: outcome === "network" ? null : outcome,
            post_status: outcome === "network" ? null : "processing",
            stale_processing_threshold_minutes: 20,
          });
        }
        assertEquals(statusReads, failed ? [["GET", `eq.${POST}`, `eq.${OWNER}`, true]] : []);
      });
    }
  } finally {
    globalThis.fetch = oldFetch;
    if (oldRuntime === undefined) delete runtime.EdgeRuntime; else runtime.EdgeRuntime = oldRuntime;
    if (oldUrl === undefined) Deno.env.delete("SUPABASE_URL"); else Deno.env.set("SUPABASE_URL", oldUrl);
    if (oldKey === undefined) Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY"); else Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", oldKey);
  }
});

// ── Retryable post quota lock refusal (#760) ────────────────────────────────

const MEDIA_ONE = "e5000000-0000-4000-8000-000000000001";
const MEDIA_TWO = "e5000000-0000-4000-8000-000000000002";
const LOCK_CONFLICT = {
  error: "This retry was not accepted. Please try again shortly.",
  code: "POST_QUOTA_LOCK_UNAVAILABLE",
  retryable: true,
};
const LOCK_ERROR = {
  code: "PT409",
  message: "POST_QUOTA_LOCK_UNAVAILABLE: the quota row of the user could not be locked; retry the statement.",
};
const LOCK_ERROR_TOKEN_ONLY = {
  code: "PT409",
  message: "POST_QUOTA_LOCK_UNAVAILABLE",
};

const NON_LOCK_FAULTS: Array<[string, Record<string, unknown>]> = [
  ["mode change with PT409 (S18)", { code: "PT409", message: "POST_QUOTA_MODE_CHANGED: the rollout mode changed while the admission waited for the quota row; retry the statement under the new mode." }],
  ["old code 40001 with exact lock message", { code: "40001", message: "POST_QUOTA_LOCK_UNAVAILABLE: the quota row of the user could not be locked; retry the statement." }],
  ["old code 40001 with token-only lock message", { code: "40001", message: "POST_QUOTA_LOCK_UNAVAILABLE" }],
  ["bare 40001", { code: "40001", message: "could not serialize access due to concurrent update" }],
  ["another PT409 family", { code: "PT409", message: "IG_COLLECTION_CLAIM_STALE: stale claim" }],
  ["55P03 lock_not_available", { code: "55P03", message: "POST_QUOTA_LOCK_UNAVAILABLE: lock not available" }],
  ["57014 statement_timeout", { code: "57014", message: "POST_QUOTA_LOCK_UNAVAILABLE: statement timeout" }],
  ["wrong SQLSTATE", { code: "40002", message: "POST_QUOTA_LOCK_UNAVAILABLE: wrong code" }],
  ["missing SQLSTATE", { message: "POST_QUOTA_LOCK_UNAVAILABLE: missing code" }],
  ["missing message under PT409", { code: "PT409" }],
  ["non-string SQLSTATE", { code: ["PT409"], message: "POST_QUOTA_LOCK_UNAVAILABLE" }],
  ["prefixed lookalike token under PT409", { code: "PT409", message: "XPOST_QUOTA_LOCK_UNAVAILABLE: lookalike" }],
  ["extended lookalike token under PT409", { code: "PT409", message: "POST_QUOTA_LOCK_UNAVAILABLE_EXTRA: lookalike" }],
  ["lock text only in details under PT409", { code: "PT409", message: "internal failure", details: "POST_QUOTA_LOCK_UNAVAILABLE: in details" }],
  ["leading whitespace under PT409", { code: "PT409", message: " POST_QUOTA_LOCK_UNAVAILABLE" }],
  ["non-string message under PT409", { code: "PT409", message: 409 }],
];

async function withEnqueueEnv(
  handler: (req: Request, url: URL) => Response | Promise<Response>,
  fn: (deps: EnqueueDependencies) => Promise<void>,
) {
  const oldFetch = globalThis.fetch;
  const oldUrl = Deno.env.get("SUPABASE_URL");
  const oldKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  Deno.env.set("SUPABASE_URL", "https://enqueue-fixture.invalid");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fixture-service");
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    assertEquals(url.origin, "https://enqueue-fixture.invalid");
    return await handler(req, url);
  };
  try {
    await fn(createDependencies());
  } finally {
    globalThis.fetch = oldFetch;
    if (oldUrl === undefined) Deno.env.delete("SUPABASE_URL"); else Deno.env.set("SUPABASE_URL", oldUrl);
    if (oldKey === undefined) Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY"); else Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", oldKey);
  }
}

Deno.test("S1: plain retry lock refusal returns retryable 409 conflict without kick, then a fresh retry succeeds", async () => {
  const rpcCalls: Array<{ name: string; body: Record<string, unknown> }> = [];
  const logs: Record<string, unknown>[] = [];
  const kicks: Record<string, unknown>[] = [];
  let locked = true;
  await withEnqueueEnv(async (req, url) => {
    if (url.pathname === "/rest/v1/rpc/request_post_retry") {
      const body = await req.json() as Record<string, unknown>;
      rpcCalls.push({ name: "request_post_retry", body });
      if (locked) return Response.json(LOCK_ERROR, { status: 409 });
      return Response.json({ status: "accepted", requested_at: STAMP, account_ids: [ACCOUNT], platforms: ["tiktok"] });
    }
    if (url.pathname === "/rest/v1/system_logs") {
      logs.push(await req.json() as Record<string, unknown>);
      return new Response(null, { status: 201 });
    }
    if (url.pathname === "/functions/v1/process-post") {
      kicks.push(await req.json() as Record<string, unknown>);
      return new Response(null, { status: 200 });
    }
    throw new Error(`Unexpected call: ${req.method} ${url.pathname}`);
  }, async (deps) => {
    const first = await run(deps, {
      callerId: OWNER,
      body: { post_id: POST, mode: "retry", account_ids: [ACCOUNT] },
    });
    assertEquals(first, { status: 409, body: LOCK_CONFLICT });
    assertEquals(rpcCalls, [{
      name: "request_post_retry",
      body: { p_post_id: POST, p_user_id: OWNER, p_account_ids: [ACCOUNT] },
    }]);
    assertEquals(kicks, []);
    assertEquals(logs.length, 1);
    assertEquals(logs[0].source, "enqueue-post-publish");
    assertEquals(logs[0].level, "warn");
    assertEquals(logs[0].user_id, OWNER);
    assertEquals(logs[0].message, "post_quota_lock_unavailable");
    assertEquals((logs[0].metadata as Record<string, unknown>).post_id, POST);
    assertEquals((logs[0].metadata as Record<string, unknown>).code, "POST_QUOTA_LOCK_UNAVAILABLE");

    locked = false;
    const second = await run(deps, {
      callerId: OWNER,
      body: { post_id: POST, mode: "retry", account_ids: [ACCOUNT] },
    });
    assertEquals(second, { status: 202, body: { accepted: true, post_id: POST, status: "processing" } });
    assertEquals(rpcCalls.length, 2);
    assertEquals(kicks, [{ post_id: POST, expected_publish_requested_at: STAMP }]);
    assertEquals(logs.length, 1);
  });
});

Deno.test("S2: replacement-media retry lock refusal uses only media RPC in order, then a fresh retry succeeds", async () => {
  const rpcCalls: Array<{ name: string; body: Record<string, unknown> }> = [];
  const logs: Record<string, unknown>[] = [];
  const kicks: Record<string, unknown>[] = [];
  let locked = true;
  await withEnqueueEnv(async (req, url) => {
    if (url.pathname === "/rest/v1/rpc/request_post_retry_with_media") {
      const body = await req.json() as Record<string, unknown>;
      rpcCalls.push({ name: "request_post_retry_with_media", body });
      if (locked) return Response.json(LOCK_ERROR, { status: 409 });
      return Response.json({ status: "accepted", requested_at: STAMP, account_ids: [ACCOUNT], platforms: ["tiktok"] });
    }
    if (url.pathname === "/rest/v1/system_logs") {
      logs.push(await req.json() as Record<string, unknown>);
      return new Response(null, { status: 201 });
    }
    if (url.pathname === "/functions/v1/process-post") {
      kicks.push(await req.json() as Record<string, unknown>);
      return new Response(null, { status: 200 });
    }
    throw new Error(`Unexpected call: ${req.method} ${url.pathname}`);
  }, async (deps) => {
    const body = {
      post_id: POST,
      mode: "retry",
      account_ids: [ACCOUNT],
      replacement_media_ids: [MEDIA_ONE, MEDIA_TWO],
    };
    const first = await run(deps, { callerId: OWNER, body });
    assertEquals(first, { status: 409, body: LOCK_CONFLICT });
    assertEquals(rpcCalls, [{
      name: "request_post_retry_with_media",
      body: {
        p_post_id: POST,
        p_user_id: OWNER,
        p_account_ids: [ACCOUNT],
        p_media_ids: [MEDIA_ONE, MEDIA_TWO],
      },
    }]);
    assertEquals(kicks, []);
    assertEquals(logs.length, 1);
    assertEquals(logs[0].message, "post_quota_lock_unavailable");

    locked = false;
    const second = await run(deps, { callerId: OWNER, body });
    assertEquals(second, { status: 202, body: { accepted: true, post_id: POST, status: "processing" } });
    assertEquals(rpcCalls.length, 2);
    assertEquals(kicks, [{ post_id: POST, expected_publish_requested_at: STAMP }]);
    assertEquals(logs.length, 1);
  });
});

Deno.test("S2/log failure: a failed system_logs insert does not change the retryable lock conflict", async () => {
  let rpcCount = 0;
  let logAttempts = 0;
  let kickCount = 0;
  await withEnqueueEnv(async (req, url) => {
    if (url.pathname === "/rest/v1/rpc/request_post_retry") {
      rpcCount++;
      return Response.json(LOCK_ERROR, { status: 409 });
    }
    if (url.pathname === "/rest/v1/system_logs") {
      logAttempts++;
      return Response.json({ message: "log sink down" }, { status: 500 });
    }
    if (url.pathname === "/functions/v1/process-post") {
      kickCount++;
      return new Response(null, { status: 200 });
    }
    throw new Error(`Unexpected call: ${req.method} ${url.pathname}`);
  }, async (deps) => {
    const response = await run(deps, {
      callerId: OWNER,
      body: { post_id: POST, mode: "retry", account_ids: [ACCOUNT] },
    });
    assertEquals(response, { status: 409, body: LOCK_CONFLICT });
    assertEquals(rpcCount, 1);
    assertEquals(logAttempts, 1);
    assertEquals(kickCount, 0);
  });
});

Deno.test("S4: lock held across two explicit requests returns conflict each time for both media variants", async () => {
  for (const variant of ["plain", "with_media"] as const) {
    const rpcCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const logs: Record<string, unknown>[] = [];
    const kicks: Record<string, unknown>[] = [];
    let logAttempts = 0;
    let failLogWrite = false;
    const expectedPath = variant === "with_media"
      ? "/rest/v1/rpc/request_post_retry_with_media"
      : "/rest/v1/rpc/request_post_retry";
    const expectedBody = variant === "with_media"
      ? {
        p_post_id: POST,
        p_user_id: OWNER,
        p_account_ids: [ACCOUNT],
        p_media_ids: [MEDIA_ONE, MEDIA_TWO],
      }
      : {
        p_post_id: POST,
        p_user_id: OWNER,
        p_account_ids: [ACCOUNT],
      };
    const otherPath = variant === "with_media"
      ? "/rest/v1/rpc/request_post_retry"
      : "/rest/v1/rpc/request_post_retry_with_media";
    await withEnqueueEnv(async (req, url) => {
      if (url.pathname.startsWith("/rest/v1/rpc/")) {
        const payload = await req.json() as Record<string, unknown>;
        rpcCalls.push({ path: url.pathname, body: payload });
        const reply = rpcCalls.length === 2 ? LOCK_ERROR_TOKEN_ONLY : LOCK_ERROR;
        return Response.json(reply, { status: 409 });
      }
      if (url.pathname === "/rest/v1/system_logs") {
        logAttempts++;
        logs.push(await req.json() as Record<string, unknown>);
        if (failLogWrite) return Response.json({ message: "log sink down" }, { status: 500 });
        return new Response(null, { status: 201 });
      }
      if (url.pathname === "/functions/v1/process-post") {
        kicks.push(await req.json() as Record<string, unknown>);
        return new Response(null, { status: 200 });
      }
      throw new Error(`Unexpected call: ${req.method} ${url.pathname}`);
    }, async (deps) => {
      const body = {
        post_id: POST,
        mode: "retry" as const,
        account_ids: [ACCOUNT],
        ...(variant === "with_media" ? { replacement_media_ids: [MEDIA_ONE, MEDIA_TWO] } : {}),
      };
      const first = await run(deps, { callerId: OWNER, body });
      assertEquals(first, { status: 409, body: LOCK_CONFLICT }, variant);
      assertEquals(rpcCalls, [{ path: expectedPath, body: expectedBody }], variant);
      assertEquals(rpcCalls.filter((c) => c.path === otherPath), [], variant);
      assertEquals(kicks, [], variant);
      assertEquals(logAttempts, 1, variant);
      assertEquals(logs.length, 1, variant);
      assertEquals(logs[0].message, "post_quota_lock_unavailable", variant);

      const second = await run(deps, { callerId: OWNER, body });
      assertEquals(second, { status: 409, body: LOCK_CONFLICT }, variant);
      assertEquals(rpcCalls, [
        { path: expectedPath, body: expectedBody },
        { path: expectedPath, body: expectedBody },
      ], variant);
      assertEquals(rpcCalls.filter((c) => c.path === otherPath), [], variant);
      assertEquals(kicks, [], variant);
      assertEquals(logAttempts, 2, variant);
      assertEquals(logs.length, 2, variant);
      assertEquals(logs[1].message, "post_quota_lock_unavailable", variant);

      failLogWrite = true;
      const third = await run(deps, { callerId: OWNER, body });
      assertEquals(third, { status: 409, body: LOCK_CONFLICT }, `${variant} log failure`);
      assertEquals(rpcCalls.length, 3, `${variant} log failure rpc count`);
      assertEquals(rpcCalls[2], { path: expectedPath, body: expectedBody }, `${variant} log failure rpc args`);
      assertEquals(rpcCalls.filter((c) => c.path === otherPath), [], `${variant} log failure no fallback`);
      assertEquals(kicks, [], `${variant} log failure no kick`);
      assertEquals(logAttempts, 3, `${variant} log failure log count`);
    });
  }
});

Deno.test("S6: lost enqueue reply after commit stays 500 with no retry signal, kick, replay or rollback for both variants", async () => {
  for (const variant of ["plain", "with_media"] as const) {
    const rpcPath = variant === "with_media"
      ? "/rest/v1/rpc/request_post_retry_with_media"
      : "/rest/v1/rpc/request_post_retry";
    const originalMedia = ["e5000000-0000-4000-8000-000000000003"];
    const post = { status: "failed", retry_request_at: null as string | null, media_file_ids: originalMedia };
    const rpcCalls: Record<string, unknown>[] = [];
    const logs: Record<string, unknown>[] = [];
    const otherCalls: string[] = [];
    await withEnqueueEnv(async (req, url) => {
      if (req.method === "POST" && url.pathname === rpcPath) {
        const payload = await req.json() as Record<string, unknown>;
        rpcCalls.push(payload);
        post.status = "pending";
        post.retry_request_at = STAMP;
        if (variant === "with_media") post.media_file_ids = payload.p_media_ids as string[];
        throw new Error("connection reset by peer");
      }
      if (req.method === "POST" && url.pathname === "/rest/v1/system_logs") {
        logs.push(await req.json() as Record<string, unknown>);
        return new Response(null, { status: 201 });
      }
      otherCalls.push(`${req.method} ${url.pathname}`);
      throw new Error(`Unexpected call: ${req.method} ${url.pathname}`);
    }, async (deps) => {
      const body = {
        post_id: POST,
        mode: "retry" as const,
        account_ids: [ACCOUNT],
        ...(variant === "with_media" ? { replacement_media_ids: [MEDIA_ONE, MEDIA_TWO] } : {}),
      };
      const response = await run(deps, { callerId: OWNER, body });
      assertEquals(response.status, 500, variant);
      assertEquals(response.body.code, undefined, variant);
      assertEquals(response.body.retryable, undefined, variant);
      assertEquals(rpcCalls, [{
        p_post_id: POST,
        p_user_id: OWNER,
        p_account_ids: [ACCOUNT],
        ...(variant === "with_media" ? { p_media_ids: [MEDIA_ONE, MEDIA_TWO] } : {}),
      }], variant);
      assertEquals(otherCalls, [], `${variant}: no kick, rollback, or fallback RPC`);
      assertEquals(post, {
        status: "pending",
        retry_request_at: STAMP,
        media_file_ids: variant === "with_media" ? [MEDIA_ONE, MEDIA_TWO] : originalMedia,
      }, variant);
      assertEquals(logs.length, 1, variant);
      assertEquals(logs[0].message, "enqueue_failed", variant);
    });
  }
});

Deno.test("S8: full TikTok daily cap on retry preserves 409 quota_exceeded without retryable flag for both variants", async () => {
  const quota = {
    allowed: false,
    scope: "tiktok_daily",
    account_handle: "mybrand",
    limit: 10,
    used: 10,
    day: "2026-12-04",
    tiktok: [],
  };
  for (const variant of ["plain", "with_media"] as const) {
    let rpcCalls = 0;
    const f = fixture({
      requestPostRetry: () => {
        rpcCalls++;
        return Promise.resolve({ status: "refused", reason: "tiktok_daily_cap", quota });
      },
    });
    const body = {
      post_id: POST,
      mode: "retry" as const,
      account_ids: [ACCOUNT],
      ...(variant === "with_media" ? { replacement_media_ids: [MEDIA_ONE, MEDIA_TWO] } : {}),
    };
    const response = await run(f.deps, { callerId: OWNER, body });
    assertEquals(response, {
      status: 409,
      body: { error: "quota_exceeded", code: "TIKTOK_DAILY_CAP_EXCEEDED", quota },
    }, variant);
    assertEquals(response.body.retryable, undefined, variant);
    assertEquals(rpcCalls, 1, variant);
    assertEquals(f.kicks, [], variant);
    assertEquals(f.logs.length, 1, variant);
    assertEquals(f.logs[0].message, "quota_exceeded", variant);
  }
});

Deno.test("S10: non-lock errors remain generic 500 enqueue_failed without transient lock fields", async () => {
  for (const [label, fault] of NON_LOCK_FAULTS) {
    const rpcCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const logs: Record<string, unknown>[] = [];
    const kicks: Record<string, unknown>[] = [];
    await withEnqueueEnv(async (req, url) => {
      if (url.pathname.startsWith("/rest/v1/rpc/")) {
        rpcCalls.push({ path: url.pathname, body: await req.json() as Record<string, unknown> });
        return Response.json(fault, { status: 409 });
      }
      if (url.pathname === "/rest/v1/system_logs") {
        logs.push(await req.json() as Record<string, unknown>);
        return new Response(null, { status: 201 });
      }
      if (url.pathname === "/functions/v1/process-post") {
        kicks.push(await req.json() as Record<string, unknown>);
        return new Response(null, { status: 200 });
      }
      throw new Error(`Unexpected call: ${req.method} ${url.pathname}`);
    }, async (deps) => {
      const response = await run(deps, {
        callerId: OWNER,
        body: { post_id: POST, mode: "retry", account_ids: [ACCOUNT] },
      });
      assertEquals(response.status, 500, label);
      assertEquals(response.body.code, undefined, label);
      assertEquals(response.body.retryable, undefined, label);
      assertEquals(rpcCalls, [{
        path: "/rest/v1/rpc/request_post_retry",
        body: { p_post_id: POST, p_user_id: OWNER, p_account_ids: [ACCOUNT] },
      }], label);
      assertEquals(kicks, [], label);
      assertEquals(logs.length, 1, label);
      assertEquals(logs[0].message, "enqueue_failed", label);
    });
  }
});

Deno.test("S12: kick throwing lock-shaped error after acceptance keeps 202 and never repeats admission", async () => {
  let rpcCalls = 0;
  let kickAttempts = 0;
  const f = fixture({
    requestPostRetry: () => {
      rpcCalls++;
      return Promise.resolve({ status: "accepted", requested_at: STAMP, account_ids: [ACCOUNT], platforms: ["tiktok"] });
    },
    kick: () => {
      kickAttempts++;
      return Promise.reject(LOCK_ERROR);
    },
  });
  const response = await run(f.deps, {
    callerId: OWNER,
    body: { post_id: POST, mode: "retry", account_ids: [ACCOUNT] },
  });
  assertEquals(response, { status: 202, body: { accepted: true, post_id: POST, status: "processing" } });
  assertEquals(rpcCalls, 1);
  assertEquals(kickAttempts, 1);
  assertEquals(f.logs.length, 1);
  assertEquals(f.logs[0].message, "publish_kick_failed");
});
