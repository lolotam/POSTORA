import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@18.5.0";
import { extractStripeId, type StripeSubscriptionLike } from "../stripe-webhook/metadata.ts";
import {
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
import { resolvePlanIdFromPriceOrMetadata } from "../stripe-webhook/subscriptionSync.ts";

export const logStep = (step: string, details?: unknown) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[SYNC-QUOTAS] ${step}${detailsStr}`);
};

function isEntitlingLocalStatus(status: string): boolean {
  return status === "active" || status === "past_due";
}

async function resolveNonEntitlingStripeSubscription(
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

/**
 * Repairs one user's plan from Stripe, revokes stale Stripe-linked local
 * entitlements when Stripe has no active/past_due subscription, and clears
 * per-user overrides so effective_user_quotas() resolves current plan defaults.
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
  );

  const allSubs = customerId
    ? await listAllCustomerSubscriptions(stripeClient, customerId)
    : [];

  const match = pickBestEntitlingSubscription(allSubs, {
    preferredSubId: existingRow?.stripe_subscription_id,
  });

  if (match && customerId) {
    const resolvedPlanId = await resolvePlanIdFromPriceOrMetadata(store, match);
    if (!resolvedPlanId) {
      throw new Error(`Unresolvable Stripe plan for entitling subscription ${match.id}`);
    }

    const { data: planRow, error: planLookupError } = await supabase
      .from("subscription_plans")
      .select("slug")
      .eq("id", resolvedPlanId)
      .maybeSingle();

    if (planLookupError) {
      throw new Error(`Plan lookup failed for id ${resolvedPlanId}: ${planLookupError.message}`);
    }
    if (!planRow?.slug) {
      throw new Error(`No subscription_plans row for id ${resolvedPlanId}`);
    }

    const planSlug = planRow.slug;
    const mappedStatus = mapStripeSubscriptionStatus(match.status) as "active" | "past_due";
    const { start: periodStart, end: periodEnd } = resolveSubscriptionPeriod(match);
    const expectedCurrentSubscriptionId =
      existingRow?.stripe_subscription_id && existingRow.stripe_subscription_id !== match.id
        ? existingRow.stripe_subscription_id
        : null;

    const outcome = await store.reconcileSubscription({
      row: {
        user_id: userId,
        plan_id: resolvedPlanId,
        status: mappedStatus,
        stripe_customer_id: extractStripeId(match.customer) ?? customerId,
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

  // Stripe has no entitling subscription. Revoke a stale Stripe-linked local
  // entitlement through the locked RPC, while leaving unlinked admin grants alone.
  if (existingRow?.stripe_subscription_id && isEntitlingLocalStatus(existingRow.status)) {
    const liveLinked = await resolveNonEntitlingStripeSubscription(
      stripe,
      allSubs,
      existingRow.stripe_subscription_id,
    );
    const mappedNonEntitling = liveLinked
      ? mapStripeSubscriptionStatus(liveLinked.status)
      : "cancelled";
    const revokeStatus = isEntitlingLocalStatus(mappedNonEntitling)
      ? "cancelled"
      : mappedNonEntitling;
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
