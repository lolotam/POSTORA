import { ENTITLED_SUBSCRIPTION_STATUSES } from "@/lib/subscriptionStatus";

export interface AdminExistingSubscriptionRow {
  id: string;
  status: string;
  stripe_subscription_id: string | null;
  updated_at: string | null;
}

export type AdminSubscriptionPlanMutation =
  | {
      action: "update";
      id: string;
      expectedStatus: string;
      expectedStripeSubscriptionId: string | null;
      expectedUpdatedAt: string | null;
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
 * must be reactivated via UPDATE in place instead of inserting a duplicate row, and
 * carries optimistic compare-and-set tokens so concurrent Stripe reconciles are never
 * overwritten.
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
      expectedStatus: currentSub.status,
      expectedStripeSubscriptionId: currentSub.stripe_subscription_id,
      expectedUpdatedAt: currentSub.updated_at,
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
    expectedStatus: currentSub.status,
    expectedStripeSubscriptionId: currentSub.stripe_subscription_id,
    expectedUpdatedAt: currentSub.updated_at,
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

export interface AdminPlanUpdateFilterChain {
  eq(column: string, value: string): AdminPlanUpdateFilterChain;
  is(column: string, value: null): AdminPlanUpdateFilterChain;
  select(columns: string): PromiseLike<{ data: Array<{ id: string }> | null; error: unknown }>;
}

export interface AdminPlanWriteTable {
  update(values: Record<string, unknown>): AdminPlanUpdateFilterChain;
  insert(values: Record<string, unknown>): PromiseLike<{ error: unknown }>;
}

function applyNullableFilter(
  chain: AdminPlanUpdateFilterChain,
  column: string,
  value: string | null,
): AdminPlanUpdateFilterChain {
  return value === null ? chain.is(column, null) : chain.eq(column, value);
}

/**
 * Executes an admin subscription plan mutation with compare-and-set guards on
 * status, stripe_subscription_id, and updated_at so a concurrent Stripe reconcile
 * cannot be overwritten by a stale admin read.
 */
export interface AdminSetUserRoleAndPlanArgs {
  p_user_id: string;
  p_new_role: "user" | "admin" | "subscriber";
  p_plan_slug: string | null;
  p_sync_quotas: boolean;
  p_expected_sub_id: string | null;
  p_expected_status: string | null;
  p_expected_stripe_subscription_id: string | null;
  p_expected_updated_at: string | null;
}

export interface AdminRolePlanRpcClient {
  rpc(
    fn: "admin_set_user_role_and_plan",
    args: AdminSetUserRoleAndPlanArgs,
  ): PromiseLike<{ error: unknown }>;
}

/**
 * Selects expected compare-and-set tokens for the user's current subscription row.
 * Returns null tokens when no local row exists yet.
 */
export function selectAdminSubscriptionCasTokens(
  existingSubs: readonly AdminExistingSubscriptionRow[],
): {
  expectedSubId: string | null;
  expectedStatus: string | null;
  expectedStripeSubscriptionId: string | null;
  expectedUpdatedAt: string | null;
} {
  if (existingSubs.length === 0) {
    return {
      expectedSubId: null,
      expectedStatus: null,
      expectedStripeSubscriptionId: null,
      expectedUpdatedAt: null,
    };
  }

  const isEntitled = (status: string) =>
    (ENTITLED_SUBSCRIPTION_STATUSES as readonly string[]).includes(status);
  const [currentSub] = [...existingSubs].sort(
    (a, b) => Number(isEntitled(b.status)) - Number(isEntitled(a.status)),
  );

  return {
    expectedSubId: currentSub.id,
    expectedStatus: currentSub.status,
    expectedStripeSubscriptionId: currentSub.stripe_subscription_id,
    expectedUpdatedAt: currentSub.updated_at,
  };
}

/**
 * Atomically transitions role, compare-and-set guarded subscription row, and quota
 * overrides in a single database transaction so CAS conflicts roll back everything.
 */
export async function executeAdminRoleAndPlanChange(
  client: AdminRolePlanRpcClient,
  params: {
    userId: string;
    newRole: "user" | "admin" | "subscriber";
    planSlug: string | null;
    syncQuotas: boolean;
    existingSubs?: readonly AdminExistingSubscriptionRow[];
  },
): Promise<void> {
  const cas = selectAdminSubscriptionCasTokens(params.existingSubs ?? []);
  const { error } = await client.rpc("admin_set_user_role_and_plan", {
    p_user_id: params.userId,
    p_new_role: params.newRole,
    p_plan_slug: params.planSlug,
    p_sync_quotas: params.syncQuotas,
    p_expected_sub_id: cas.expectedSubId,
    p_expected_status: cas.expectedStatus,
    p_expected_stripe_subscription_id: cas.expectedStripeSubscriptionId,
    p_expected_updated_at: cas.expectedUpdatedAt,
  });
  if (error) throw error;
}

/**
 * Runs an admin role/plan transition with pre-cancel CAS verification, post-cancel
 * CAS re-read (since stripe-manage-subscription cancel_now updates status and
 * updated_at on the same row), and atomic RPC execution.
 */
export async function executeAdminRoleChangeWithCancel(params: {
  client: AdminRolePlanRpcClient;
  userId: string;
  newRole: "user" | "admin" | "subscriber";
  planSlug: string | null;
  syncQuotas: boolean;
  stripeSubscriptionIdToCancel?: string;
  readSubscriptions: (userId: string) => Promise<AdminExistingSubscriptionRow[]>;
  cancelStripeSubscription: (subscriptionId: string) => Promise<void>;
}): Promise<void> {
  let existingSubs =
    params.newRole === "subscriber" || params.newRole === "user"
      ? await params.readSubscriptions(params.userId)
      : [];

  if (params.newRole === "user" && params.stripeSubscriptionIdToCancel) {
    const preCancelCas = selectAdminSubscriptionCasTokens(existingSubs);
    if (preCancelCas.expectedStripeSubscriptionId !== params.stripeSubscriptionIdToCancel) {
      throw new Error(
        "Subscription row changed concurrently before downgrade could apply; refresh and try again.",
      );
    }
    await params.cancelStripeSubscription(params.stripeSubscriptionIdToCancel);

    // cancel_now updates status='cancelled' and updated_at on the same row; re-read fresh
    // CAS tokens and confirm the row still points to the subscription we just cancelled.
    existingSubs = await params.readSubscriptions(params.userId);
    const postCancelCas = selectAdminSubscriptionCasTokens(existingSubs);
    if (
      postCancelCas.expectedStripeSubscriptionId !== params.stripeSubscriptionIdToCancel ||
      postCancelCas.expectedStatus !== "cancelled"
    ) {
      throw new Error(
        "Subscription row changed concurrently after Stripe cancellation; refresh and try again.",
      );
    }
  }

  await executeAdminRoleAndPlanChange(params.client, {
    userId: params.userId,
    newRole: params.newRole,
    planSlug: params.planSlug,
    syncQuotas: params.syncQuotas,
    existingSubs,
  });
}

export async function executeAdminSubscriptionPlanMutation(
  table: AdminPlanWriteTable,
  mutation: AdminSubscriptionPlanMutation,
): Promise<void> {
  if (mutation.action === "insert") {
    const { error } = await table.insert(mutation.values);
    if (error) throw error;
    return;
  }

  let chain = table
    .update(mutation.values)
    .eq("id", mutation.id)
    .eq("status", mutation.expectedStatus);
  chain = applyNullableFilter(chain, "stripe_subscription_id", mutation.expectedStripeSubscriptionId);
  chain = applyNullableFilter(chain, "updated_at", mutation.expectedUpdatedAt);

  const { data: updatedRows, error } = await chain.select("id");
  if (error) throw error;
  if (!updatedRows || updatedRows.length === 0) {
    throw new Error(
      "Subscription row changed concurrently before update could apply; refresh and try again.",
    );
  }
}
