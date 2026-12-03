import { createClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";
import Stripe from "https://esm.sh/stripe@18.5.0";
import { sanitizeErrorMessage } from "../_shared/errorSanitizer.ts";
import type { UserSubscriptionHistoryClient } from "./offerEligibility.ts";
import {
  checkUserSubscriptionStatus,
  maskEmail,
  type CheckSubscriptionStripeClient,
} from "./subscriptionStatusCheck.ts";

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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  let userEmailForRedaction: string | undefined;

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

    userEmailForRedaction = userEmail;
    logStep("User authenticated", { userId, email: maskEmail(userEmail) });

    const body = await req.json().catch(() => null);
    const includeOfferEligibility = body?.include_offer_eligibility === true;

    if (!STRIPE_SECRET_KEY) {
      logStep("Stripe not configured, returning stripe_unavailable");
      return new Response(
        JSON.stringify({
          subscribed: null,
          stripe_unavailable: true,
          ...(includeOfferEligibility
            ? { first_month_offer_eligible: false, promo_remaining_slots: 0 }
            : {}),
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 },
      );
    }

    const stripe = new Stripe(STRIPE_SECRET_KEY, {
      apiVersion: "2025-08-27.basil",
      timeout: 15_000,
    });

    const result = await checkUserSubscriptionStatus({
      supabaseClient: supabaseClient as unknown as UserSubscriptionHistoryClient,
      stripe: stripe as unknown as CheckSubscriptionStripeClient,
      userId,
      userEmail,
      includeOfferEligibility,
      logStep,
    });

    return new Response(JSON.stringify(result), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 200,
    });
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const safeLogMessage = userEmailForRedaction
      ? rawMessage.split(userEmailForRedaction).join(maskEmail(userEmailForRedaction))
      : rawMessage;
    logStep("ERROR", { message: safeLogMessage });
    return new Response(JSON.stringify({ error: sanitizeErrorMessage(error) }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 500,
    });
  }
});
