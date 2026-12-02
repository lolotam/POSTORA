import { describe, expect, it } from "vitest";
import { buildAdminSubscriptionPlanMutation } from "../adminSubscriptionPlanMutation";

const NOW = new Date("2026-12-02T10:00:00.000Z");

describe("buildAdminSubscriptionPlanMutation", () => {
  it("reactivates a cancelled row via UPDATE in place instead of inserting a duplicate user_id row", () => {
    const result = buildAdminSubscriptionPlanMutation(
      [{ id: "sub-cancelled-1", status: "cancelled" }],
      "user-1",
      "plan-pro",
      NOW,
    );

    expect(result).toEqual({
      action: "update",
      id: "sub-cancelled-1",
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

  it("reactivates an expired row via UPDATE in place", () => {
    const result = buildAdminSubscriptionPlanMutation(
      [{ id: "sub-expired-1", status: "expired" }],
      "user-1",
      "plan-biz",
      NOW,
    );

    expect(result.action).toBe("update");
    if (result.action === "update") {
      expect(result.id).toBe("sub-expired-1");
      expect(result.values.status).toBe("active");
      expect(result.values.stripe_subscription_id).toBeNull();
    }
  });

  it("updates an existing active or past_due row in place without overwriting status", () => {
    const result = buildAdminSubscriptionPlanMutation(
      [{ id: "sub-past-due-1", status: "past_due" }],
      "user-1",
      "plan-pro",
      NOW,
    );

    expect(result).toEqual({
      action: "update",
      id: "sub-past-due-1",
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
