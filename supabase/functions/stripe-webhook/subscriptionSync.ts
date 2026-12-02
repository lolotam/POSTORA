import { asUuid, extractStripeId, firstPriceId, type StripeSubscriptionLike } from "./metadata.ts";
import { pickBestEntitlingSubscription } from "./subscriptionSelection.ts";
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
  clearCoupon?: boolean;
  expectedCurrentSubscriptionId?: string | null;
  snapshotAt?: string | null;
}

export interface StripeSubscriptionLookup {
  retrieveSubscription(id: string): Promise<StripeSubscriptionLike | null>;
  listCustomerSubscriptions(customerId: string): Promise<StripeSubscriptionLike[]>;
}

export type SyncResult =
  | {
      outcome: "synced";
      userId: string;
      status: PermittedSubscriptionStatus;
      planId: string;
      subscriptionId: string;
    }
  | {
      outcome: "ignored";
      reason: "no_user" | "not_current_subscription" | "user_missing" | "stale_snapshot";
    };

function isEntitlingStatus(status: PermittedSubscriptionStatus | string): boolean {
  return status === "active" || status === "past_due";
}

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

  const candidatePlanIds = Array.from(
    new Set(
      [asUuid(hintPlanId), asUuid(subscription.metadata?.plan_id)].filter(
        (id): id is string => id !== null,
      ),
    ),
  );
  for (const candidatePlanId of candidatePlanIds) {
    if (await store.planExists(candidatePlanId)) {
      return candidatePlanId;
    }
  }

  return null;
}

async function resolvePlanId(
  store: SubscriptionStore,
  subscription: StripeSubscriptionLike,
  hintPlanId: string | null | undefined,
  existingSameSubPlanId: string | null,
): Promise<{ planId: string; usedExistingFallback: boolean }> {
  const resolved = await resolvePlanIdFromPriceOrMetadata(store, subscription, hintPlanId);
  if (resolved) {
    return { planId: resolved, usedExistingFallback: false };
  }

  if (existingSameSubPlanId) {
    return { planId: existingSameSubPlanId, usedExistingFallback: true };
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

export async function syncSubscriptionFromStripe(
  store: SubscriptionStore,
  subscription: StripeSubscriptionLike,
  hints: SyncHints = {},
  log?: (step: string, details?: unknown) => void,
  lookup?: StripeSubscriptionLookup,
): Promise<SyncResult> {
  const rowBySub = await store.findBySubscriptionId(subscription.id);
  const hintUserId = asUuid(hints.userId);
  const userId = rowBySub?.user_id ?? hintUserId ?? asUuid(subscription.metadata?.user_id);
  if (!userId) {
    return { outcome: "ignored", reason: "no_user" };
  }

  const existing = rowBySub ?? (await store.findByUserId(userId));
  const status = mapStripeSubscriptionStatus(subscription.status);
  const entitling = isEntitlingStatus(status);

  if (!entitling && existing?.stripe_subscription_id !== subscription.id) {
    return { outcome: "ignored", reason: "not_current_subscription" };
  }

  const snapshotAt = hints.snapshotAt ?? new Date().toISOString();

  // Before demoting a user whose linked subscription ended, check whether they
  // still hold another entitling Stripe subscription we should relink to instead.
  const customerId = extractStripeId(subscription.customer);
  if (!entitling && existing?.stripe_subscription_id === subscription.id && lookup && customerId) {
    const customerSubs = await lookup.listCustomerSubscriptions(customerId);
    const replacement = pickBestEntitlingSubscription(customerSubs, {
      excludedSubId: subscription.id,
    });
    if (replacement) {
      log?.("Relinking user to remaining active Stripe subscription before demotion", {
        userId,
        endedSubscriptionId: subscription.id,
        replacementSubscriptionId: replacement.id,
      });
      return await syncSubscriptionFromStripe(
        store,
        replacement,
        {
          userId,
          couponId: null,
          clearCoupon: true,
          expectedCurrentSubscriptionId: subscription.id,
          snapshotAt,
        },
        log,
      );
    }
  }

  let expectedCurrentSubscriptionId = hints.expectedCurrentSubscriptionId ?? null;
  const isCompetingSub = Boolean(
    entitling &&
      existing?.stripe_subscription_id &&
      existing.stripe_subscription_id !== subscription.id,
  );
  if (isCompetingSub && existing?.stripe_subscription_id) {
    if (
      isEntitlingStatus(existing.status) &&
      expectedCurrentSubscriptionId !== existing.stripe_subscription_id
    ) {
      const currentStripeSub = lookup
        ? await lookup.retrieveSubscription(existing.stripe_subscription_id)
        : null;
      const previousStillEntitling = lookup
        ? Boolean(currentStripeSub && isEntitlingStatus(mapStripeSubscriptionStatus(currentStripeSub.status)))
        : true;
      if (previousStillEntitling) {
        log?.("Refusing to overwrite active linked subscription with different Stripe subscription", {
          userId,
          activeSubscriptionId: existing.stripe_subscription_id,
          competingSubscriptionId: subscription.id,
        });
        return { outcome: "ignored", reason: "not_current_subscription" };
      }
      expectedCurrentSubscriptionId = existing.stripe_subscription_id;
    }

    log?.("Warning: replacing existing Stripe subscription on user row (R11)", {
      userId,
      previousSubscriptionId: existing.stripe_subscription_id,
      newSubscriptionId: subscription.id,
    });
  }

  const sameSubPlanId =
    existing?.stripe_subscription_id === subscription.id ? existing.plan_id : null;
  const { planId, usedExistingFallback } = await resolvePlanId(
    store,
    subscription,
    hints.planId,
    sameSubPlanId,
  );
  if (usedExistingFallback) {
    log?.("Warning: unresolved price/metadata; keeping existing plan_id", {
      userId,
      subscriptionId: subscription.id,
      planId,
    });
  }

  const ownerMatchesCheckoutHint = !hintUserId || userId === hintUserId;
  const effectiveHintCouponId = ownerMatchesCheckoutHint ? asUuid(hints.couponId) : null;
  const row = buildSubscriptionWrite(userId, planId, status, subscription, effectiveHintCouponId);
  const outcome = await store.reconcileSubscription({
    row,
    clearCoupon: hints.clearCoupon ?? (ownerMatchesCheckoutHint && hints.couponId === null),
    expectedCurrentSubscriptionId,
    snapshotAt,
  });

  if (outcome !== "synced") {
    return { outcome: "ignored", reason: outcome };
  }

  return { outcome: "synced", userId, status, planId, subscriptionId: subscription.id };
}
