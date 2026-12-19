import {
  buildSafeErrorDiagnostics,
  createEmailScrubbedLogStep,
  extractErrorMessage,
  maskEmail,
  scrubBillingText,
} from "../_shared/billingLogRedaction.ts";
import {
  createOperationBudget,
  isRequestTimeoutError,
  type OperationBudget,
} from "../_shared/requestBudget.ts";
import {
  CHECKOUT_STRIPE_BUDGET_MS,
  handleCheckoutRequest,
  type CheckoutDeps,
  type CheckoutRequestBody,
  type CheckoutResult,
  type CheckoutStore,
  type CheckoutUser,
  type StripeCheckoutClient,
} from "./checkoutHandler.ts";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

export interface StripeCheckoutHttpDeps {
  hasStripeConfigured: boolean;
  createStripeClient: () => StripeCheckoutClient;
  authenticateUser: (token: string) => Promise<CheckoutUser | null>;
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

async function parseCheckoutJsonWithBudget(
  req: Request,
  budget: OperationBudget,
): Promise<CheckoutRequestBody> {
  try {
    return (await budget.run(() => req.json())) as CheckoutRequestBody;
  } catch (error) {
    if (isRequestTimeoutError(error) && typeof req.body?.cancel === "function") {
      void req.body.cancel().catch(() => {});
    }
    throw error;
  }
}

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

  const getNowMs = deps.getNowMs ?? (() => Date.now());
  const requestBudgetMs = deps.requestBudgetMs ?? CHECKOUT_STRIPE_BUDGET_MS;
  const requestStartMs = getNowMs();
  const budget = createOperationBudget({
    budgetMs: requestBudgetMs,
    startMs: requestStartMs,
    getNowMs,
    timeoutMessage: "Stripe checkout timed out. Please try again.",
  });

  try {
    safeLogStep("Function started");

    if (!deps.hasStripeConfigured) {
      throw new Error("Stripe is not configured. Please add STRIPE_SECRET_KEY to your secrets.");
    }

    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      throw new Error("No authorization header");
    }

    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) {
      throw new Error("Invalid user token");
    }

    const user = await budget.run(() => deps.authenticateUser(token));
    if (!user) {
      throw new Error("Invalid user token");
    }

    userEmailForRedaction = user.email ?? undefined;
    safeLogStep("User authenticated", {
      userId: user.id,
      ...(user.email ? { email: maskEmail(user.email) } : {}),
    });

    const body = await parseCheckoutJsonWithBudget(req, budget);
    budget.checkBudget();

    const origin = req.headers.get("origin") || "https://postora.cloud";
    const runCheckout = deps.runCheckout ?? handleCheckoutRequest;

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
        user: { id: user.id, email: user.email },
        body,
        origin,
      },
    );

    return jsonResponse(result, 200);
  } catch (error) {
    const diagnostics = buildSafeErrorDiagnostics(error);
    safeLogStep("ERROR", diagnostics);
    const safeErrorMessage = scrubBillingText(
      extractErrorMessage(error),
      userEmailForRedaction,
    );
    return jsonResponse({ error: safeErrorMessage }, diagnostics.timedOut ? 500 : 400);
  }
}
