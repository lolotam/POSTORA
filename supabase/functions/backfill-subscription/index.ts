import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@18.5.0";

import { restrictedCorsHeaders } from "../_shared/cors.ts";
import { extractStripeId, firstPriceId } from "../stripe-webhook/metadata.ts";
import {
  filterOwnedSubscriptions,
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

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY");

const logStep = (step: string, details?: unknown) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[BACKFILL-SUBSCRIPTION] ${step}${detailsStr}`);
};

Deno.serve(async (req) => {
  const corsHeaders = restrictedCorsHeaders(req);
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    logStep("Function started");

    if (!STRIPE_SECRET_KEY) {
      throw new Error("Stripe is not configured");
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const store = createSupabaseSubscriptionStore(supabase);

    // Verify admin role
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      throw new Error("No authorization header");
    }

    const token = authHeader.replace("Bearer ", "");
    const { data: { user }, error: userError } = await supabase.auth.getUser(token);

    if (userError || !user) {
      throw new Error("Invalid user token");
    }

    const { data: roleData } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", user.id)
      .single();

    if (!roleData || roleData.role !== "admin") {
      throw new Error("Admin access required");
    }

    logStep("Admin verified", { adminId: user.id });

    const { email } = await req.json();

    if (!email) {
      throw new Error("Email is required");
    }

    logStep("Looking up user", { email });

    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("id, email, full_name")
      .eq("email", email)
      .single();

    if (profileError || !profile) {
      throw new Error(`User not found with email: ${email}`);
    }

    logStep("User found", { userId: profile.id });

    const stripe = new Stripe(STRIPE_SECRET_KEY, {
      apiVersion: "2025-08-27.basil",
      timeout: 15_000,
    });

    const existingRow = await store.findByUserId(profile.id);
    const snapshotAt = new Date().toISOString();
    const stripeClient = stripe as unknown as StripeClientLike;

    const customerId = await resolveExclusiveStripeCustomerId(
      stripeClient,
      email,
      existingRow?.stripe_customer_id,
      existingRow?.stripe_subscription_id,
      profile.id,
    );

    if (!customerId) {
      throw new Error(`No Stripe customer found for email: ${email}`);
    }

    logStep("Stripe customer resolved", { customerId });

    const allSubs = await listAllCustomerSubscriptions(stripeClient, customerId);
    const isUnlinkedEmailLookup =
      !existingRow?.stripe_customer_id && !existingRow?.stripe_subscription_id;
    const ownedSubs = filterOwnedSubscriptions(allSubs, profile.id, isUnlinkedEmailLookup);
    const subscription = pickBestEntitlingSubscription(ownedSubs, {
      preferredSubId: existingRow?.stripe_subscription_id,
    });

    if (!subscription) {
      throw new Error(`No entitling Stripe subscription found for email: ${email}`);
    }

    const mappedStatus = mapStripeSubscriptionStatus(subscription.status) as "active" | "past_due";
    const priceId = firstPriceId(subscription);
    const resolvedPlanId = await resolvePlanIdFromPriceOrMetadata(store, subscription);

    if (!resolvedPlanId) {
      throw new Error(`Unknown price ID: ${priceId}. Cannot determine plan.`);
    }

    const { data: plan, error: planError } = await supabase
      .from("subscription_plans")
      .select("id, name, slug")
      .eq("id", resolvedPlanId)
      .single();

    if (planError || !plan) {
      throw new Error(`Plan not found in database for ID: ${resolvedPlanId}`);
    }

    logStep("Plan found in database", { planId: plan.id, planName: plan.name, slug: plan.slug });

    const { start: periodStart, end: periodEnd } = resolveSubscriptionPeriod(subscription);
    const expectedCurrentSubscriptionId =
      existingRow?.stripe_subscription_id && existingRow.stripe_subscription_id !== subscription.id
        ? existingRow.stripe_subscription_id
        : null;

    const reconcileOutcome = await store.reconcileSubscription({
      row: {
        user_id: profile.id,
        plan_id: plan.id,
        status: mappedStatus,
        stripe_customer_id: extractStripeId(subscription.customer) ?? customerId,
        stripe_subscription_id: subscription.id,
        current_period_start: periodStart,
        current_period_end: periodEnd,
        cancel_at_period_end: Boolean(subscription.cancel_at_period_end),
      },
      clearCoupon: false,
      expectedCurrentSubscriptionId,
      snapshotAt,
    });

    if (reconcileOutcome !== "synced") {
      throw new Error(`Failed to backfill subscription record: ${reconcileOutcome}`);
    }

    await store.clearQuotaOverrides(profile.id);
    logStep("Subscription, role, and quota overrides reconciled");

    return new Response(
      JSON.stringify({
        success: true,
        message: `Backfilled ${plan.name} subscription for ${email}`,
        subscription: {
          user_id: profile.id,
          plan: plan.name,
          stripe_subscription_id: subscription.id,
          period_end: periodEnd,
        },
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    logStep("ERROR", { message: errorMessage });
    return new Response(
      JSON.stringify({ error: errorMessage }),
      {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }
});
