import { ENTITLED_SUBSCRIPTION_STATUSES } from "@/lib/subscriptionStatus";

export interface AdminExistingSubscriptionRow {
  id: string;
  status: string;
}

export type AdminSubscriptionPlanMutation =
  | {
      action: "update";
      id: string;
      values: {
        plan_id: string;
        cancel_at_period_end: boolean;
        updated_at: string;
        status?: "active";
        current_period_start?: string;
        current_period_end?: string;
        stripe_subscription_id?: null;
        coupon_id?: null;
      };
      duplicateIdsToCancel: string[];
    }
  | {
      action: "insert";
      values: {
        user_id: string;
        plan_id: string;
        status: "active";
        current_period_start: string;
        current_period_end: string;
        cancel_at_period_end: boolean;
      };
      duplicateIdsToCancel: string[];
    };

/**
 * Decides the single user_subscriptions write needed to assign a plan to a user.
 * Because user_subscriptions enforces UNIQUE (user_id), a cancelled or expired row
 * must be reactivated via UPDATE in place instead of inserting a duplicate row.
 */
export function buildAdminSubscriptionPlanMutation(
  existingSubs: readonly AdminExistingSubscriptionRow[],
  userId: string,
  planId: string,
  now: Date = new Date(),
): AdminSubscriptionPlanMutation {
  const isEntitled = (status: string) =>
    (ENTITLED_SUBSCRIPTION_STATUSES as readonly string[]).includes(status);

  // Prefer an already-entitled row if legacy duplicates somehow exist, keeping
  // newest-first ordering intact within each group.
  const sorted = [...existingSubs].sort(
    (a, b) => Number(isEntitled(b.status)) - Number(isEntitled(a.status)),
  );
  const [currentSub, ...duplicateSubs] = sorted;
  const duplicateIdsToCancel = duplicateSubs
    .filter((sub) => isEntitled(sub.status))
    .map((sub) => sub.id);

  const periodStartIso = now.toISOString();
  const periodEnd = new Date(now);
  periodEnd.setFullYear(periodEnd.getFullYear() + 1);
  const periodEndIso = periodEnd.toISOString();

  if (!currentSub) {
    return {
      action: "insert",
      values: {
        user_id: userId,
        plan_id: planId,
        status: "active",
        current_period_start: periodStartIso,
        current_period_end: periodEndIso,
        cancel_at_period_end: false,
      },
      duplicateIdsToCancel,
    };
  }

  if (isEntitled(currentSub.status)) {
    return {
      action: "update",
      id: currentSub.id,
      values: {
        plan_id: planId,
        cancel_at_period_end: false,
        updated_at: periodStartIso,
      },
      duplicateIdsToCancel,
    };
  }

  return {
    action: "update",
    id: currentSub.id,
    values: {
      plan_id: planId,
      status: "active",
      current_period_start: periodStartIso,
      current_period_end: periodEndIso,
      cancel_at_period_end: false,
      stripe_subscription_id: null,
      coupon_id: null,
      updated_at: periodStartIso,
    },
    duplicateIdsToCancel,
  };
}
