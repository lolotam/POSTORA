import {
  buildSafeErrorDiagnostics,
  createEmailScrubbedLogStep,
  maskEmail,
  scrubEmailsFromMessage,
} from "../_shared/billingLogRedaction.ts";
import {
  createOperationBudget,
  isRequestTimeoutError,
  type OperationBudget,
} from "../_shared/requestBudget.ts";
import type { UserSubscriptionHistoryClient } from "./offerEligibility.ts";
import {
  checkUserSubscriptionStatus,
  DEFAULT_STRIPE_REQUEST_BUDGET_MS,
  normalizeRecognizedPlanSlug,
  type CheckSubscriptionResponse,
  type CheckSubscriptionStripeClient,
} from "./subscriptionStatusCheck.ts";

export { scrubEmailsFromMessage };

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

export const PRICE_CATALOG_TIMEOUT_MS = 2_000;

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
  maxStripeCalls?: number;
  priceCatalogTimeoutMs?: number;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
    status,
  });
}

class PriceCatalogTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Price catalog lookup timed out after ${timeoutMs}ms`);
    this.name = "PriceCatalogTimeoutError";
  }
}

async function parseOptionalJsonBodyWithBudget(
  req: Request,
  budget: OperationBudget,
): Promise<{ include_offer_eligibility?: unknown } | null> {
  if (!req.body) {
    budget.checkBudget();
    return null;
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const activeReader = req.body.getReader();
    reader = activeReader;
    return await budget.run(async () => {
      const decoder = new TextDecoder();
      let text = "";
      while (true) {
        const { done, value } = await activeReader.read();
        if (done) break;
        if (value) {
          text += decoder.decode(value, { stream: true });
        }
      }
      text += decoder.decode();
      const trimmed = text.trim();
      if (!trimmed) {
        return null;
      }
      return JSON.parse(trimmed) as { include_offer_eligibility?: unknown } | null;
    });
  } catch (error) {
    // Only treat genuine empty/malformed JSON as null; deadline exhaustion must fail closed.
    if (isRequestTimeoutError(error)) {
      void reader?.cancel().catch(() => {});
      throw error;
    }
    budget.checkBudget();
    return null;
  } finally {
    try {
      reader?.releaseLock();
    } catch {
      // Ignore if the reader lock was already released or is still settling.
    }
  }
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
      logStep?.(
        "Price catalog lookup failed, falling back to static map",
        buildSafeErrorDiagnostics(error),
      );
      return undefined;
    }

    const mapping: Record<string, string> = {};
    for (const row of data ?? []) {
      const priceId = typeof row.stripe_price_id === "string" ? row.stripe_price_id.trim() : "";
      const joined = Array.isArray(row.subscription_plans)
        ? row.subscription_plans[0]
        : row.subscription_plans;
      const slug = normalizeRecognizedPlanSlug(joined?.slug);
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
    logStep?.(
      "Price catalog lookup threw, falling back to static map",
      buildSafeErrorDiagnostics(error),
    );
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
  const safeLogStep = createEmailScrubbedLogStep(
    deps.logStep,
    () => userEmailForRedaction,
  );

  try {
    const getNowMs = deps.getNowMs ?? (() => Date.now());
    const requestBudgetMs = deps.requestBudgetMs ?? DEFAULT_STRIPE_REQUEST_BUDGET_MS;
    const requestStartMs = getNowMs();
    const budget = createOperationBudget({
      budgetMs: requestBudgetMs,
      startMs: requestStartMs,
      getNowMs,
      timeoutMessage: `Stripe subscription check timeout: exceeded ${requestBudgetMs}ms request budget`,
    });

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
    const { data: claimsData, error: claimsError } = await budget.run(() =>
      supabaseClient.auth.getClaims(token)
    );

    if (claimsError || !claimsData?.claims) {
      safeLogStep("JWT validation failed", buildSafeErrorDiagnostics(claimsError));
      return jsonResponse({ error: "Unauthorized: invalid token" }, 401);
    }

    const rawSub = claimsData.claims.sub;
    const userId = typeof rawSub === "string" ? rawSub.trim() : "";
    if (!userId) {
      safeLogStep("User ID not found in claims");
      return jsonResponse({ error: "Unauthorized: invalid token" }, 401);
    }

    const rawEmail = claimsData.claims.email;
    const userEmail = typeof rawEmail === "string" ? rawEmail.trim() : "";
    if (!userEmail) {
      safeLogStep("User email not found in claims", { userId });
      return jsonResponse({ error: "Unauthorized: user email not available" }, 401);
    }

    userEmailForRedaction = userEmail;
    safeLogStep("User authenticated", { userId, email: maskEmail(userEmail) });

    const body = await parseOptionalJsonBodyWithBudget(req, budget);
    const includeOfferEligibility = body?.include_offer_eligibility === true;

    if (!deps.hasStripeConfigured) {
      budget.checkBudget();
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

    budget.checkBudget();
    const catalogTimeoutMs = Math.min(
      deps.priceCatalogTimeoutMs ?? PRICE_CATALOG_TIMEOUT_MS,
      budget.remainingMs(),
    );
    const priceToPlanSlug = deps.createServiceRoleClient
      ? await loadPriceToPlanSlugCatalog(
        deps.createServiceRoleClient(),
        safeLogStep,
        catalogTimeoutMs,
      )
      : undefined;

    budget.checkBudget();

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
      ...(deps.maxStripeCalls !== undefined ? { maxStripeCalls: deps.maxStripeCalls } : {}),
      getNowMs,
      logStep: safeLogStep,
    });

    return jsonResponse(result, 200);
  } catch (error) {
    const diagnostics = buildSafeErrorDiagnostics(error, userEmailForRedaction);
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
