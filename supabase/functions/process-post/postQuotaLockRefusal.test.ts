import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { type PostActionDeps, retryFailedPost } from "../n8n-api/postActions.ts";

const ORIGIN = "https://publishing-fixture.invalid";
const OWNER = "e1000000-0000-4000-8000-000000000001";
const ACCOUNT = "e2000000-0000-4000-8000-000000000001";
const POST = "e3000000-0000-4000-8000-000000000001";
const CLAIM_ONE = "e4000000-0000-4000-8000-000000000001";
const CLAIM_TWO = "e4000000-0000-4000-8000-000000000002";
const SERVICE = "fixture-service";
const CLAIM_RPC = "mcp_claim_post_action";
const RELEASE_RPC = "mcp_release_post_action";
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

type Handler = (request: Request) => Response | Promise<Response>;
type Row = {
  id: string;
  post_id: string;
  social_account_id: string;
  platform: string;
  status: string;
  platform_post_id: string | null;
  platform_post_url: string | null;
  response_data: Record<string, unknown>;
};

function makeFakeActionDb(claimId: string) {
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const deleteCalls: string[] = [];
  const failedRow = {
    id: "row-failed-1",
    post_id: POST,
    social_account_id: ACCOUNT,
    platform: "instagram",
    status: "failed",
    error_message: "temporary failure",
    platform_post_id: null,
    platform_post_url: null,
    posted_at: null,
    created_at: "2026-12-23T11:00:00.000Z",
    response_data: {},
  };
  const supabase = {
    rpc: (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      if (name === CLAIM_RPC) {
        return Promise.resolve({ data: { outcome: "claimed", claim_id: claimId }, error: null });
      }
      if (name === RELEASE_RPC) {
        return Promise.resolve({ data: true, error: null });
      }
      throw new Error(`Unexpected action RPC: ${name}`);
    },
    from: (table: string) => {
      let op = "select";
      const chain = {
        select: () => chain,
        insert: () => {
          op = "insert";
          return chain;
        },
        update: () => {
          op = "update";
          return chain;
        },
        delete: () => {
          op = "delete";
          return chain;
        },
        eq: () => chain,
        in: () => chain,
        neq: () => chain,
        order: () => chain,
        limit: () => chain,
        maybeSingle: () => Promise.resolve({ data: null, error: null }),
        then: (onfulfilled?: (value: unknown) => unknown) => {
          if (table === "platform_posts" && op === "select") {
            return Promise.resolve({ data: [failedRow], error: null }).then(onfulfilled);
          }
          if (table === "platform_posts" && op === "delete") {
            deleteCalls.push(table);
            return Promise.resolve({ data: [], error: null }).then(onfulfilled);
          }
          if (table === "system_logs" && op === "insert") {
            return Promise.resolve({ data: null, error: null }).then(onfulfilled);
          }
          throw new Error(`Unexpected action DB query: ${op} ${table}`);
        },
      };
      return chain;
    },
  };
  return { supabase, rpcCalls, deleteCalls };
}

Deno.test("process-post action claim retryable post quota lock refusal (#760)", async (test) => {
  const previousFetch = globalThis.fetch;
  const previousServe = Deno.serve;
  const environment = new Map(
    ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY", "PUBLIC_API_ORIGIN"].map((key) => [
      key,
      Deno.env.get(key),
    ]),
  );
  Deno.env.set("SUPABASE_URL", ORIGIN);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE);
  Deno.env.set("SUPABASE_ANON_KEY", "fixture-anon");
  Deno.env.set("PUBLIC_API_ORIGIN", ORIGIN);

  let handler: Handler | undefined;
  let post: Record<string, unknown>;
  let rows: Row[];
  let logs: Record<string, unknown>[];
  let writes: string[];
  let claimCalls: Record<string, unknown>[];
  let providerCalls: string[];
  let containers: Map<string, Record<string, unknown>>;
  let failLogWrite: boolean;
  let nextActionReply: () => Response | Promise<Response>;

  function reset() {
    post = {
      id: POST,
      user_id: OWNER,
      caption: "Retry caption",
      status: "failed",
      platforms: ["instagram"],
      created_at: "2026-12-23T10:00:00.000Z",
      media_file_ids: ["media-0"],
      action_claim_id: CLAIM_ONE,
      action_claimed_at: "2026-12-23T11:55:00.000Z",
      metadata: {
        instagram_post_type: "feed",
        selected_account_ids: [ACCOUNT],
      },
    };
    rows = [{
      id: "row-failed-1",
      post_id: POST,
      social_account_id: ACCOUNT,
      platform: "instagram",
      status: "failed",
      platform_post_id: null,
      platform_post_url: null,
      response_data: { error: "temporary" },
    }];
    logs = [];
    writes = [];
    claimCalls = [];
    providerCalls = [];
    containers = new Map();
    failLogWrite = false;
    nextActionReply = () => Response.json(LOCK_ERROR, { status: 409 });
  }

  reset();

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (["graph.facebook.com", "graph.instagram.com"].includes(url.hostname)) {
      providerCalls.push(`${request.method} ${url.pathname}`);
      const body = request.method === "POST" ? await request.json() as Record<string, unknown> : {};
      if (url.pathname.endsWith("/media") && request.method === "POST") {
        const id = `container-${containers.size + 1}`;
        containers.set(id, body);
        return Response.json({ id });
      }
      if (url.pathname.endsWith("/media_publish")) {
        assert(containers.has(String(body.creation_id)), "Only a created fixture container may publish");
        return Response.json({ id: "feed-1" });
      }
      if (url.searchParams.get("fields")?.includes("status_code")) return Response.json({ status_code: "FINISHED" });
      if (url.searchParams.get("fields")?.includes("permalink")) {
        return Response.json({ permalink: "https://www.instagram.com/p/fixture/", shortcode: "fixture" });
      }
      throw new Error(`Unexpected provider call: ${request.method} ${url.pathname}`);
    }
    assertEquals(url.origin, ORIGIN, "Production and unregistered origins are refused");
    const table = url.pathname.replace("/rest/v1/", "");
    if (table === "rpc/claim_post_action_processing") {
      const payload = await request.json() as Record<string, unknown>;
      claimCalls.push(payload);
      return await nextActionReply();
    }
    if (table === "posts") {
      if (request.method === "PATCH") {
        writes.push("PATCH posts");
        Object.assign(post, await request.json());
        return Response.json([{ id: POST }]);
      }
      return Response.json(url.searchParams.get("select")?.includes("platform_posts") ? { ...post, platform_posts: rows } : post);
    }
    if (table === "media_files") {
      return Response.json([{
        id: "media-0",
        user_id: OWNER,
        file_path: "https://media-fixture.invalid/media-0.jpg",
        file_type: "image",
        storage_bucket: "openinary",
        mime_type: "image/jpeg",
      }]);
    }
    if (table === "media_file_providers") return Response.json([]);
    if (table === "app_settings") {
      return Response.json(
        url.searchParams.get("key") === "eq.cdn_storage"
          ? { value: { read_preference: "openinary", openinary: { serverUrl: "https://media-fixture.invalid" } } }
          : null,
      );
    }
    if (table === "social_accounts") {
      return Response.json([{
        id: ACCOUNT,
        user_id: OWNER,
        platform: "instagram",
        platform_user_id: "992001",
        platform_username: "fixture",
        access_token: "fixture-provider",
        is_active: true,
        auth_provider: "native",
        account_metadata: {},
      }]);
    }
    if (table === "rpc/enroll_post_notification_recovery") {
      writes.push("RPC enroll_post_notification_recovery");
      const payload = await request.json() as Record<string, unknown>;
      assertEquals(payload.p_post_id, POST);
      assertEquals(payload.p_expected_processing_started_at, "2026-12-23T12:00:00.123456+00:00");
      assertEquals(payload.p_target_account_ids, [ACCOUNT]);
      return Response.json({
        enrolled: true,
        candidate_id: "c1000000-0000-4000-8000-000000000041",
        requires_image_fanout_closure: false,
      });
    }
    if (table === "rpc/close_post_fanout") {
      writes.push("RPC close_post_fanout");
      const payload = await request.json() as Record<string, unknown>;
      assertEquals(payload.p_post_id, POST);
      assertEquals(payload.p_expected_processing_started_at, "2026-12-23T12:00:00.123456+00:00");
      const exactIds = [...(payload.p_exact_platform_post_ids as string[] ?? [])];
      const scoped = rows.filter((r) => exactIds.includes(r.id));
      const finalStatus = scoped.some((r) => r.status === "success") ? "completed" : "failed";
      post.status = finalStatus;
      return Response.json({
        closed: true,
        ready: true,
        status: finalStatus,
        authorized_platform_post_ids: exactIds,
      });
    }
    if (table === "rpc/partner_settle_platform_post") {
      writes.push("RPC partner_settle_platform_post");
      const body = await request.json() as Record<string, unknown>;
      const row: Row = {
        id: `row-${rows.length + 1}`,
        post_id: POST,
        social_account_id: ACCOUNT,
        platform: "instagram",
        status: String(body.p_status),
        platform_post_id: String(body.p_provider_post_id),
        platform_post_url: String(body.p_provider_post_url),
        response_data: body.p_response_data as Record<string, unknown>,
      };
      rows.push(row);
      return Response.json({ platform_post_id: row.id, recorded: true });
    }
    if (table === "platform_posts") {
      if (request.method === "PATCH") {
        writes.push("PATCH platform_posts");
        return Response.json([]);
      }
      if (request.method === "DELETE") {
        writes.push("DELETE platform_posts");
        return Response.json([]);
      }
      return Response.json(rows);
    }
    if (table === "system_logs") {
      logs.push(await request.json() as Record<string, unknown>);
      if (failLogWrite) return Response.json({ message: "log sink down" }, { status: 500 });
      return new Response(null, { status: 201 });
    }
    if (table === "profiles") return Response.json({ id: OWNER, preferred_timezone: "UTC" });
    if (["user_rate_limits", "user_subscriptions", "tier_rate_limits", "rate_limit_settings"].includes(table)) {
      return Response.json([]);
    }
    if (table === "api_logs") {
      return request.method === "HEAD"
        ? new Response(null, { headers: { "content-range": "*/0" } })
        : new Response(null, { status: 201 });
    }
    throw new Error(`Unexpected persistence boundary: ${request.method} ${url.pathname}`);
  };

  try {
    Deno.serve = ((registered: Handler) => {
      handler = registered;
      return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
    }) as typeof Deno.serve;
    await import("./index.ts");
    Deno.serve = previousServe;
    assert(handler);

    const invoke = (actionClaimId: string) =>
      handler!(new Request(`${ORIGIN}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE}` },
        body: JSON.stringify({
          post_id: POST,
          platforms: ["instagram"],
          account_ids: [ACCOUNT],
          action_claim_id: actionClaimId,
        }),
      }));

    await test.step("S3: Lock returns Conflict with zero dispatch, then a fresh leased claim publishes once and settles 200", async () => {
      reset();
      const first = await invoke(CLAIM_ONE);
      assertEquals(first.status, 409);
      assertEquals(await first.json(), LOCK_CONFLICT);
      assertEquals(claimCalls.length, 1);
      assertEquals(providerCalls, []);
      assertEquals(writes, []);
      assertEquals(post.status, "failed");
      assertEquals(rows.length, 1);
      assertEquals(logs.length, 1);
      const logMeta = logs[0].metadata as Record<string, unknown>;
      assertEquals(logs[0].source, "process-post");
      assertEquals(logs[0].level, "warn");
      assertEquals(logs[0].user_id, OWNER);
      assertEquals(logMeta.event, "action_processing_claim_refused");
      assertEquals(logMeta.reason, "post_quota_lock_unavailable");
      assertEquals(logMeta.post_id, POST);
      assertEquals(logMeta.code, "POST_QUOTA_LOCK_UNAVAILABLE");

      // Fresh lease and valid claimed snapshot
      post.action_claim_id = CLAIM_TWO;
      nextActionReply = () => {
        post.status = "processing";
        return Response.json({
          status: "claimed",
          processing_started_at: "2026-12-23T12:00:00.123456+00:00",
          account_ids: [ACCOUNT],
          user_id: OWNER,
          platforms: ["instagram"],
          metadata: post.metadata,
          scheduled_at: null,
          publish_requested_at: null,
          retry_request_at: null,
          reservation_at: null,
          tiktok_reserved_account_ids: null,
          tiktok_allowlist_enforced: false,
        });
      };
      const second = await invoke(CLAIM_TWO);
      assertEquals(second.status, 200);
      assertEquals(claimCalls.length, 2);
      assertEquals(claimCalls[1].p_action_claim_id, CLAIM_TWO);
      assertEquals(providerCalls.filter((c) => c.endsWith("/media_publish")).length, 1);
      assertEquals(post.status, "completed");
    });

    await test.step("#795: lock diagnostic identifies admission contention without naming the blocking row", async () => {
      reset();
      await invoke(CLAIM_ONE);
      assertEquals(logs.length, 1);
      const message = String(logs[0].message);
      assert(/\badmission\b/i.test(message), message);
      assert(/\b(lock\w*|contention)\b/i.test(message), message);
      assert(!/\b(quota\s+row|profile\s+row|user_quotas|profiles)\b/i.test(message), message);
    });

    await test.step("S3/log failure: a failed system_logs insert does not change the Conflict response", async () => {
      reset();
      failLogWrite = true;
      const response = await invoke(CLAIM_ONE);
      assertEquals(response.status, 409);
      assertEquals(await response.json(), LOCK_CONFLICT);
      assertEquals(claimCalls.length, 1);
      assertEquals(logs.length, 1);
      assertEquals(providerCalls, []);
      assertEquals(writes, []);
    });

    await test.step("S5: two locked action retries feed through retryFailedPost, release exact leases, and never return results_pending", async () => {
      reset();
      for (const claimId of [CLAIM_ONE, CLAIM_TWO]) {
        post.action_claim_id = claimId;
        const reply = claimId === CLAIM_TWO ? LOCK_ERROR_TOKEN_ONLY : LOCK_ERROR;
        nextActionReply = () => Response.json(reply, { status: 409 });
        const db = makeFakeActionDb(claimId);
        const deps: PostActionDeps = {
          supabase: db.supabase,
          fetcher: async (input, init) => await handler!(new Request(input, init)),
          now: () => new Date("2026-12-23T12:00:00.000Z"),
          supabaseUrl: ORIGIN,
          serviceRoleKey: SERVICE,
        };
        const result = await retryFailedPost(deps, OWNER, { post_id: POST });
        assertEquals(result.status, 409);
        assertEquals(result.body, {
          success: false,
          error: {
            code: "POST_QUOTA_LOCK_UNAVAILABLE",
            message: "This retry was not accepted. Please try again shortly.",
            details: { retryable: true },
          },
        });
        assertEquals(result.body.status, undefined);
        assertEquals(db.deleteCalls, []);
        assertEquals(db.rpcCalls.filter((c) => c.name === RELEASE_RPC), [{
          name: RELEASE_RPC,
          args: { p_user_id: OWNER, p_post_id: POST, p_claim_id: claimId },
        }]);
      }
      assertEquals(claimCalls.length, 2);
      assertEquals(logs.length, 2);
      assertEquals(logs.every((l) => (l.metadata as Record<string, unknown>).reason === "post_quota_lock_unavailable"), true);
      assertEquals(providerCalls, []);
      assertEquals(writes, []);
    });

    await test.step("S7: RPC error and rejected RPC promise return generic 500 and retryFailedPost keeps lease with 202 results_pending", async () => {
      for (const mode of ["error_reply", "rejected_promise"] as const) {
        reset();
        nextActionReply = mode === "error_reply"
          ? () => Response.json({ message: "connection reset" }, { status: 500 })
          : () => Promise.reject(new Error("connection reset"));
        const db = makeFakeActionDb(CLAIM_ONE);
        const deps: PostActionDeps = {
          supabase: db.supabase,
          fetcher: async (input, init) => await handler!(new Request(input, init)),
          now: () => new Date("2026-12-23T12:00:00.000Z"),
          supabaseUrl: ORIGIN,
          serviceRoleKey: SERVICE,
        };
        const result = await retryFailedPost(deps, OWNER, { post_id: POST });
        assertEquals(result.status, 202, mode);
        assertEquals(result.body.status, "results_pending", mode);
        assertEquals(db.deleteCalls, [], mode);
        assertEquals(db.rpcCalls.filter((c) => c.name === RELEASE_RPC), [], mode);
        assertEquals(claimCalls.length, 1, mode);
        assertEquals(logs.length, 1, mode);
        assertEquals((logs[0].metadata as Record<string, unknown>).event, "action_processing_claim_unavailable", mode);
        assertEquals(providerCalls, [], mode);
        assertEquals(writes, [], mode);
      }
    });

    await test.step("S9: full TikTok cap returns 429 TIKTOK_DAILY_CAP_EXCEEDED with parsed quota and logs quota refusal", async () => {
      reset();
      const quota = {
        allowed: false,
        scope: "tiktok_daily",
        account_handle: "mybrand",
        limit: 10,
        used: 10,
        day: "2026-12-04",
        tiktok: [],
      };
      nextActionReply = () => Response.json({ status: "refused", reason: "tiktok_daily_cap", quota });
      const response = await invoke(CLAIM_ONE);
      assertEquals(response.status, 429);
      const body = await response.json() as Record<string, unknown>;
      assertEquals(body.code, "TIKTOK_DAILY_CAP_EXCEEDED");
      assertEquals((body.quota as { account_handle?: string })?.account_handle, "mybrand");
      assertEquals(logs.length, 1);
      assertEquals((logs[0].metadata as Record<string, unknown>).event, "action_processing_claim_quota_refused");
      assertEquals(providerCalls, []);
      assertEquals(writes, []);
    });

    await test.step("S10: non-lock errors return generic 500 without transient lock fields", async () => {
      for (const [label, fault] of NON_LOCK_FAULTS) {
        reset();
        nextActionReply = () => Response.json(fault, { status: 409 });
        const response = await invoke(CLAIM_ONE);
        assertEquals(response.status, 500, label);
        const body = await response.json() as Record<string, unknown>;
        assertEquals(body.code, undefined, label);
        assertEquals(body.retryable, undefined, label);
        assertEquals(logs.length, 1, label);
        assertEquals((logs[0].metadata as Record<string, unknown>).event, "action_processing_claim_unavailable", label);
        assertEquals(providerCalls, [], label);
        assertEquals(writes, [], label);
      }
    });

    await test.step("S11: after Lock Conflict, claim_not_live and targets_not_admissible remain ordinary 409 refusals", async () => {
      reset();
      const first = await invoke(CLAIM_ONE);
      assertEquals(first.status, 409);
      assertEquals(await first.json(), LOCK_CONFLICT);

      nextActionReply = () => Response.json({ status: "refused", reason: "claim_not_live" });
      const expired = await invoke(CLAIM_TWO);
      assertEquals(expired.status, 409);
      const expiredBody = await expired.json() as Record<string, unknown>;
      assertEquals(expiredBody.code, undefined);
      assertEquals(expiredBody.retryable, undefined);

      nextActionReply = () =>
        Response.json({
          status: "refused",
          reason: "targets_not_admissible",
          blocked: [{ account_id: ACCOUNT, reason: "publish_outcome_protected" }],
        });
      const blocked = await invoke(CLAIM_TWO);
      assertEquals(blocked.status, 409);
      const blockedBody = await blocked.json() as Record<string, unknown>;
      assertEquals(blockedBody.code, undefined);
      assertEquals(blockedBody.retryable, undefined);

      assertEquals(claimCalls.length, 3);
      assertEquals(logs.length, 3);
      assertEquals((logs[1].metadata as Record<string, unknown>).event, "action_processing_claim_refused");
      assertEquals((logs[2].metadata as Record<string, unknown>).event, "action_processing_claim_refused");
      assertEquals(providerCalls, []);
      assertEquals(writes, []);
    });
  } finally {
    globalThis.fetch = previousFetch;
    Deno.serve = previousServe;
    for (const [key, value] of environment) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
});
