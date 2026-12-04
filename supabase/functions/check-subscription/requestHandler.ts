import { sanitizeErrorMessage } from "../_shared/errorSanitizer.ts";
import type { UserSubscriptionHistoryClient } from "./offerEligibility.ts";
import {
  checkUserSubscriptionStatus,
  maskEmail,
  type CheckSubscriptionResponse,
  type CheckSubscriptionStripeClient,
} from "./subscriptionStatusCheck.ts";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

export interface PriceCatalogRow {
  stripe_price_id?: string | null;
  subscription_plans?:
    | { slug?: string | null }
    | Array<{ slug?: string | null }>
    | null;
}

export interface PriceCatalogClient {
  from(table: "subscription_plan_prices"): {
    select(columns: string): PromiseLike<{
      data: PriceCatalogRow[] | null;
      error: { message: string } | null;
    }>;
  };
}

export interface AuthenticatedSupabaseClient extends UserSubscriptionHistoryClient {
  auth: {
    getClaims(token: string): Promise<{
      data: { claims?: Record<string, unknown> | null } | null;
      error: { message: string } | null;
    }>;
  };
}

export interface CheckSubscriptionHandlerDeps {
  createUserClient: (authHeader: string) => AuthenticatedSupabaseClient;
  createServiceRoleClient?: () => PriceCatalogClient;
  hasStripeConfigured: boolean;
  createStripeClient: () => CheckSubscriptionStripeClient;
  logStep: (step: string, details?: unknown) => void;
  checkStatus?: (
    input: Parameters<typeof checkUserSubscriptionStatus>[0],
  ) => Promise<CheckSubscriptionResponse>;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
    status,
  });
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null && "message" in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === "string") return msg;
  }
  return String(error);
}

/**
 * Scrubs all email addresses (plus any known caller email regardless of format)
 * from an error message before logging or sanitizing for the client response.
 */
export function scrubEmailsFromMessage(
  message: string,
  knownEmail?: string,
): string {
  let scrubbed = message.replace(EMAIL_PATTERN, (match) => maskEmail(match));
  if (knownEmail) {
    const escaped = knownEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    scrubbed = scrubbed.replace(new RegExp(escaped, "gi"), maskEmail(knownEmail));
  }
  return scrubbed;
}

/**
 * Loads the canonical `stripe_price_id -> plan_slug` catalog from `subscription_plan_prices`.
 * Fails open to `undefined` (falling back to static `PRICE_TO_PLAN_SLUG`) on any error.
 */
export async function loadPriceToPlanSlugCatalog(
  serviceRoleClient: PriceCatalogClient,
  logStep?: (step: string, details?: unknown) => void,
): Promise<Readonly<Record<string, string>> | undefined> {
  try {
    const { data, error } = await serviceRoleClient
      .from("subscription_plan_prices")
      .select("stripe_price_id, subscription_plans(slug)");

    if (error) {
      logStep?.("Price catalog lookup failed, falling back to static map", {
        error: error.message,
      });
      return undefined;
    }

    const mapping: Record<string, string> = {};
    for (const row of data ?? []) {
      const priceId = typeof row.stripe_price_id === "string" ? row.stripe_price_id.trim() : "";
      const joined = Array.isArray(row.subscription_plans)
        ? row.subscription_plans[0]
        : row.subscription_plans;
      const slug = typeof joined?.slug === "string" ? joined.slug.trim().toLowerCase() : "";
      if (priceId && slug) {
        mapping[priceId] = slug;
      }
    }

    return Object.keys(mapping).length > 0 ? mapping : undefined;
  } catch (error) {
    logStep?.("Price catalog lookup threw, falling back to static map", {
      error: extractErrorMessage(error),
    });
    return undefined;
  }
}

export async function handleCheckSubscriptionRequest(
  req: Request,
  deps: CheckSubscriptionHandlerDeps,
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  let userEmailForRedaction: string | undefined;
  const safeLogStep = (step: string, details?: unknown) => {
    const safeStep = scrubEmailsFromMessage(step, userEmailForRedaction);
    if (details === undefined) {
      deps.logStep(safeStep);
      return;
    }
    try {
      const serialized = JSON.stringify(details);
      if (serialized === undefined) {
        deps.logStep(safeStep);
        return;
      }
      const scrubbed = scrubEmailsFromMessage(serialized, userEmailForRedaction);
      try {
        deps.logStep(safeStep, JSON.parse(scrubbed));
      } catch {
        deps.logStep(safeStep, scrubbed);
      }
    } catch {
      deps.logStep(safeStep, scrubEmailsFromMessage(String(details), userEmailForRedaction));
    }
  };

  try {
    safeLogStep("Function started");

    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      safeLogStep("Missing or invalid Authorization header");
      return jsonResponse({ error: "Unauthorized: missing Authorization header" }, 401);
    }

    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) {
      safeLogStep("Missing bearer token");
      return jsonResponse({ error: "Unauthorized: missing bearer token" }, 401);
    }

    const supabaseClient = deps.createUserClient(authHeader);
    const { data: claimsData, error: claimsError } = await supabaseClient.auth.getClaims(token);

    if (claimsError || !claimsData?.claims) {
      safeLogStep("JWT validation failed", { error: claimsError?.message });
      return jsonResponse({ error: "Unauthorized: invalid token" }, 401);
    }

    const userId = claimsData.claims.sub as string;
    const userEmail = claimsData.claims.email as string;

    if (!userEmail) {
      safeLogStep("User email not found in claims", { userId });
      return jsonResponse({ error: "Unauthorized: user email not available" }, 401);
    }

    userEmailForRedaction = userEmail;
    safeLogStep("User authenticated", { userId, email: maskEmail(userEmail) });

    const body = await req.json().catch(() => null);
    const includeOfferEligibility = body?.include_offer_eligibility === true;

    if (!deps.hasStripeConfigured) {
      safeLogStep("Stripe not configured, returning stripe_unavailable");
      return jsonResponse(
        {
          subscribed: null,
          stripe_unavailable: true,
          ...(includeOfferEligibility
            ? { first_month_offer_eligible: false, promo_remaining_slots: 0 }
            : {}),
        },
        200,
      );
    }

    const priceToPlanSlug = deps.createServiceRoleClient
      ? await loadPriceToPlanSlugCatalog(deps.createServiceRoleClient(), safeLogStep)
      : undefined;

    const runStatusCheck = deps.checkStatus ?? checkUserSubscriptionStatus;
    const result = await runStatusCheck({
      supabaseClient,
      stripe: deps.createStripeClient(),
      userId,
      userEmail,
      includeOfferEligibility,
      priceToPlanSlug,
      logStep: safeLogStep,
    });

    return jsonResponse(result, 200);
  } catch (error) {
    const rawMessage = extractErrorMessage(error);
    const safeMessage = scrubEmailsFromMessage(rawMessage, userEmailForRedaction);
    safeLogStep("ERROR", { message: safeMessage });
    const scrubbedError = new Error(safeMessage);
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      typeof (error as { code?: unknown }).code === "string"
    ) {
      (scrubbedError as Error & { code?: string }).code = (error as { code: string }).code;
    }
    return jsonResponse({ error: sanitizeErrorMessage(scrubbedError) }, 500);
  }
}
