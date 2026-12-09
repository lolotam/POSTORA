// The create route and the refusals of section 4.9.
//
// The database is the authority on the quota: it refuses the insert and says
// why. The route reads that refusal, answers it with the status and the code
// of the refusal, carries the quota object to the caller, and writes the one
// durable row the refusal leaves behind.
//
// Before this file the route answered the refusal and wrote NO row: the
// transaction that raised it had rolled back, so a refusal nobody watched left
// no trace at all (project rule: every early return that refuses work writes a
// log row).
import { assertEquals } from "jsr:@std/assert@1";
import { handleCreatePost } from "./index.ts";

const ORIGIN = "https://postora-fixture.invalid";
const OWNER = "c1000000-0000-4000-8000-000000000001";
const ACCOUNT = "c2000000-0000-4000-8000-000000000001";
const POST = "c3000000-0000-4000-8000-000000000001";

interface QuotaError {
  message: string;
  code: string;
  details: string;
}

// The quota object of section 4.9, as the database sends it in the DETAIL of
// the refusal.
function quotaDetails(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    allowed: false,
    mode: "reservation",
    scope: "daily",
    unlimited: false,
    plan_slug: "pro",
    plan_name: "Pro",
    limit_source: "plan",
    timezone: "Asia/Kuwait",
    timezone_source: "profile",
    requested: 1,
    daily: { limit: 30, used: 30, day: "2026-12-04", resets_at: "2026-12-04T21:00:00Z" },
    monthly: { limit: 900, used: 412, month: "2026-12", resets_at: "2026-12-31T21:00:00Z" },
    tiktok: [],
    ...overrides,
  });
}

function quotaError(code: string, message: string, details: string): QuotaError {
  return { message: `${code}: ${message}`, code: "P0001", details };
}

/**
 * The fixture of the route.
 *
 * The shape of the fake client is INFERRED from the object the fixture
 * builds, not declared as `any`: the route reads it, and a type that says
 * nothing would hide a field the route expects.
 */
function fixture(options: { insertError?: QuotaError | null } = {}) {
  const refusals: Array<Record<string, unknown>> = [];
  const insertedPosts: Array<Record<string, unknown>> = [];

  const account = {
    id: ACCOUNT,
    platform: "facebook",
    platform_user_id: "pg-1",
    platform_username: "brand",
    avatar_url: null,
    access_token: "fixture-access",
    account_metadata: {},
    auth_provider: null,
    connection_id: null,
    workspace_id: null,
  };

  const supabase = {
    from(table: string) {
      if (table === "system_logs") {
        return {
          insert: (row: Record<string, unknown>) => {
            refusals.push(row);
            return Promise.resolve({ error: null });
          },
        };
      }
      if (table === "social_accounts") {
        const chain = {
          select: () => chain,
          eq: () => chain,
          ilike: () => chain,
          in: () => Promise.resolve({ data: [account], error: null }),
          then: (resolve: (value: unknown) => unknown) =>
            Promise.resolve({ data: [account], error: null }).then(resolve),
        };
        return chain;
      }
      if (table === "posts") {
        return {
          insert: (row: Record<string, unknown>) => {
            insertedPosts.push(row);
            const failure = options.insertError ?? null;
            return {
              select: () => ({
                single: () => Promise.resolve({
                  data: failure ? null : { ...row, id: POST },
                  error: failure,
                }),
              }),
            };
          },
        };
      }
      if (table === "platform_posts") {
        const chain = {
          select: () => chain,
          eq: () => chain,
          then: (resolve: (value: unknown) => unknown) =>
            Promise.resolve({ data: [], error: null }).then(resolve),
        };
        return chain;
      }
      throw new Error(`Unexpected table ${table}`);
    },
    rpc: () => Promise.resolve({ data: null, error: null }),
  };

  return { supabase, refusals, insertedPosts };
}

function postRequest(body: Record<string, unknown>): Request {
  return new Request(`${ORIGIN}/functions/v1/n8n-api/api/v1/post`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function createBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    platforms: ["facebook"],
    account_ids: [ACCOUNT],
    caption: "a post",
    ...overrides,
  };
}

// The daily limit and the monthly limit are one fact to the caller: the post
// may not be created. The window the database refused on is named by the code
// of the contract, so the caller can tell them apart.
for (const window of [
  { code: "POST_QUOTA_DAILY_EXCEEDED", scope: "daily" },
  { code: "POST_QUOTA_MONTHLY_EXCEEDED", scope: "monthly" },
]) {
  Deno.test(`a create the ${window.scope} quota refuses is a 429 that carries the quota`, async () => {
    const { supabase, refusals, insertedPosts } = fixture({
      insertError: quotaError(
        window.code,
        `The ${window.scope} limit of the plan was reached.`,
        quotaDetails({ scope: window.scope }),
      ),
    });
    const res = await handleCreatePost(postRequest({}), supabase, OWNER, createBody(), "UTC");
    assertEquals(res.status, 429);
    const body = await res.json();
    // The route-level code names the refusal to the caller, and the contract
    // code that came from the database travels with it.
    assertEquals(body.error_code, "POST_QUOTA_EXCEEDED");
    assertEquals(body.code, window.code);
    // The quota travels with the refusal, so the caller can show the customer
    // the limit that was reached.
    assertEquals(body.quota.daily.limit, 30);
    assertEquals(body.quota.daily.used, 30);
    // The refusal leaves a durable row behind: the transaction that raised it
    // rolled back, so without this row the refusal would leave no trace at all.
    assertEquals(refusals.length, 1);
    const metadata = refusals[0].metadata as { route: string; code: string; status: number };
    assertEquals(metadata.route, "/api/v1/post");
    assertEquals(metadata.code, "POST_QUOTA_EXCEEDED");
    assertEquals(metadata.status, 429);
    // The post itself was never written: the database refused the insert.
    assertEquals(insertedPosts.length, 1);
  });
}

Deno.test("a create the TikTok daily cap refuses keeps its own code", async () => {
  const { supabase, refusals } = fixture({
    insertError: quotaError(
      "TIKTOK_DAILY_CAP_EXCEEDED",
      "The TikTok daily limit of one of the accounts is full for that day.",
      quotaDetails({ scope: "tiktok_daily", account_handle: "mybrand", limit: 10, used: 10 }),
    ),
  });
  const res = await handleCreatePost(postRequest({}), supabase, OWNER, createBody(), "UTC");
  assertEquals(res.status, 429);
  const body = await res.json();
  assertEquals(body.error_code, "TIKTOK_DAILY_CAP_EXCEEDED");
  assertEquals(body.code, "TIKTOK_DAILY_CAP_EXCEEDED");
  assertEquals(body.quota.account_handle, "mybrand");
  assertEquals(refusals.length, 1);
});

Deno.test("a create of a post that may no longer change state is a 409, not a quota refusal", async () => {
  const { supabase, refusals } = fixture({
    insertError: quotaError(
      "POST_TRANSITION_NOT_ALLOWED",
      "The post may not change state.",
      quotaDetails({ scope: null }),
    ),
  });
  const res = await handleCreatePost(postRequest({}), supabase, OWNER, createBody(), "UTC");
  // A post that may no longer change is not a limit that was reached: it is a
  // conflict with the state of the post.
  assertEquals(res.status, 409);
  const body = await res.json();
  assertEquals(body.error_code, "POST_TRANSITION_NOT_ALLOWED");
  assertEquals(refusals.length, 1);
  assertEquals((refusals[0].metadata as { code: string }).code, "POST_TRANSITION_NOT_ALLOWED");
});

Deno.test("a create with a scheduled time is stamped with no publish request", async () => {
  const { supabase, insertedPosts } = fixture();
  const res = await handleCreatePost(
    postRequest({}),
    supabase,
    OWNER,
    createBody({ scheduled_at: "2099-01-01T12:00:00Z" }),
    "UTC",
  );
  assertEquals(res.status, 201);
  // A post with a time waits for it: the stamp of an immediate attempt is
  // not written, because the attempt is the worker's and not this call's.
  assertEquals(insertedPosts[0].publish_requested_at, null);
  assertEquals(insertedPosts[0].status, "scheduled");
});

Deno.test("a create without a time is stamped with the instant the request was accepted", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    )) as typeof fetch;
  try {
    const { supabase, insertedPosts } = fixture();
    const before = Date.now();
    const res = await handleCreatePost(postRequest({}), supabase, OWNER, createBody(), "UTC");
    const after = Date.now();
    assertEquals(res.status, 201);
    const stamp = insertedPosts[0].publish_requested_at as string;
    // The stamp is the identity of the attempt: process-post publishes only
    // if the row still carries it.
    assertEquals(typeof stamp, "string");
    const instant = Date.parse(stamp);
    assertEquals(instant >= before && instant <= after, true);
    assertEquals(insertedPosts[0].status, "pending");
  } finally {
    globalThis.fetch = previousFetch;
  }
});
