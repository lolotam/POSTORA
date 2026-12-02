import { asUuid, extractStripeId, firstPriceId, type StripeSubscriptionLike } from "./metadata.ts";
import { shouldClearQuotaOverrides } from "./overrideClearing.ts";
import {
  mapStripeSubscriptionStatus,
  resolveSubscriptionPeriod,
  type PermittedSubscriptionStatus,
} from "./subscriptionStatus.ts";
import type { SubscriptionStore, SubscriptionWrite } from "./subscriptionStore.ts";

export interface SyncHints {
  userId?: string | null;
  planId?: string | null;
  couponId?: string | null;
}

export type SyncResult =
  | { outcome: "synced"; userId: string; status: PermittedSubscriptionStatus; planId: string }
  | { outcome: "ignored"; reason: "no_user" | "not_current_subscription" | "user_missing" };

export async function resolvePlanIdFromPriceOrMetadata(
  store: SubscriptionStore,
  subscription: StripeSubscriptionLike,
  hintPlanId?: string | null,
): Promise<string | null> {
  const priceId = firstPriceId(subscription);
  if (priceId) {
    const byPrice = await store.planIdForPrice(priceId);
    if (byPrice) return byPrice;
  }

  const candidatePlanId = asUuid(hintPlanId) ?? asUuid(subscription.metadata?.plan_id);
  if (candidatePlanId && (await store.planExists(candidatePlanId))) {
    return candidatePlanId;
  }

  return null;
}

async function resolvePlanId(
  store: SubscriptionStore,
  subscription: StripeSubscriptionLike,
  hintPlanId: string | null | undefined,
  existingPlanId: string | null,
): Promise<{ planId: string; usedExistingFallback: boolean }> {
  const resolved = await resolvePlanIdFromPriceOrMetadata(store, subscription, hintPlanId);
  if (resolved) {
    return { planId: resolved, usedExistingFallback: false };
  }

  if (existingPlanId) {
    return { planId: existingPlanId, usedExistingFallback: true };
  }

  throw new Error("plan_unresolved");
}

function buildSubscriptionWrite(
  userId: string,
  planId: string,
  status: PermittedSubscriptionStatus,
  subscription: StripeSubscriptionLike,
  couponId: string | null,
): SubscriptionWrite {
  const { start, end } = resolveSubscriptionPeriod(subscription);
  const row: SubscriptionWrite = {
    user_id: userId,
    plan_id: planId,
    status,
    stripe_customer_id: extractStripeId(subscription.customer),
    stripe_subscription_id: subscription.id,
    current_period_start: start,
    current_period_end: end,
    cancel_at_period_end: Boolean(subscription.cancel_at_period_end),
  };
  if (couponId !== null) {
    row.coupon_id = couponId;
  }
  return row;
}

async function syncRoleAndOverrides(
  store: SubscriptionStore,
  userId: string,
  previous: { planId: string | null; wasEntitling: boolean },
  next: { planId: string; entitling: boolean },
): Promise<void> {
  if (next.entitling) {
    await store.promoteToSubscriber(userId);
  } else {
    await store.demoteSubscriber(userId);
  }

  const shouldClear = shouldClearQuotaOverrides({
    previousPlanId: previous.planId,
    resolvedPlanId: next.planId,
    subscriptionWriteFailed: false,
  }) || (previous.wasEntitling && !next.entitling);

  if (shouldClear) {
    await store.clearQuotaOverrides(userId);
  }
}

export async function syncSubscriptionFromStripe(
  store: SubscriptionStore,
  subscription: StripeSubscriptionLike,
  hints: SyncHints = {},
  log?: (step: string, details?: unknown) => void,
): Promise<SyncResult> {
  const rowBySub = await store.findBySubscriptionId(subscription.id);
  const userId = rowBySub?.user_id ?? asUuid(hints.userId) ?? asUuid(subscription.metadata?.user_id);
  if (!userId) {
    return { outcome: "ignored", reason: "no_user" };
  }

  const existing = rowBySub ?? (await store.findByUserId(userId));
  const status = mapStripeSubscriptionStatus(subscription.status);
  const entitling = status === "active" || status === "past_due";

  if (!entitling && existing?.stripe_subscription_id !== subscription.id) {
    return { outcome: "ignored", reason: "not_current_subscription" };
  }

  if (entitling && existing?.stripe_subscription_id && existing.stripe_subscription_id !== subscription.id) {
    log?.("Warning: replacing existing Stripe subscription on user row (R11)", {
      userId,
      previousSubscriptionId: existing.stripe_subscription_id,
      newSubscriptionId: subscription.id,
    });
  }

  const { planId, usedExistingFallback } = await resolvePlanId(
    store,
    subscription,
    hints.planId,
    existing?.plan_id ?? null,
  );
  if (usedExistingFallback) {
    log?.("Warning: unresolved price/metadata; keeping existing plan_id", {
      userId,
      subscriptionId: subscription.id,
      planId,
    });
  }

  const row = buildSubscriptionWrite(userId, planId, status, subscription, asUuid(hints.couponId));
  if ((await store.upsertForUser(row)) === "user_missing") {
    return { outcome: "ignored", reason: "user_missing" };
  }

  const wasEntitling = existing?.status === "active" || existing?.status === "past_due";
  await syncRoleAndOverrides(
    store,
    userId,
    { planId: existing?.plan_id ?? null, wasEntitling },
    { planId, entitling },
  );

  return { outcome: "synced", userId, status, planId };
}
