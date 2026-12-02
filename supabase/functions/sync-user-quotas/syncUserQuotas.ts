import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@18.5.0";
import { extractStripeId, type StripeSubscriptionLike } from "../stripe-webhook/metadata.ts";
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

interface EntitlingMatch {
  subscription: Stripe.Subscription;
  mappedStatus: "active" | "past_due";
  customerId: string;
}

async function collectCandidateCustomerIds(
  stripe: Stripe,
  email: string,
  storedCustomerId: string | null | undefined,
): Promise<string[]> {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const addId = (id: string | null | undefined) => {
    if (id && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  };

  addId(storedCustomerId);
  let startingAfter: string | undefined;

  while (true) {
    const page = await stripe.customers.list({
      email,
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    for (const customer of page.data) {
      addId(customer.id);
    }
    if (!page.has_more || page.data.length === 0) break;
    startingAfter = page.data[page.data.length - 1].id;
  }

  return ordered;
}

function compareEntitlingMatches(a: EntitlingMatch, b: EntitlingMatch): number {
  const aActive = a.mappedStatus === "active" ? 1 : 0;
  const bActive = b.mappedStatus === "active" ? 1 : 0;
  if (bActive !== aActive) return bActive - aActive;

  const aEnd = a.subscription.items?.data?.[0]?.current_period_end ?? 0;
  const bEnd = b.subscription.items?.data?.[0]?.current_period_end ?? 0;
  return bEnd - aEnd;
}

async function findBestEntitlingSubscription(
  stripe: Stripe,
  customerIds: readonly string[],
): Promise<EntitlingMatch | null> {
  const matches: EntitlingMatch[] = [];

  for (const customerId of customerIds) {
    let startingAfter: string | undefined;
    while (true) {
      const page = await stripe.subscriptions.list({
        customer: customerId,
        status: "all",
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });

      for (const sub of page.data) {
        const mapped = mapStripeSubscriptionStatus(sub.status);
        if (mapped === "active" || mapped === "past_due") {
          matches.push({
            subscription: sub,
            mappedStatus: mapped,
            customerId: extractStripeId(sub.customer) ?? customerId,
          });
        }
      }

      if (!page.has_more || page.data.length === 0) break;
      startingAfter = page.data[page.data.length - 1].id;
    }
  }

  if (matches.length === 0) return null;
  matches.sort(compareEntitlingMatches);
  return matches[0];
}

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
  const existingRow = await store.findByUserId(userId);
  const customerIds = await collectCandidateCustomerIds(
    stripe,
    email,
    existingRow?.stripe_customer_id,
  );
  const match = await findBestEntitlingSubscription(stripe, customerIds);

  if (match) {
    const resolvedPlanId = await resolvePlanIdFromPriceOrMetadata(
      store,
      match.subscription as unknown as StripeSubscriptionLike,
    );
    if (!resolvedPlanId) {
      throw new Error(
        `Unresolvable Stripe plan for entitling subscription ${match.subscription.id}`,
      );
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
    const { start: periodStart, end: periodEnd } = resolveSubscriptionPeriod(
      match.subscription as unknown as StripeSubscriptionLike,
    );

    const outcome = await store.reconcileSubscription({
      row: {
        user_id: userId,
        plan_id: resolvedPlanId,
        status: match.mappedStatus,
        stripe_customer_id: match.customerId,
        stripe_subscription_id: match.subscription.id,
        current_period_start: periodStart,
        current_period_end: periodEnd,
        cancel_at_period_end: Boolean(match.subscription.cancel_at_period_end),
      },
      clearCoupon: false,
      allowRelink: true,
    });

    if (outcome !== "synced") {
      throw new Error(`Failed to reconcile user_subscriptions for ${userId}: ${outcome}`);
    }

    // Clear overrides explicitly as well so same-plan quota repair always resets to plan defaults.
    await store.clearQuotaOverrides(userId);
    logStep("Repaired user_subscriptions and synced quotas from Stripe", { userId, planSlug });
    return planSlug;
  }

  // No entitling Stripe subscription found: clear overrides so free-tier plan defaults apply.
  await store.clearQuotaOverrides(userId);
  logStep("Quotas synced", { userId, planSlug: "free" });
  return "free";
}
