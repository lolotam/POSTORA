import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@18.5.0";

import { claimEvent, completeEvent, failEvent, ignoreEvent } from "./eventLedger.ts";
import { handleStripeEvent } from "./handlers.ts";
import type { StripeSubscriptionLike } from "./metadata.ts";
import { handleWebhookRequest } from "./requestHandler.ts";
import { createSupabaseSubscriptionStore } from "./supabaseSubscriptionStore.ts";
import { verifyStripeEvent } from "./verifyEvent.ts";

const OUTBOUND_FETCH_TIMEOUT_MS = 10_000;
const STRIPE_API_TIMEOUT_MS = 15_000;

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY");
const STRIPE_WEBHOOK_SECRET = Deno.env.get("STRIPE_WEBHOOK_SECRET");

const logStep = (step: string, details?: unknown) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[STRIPE-WEBHOOK] ${step}${detailsStr}`);
};

// Helper to log webhook events to system_logs
async function logWebhookEvent(
  supabase: SupabaseClient,
  level: "info" | "warn" | "error",
  eventType: string,
  message: string,
  metadata?: Record<string, unknown>,
  userId?: string,
): Promise<void> {
  try {
    // Enrich metadata with user context if userId is available
    let enrichedMetadata = metadata || {};
    if (userId) {
      try {
        const { data: profile } = await supabase
          .from("profiles")
          .select("email, full_name")
          .eq("id", userId)
          .maybeSingle();
        if (profile) {
          enrichedMetadata = {
            ...enrichedMetadata,
            user: { email: profile.email, full_name: profile.full_name },
          };
        }
      } catch {
        /* skip enrichment on error */
      }
    }

    await supabase.from("system_logs").insert({
      level,
      source: "stripe-webhook",
      category: "payment",
      message: `[${eventType}] ${message}`,
      user_id: userId || null,
      metadata: enrichedMetadata,
    });
  } catch (error) {
    console.error("Failed to log webhook event:", error);
  }
}

// Helper to send admin alert for critical failures
async function sendWebhookFailureAlert(
  eventType: string,
  errorMessage: string,
  eventId?: string,
): Promise<void> {
  try {
    const response = await fetch(
      `${SUPABASE_URL}/functions/v1/send-subscription-email`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        },
        signal: AbortSignal.timeout(OUTBOUND_FETCH_TIMEOUT_MS),
        body: JSON.stringify({
          type: "webhook_failure",
          email: "admin@postora.cloud", // Admin email for alerts
          data: {
            event_type: eventType,
            error_message: errorMessage,
            event_id: eventId,
            timestamp: new Date().toISOString(),
          },
        }),
      },
    );

    if (!response.ok) {
      console.error("Failed to send webhook failure alert");
    }
  } catch (error) {
    console.error("Error sending webhook failure alert:", error);
  }
}

// Helper to send subscription emails
async function sendSubscriptionEmail(
  type: string,
  userId: string,
  data: Record<string, unknown>,
): Promise<void> {
  try {
    const response = await fetch(
      `${SUPABASE_URL}/functions/v1/send-subscription-email`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        },
        signal: AbortSignal.timeout(OUTBOUND_FETCH_TIMEOUT_MS),
        body: JSON.stringify({ type, user_id: userId, data }),
      },
    );

    if (!response.ok) {
      const error = await response.text();
      console.error("Failed to send email:", error);
    } else {
      logStep(`Sent ${type} email to user ${userId}`);
    }
  } catch (error) {
    console.error("Error sending email:", error);
  }
}

function isStripeNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { statusCode?: number; code?: string };
  return err.statusCode === 404 || err.code === "resource_missing";
}

async function listAllCustomerSubscriptions(
  stripe: Stripe,
  customerId: string,
): Promise<StripeSubscriptionLike[]> {
  const subscriptions: StripeSubscriptionLike[] = [];
  let startingAfter: string | undefined;

  while (true) {
    const page = await stripe.subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    subscriptions.push(...page.data);
    if (!page.has_more || page.data.length === 0) break;
    startingAfter = page.data[page.data.length - 1].id;
  }

  return subscriptions;
}

Deno.serve(async (req) => {
  const hasConfig = Boolean(STRIPE_WEBHOOK_SECRET && STRIPE_SECRET_KEY);
  if (!hasConfig) {
    return await handleWebhookRequest(req, {
      hasConfig: false,
      verifyEvent: () => Promise.reject(new Error("unconfigured")),
      claimEvent: () => Promise.reject(new Error("unconfigured")),
      completeEvent: () => Promise.resolve(),
      ignoreEvent: () => Promise.resolve(),
      failEvent: () => Promise.resolve(),
      handleEvent: () => Promise.reject(new Error("unconfigured")),
      logStep,
      logWebhookEvent: () => Promise.resolve(),
      sendFailureAlert: () => Promise.resolve(),
    });
  }

  const stripe = new Stripe(STRIPE_SECRET_KEY!, {
    apiVersion: "2025-08-27.basil",
    timeout: STRIPE_API_TIMEOUT_MS,
  });
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  const store = createSupabaseSubscriptionStore(supabase);

  return await handleWebhookRequest(req, {
    hasConfig: true,
    verifyEvent: (body, signature) =>
      verifyStripeEvent(stripe, body, signature, STRIPE_WEBHOOK_SECRET!),
    claimEvent: (eventId, eventType) => claimEvent(supabase, eventId, eventType),
    completeEvent: (eventId, attempts) => completeEvent(supabase, eventId, attempts),
    ignoreEvent: (eventId, attempts, reason) => ignoreEvent(supabase, eventId, attempts, reason),
    failEvent: (eventId, attempts, message) => failEvent(supabase, eventId, attempts, message),
    handleEvent: (event, attempts) =>
      handleStripeEvent(
        {
          store,
          retrieveSubscription: (id) => stripe.subscriptions.retrieve(id),
          lookup: {
            retrieveSubscription: async (id) => {
              try {
                return await stripe.subscriptions.retrieve(id);
              } catch (err) {
                if (isStripeNotFound(err)) return null;
                throw err;
              }
            },
            listCustomerSubscriptions: (customerId) =>
              listAllCustomerSubscriptions(stripe, customerId),
          },
          sendEmail: sendSubscriptionEmail,
          log: logStep,
        },
        event,
        attempts,
      ),
    logStep,
    logWebhookEvent: (level, eventType, message, metadata, userId) =>
      logWebhookEvent(supabase, level, eventType, message, metadata, userId),
    sendFailureAlert: sendWebhookFailureAlert,
  });
});
