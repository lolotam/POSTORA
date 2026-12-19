import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@18.5.0";
import { buildSafeErrorDiagnostics } from "../_shared/billingLogRedaction.ts";
import {
  type CheckoutCoupon,
  type CheckoutPlan,
  type CheckoutProfile,
  type CheckoutStore,
  type CheckoutUserSubscription,
  type StripeCheckoutClient,
} from "./checkoutHandler.ts";
import { handleStripeCheckoutHttpRequest } from "./requestHandler.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY");

const logStep = (step: string, details?: unknown) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[STRIPE-CHECKOUT] ${step}${detailsStr}`);
};

function createSupabaseCheckoutStore(
  supabase: SupabaseClient,
  safeLogStep: (step: string, details?: unknown) => void,
): CheckoutStore {
  return {
    async findPlanById(planId: string): Promise<CheckoutPlan | null> {
      const { data, error } = await supabase
        .from("subscription_plans")
        .select("id, slug, name")
        .eq("id", planId)
        .maybeSingle();

      if (error) throw new Error("Failed to load plan");
      return (data as CheckoutPlan | null) ?? null;
    },

    async findProfileByUserId(userId: string): Promise<CheckoutProfile | null> {
      const { data, error } = await supabase
        .from("profiles")
        .select("email, full_name")
        .eq("id", userId)
        .maybeSingle();

      if (error) throw new Error("Failed to load profile");
      return (data as CheckoutProfile | null) ?? null;
    },

    async findUserSubscriptions(userId: string): Promise<CheckoutUserSubscription[]> {
      const { data, error } = await supabase
        .from("user_subscriptions")
        .select("stripe_customer_id, stripe_subscription_id")
        .eq("user_id", userId);

      if (error) throw new Error("Failed to load user subscriptions");
      return (data as CheckoutUserSubscription[] | null) ?? [];
    },

    async findActiveCouponByCode(code: string): Promise<CheckoutCoupon | null> {
      const { data, error } = await supabase
        .from("coupons")
        .select("*")
        .eq("code", code)
        .eq("is_active", true)
        .maybeSingle();

      if (error) throw new Error("Coupon lookup failed");
      return (data as CheckoutCoupon | null) ?? null;
    },

    async incrementCouponUses(couponId: string, nextUses: number): Promise<void> {
      const { error } = await supabase
        .from("coupons")
        .update({ current_uses: nextUses })
        .eq("id", couponId);

      if (error) {
        safeLogStep("Failed to increment coupon usage", {
          couponId,
          ...buildSafeErrorDiagnostics(error),
        });
      }
    },
  };
}

Deno.serve(async (req) => {
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  return await handleStripeCheckoutHttpRequest(req, {
    hasStripeConfigured: Boolean(STRIPE_SECRET_KEY),
    createStripeClient: () =>
      new Stripe(STRIPE_SECRET_KEY!, {
        apiVersion: "2025-08-27.basil",
      }) as unknown as StripeCheckoutClient,
    authenticateUser: async (token) => {
      const { data: { user }, error } = await supabase.auth.getUser(token);
      if (error || !user) return null;
      return { id: user.id, email: user.email };
    },
    createStore: (safeLogStep) => createSupabaseCheckoutStore(supabase, safeLogStep),
    logStep,
  });
});
