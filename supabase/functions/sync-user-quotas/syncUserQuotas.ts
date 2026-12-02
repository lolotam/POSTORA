import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@18.5.0";
import { resolveSubscriptionPeriod } from "../stripe-webhook/subscriptionStatus.ts";
import {
  CLEARED_QUOTA_OVERRIDES,
  createSupabaseSubscriptionStore,
} from "../stripe-webhook/supabaseSubscriptionStore.ts";
import { resolvePlanIdFromPriceOrMetadata } from "../stripe-webhook/subscriptionSync.ts";

export const logStep = (step: string, details?: unknown) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[SYNC-QUOTAS] ${step}${detailsStr}`);
};

/**
 * Repairs one user's plan from Stripe, then clears their per-user overrides
 * so the arbiter resolves the repaired plan on every subsequent read.
 */
export async function syncUserQuotas(
  supabase: SupabaseClient,
  stripe: Stripe,
  userId: string,
  email: string,
): Promise<string> {
  logStep("Checking Stripe for user", { userId, email });

  const store = createSupabaseSubscriptionStore(supabase);
  const customers = await stripe.customers.list({ email, limit: 1 });

  let planSlug = "free";
  let resolvedPlanId: string | null = null;
  let activeSubscription: Stripe.Subscription | null = null;
  let customerId: string | null = null;
  let subscriptionStatus: "active" | "past_due" = "active";

  if (customers.data.length > 0) {
    customerId = customers.data[0].id;

    const subscriptions = await stripe.subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 10,
    });

    activeSubscription = subscriptions.data.find(
      (sub: Stripe.Subscription) => sub.status === "active" || sub.status === "past_due",
    ) ?? null;

    if (activeSubscription) {
      subscriptionStatus = activeSubscription.status === "past_due" ? "past_due" : "active";
      resolvedPlanId = await resolvePlanIdFromPriceOrMetadata(store, activeSubscription);
      if (resolvedPlanId) {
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
        planSlug = planRow.slug;
      }
    }
  }

  logStep("Determined plan", { userId, planSlug });

  if (resolvedPlanId && planSlug !== "free" && activeSubscription && customerId) {
    const { start: periodStart, end: periodEnd } = resolveSubscriptionPeriod(activeSubscription);

    const { error: subUpsertError } = await supabase
      .from("user_subscriptions")
      .upsert({
        user_id: userId,
        plan_id: resolvedPlanId,
        status: subscriptionStatus,
        stripe_customer_id: customerId,
        stripe_subscription_id: activeSubscription.id,
        current_period_start: periodStart,
        current_period_end: periodEnd,
        cancel_at_period_end: activeSubscription.cancel_at_period_end,
      }, {
        onConflict: "user_id",
      });

    if (subUpsertError) {
      throw new Error(`Failed to repair user_subscriptions: ${subUpsertError.message}`);
    }

    logStep("Repaired user_subscriptions from Stripe", { userId, planSlug });
  }

  // Stamp NULL (inherit) so the arbiter resolves the plan's current values.
  const { error: upsertError } = await supabase
    .from("user_quotas")
    .upsert({
      user_id: userId,
      ...CLEARED_QUOTA_OVERRIDES,
      updated_at: new Date().toISOString(),
    }, {
      onConflict: "user_id",
    });

  if (upsertError) {
    throw new Error(`Failed to update quotas: ${upsertError.message}`);
  }

  if (planSlug !== "free") {
    await store.promoteToSubscriber(userId);
  }

  logStep("Quotas synced", { userId, planSlug });
  return planSlug;
}
