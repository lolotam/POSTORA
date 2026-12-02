import { describe, expect, it } from "vitest";
import {
  buildAdminSubscriptionPlanMutation,
  executeAdminRoleAndPlanChange,
  executeAdminRoleChangeWithCancel,
  executeAdminSubscriptionPlanMutation,
  selectAdminSubscriptionCasTokens,
  type AdminExistingSubscriptionRow,
  type AdminPlanUpdateFilterChain,
  type AdminPlanWriteTable,
  type AdminRolePlanRpcClient,
  type AdminSetUserRoleAndPlanArgs,
} from "../adminSubscriptionPlanMutation";

const NOW = new Date("2026-12-02T10:00:00.000Z");

describe("buildAdminSubscriptionPlanMutation", () => {
  it("reactivates a cancelled row via conditional UPDATE in place instead of inserting", () => {
    const result = buildAdminSubscriptionPlanMutation(
      [
        {
          id: "sub-cancelled-1",
          status: "cancelled",
          stripe_subscription_id: "sub_old",
          updated_at: "2026-11-01T00:00:00.000Z",
        },
      ],
      "user-1",
      "plan-pro",
      NOW,
    );

    expect(result).toEqual({
      action: "update",
      id: "sub-cancelled-1",
      expectedStatus: "cancelled",
      expectedStripeSubscriptionId: "sub_old",
      expectedUpdatedAt: "2026-11-01T00:00:00.000Z",
      values: {
        plan_id: "plan-pro",
        status: "active",
        current_period_start: "2026-12-02T10:00:00.000Z",
        current_period_end: "2027-12-02T10:00:00.000Z",
        cancel_at_period_end: false,
        stripe_subscription_id: null,
        coupon_id: null,
        updated_at: "2026-12-02T10:00:00.000Z",
      },
      duplicateIdsToCancel: [],
    });
  });

  it("reactivates an expired row via conditional UPDATE in place", () => {
    const result = buildAdminSubscriptionPlanMutation(
      [
        {
          id: "sub-expired-1",
          status: "expired",
          stripe_subscription_id: null,
          updated_at: null,
        },
      ],
      "user-1",
      "plan-biz",
      NOW,
    );

    expect(result.action).toBe("update");
    if (result.action === "update") {
      expect(result.id).toBe("sub-expired-1");
      expect(result.expectedStatus).toBe("expired");
      expect(result.expectedStripeSubscriptionId).toBeNull();
      expect(result.expectedUpdatedAt).toBeNull();
      expect(result.values.status).toBe("active");
      expect(result.values.stripe_subscription_id).toBeNull();
    }
  });

  it("updates an existing active or past_due row in place without overwriting status", () => {
    const result = buildAdminSubscriptionPlanMutation(
      [
        {
          id: "sub-past-due-1",
          status: "past_due",
          stripe_subscription_id: "sub_live_1",
          updated_at: "2026-12-01T00:00:00.000Z",
        },
      ],
      "user-1",
      "plan-pro",
      NOW,
    );

    expect(result).toEqual({
      action: "update",
      id: "sub-past-due-1",
      expectedStatus: "past_due",
      expectedStripeSubscriptionId: "sub_live_1",
      expectedUpdatedAt: "2026-12-01T00:00:00.000Z",
      values: {
        plan_id: "plan-pro",
        cancel_at_period_end: false,
        updated_at: "2026-12-02T10:00:00.000Z",
      },
      duplicateIdsToCancel: [],
    });
  });

  it("inserts only when the user has no existing subscription row", () => {
    const result = buildAdminSubscriptionPlanMutation([], "user-1", "plan-pro", NOW);

    expect(result).toEqual({
      action: "insert",
      values: {
        user_id: "user-1",
        plan_id: "plan-pro",
        status: "active",
        current_period_start: "2026-12-02T10:00:00.000Z",
        current_period_end: "2027-12-02T10:00:00.000Z",
        cancel_at_period_end: false,
      },
      duplicateIdsToCancel: [],
    });
  });
});

describe("executeAdminSubscriptionPlanMutation", () => {
  it("throws when compare-and-set filters match 0 rows after a concurrent Stripe write", async () => {
    const filters: Array<[string, unknown]> = [];
    const chain: AdminPlanUpdateFilterChain = {
      eq(col, val) {
        filters.push([col, val]);
        return chain;
      },
      is(col, val) {
        filters.push([col, val]);
        return chain;
      },
      select() {
        return Promise.resolve({ data: [], error: null });
      },
    };
    const table: AdminPlanWriteTable = {
      update: () => chain,
      insert: () => Promise.resolve({ error: null }),
    };

    const mutation = buildAdminSubscriptionPlanMutation(
      [
        {
          id: "sub-row-1",
          status: "cancelled",
          stripe_subscription_id: null,
          updated_at: "2026-11-01T00:00:00.000Z",
        },
      ],
      "user-1",
      "plan-pro",
      NOW,
    );

    await expect(executeAdminSubscriptionPlanMutation(table, mutation)).rejects.toThrow(
      "changed concurrently",
    );
    expect(filters).toEqual([
      ["id", "sub-row-1"],
      ["status", "cancelled"],
      ["stripe_subscription_id", null],
      ["updated_at", "2026-11-01T00:00:00.000Z"],
    ]);
  });
});

describe("executeAdminRoleAndPlanChange", () => {
  it("submits role, CAS subscription tokens, and quota sync in one atomic RPC call", async () => {
    const rpcCalls: Array<{ fn: string; args: AdminSetUserRoleAndPlanArgs }> = [];
    const client: AdminRolePlanRpcClient = {
      rpc(fn, args) {
        rpcCalls.push({ fn, args });
        return Promise.resolve({ error: null });
      },
    };

    const tokens = selectAdminSubscriptionCasTokens([
      {
        id: "sub-cancelled-1",
        status: "cancelled",
        stripe_subscription_id: null,
        updated_at: "2026-11-01T00:00:00.000Z",
      },
      {
        id: "sub-active-1",
        status: "active",
        stripe_subscription_id: "sub_stripe_live",
        updated_at: "2026-12-01T00:00:00.000Z",
      },
    ]);

    expect(tokens).toEqual({
      expectedSubId: "sub-active-1",
      expectedStatus: "active",
      expectedStripeSubscriptionId: "sub_stripe_live",
      expectedUpdatedAt: "2026-12-01T00:00:00.000Z",
    });

    await executeAdminRoleAndPlanChange(client, {
      userId: "user-1",
      newRole: "subscriber",
      planSlug: "business",
      syncQuotas: true,
      existingSubs: [
        {
          id: "sub-active-1",
          status: "active",
          stripe_subscription_id: "sub_stripe_live",
          updated_at: "2026-12-01T00:00:00.000Z",
        },
      ],
    });

    expect(rpcCalls).toEqual([
      {
        fn: "admin_set_user_role_and_plan",
        args: {
          p_user_id: "user-1",
          p_new_role: "subscriber",
          p_plan_slug: "business",
          p_sync_quotas: true,
          p_expected_sub_id: "sub-active-1",
          p_expected_status: "active",
          p_expected_stripe_subscription_id: "sub_stripe_live",
          p_expected_updated_at: "2026-12-01T00:00:00.000Z",
        },
      },
    ]);
  });

  it("propagates CAS conflict from atomic RPC so failed plan update never leaves partial role edits", async () => {
    const client: AdminRolePlanRpcClient = {
      rpc() {
        return Promise.resolve({
          error: new Error(
            "Subscription row changed concurrently before update could apply; refresh and try again.",
          ),
        });
      },
    };

    await expect(
      executeAdminRoleAndPlanChange(client, {
        userId: "user-1",
        newRole: "subscriber",
        planSlug: "pro",
        syncQuotas: true,
        existingSubs: [],
      }),
    ).rejects.toThrow("changed concurrently");
  });

  it("passes CAS tokens on downgrade and propagates conflict if Stripe replaced the subscription", async () => {
    const rpcCalls: Array<{ fn: string; args: AdminSetUserRoleAndPlanArgs }> = [];
    const client: AdminRolePlanRpcClient = {
      rpc(fn, args) {
        rpcCalls.push({ fn, args });
        return Promise.resolve({
          error: new Error(
            "Subscription row changed concurrently before update could apply; refresh and try again.",
          ),
        });
      },
    };

    await expect(
      executeAdminRoleAndPlanChange(client, {
        userId: "user-1",
        newRole: "user",
        planSlug: null,
        syncQuotas: true,
        existingSubs: [
          {
            id: "sub-active-1",
            status: "active",
            stripe_subscription_id: "sub_stripe_a",
            updated_at: "2026-12-01T00:00:00.000Z",
          },
        ],
      }),
    ).rejects.toThrow("changed concurrently");

    expect(rpcCalls).toEqual([
      {
        fn: "admin_set_user_role_and_plan",
        args: {
          p_user_id: "user-1",
          p_new_role: "user",
          p_plan_slug: null,
          p_sync_quotas: true,
          p_expected_sub_id: "sub-active-1",
          p_expected_status: "active",
          p_expected_stripe_subscription_id: "sub_stripe_a",
          p_expected_updated_at: "2026-12-01T00:00:00.000Z",
        },
      },
    ]);
  });

  it("re-reads fresh CAS tokens after cancel_now updates status and updated_at so Stripe downgrade succeeds", async () => {
    let row: AdminExistingSubscriptionRow = {
      id: "sub-row-1",
      status: "active",
      stripe_subscription_id: "sub_stripe_a",
      updated_at: "2026-12-01T00:00:00.000Z",
    };
    const rpcCalls: Array<{ fn: string; args: AdminSetUserRoleAndPlanArgs }> = [];
    const client: AdminRolePlanRpcClient = {
      rpc(fn, args) {
        rpcCalls.push({ fn, args });
        if (
          args.p_expected_sub_id !== row.id ||
          args.p_expected_status !== row.status ||
          args.p_expected_stripe_subscription_id !== row.stripe_subscription_id ||
          args.p_expected_updated_at !== row.updated_at
        ) {
          return Promise.resolve({ error: new Error("CAS mismatch (40001)") });
        }
        return Promise.resolve({ error: null });
      },
    };

    await executeAdminRoleChangeWithCancel({
      client,
      userId: "user-1",
      newRole: "user",
      planSlug: null,
      syncQuotas: true,
      stripeSubscriptionIdToCancel: "sub_stripe_a",
      readSubscriptions: async () => [row],
      cancelStripeSubscription: async (subId) => {
        expect(subId).toBe("sub_stripe_a");
        row = {
          ...row,
          status: "cancelled",
          updated_at: "2026-12-02T10:00:00.000Z",
        };
      },
    });

    expect(rpcCalls).toEqual([
      {
        fn: "admin_set_user_role_and_plan",
        args: {
          p_user_id: "user-1",
          p_new_role: "user",
          p_plan_slug: null,
          p_sync_quotas: true,
          p_expected_sub_id: "sub-row-1",
          p_expected_status: "cancelled",
          p_expected_stripe_subscription_id: "sub_stripe_a",
          p_expected_updated_at: "2026-12-02T10:00:00.000Z",
        },
      },
    ]);
  });

  it("aborts downgrade when post-cancel re-read shows a different Stripe subscription took over", async () => {
    let row: AdminExistingSubscriptionRow = {
      id: "sub-row-1",
      status: "active",
      stripe_subscription_id: "sub_stripe_a",
      updated_at: "2026-12-01T00:00:00.000Z",
    };
    const rpcCalls: AdminSetUserRoleAndPlanArgs[] = [];
    const client: AdminRolePlanRpcClient = {
      rpc(_fn, args) {
        rpcCalls.push(args);
        return Promise.resolve({ error: null });
      },
    };

    await expect(
      executeAdminRoleChangeWithCancel({
        client,
        userId: "user-1",
        newRole: "user",
        planSlug: null,
        syncQuotas: true,
        stripeSubscriptionIdToCancel: "sub_stripe_a",
        readSubscriptions: async () => [row],
        cancelStripeSubscription: async () => {
          row = {
            ...row,
            status: "active",
            stripe_subscription_id: "sub_stripe_b",
            updated_at: "2026-12-02T10:00:05.000Z",
          };
        },
      }),
    ).rejects.toThrow("changed concurrently");
    expect(rpcCalls).toHaveLength(0);
  });
});
