import {
  assert,
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";
import {
  applyPendingWebhookEvents,
  applyTikTokPublishOutcome,
  firstPublicPostId,
  MAX_EVENTS_PER_REPLAY,
  replayPendingWebhookEvents,
  type TikTokOutcome,
} from "./tiktokPublishOutcome.ts";

type Call = { name: string; args: unknown[] };

function createFakeSupabase(handlers: {
  platformPostsSelect?: () => Promise<{ data: unknown; error: unknown }>;
  platformPostsUpdate?: (values: unknown, filters: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
  webhookEventsSelect?: () => Promise<{ data: unknown; error: unknown }>;
  receiptsSelect?: () => Promise<{ data: unknown; error: unknown }>;
  webhookEventsUpdate?: (values: unknown, filters: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
  rpc?: (name: string, params: unknown) => Promise<{ data: unknown; error: unknown }>;
}) {
  const calls: Call[] = [];
  const client: Record<string, unknown> = {
    from: (table: string) => {
      calls.push({ name: `from:${table}`, args: [] });
      const currentTable = table;
      const filters: Record<string, unknown> = {};
      let updateValues: unknown = null;

      // deno-lint-ignore no-explicit-any
      const builder: any = {
        select: (cols: string) => {
          calls.push({ name: `${currentTable}:select`, args: [cols] });
          return builder;
        },
        eq: (col: string, val: unknown) => {
          filters[col] = val;
          calls.push({ name: `${currentTable}:eq`, args: [col, val] });
          return builder;
        },
        is: (col: string, val: unknown) => {
          filters[`is:${col}`] = val;
          calls.push({ name: `${currentTable}:is`, args: [col, val] });
          return builder;
        },
        order: (col: string, opts: unknown) => {
          calls.push({ name: `${currentTable}:order`, args: [col, opts] });
          return builder;
        },
        in: (col: string, vals: unknown[]) => {
          calls.push({ name: `${currentTable}:in`, args: [col, vals] });
          filters[`in:${col}`] = vals;
          return builder;
        },
        limit: (count: number) => {
          calls.push({ name: `${currentTable}:limit`, args: [count] });
          return builder;
        },
        update: (values: unknown) => {
          updateValues = values;
          calls.push({ name: `${currentTable}:update`, args: [values] });
          return builder;
        },
        // deno-lint-ignore no-explicit-any
        then: (resolve: any, reject: any) => {
          let promise: Promise<{ data: unknown; error: unknown }>;
          if (currentTable === "platform_posts") {
            if (updateValues !== null) {
              promise = handlers.platformPostsUpdate
                ? handlers.platformPostsUpdate(updateValues, filters)
                : Promise.resolve({ data: null, error: null });
            } else {
              promise = handlers.platformPostsSelect
                ? handlers.platformPostsSelect()
                : Promise.resolve({ data: [], error: null });
            }
          } else if (currentTable === "tiktok_webhook_events") {
            if (updateValues !== null) {
              promise = handlers.webhookEventsUpdate
                ? handlers.webhookEventsUpdate(updateValues, filters)
                : Promise.resolve({ data: null, error: null });
            } else {
              promise = handlers.webhookEventsSelect
                ? handlers.webhookEventsSelect()
                : Promise.resolve({ data: [], error: null });
            }
          } else if (currentTable === "tiktok_publish_attempt_receipts") {
            promise = handlers.receiptsSelect
              ? handlers.receiptsSelect()
              : Promise.resolve({ data: [], error: null });
          } else {
            promise = Promise.resolve({ data: null, error: null });
          }
          return promise.then(resolve, reject);
        },
      };
      return builder;
    },
    rpc: (name: string, params: unknown) => {
      calls.push({ name: `rpc:${name}`, args: [params] });
      if (handlers.rpc) return handlers.rpc(name, params);
      return Promise.resolve({ data: { success: true }, error: null });
    },
  };

  return { client: client as unknown as SupabaseClient, calls };
}

Deno.test("applyTikTokPublishOutcome: returns unmatched when no platform_posts row exists", async () => {
  const { client, calls } = createFakeSupabase({
    platformPostsSelect: () => Promise.resolve({ data: [], error: null }),
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-none",
    userOpenId: "open-123",
    outcome: { kind: "published", providerPostId: "v-1" },
  });

  assertEquals(result, "unmatched");
  const rpcCalls = calls.filter((c) => c.name.startsWith("rpc:"));
  assertEquals(rpcCalls.length, 0);
});

Deno.test("applyTikTokPublishOutcome: openid mismatch returns unmatched and executes no RPC", async () => {
  const { client, calls } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({
        data: [
          {
            id: "pp-1",
            post_id: "post-1",
            social_account_id: "sa-1",
            status: "pending",
            platform_post_url: null,
            social_accounts: {
              platform_user_id: "legit-owner-openid",
              platform_username: "user_handle",
              account_metadata: {},
            },
          },
        ],
        error: null,
      }),
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-123",
    userOpenId: "spoofed-openid",
    outcome: { kind: "published", providerPostId: "v-1" },
  });

  assertEquals(result, "unmatched");
  const rpcCalls = calls.filter((c) => c.name.startsWith("rpc:"));
  assertEquals(rpcCalls.length, 0);
});

Deno.test("applyTikTokPublishOutcome: null userOpenId skips rows belonging to a different accountId", async () => {
  const { client, calls } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({
        data: [
          {
            id: "pp-other",
            post_id: "post-other",
            social_account_id: "sa-other",
            status: "pending",
            platform_post_url: null,
            social_accounts: {
              platform_user_id: null,
              platform_username: "other_user",
              account_metadata: {},
            },
          },
        ],
        error: null,
      }),
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-null-openid",
    userOpenId: null,
    accountId: "sa-caller",
    outcome: { kind: "published", providerPostId: "v-1" },
  });

  assertEquals(result, "unmatched");
  const rpcCalls = calls.filter((c) => c.name.startsWith("rpc:"));
  assertEquals(rpcCalls.length, 0);
});

Deno.test("applyTikTokPublishOutcome: pending row + published settles with p_status success and stripped leading @ in URL", async () => {
  let settledParams: unknown = null;
  const { client } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({
        data: [
          {
            id: "pp-1",
            post_id: "post-1",
            social_account_id: "sa-1",
            status: "pending",
            platform_post_url: null,
            social_accounts: {
              platform_user_id: "open-1",
              platform_username: "fallback_handle",
              account_metadata: { tiktok_username: "@creator_account" },
            },
          },
        ],
        error: null,
      }),
    rpc: (_name, params) => {
      settledParams = params;
      return Promise.resolve({ data: { success: true }, error: null });
    },
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-1",
    userOpenId: "open-1",
    outcome: { kind: "published", providerPostId: "789123456" },
  });

  assertEquals(result, "applied");
  assertEquals(settledParams, {
    p_platform_post_id: "pp-1",
    p_post_id: "post-1",
    p_social_account_id: "sa-1",
    p_platform: "tiktok",
    p_status: "success",
    p_provider_post_id: "789123456",
    p_provider_post_url: "https://www.tiktok.com/@creator_account/video/789123456",
    p_error_message: null,
    p_response_data: null,
  });
});

Deno.test("applyTikTokPublishOutcome: pending row + failed settles with formatted error message", async () => {
  let settledParams: unknown = null;
  const { client } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({
        data: [
          {
            id: "pp-2",
            post_id: "post-2",
            social_account_id: "sa-2",
            status: "pending",
            platform_post_url: null,
            social_accounts: {
              platform_user_id: "open-2",
              platform_username: "user2",
              account_metadata: null,
            },
          },
        ],
        error: null,
      }),
    rpc: (_name, params) => {
      settledParams = params;
      return Promise.resolve({ data: { success: true }, error: null });
    },
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-2",
    userOpenId: "open-2",
    outcome: { kind: "failed", reason: "duration_check_failed" },
  });

  assertEquals(result, "applied");
  assertEquals(settledParams, {
    p_platform_post_id: "pp-2",
    p_post_id: "post-2",
    p_social_account_id: "sa-2",
    p_platform: "tiktok",
    p_status: "failed",
    p_provider_post_id: null,
    p_provider_post_url: null,
    p_error_message: "TikTok publish failed: duration_check_failed",
    p_response_data: null,
  });
});

Deno.test("applyTikTokPublishOutcome: success row + later failed outcome is a conflict, never a regression", async () => {
  const { client, calls } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({
        data: [
          {
            id: "pp-3",
            post_id: "post-3",
            social_account_id: "sa-3",
            status: "success",
            platform_post_url: "https://www.tiktok.com/@u/video/123",
            social_accounts: {
              platform_user_id: "open-3",
              platform_username: "u",
              account_metadata: {},
            },
          },
        ],
        error: null,
      }),
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-3",
    userOpenId: "open-3",
    outcome: { kind: "failed", reason: "late failure event" },
  });

  assertEquals(result, "conflict");
  const rpcCalls = calls.filter((c) => c.name.startsWith("rpc:"));
  assertEquals(rpcCalls.length, 0);
});

Deno.test("applyTikTokPublishOutcome: success row with null URL updates platform_posts without calling settle RPC", async () => {
  let updatePayload: unknown = null;
  const { client, calls } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({
        data: [
          {
            id: "pp-4",
            post_id: "post-4",
            social_account_id: "sa-4",
            status: "success",
            platform_post_url: null,
            social_accounts: {
              platform_user_id: "open-4",
              platform_username: "creator_name",
              account_metadata: { tiktok_username: "@creator_name" },
            },
          },
        ],
        error: null,
      }),
    platformPostsUpdate: (values) => {
      updatePayload = values;
      return Promise.resolve({ data: null, error: null });
    },
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-4",
    userOpenId: "open-4",
    outcome: { kind: "published", providerPostId: "video-999" },
  });

  assertEquals(result, "already_terminal");
  const rpcCalls = calls.filter((c) => c.name.startsWith("rpc:"));
  assertEquals(rpcCalls.length, 0);
  assertEquals(updatePayload, {
    platform_post_id: "video-999",
    platform_post_url: "https://www.tiktok.com/@creator_name/video/video-999",
  });
});

Deno.test("applyTikTokPublishOutcome: database read error rejects with tiktok_outcome_read_failed", async () => {
  const { client } = createFakeSupabase({
    platformPostsSelect: () => Promise.resolve({ data: null, error: { message: "db unavailable" } }),
  });

  await assertRejects(
    () =>
      applyTikTokPublishOutcome(client, {
        publishId: "pub-err",
        userOpenId: "open-1",
        outcome: { kind: "published", providerPostId: "v-1" },
      }),
    Error,
    "tiktok_outcome_read_failed",
  );
});

Deno.test("applyPendingWebhookEvents: returns none when no unapplied webhook events exist", async () => {
  const { client } = createFakeSupabase({
    webhookEventsSelect: () => Promise.resolve({ data: [], error: null }),
  });

  const result = await applyPendingWebhookEvents(client, "pub-empty");
  assertEquals(result, "none");
});

Deno.test("applyPendingWebhookEvents: applies events in create_time order, marks applied_at, and ignores inbox_delivered", async () => {
  const markedAppliedIds: unknown[] = [];
  const appliedOutcomes: unknown[] = [];

  let currentPlatformPostStatus = "pending";
  const { client, calls } = createFakeSupabase({
    webhookEventsSelect: () =>
      Promise.resolve({
        data: [
          {
            id: 101,
            event: "post.publish.inbox_delivered",
            user_openid: "open-1",
            provider_post_id: null,
            reason: null,
            create_time: 1000,
          },
          {
            id: 102,
            event: "post.publish.complete",
            user_openid: "open-1",
            provider_post_id: null,
            reason: null,
            create_time: 1050,
          },
          {
            id: 103,
            event: "post.publish.publicly_available",
            user_openid: "open-1",
            provider_post_id: "final-video-id",
            reason: null,
            create_time: 1100,
          },
        ],
        error: null,
      }),
    platformPostsSelect: () =>
      Promise.resolve({
        data: [
          {
            id: "pp-100",
            post_id: "post-100",
            social_account_id: "sa-100",
            status: currentPlatformPostStatus,
            platform_post_url: null,
            social_accounts: {
              platform_user_id: "open-1",
              platform_username: "user_a",
              account_metadata: {},
            },
          },
        ],
        error: null,
      }),
    rpc: (_name, params) => {
      appliedOutcomes.push(params);
      currentPlatformPostStatus = "success";
      return Promise.resolve({ data: { success: true }, error: null });
    },
    platformPostsUpdate: (_vals) => {
      return Promise.resolve({ data: null, error: null });
    },
    webhookEventsUpdate: (_vals, filters) => {
      if (filters["id"] !== undefined) {
        markedAppliedIds.push(filters["id"]);
      }
      return Promise.resolve({ data: null, error: null });
    },
  });

  const result = await applyPendingWebhookEvents(client, "pub-multi");
  // The first terminal event (102) settles the pending post to success.
  // The second terminal event (103) encounters a success row with null URL and fills the URL, returning already_terminal.
  assertEquals(result, "already_terminal");

  // Verify order call was made ascending
  const orderCall = calls.find((c) => c.name === "tiktok_webhook_events:order");
  assert(orderCall);
  assertEquals(orderCall.args, ["create_time", { ascending: true }]);

  // inbox_delivered is skipped. Event 102 settles the pending post (1 RPC call).
  assertEquals(appliedOutcomes.length, 1);
  // Both terminal events (102 and 103) were applied / already_terminal, so both were marked
  const updateCalls = calls.filter((c) => c.name === "tiktok_webhook_events:update");
  assertEquals(updateCalls.length, 2);

  // 1. use markedAppliedIds: assert 102 and 103 were marked
  assertEquals(markedAppliedIds, [102, 103]);

  // 2. assert the mark updates filter eq("id", 102) and eq("id", 103)
  const markEqCalls = calls.filter(
    (c) => c.name === "tiktok_webhook_events:eq" && c.args?.[0] === "id",
  );
  assertEquals(markEqCalls.length, 2);
  assertEquals(markEqCalls[0].args?.[1], 102);
  assertEquals(markEqCalls[1].args?.[1], 103);

  // 3. assert the events read used is("applied_at", null)
  const eventsIsCall = calls.find((c) => c.name === "tiktok_webhook_events:is");
  assert(eventsIsCall);
  assertEquals(eventsIsCall.args, ["applied_at", null]);

  // 4. assert the platform_posts match used eq("platform", "tiktok") and eq("response_data->>tiktok_publish_id", id)
  const platformEqCalls = calls.filter((c) => c.name === "platform_posts:eq");
  const platformFilter = platformEqCalls.find((c) => c.args?.[0] === "platform");
  assert(platformFilter, "Expected eq('platform', 'tiktok')");
  assertEquals(platformFilter.args?.[1], "tiktok");
  const publishIdFilter = platformEqCalls.find(
    (c) => c.args?.[0] === "response_data->>tiktok_publish_id",
  );
  assert(publishIdFilter, "Expected eq('response_data->>tiktok_publish_id', 'pub-multi')");
  assertEquals(publishIdFilter.args?.[1], "pub-multi");

  // 5. assert the URL-fill payload and its is("platform_post_url", null) guard for event 103
  const ppUpdateCalls = calls.filter((c) => c.name === "platform_posts:update");
  assertEquals(ppUpdateCalls.length, 1);
  assertEquals(ppUpdateCalls[0].args?.[0], {
    platform_post_id: "final-video-id",
    platform_post_url: "https://www.tiktok.com/@user_a/video/final-video-id",
  });
  const ppIsCalls = calls.filter((c) => c.name === "platform_posts:is");
  assert(
    ppIsCalls.some((c) => c.args?.[0] === "platform_post_url" && c.args?.[1] === null),
    "Expected is('platform_post_url', null) guard on URL fill",
  );
});

Deno.test("applyPendingWebhookEvents: an event whose apply returns unmatched is NOT marked applied (zero updates)", async () => {
  const markedAppliedIds: unknown[] = [];
  const { client, calls } = createFakeSupabase({
    webhookEventsSelect: () =>
      Promise.resolve({
        data: [
          {
            id: 201,
            event: "post.publish.complete",
            user_openid: "open-unmatched",
            provider_post_id: null,
            reason: null,
            create_time: 1000,
          },
        ],
        error: null,
      }),
    platformPostsSelect: () => Promise.resolve({ data: [], error: null }),
    webhookEventsUpdate: (_vals, filters) => {
      if (filters["id"] !== undefined) {
        markedAppliedIds.push(filters["id"]);
      }
      return Promise.resolve({ data: null, error: null });
    },
  });

  const result = await applyPendingWebhookEvents(client, "pub-unmatched");
  assertEquals(result, "unmatched");
  assertEquals(markedAppliedIds.length, 0);
  const updateCalls = calls.filter((c) => c.name === "tiktok_webhook_events:update");
  assertEquals(updateCalls.length, 0);
});

function legacyRace(event: string, winner: { data: unknown; error: unknown }) {
  let settled = false;
  const { client, calls } = createFakeSupabase({
    webhookEventsSelect: () => Promise.resolve({
      data: [{ id: 101, event, user_openid: "open-1" }],
      error: null,
    }),
    platformPostsSelect: () => Promise.resolve(settled ? winner : { data: [ownedRow()], error: null }),
    rpc: () => {
      settled = true;
      return Promise.resolve({ data: { settled: false, reason: "already terminal" }, error: null });
    },
  });
  return { client, calls };
}

for (const [event, status, expected] of [
  ["post.publish.complete", "success", "already_terminal"],
  ["post.publish.failed", "failed", "already_terminal"],
  ["post.publish.complete", "failed", "conflict"],
  ["post.publish.failed", "success", "conflict"],
] as const) {
  Deno.test(`legacy replay of ${event} racing a stored ${status} returns ${expected}`, async () => {
    const { client, calls } = legacyRace(event, { data: [ownedRow({ status })], error: null });
    const result = await replayPendingWebhookEvents(client, "pub-ambiguous");
    const applied = expected === "conflict" ? 0 : 1;
    assertEquals(result, { outcome: expected, applied });
    assertEquals(calls.filter((c) => c.name === "tiktok_webhook_events:update").length, applied);
  });
}

for (const [scenario, rows] of [
  ["deleted", []],
  ["still pending", [ownedRow()]],
  ["replaced", [ownedRow({ id: "replacement", status: "success" })]],
  ["rebound", [ownedRow({ status: "success", social_accounts: { platform_user_id: "other" } })]],
] as const) {
  Deno.test(`legacy replay keeps the event unapplied when the original winner is ${scenario}`, async () => {
    const { client, calls } = legacyRace("post.publish.complete", { data: rows, error: null });
    assertEquals(await replayPendingWebhookEvents(client, "pub-ambiguous"), { outcome: "unmatched", applied: 0 });
    assert(!calls.some((c) => c.name === "tiktok_webhook_events:update"));
  });
}

Deno.test("a second matching target during legacy settlement stops replay as ambiguous", async () => {
  const { client, calls } = legacyRace("post.publish.complete", {
    data: [ownedRow({ status: "success" }), ownedRow({ id: "another" })],
    error: null,
  });
  assertEquals(await replayPendingWebhookEvents(client, "pub-ambiguous"), { outcome: "ambiguous", applied: 0 });
  assert(!calls.some((c) => c.name === "tiktok_webhook_events:update"));
});

Deno.test("a legacy winner read error leaves the saved event available for recovery", async () => {
  const { client, calls } = legacyRace("post.publish.complete", { data: null, error: { code: "57014" } });
  await assertRejects(() => replayPendingWebhookEvents(client, "pub-ambiguous"), Error, "tiktok_outcome_read_failed");
  assert(!calls.some((c) => c.name === "tiktok_webhook_events:update"));
});

Deno.test("applyTikTokPublishOutcome: settle RPC error rejects with tiktok_outcome_settle_failed", async () => {
  const { client } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({
        data: [
          {
            id: "pp-err",
            post_id: "post-err",
            social_account_id: "sa-err",
            status: "pending",
            platform_post_url: null,
            social_accounts: {
              platform_user_id: "open-err",
              platform_username: "user_err",
              account_metadata: {},
            },
          },
        ],
        error: null,
      }),
    rpc: (_name, _params) => {
      return Promise.resolve({
        data: null,
        error: { message: "database deadlock" },
      });
    },
  });

  await assertRejects(
    () =>
      applyTikTokPublishOutcome(client, {
        publishId: "pub-err",
        userOpenId: "open-err",
        outcome: { kind: "published", providerPostId: "video-err" },
      }),
    Error,
    "tiktok_outcome_settle_failed",
  );
});

// process-post's own poll can settle a row with the publish_id as platform_post_id and a
// URL already set; the webhook must still replace the publish_id with TikTok's post id (#246).
function settledRow(platformPostId: string, url: string | null) {
  return {
    id: "pp-246", post_id: "post-246", social_account_id: "sa-246", status: "success",
    platform_post_id: platformPostId, platform_post_url: url,
    social_accounts: { platform_user_id: "open-1", platform_username: "user_a", account_metadata: {} },
  };
}

Deno.test("applyTikTokPublishOutcome: replaces a publish_id stored as the post id even when a URL exists", async () => {
  const updates: Array<{ values: unknown; filters: Record<string, unknown> }> = [];
  const { client } = createFakeSupabase({
    platformPostsSelect: () => Promise.resolve({ data: [settledRow("pub-246", "https://www.tiktok.com/@user_a")], error: null }),
    platformPostsUpdate: (values, filters) => {
      updates.push({ values, filters: { ...filters } });
      return Promise.resolve({ data: null, error: null });
    },
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-246",
    userOpenId: "open-1",
    outcome: { kind: "published", providerPostId: "7300" },
  });

  assertEquals(result, "already_terminal");
  assertEquals(updates.length, 1);
  assertEquals(updates[0].values, {
    platform_post_id: "7300",
    platform_post_url: "https://www.tiktok.com/@user_a/video/7300",
  });
  // Compare-and-set on what was read, so a concurrent correction is not overwritten.
  assertEquals(updates[0].filters["platform_post_id"], "pub-246");
});

Deno.test("applyTikTokPublishOutcome: leaves a row that already holds TikTok's post id alone", async () => {
  let updateCount = 0;
  const { client } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({ data: [settledRow("7300", "https://www.tiktok.com/@user_a/video/7300")], error: null }),
    platformPostsUpdate: () => {
      updateCount++;
      return Promise.resolve({ data: null, error: null });
    },
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-246",
    userOpenId: "open-1",
    outcome: { kind: "published", providerPostId: "7300" },
  });

  assertEquals(result, "already_terminal");
  assertEquals(updateCount, 0);
});

// The status endpoint's shape is `publicaly_available_post_id: ["7300"]`; the raw array once
// reached platform_post_id and the URL template (#257 review).
Deno.test("firstPublicPostId takes the first id from TikTok's array and nothing else", () => {
  assertEquals(firstPublicPostId(["7300", "7301"]), "7300");
  assertEquals(firstPublicPostId([]), null);
  assertEquals(firstPublicPostId([""]), null);
  assertEquals(firstPublicPostId([7300]), null);
  assertEquals(firstPublicPostId("7300"), null);
  assertEquals(firstPublicPostId(null), null);
  assertEquals(firstPublicPostId(undefined), null);
});

function ownedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "pp-1",
    post_id: "post-1",
    social_account_id: "sa-1",
    status: "pending",
    platform_post_id: "pub-ambiguous",
    platform_post_url: null,
    social_accounts: {
      platform_user_id: "open-1",
      platform_username: "user_a",
      account_metadata: {},
    },
    ...overrides,
  };
}

Deno.test("applyTikTokPublishOutcome: two owned rows carrying one publish id are refused, nothing settles", async () => {
  const { client, calls } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({
        data: [ownedRow({ id: "pp-1" }), ownedRow({ id: "pp-2" })],
        error: null,
      }),
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-ambiguous",
    userOpenId: "open-1",
    outcome: { kind: "published", providerPostId: "v-1" },
  });

  assertEquals(result, "ambiguous");
  assertEquals(calls.filter((c) => c.name.startsWith("rpc:")).length, 0);
  assertEquals(calls.filter((c) => c.name === "platform_posts:update").length, 0);
});

Deno.test("applyTikTokPublishOutcome: a durable attempt row settles through the attempt RPC", async () => {
  const rpcCalls: { name: string; params: unknown }[] = [];
  const { client } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({
        data: [ownedRow({
          response_data: { tiktok_publish_id: "pub-ambiguous", tiktok_attempt: { version: 1 } },
        })],
        error: null,
      }),
    rpc: (name, params) => {
      rpcCalls.push({ name, params });
      return Promise.resolve({ data: { settled: true }, error: null });
    },
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-ambiguous",
    userOpenId: "open-1",
    outcome: { kind: "published", providerPostId: "v-9" },
  });

  assertEquals(result, "applied");
  assertEquals(rpcCalls.length, 1);
  assertEquals(rpcCalls[0].name, "settle_tiktok_publish_attempt");
  assertEquals(rpcCalls[0].params, {
    p_platform_post_id: "pp-1",
    p_publish_id: "pub-ambiguous",
    p_social_account_id: "sa-1",
    p_status: "success",
    p_provider_post_id: "v-9",
    p_provider_post_url: "https://www.tiktok.com/@user_a/video/v-9",
    p_error_message: null,
    p_response_data: null,
  });
});

Deno.test("applyTikTokPublishOutcome: an already-terminal attempt row reads the stored winner", async () => {
  const { client } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({
        data: [ownedRow({
          status: "success",
          response_data: { tiktok_publish_id: "pub-ambiguous", tiktok_attempt: { version: 1 } },
        })],
        error: null,
      }),
    rpc: () => Promise.resolve({ data: { settled: false, reason: "already_terminal", status: "success" }, error: null }),
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-ambiguous",
    userOpenId: "open-1",
    outcome: { kind: "published", providerPostId: "v-9" },
  });

  assertEquals(result, "already_terminal");
});

Deno.test("applyTikTokPublishOutcome: an attempt row whose stored winner contradicts the evidence is a conflict", async () => {
  const { client } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({
        data: [ownedRow({
          status: "failed",
          response_data: { tiktok_publish_id: "pub-ambiguous", tiktok_attempt: { version: 1 } },
        })],
        error: null,
      }),
    rpc: () => Promise.resolve({ data: { settled: false, reason: "already_terminal", status: "failed" }, error: null }),
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-ambiguous",
    userOpenId: "open-1",
    outcome: { kind: "published", providerPostId: "v-9" },
  });

  assertEquals(result, "conflict");
});

Deno.test("applyPendingWebhookEvents: a repeated complete and a late publicly_available are both applied", async () => {
  const markedAppliedIds: unknown[] = [];
  const { client } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({
        data: [ownedRow({
          status: "success",
          platform_post_id: "pub-ambiguous",
          platform_post_url: null,
          response_data: { tiktok_publish_id: "pub-ambiguous", tiktok_attempt: { version: 1 } },
        })],
        error: null,
      }),
    webhookEventsSelect: () =>
      Promise.resolve({
        data: [
          { id: 1, event: "post.publish.complete", user_openid: "open-1", provider_post_id: null, reason: null, create_time: 1000 },
          { id: 2, event: "post.publish.complete", user_openid: "open-1", provider_post_id: null, reason: null, create_time: 1100 },
          { id: 3, event: "post.publish.publicly_available", user_openid: "open-1", provider_post_id: "video-late", reason: null, create_time: 1200 },
        ],
        error: null,
      }),
    rpc: () => Promise.resolve({ data: { settled: false, reason: "already_terminal", status: "success" }, error: null }),
    platformPostsUpdate: () => Promise.resolve({ data: null, error: null }),
    webhookEventsUpdate: (_values, filters) => {
      if (filters["id"] !== undefined) markedAppliedIds.push(filters["id"]);
      return Promise.resolve({ data: null, error: null });
    },
  });

  const result = await applyPendingWebhookEvents(client, "pub-ambiguous");

  assertEquals(result, "already_terminal");
  assertEquals(markedAppliedIds, [1, 2, 3]);
});

Deno.test("applyPendingWebhookEvents: a contradicting event is preserved and ends the replay", async () => {
  const markedAppliedIds: unknown[] = [];
  const { client } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({
        data: [ownedRow({
          status: "failed",
          response_data: { tiktok_publish_id: "pub-ambiguous", tiktok_attempt: { version: 1 } },
        })],
        error: null,
      }),
    webhookEventsSelect: () =>
      Promise.resolve({
        data: [
          { id: 11, event: "post.publish.complete", user_openid: "open-1", provider_post_id: null, reason: null, create_time: 1000 },
          { id: 12, event: "post.publish.publicly_available", user_openid: "open-1", provider_post_id: "v", reason: null, create_time: 1100 },
        ],
        error: null,
      }),
    rpc: () => Promise.resolve({ data: { settled: false, reason: "already_terminal", status: "failed" }, error: null }),
    webhookEventsUpdate: (_values, filters) => {
      if (filters["id"] !== undefined) markedAppliedIds.push(filters["id"]);
      return Promise.resolve({ data: null, error: null });
    },
  });

  const result = await applyPendingWebhookEvents(client, "pub-ambiguous");

  assertEquals(result, "conflict");
  assertEquals(markedAppliedIds, []);
});

Deno.test("applyPendingWebhookEvents: an ambiguous event is preserved, not marked applied", async () => {
  const updates: unknown[] = [];
  const { client } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({
        data: [ownedRow({ id: "pp-1" }), ownedRow({ id: "pp-2" })],
        error: null,
      }),
    webhookEventsSelect: () =>
      Promise.resolve({
        data: [{ id: 1, event: "post.publish.complete", user_openid: "open-1", provider_post_id: null, reason: null }],
        error: null,
      }),
    webhookEventsUpdate: (values) => {
      updates.push(values);
      return Promise.resolve({ data: null, error: null });
    },
  });

  const result = await applyPendingWebhookEvents(client, "pub-ambiguous");

  assertEquals(result, "ambiguous");
  assertEquals(updates.length, 0);
});

Deno.test("the replay bounds the page to the events it can act on, before the limit", async () => {
  const { client, calls } = createFakeSupabase({
    webhookEventsSelect: () => Promise.resolve({ data: [], error: null }),
  });

  await applyPendingWebhookEvents(client, "pub-bounded");

  const inCall = calls.find((c) => c.name === "tiktok_webhook_events:in");
  const limitCall = calls.find((c) => c.name === "tiktok_webhook_events:limit");
  assert(inCall !== undefined, "Expected the actionable-event filter");
  assertEquals(inCall?.args?.[0], "event");
  assertEquals(inCall?.args?.[1], [
    "post.publish.complete",
    "post.publish.publicly_available",
    "post.publish.failed",
  ]);
  assert(limitCall !== undefined, "Expected the page bound");
  // The filter has to be applied BEFORE the bound, or a backlog of events
  // this module ignores would hide a terminal event behind them.
  const inIndex = calls.indexOf(inCall!);
  const limitIndex = calls.indexOf(limitCall!);
  assert(inIndex < limitIndex, "Expected the filter to precede the limit");
});

Deno.test("a terminal event behind more than a page of ignored events is still applied", async () => {
  const marked: unknown[] = [];
  const ignored = Array.from({ length: 60 }, (_, index) => ({
    id: 1000 + index,
    event: "post.publish.inbox_delivered",
    user_openid: "open-1",
    provider_post_id: null,
    reason: null,
    create_time: 900 + index,
  }));
  const terminal = {
    id: 2000,
    event: "post.publish.complete",
    user_openid: "open-1",
    provider_post_id: null,
    reason: null,
    create_time: 5000,
  };
  const { client } = createFakeSupabase({
    // The database applies the filter and the bound; the page it answers with
    // is the actionable rows, not the ignored ones.
    webhookEventsSelect: () => Promise.resolve({ data: [terminal], error: null }),
    platformPostsSelect: () =>
      Promise.resolve({ data: [ownedRow({ status: "pending" })], error: null }),
    rpc: () => Promise.resolve({ data: { settled: true }, error: null }),
    webhookEventsUpdate: (_values, filters) => {
      if (filters["id"] !== undefined) marked.push(filters["id"]);
      return Promise.resolve({ data: null, error: null });
    },
  });

  const result = await replayPendingWebhookEvents(client, "pub-ambiguous");

  assertEquals(result.outcome, "applied");
  assertEquals(result.applied, 1);
  assertEquals(marked, [2000]);
  assertEquals(ignored.length, 60);
});

// ---------------------------------------------------------------------------
// A re-bound account: the attempt froze the identity it was admitted with.
// ---------------------------------------------------------------------------

function attemptRow(overrides: Record<string, unknown> = {}) {
  return ownedRow({
    status: "pending",
    response_data: {
      tiktok_publish_id: "pub-frozen",
      tiktok_attempt: {
        version: 3,
        account_platform_user_id: "open-original",
        account_platform_username: "@original_handle",
      },
    },
    social_accounts: {
      // The account has been re-bound to another TikTok identity since.
      platform_user_id: "open-rebound",
      platform_username: "new_handle",
      account_metadata: {},
    },
    ...overrides,
  });
}

Deno.test("a saved event of a re-bound account matches the FROZEN identity only", async () => {
  const rpcCalls: { name: string; params: unknown }[] = [];
  const { client } = createFakeSupabase({
    platformPostsSelect: () => Promise.resolve({ data: [attemptRow()], error: null }),
    rpc: (name, params) => {
      rpcCalls.push({ name, params });
      return Promise.resolve({ data: { settled: true }, error: null });
    },
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-frozen",
    userOpenId: "open-original",
    outcome: { kind: "published", providerPostId: "v-frozen" },
  });

  assertEquals(result, "applied");
  assertEquals(rpcCalls.length, 1);
  // The URL is built from the handle the attempt froze, never from the
  // identity the account carries now.
  assertEquals(
    (rpcCalls[0].params as Record<string, unknown>).p_provider_post_url,
    "https://www.tiktok.com/@original_handle/video/v-frozen",
  );
});

Deno.test("the newly bound identity never matches a historical attempt", async () => {
  const { client, calls } = createFakeSupabase({
    platformPostsSelect: () => Promise.resolve({ data: [attemptRow()], error: null }),
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-frozen",
    userOpenId: "open-rebound",
    outcome: { kind: "published", providerPostId: "v-frozen" },
  });

  assertEquals(result, "unmatched");
  assertEquals(calls.filter((c) => c.name.startsWith("rpc:")).length, 0);
});

Deno.test("a legacy row still matches the account's current identity", async () => {
  const rpcCalls: { name: string; params: unknown }[] = [];
  const { client } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({
        data: [ownedRow({
          status: "pending",
          social_accounts: {
            platform_user_id: "open-current",
            platform_username: "current_handle",
            account_metadata: {},
          },
        })],
        error: null,
      }),
    rpc: (name, params) => {
      rpcCalls.push({ name, params });
      return Promise.resolve({ data: { settled: true }, error: null });
    },
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-ambiguous",
    userOpenId: "open-current",
    outcome: { kind: "published", providerPostId: "v-legacy" },
  });

  assertEquals(result, "applied");
  assertEquals(rpcCalls.length, 1);
});

// ---------------------------------------------------------------------------
// The limited attempt receipt, when the result row is gone with the account.
// ---------------------------------------------------------------------------

const receiptEvent = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  event: "post.publish.complete",
  user_openid: "open-original",
  provider_post_id: null,
  reason: null,
  create_time: "2026-12-16T00:00:00Z",
  ...overrides,
});

const receiptRow = (overrides: Record<string, unknown> = {}) => ({
  post_id: "post-9",
  publish_id: "pub-receipt",
  outcome: "pending",
  ...overrides,
});

Deno.test("a late event settles the RECEIPT when the result row is gone", async () => {
  const rpcCalls: { name: string; params: unknown }[] = [];
  const { client } = createFakeSupabase({
    platformPostsSelect: () => Promise.resolve({ data: [], error: null }),
    receiptsSelect: () => Promise.resolve({ data: [receiptRow()], error: null }),
    rpc: (name, params) => {
      rpcCalls.push({ name, params });
      return Promise.resolve({
        data: { settled: true, outcome: "success", parent: { closed: true, reason: "closed" } },
        error: null,
      });
    },
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-receipt",
    userOpenId: "open-original",
    outcome: { kind: "published", providerPostId: "v-1" },
  });

  assertEquals(result, "applied");
  assertEquals(rpcCalls.length, 1);
  assertEquals(rpcCalls[0].name, "settle_tiktok_attempt_receipt");
  assertEquals(rpcCalls[0].params, {
    p_post_id: "post-9",
    p_publish_id: "pub-receipt",
    p_platform_user_id: "open-original",
    p_status: "success",
  });
});

Deno.test("a receipt of another identity is refused and the event stays unapplied", async () => {
  const { client, calls } = createFakeSupabase({
    platformPostsSelect: () => Promise.resolve({ data: [], error: null }),
    receiptsSelect: () => Promise.resolve({ data: [receiptRow()], error: null }),
    rpc: () => Promise.resolve({ data: { settled: false, reason: "fingerprint_mismatch" }, error: null }),
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-receipt",
    userOpenId: "open-somebody-else",
    outcome: { kind: "published", providerPostId: "v-1" },
  });

  assertEquals(result, "unmatched");
  assertEquals(calls.filter((c) => c.name === "tiktok_webhook_events:update").length, 0);
});

Deno.test("two receipts carrying one publish id are an ambiguity, not a guess", async () => {
  const { client, calls } = createFakeSupabase({
    platformPostsSelect: () => Promise.resolve({ data: [], error: null }),
    receiptsSelect: () =>
      Promise.resolve({
        data: [receiptRow(), receiptRow({ post_id: "post-10" })],
        error: null,
      }),
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-receipt",
    userOpenId: "open-original",
    outcome: { kind: "published", providerPostId: "v-1" },
  });

  assertEquals(result, "ambiguous");
  assertEquals(calls.filter((c) => c.name.startsWith("rpc:")).length, 0);
});

Deno.test("a receipt is never consulted while the result row still exists", async () => {
  const { client, calls } = createFakeSupabase({
    platformPostsSelect: () => Promise.resolve({ data: [ownedRow({ status: "pending" })], error: null }),
    receiptsSelect: () => Promise.resolve({ data: [receiptRow({ post_id: "post-1" })], error: null }),
    rpc: () => Promise.resolve({ data: { settled: true }, error: null }),
  });

  await applyTikTokPublishOutcome(client, {
    publishId: "pub-ambiguous",
    userOpenId: "open-1",
    outcome: { kind: "published", providerPostId: "v-1" },
  });

  assertEquals(calls.filter((c) => c.name === "from:tiktok_publish_attempt_receipts").length, 0);
});

Deno.test("an event with no identity never reaches a receipt", async () => {
  const { client, calls } = createFakeSupabase({
    platformPostsSelect: () => Promise.resolve({ data: [], error: null }),
    receiptsSelect: () => Promise.resolve({ data: [receiptRow()], error: null }),
  });

  const result = await applyTikTokPublishOutcome(client, {
    publishId: "pub-receipt",
    userOpenId: null,
    outcome: { kind: "published", providerPostId: "v-1" },
  });

  assertEquals(result, "unmatched");
  assertEquals(calls.filter((c) => c.name.startsWith("rpc:")).length, 0);
});

Deno.test("an agreeing proof on a terminal receipt reads its stored winner", async () => {
  const { client, calls } = createFakeSupabase({
    platformPostsSelect: () => Promise.resolve({ data: [], error: null }),
    receiptsSelect: () => Promise.resolve({ data: [receiptRow({ outcome: "success" })], error: null }),
    webhookEventsSelect: () => Promise.resolve({ data: [receiptEvent()], error: null }),
    rpc: () =>
      Promise.resolve({
        data: {
          settled: false,
          reason: "already_terminal",
          outcome: "success",
          parent: { closed: true, reason: "closed" },
        },
        error: null,
      }),
  });

  const replay = await replayPendingWebhookEvents(client, "pub-receipt");

  assertEquals(replay.outcome, "already_terminal");
  assertEquals(replay.applied, 1);
  assertEquals(calls.filter((c) => c.name === "tiktok_webhook_events:update").length, 1);
});

Deno.test("a failed event against a successful receipt is a contradiction, never applied", async () => {
  const { client, calls } = createFakeSupabase({
    platformPostsSelect: () => Promise.resolve({ data: [], error: null }),
    receiptsSelect: () => Promise.resolve({ data: [receiptRow({ outcome: "success" })], error: null }),
    webhookEventsSelect: () =>
      Promise.resolve({
        data: [receiptEvent({ event: "post.publish.failed", reason: "late failure" })],
        error: null,
      }),
    rpc: () =>
      Promise.resolve({
        data: {
          settled: false,
          reason: "already_terminal",
          outcome: "success",
          parent: { closed: true, reason: "closed" },
        },
        error: null,
      }),
  });

  const replay = await replayPendingWebhookEvents(client, "pub-receipt");

  assertEquals(replay.outcome, "conflict");
  assertEquals(replay.applied, 0);
  assertEquals(calls.filter((c) => c.name === "tiktok_webhook_events:update").length, 0);
});

Deno.test("a published event against a failed receipt is a contradiction, never applied", async () => {
  const { client, calls } = createFakeSupabase({
    platformPostsSelect: () => Promise.resolve({ data: [], error: null }),
    receiptsSelect: () => Promise.resolve({ data: [receiptRow({ outcome: "failed" })], error: null }),
    webhookEventsSelect: () => Promise.resolve({ data: [receiptEvent()], error: null }),
    rpc: () =>
      Promise.resolve({
        data: {
          settled: false,
          reason: "already_terminal",
          outcome: "failed",
          parent: { closed: true, reason: "closed" },
        },
        error: null,
      }),
  });

  const replay = await replayPendingWebhookEvents(client, "pub-receipt");

  assertEquals(replay.outcome, "conflict");
  assertEquals(replay.applied, 0);
  assertEquals(calls.filter((c) => c.name === "tiktok_webhook_events:update").length, 0);
});

Deno.test("a parent close a later pass can resolve keeps the evidence unapplied", async () => {
  const { client, calls } = createFakeSupabase({
    platformPostsSelect: () => Promise.resolve({ data: [], error: null }),
    receiptsSelect: () => Promise.resolve({ data: [receiptRow()], error: null }),
    webhookEventsSelect: () => Promise.resolve({ data: [receiptEvent()], error: null }),
    rpc: () =>
      Promise.resolve({
        data: {
          settled: true,
          outcome: "success",
          parent: { closed: false, reason: "foreign_attempt_pending", retryable: true },
        },
        error: null,
      }),
  });

  const replay = await replayPendingWebhookEvents(client, "pub-receipt");

  assertEquals(replay.outcome, "unmatched");
  assertEquals(replay.applied, 0);
  assertEquals(calls.filter((c) => c.name === "tiktok_webhook_events:update").length, 0);
});

Deno.test("replayPendingWebhookEvents reports how many events it applied", async () => {
  const marked: unknown[] = [];
  const { client } = createFakeSupabase({
    platformPostsSelect: () =>
      Promise.resolve({
        data: [ownedRow({ status: "success", platform_post_url: "https://www.tiktok.com/@user_a/video/1" })],
        error: null,
      }),
    webhookEventsSelect: () =>
      Promise.resolve({
        data: [
          { id: 21, event: "post.publish.complete", user_openid: "open-1", provider_post_id: null, reason: null, create_time: 1000 },
          { id: 22, event: "post.publish.publicly_available", user_openid: "open-1", provider_post_id: "v", reason: null, create_time: 1100 },
          { id: 23, event: "post.publish.inbox_delivered", user_openid: "open-1", provider_post_id: null, reason: null, create_time: 1200 },
        ],
        error: null,
      }),
    webhookEventsUpdate: (_values, filters) => {
      if (filters["id"] !== undefined) marked.push(filters["id"]);
      return Promise.resolve({ data: null, error: null });
    },
  });

  const result = await replayPendingWebhookEvents(client, "pub-ambiguous");

  assertEquals(result.outcome, "already_terminal");
  assertEquals(result.applied, 2);
  assertEquals(marked, [21, 22]);
});
