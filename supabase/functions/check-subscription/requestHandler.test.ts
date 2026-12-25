import {
  assertEquals,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import { RequestBudgetError } from "../_shared/requestBudget.ts";
import {
  handleCheckSubscriptionRequest,
  loadPriceToPlanSlugCatalog,
  scrubEmailsFromMessage,
  type AuthenticatedSupabaseClient,
  type PriceCatalogClient,
  type PriceCatalogRow,
} from "./requestHandler.ts";
import { resetOfferEligibilityCache } from "./offerEligibility.ts";
import type { CheckSubscriptionStripeClient } from "./subscriptionStatusCheck.ts";

function makeCatalogClient(
  rows: PriceCatalogRow[] | null,
  error: { message: string } | null = null,
): PriceCatalogClient {
  return {
    from: () => ({
      select: () => Promise.resolve({ data: rows, error }),
    }),
  };
}

function makeUserClient(opts: {
  claimsError?: { message: string } | null;
  claims?: Record<string, unknown> | null;
  userId?: string;
  userEmail?: string;
  dbRows?: Array<{ stripe_customer_id: string | null; stripe_subscription_id: string | null }>;
  dbError?: { message: string } | null;
}): AuthenticatedSupabaseClient {
  return {
    auth: {
      // deno-lint-ignore require-await
      getClaims: async () => ({
        data: opts.claimsError
          ? null
          : {
            claims: opts.claims !== undefined
              ? opts.claims
              : { sub: opts.userId ?? "user-1", email: opts.userEmail ?? "alice@example.com" },
          },
        error: opts.claimsError ?? null,
      }),
    },
    from: () => ({
      select: () => ({
        eq: () =>
          Promise.resolve({
            data: opts.dbError ? null : (opts.dbRows ?? []),
            error: opts.dbError ?? null,
          }),
      }),
    }),
  };
}

Deno.test("loadPriceToPlanSlugCatalog loads object/array joins and fails open on error", async () => {
  const loaded = await loadPriceToPlanSlugCatalog(
    makeCatalogClient([
      { stripe_price_id: "price_custom_pro", subscription_plans: { slug: " Pro " } },
      { stripe_price_id: "price_custom_ent", subscription_plans: [{ slug: "ENTERPRISE" }] },
      { stripe_price_id: "price_missing_plan", subscription_plans: null },
    ]),
  );
  assertEquals(loaded, {
    price_custom_pro: "pro",
    price_custom_ent: "enterprise",
  });

  const logs: string[] = [];
  const errored = await loadPriceToPlanSlugCatalog(
    makeCatalogClient(null, { message: "permission denied" }),
    (step) => logs.push(step),
  );
  assertEquals(errored, undefined);
  assertEquals(logs, ["Price catalog lookup failed, falling back to static map"]);

  const throwingClient: PriceCatalogClient = {
    from: () => ({
      select: () => Promise.reject(new Error("connection reset")),
    }),
  };
  assertEquals(await loadPriceToPlanSlugCatalog(throwingClient), undefined);
});

Deno.test("handleCheckSubscriptionRequest wires DB price catalog and fails open when catalog fails", async () => {
  resetOfferEligibilityCache();
  const dynamicPrice = "price_catalog_only_ent";

  const stripe: CheckSubscriptionStripeClient = {
    customers: {
      // deno-lint-ignore require-await
      list: async () => ({
        data: [{ id: "cus_1", metadata: { supabase_user_id: "user-1" } }],
        has_more: false,
      }),
    },
    subscriptions: {
      // deno-lint-ignore require-await
      list: async () => ({
        data: [
          {
            id: "sub_catalog",
            status: "active",
            customer: "cus_1",
            cancel_at_period_end: false,
            items: {
              data: [
                {
                  price: { id: dynamicPrice, product: "prod_ent" },
                  current_period_end: 1_850_000_000,
                },
              ],
            },
          },
        ],
        has_more: false,
      }),
    },
  };

  const okRes = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt", "Content-Type": "application/json" },
      body: JSON.stringify({ include_offer_eligibility: false }),
    }),
    {
      createUserClient: () => makeUserClient({}),
      createServiceRoleClient: () =>
        makeCatalogClient([
          { stripe_price_id: dynamicPrice, subscription_plans: { slug: "enterprise" } },
        ]),
      hasStripeConfigured: true,
      createStripeClient: () => stripe,
      logStep: () => {},
    },
  );
  assertEquals(okRes.status, 200);
  const okBody = await okRes.json();
  assertEquals(okBody.subscribed, true);
  assertEquals(okBody.plan_slug, "enterprise");

  // Failing catalog lookup must not break the endpoint
  const fallbackRes = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt" },
    }),
    {
      createUserClient: () => makeUserClient({}),
      createServiceRoleClient: () => makeCatalogClient(null, { message: "catalog timeout" }),
      hasStripeConfigured: true,
      createStripeClient: () => stripe,
      logStep: () => {},
    },
  );
  assertEquals(fallbackRes.status, 200);
  const fallbackBody = await fallbackRes.json();
  assertEquals(fallbackBody.subscribed, true);
  assertEquals(fallbackBody.plan_slug, null);
});

Deno.test("handleCheckSubscriptionRequest returns fixed 500 messages and logs only safe structured error diagnostics", async () => {
  assertEquals(
    scrubEmailsFromMessage(
      "Error for Alice@Example.com and bob.smith+1@corp.co.uk",
      "alice@example.com",
    ),
    "Error for a***@example.com and b***@corp.co.uk",
  );

  const logEntries: Array<{ step: string; details: unknown }> = [];
  const callerEmail = "Alice.Caller@Example.COM";
  const thirdPartyEmail = "other.person@vendor.io";

  const nonTimeoutRes = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt" },
    }),
    {
      createUserClient: () => makeUserClient({ userEmail: callerEmail }),
      hasStripeConfigured: true,
      createStripeClient: () => ({
        customers: {
          // deno-lint-ignore require-await
          list: async () => {
            const err = new Error(
              `Invalid request for ${callerEmail} (cc ${thirdPartyEmail})`,
            ) as Error & { code?: string };
            err.code = "invalid_request_error";
            throw err;
          },
        },
        subscriptions: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
      }),
      logStep: (step, details) => {
        logEntries.push({ step, details });
      },
    },
  );

  assertEquals(nonTimeoutRes.status, 500);
  const body = await nonTimeoutRes.json();
  const serializedLogs = JSON.stringify(logEntries);

  assertEquals(serializedLogs.toLowerCase().includes(callerEmail.toLowerCase()), false);
  assertEquals(serializedLogs.toLowerCase().includes(thirdPartyEmail.toLowerCase()), false);
  assertEquals(body, {
    error: "Unable to verify subscription status. Please try again later.",
  });
  const errorEntry = logEntries.find((entry) => entry.step === "ERROR");
  assertEquals(errorEntry?.details, {
    code: "invalid_request_error",
    name: "Error",
    timedOut: false,
  });

  // Timeout errors map to the fixed timeout message and timedOut: true
  const timeoutLogs: Array<{ step: string; details: unknown }> = [];
  const timeoutRes = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt" },
    }),
    {
      createUserClient: () => makeUserClient({ userEmail: callerEmail }),
      hasStripeConfigured: true,
      createStripeClient: () => ({
        customers: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
        subscriptions: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
      }),
      // deno-lint-ignore require-await
      checkStatus: async () => {
        throw new Error("Stripe subscription check timeout: exceeded 10000ms request budget");
      },
      logStep: (step, details) => {
        timeoutLogs.push({ step, details });
      },
    },
  );

  assertEquals(timeoutRes.status, 500);
  assertEquals(await timeoutRes.json(), {
    error: "Subscription status check timed out. Please try again.",
  });
  const timeoutErrorEntry = timeoutLogs.find((entry) => entry.step === "ERROR");
  assertEquals(timeoutErrorEntry?.details, {
    name: "Error",
    timedOut: true,
  });
});

Deno.test("handleCheckSubscriptionRequest wraps logStep with safeLogStep across catalog and status check", async () => {
  const callerEmail = "Secret.User@Example.COM";
  const leakedEmail = "leaked.admin@vendor.org";
  const logEntries: string[] = [];

  const res = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt" },
    }),
    {
      createUserClient: () => makeUserClient({ userEmail: callerEmail }),
      createServiceRoleClient: () =>
        makeCatalogClient(null, { message: `Catalog failed for ${callerEmail}` }),
      hasStripeConfigured: true,
      createStripeClient: () => ({
        customers: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
        subscriptions: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
      }),
      checkStatus: async (input) => {
        input.logStep?.(`Status note for ${callerEmail}`, {
          nested: { ownerEmail: leakedEmail, note: `Contact ${callerEmail}` },
        });
        return {
          subscribed: false,
          product_id: null,
          price_id: null,
          plan_slug: null,
          subscription_end: null,
          cancel_at_period_end: false,
        };
      },
      logStep: (step, details) => {
        logEntries.push(`${step}:${JSON.stringify(details ?? null)}`);
      },
    },
  );

  assertEquals(res.status, 200);
  const combinedLogs = logEntries.join("\n");
  assertEquals(combinedLogs.toLowerCase().includes(callerEmail.toLowerCase()), false);
  assertEquals(combinedLogs.toLowerCase().includes(leakedEmail.toLowerCase()), false);
  assertEquals(combinedLogs.includes("S***@Example.COM"), true);
  assertEquals(combinedLogs.includes("l***@vendor.org"), true);
});

Deno.test("loadPriceToPlanSlugCatalog aborts on timeout and counts against request budget in handleCheckSubscriptionRequest", async () => {
  let aborted = false;
  const logs: string[] = [];

  const hangingCatalogClient: PriceCatalogClient = {
    from: () => ({
      select: () => {
        const query = {
          abortSignal(signal: AbortSignal) {
            signal.addEventListener("abort", () => {
              aborted = true;
            });
            return query;
          },
          then() {
            // Intentionally never settles within timeout
            return new Promise<never>(() => {});
          },
        };
        return query as unknown as ReturnType<
          ReturnType<PriceCatalogClient["from"]>["select"]
        >;
      },
    }),
  };

  const timedOutCatalog = await loadPriceToPlanSlugCatalog(
    hangingCatalogClient,
    (step) => logs.push(step),
    15,
  );
  assertEquals(timedOutCatalog, undefined);
  assertEquals(aborted, true);
  assertEquals(logs, ["Price catalog lookup timed out, falling back to static map"]);

  // Catalog lookup duration shares the same 10s request budget in handleCheckSubscriptionRequest
  let fakeClockMs = 1_000;
  let observedStartMs: number | undefined;
  let observedBudgetMs: number | undefined;
  const slowCatalogClient: PriceCatalogClient = {
    from: () => ({
      select: async () => {
        fakeClockMs += 2_000;
        return { data: [], error: null };
      },
    }),
  };

  const budgetRes = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt" },
    }),
    {
      createUserClient: () => makeUserClient({}),
      createServiceRoleClient: () => slowCatalogClient,
      hasStripeConfigured: true,
      createStripeClient: () => ({
        customers: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
        subscriptions: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
      }),
      getNowMs: () => fakeClockMs,
      requestBudgetMs: 10_000,
      // deno-lint-ignore require-await
      checkStatus: async (input) => {
        observedStartMs = input.requestStartMs;
        observedBudgetMs = input.requestBudgetMs;
        return {
          subscribed: false,
          product_id: null,
          price_id: null,
          plan_slug: null,
          subscription_end: null,
          cancel_at_period_end: false,
        };
      },
      logStep: () => {},
    },
  );
  assertEquals(budgetRes.status, 200);
  assertEquals(observedStartMs, 1_000);
  assertEquals(observedBudgetMs, 10_000);

  // If catalog lookup alone exhausts the request budget, request fails closed with timeout 500
  let exhaustedClockMs = 5_000;
  const exhaustedCatalogClient: PriceCatalogClient = {
    from: () => ({
      select: async () => {
        exhaustedClockMs += 10_000;
        return { data: [], error: null };
      },
    }),
  };
  const exhaustedRes = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt" },
    }),
    {
      createUserClient: () => makeUserClient({}),
      createServiceRoleClient: () => exhaustedCatalogClient,
      hasStripeConfigured: true,
      createStripeClient: () => ({
        customers: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
        subscriptions: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
      }),
      getNowMs: () => exhaustedClockMs,
      requestBudgetMs: 10_000,
      logStep: () => {},
    },
  );
  assertEquals(exhaustedRes.status, 500);
  assertEquals(await exhaustedRes.json(), {
    error: "Subscription status check timed out. Please try again.",
  });
});

Deno.test("gex8 regression: request deadline bounds getClaims, req.json(), and no-Stripe exit without swallowing timeout", async () => {
  const dummyStripe: CheckSubscriptionStripeClient = {
    customers: {
      // deno-lint-ignore require-await
      list: async () => ({ data: [], has_more: false }),
    },
    subscriptions: {
      // deno-lint-ignore require-await
      list: async () => ({ data: [], has_more: false }),
    },
  };

  // 1) Hanging auth.getClaims times out within requestBudgetMs
  const hangingAuthRes = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt" },
    }),
    {
      createUserClient: () => ({
        auth: {
          getClaims: () => new Promise<never>(() => {}),
        },
        from: () => ({
          select: () => ({
            eq: () => Promise.resolve({ data: [], error: null }),
          }),
        }),
      }),
      hasStripeConfigured: true,
      createStripeClient: () => dummyStripe,
      requestBudgetMs: 20,
      logStep: () => {},
    },
  );
  assertEquals(hangingAuthRes.status, 500);
  assertEquals(await hangingAuthRes.json(), {
    error: "Subscription status check timed out. Please try again.",
  });

  // 2) Hanging real Request body stream is NOT swallowed to null; cancels stream and fails closed with timeout 500
  let cancelled = false;
  const hangingStream = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  const hangingBodyReq = new Request(
    "https://api.postora.cloud/functions/v1/check-subscription",
    {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt", "Content-Type": "application/json" },
      body: hangingStream,
      duplex: "half",
    } as RequestInit,
  );
  const hangingBodyRes = await handleCheckSubscriptionRequest(
    hangingBodyReq,
    {
      createUserClient: () => makeUserClient({}),
      hasStripeConfigured: true,
      createStripeClient: () => dummyStripe,
      requestBudgetMs: 30,
      logStep: () => {},
    },
  );
  assertEquals(hangingBodyRes.status, 500);
  assertEquals(cancelled, true);
  assertEquals(await hangingBodyRes.json(), {
    error: "Subscription status check timed out. Please try again.",
  });

  // 3) Genuine empty and malformed JSON bodies within budget still fall back to null and return 200
  const emptyBodyRes = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt", "Content-Type": "application/json" },
      body: "   ",
    }),
    {
      createUserClient: () => makeUserClient({}),
      hasStripeConfigured: false,
      createStripeClient: () => dummyStripe,
      requestBudgetMs: 5_000,
      logStep: () => {},
    },
  );
  assertEquals(emptyBodyRes.status, 200);
  assertEquals(await emptyBodyRes.json(), {
    subscribed: null,
    stripe_unavailable: true,
  });

  const malformedJsonRes = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt", "Content-Type": "application/json" },
      body: "{not-json",
    }),
    {
      createUserClient: () => makeUserClient({}),
      hasStripeConfigured: false,
      createStripeClient: () => dummyStripe,
      requestBudgetMs: 5_000,
      logStep: () => {},
    },
  );
  assertEquals(malformedJsonRes.status, 200);
  assertEquals(await malformedJsonRes.json(), {
    subscribed: null,
    stripe_unavailable: true,
  });

  // 4) No-Stripe exit fails closed if request deadline is already exhausted after auth/body read
  let noStripeClockMs = 1_000;
  const slowAuthUserClient = makeUserClient({});
  const origGetClaims = slowAuthUserClient.auth.getClaims;
  slowAuthUserClient.auth.getClaims = async (token) => {
    noStripeClockMs += 10_000;
    return await origGetClaims(token);
  };
  const noStripeExpiredRes = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt" },
    }),
    {
      createUserClient: () => slowAuthUserClient,
      hasStripeConfigured: false,
      createStripeClient: () => dummyStripe,
      getNowMs: () => noStripeClockMs,
      requestBudgetMs: 10_000,
      logStep: () => {},
    },
  );
  assertEquals(noStripeExpiredRes.status, 500);
  assertEquals(await noStripeExpiredRes.json(), {
    error: "Subscription status check timed out. Please try again.",
  });
});

Deno.test("hardening: missing, empty, or non-string claims.sub returns 401 and logs refusal", async () => {
  const dummyStripe: CheckSubscriptionStripeClient = {
    customers: {
      // deno-lint-ignore require-await
      list: async () => ({ data: [], has_more: false }),
    },
    subscriptions: {
      // deno-lint-ignore require-await
      list: async () => ({ data: [], has_more: false }),
    },
  };

  const invalidClaimsCases: Array<{ label: string; claims: Record<string, unknown> }> = [
    { label: "missing sub", claims: { email: "alice@example.com" } },
    { label: "empty sub", claims: { sub: "", email: "alice@example.com" } },
    { label: "whitespace sub", claims: { sub: "   ", email: "alice@example.com" } },
    { label: "numeric sub", claims: { sub: 12345, email: "alice@example.com" } },
    { label: "null sub", claims: { sub: null, email: "alice@example.com" } },
    { label: "object sub", claims: { sub: { id: "user-1" }, email: "alice@example.com" } },
  ];

  for (const testCase of invalidClaimsCases) {
    const logs: string[] = [];
    const res = await handleCheckSubscriptionRequest(
      new Request("https://api.postora.cloud/functions/v1/check-subscription", {
        method: "POST",
        headers: { Authorization: "Bearer test-jwt" },
      }),
      {
        createUserClient: () => makeUserClient({ claims: testCase.claims }),
        hasStripeConfigured: true,
        createStripeClient: () => dummyStripe,
        logStep: (step) => logs.push(step),
      },
    );

    assertEquals(res.status, 401, testCase.label);
    assertEquals(await res.json(), { error: "Unauthorized: invalid token" }, testCase.label);
    assertEquals(
      logs.includes("User ID not found in claims"),
      true,
      `expected refusal log for ${testCase.label}`,
    );
  }
});

Deno.test("hardening: invalid requestBudgetMs or getNowMs RangeError returns sanitized 500", async () => {
  const dummyStripe: CheckSubscriptionStripeClient = {
    customers: {
      // deno-lint-ignore require-await
      list: async () => ({ data: [], has_more: false }),
    },
    subscriptions: {
      // deno-lint-ignore require-await
      list: async () => ({ data: [], has_more: false }),
    },
  };

  const invalidBudgetCases: Array<{
    label: string;
    requestBudgetMs?: number;
    getNowMs?: () => number;
  }> = [
    { label: "zero requestBudgetMs", requestBudgetMs: 0 },
    { label: "negative requestBudgetMs", requestBudgetMs: -500 },
    { label: "NaN requestBudgetMs", requestBudgetMs: Number.NaN },
    { label: "NaN getNowMs", requestBudgetMs: 5_000, getNowMs: () => Number.NaN },
    { label: "Infinity getNowMs", requestBudgetMs: 5_000, getNowMs: () => Number.POSITIVE_INFINITY },
  ];

  for (const testCase of invalidBudgetCases) {
    const logs: Array<{ step: string; details: unknown }> = [];
    const res = await handleCheckSubscriptionRequest(
      new Request("https://api.postora.cloud/functions/v1/check-subscription", {
        method: "POST",
        headers: { Authorization: "Bearer test-jwt" },
      }),
      {
        createUserClient: () => makeUserClient({}),
        hasStripeConfigured: true,
        createStripeClient: () => dummyStripe,
        requestBudgetMs: testCase.requestBudgetMs,
        getNowMs: testCase.getNowMs,
        logStep: (step, details) => {
          logs.push({ step, details });
        },
      },
    );

    assertEquals(res.status, 500, testCase.label);
    assertEquals(
      await res.json(),
      { error: "Unable to verify subscription status. Please try again later." },
      testCase.label,
    );
    const errorEntry = logs.find((entry) => entry.step === "ERROR");
    assertEquals(
      errorEntry?.details,
      { name: "RangeError", timedOut: false },
      testCase.label,
    );
  }
});

Deno.test("hardening: DB read failure returns 500 and never falls back to Free", async () => {
  const logs: Array<{ step: string; details: unknown }> = [];
  const res = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt" },
    }),
    {
      createUserClient: () =>
        makeUserClient({ dbError: { message: "relation user_subscriptions timeout" } }),
      hasStripeConfigured: true,
      createStripeClient: () => ({
        customers: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
        subscriptions: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
      }),
      logStep: (step, details) => {
        logs.push({ step, details });
      },
    },
  );

  assertEquals(res.status, 500);
  const body = await res.json();
  assertEquals("subscribed" in body, false);
  assertEquals("plan_slug" in body, false);
  assertEquals(
    logs.some((entry) => entry.step === "ERROR"),
    true,
  );
});

Deno.test("PR #797 Round 3: already-locked Request body falls back to null (200, not 500)", async () => {
  const lockedReq = new Request("https://api.postora.cloud/functions/v1/check-subscription", {
    method: "POST",
    headers: { Authorization: "Bearer test-jwt", "Content-Type": "application/json" },
    body: JSON.stringify({ include_offer_eligibility: true }),
  });
  const externalReader = lockedReq.body?.getReader();

  try {
    const res = await handleCheckSubscriptionRequest(lockedReq, {
      createUserClient: () => makeUserClient({}),
      hasStripeConfigured: false,
      createStripeClient: () => ({
        customers: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
        subscriptions: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
      }),
      requestBudgetMs: 5_000,
      logStep: () => {},
    });

    assertEquals(res.status, 200);
    assertEquals(await res.json(), {
      subscribed: null,
      stripe_unavailable: true,
    });
  } finally {
    await externalReader?.cancel().catch(() => {});
    try {
      externalReader?.releaseLock();
    } catch {
      // Ignore if already released.
    }
  }
});

Deno.test("#800 P2-2: forwards maxStripeCalls to checkStatus and maps RequestBudgetError(timedOut: false) to generic 500", async () => {
  let observedMaxStripeCalls: number | undefined;
  const forwardRes = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt" },
    }),
    {
      createUserClient: () => makeUserClient({}),
      hasStripeConfigured: true,
      maxStripeCalls: 42,
      createStripeClient: () => ({
        customers: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
        subscriptions: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
      }),
      // deno-lint-ignore require-await
      checkStatus: async (input) => {
        observedMaxStripeCalls = input.maxStripeCalls;
        return {
          subscribed: false,
          product_id: null,
          price_id: null,
          plan_slug: null,
          subscription_end: null,
          cancel_at_period_end: false,
        };
      },
      logStep: () => {},
    },
  );
  assertEquals(forwardRes.status, 200);
  assertEquals(observedMaxStripeCalls, 42);

  const logs: Array<{ step: string; details: unknown }> = [];
  const capRes = await handleCheckSubscriptionRequest(
    new Request("https://api.postora.cloud/functions/v1/check-subscription", {
      method: "POST",
      headers: { Authorization: "Bearer test-jwt" },
    }),
    {
      createUserClient: () => makeUserClient({}),
      hasStripeConfigured: true,
      createStripeClient: () => ({
        customers: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
        subscriptions: {
          // deno-lint-ignore require-await
          list: async () => ({ data: [], has_more: false }),
        },
      }),
      // deno-lint-ignore require-await
      checkStatus: async () => {
        throw new RequestBudgetError("Call cap exhausted", false);
      },
      logStep: (step, details) => {
        logs.push({ step, details });
      },
    },
  );
  assertEquals(capRes.status, 500);
  assertEquals(await capRes.json(), {
    error: "Unable to verify subscription status. Please try again later.",
  });
  const errorEntry = logs.find((entry) => entry.step === "ERROR");
  assertEquals(errorEntry?.details, {
    name: "RequestBudgetError",
    timedOut: false,
  });
});
