import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@18.5.0";
import {
  handleCheckoutRequest,
  type CheckoutCoupon,
  type CheckoutPlan,
  type CheckoutProfile,
  type CheckoutRequestBody,
  type CheckoutStore,
  type CheckoutUserSubscription,
  type StripeCheckoutClient,
} from "./checkoutHandler.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY");

const logStep = (step: string, details?: unknown) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[STRIPE-CHECKOUT] ${step}${detailsStr}`);
};

function createSupabaseCheckoutStore(
  supabase: SupabaseClient,
): CheckoutStore {
  return {
    async findPlanById(planId: string): Promise<CheckoutPlan | null> {
      const { data, error } = await supabase
        .from("subscription_plans")
        .select("id, slug, name")
        .eq("id", planId)
        .maybeSingle();

      if (error) throw new Error(`Failed to load plan: ${error.message}`);
      return (data as CheckoutPlan | null) ?? null;
    },

    async findProfileByUserId(userId: string): Promise<CheckoutProfile | null> {
      const { data, error } = await supabase
        .from("profiles")
        .select("email, full_name")
        .eq("id", userId)
        .maybeSingle();

      if (error) throw new Error(`Failed to load profile: ${error.message}`);
      return (data as CheckoutProfile | null) ?? null;
    },

    async findUserSubscriptions(userId: string): Promise<CheckoutUserSubscription[]> {
      const { data, error } = await supabase
        .from("user_subscriptions")
        .select("stripe_customer_id, stripe_subscription_id")
        .eq("user_id", userId);

      if (error) throw new Error(`Failed to load user subscriptions: ${error.message}`);
      return (data as CheckoutUserSubscription[] | null) ?? [];
    },

    async findActiveCouponByCode(code: string): Promise<CheckoutCoupon | null> {
      const { data, error } = await supabase
        .from("coupons")
        .select("*")
        .eq("code", code)
        .eq("is_active", true)
        .maybeSingle();

      if (error) throw new Error(`Coupon lookup failed: ${error.message}`);
      return (data as CheckoutCoupon | null) ?? null;
    },

    async incrementCouponUses(couponId: string, nextUses: number): Promise<void> {
      const { error } = await supabase
        .from("coupons")
        .update({ current_uses: nextUses })
        .eq("id", couponId);

      if (error) {
        logStep("Failed to increment coupon usage", { couponId, error: error.message });
      }
    },
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    logStep("Function started");

    if (!STRIPE_SECRET_KEY) {
      throw new Error("Stripe is not configured. Please add STRIPE_SECRET_KEY to your secrets.");
    }

    const stripe = new Stripe(STRIPE_SECRET_KEY, {
      apiVersion: "2025-08-27.basil",
    });

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      throw new Error("No authorization header");
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    const token = authHeader.replace("Bearer ", "");
    const { data: { user }, error: userError } = await supabase.auth.getUser(token);

    if (userError || !user) {
      throw new Error("Invalid user token");
    }

    logStep("User authenticated", { userId: user.id, email: user.email });

    const body = (await req.json()) as CheckoutRequestBody;
    const origin = req.headers.get("origin") || "https://postora.cloud";

    const result = await handleCheckoutRequest(
      {
        stripe: stripe as unknown as StripeCheckoutClient,
        store: createSupabaseCheckoutStore(supabase),
        logStep,
      },
      {
        user: { id: user.id, email: user.email },
        body,
        origin,
      },
    );

    return new Response(JSON.stringify(result), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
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
