import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";
import Stripe from "https://esm.sh/stripe@18.5.0";
import {
  checkFirstMonthOfferEligibility,
  type StripePromoClient,
} from "../stripe-checkout/firstMonthOffer.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY");

const logStep = (step: string, details?: unknown) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[CHECK-SUBSCRIPTION] ${step}${detailsStr}`);
};

async function resolveFirstMonthOfferStatus(params: {
  supabaseClient: SupabaseClient;
  stripe: Stripe;
  userId: string;
  customerIds: readonly string[];
}): Promise<{ first_month_offer_eligible: boolean; promo_remaining_slots: number }> {
  try {
    const { data: dbSubs, error: dbSubsError } = await params.supabaseClient
      .from("user_subscriptions")
      .select("stripe_customer_id, stripe_subscription_id")
      .eq("user_id", params.userId);

    if (dbSubsError) {
      logStep("DB subscription history lookup failed, failing closed on offer", {
        error: dbSubsError.message,
      });
      return { first_month_offer_eligible: false, promo_remaining_slots: 0 };
    }

    const rows = (dbSubs as Array<{
      stripe_customer_id: string | null;
      stripe_subscription_id: string | null;
    }> | null) ?? [];

    const hasDbStripeSubscription = rows.some((row) => Boolean(row.stripe_subscription_id));
    const mergedCustomerIds = Array.from(
      new Set([
        ...params.customerIds,
        ...rows
          .map((row) => row.stripe_customer_id)
          .filter((id): id is string => typeof id === "string" && id.trim().length > 0),
      ]),
    );

    const eligibility = await checkFirstMonthOfferEligibility({
      stripe: params.stripe as unknown as Pick<StripePromoClient, "subscriptions">,
      customerIds: mergedCustomerIds,
      hasDbStripeSubscription,
    });

    return {
      first_month_offer_eligible: eligibility.eligible,
      promo_remaining_slots: eligibility.remainingSlots,
    };
  } catch (err) {
    logStep("First-month offer eligibility check failed, failing closed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { first_month_offer_eligible: false, promo_remaining_slots: 0 };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    logStep("Function started");

    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      logStep("Missing or invalid Authorization header");
      return new Response(JSON.stringify({ error: "Unauthorized: missing Authorization header" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 401,
      });
    }

    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) {
      logStep("Missing bearer token");
      return new Response(JSON.stringify({ error: "Unauthorized: missing bearer token" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 401,
      });
    }

    // Signing-keys compatible JWT validation using getClaims
    const supabaseClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });

    const { data: claimsData, error: claimsError } = await supabaseClient.auth.getClaims(token);

    if (claimsError || !claimsData?.claims) {
      logStep("JWT validation failed", { error: claimsError?.message });
      return new Response(JSON.stringify({ error: "Unauthorized: invalid token" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 401,
      });
    }

    const userId = claimsData.claims.sub as string;
    const userEmail = claimsData.claims.email as string;

    if (!userEmail) {
      logStep("User email not found in claims", { userId });
      return new Response(JSON.stringify({ error: "Unauthorized: user email not available" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 401,
      });
    }

    logStep("User authenticated", { userId, email: userEmail });

    if (!STRIPE_SECRET_KEY) {
      logStep("Stripe not configured, returning stripe_unavailable");
      return new Response(
        JSON.stringify({
          subscribed: null,
          stripe_unavailable: true,
          first_month_offer_eligible: false,
          promo_remaining_slots: 0,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 },
      );
    }

    const stripe = new Stripe(STRIPE_SECRET_KEY, {
      apiVersion: "2025-08-27.basil",
    });

    const customers = await stripe.customers.list({ email: userEmail, limit: 100 });
    const customerIds = customers.data.map((c: Stripe.Customer) => c.id);

    if (customers.data.length === 0) {
      logStep("No customer found, returning unsubscribed");
      const offerStatus = await resolveFirstMonthOfferStatus({
        supabaseClient,
        stripe,
        userId,
        customerIds: [],
      });
      return new Response(
        JSON.stringify({
          subscribed: false,
          ...offerStatus,
        }),
        {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
          status: 200,
        },
      );
    }

    const customerId = customers.data[0].id;
    logStep("Found Stripe customer", { customerId });

    const subscriptions = await stripe.subscriptions.list({
      customer: customerId,
      status: "active",
      limit: 1,
    });

    const hasActiveSub = subscriptions.data.length > 0;
    let productId = null;
    let priceId = null;
    let subscriptionEnd = null;
    let cancelAtPeriodEnd = false;

    if (hasActiveSub) {
      const subscription = subscriptions.data[0];

      // Safely handle the date conversion
      try {
        const endTimestamp = subscription.current_period_end;
        if (endTimestamp && typeof endTimestamp === "number") {
          subscriptionEnd = new Date(endTimestamp * 1000).toISOString();
        }
      } catch (dateError) {
        logStep("Date conversion error", { error: String(dateError) });
      }

      cancelAtPeriodEnd = subscription.cancel_at_period_end || false;
      priceId = subscription.items.data[0]?.price?.id;
      productId = subscription.items.data[0]?.price?.product;

      logStep("Active subscription found", {
        subscriptionId: subscription.id,
        endDate: subscriptionEnd,
        cancelAtPeriodEnd,
        productId,
        priceId,
      });
    } else {
      logStep("No active subscription found");
    }

    const offerStatus = hasActiveSub
      ? { first_month_offer_eligible: false, promo_remaining_slots: 0 }
      : await resolveFirstMonthOfferStatus({
        supabaseClient,
        stripe,
        userId,
        customerIds,
      });

    return new Response(
      JSON.stringify({
        subscribed: hasActiveSub,
        product_id: productId,
        price_id: priceId,
        subscription_end: subscriptionEnd,
        cancel_at_period_end: cancelAtPeriodEnd,
        ...offerStatus,
      }),
      {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      },
    );
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logStep("ERROR", { message: errorMessage });
    return new Response(JSON.stringify({ error: errorMessage }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 500,
    });
  }
});
