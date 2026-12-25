import { assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  CHECKOUT_REQUEST_TIMEOUT_ERROR,
  corsHeaders,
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
    // deno-lint-ignore require-await
    countUserCouponRedemptions: async () => 0,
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
            eq: () =>
              Object.assign(Promise.resolve({ data: null, count: null, error: null }), {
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
              eq: () =>
                Object.assign(Promise.resolve({ data: null, count: null, error: null }), {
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

Deno.test("#801: createSupabaseCheckoutStore uses live public.coupons and subscription_plans columns and fails closed on redemption counts", async () => {
  const selectCalls: Array<{
    table: string;
    columns: string;
    options?: { count?: "exact"; head?: boolean };
  }> = [];
  const eqCalls: Array<{ table: string; column: string; value: unknown }> = [];
  const updateCalls: Array<{ table: string; values: Record<string, unknown>; eq?: [string, unknown] }> = [];

  let redemptionResponse: { data: unknown; count?: number | null; error: { code?: string; message?: string } | null } = {
    data: null,
    count: 3,
    error: null,
  };

  const fakeTableClient: CheckoutSupabaseTableClient = {
    from: (table: string) => ({
      select: (columns: string, options?: { count?: "exact"; head?: boolean }) => {
        selectCalls.push({ table, columns, options });
        return {
          eq: (col1: string, val1: unknown) => {
            eqCalls.push({ table, column: col1, value: val1 });
            return Object.assign(Promise.resolve({ data: [], error: null }), {
              maybeSingle: () =>
                table === "subscription_plans"
                  ? Promise.resolve({
                    data: {
                      id: "plan-biz",
                      slug: "business",
                      name: "Business",
                      price_monthly: 49.99,
                      price_yearly: 499.99,
                    },
                    error: null,
                  })
                  : Promise.resolve({ data: null, error: null }),
              eq: (col2: string, val2: unknown) => {
                eqCalls.push({ table, column: col2, value: val2 });
                return Object.assign(Promise.resolve(redemptionResponse), {
                  maybeSingle: () =>
                    table === "coupons"
                      ? Promise.resolve({
                        data: {
                          id: "coupon-live-1",
                          code: "LIVE20",
                          discount_type: "percentage",
                          discount_amount: 20,
                          trial_days: null,
                          max_redemptions: 100,
                          total_redemptions: 5,
                          max_per_user: 2,
                          min_plan_value: 10,
                          applicable_plans: ["business"],
                          valid_from: null,
                          expires_at: null,
                        },
                        error: null,
                      })
                      : Promise.resolve({ data: null, error: null }),
                });
              },
            });
          },
        };
      },
      update: (values: Record<string, unknown>) => {
        const record: { table: string; values: Record<string, unknown>; eq?: [string, unknown] } = {
          table,
          values,
        };
        updateCalls.push(record);
        return {
          eq: (col: string, val: unknown) => {
            record.eq = [col, val];
            return Promise.resolve({ error: null });
          },
        };
      },
    }),
  };

  const store = createSupabaseCheckoutStore(fakeTableClient, () => {});

  // 1) findPlanById selects explicit columns including price_monthly, price_yearly
  const plan = await store.findPlanById("plan-biz");
  assertEquals(plan?.id, "plan-biz");
  assertEquals(selectCalls[0], {
    table: "subscription_plans",
    columns: "id, slug, name, price_monthly, price_yearly",
    options: undefined,
  });

  // 2) findActiveCouponByCode selects exact live public.coupons columns (never "*", never legacy columns)
  const coupon = await store.findActiveCouponByCode("LIVE20");
  assertEquals(coupon?.id, "coupon-live-1");
  const couponSelect = selectCalls[1];
  assertEquals(couponSelect, {
    table: "coupons",
    columns:
      "id, code, discount_type, discount_amount, trial_days, max_redemptions, total_redemptions, max_per_user, min_plan_value, applicable_plans, valid_from, expires_at",
    options: undefined,
  });
  assertEquals(couponSelect.columns.includes("*"), false);
  for (const legacyCol of ["discount_percent", "valid_until", "max_uses", "current_uses"]) {
    assertEquals(couponSelect.columns.includes(legacyCol), false);
  }

  // 3) countUserCouponRedemptions queries coupon_redemptions with exact head count
  const exactCount = await store.countUserCouponRedemptions("coupon-live-1", "user-1");
  assertEquals(exactCount, 3);
  assertEquals(selectCalls[2], {
    table: "coupon_redemptions",
    columns: "id",
    options: { count: "exact", head: true },
  });
  assertEquals(
    eqCalls.filter((c) => c.table === "coupon_redemptions"),
    [
      { table: "coupon_redemptions", column: "coupon_id", value: "coupon-live-1" },
      { table: "coupon_redemptions", column: "user_id", value: "user-1" },
    ],
  );

  // 4) Missing exact count fails closed even when data array is present (no data.length fallback)
  for (const fallbackPayload of [
    { data: [], count: null, error: null },
    { data: [{ id: "r1" }], count: null, error: null },
  ]) {
    redemptionResponse = fallbackPayload;
    await assertRejects(
      () => store.countUserCouponRedemptions("coupon-live-1", "user-1"),
      Error,
      "Coupon redemption count unavailable",
    );
  }

  // 5) DB error preserves error.code
  redemptionResponse = { data: null, count: null, error: { code: "57014", message: "statement timeout" } };
  const queryErr = await assertRejects(
    () => store.countUserCouponRedemptions("coupon-live-1", "user-1"),
    Error,
    "Failed to check coupon redemptions",
  ) as Error & { code?: string };
  assertEquals(queryErr.code, "57014");

  // 6) Both count and data null/malformed throws "Coupon redemption count unavailable"
  redemptionResponse = { data: null, count: null, error: null };
  await assertRejects(
    () => store.countUserCouponRedemptions("coupon-live-1", "user-1"),
    Error,
    "Coupon redemption count unavailable",
  );

  // 7) incrementCouponUses updates total_redemptions (never current_uses)
  await store.incrementCouponUses("coupon-live-1", 6);
  assertEquals(updateCalls, [
    {
      table: "coupons",
      values: { total_redemptions: 6 },
      eq: ["id", "coupon-live-1"],
    },
  ]);
  assertEquals("current_uses" in updateCalls[0].values, false);
});

Deno.test("#801: coupon_redemptions unavailable count and 57014 timeout map to safe HTTP 500 responses", async () => {
  const genericMessage = "Unable to process checkout request. Please try again later.";

  // Unavailable count (including null count with data rows) -> HTTP 500 generic
  for (const countPayload of [
    { data: [], count: null, error: null },
    { data: [{ id: "r1" }], count: null, error: null },
  ]) {
    const fakeStoreTableClient = {
      from: (table: string) => ({
        select: () => ({
          eq: () =>
            Object.assign(Promise.resolve(countPayload), {
              maybeSingle: () =>
                table === "subscription_plans"
                  ? Promise.resolve({
                    data: {
                      id: "plan-biz",
                      slug: "business",
                      name: "Business",
                      price_monthly: 49.99,
                      price_yearly: 499.99,
                    },
                    error: null,
                  })
                  : Promise.resolve({ data: null, error: null }),
              eq: () =>
                Object.assign(Promise.resolve(countPayload), {
                  maybeSingle: () => Promise.resolve({ data: null, error: null }),
                }),
            }),
        }),
        update: () => ({
          eq: () => Promise.resolve({ error: null }),
        }),
      }),
    };
    const storeForNullCount = createSupabaseCheckoutStore(fakeStoreTableClient, () => {});
    const unavailableRes = await handleStripeCheckoutHttpRequest(
      new Request("https://api.postora.cloud/functions/v1/stripe-checkout", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-jwt",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ plan_id: "plan-biz", price_type: "monthly", coupon_code: "LIVE20" }),
      }),
      {
        hasStripeConfigured: true,
        // deno-lint-ignore require-await
        authenticateUser: async () => ({ id: "user-1", email: "buyer@example.com" }),
        createStore: () => ({
          ...makeMinimalStore(),
          // deno-lint-ignore require-await
          findPlanById: async () => ({
            id: "plan-biz",
            slug: "business",
            name: "Business",
            price_monthly: 49.99,
            price_yearly: 499.99,
          }),
          // deno-lint-ignore require-await
          findActiveCouponByCode: async () => ({
            id: "coupon-live-1",
            code: "LIVE20",
            discount_type: "percentage",
            discount_amount: 20,
            max_redemptions: 100,
            total_redemptions: 0,
            max_per_user: 1,
            valid_from: null,
            expires_at: null,
          }),
          countUserCouponRedemptions: (couponId, userId) =>
            storeForNullCount.countUserCouponRedemptions(couponId, userId),
        }),
        createStripeClient: () => makeMinimalStripe(),
        logStep: () => {},
      },
    );
    assertEquals(unavailableRes.status, 500);
    assertEquals(await unavailableRes.json(), { error: genericMessage });
  }

  // Postgres 57014 timeout -> HTTP 500 UNABLE_TO_VERIFY_HISTORY_ERROR
  const timeoutRes = await handleStripeCheckoutHttpRequest(
    new Request("https://api.postora.cloud/functions/v1/stripe-checkout", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-jwt",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ plan_id: "plan-biz", price_type: "monthly", coupon_code: "LIVE20" }),
    }),
    {
      hasStripeConfigured: true,
      // deno-lint-ignore require-await
      authenticateUser: async () => ({ id: "user-1", email: "buyer@example.com" }),
      createStore: () => ({
        ...makeMinimalStore(),
        // deno-lint-ignore require-await
        findPlanById: async () => ({
          id: "plan-biz",
          slug: "business",
          name: "Business",
          price_monthly: 49.99,
          price_yearly: 499.99,
        }),
        // deno-lint-ignore require-await
        findActiveCouponByCode: async () => ({
          id: "coupon-live-1",
          code: "LIVE20",
          discount_type: "percentage",
          discount_amount: 20,
          max_redemptions: 100,
          total_redemptions: 0,
          max_per_user: 1,
          valid_from: null,
          expires_at: null,
        }),
        // deno-lint-ignore require-await
        countUserCouponRedemptions: async () => {
          const err = new Error("statement timeout") as Error & { code?: string };
          err.code = "57014";
          throw err;
        },
      }),
      createStripeClient: () => makeMinimalStripe(),
      logStep: () => {},
    },
  );
  assertEquals(timeoutRes.status, 500);
  assertEquals(await timeoutRes.json(), { error: UNABLE_TO_VERIFY_HISTORY_ERROR });
});

Deno.test("#800: CORS allows idempotency-key, forwards Idempotency-Key header, validates conflicts, and hides fixed-coupon null-price error", async () => {
  assertEquals(
    corsHeaders["Access-Control-Allow-Headers"].toLowerCase().includes("idempotency-key"),
    true,
  );

  // 1) Forwards Idempotency-Key header into runCheckout
  let receivedHeaderKey: string | null | undefined;
  const forwardRes = await handleStripeCheckoutHttpRequest(
    new Request("https://api.postora.cloud/functions/v1/stripe-checkout", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-jwt",
        "Content-Type": "application/json",
        "Idempotency-Key": "req-key-123",
      },
      body: JSON.stringify({ plan_id: "plan-pro", price_type: "monthly" }),
    }),
    {
      hasStripeConfigured: true,
      // deno-lint-ignore require-await
      authenticateUser: async () => ({ id: "user-1", email: "buyer@example.com" }),
      createStore: () => makeMinimalStore(),
      createStripeClient: () => makeMinimalStripe(),
      // deno-lint-ignore require-await
      runCheckout: async (_deps, params) => {
        receivedHeaderKey = params.idempotencyKey;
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
  assertEquals(forwardRes.status, 200);
  assertEquals(receivedHeaderKey, "req-key-123");

  // 2) Invalid/empty Idempotency-Key header -> HTTP 400
  const invalidHeaderRes = await handleStripeCheckoutHttpRequest(
    new Request("https://api.postora.cloud/functions/v1/stripe-checkout", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-jwt",
        "Content-Type": "application/json",
        "Idempotency-Key": "   ",
      },
      body: JSON.stringify({ plan_id: "plan-pro", price_type: "monthly" }),
    }),
    {
      hasStripeConfigured: true,
      // deno-lint-ignore require-await
      authenticateUser: async () => ({ id: "user-1", email: "buyer@example.com" }),
      createStore: () => makeMinimalStore(),
      createStripeClient: () => makeMinimalStripe(),
      logStep: () => {},
    },
  );
  assertEquals(invalidHeaderRes.status, 400);
  assertEquals(await invalidHeaderRes.json(), { error: "Invalid idempotency key" });

  // 3) Conflicting Idempotency-Key header vs body.idempotency_key -> HTTP 400
  const conflictRes = await handleStripeCheckoutHttpRequest(
    new Request("https://api.postora.cloud/functions/v1/stripe-checkout", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-jwt",
        "Content-Type": "application/json",
        "Idempotency-Key": "header-key-1",
      },
      body: JSON.stringify({
        plan_id: "plan-pro",
        price_type: "monthly",
        idempotency_key: "body-key-2",
      }),
    }),
    {
      hasStripeConfigured: true,
      // deno-lint-ignore require-await
      authenticateUser: async () => ({ id: "user-1", email: "buyer@example.com" }),
      createStore: () => makeMinimalStore(),
      createStripeClient: () => makeMinimalStripe(),
      logStep: () => {},
    },
  );
  assertEquals(conflictRes.status, 400);
  assertEquals(await conflictRes.json(), { error: "Conflicting idempotency key" });

  // 4) Fixed coupon on plan with price_monthly: null -> HTTP 500 generic message
  const fixedNullPriceRes = await handleStripeCheckoutHttpRequest(
    new Request("https://api.postora.cloud/functions/v1/stripe-checkout", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-jwt",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ plan_id: "plan-biz", price_type: "monthly", coupon_code: "FLAT10" }),
    }),
    {
      hasStripeConfigured: true,
      // deno-lint-ignore require-await
      authenticateUser: async () => ({ id: "user-1", email: "buyer@example.com" }),
      createStore: () => ({
        ...makeMinimalStore(),
        // deno-lint-ignore require-await
        findPlanById: async () => ({
          id: "plan-biz",
          slug: "business",
          name: "Business",
          price_monthly: null,
          price_yearly: 499.99,
        }),
        // deno-lint-ignore require-await
        findActiveCouponByCode: async () => ({
          id: "coupon-fixed",
          code: "FLAT10",
          discount_type: "fixed",
          discount_amount: 10,
          max_redemptions: 100,
          total_redemptions: 0,
          max_per_user: 5,
          valid_from: null,
          expires_at: null,
        }),
      }),
      createStripeClient: () => makeMinimalStripe(),
      logStep: () => {},
    },
  );
  assertEquals(fixedNullPriceRes.status, 500);
  assertEquals(await fixedNullPriceRes.json(), {
    error: "Unable to process checkout request. Please try again later.",
  });
});
