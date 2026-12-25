import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  CHECKOUT_REQUEST_TIMEOUT_ERROR,
  createSupabaseCheckoutStore,
  handleStripeCheckoutHttpRequest,
  type CheckoutSupabaseTableClient,
} from "./requestHandler.ts";
import { RequestBudgetError } from "../_shared/requestBudget.ts";
import {
  CheckoutHistoryVerificationError,
  CheckoutUserError,
  UNABLE_TO_VERIFY_HISTORY_ERROR,
  type CheckoutStore,
  type StripeCheckoutClient,
} from "./checkoutHandler.ts";

function makeMinimalStore(): CheckoutStore {
  return {
    // deno-lint-ignore require-await
    findPlanById: async () => ({ id: "plan-pro", slug: "pro", name: "Pro" }),
    // deno-lint-ignore require-await
    findProfileByUserId: async () => ({ full_name: "Alice" }),
    // deno-lint-ignore require-await
    findUserSubscriptions: async () => [],
    // deno-lint-ignore require-await
    findActiveCouponByCode: async () => null,
    incrementCouponUses: async () => {},
  };
}

function makeMinimalStripe(onList?: () => never): StripeCheckoutClient {
  return {
    customers: {
      // deno-lint-ignore require-await
      list: async () => {
        if (onList) return onList();
        return { data: [], has_more: false };
      },
      // deno-lint-ignore require-await
      create: async () => ({ id: "cus_1" }),
    },
    subscriptions: {
      // deno-lint-ignore require-await
      list: async () => ({ data: [], has_more: false }),
    },
    prices: {
      // deno-lint-ignore require-await
      retrieve: async (id) => ({ id, product: "prod_pro" }),
    },
    coupons: {
      // deno-lint-ignore require-await
      retrieve: async () => ({
        id: "postora_pro_first_month_5",
        valid: true,
        amount_off: 1499,
        currency: "usd",
        duration: "once",
        applies_to: { products: ["prod_pro"] },
      }),
      // deno-lint-ignore require-await
      create: async (params) => ({ id: params.id ?? "cpn_1", duration: "once" }),
    },
    checkout: {
      sessions: {
        // deno-lint-ignore require-await
        create: async () => ({ id: "cs_1", url: "https://checkout.stripe.com/c/pay/cs_1" }),
      },
    },
  };
}

Deno.test("gex5 regression: scrubs email PII and logs only safe error diagnostics in stripe-checkout", async () => {
  const callerEmail = "Alice.Caller@Example.COM";
  const leakedEmail = "other.user@vendor.io";
  const logEntries: Array<{ step: string; details: unknown }> = [];

  const res = await handleStripeCheckoutHttpRequest(
    new Request("https://api.postora.cloud/functions/v1/stripe-checkout", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-jwt",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ plan_id: "plan-pro", price_type: "monthly" }),
    }),
    {
      hasStripeConfigured: true,
      // deno-lint-ignore require-await
      authenticateUser: async () => ({ id: "user-1", email: callerEmail }),
      createStore: () => makeMinimalStore(),
      createStripeClient: () =>
        makeMinimalStripe(() => {
          const err = new CheckoutUserError(
            `Stripe lookup failed for ${callerEmail} and ${leakedEmail}`,
          ) as CheckoutUserError & { code?: string };
          err.code = "api_connection_error";
          throw err;
        }),
      logStep: (step, details) => {
        logEntries.push({ step, details });
      },
    },
  );

  assertEquals(res.status, 400);
  const serializedLogs = JSON.stringify(logEntries);
  assertEquals(serializedLogs.toLowerCase().includes(callerEmail.toLowerCase()), false);
  assertEquals(serializedLogs.toLowerCase().includes(leakedEmail.toLowerCase()), false);

  const authEntry = logEntries.find((entry) => entry.step === "User authenticated");
  assertEquals(authEntry?.details, {
    userId: "user-1",
    email: "A***@Example.COM",
  });

  const errorEntry = logEntries.find((entry) => entry.step === "ERROR");
  assertEquals(errorEntry?.details, {
    code: "api_connection_error",
    name: "CheckoutUserError",
    timedOut: false,
  });

  const responseBody = await res.json();
  assertEquals(responseBody.error.includes(callerEmail), false);
  assertEquals(responseBody.error.includes(leakedEmail), false);
});

Deno.test("gex5 regression: redacts Stripe customer, session, checkout URL, and token identifiers from checkout logs", async () => {
  const logEntries: Array<{ step: string; details: unknown }> = [];
  const res = await handleStripeCheckoutHttpRequest(
    new Request("https://api.postora.cloud/functions/v1/stripe-checkout", {
      method: "POST",
      headers: {
        Authorization: "Bearer header.payload.signature",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ plan_id: "plan-pro", price_type: "monthly" }),
    }),
    {
      hasStripeConfigured: true,
      // deno-lint-ignore require-await
      authenticateUser: async () => ({ id: "user-1", email: "buyer@example.com" }),
      createStore: () => makeMinimalStore(),
      createStripeClient: () => ({
        ...makeMinimalStripe(),
        customers: {
          // deno-lint-ignore require-await
          list: async () => ({
            data: [{ id: "cus_secret123", metadata: { supabase_user_id: "user-1" } }],
            has_more: false,
          }),
          // deno-lint-ignore require-await
          create: async () => ({ id: "cus_created999" }),
        },
        checkout: {
          sessions: {
            // deno-lint-ignore require-await
            create: async () => ({
              id: "cs_test_secret789",
              url: "https://checkout.stripe.com/c/pay/cs_test_secret789#frag",
            }),
          },
        },
      }),
      logStep: (step, details) => {
        logEntries.push({ step, details });
      },
    },
  );

  assertEquals(res.status, 200);
  const serializedLogs = JSON.stringify(logEntries);
  assertEquals(serializedLogs.includes("cus_secret123"), false);
  assertEquals(serializedLogs.includes("cs_test_secret789"), false);
  assertEquals(serializedLogs.includes("checkout.stripe.com"), false);
  assertEquals(serializedLogs.includes("buyer@example.com"), false);
});

Deno.test("gex8 regression: request deadline bounds authenticateUser and real streaming Request body in stripe-checkout", async () => {
  // 1) Hanging authenticateUser times out within requestBudgetMs
  const authTimeoutRes = await handleStripeCheckoutHttpRequest(
    new Request("https://api.postora.cloud/functions/v1/stripe-checkout", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-jwt",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ plan_id: "plan-pro", price_type: "monthly" }),
    }),
    {
      hasStripeConfigured: true,
      authenticateUser: () => new Promise<never>(() => {}),
      createStore: () => makeMinimalStore(),
      createStripeClient: () => makeMinimalStripe(),
      requestBudgetMs: 30,
      logStep: () => {},
    },
  );
  assertEquals(authTimeoutRes.status, 500);
  assertEquals(await authTimeoutRes.json(), {
    error: CHECKOUT_REQUEST_TIMEOUT_ERROR,
  });

  // 2) Real Request with hanging ReadableStream cancels pending body and times out within requestBudgetMs
  let bodyCanceled = false;
  const hangingStream = new ReadableStream<Uint8Array>({
    pull() {
      // Never enqueue or close; keep the reader pending until timeout cancels it.
      return new Promise<void>(() => {});
    },
    cancel() {
      bodyCanceled = true;
    },
  });
  const hangingBodyReq = new Request("https://api.postora.cloud/functions/v1/stripe-checkout", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-jwt",
      "Content-Type": "application/json",
    },
    body: hangingStream,
    duplex: "half",
  } as RequestInit);

  const bodyTimeoutRes = await handleStripeCheckoutHttpRequest(hangingBodyReq, {
    hasStripeConfigured: true,
    // deno-lint-ignore require-await
    authenticateUser: async () => ({ id: "user-1", email: "buyer@example.com" }),
    createStore: () => makeMinimalStore(),
    createStripeClient: () => makeMinimalStripe(),
    requestBudgetMs: 30,
    logStep: () => {},
  });
  assertEquals(bodyTimeoutRes.status, 500);
  assertEquals(bodyCanceled, true);
  assertEquals(await bodyTimeoutRes.json(), {
    error: CHECKOUT_REQUEST_TIMEOUT_ERROR,
  });

  // 3) Shared requestStartMs propagates into runCheckout
  let clockMs = 1_000;
  let observedStartMs: number | undefined;
  const okRes = await handleStripeCheckoutHttpRequest(
    new Request("https://api.postora.cloud/functions/v1/stripe-checkout", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-jwt",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ plan_id: "plan-pro", price_type: "monthly" }),
    }),
    {
      hasStripeConfigured: true,
      // deno-lint-ignore require-await
      authenticateUser: async () => {
        clockMs += 2_000;
        return { id: "user-1", email: "buyer@example.com" };
      },
      createStore: () => makeMinimalStore(),
      createStripeClient: () => makeMinimalStripe(),
      getNowMs: () => clockMs,
      requestBudgetMs: 10_000,
      // deno-lint-ignore require-await
      runCheckout: async (deps) => {
        observedStartMs = deps.requestStartMs;
        return {
          url: "https://checkout.stripe.com/c/pay/cs_1",
          session_id: "cs_1",
          discount_applied: false,
          discount_percent: 0,
          discount_amount: 0,
          first_month_offer_applied: false,
        };
      },
      logStep: () => {},
    },
  );
  assertEquals(okRes.status, 200);
  assertEquals(observedStartMs, 1_000);
});

Deno.test("returns HTTP 400 (not 500) when Request body stream is already locked", async () => {
  const lockedReq = new Request("https://api.postora.cloud/functions/v1/stripe-checkout", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-jwt",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ plan_id: "plan-pro", price_type: "monthly" }),
  });
  const externalReader = lockedReq.body!.getReader();
  try {
    const res = await handleStripeCheckoutHttpRequest(lockedReq, {
      hasStripeConfigured: true,
      // deno-lint-ignore require-await
      authenticateUser: async () => ({ id: "user-1", email: "buyer@example.com" }),
      createStore: () => makeMinimalStore(),
      createStripeClient: () => makeMinimalStripe(),
      logStep: () => {},
    });
    assertEquals(res.status, 400);
    assertEquals(await res.json(), { error: "Invalid JSON request body" });
  } finally {
    externalReader.releaseLock();
  }
});

Deno.test("rejects missing, empty, whitespace, and non-string claims.sub with 401 and logged refusal", async () => {
  const invalidSubs: unknown[] = [undefined, null, "", "   ", 12345, { id: "user-1" }];

  for (const sub of invalidSubs) {
    const logEntries: Array<{ step: string; details: unknown }> = [];
    const res = await handleStripeCheckoutHttpRequest(
      new Request("https://api.postora.cloud/functions/v1/stripe-checkout", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-jwt",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ plan_id: "plan-pro", price_type: "monthly" }),
      }),
      {
        hasStripeConfigured: true,
        createUserClient: () => ({
          auth: {
            // deno-lint-ignore require-await
            getClaims: async () => ({
              data: { claims: { sub, email: "buyer@example.com" } },
              error: null,
            }),
          },
        }),
        createStore: () => makeMinimalStore(),
        createStripeClient: () => makeMinimalStripe(),
        logStep: (step, details) => {
          logEntries.push({ step, details });
        },
      },
    );

    assertEquals(res.status, 401);
    assertEquals(await res.json(), { error: "Unauthorized: invalid token" });
    assertEquals(
      logEntries.some((entry) => entry.step === "User ID not found in claims"),
      true,
    );
  }
});

Deno.test("sanitizes invalid request budget RangeError into HTTP 500 without leaking internals", async () => {
  const logEntries: Array<{ step: string; details: unknown }> = [];
  const res = await handleStripeCheckoutHttpRequest(
    new Request("https://api.postora.cloud/functions/v1/stripe-checkout", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-jwt",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ plan_id: "plan-pro", price_type: "monthly" }),
    }),
    {
      hasStripeConfigured: true,
      // deno-lint-ignore require-await
      authenticateUser: async () => ({ id: "user-1", email: "buyer@example.com" }),
      createStore: () => makeMinimalStore(),
      createStripeClient: () => makeMinimalStripe(),
      requestBudgetMs: 0,
      logStep: (step, details) => {
        logEntries.push({ step, details });
      },
    },
  );

  assertEquals(res.status, 500);
  assertEquals(await res.json(), {
    error: "Unable to process checkout request. Please try again later.",
  });
  const errorEntry = logEntries.find((entry) => entry.step === "ERROR");
  assertEquals(errorEntry?.details, { name: "RangeError", timedOut: false });
});

Deno.test("preserves Postgres 57014 error.code from checkout store and returns HTTP 500 without leaking raw SQL", async () => {
  const logEntries: Array<{ step: string; details: unknown }> = [];
  const rawSqlMessage = "canceling statement due to statement timeout: SELECT * FROM user_subscriptions WHERE user_id = $1";
  const fakeTableClient: CheckoutSupabaseTableClient = {
    from: (table: string) => ({
      select: () => ({
        eq: () => {
          const promise = table === "user_subscriptions"
            ? Promise.resolve({
              data: null,
              error: { code: "57014", message: rawSqlMessage },
            })
            : Promise.resolve({ data: null, error: null });
          return Object.assign(promise, {
            maybeSingle: () =>
              table === "subscription_plans"
                ? Promise.resolve({ data: { id: "plan-pro", slug: "pro", name: "Pro" }, error: null })
                : Promise.resolve({ data: { full_name: "Buyer" }, error: null }),
            eq: () => ({
              maybeSingle: () => Promise.resolve({ data: null, error: null }),
            }),
          });
        },
      }),
      update: () => ({
        eq: () => Promise.resolve({ error: null }),
      }),
    }),
  };

  const res = await handleStripeCheckoutHttpRequest(
    new Request("https://api.postora.cloud/functions/v1/stripe-checkout", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-jwt",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ plan_id: "plan-pro", price_type: "monthly" }),
    }),
    {
      hasStripeConfigured: true,
      // deno-lint-ignore require-await
      authenticateUser: async () => ({ id: "user-1", email: "buyer@example.com" }),
      createStore: (safeLogStep) => createSupabaseCheckoutStore(fakeTableClient, safeLogStep),
      createStripeClient: () => makeMinimalStripe(),
      logStep: (step, details) => {
        logEntries.push({ step, details });
      },
    },
  );

  assertEquals(res.status, 500);
  const body = await res.json();
  assertEquals(body, { error: UNABLE_TO_VERIFY_HISTORY_ERROR });
  assertEquals(JSON.stringify(body).includes("SELECT"), false);
  assertEquals(JSON.stringify(logEntries).includes("SELECT"), false);

  const errorEntry = logEntries.find((entry) => entry.step === "ERROR");
  assertEquals(errorEntry?.details, {
    code: "57014",
    name: "Error",
    timedOut: true,
  });
});

Deno.test("PR #799 Round 2: sanitized HTTP error boundary hides internal errors and preserves typed responses", async () => {
  const genericMessage = "Unable to process checkout request. Please try again later.";

  const runWithError = async (thrown: unknown, userEmail = "user@example.com") => {
    const logEntries: Array<{ step: string; details: unknown }> = [];
    const res = await handleStripeCheckoutHttpRequest(
      new Request("https://api.postora.cloud/functions/v1/stripe-checkout", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-jwt",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ plan_id: "plan-pro", price_type: "monthly" }),
      }),
      {
        hasStripeConfigured: true,
        // deno-lint-ignore require-await
        authenticateUser: async () => ({ id: "user-1", email: userEmail }),
        createStore: () => makeMinimalStore(),
        createStripeClient: () => makeMinimalStripe(),
        // deno-lint-ignore require-await
        runCheckout: async () => {
          throw thrown;
        },
        logStep: (step, details) => {
          logEntries.push({ step, details });
        },
      },
    );
    const body = await res.json();
    return { status: res.status, body, logEntries };
  };

  // 1) Network/internal host leak -> HTTP 500 generic message
  const connRefused = await runWithError(
    new Error("connect ECONNREFUSED 10.0.1.42:443 (internal-stripe-proxy.local)"),
  );
  assertEquals(connRefused.status, 500);
  assertEquals(connRefused.body, { error: genericMessage });
  assertEquals(JSON.stringify(connRefused.body).includes("10.0.1.42"), false);
  assertEquals(JSON.stringify(connRefused.body).includes("443"), false);
  assertEquals(JSON.stringify(connRefused.body).includes("internal-stripe-proxy.local"), false);

  // 2) Internal ensureFirstMonthCoupon mismatch mentioning product ID -> HTTP 500 generic message
  const couponMismatch = await runWithError(
    new Error("First-month coupon applies_to mismatch: expected [prod_pro], got [prod_secret_internal_99]"),
  );
  assertEquals(couponMismatch.status, 500);
  assertEquals(couponMismatch.body, { error: genericMessage });
  assertEquals(JSON.stringify(couponMismatch.body).includes("prod_secret_internal_99"), false);

  // 3) Non-timeout DB error (08006) -> HTTP 500 generic message
  const dbConnErr = Object.assign(
    new Error("connection failure internal-db.local"),
    { code: "08006" },
  );
  const dbRes = await runWithError(dbConnErr);
  assertEquals(dbRes.status, 500);
  assertEquals(dbRes.body, { error: genericMessage });
  assertEquals(JSON.stringify(dbRes.body).includes("internal-db.local"), false);

  // 4) RequestBudgetError (timedOut: false, e.g. call-cap exhausted) -> HTTP 500 UNABLE_TO_VERIFY_HISTORY_ERROR
  const budgetRes = await runWithError(
    new RequestBudgetError("Call cap exhausted", false),
  );
  assertEquals(budgetRes.status, 500);
  assertEquals(budgetRes.body, { error: UNABLE_TO_VERIFY_HISTORY_ERROR });
  assertEquals(budgetRes.logEntries.find((entry) => entry.step === "ERROR")?.details, {
    name: "RequestBudgetError",
    timedOut: false,
  });

  // 5) CheckoutHistoryVerificationError -> HTTP 500 UNABLE_TO_VERIFY_HISTORY_ERROR
  const historyRes = await runWithError(
    new CheckoutHistoryVerificationError(UNABLE_TO_VERIFY_HISTORY_ERROR),
  );
  assertEquals(historyRes.status, 500);
  assertEquals(historyRes.body, { error: UNABLE_TO_VERIFY_HISTORY_ERROR });

  // 6) CheckoutUserError -> preserves HTTP 400 and scrubs email PII
  const userRes = await runWithError(
    new CheckoutUserError("Invalid or expired coupon code for user@example.com"),
    "user@example.com",
  );
  assertEquals(userRes.status, 400);
  assertEquals(String(userRes.body.error).includes("user@example.com"), false);
  assertEquals(String(userRes.body.error).includes("Invalid or expired coupon code"), true);
});

Deno.test("PR #799 Round 3: createSupabaseCheckoutStore.findProfileByUserId selects full_name only", async () => {
  const selectedColumns: Array<{ table: string; columns: string }> = [];
  const fakeTableClient: CheckoutSupabaseTableClient = {
    from: (table: string) => ({
      select: (columns: string) => {
        selectedColumns.push({ table, columns });
        return {
          eq: () =>
            Object.assign(Promise.resolve({ data: [], error: null }), {
              maybeSingle: () => Promise.resolve({ data: { full_name: "Buyer" }, error: null }),
              eq: () => ({
                maybeSingle: () => Promise.resolve({ data: null, error: null }),
              }),
            }),
        };
      },
      update: () => ({
        eq: () => Promise.resolve({ error: null }),
      }),
    }),
  };

  const store = createSupabaseCheckoutStore(fakeTableClient, () => {});
  const profile = await store.findProfileByUserId("user-1");

  assertEquals(profile, { full_name: "Buyer" });
  assertEquals(selectedColumns, [{ table: "profiles", columns: "full_name" }]);
  assertEquals(selectedColumns[0].columns.includes("email"), false);
});
