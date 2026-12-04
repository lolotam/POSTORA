import type { UserSubscriptionHistoryClient } from "./offerEligibility.ts";
import {
  checkUserSubscriptionStatus,
  DEFAULT_STRIPE_REQUEST_BUDGET_MS,
  maskEmail,
  type CheckSubscriptionResponse,
  type CheckSubscriptionStripeClient,
} from "./subscriptionStatusCheck.ts";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

export const PRICE_CATALOG_TIMEOUT_MS = 2_000;

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

export interface PriceCatalogRow {
  stripe_price_id?: string | null;
  subscription_plans?:
    | { slug?: string | null }
    | Array<{ slug?: string | null }>
    | null;
}

export interface PriceCatalogQuery extends PromiseLike<{
  data: PriceCatalogRow[] | null;
  error: { message: string } | null;
}> {
  abortSignal?(signal: AbortSignal): PriceCatalogQuery;
}

export interface PriceCatalogClient {
  from(table: "subscription_plan_prices"): {
    select(columns: string): PriceCatalogQuery;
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
  getNowMs?: () => number;
  requestBudgetMs?: number;
  priceCatalogTimeoutMs?: number;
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

class PriceCatalogTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Price catalog lookup timed out after ${timeoutMs}ms`);
    this.name = "PriceCatalogTimeoutError";
  }
}

function isTimeoutError(error: unknown, message: string): boolean {
  if (error && typeof error === "object") {
    const err = error as { name?: unknown; code?: unknown };
    if (err.name === "AbortError" || err.name === "TimeoutError") return true;
    if (err.code === "57014" || err.code === "ETIMEDOUT" || err.code === "ECONNABORTED") {
      return true;
    }
  }
  return /\b(timeout|timed out|deadline)\b/i.test(message);
}

function buildSafeErrorDiagnostics(error: unknown): {
  code?: string;
  name?: string;
  timedOut: boolean;
} {
  const code =
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined;
  const name = error instanceof Error
    ? error.name
    : error &&
        typeof error === "object" &&
        "name" in error &&
        typeof (error as { name?: unknown }).name === "string"
      ? (error as { name: string }).name
      : undefined;
  return {
    ...(code ? { code } : {}),
    ...(name ? { name } : {}),
    timedOut: isTimeoutError(error, extractErrorMessage(error)),
  };
}

/**
 * Loads the canonical `stripe_price_id -> plan_slug` catalog from `subscription_plan_prices`.
 * Bounded by `timeoutMs` via `AbortController` and fails open to `undefined`
 * (falling back to static `PRICE_TO_PLAN_SLUG`) on timeout or any error.
 */
export async function loadPriceToPlanSlugCatalog(
  serviceRoleClient: PriceCatalogClient,
  logStep?: (step: string, details?: unknown) => void,
  timeoutMs = PRICE_CATALOG_TIMEOUT_MS,
): Promise<Readonly<Record<string, string>> | undefined> {
  if (timeoutMs <= 0) {
    logStep?.("Price catalog lookup timed out, falling back to static map", { timeoutMs });
    return undefined;
  }

  const controller = new AbortController();
  let timerId: ReturnType<typeof setTimeout> | undefined;

  try {
    const baseQuery = serviceRoleClient
      .from("subscription_plan_prices")
      .select("stripe_price_id, subscription_plans(slug)");
    const query = typeof baseQuery.abortSignal === "function"
      ? baseQuery.abortSignal(controller.signal)
      : baseQuery;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timerId = setTimeout(() => {
        controller.abort();
        reject(new PriceCatalogTimeoutError(timeoutMs));
      }, timeoutMs);
    });

    const { data, error } = await Promise.race([Promise.resolve(query), timeoutPromise]);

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
    if (error instanceof PriceCatalogTimeoutError) {
      logStep?.("Price catalog lookup timed out, falling back to static map", { timeoutMs });
      return undefined;
    }
    logStep?.("Price catalog lookup threw, falling back to static map", {
      error: extractErrorMessage(error),
    });
    return undefined;
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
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

  const getNowMs = deps.getNowMs ?? (() => Date.now());
  const requestBudgetMs = deps.requestBudgetMs ?? DEFAULT_STRIPE_REQUEST_BUDGET_MS;
  const requestStartMs = getNowMs();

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

    const elapsedBeforeCatalog = Math.max(0, getNowMs() - requestStartMs);
    const remainingBeforeCatalog = Math.max(0, requestBudgetMs - elapsedBeforeCatalog);
    const catalogTimeoutMs = Math.min(
      deps.priceCatalogTimeoutMs ?? PRICE_CATALOG_TIMEOUT_MS,
      remainingBeforeCatalog,
    );
    const priceToPlanSlug = deps.createServiceRoleClient
      ? await loadPriceToPlanSlugCatalog(
        deps.createServiceRoleClient(),
        safeLogStep,
        catalogTimeoutMs,
      )
      : undefined;

    if (getNowMs() - requestStartMs >= requestBudgetMs) {
      throw new Error(
        `Stripe subscription check timeout: exceeded ${requestBudgetMs}ms request budget`,
      );
    }

    const runStatusCheck = deps.checkStatus ?? checkUserSubscriptionStatus;
    const result = await runStatusCheck({
      supabaseClient,
      stripe: deps.createStripeClient(),
      userId,
      userEmail,
      includeOfferEligibility,
      priceToPlanSlug,
      requestBudgetMs,
      requestStartMs,
      getNowMs,
      logStep: safeLogStep,
    });

    return jsonResponse(result, 200);
  } catch (error) {
    const diagnostics = buildSafeErrorDiagnostics(error);
    safeLogStep("ERROR", diagnostics);
    return jsonResponse(
      {
        error: diagnostics.timedOut
          ? "Subscription status check timed out. Please try again."
          : "Unable to verify subscription status. Please try again later.",
      },
      500,
    );
  }
}
