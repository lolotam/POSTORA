import { createClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";
import Stripe from "https://esm.sh/stripe@18.5.0";
import type { StripeCheckoutClient } from "./checkoutHandler.ts";
import {
  createSupabaseCheckoutStore,
  handleStripeCheckoutHttpRequest,
  type CheckoutAuthClient,
  type CheckoutSupabaseTableClient,
} from "./requestHandler.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY");

const logStep = (step: string, details?: unknown) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[STRIPE-CHECKOUT] ${step}${detailsStr}`);
};

Deno.serve((req) =>
  handleStripeCheckoutHttpRequest(req, {
    hasStripeConfigured: Boolean(STRIPE_SECRET_KEY),
    createStripeClient: () =>
      new Stripe(STRIPE_SECRET_KEY!, {
        apiVersion: "2025-08-27.basil",
        timeout: 15_000,
      }) as unknown as StripeCheckoutClient,
    createUserClient: (authHeader) =>
      createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        global: { headers: { Authorization: authHeader } },
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      }) as unknown as CheckoutAuthClient,
    createStore: (safeLogStep) => {
      const serviceRoleClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      }) as unknown as CheckoutSupabaseTableClient;
      return createSupabaseCheckoutStore(serviceRoleClient, safeLogStep);
    },
    logStep,
  })
);
