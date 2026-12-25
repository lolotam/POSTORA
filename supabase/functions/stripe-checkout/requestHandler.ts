import {
  buildSafeErrorDiagnostics,
  createEmailScrubbedLogStep,
  extractErrorMessage,
  isTimeoutError,
  maskEmail,
  scrubBillingText,
} from "../_shared/billingLogRedaction.ts";
import {
  createOperationBudget,
  isRequestTimeoutError,
  RequestBudgetError,
  type OperationBudget,
} from "../_shared/requestBudget.ts";
import {
  CHECKOUT_STRIPE_BUDGET_MS,
  CheckoutHistoryVerificationError,
  CheckoutUserError,
  handleCheckoutRequest,
  UNABLE_TO_VERIFY_HISTORY_ERROR,
  type CheckoutCoupon,
  type CheckoutDeps,
  type CheckoutPlan,
  type CheckoutProfile,
  type CheckoutRequestBody,
  type CheckoutResult,
  type CheckoutStore,
  type CheckoutUser,
  type CheckoutUserSubscription,
  type StripeCheckoutClient,
} from "./checkoutHandler.ts";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

export const CHECKOUT_REQUEST_TIMEOUT_ERROR =
  "Stripe checkout timed out. Please try again.";

export interface DbErrorLike {
  message?: string;
  code?: string;
}

export interface CheckoutAuthClient {
  auth: {
    getClaims(token: string): Promise<{
      data: { claims?: Record<string, unknown> | null } | null;
      error: DbErrorLike | null;
    }>;
  };
}

export interface CheckoutSupabaseTableClient {
  from(table: string): {
    select(
      columns: string,
      options?: { count?: "exact"; head?: boolean },
    ): {
      eq(column: string, value: unknown): {
        maybeSingle(): PromiseLike<{ data: unknown; error: DbErrorLike | null }>;
        eq(column2: string, value2: unknown): {
          maybeSingle(): PromiseLike<{ data: unknown; error: DbErrorLike | null }>;
        } & PromiseLike<{ data: unknown; count?: number | null; error: DbErrorLike | null }>;
      } & PromiseLike<{ data: unknown; error: DbErrorLike | null }>;
    };
    update(values: Record<string, unknown>): {
      eq(column: string, value: unknown): PromiseLike<{ error: DbErrorLike | null }>;
    };
  };
}

export interface StripeCheckoutHttpDeps {
  hasStripeConfigured: boolean;
  createStripeClient: () => StripeCheckoutClient;
  createUserClient?: (authHeader: string) => CheckoutAuthClient;
  authenticateUser?: (token: string) => Promise<{ id?: unknown; email?: unknown } | null>;
  createStore: (logStep: (step: string, details?: unknown) => void) => CheckoutStore;
  logStep: (step: string, details?: unknown) => void;
  getNowMs?: () => number;
  requestBudgetMs?: number;
  maxStripeCalls?: number;
  runCheckout?: (
    deps: CheckoutDeps,
    params: { user: CheckoutUser; body: CheckoutRequestBody; origin: string },
  ) => Promise<CheckoutResult>;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

export function createCheckoutStoreQueryError(
  safeMessage: string,
  dbError: DbErrorLike,
): Error & { code?: string } {
  const wrapped = new Error(safeMessage) as Error & { code?: string };
  if (typeof dbError.code === "string" && dbError.code.length > 0) {
    wrapped.code = dbError.code;
  }
  return wrapped;
}

export function createSupabaseCheckoutStore(
  supabase: CheckoutSupabaseTableClient,
  safeLogStep: (step: string, details?: unknown) => void,
): CheckoutStore {
  return {
    async findPlanById(planId: string): Promise<CheckoutPlan | null> {
      const { data, error } = await supabase
        .from("subscription_plans")
        .select("id, slug, name, price_monthly, price_yearly")
        .eq("id", planId)
        .maybeSingle();

      if (error) throw createCheckoutStoreQueryError("Failed to load plan", error);
      return (data as CheckoutPlan | null) ?? null;
    },

    async findProfileByUserId(userId: string): Promise<CheckoutProfile | null> {
      const { data, error } = await supabase
        .from("profiles")
        .select("full_name")
        .eq("id", userId)
        .maybeSingle();

      if (error) throw createCheckoutStoreQueryError("Failed to load profile", error);
      return (data as CheckoutProfile | null) ?? null;
    },

    async findUserSubscriptions(userId: string): Promise<CheckoutUserSubscription[]> {
      const { data, error } = await supabase
        .from("user_subscriptions")
        .select("stripe_customer_id, stripe_subscription_id")
        .eq("user_id", userId);

      if (error) throw createCheckoutStoreQueryError("Failed to load user subscriptions", error);
      return (data as CheckoutUserSubscription[] | null) ?? [];
    },

    async findActiveCouponByCode(code: string): Promise<CheckoutCoupon | null> {
      const { data, error } = await supabase
        .from("coupons")
        .select(
          "id, code, discount_type, discount_amount, trial_days, max_redemptions, total_redemptions, max_per_user, min_plan_value, applicable_plans, valid_from, expires_at",
        )
        .eq("code", code)
        .eq("is_active", true)
        .maybeSingle();

      if (error) throw createCheckoutStoreQueryError("Coupon lookup failed", error);
      return (data as CheckoutCoupon | null) ?? null;
    },

    async countUserCouponRedemptions(couponId: string, userId: string): Promise<number> {
      const { data, count, error } = await supabase
        .from("coupon_redemptions")
        .select("id", { count: "exact", head: true })
        .eq("coupon_id", couponId)
        .eq("user_id", userId);

      if (error) {
        throw createCheckoutStoreQueryError("Failed to check coupon redemptions", error);
      }
      if (count !== null && count !== undefined) {
        if (typeof count === "number" && Number.isInteger(count) && count >= 0) {
          return count;
        }
        throw new Error("Coupon redemption count unavailable");
      }
      if (Array.isArray(data)) {
        return data.length;
      }
      throw new Error("Coupon redemption count unavailable");
    },

    async incrementCouponUses(couponId: string, nextUses: number): Promise<void> {
      const { error } = await supabase
        .from("coupons")
        .update({ total_redemptions: nextUses })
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

async function parseCheckoutJsonWithBudget(
  req: Request,
  budget: OperationBudget,
  logStep: (step: string, details?: unknown) => void,
): Promise<{ ok: true; body: CheckoutRequestBody } | { ok: false }> {
  if (!req.body) {
    budget.checkBudget();
    logStep("Missing request body");
    return { ok: false };
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const activeReader = req.body.getReader();
    reader = activeReader;
    const parsed = await budget.run(async () => {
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
      return JSON.parse(trimmed) as unknown;
    });

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      logStep("Invalid JSON request body");
      return { ok: false };
    }

    return { ok: true, body: parsed as CheckoutRequestBody };
  } catch (error) {
    if (isRequestTimeoutError(error)) {
      void reader?.cancel().catch(() => {});
      throw error;
    }
    budget.checkBudget();
    logStep("Failed to read JSON request body", buildSafeErrorDiagnostics(error));
    return { ok: false };
  } finally {
    try {
      reader?.releaseLock();
    } catch {
      // Ignore if the reader lock was already released or is still settling.
    }
  }
}

/**
 * HTTP entrypoint adapter for `stripe-checkout`. Enforces a request-wide
 * wall-clock deadline across JWT verification, streaming request body reads,
 * and checkout session orchestration (`maxCalls` is enforced inside
 * `handleCheckoutRequest` across Stripe API calls when configured).
 */
export async function handleStripeCheckoutHttpRequest(
  req: Request,
  deps: StripeCheckoutHttpDeps,
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  let userEmailForRedaction: string | undefined;
  const safeLogStep = createEmailScrubbedLogStep(
    deps.logStep,
    () => userEmailForRedaction,
  );

  let checkoutStarted = false;
  try {
    const getNowMs = deps.getNowMs ?? (() => Date.now());
    const requestBudgetMs = deps.requestBudgetMs ?? CHECKOUT_STRIPE_BUDGET_MS;
    const requestStartMs = getNowMs();
    const budget = createOperationBudget({
      budgetMs: requestBudgetMs,
      startMs: requestStartMs,
      getNowMs,
      ...(deps.maxStripeCalls !== undefined ? { maxCalls: deps.maxStripeCalls } : {}),
      timeoutMessage: CHECKOUT_REQUEST_TIMEOUT_ERROR,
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

    let rawSub: unknown;
    let rawEmail: unknown;

    if (deps.createUserClient) {
      const authClient = deps.createUserClient(authHeader);
      const { data: claimsData, error: claimsError } = await budget.run(() =>
        authClient.auth.getClaims(token)
      );
      if (claimsError || !claimsData?.claims) {
        safeLogStep("JWT validation failed", buildSafeErrorDiagnostics(claimsError));
        return jsonResponse({ error: "Unauthorized: invalid token" }, 401);
      }
      rawSub = claimsData.claims.sub;
      rawEmail = claimsData.claims.email;
    } else if (deps.authenticateUser) {
      const authedUser = await budget.run(() => deps.authenticateUser!(token));
      if (!authedUser) {
        safeLogStep("JWT validation failed");
        return jsonResponse({ error: "Unauthorized: invalid token" }, 401);
      }
      rawSub = authedUser.id;
      rawEmail = authedUser.email;
    } else {
      throw new RangeError("Authentication dependency is not configured");
    }

    const userId = typeof rawSub === "string" ? rawSub.trim() : "";
    if (!userId) {
      safeLogStep("User ID not found in claims");
      return jsonResponse({ error: "Unauthorized: invalid token" }, 401);
    }

    const userEmail = typeof rawEmail === "string" ? rawEmail.trim() : "";
    if (!userEmail) {
      safeLogStep("User email not found in claims", { userId });
      return jsonResponse({ error: "Unauthorized: user email not available" }, 401);
    }

    userEmailForRedaction = userEmail;
    safeLogStep("User authenticated", {
      userId,
      email: maskEmail(userEmail),
    });

    if (!deps.hasStripeConfigured) {
      budget.checkBudget();
      safeLogStep("Stripe not configured");
      return jsonResponse(
        { error: "Billing service is temporarily unavailable. Please try again later." },
        500,
      );
    }

    const parsedBody = await parseCheckoutJsonWithBudget(req, budget, safeLogStep);
    if (!parsedBody.ok) {
      return jsonResponse({ error: "Invalid JSON request body" }, 400);
    }
    budget.checkBudget();

    const origin = req.headers.get("origin")?.trim() || "https://postora.cloud";
    const runCheckout = deps.runCheckout ?? handleCheckoutRequest;

    checkoutStarted = true;
    const result = await runCheckout(
      {
        stripe: deps.createStripeClient(),
        store: deps.createStore(safeLogStep),
        logStep: safeLogStep,
        getNowMs,
        requestBudgetMs,
        requestStartMs,
        maxStripeCalls: deps.maxStripeCalls,
      },
      {
        user: { id: userId, email: userEmail },
        body: parsedBody.body,
        origin,
      },
    );

    return jsonResponse(result, 200);
  } catch (error) {
    const diagnostics = buildSafeErrorDiagnostics(error, userEmailForRedaction);
    safeLogStep("ERROR", diagnostics);
    if (error instanceof CheckoutUserError) {
      return jsonResponse(
        { error: scrubBillingText(error.message, userEmailForRedaction) },
        error.status,
      );
    }
    if (error instanceof CheckoutHistoryVerificationError) {
      return jsonResponse({ error: UNABLE_TO_VERIFY_HISTORY_ERROR }, 500);
    }
    if (
      error instanceof RequestBudgetError ||
      isTimeoutError(error, extractErrorMessage(error))
    ) {
      return jsonResponse(
        {
          error: checkoutStarted
            ? UNABLE_TO_VERIFY_HISTORY_ERROR
            : CHECKOUT_REQUEST_TIMEOUT_ERROR,
        },
        500,
      );
    }
    return jsonResponse(
      { error: "Unable to process checkout request. Please try again later." },
      500,
    );
  }
}
