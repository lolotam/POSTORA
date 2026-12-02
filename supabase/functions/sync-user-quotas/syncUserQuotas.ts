import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@18.5.0";
import { extractStripeId, type StripeSubscriptionLike } from "../stripe-webhook/metadata.ts";
import {
  filterOwnedSubscriptions,
  isStripeNotFoundError,
  listAllCustomerSubscriptions,
  pickBestEntitlingSubscription,
  resolveExclusiveStripeCustomerId,
  type StripeClientLike,
} from "../stripe-webhook/subscriptionSelection.ts";
import {
  mapStripeSubscriptionStatus,
  resolveSubscriptionPeriod,
} from "../stripe-webhook/subscriptionStatus.ts";
import { createSupabaseSubscriptionStore } from "../stripe-webhook/supabaseSubscriptionStore.ts";
import type { SubscriptionStore } from "../stripe-webhook/subscriptionStore.ts";
import { resolvePlanIdFromPriceOrMetadata } from "../stripe-webhook/subscriptionSync.ts";

export const logStep = (step: string, details?: unknown) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[SYNC-QUOTAS] ${step}${detailsStr}`);
};

function isEntitlingLocalStatus(status: string): boolean {
  return status === "active" || status === "past_due";
}

async function lookupPlanSlug(
  supabase: SupabaseClient,
  planId: string,
): Promise<string> {
  const { data: planRow, error: planLookupError } = await supabase
    .from("subscription_plans")
    .select("slug")
    .eq("id", planId)
    .maybeSingle();

  if (planLookupError) {
    throw new Error(`Plan lookup failed for id ${planId}: ${planLookupError.message}`);
  }
  if (!planRow?.slug) {
    throw new Error(`No subscription_plans row for id ${planId}`);
  }
  return planRow.slug;
}

async function retrieveLinkedSubscriptionFallback(
  stripe: Stripe,
  allSubs: readonly StripeSubscriptionLike[],
  linkedSubscriptionId: string,
): Promise<StripeSubscriptionLike | null> {
  const cached = allSubs.find((sub) => sub.id === linkedSubscriptionId);
  if (cached) return cached;

  try {
    return (await stripe.subscriptions.retrieve(linkedSubscriptionId)) as unknown as StripeSubscriptionLike;
  } catch (error) {
    if (isStripeNotFoundError(error)) return null;
    throw error;
  }
}

async function reconcileEntitlingSubscription(
  supabase: SupabaseClient,
  store: SubscriptionStore,
  userId: string,
  match: StripeSubscriptionLike,
  fallbackCustomerId: string,
  existingSubscriptionId: string | null | undefined,
  snapshotAt: string,
): Promise<string> {
  const resolvedPlanId = await resolvePlanIdFromPriceOrMetadata(store, match);
  if (!resolvedPlanId) {
    throw new Error(`Unresolvable Stripe plan for entitling subscription ${match.id}`);
  }

  const planSlug = await lookupPlanSlug(supabase, resolvedPlanId);
  const mappedStatus = mapStripeSubscriptionStatus(match.status) as "active" | "past_due";
  const { start: periodStart, end: periodEnd } = resolveSubscriptionPeriod(match);
  const expectedCurrentSubscriptionId =
    existingSubscriptionId && existingSubscriptionId !== match.id
      ? existingSubscriptionId
      : null;

  const outcome = await store.reconcileSubscription({
    row: {
      user_id: userId,
      plan_id: resolvedPlanId,
      status: mappedStatus,
      stripe_customer_id: extractStripeId(match.customer) ?? fallbackCustomerId,
      stripe_subscription_id: match.id,
      current_period_start: periodStart,
      current_period_end: periodEnd,
      cancel_at_period_end: Boolean(match.cancel_at_period_end),
    },
    clearCoupon: false,
    expectedCurrentSubscriptionId,
    snapshotAt,
  });

  if (outcome !== "synced") {
    throw new Error(`Failed to reconcile user_subscriptions for ${userId}: ${outcome}`);
  }

  await store.clearQuotaOverrides(userId);
  logStep("Repaired user_subscriptions and synced quotas from Stripe", { userId, planSlug });
  return planSlug;
}

/**
 * Repairs one user's plan from Stripe, revokes stale Stripe-linked local
 * entitlements only after confirming Stripe has no entitling subscription,
 * preserves manual grants without erasing overrides, and clears overrides otherwise.
 */
export async function syncUserQuotas(
  supabase: SupabaseClient,
  stripe: Stripe,
  userId: string,
  email: string,
): Promise<string> {
  logStep("Checking Stripe for user", { userId, email });

  const store = createSupabaseSubscriptionStore(supabase);
  const existingRow = await store.findByUserId(userId);
  const snapshotAt = new Date().toISOString();
  const stripeClient = stripe as unknown as StripeClientLike;

  const customerId = await resolveExclusiveStripeCustomerId(
    stripeClient,
    email,
    existingRow?.stripe_customer_id,
    existingRow?.stripe_subscription_id,
    userId,
  );

  const allSubs = customerId
    ? await listAllCustomerSubscriptions(stripeClient, customerId)
    : [];
  const isUnlinkedEmailLookup =
    !existingRow?.stripe_customer_id && !existingRow?.stripe_subscription_id;
  const ownedSubs = filterOwnedSubscriptions(allSubs, userId, isUnlinkedEmailLookup);

  let match = pickBestEntitlingSubscription(ownedSubs, {
    preferredSubId: existingRow?.stripe_subscription_id,
  });

  let fallbackLinked: StripeSubscriptionLike | null = null;
  if (!match && existingRow?.stripe_subscription_id) {
    fallbackLinked = await retrieveLinkedSubscriptionFallback(
      stripe,
      ownedSubs,
      existingRow.stripe_subscription_id,
    );
    if (
      fallbackLinked &&
      isEntitlingLocalStatus(mapStripeSubscriptionStatus(fallbackLinked.status))
    ) {
      match = fallbackLinked;
    }
  }

  const effectiveCustomerId = extractStripeId(match?.customer) ?? customerId;
  if (match && effectiveCustomerId) {
    return await reconcileEntitlingSubscription(
      supabase,
      store,
      userId,
      match,
      effectiveCustomerId,
      existingRow?.stripe_subscription_id,
      snapshotAt,
    );
  }

  // Stripe has no entitling subscription. Preserve unlinked manual admin grants
  // (leaving their quota overrides intact) and revoke only stale Stripe-linked rows.
  if (existingRow && !existingRow.stripe_subscription_id && isEntitlingLocalStatus(existingRow.status)) {
    const manualPlanSlug = await lookupPlanSlug(supabase, existingRow.plan_id);
    logStep("Preserving manual subscription grant without modifying quotas", {
      userId,
      planSlug: manualPlanSlug,
    });
    return manualPlanSlug;
  }

  if (existingRow?.stripe_subscription_id && isEntitlingLocalStatus(existingRow.status)) {
    const liveLinked =
      fallbackLinked ??
      (await retrieveLinkedSubscriptionFallback(
        stripe,
        ownedSubs,
        existingRow.stripe_subscription_id,
      ));
    const revokeStatus = liveLinked
      ? mapStripeSubscriptionStatus(liveLinked.status)
      : "cancelled";
    const { start: periodStart, end: periodEnd } = liveLinked
      ? resolveSubscriptionPeriod(liveLinked)
      : { start: null, end: null };

    const outcome = await store.reconcileSubscription({
      row: {
        user_id: userId,
        plan_id: existingRow.plan_id,
        status: revokeStatus,
        stripe_customer_id:
          extractStripeId(liveLinked?.customer) ?? existingRow.stripe_customer_id ?? customerId,
        stripe_subscription_id: existingRow.stripe_subscription_id,
        current_period_start: periodStart,
        current_period_end: periodEnd,
        cancel_at_period_end: Boolean(liveLinked?.cancel_at_period_end),
      },
      clearCoupon: false,
      expectedCurrentSubscriptionId: null,
      snapshotAt,
    });

    if (outcome !== "synced") {
      throw new Error(`Failed to revoke stale subscription for ${userId}: ${outcome}`);
    }
    logStep("Revoked stale Stripe-linked subscription", {
      userId,
      stripeSubscriptionId: existingRow.stripe_subscription_id,
      status: revokeStatus,
    });
  }

  await store.clearQuotaOverrides(userId);
  logStep("Quotas synced", { userId, planSlug: "free" });
  return "free";
}
