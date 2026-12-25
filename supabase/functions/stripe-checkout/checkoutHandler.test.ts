import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  CHECKOUT_IDEMPOTENCY_BUCKET_MS,
  CHECKOUT_STRIPE_BUDGET_MS,
  CheckoutHistoryVerificationError,
  CheckoutUserError,
  deriveStripeIdempotencyKey,
  handleCheckoutRequest,
  MAX_STRIPE_COUPON_AMOUNT_OFF_CENTS,
  MAX_STRIPE_COUPON_NAME_LENGTH,
  resolveValidatedCouponDiscount,
  truncateCodePoints,
  UNABLE_TO_VERIFY_HISTORY_ERROR,
  type CheckoutCoupon,
  type CheckoutDeps,
  type CheckoutPlan,
  type CheckoutProfile,
  type CheckoutSessionCreateParams,
  type CheckoutStore,
  type CheckoutUserSubscription,
  type StripeCheckoutClient,
} from "./checkoutHandler.ts";
import type { StripeSubscriptionLike } from "../stripe-webhook/metadata.ts";
import {
  FIRST_MONTH_COUPON_ID,
  PRO_YEARLY_PROMO_PRICE_ID,
  REGULAR_PRICE_IDS,
  type StripeCouponLike,
} from "./firstMonthOffer.ts";

const PRO_PLAN: CheckoutPlan = {
  id: "plan-pro",
  slug: "pro",
  name: "Pro",
  price_monthly: 19.99,
  price_yearly: 199.99,
};
const BUSINESS_PLAN: CheckoutPlan = {
  id: "plan-biz",
  slug: "business",
  name: "Business",
  price_monthly: 49.99,
  price_yearly: 499.99,
};

interface FakeHarnessOptions {
  plan?: CheckoutPlan | null;
  profile?: CheckoutProfile | null;
  userSubscriptions?: CheckoutUserSubscription[];
  activeCoupon?: CheckoutCoupon | null;
  userCouponRedemptionsCount?: unknown;
  userCouponRedemptionsError?: unknown;
  stripeCustomers?: Array<{
    id: string;
    deleted?: boolean;
    metadata?: Record<string, string | null | undefined> | null;
  }>;
  stripeCustomersByEmail?: Record<
    string,
    Array<{
      id: string;
      deleted?: boolean;
      metadata?: Record<string, string | null | undefined> | null;
    }>
  >;
  stripeCustomerPages?: Array<{
    data: Array<{
      id: string;
      deleted?: boolean;
      metadata?: Record<string, string | null | undefined> | null;
    }>;
    has_more: boolean;
  }>;
  stripeCustomersById?: Record<
    string,
    {
      id: string;
      deleted?: boolean;
      metadata?: Record<string, string | null | undefined> | null;
    }
  >;
  stripeCustomerRetrieveErrorsById?: Record<string, unknown>;
  stripeCustomersHasMore?: boolean;
  priorStripeSubsByCustomer?: Record<string, Array<{ id: string; status?: string }>>;
  priorStripeSubPagesByCustomer?: Record<
    string,
    Array<{ data: Array<{ id: string; status?: string }>; has_more?: boolean }>
  >;
  priorStripeSubListErrorsByCustomer?: Record<string, unknown>;
  priorStripeSubListErrorsByCustomerAndCursor?: Record<string, unknown>;
  onSubscriptionsList?: (customer?: string, startingAfter?: string) => Promise<void> | void;
  onIncrementCouponUses?: (id: string, nextUses: number) => Promise<void>;
  logStep?: (step: string, details?: unknown) => void;
  stripeSubscriptionsById?: Record<string, StripeSubscriptionLike>;
  stripeSubscriptionRetrieveErrorsById?: Record<string, unknown>;
  globalActiveSubCount?: number;
  globalActiveHasMore?: boolean;
  existingCoupon?: StripeCouponLike | null;
  couponRetrieveError?: unknown;
  couponCreateError?: unknown;
  globalSubsListError?: unknown;
  proProductId?: string | null;
  getNowMs?: () => number;
  requestBudgetMs?: number;
  requestStartMs?: number;
  maxStripeCalls?: number;
  couponIncrementTimeoutMs?: number;
  idempotencyKey?: string | null;
}

function makeFakeDeps(opts: FakeHarnessOptions = {}) {
  const createdSessions: CheckoutSessionCreateParams[] = [];
  const createdCustomers: Array<{ email?: string; name?: string; metadata?: Record<string, string> }> = [];
  const createdCoupons: Array<Record<string, unknown>> = [];
  const customerCreateOptions: Array<{ idempotencyKey?: string } | undefined> = [];
  const couponCreateOptions: Array<{ idempotencyKey?: string } | undefined> = [];
  const sessionCreateOptions: Array<{ idempotencyKey?: string } | undefined> = [];
  const retrieveCalls: Array<{ id: string; params?: { expand?: string[] } }> = [];
  const retrievedSubIds: string[] = [];
  const incrementedCoupons: Array<{ id: string; nextUses: number }> = [];
  const findActiveCouponCalls: string[] = [];
  const countUserCouponRedemptionsCalls: Array<{ couponId: string; userId: string }> = [];
  const customerListEmails: string[] = [];
  const customerListCursors: Array<string | undefined> = [];
  const subListCursorsByCustomer = new Map<string, Array<string | undefined>>();
  const subPageCallCountByCustomer = new Map<string, number>();
  let createdCustomerCount = 0;

  const resolvedProProductId =
    opts.proProductId === undefined ? "prod_pro_live" : opts.proProductId;

  let storedCoupon: StripeCouponLike | null = opts.existingCoupon === undefined
    ? {
      id: FIRST_MONTH_COUPON_ID,
      valid: true,
      amount_off: 1499,
      currency: "usd",
      duration: "once",
      applies_to: resolvedProProductId ? { products: [resolvedProProductId] } : undefined,
    }
    : opts.existingCoupon;

  const hasCustomerRetrieve = Boolean(
    opts.stripeCustomersById || opts.stripeCustomerRetrieveErrorsById,
  );
  const hasSubscriptionRetrieve = Boolean(
    opts.stripeSubscriptionsById || opts.stripeSubscriptionRetrieveErrorsById,
  );

  const stripe: StripeCheckoutClient = {
    customers: {
      // deno-lint-ignore require-await
      list: async ({ email, starting_after }) => {
        customerListEmails.push(email);
        customerListCursors.push(starting_after);
        if (opts.stripeCustomersByEmail) {
          const allMatching = opts.stripeCustomersByEmail[email] ?? [];
          const startIdx = starting_after
            ? allMatching.findIndex((customer) => customer.id === starting_after) + 1
            : 0;
          const sliceStart = startIdx > 0 ? startIdx : 0;
          const page = allMatching.slice(sliceStart, sliceStart + 100);
          return {
            data: page,
            has_more: sliceStart + 100 < allMatching.length,
          };
        }
        if (opts.stripeCustomerPages) {
          if (!starting_after) {
            return opts.stripeCustomerPages[0] ?? { data: [], has_more: false };
          }
          const prevIdx = opts.stripeCustomerPages.findIndex((page) =>
            page.data.some((customer) => customer.id === starting_after)
          );
          if (prevIdx >= 0 && prevIdx + 1 < opts.stripeCustomerPages.length) {
            return opts.stripeCustomerPages[prevIdx + 1];
          }
          return { data: [], has_more: false };
        }
        return {
          data: opts.stripeCustomers ?? [],
          has_more: opts.stripeCustomersHasMore ?? false,
        };
      },
      ...(hasCustomerRetrieve
        ? {
          // deno-lint-ignore require-await
          retrieve: async (id: string) => {
            if (opts.stripeCustomerRetrieveErrorsById?.[id]) {
              throw opts.stripeCustomerRetrieveErrorsById[id];
            }
            const customer = opts.stripeCustomersById?.[id];
            if (!customer) {
              throw {
                statusCode: 404,
                code: "resource_missing",
                message: `No such customer: ${id}`,
              };
            }
            return customer;
          },
        }
        : {}),
      // deno-lint-ignore require-await
      create: async (params, options?: { idempotencyKey?: string }) => {
        createdCustomerCount += 1;
        createdCustomers.push(params);
        customerCreateOptions.push(options);
        return { id: `cus_new_${createdCustomerCount}` };
      },
    },
    subscriptions: {
      // deno-lint-ignore require-await
      list: async ({ customer, status, starting_after }) => {
        if (opts.onSubscriptionsList) {
          await opts.onSubscriptionsList(customer, starting_after);
        }
        if (!customer && status === "active") {
          if (opts.globalSubsListError) throw opts.globalSubsListError;
          const count = opts.globalActiveSubCount ?? 0;
          return {
            data: Array.from({ length: count }, (_, i) => ({ id: `sub_active_${i}` })),
            has_more: opts.globalActiveHasMore ?? false,
          };
        }
        if (customer && status === "all") {
          const cursors = subListCursorsByCustomer.get(customer) ?? [];
          cursors.push(starting_after);
          subListCursorsByCustomer.set(customer, cursors);

          const cursorKey = `${customer}:${starting_after ?? ""}`;
          if (opts.priorStripeSubListErrorsByCustomerAndCursor?.[cursorKey]) {
            throw opts.priorStripeSubListErrorsByCustomerAndCursor[cursorKey];
          }
          if (opts.priorStripeSubListErrorsByCustomer?.[customer]) {
            throw opts.priorStripeSubListErrorsByCustomer[customer];
          }
          if (opts.priorStripeSubPagesByCustomer?.[customer]) {
            const callIdx = subPageCallCountByCustomer.get(customer) ?? 0;
            subPageCallCountByCustomer.set(customer, callIdx + 1);
            return opts.priorStripeSubPagesByCustomer[customer][callIdx] ??
              { data: [], has_more: false };
          }
          return { data: opts.priorStripeSubsByCustomer?.[customer] ?? [] };
        }
        return { data: [] };
      },
      ...(hasSubscriptionRetrieve
        ? {
          // deno-lint-ignore require-await
          retrieve: async (id: string) => {
            retrievedSubIds.push(id);
            if (opts.stripeSubscriptionRetrieveErrorsById?.[id]) {
              throw opts.stripeSubscriptionRetrieveErrorsById[id];
            }
            const sub = opts.stripeSubscriptionsById?.[id];
            if (!sub) {
              throw {
                statusCode: 404,
                code: "resource_missing",
                message: `No such subscription: ${id}`,
              };
            }
            return sub;
          },
        }
        : {}),
    },
    prices: {
      // deno-lint-ignore require-await
      retrieve: async (id: string) => ({
        id,
        product: resolvedProProductId,
      }),
    },
    coupons: {
      // deno-lint-ignore require-await
      retrieve: async (id: string, params?: { expand?: string[] }) => {
        retrieveCalls.push({ id, params });
        if (opts.couponRetrieveError) throw opts.couponRetrieveError;
        if (!storedCoupon || storedCoupon.id !== id) {
          throw { statusCode: 404, code: "resource_missing", message: `No such coupon: ${id}` };
        }
        return storedCoupon;
      },
      // deno-lint-ignore require-await
      create: async (params, options?: { idempotencyKey?: string }) => {
        if (opts.couponCreateError) throw opts.couponCreateError;
        createdCoupons.push(params as unknown as Record<string, unknown>);
        couponCreateOptions.push(options);
        const created: StripeCouponLike = {
          id: params.id ?? `cpn_${createdCoupons.length}`,
          valid: true,
          amount_off: params.amount_off ?? null,
          currency: params.currency ?? null,
          duration: params.duration,
          applies_to: params.applies_to,
        };
        if (params.id === FIRST_MONTH_COUPON_ID) {
          storedCoupon = created;
        }
        return created;
      },
    },
    checkout: {
      sessions: {
        // deno-lint-ignore require-await
        create: async (params, options?: { idempotencyKey?: string }) => {
          createdSessions.push(params);
          sessionCreateOptions.push(options);
          return { id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" };
        },
      },
    },
  };

  const store: CheckoutStore = {
    // deno-lint-ignore require-await
    findPlanById: async () => (opts.plan === undefined ? PRO_PLAN : opts.plan),
    // deno-lint-ignore require-await
    findProfileByUserId: async () =>
      opts.profile === undefined
        ? { full_name: "Test User" }
        : opts.profile,
    // deno-lint-ignore require-await
    findUserSubscriptions: async () => opts.userSubscriptions ?? [],
    // deno-lint-ignore require-await
    findActiveCouponByCode: async (code) => {
      findActiveCouponCalls.push(code);
      return opts.activeCoupon ?? null;
    },
    // deno-lint-ignore require-await
    countUserCouponRedemptions: async (couponId, userId) => {
      countUserCouponRedemptionsCalls.push({ couponId, userId });
      if (opts.userCouponRedemptionsError !== undefined) {
        throw opts.userCouponRedemptionsError;
      }
      return (opts.userCouponRedemptionsCount === undefined
        ? 0
        : opts.userCouponRedemptionsCount) as number;
    },
    // deno-lint-ignore require-await
    incrementCouponUses: async (id, nextUses) => {
      incrementedCoupons.push({ id, nextUses });
      if (opts.onIncrementCouponUses) {
        await opts.onIncrementCouponUses(id, nextUses);
      }
    },
  };

  const deps: CheckoutDeps = {
    stripe,
    store,
    logStep: opts.logStep ?? (() => {}),
    getNowMs: opts.getNowMs,
    requestBudgetMs: opts.requestBudgetMs,
    requestStartMs: opts.requestStartMs,
    maxStripeCalls: opts.maxStripeCalls,
    couponIncrementTimeoutMs: opts.couponIncrementTimeoutMs,
    idempotencyKey: opts.idempotencyKey,
  };
  return {
    deps,
    createdSessions,
    createdCustomers,
    createdCoupons,
    customerCreateOptions,
    couponCreateOptions,
    sessionCreateOptions,
    retrieveCalls,
    retrievedSubIds,
    incrementedCoupons,
    findActiveCouponCalls,
    countUserCouponRedemptionsCalls,
    customerListEmails,
    customerListCursors,
    subListCursorsByCustomer,
  };
}

Deno.test("eligible new user on Pro monthly gets $19.99 price with once-$14.99 discount and promo codes disabled", async () => {
  const { deps, createdSessions, createdCoupons, retrieveCalls, incrementedCoupons } = makeFakeDeps({
    globalActiveSubCount: 12,
    activeCoupon: {
      id: "coupon-db-1",
      code: "EXTRA20",
      discount_type: "percentage",
      discount_amount: 20,
      valid_from: null,
      expires_at: null,
      max_redemptions: 100,
      total_redemptions: 5,
    },
  });

  const result = await handleCheckoutRequest(deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly", coupon_code: "EXTRA20" },
    origin: "https://postora.cloud",
  });

  assertEquals(result.first_month_offer_applied, true);
  assertEquals(result.discount_applied, false);
  assertEquals(createdSessions.length, 1);
  assertEquals(retrieveCalls[0], {
    id: FIRST_MONTH_COUPON_ID,
    params: { expand: ["applies_to"] },
  });

  const session = createdSessions[0];
  assertEquals(session.line_items, [{ price: REGULAR_PRICE_IDS.pro.monthly, quantity: 1 }]);
  assertEquals(session.discounts, [{ coupon: FIRST_MONTH_COUPON_ID }]);
  assertEquals("allow_promotion_codes" in session, false);
  assertEquals(session.metadata.coupon_id, "");
  assertEquals(session.metadata.coupon_code, "");
  assertEquals(session.metadata.first_month_offer_applied, "true");
  assertEquals(createdCoupons.length, 0);
  assertEquals(incrementedCoupons.length, 0);

  // Even an invalid/non-existent coupon code is ignored without error when eligible
  const bogusRes = await handleCheckoutRequest(deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly", coupon_code: "INVALID_CODE" },
    origin: "https://postora.cloud",
  });
  assertEquals(bogusRes.first_month_offer_applied, true);
  assertEquals(bogusRes.discount_applied, false);
});

Deno.test("creates deterministic first-month coupon restricted to Pro product only when retrieve returns not-found", async () => {
  const { deps, createdSessions, createdCoupons } = makeFakeDeps({
    existingCoupon: null,
    proProductId: "prod_pro_123",
  });

  await handleCheckoutRequest(deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });

  assertEquals(createdCoupons.length, 1);
  assertEquals(createdCoupons[0], {
    id: FIRST_MONTH_COUPON_ID,
    amount_off: 1499,
    currency: "usd",
    duration: "once",
    name: "Pro First Month ($5)",
    applies_to: { products: ["prod_pro_123"] },
    expand: ["applies_to"],
  });
  assertEquals(createdSessions[0].discounts, [{ coupon: FIRST_MONTH_COUPON_ID }]);
});

Deno.test("handles concurrent coupon creation race via resource_already_exists", async () => {
  const { deps, createdSessions } = makeFakeDeps({ existingCoupon: null });
  let retrieveCalls = 0;
  deps.stripe.coupons.retrieve = async () => {
    retrieveCalls += 1;
    if (retrieveCalls === 1) {
      throw { statusCode: 404, code: "resource_missing" };
    }
    return {
      id: FIRST_MONTH_COUPON_ID,
      valid: true,
      amount_off: 1499,
      currency: "usd",
      duration: "once",
      applies_to: { products: ["prod_pro_live"] },
    };
  };
  deps.stripe.coupons.create = async () => {
    throw { statusCode: 400, code: "resource_already_exists", message: "Coupon already exists" };
  };

  const result = await handleCheckoutRequest(deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });

  assertEquals(result.first_month_offer_applied, true);
  assertEquals(createdSessions[0].discounts, [{ coupon: FIRST_MONTH_COUPON_ID }]);
});

Deno.test("fails closed when Pro product ID is missing or coupon applies_to is missing/wrong", async () => {
  const missingProduct = makeFakeDeps({
    existingCoupon: null,
    proProductId: null,
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(missingProduct.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "Pro Stripe product ID",
  );
  assertEquals(missingProduct.createdCoupons.length, 0);
  assertEquals(missingProduct.createdSessions.length, 0);

  const unrestrictedCoupon = makeFakeDeps({
    existingCoupon: {
      id: FIRST_MONTH_COUPON_ID,
      valid: true,
      amount_off: 1499,
      currency: "usd",
      duration: "once",
      applies_to: undefined,
    },
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(unrestrictedCoupon.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "not restricted to Pro product",
  );
  assertEquals(unrestrictedCoupon.createdSessions.length, 0);

  const wrongProductCoupon = makeFakeDeps({
    existingCoupon: {
      id: FIRST_MONTH_COUPON_ID,
      valid: true,
      amount_off: 1499,
      currency: "usd",
      duration: "once",
      applies_to: { products: ["prod_business_only"] },
    },
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(wrongProductCoupon.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "not restricted to Pro product",
  );
  assertEquals(wrongProductCoupon.createdSessions.length, 0);

  const proAndBusinessCoupon = makeFakeDeps({
    existingCoupon: {
      id: FIRST_MONTH_COUPON_ID,
      valid: true,
      amount_off: 1499,
      currency: "usd",
      duration: "once",
      applies_to: { products: ["prod_pro_live", "prod_business_only"] },
    },
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(proAndBusinessCoupon.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "not restricted to Pro product",
  );
  assertEquals(proAndBusinessCoupon.createdSessions.length, 0);
});

Deno.test("fails closed when Stripe coupon retrieval or creation or eligibility check errors on monthly (no legacy $5 fallback)", async () => {
  const retrieveFail = makeFakeDeps({
    couponRetrieveError: { statusCode: 500, message: "Stripe outage" },
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(retrieveFail.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
  );
  assertEquals(retrieveFail.createdSessions.length, 0);

  const createFail = makeFakeDeps({
    existingCoupon: null,
    couponCreateError: { statusCode: 502, message: "Bad gateway" },
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(createFail.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
  );
  assertEquals(createFail.createdSessions.length, 0);

  const eligibilityFail = makeFakeDeps({
    globalSubsListError: new Error("Stripe list timeout"),
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(eligibilityFail.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "Stripe list timeout",
  );
  assertEquals(eligibilityFail.createdSessions.length, 0);

  const invalidCoupon = makeFakeDeps({
    existingCoupon: {
      id: FIRST_MONTH_COUPON_ID,
      valid: false,
      amount_off: 1499,
      currency: "usd",
      duration: "once",
      applies_to: { products: ["prod_pro_live"] },
    },
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(invalidCoupon.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "not valid",
  );
  assertEquals(invalidCoupon.createdSessions.length, 0);
});

Deno.test("ineligible returning Stripe customer pays $19.99/month without first-month discount and keeps promo codes enabled", async () => {
  const { deps, createdSessions } = makeFakeDeps({
    stripeCustomers: [{ id: "cus_prev" }],
    priorStripeSubsByCustomer: {
      cus_prev: [{ id: "sub_old_canceled", status: "canceled" }],
    },
    globalActiveSubCount: 5,
  });

  const result = await handleCheckoutRequest(deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });

  assertEquals(result.first_month_offer_applied, false);
  assertEquals(createdSessions.length, 1);
  assertEquals(createdSessions[0].line_items, [{ price: REGULAR_PRICE_IDS.pro.monthly, quantity: 1 }]);
  assertEquals(createdSessions[0].discounts, undefined);
  assertEquals(createdSessions[0].allow_promotion_codes, true);
  assertEquals(createdSessions[0].metadata.first_month_offer_applied, "false");
});

Deno.test("ineligible user with prior DB stripe_subscription_id can use their own valid coupon", async () => {
  const { deps, createdSessions, incrementedCoupons } = makeFakeDeps({
    userSubscriptions: [{ stripe_customer_id: "cus_db", stripe_subscription_id: "sub_old_db" }],
    activeCoupon: {
      id: "coupon-db-2",
      code: "LOYAL10",
      discount_type: "fixed",
      discount_amount: 10,
      valid_from: null,
      expires_at: null,
      max_redemptions: 10,
      total_redemptions: 1,
    },
  });

  const result = await handleCheckoutRequest(deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly", coupon_code: "loyal10" },
    origin: "https://postora.cloud",
  });

  assertEquals(result.first_month_offer_applied, false);
  assertEquals(result.discount_applied, true);
  assertEquals(result.discount_amount, 10);
  assertEquals(createdSessions[0].line_items, [{ price: REGULAR_PRICE_IDS.pro.monthly, quantity: 1 }]);
  assertEquals(createdSessions[0].discounts, [{ coupon: "cpn_1" }]);
  assertEquals("allow_promotion_codes" in createdSessions[0], false);
  assertEquals(incrementedCoupons, [{ id: "coupon-db-2", nextUses: 2 }]);
});

Deno.test("ineligible when 100 active subscriptions already exist", async () => {
  const { deps, createdSessions } = makeFakeDeps({
    globalActiveSubCount: 100,
  });

  const result = await handleCheckoutRequest(deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });

  assertEquals(result.first_month_offer_applied, false);
  assertEquals(createdSessions[0].line_items, [{ price: REGULAR_PRICE_IDS.pro.monthly, quantity: 1 }]);
  assertEquals(createdSessions[0].discounts, undefined);
  assertEquals(createdSessions[0].allow_promotion_codes, true);
});

Deno.test("rejects checkout with 0 sessions when customers.list has_more is true (incomplete history)", async () => {
  const { deps, createdSessions } = makeFakeDeps({
    stripeCustomers: [{ id: "cus_first_page" }],
    stripeCustomersHasMore: true,
    globalActiveSubCount: 5,
  });

  await assertRejects(
    () =>
      handleCheckoutRequest(deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "Unable to verify existing subscription history",
  );
  assertEquals(createdSessions.length, 0);
});

Deno.test("blocks duplicate checkout for any non-terminal subscription status", async () => {
  for (const status of ["active", "trialing", "past_due", "unpaid", "incomplete", "paused"]) {
    const { deps, createdSessions } = makeFakeDeps({
      stripeCustomers: [{ id: "cus_existing" }],
      priorStripeSubsByCustomer: {
        cus_existing: [{ id: `sub_${status}`, status }],
      },
    });

    await assertRejects(
      () =>
        handleCheckoutRequest(deps, {
          user: { id: "user-1", email: "user@example.com" },
          body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
          origin: "https://postora.cloud",
        }),
      Error,
      "already have an active subscription",
    );
    assertEquals(createdSessions.length, 0);
  }
});

Deno.test("leaves Pro yearly promo, yearly error fallback, and Business plan pricing untouched", async () => {
  const proYearly = makeFakeDeps({ globalActiveSubCount: 10 });
  await handleCheckoutRequest(proYearly.deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "yearly" },
    origin: "https://postora.cloud",
  });
  assertEquals(proYearly.createdSessions[0].line_items, [{ price: PRO_YEARLY_PROMO_PRICE_ID, quantity: 1 }]);
  assertEquals(proYearly.createdSessions[0].discounts, undefined);

  // Yearly promo lookup failure falls back to regular yearly price (unchanged legacy behavior)
  const proYearlyFallback = makeFakeDeps({
    globalSubsListError: new Error("Stripe list timeout"),
  });
  await handleCheckoutRequest(proYearlyFallback.deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "yearly" },
    origin: "https://postora.cloud",
  });
  assertEquals(
    proYearlyFallback.createdSessions[0].line_items,
    [{ price: REGULAR_PRICE_IDS.pro.yearly, quantity: 1 }],
  );

  // Business monthly allows client coupons even when Pro first-month slots are open
  const bizMonthly = makeFakeDeps({
    plan: BUSINESS_PLAN,
    globalActiveSubCount: 10,
    activeCoupon: {
      id: "coupon-biz",
      code: "BIZ25",
      discount_type: "percentage",
      discount_amount: 25,
      valid_from: null,
      expires_at: null,
      max_redemptions: 10,
      total_redemptions: 0,
    },
  });
  const bizResult = await handleCheckoutRequest(bizMonthly.deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "BIZ25" },
    origin: "https://postora.cloud",
  });
  assertEquals(bizResult.discount_applied, true);
  assertEquals(bizResult.first_month_offer_applied, false);
  assertEquals(bizMonthly.createdSessions[0].line_items, [{ price: REGULAR_PRICE_IDS.business.monthly, quantity: 1 }]);
  assertEquals(bizMonthly.createdSessions[0].discounts, [{ coupon: "cpn_1" }]);
});

Deno.test("paginates Stripe customers up to 200 and enforces cap, duplicate detection, and metadata ownership", async () => {
  const makeCustomers = (start: number, count: number) =>
    Array.from({ length: count }, (_, idx) => ({ id: `cus_p_${start + idx}` }));

  // 1) 101 unsubscribed email-matched customers paginate cleanly and remain eligible
  const clean101 = makeFakeDeps({
    stripeCustomerPages: [
      { data: makeCustomers(0, 100), has_more: true },
      { data: makeCustomers(100, 1), has_more: false },
    ],
    globalActiveSubCount: 5,
  });
  const clean101Res = await handleCheckoutRequest(clean101.deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(clean101.customerListCursors, [undefined, "cus_p_99"]);
  assertEquals(clean101Res.first_month_offer_applied, true);
  assertEquals(clean101.createdSessions.length, 1);

  // 2) Short page-1 has_more: true still paginates page 2 cleanly
  const shortPage1 = makeFakeDeps({
    stripeCustomerPages: [
      { data: [{ id: "cus_short_1", metadata: { user_id: "user-1" } }], has_more: true },
      { data: [{ id: "cus_short_2", metadata: { user_id: "user-1" } }], has_more: false },
    ],
    globalActiveSubCount: 5,
  });
  const shortPage1Res = await handleCheckoutRequest(shortPage1.deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(shortPage1.customerListCursors, [undefined, "cus_short_1"]);
  assertEquals(shortPage1Res.first_month_offer_applied, true);

  // 3) Prior canceled sub on page 2 denies first-month offer
  const page2Prior = makeFakeDeps({
    stripeCustomerPages: [
      { data: makeCustomers(0, 100), has_more: true },
      { data: makeCustomers(100, 20), has_more: false },
    ],
    priorStripeSubsByCustomer: {
      cus_p_119: [{ id: "sub_page2_canceled", status: "canceled" }],
    },
    globalActiveSubCount: 5,
  });
  const deniedRes = await handleCheckoutRequest(page2Prior.deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(page2Prior.customerListCursors, [undefined, "cus_p_99"]);
  assertEquals(deniedRes.first_month_offer_applied, false);

  // 4) #573: Duplicate active sub on older customer (page 2) rejects with 0 sessions
  const page2Active = makeFakeDeps({
    stripeCustomerPages: [
      { data: makeCustomers(0, 100), has_more: true },
      { data: makeCustomers(100, 10), has_more: false },
    ],
    priorStripeSubsByCustomer: {
      cus_p_105: [{ id: "sub_page2_active", status: "active" }],
    },
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(page2Active.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "already have an active subscription",
  );
  assertEquals(page2Active.createdSessions.length, 0);

  // 5) has_more still true at 200-customer cap fails closed and rejects checkout with 0 sessions
  const cappedPages = makeFakeDeps({
    stripeCustomerPages: [
      { data: makeCustomers(0, 100), has_more: true },
      { data: makeCustomers(100, 100), has_more: true },
      { data: makeCustomers(200, 50), has_more: false },
    ],
    globalActiveSubCount: 5,
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(cappedPages.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "Unable to verify existing subscription history",
  );
  assertEquals(cappedPages.customerListCursors, [undefined, "cus_p_99"]);
  assertEquals(cappedPages.createdSessions.length, 0);

  // 6) Excludes customers explicitly owned by another user_id in metadata
  const foreignCustomer = makeFakeDeps({
    stripeCustomers: [
      { id: "cus_other_user", metadata: { supabase_user_id: "user-other" } },
      { id: "cus_mine", metadata: { user_id: "user-1" } },
    ],
    priorStripeSubsByCustomer: {
      cus_other_user: [{ id: "sub_other_active", status: "active" }],
    },
    globalActiveSubCount: 5,
  });
  const ownedRes = await handleCheckoutRequest(foreignCustomer.deps, {
    user: { id: "user-1", email: "shared@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(ownedRes.first_month_offer_applied, true);
  assertEquals(foreignCustomer.createdSessions[0].customer, "cus_mine");
  assertEquals(foreignCustomer.subListCursorsByCustomer.has("cus_other_user"), false);
});

Deno.test("gexz regression: prefers DB-linked customer, then metadata-tagged owner, and never reuses untagged email customer", async () => {
  // Tagged owner beats untagged even when untagged appears first in Stripe email results
  const taggedOverUntagged = makeFakeDeps({
    stripeCustomers: [
      { id: "cus_untagged", metadata: null },
      { id: "cus_tagged", metadata: { supabase_user_id: "user-1" } },
    ],
    globalActiveSubCount: 5,
  });
  await handleCheckoutRequest(taggedOverUntagged.deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(taggedOverUntagged.createdSessions[0].customer, "cus_tagged");

  // Authoritative DB-linked customer beats tagged email-matched customer
  const dbOverTagged = makeFakeDeps({
    userSubscriptions: [{ stripe_customer_id: "cus_db_auth", stripe_subscription_id: null }],
    stripeCustomers: [
      { id: "cus_tagged", metadata: { supabase_user_id: "user-1" } },
    ],
    globalActiveSubCount: 5,
  });
  await handleCheckoutRequest(dbOverTagged.deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(dbOverTagged.createdSessions[0].customer, "cus_db_auth");

  // Untagged email-only customer is NEVER reused for billing; creates fresh tagged customer while still denying prior-sub offer
  const untaggedOnly = makeFakeDeps({
    stripeCustomers: [{ id: "cus_untagged_legacy", metadata: null }],
    priorStripeSubsByCustomer: {
      cus_untagged_legacy: [{ id: "sub_legacy_canceled", status: "canceled" }],
    },
    globalActiveSubCount: 5,
  });
  const untaggedRes = await handleCheckoutRequest(untaggedOnly.deps, {
    user: { id: "user-1", email: "recycled@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(untaggedOnly.createdSessions[0].customer, "cus_new_1");
  assertEquals(untaggedRes.first_month_offer_applied, false);
});

Deno.test("assertNoNonTerminalSubscription scans customers in bounded batches of 5 and avoids duplicate subscription list calls", async () => {
  const customers = Array.from({ length: 12 }, (_, idx) => ({ id: `cus_batch_${idx}` }));
  const listCallsByCustomer = new Map<string, number>();
  let inFlight = 0;
  let maxInFlight = 0;

  const { deps, createdSessions } = makeFakeDeps({
    stripeCustomers: customers,
    globalActiveSubCount: 5,
  });

  const baseList = deps.stripe.subscriptions.list;
  deps.stripe.subscriptions.list = async (params) => {
    if (params.customer) {
      listCallsByCustomer.set(params.customer, (listCallsByCustomer.get(params.customer) ?? 0) + 1);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
    }
    return await baseList(params);
  };

  const result = await handleCheckoutRequest(deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });

  assertEquals(result.first_month_offer_applied, true);
  assertEquals(createdSessions.length, 1);
  assertEquals(maxInFlight, 5);
  for (const customer of customers) {
    assertEquals(listCallsByCustomer.get(customer.id), 1);
  }
});

Deno.test("fails closed on empty has_more, repeated/cyclic cursors (A->B->A), and 201-customer boundary while allowing exact 200", async () => {
  // 1) has_more: true with empty page throws and creates 0 sessions
  const emptySubPage = makeFakeDeps({
    stripeCustomers: [{ id: "cus_empty_sub_page" }],
    priorStripeSubPagesByCustomer: {
      cus_empty_sub_page: [{ data: [], has_more: true }],
    },
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(emptySubPage.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "Unable to verify existing subscription history",
  );
  assertEquals(emptySubPage.createdSessions.length, 0);

  // 2) Multi-hop cursor cycle A -> B -> A fails closed with 0 sessions
  const cycleSubPage = makeFakeDeps({
    stripeCustomers: [{ id: "cus_cycle_cursor" }],
    priorStripeSubPagesByCustomer: {
      cus_cycle_cursor: [
        { data: [{ id: "sub_a", status: "canceled" }], has_more: true },
        { data: [{ id: "sub_b", status: "canceled" }], has_more: true },
        { data: [{ id: "sub_a", status: "canceled" }], has_more: true },
      ],
    },
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(cycleSubPage.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "Unable to verify existing subscription history",
  );
  assertEquals(cycleSubPage.createdSessions.length, 0);

  // 3) Repeated single cursor fails closed with 0 sessions
  const repeatedCursorSubPage = makeFakeDeps({
    stripeCustomers: [{ id: "cus_repeat_cursor" }],
    priorStripeSubPagesByCustomer: {
      cus_repeat_cursor: [
        { data: [{ id: "sub_same", status: "canceled" }], has_more: true },
        { data: [{ id: "sub_same", status: "canceled" }], has_more: true },
      ],
    },
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(repeatedCursorSubPage.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "Unable to verify existing subscription history",
  );
  assertEquals(repeatedCursorSubPage.createdSessions.length, 0);

  // 4) Customer pagination boundary: exact 200 succeeds; 201 fails closed
  const makeCustomers = (start: number, count: number) =>
    Array.from({ length: count }, (_, idx) => ({ id: `cus_bound_${start + idx}` }));

  const exact200 = makeFakeDeps({
    stripeCustomerPages: [
      { data: makeCustomers(0, 100), has_more: true },
      { data: makeCustomers(100, 100), has_more: false },
    ],
    globalActiveSubCount: 5,
  });
  const exact200Res = await handleCheckoutRequest(exact200.deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(exact200Res.first_month_offer_applied, true);
  assertEquals(exact200.createdSessions.length, 1);

  const over201 = makeFakeDeps({
    stripeCustomerPages: [
      { data: makeCustomers(0, 100), has_more: true },
      { data: makeCustomers(100, 99), has_more: true },
      { data: makeCustomers(199, 2), has_more: false },
    ],
    globalActiveSubCount: 5,
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(over201.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "Unable to verify existing subscription history",
  );
  assertEquals(over201.createdSessions.length, 0);
});

Deno.test("rejects foreign-owned stored DB customer/sub with 0 foreign list/retrieve, trims whitespace sub ID, and skips deleted email customer", async () => {
  // 1) Foreign customer cus_b + DB row sub_b -> 0 list and 0 retrieve on foreign, while own sub_a is still retrieved
  const foreignRow = makeFakeDeps({
    userSubscriptions: [
      { stripe_customer_id: "cus_b", stripe_subscription_id: "sub_b" },
      { stripe_customer_id: "cus_missing", stripe_subscription_id: "sub_a" },
    ],
    stripeCustomers: [
      { id: "cus_b", metadata: { user_id: "other-user" } },
      { id: "cus_own", metadata: { user_id: "user-1" } },
    ],
    stripeCustomersById: {
      cus_b: { id: "cus_b", metadata: { user_id: "other-user" } },
    },
    stripeSubscriptionsById: {
      sub_b: {
        id: "sub_b",
        status: "active",
        customer: "cus_b",
        cancel_at_period_end: false,
        metadata: { user_id: "other-user" },
      },
    },
    priorStripeSubsByCustomer: {
      cus_b: [{ id: "sub_b", status: "active" }],
      cus_own: [],
    },
    globalActiveSubCount: 5,
  });

  const foreignRowRes = await handleCheckoutRequest(foreignRow.deps, {
    user: { id: "user-1", email: "shared@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(foreignRow.subListCursorsByCustomer.has("cus_b"), false);
  assertEquals(foreignRow.retrievedSubIds.includes("sub_b"), false);
  assertEquals(foreignRow.retrievedSubIds.includes("sub_a"), true);
  assertEquals(foreignRow.createdSessions[0].customer, "cus_own");
  assertEquals(foreignRowRes.first_month_offer_applied, false);

  // 2) Whitespace-only stripe_subscription_id trims cleanly -> eligible
  const whitespaceSub = makeFakeDeps({
    userSubscriptions: [
      { stripe_customer_id: "cus_own", stripe_subscription_id: "   " },
    ],
    stripeCustomers: [{ id: "cus_own", metadata: { user_id: "user-1" } }],
    globalActiveSubCount: 5,
  });
  const whitespaceRes = await handleCheckoutRequest(whitespaceSub.deps, {
    user: { id: "user-1", email: "trim@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(whitespaceRes.first_month_offer_applied, true);
  assertEquals(whitespaceSub.createdSessions.length, 1);

  // 3) deleted: true email customer is skipped (0 subscriptions.list calls on deleted customer)
  const deletedEmail = makeFakeDeps({
    stripeCustomers: [
      { id: "cus_deleted_email", deleted: true },
      { id: "cus_live_own", metadata: { user_id: "user-1" } },
    ],
    priorStripeSubsByCustomer: {
      cus_deleted_email: [{ id: "sub_deleted", status: "canceled" }],
      cus_live_own: [],
    },
    globalActiveSubCount: 5,
  });
  const deletedEmailRes = await handleCheckoutRequest(deletedEmail.deps, {
    user: { id: "user-1", email: "deleted@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(deletedEmail.subListCursorsByCustomer.has("cus_deleted_email"), false);
  assertEquals(deletedEmailRes.first_month_offer_applied, true);
  assertEquals(deletedEmail.createdSessions[0].customer, "cus_live_own");

  // 4) Deleted stored DB customer (404 from customers.retrieve + deleted: true) is skipped
  const deletedViaRetrieve = makeFakeDeps({
    userSubscriptions: [
      { stripe_customer_id: "cus_db_404", stripe_subscription_id: null },
      { stripe_customer_id: "cus_db_deleted_flag", stripe_subscription_id: null },
    ],
    stripeCustomersById: {
      cus_db_deleted_flag: { id: "cus_db_deleted_flag", deleted: true },
    },
    globalActiveSubCount: 5,
  });
  const deletedRetrieveRes = await handleCheckoutRequest(deletedViaRetrieve.deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(deletedRetrieveRes.first_month_offer_applied, true);
  assertEquals(deletedViaRetrieve.createdSessions[0].customer, "cus_new_1");

  // 5) Stored DB customer returning 404 from subscriptions.list (no retrieve) is also skipped
  const deletedViaSubsList = makeFakeDeps({
    userSubscriptions: [
      { stripe_customer_id: "cus_db_list_404", stripe_subscription_id: null },
    ],
    priorStripeSubListErrorsByCustomer: {
      cus_db_list_404: { statusCode: 404, code: "resource_missing", message: "No such customer" },
    },
    globalActiveSubCount: 5,
  });
  const deletedListRes = await handleCheckoutRequest(deletedViaSubsList.deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(deletedListRes.first_month_offer_applied, true);
  assertEquals(deletedViaSubsList.createdSessions[0].customer, "cus_new_1");
});

Deno.test("gex1 regression: verifies unseen stored stripe_subscription_id for duplicates, ownership, and retrieval errors", async () => {
  // 1) Non-terminal stored subscription whose customer is absent from DB customer links & email search blocks checkout
  for (const status of ["active", "trialing", "past_due", "unpaid", "incomplete", "paused"]) {
    const blocked = makeFakeDeps({
      userSubscriptions: [
        { stripe_customer_id: null, stripe_subscription_id: `sub_stored_${status}` },
      ],
      stripeSubscriptionsById: {
        [`sub_stored_${status}`]: {
          id: `sub_stored_${status}`,
          status,
          customer: "cus_unseen_live",
          cancel_at_period_end: false,
          metadata: { user_id: "user-1" },
        },
      },
      stripeCustomersById: {
        cus_unseen_live: { id: "cus_unseen_live", metadata: { user_id: "user-1" } },
      },
    });

    await assertRejects(
      () =>
        handleCheckoutRequest(blocked.deps, {
          user: { id: "user-1", email: "user@example.com" },
          body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
          origin: "https://postora.cloud",
        }),
      Error,
      "already have an active subscription",
    );
    assertEquals(blocked.createdSessions.length, 0);
  }

  // 2) Foreign-owned retrieved subscription (either sub metadata or customer metadata) does NOT block checkout
  const foreignSubAndCustomer = makeFakeDeps({
    userSubscriptions: [
      { stripe_customer_id: null, stripe_subscription_id: "sub_foreign_meta" },
      { stripe_customer_id: null, stripe_subscription_id: "sub_foreign_cus" },
      { stripe_customer_id: null, stripe_subscription_id: "sub_missing_404" },
    ],
    stripeSubscriptionsById: {
      sub_foreign_meta: {
        id: "sub_foreign_meta",
        status: "active",
        customer: "cus_some",
        cancel_at_period_end: false,
        metadata: { user_id: "other-user" },
      },
      sub_foreign_cus: {
        id: "sub_foreign_cus",
        status: "active",
        customer: "cus_foreign_unseen",
        cancel_at_period_end: false,
        metadata: {},
      },
    },
    stripeCustomersById: {
      cus_foreign_unseen: { id: "cus_foreign_unseen", metadata: { user_id: "other-user-2" } },
    },
    globalActiveSubCount: 5,
  });

  const foreignResult = await handleCheckoutRequest(foreignSubAndCustomer.deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(foreignSubAndCustomer.createdSessions.length, 1);
  assertEquals(foreignResult.first_month_offer_applied, false);

  // 3) Unexpected Stripe error retrieving stored subscription fails closed with 0 sessions
  const retrieveFailure = makeFakeDeps({
    userSubscriptions: [
      { stripe_customer_id: null, stripe_subscription_id: "sub_err_500" },
    ],
    stripeSubscriptionRetrieveErrorsById: {
      sub_err_500: { statusCode: 500, message: "Stripe outage" },
    },
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(retrieveFailure.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
  );
  assertEquals(retrieveFailure.createdSessions.length, 0);

  // 4) Preserves `this` receiver on stripe.subscriptions.retrieve
  const receiverCheck = makeFakeDeps({
    userSubscriptions: [
      { stripe_customer_id: null, stripe_subscription_id: "sub_receiver" },
    ],
  });
  const subscriptionsResource = receiverCheck.deps.stripe.subscriptions;
  subscriptionsResource.retrieve = async function (this: unknown, id: string) {
    if (this !== subscriptionsResource) {
      throw new TypeError("Detached Stripe subscriptions.retrieve lost `this` receiver");
    }
    return {
      id,
      status: "active",
      customer: "cus_receiver",
      cancel_at_period_end: false,
      metadata: { supabase_user_id: "user-1" },
    };
  };
  await assertRejects(
    () =>
      handleCheckoutRequest(receiverCheck.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "already have an active subscription",
  );
  assertEquals(receiverCheck.createdSessions.length, 0);
});

Deno.test("geyD regression: fails closed on later-page resource_missing during stored customer subscription pagination", async () => {
  const page2NotFound = makeFakeDeps({
    userSubscriptions: [
      { stripe_customer_id: "cus_stored_paged", stripe_subscription_id: null },
    ],
    stripeCustomersById: {
      cus_stored_paged: { id: "cus_stored_paged", metadata: { user_id: "user-1" } },
    },
    priorStripeSubPagesByCustomer: {
      cus_stored_paged: [
        { data: [{ id: "sub_page1_canceled", status: "canceled" }], has_more: true },
      ],
    },
    priorStripeSubListErrorsByCustomerAndCursor: {
      "cus_stored_paged:sub_page1_canceled": {
        statusCode: 404,
        code: "resource_missing",
        message: "No such subscription cursor: sub_page1_canceled",
      },
    },
    globalActiveSubCount: 5,
  });

  await assertRejects(
    () =>
      handleCheckoutRequest(page2NotFound.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
  );
  assertEquals(page2NotFound.createdSessions.length, 0);

  const page1FalseNotFound = makeFakeDeps({
    userSubscriptions: [
      { stripe_customer_id: "cus_stored_exists", stripe_subscription_id: null },
    ],
    stripeCustomersById: {
      cus_stored_exists: { id: "cus_stored_exists", deleted: false, metadata: { user_id: "user-1" } },
    },
    priorStripeSubListErrorsByCustomer: {
      cus_stored_exists: { statusCode: 404, code: "resource_missing", message: "Unexpected 404" },
    },
  });

  await assertRejects(
    () =>
      handleCheckoutRequest(page1FalseNotFound.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
  );
  assertEquals(page1FalseNotFound.createdSessions.length, 0);
});

Deno.test("geyI regression: enforces checkout-wide time deadline and Stripe call work budget", async () => {
  // 1) Time deadline exceeded across lookups fails closed with clear history verification error and 0 sessions
  let fakeClockMs = 1_000;
  let customerListsStarted = 0;
  const deadlineExhausted = makeFakeDeps({
    stripeCustomers: [{ id: "cus_1" }, { id: "cus_2" }],
    onSubscriptionsList: (customer) => {
      if (customer) {
        customerListsStarted += 1;
        fakeClockMs += CHECKOUT_STRIPE_BUDGET_MS;
      }
    },
    getNowMs: () => fakeClockMs,
  });

  await assertRejects(
    () =>
      handleCheckoutRequest(deadlineExhausted.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "Unable to verify existing subscription history",
  );
  assertEquals(customerListsStarted, 1);
  assertEquals(deadlineExhausted.createdSessions.length, 0);

  // 2) Real hanging Stripe call times out within requestBudgetMs and cleans up timers
  const hangingLookup = makeFakeDeps({
    stripeCustomers: [{ id: "cus_hang" }],
    onSubscriptionsList: async () => {
      await new Promise(() => {});
    },
    requestBudgetMs: 20,
  });

  await assertRejects(
    () =>
      handleCheckoutRequest(hangingLookup.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "Unable to verify existing subscription history",
  );
  assertEquals(hangingLookup.createdSessions.length, 0);

  // 3) Total Stripe call work budget across email lookup, stored customers, and fallback subs fails closed
  const customers = Array.from({ length: 6 }, (_, i) => ({ id: `cus_cap_${i}` }));
  let subCalls = 0;
  const callBudgetExhausted = makeFakeDeps({
    stripeCustomers: customers,
    onSubscriptionsList: (customer) => {
      if (customer) subCalls += 1;
    },
    maxStripeCalls: 4, // 1 customers.list + 3 subscriptions.list calls
  });

  await assertRejects(
    () =>
      handleCheckoutRequest(callBudgetExhausted.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "Unable to verify existing subscription history",
  );
  assertEquals(subCalls, 3);
  assertEquals(callBudgetExhausted.createdSessions.length, 0);

  // 4) Stripe call work budget also bounds offer, customer create, and checkout session creation
  const sessionBudgetExhausted = makeFakeDeps({
    globalActiveSubCount: 5,
    maxStripeCalls: 5,
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(sessionBudgetExhausted.deps, {
        user: { id: "user-1", email: "user@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    Error,
    "Unable to verify existing subscription history",
  );
  assertEquals(sessionBudgetExhausted.createdSessions.length, 0);
});

Deno.test("PR #799 Round 2: queries only authoritative claims email when profiles.email differs", async () => {
  const { deps, createdSessions, createdCustomers, customerListEmails } = makeFakeDeps({
    profile: { full_name: "Updated User" },
    stripeCustomersByEmail: {
      "old@example.com": [{ id: "cus_old_profile", metadata: { user_id: "user-1" } }],
      "new@example.com": [],
    },
    priorStripeSubsByCustomer: {
      cus_old_profile: [{ id: "sub_old_canceled", status: "canceled" }],
    },
    globalActiveSubCount: 5,
  });

  const result = await handleCheckoutRequest(deps, {
    user: { id: "user-1", email: "new@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });

  assertEquals(customerListEmails, ["new@example.com"]);
  assertEquals(customerListEmails.includes("old@example.com"), false);
  assertEquals(createdCustomers.length, 1);
  assertEquals(createdCustomers[0].email, "new@example.com");
  assertEquals(result.first_month_offer_applied, true);
  assertEquals(createdSessions.length, 1);
});

Deno.test("PR #799 Round 3: blocks active subscription on exact-case + lowercase Stripe lookup", async () => {
  const { deps, createdSessions, customerListEmails } = makeFakeDeps({
    profile: { full_name: "Case Buyer" },
    stripeCustomersByEmail: {
      "buyer@example.com": [{ id: "cus_lower", metadata: { user_id: "user-1" } }],
    },
    priorStripeSubsByCustomer: {
      cus_lower: [{ id: "sub_active_lower", status: "active" }],
    },
    globalActiveSubCount: 5,
  });

  const err = await assertRejects(
    () =>
      handleCheckoutRequest(deps, {
        user: { id: "user-1", email: "Buyer@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "already have an active subscription",
  );

  assertEquals(err.status, 400);
  assertEquals(customerListEmails, ["Buyer@example.com", "buyer@example.com"]);
  assertEquals(createdSessions.length, 0);
});

Deno.test("PR #799 Round 3: email lookup variants, canonical lowercase customer create, combined cap, and missing email guard", async () => {
  // 1) Lowercase email makes only 1 customers.list call
  const lowerCase = makeFakeDeps({
    globalActiveSubCount: 5,
  });
  await handleCheckoutRequest(lowerCase.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(lowerCase.customerListEmails, ["buyer@example.com"]);

  // 2) Mixed-case email with no existing customer creates new Stripe customer with canonical lowercase email
  const mixedCreate = makeFakeDeps({
    stripeCustomersByEmail: {},
    globalActiveSubCount: 5,
  });
  await handleCheckoutRequest(mixedCreate.deps, {
    user: { id: "user-1", email: "Buyer@Example.COM" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(mixedCreate.customerListEmails, ["Buyer@Example.COM", "buyer@example.com"]);
  assertEquals(mixedCreate.createdCustomers.length, 1);
  assertEquals(mixedCreate.createdCustomers[0].email, "buyer@example.com");

  // 3) Legacy exact-case Stripe customer under "Buyer@example.com" is found when JWT is "Buyer@example.com"
  const legacyExact = makeFakeDeps({
    stripeCustomersByEmail: {
      "Buyer@example.com": [{ id: "cus_legacy_exact", metadata: { user_id: "user-1" } }],
    },
    priorStripeSubsByCustomer: {
      cus_legacy_exact: [{ id: "sub_legacy_active", status: "active" }],
    },
    globalActiveSubCount: 5,
  });
  const legacyErr = await assertRejects(
    () =>
      handleCheckoutRequest(legacyExact.deps, {
        user: { id: "user-1", email: "Buyer@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "already have an active subscription",
  );
  assertEquals(legacyErr.status, 400);
  assertEquals(legacyExact.customerListEmails, ["Buyer@example.com", "buyer@example.com"]);
  assertEquals(legacyExact.createdSessions.length, 0);

  // 4) Combined > 200 distinct customers across exact-case + lowercase fails closed and logs incomplete pagination
  const capLogs: Array<{ step: string; details: unknown }> = [];
  const combinedCap = makeFakeDeps({
    stripeCustomersByEmail: {
      "Buyer@example.com": Array.from({ length: 120 }, (_, i) => ({
        id: `cus_upper_${i}`,
        metadata: { user_id: "user-1" },
      })),
      "buyer@example.com": Array.from({ length: 90 }, (_, i) => ({
        id: `cus_lower_${i}`,
        metadata: { user_id: "user-1" },
      })),
    },
    logStep: (step, details) => {
      capLogs.push({ step, details });
    },
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(combinedCap.deps, {
        user: { id: "user-1", email: "Buyer@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    CheckoutHistoryVerificationError,
    UNABLE_TO_VERIFY_HISTORY_ERROR,
  );
  assertEquals(
    capLogs.some((entry) => entry.step === "Customer pagination incomplete, rejecting checkout"),
    true,
  );
  assertEquals(combinedCap.createdSessions.length, 0);

  // 5) Missing or blank user.email throws CheckoutUserError(401, "Unauthorized: user email not available")
  for (const invalidEmail of [undefined, "   "]) {
    const missingEmail = makeFakeDeps();
    const err = await assertRejects(
      () =>
        handleCheckoutRequest(missingEmail.deps, {
          user: { id: "user-1", email: invalidEmail },
          body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
          origin: "https://postora.cloud",
        }),
      CheckoutUserError,
      "Unauthorized: user email not available",
    );
    assertEquals(err.status, 401);
  }
});

Deno.test("PR #799 Round 2: increments coupon usage outside budget and survives DB errors after session creation", async () => {
  // (a) Budget expires right after sessions.create; incrementCouponUses still runs outside budget.run
  let clockMs = 1_000;
  const expiredBudget = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: {
      id: "coupon-post-budget",
      code: "POSTBUDGET",
      discount_type: "fixed",
      discount_amount: 5,
      valid_from: null,
      expires_at: null,
      max_redemptions: 100,
      total_redemptions: 2,
    },
    getNowMs: () => clockMs,
    logStep: (step) => {
      if (step === "Checkout session created") {
        clockMs += CHECKOUT_STRIPE_BUDGET_MS + 5;
      }
    },
  });

  const expiredRes = await handleCheckoutRequest(expiredBudget.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "POSTBUDGET" },
    origin: "https://postora.cloud",
  });

  assertEquals(expiredRes, {
    url: "https://checkout.stripe.com/c/pay/cs_test_1",
    session_id: "cs_test_1",
    discount_applied: true,
    discount_percent: 0,
    discount_amount: 5,
    first_month_offer_applied: false,
  });
  assertEquals(expiredBudget.incrementedCoupons, [{ id: "coupon-post-budget", nextUses: 3 }]);

  // (b) incrementCouponUses throws DB error -> session result still returned and scrubbed log emitted
  const logEntries: Array<{ step: string; details: unknown }> = [];
  const failingIncrement = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: {
      id: "coupon-db-fail",
      code: "DBFAIL",
      discount_type: "percentage",
      discount_amount: 15,
      valid_from: null,
      expires_at: null,
      max_redemptions: 100,
      total_redemptions: 4,
    },
    onIncrementCouponUses: async () => {
      const dbErr = new Error(
        "connection failure for buyer@example.com secret=sk_live_1234567890",
      ) as Error & { code?: string };
      dbErr.code = "08006";
      throw dbErr;
    },
    logStep: (step, details) => {
      logEntries.push({ step, details });
    },
  });

  const failRes = await handleCheckoutRequest(failingIncrement.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "DBFAIL" },
    origin: "https://postora.cloud",
  });

  assertEquals(failRes, {
    url: "https://checkout.stripe.com/c/pay/cs_test_1",
    session_id: "cs_test_1",
    discount_applied: true,
    discount_percent: 15,
    discount_amount: 0,
    first_month_offer_applied: false,
  });
  const warnEntry = logEntries.find(
    (entry) => entry.step === "Failed to increment coupon usage after session creation",
  );
  assertEquals(Boolean(warnEntry), true);
  const serializedWarn = JSON.stringify(warnEntry?.details);
  assertEquals(serializedWarn.includes("buyer@example.com"), false);
  assertEquals(serializedWarn.includes("sk_live_"), false);
  assertEquals(warnEntry?.details, {
    couponId: "coupon-db-fail",
    code: "08006",
    name: "Error",
    timedOut: false,
  });

  // (c) Hanging incrementCouponUses times out cleanly under couponIncrementTimeoutMs
  const timeoutLogs: Array<{ step: string; details: unknown }> = [];
  const hangingIncrement = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: {
      id: "coupon-hang",
      code: "HANG",
      discount_type: "percentage",
      discount_amount: 10,
      valid_from: null,
      expires_at: null,
      max_redemptions: 100,
      total_redemptions: 1,
    },
    couponIncrementTimeoutMs: 20,
    onIncrementCouponUses: () => new Promise<void>(() => {}),
    logStep: (step, details) => {
      timeoutLogs.push({ step, details });
    },
  });

  const hangRes = await handleCheckoutRequest(hangingIncrement.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "HANG" },
    origin: "https://postora.cloud",
  });

  assertEquals(hangRes.session_id, "cs_test_1");
  const hangWarn = timeoutLogs.find(
    (entry) => entry.step === "Failed to increment coupon usage after session creation",
  );
  assertEquals(hangWarn?.details, {
    couponId: "coupon-hang",
    name: "TimeoutError",
    timedOut: true,
  });

  // (d) Late rejection after timeout fires produces zero timer leaks and zero unhandled rejections
  const lateRejectLogs: Array<{ step: string; details: unknown }> = [];
  let lateTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveLateSettled!: () => void;
  const lateSettled = new Promise<void>((resolve) => {
    resolveLateSettled = resolve;
  });

  const lateRejectIncrement = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: {
      id: "coupon-late-reject",
      code: "LATEREJ",
      discount_type: "percentage",
      discount_amount: 10,
      valid_from: null,
      expires_at: null,
      max_redemptions: 100,
      total_redemptions: 1,
    },
    couponIncrementTimeoutMs: 15,
    onIncrementCouponUses: () =>
      new Promise<void>((_, reject) => {
        lateTimer = setTimeout(() => {
          reject(new Error("late failure after timeout"));
          resolveLateSettled();
        }, 40);
      }),
    logStep: (step, details) => {
      lateRejectLogs.push({ step, details });
    },
  });

  try {
    const lateRes = await handleCheckoutRequest(lateRejectIncrement.deps, {
      user: { id: "user-1", email: "buyer@example.com" },
      body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LATEREJ" },
      origin: "https://postora.cloud",
    });
    assertEquals(lateRes.session_id, "cs_test_1");
    const lateWarn = lateRejectLogs.find(
      (entry) => entry.step === "Failed to increment coupon usage after session creation",
    );
    assertEquals(lateWarn?.details, {
      couponId: "coupon-late-reject",
      name: "TimeoutError",
      timedOut: true,
    });
    await lateSettled;
  } finally {
    if (lateTimer !== undefined) {
      clearTimeout(lateTimer);
    }
  }
});

Deno.test("PR #799 Round 2: classifies user rejections as CheckoutUserError and pagination failures as CheckoutHistoryVerificationError", async () => {
  // Missing user ID -> CheckoutUserError(401)
  const missingUser = makeFakeDeps();
  const missingUserErr = await assertRejects(
    () =>
      handleCheckoutRequest(missingUser.deps, {
        user: { id: "   ", email: "buyer@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "Unauthorized: missing user ID",
  );
  assertEquals(missingUserErr.status, 401);

  // Invalid price_type -> CheckoutUserError(400)
  const badPriceType = makeFakeDeps();
  const badPriceTypeErr = await assertRejects(
    () =>
      handleCheckoutRequest(badPriceType.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "weekly" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "Invalid price_type: weekly",
  );
  assertEquals(badPriceTypeErr.status, 400);

  // Missing plan -> CheckoutUserError(400)
  const missingPlan = makeFakeDeps({ plan: null });
  const missingPlanErr = await assertRejects(
    () =>
      handleCheckoutRequest(missingPlan.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: "plan-missing", price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "Plan not found",
  );
  assertEquals(missingPlanErr.status, 400);

  // Invalid/expired coupon -> CheckoutUserError(400)
  const badCoupon = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: null,
  });
  const badCouponErr = await assertRejects(
    () =>
      handleCheckoutRequest(badCoupon.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "NOPE" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "Invalid or expired coupon code",
  );
  assertEquals(badCouponErr.status, 400);

  // Already subscribed -> CheckoutUserError(400)
  const alreadySubbed = makeFakeDeps({
    stripeCustomers: [{ id: "cus_active", metadata: { user_id: "user-1" } }],
    priorStripeSubsByCustomer: {
      cus_active: [{ id: "sub_active_1", status: "active" }],
    },
  });
  const alreadySubbedErr = await assertRejects(
    () =>
      handleCheckoutRequest(alreadySubbed.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "already have an active subscription",
  );
  assertEquals(alreadySubbedErr.status, 400);

  // Pagination cap/integrity failure -> CheckoutHistoryVerificationError
  const incompleteHistory = makeFakeDeps({
    stripeCustomers: [{ id: "cus_incomplete" }],
    stripeCustomersHasMore: true,
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(incompleteHistory.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "monthly" },
        origin: "https://postora.cloud",
      }),
    CheckoutHistoryVerificationError,
    UNABLE_TO_VERIFY_HISTORY_ERROR,
  );
});

function makeLiveCoupon(overrides: Partial<CheckoutCoupon> = {}): CheckoutCoupon {
  return {
    id: "coupon-live-1",
    code: "LIVE20",
    discount_type: "percentage",
    discount_amount: 20,
    max_redemptions: 10,
    total_redemptions: 0,
    valid_from: null,
    expires_at: null,
    ...overrides,
  };
}

Deno.test("#801: resolveValidatedCouponDiscount validates percentage, fixed, free_trial, and unknown discount types", () => {
  // Percentage valid cases
  assertEquals(
    resolveValidatedCouponDiscount(makeLiveCoupon({ discount_type: "percentage", discount_amount: 0.01 })),
    { kind: "percentage", percentOff: 0.01 },
  );
  assertEquals(
    resolveValidatedCouponDiscount(makeLiveCoupon({ discount_type: "percentage", discount_amount: 12.34 })),
    { kind: "percentage", percentOff: 12.34 },
  );
  assertEquals(
    resolveValidatedCouponDiscount(makeLiveCoupon({ discount_type: "percentage", discount_amount: 25 })),
    { kind: "percentage", percentOff: 25 },
  );
  assertEquals(
    resolveValidatedCouponDiscount(makeLiveCoupon({ discount_type: "percentage", discount_amount: "12.5" })),
    { kind: "percentage", percentOff: 12.5 },
  );
  assertEquals(
    resolveValidatedCouponDiscount(makeLiveCoupon({ discount_type: "percentage", discount_amount: 100 })),
    { kind: "percentage", percentOff: 100 },
  );

  // Percentage invalid cases (including >2 decimals and non-decimal numeric strings)
  for (
    const badAmount of [
      0,
      -5,
      101,
      "",
      Number.NaN,
      0.005,
      12.345,
      99.999,
      "0x10",
      "0b10",
      "1e2",
      "12.",
    ]
  ) {
    let threw = false;
    try {
      resolveValidatedCouponDiscount(
        makeLiveCoupon({ discount_type: "percentage", discount_amount: badAmount }),
      );
    } catch (err) {
      threw = err instanceof CheckoutUserError && err.message === "Invalid or expired coupon code";
    }
    assertEquals(threw, true, `expected percentage ${String(badAmount)} to throw CheckoutUserError`);
  }

  // Fixed valid cases (including max Stripe amount_off boundary)
  assertEquals(
    resolveValidatedCouponDiscount(makeLiveCoupon({ discount_type: "fixed", discount_amount: 5 })),
    { kind: "fixed", amountOffUsd: 5, amountOffCents: 500 },
  );
  assertEquals(
    resolveValidatedCouponDiscount(makeLiveCoupon({ discount_type: "fixed", discount_amount: "10.50" })),
    { kind: "fixed", amountOffUsd: 10.5, amountOffCents: 1050 },
  );
  assertEquals(
    resolveValidatedCouponDiscount(makeLiveCoupon({ discount_type: "fixed", discount_amount: 999_999.99 })),
    {
      kind: "fixed",
      amountOffUsd: 999_999.99,
      amountOffCents: MAX_STRIPE_COUPON_AMOUNT_OFF_CENTS,
    },
  );

  // Fixed invalid cases (including sub-half-cent, >2 decimals, non-decimal strings, and > Stripe max)
  for (
    const badAmount of [
      0,
      0.001,
      0.005,
      10.555,
      -1,
      "",
      "0x10",
      "1e2",
      1_000_000,
    ]
  ) {
    let threw = false;
    try {
      resolveValidatedCouponDiscount(
        makeLiveCoupon({ discount_type: "fixed", discount_amount: badAmount }),
      );
    } catch (err) {
      threw = err instanceof CheckoutUserError && err.message === "Invalid or expired coupon code";
    }
    assertEquals(threw, true, `expected fixed ${String(badAmount)} to throw CheckoutUserError`);
  }

  // free_trial rejected explicitly
  let freeTrialThrew = false;
  try {
    resolveValidatedCouponDiscount(
      makeLiveCoupon({ discount_type: "free_trial", discount_amount: 0, trial_days: 14 }),
    );
  } catch (err) {
    freeTrialThrew = err instanceof CheckoutUserError &&
      err.message === "This coupon type is not supported for online checkout";
  }
  assertEquals(freeTrialThrew, true);

  // Unknown / missing discount_type fails closed
  for (const badType of ["bogo", "", undefined as unknown as string, null as unknown as string]) {
    let threw = false;
    try {
      resolveValidatedCouponDiscount(
        makeLiveCoupon({ discount_type: badType, discount_amount: 10 }),
      );
    } catch (err) {
      threw = err instanceof CheckoutUserError && err.message === "Invalid or expired coupon code";
    }
    assertEquals(threw, true, `expected discount_type ${String(badType)} to throw CheckoutUserError`);
  }
});

Deno.test("#801: percentage, fixed, and free_trial end-to-end coupon checkout behavior", async () => {
  // Percentage coupon
  const pct = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({
      id: "coupon-pct",
      code: "PCT20",
      discount_type: "percentage",
      discount_amount: 20,
      total_redemptions: 4,
      max_redemptions: 50,
    }),
  });
  const pctRes = await handleCheckoutRequest(pct.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "pct20" },
    origin: "https://postora.cloud",
  });
  assertEquals(pctRes.discount_applied, true);
  assertEquals(pctRes.discount_percent, 20);
  assertEquals(pctRes.discount_amount, 0);
  assertEquals(pct.createdCoupons.length, 1);
  assertEquals(pct.createdCoupons[0].percent_off, 20);
  assertEquals(pct.createdCoupons[0].duration, "once");
  assertEquals("amount_off" in pct.createdCoupons[0], false);
  assertEquals("currency" in pct.createdCoupons[0], false);
  assertEquals(pct.incrementedCoupons, [{ id: "coupon-pct", nextUses: 5 }]);

  // Fixed coupon
  const fixed = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({
      id: "coupon-fixed",
      code: "SAVE5",
      discount_type: "fixed",
      discount_amount: 5,
      total_redemptions: 1,
      max_redemptions: 10,
    }),
  });
  const fixedRes = await handleCheckoutRequest(fixed.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "SAVE5" },
    origin: "https://postora.cloud",
  });
  assertEquals(fixedRes.discount_applied, true);
  assertEquals(fixedRes.discount_percent, 0);
  assertEquals(fixedRes.discount_amount, 5);
  assertEquals(fixed.createdCoupons.length, 1);
  assertEquals(fixed.createdCoupons[0].amount_off, 500);
  assertEquals(fixed.createdCoupons[0].currency, "usd");
  assertEquals(fixed.createdCoupons[0].duration, "once");
  assertEquals("percent_off" in fixed.createdCoupons[0], false);
  assertEquals(fixed.incrementedCoupons, [{ id: "coupon-fixed", nextUses: 2 }]);

  // free_trial coupon rejected with 400 and zero Stripe side effects
  const freeTrial = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({
      id: "coupon-trial",
      code: "TRIAL14",
      discount_type: "free_trial",
      discount_amount: 0,
      trial_days: 14,
    }),
  });
  const freeTrialErr = await assertRejects(
    () =>
      handleCheckoutRequest(freeTrial.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "TRIAL14" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "This coupon type is not supported for online checkout",
  );
  assertEquals(freeTrialErr.status, 400);
  assertEquals(freeTrial.createdCoupons.length, 0);
  assertEquals(freeTrial.createdSessions.length, 0);
});

Deno.test("#801: coupon date bounds validate valid_from, expires_at, and malformed dates fail closed", async () => {
  const validFrom = "2026-06-01T00:00:00.000Z";
  const expiresAt = "2026-07-01T00:00:00.000Z";

  // Before valid_from
  const notYetValid = makeFakeDeps({
    plan: BUSINESS_PLAN,
    getNowMs: () => Date.parse(validFrom) - 1,
    activeCoupon: makeLiveCoupon({ valid_from: validFrom, expires_at: expiresAt }),
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(notYetValid.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "This coupon is not yet valid",
  );

  // At exact expires_at boundary
  const atExpiry = makeFakeDeps({
    plan: BUSINESS_PLAN,
    getNowMs: () => Date.parse(expiresAt),
    activeCoupon: makeLiveCoupon({ valid_from: validFrom, expires_at: expiresAt }),
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(atExpiry.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "This coupon has expired",
  );

  // After expires_at
  const afterExpiry = makeFakeDeps({
    plan: BUSINESS_PLAN,
    getNowMs: () => Date.parse(expiresAt) + 1000,
    activeCoupon: makeLiveCoupon({ valid_from: validFrom, expires_at: expiresAt }),
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(afterExpiry.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "This coupon has expired",
  );

  // Malformed or empty-string valid_from / expires_at fail closed with 0 sessions
  for (const field of ["valid_from", "expires_at"] as const) {
    for (const badDate of ["not-a-date", ""]) {
      const malformed = makeFakeDeps({
        plan: BUSINESS_PLAN,
        getNowMs: () => Date.parse("2026-06-15T00:00:00.000Z"),
        activeCoupon: makeLiveCoupon({ [field]: badDate }),
      });
      await assertRejects(
        () =>
          handleCheckoutRequest(malformed.deps, {
            user: { id: "user-1", email: "buyer@example.com" },
            body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
            origin: "https://postora.cloud",
          }),
        CheckoutUserError,
        "Invalid or expired coupon code",
      );
      assertEquals(malformed.createdSessions.length, 0);
    }
  }
});

Deno.test("#801: coupon redemption limits reject zero max_redemptions, exhausted, and malformed total_redemptions", async () => {
  // max_redemptions = 0 is NOT treated as unlimited
  const zeroMax = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({ max_redemptions: 0, total_redemptions: 0 }),
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(zeroMax.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "This coupon has reached its usage limit",
  );

  // total_redemptions >= max_redemptions
  const exhausted = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({ max_redemptions: 5, total_redemptions: 5 }),
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(exhausted.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "This coupon has reached its usage limit",
  );

  // Negative or non-integer total_redemptions fails closed
  for (const badTotal of [-1, 1.5]) {
    const malformed = makeFakeDeps({
      plan: BUSINESS_PLAN,
      activeCoupon: makeLiveCoupon({ max_redemptions: 10, total_redemptions: badTotal }),
    });
    await assertRejects(
      () =>
        handleCheckoutRequest(malformed.deps, {
          user: { id: "user-1", email: "buyer@example.com" },
          body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
          origin: "https://postora.cloud",
        }),
      CheckoutUserError,
      "Invalid or expired coupon code",
    );
  }
});

Deno.test("#801: coupon applicable_plans enforces slug/id matching, unrestricted empty/null, and fails closed on malformed", async () => {
  // Mismatch rejected
  const mismatch = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({ applicable_plans: ["pro"] }),
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(mismatch.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "This coupon is not applicable to the selected plan",
  );

  // Case-insensitive slug match accepted
  const bySlug = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({ applicable_plans: ["  Business  "] }),
  });
  const slugRes = await handleCheckoutRequest(bySlug.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
    origin: "https://postora.cloud",
  });
  assertEquals(slugRes.discount_applied, true);

  // Case-insensitive plan ID match accepted
  const byId = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({ applicable_plans: [BUSINESS_PLAN.id.toUpperCase()] }),
  });
  const idRes = await handleCheckoutRequest(byId.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
    origin: "https://postora.cloud",
  });
  assertEquals(idRes.discount_applied, true);

  // Empty array and null are unrestricted
  for (const applicable_plans of [[], null] as Array<string[] | null>) {
    const unrestricted = makeFakeDeps({
      plan: BUSINESS_PLAN,
      activeCoupon: makeLiveCoupon({ applicable_plans }),
    });
    const res = await handleCheckoutRequest(unrestricted.deps, {
      user: { id: "user-1", email: "buyer@example.com" },
      body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
      origin: "https://postora.cloud",
    });
    assertEquals(res.discount_applied, true);
  }

  // Malformed non-array fails closed
  const malformed = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({ applicable_plans: "business" as unknown as string[] }),
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(malformed.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "Invalid or expired coupon code",
  );
});

Deno.test("#801: coupon min_plan_value checks interval price and fails closed on missing or malformed values", async () => {
  // Monthly price ($49.99) < min_plan_value ($100) rejected
  const monthlyTooLow = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({ min_plan_value: 100 }),
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(monthlyTooLow.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "This coupon requires a higher plan value",
  );

  // Yearly price ($499.99) >= min_plan_value ($100) accepted
  const yearlyAllowed = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({ min_plan_value: 100 }),
  });
  const yearlyRes = await handleCheckoutRequest(yearlyAllowed.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "yearly", coupon_code: "LIVE20" },
    origin: "https://postora.cloud",
  });
  assertEquals(yearlyRes.discount_applied, true);

  // Missing plan price when min_plan_value > 0 fails closed
  const missingPrice = makeFakeDeps({
    plan: { id: "plan-biz", slug: "business", name: "Business", price_monthly: null, price_yearly: null },
    activeCoupon: makeLiveCoupon({ min_plan_value: 10 }),
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(missingPrice.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: "plan-biz", price_type: "monthly", coupon_code: "LIVE20" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "This coupon requires a higher plan value",
  );

  // Negative or empty-string min_plan_value fails closed
  for (const badMin of [-10, ""]) {
    const malformed = makeFakeDeps({
      plan: BUSINESS_PLAN,
      activeCoupon: makeLiveCoupon({ min_plan_value: badMin }),
    });
    await assertRejects(
      () =>
        handleCheckoutRequest(malformed.deps, {
          user: { id: "user-1", email: "buyer@example.com" },
          body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
          origin: "https://postora.cloud",
        }),
      CheckoutUserError,
      "Invalid or expired coupon code",
    );
  }
});

Deno.test("#801: coupon max_per_user checks per-user redemptions and fails closed on errors or invalid counts", async () => {
  // count >= max_per_user rejected
  const reachedLimit = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({ max_per_user: 2 }),
    userCouponRedemptionsCount: 2,
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(reachedLimit.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "You have already reached the usage limit for this coupon",
  );
  assertEquals(reachedLimit.countUserCouponRedemptionsCalls, [
    { couponId: "coupon-live-1", userId: "user-1" },
  ]);

  // count < max_per_user succeeds
  const underLimit = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({ max_per_user: 2 }),
    userCouponRedemptionsCount: 1,
  });
  const okRes = await handleCheckoutRequest(underLimit.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
    origin: "https://postora.cloud",
  });
  assertEquals(okRes.discount_applied, true);

  // max_per_user = 0 rejects without querying DB
  const zeroPerUser = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({ max_per_user: 0 }),
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(zeroPerUser.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "You have already reached the usage limit for this coupon",
  );
  assertEquals(zeroPerUser.countUserCouponRedemptionsCalls.length, 0);

  // DB error fails closed (non-CheckoutUserError, 0 sessions)
  const dbError = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({ max_per_user: 2 }),
    userCouponRedemptionsError: Object.assign(new Error("db failure"), { code: "08006" }),
  });
  const thrownDb = await assertRejects(
    () =>
      handleCheckoutRequest(dbError.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
        origin: "https://postora.cloud",
      }),
    Error,
    "db failure",
  );
  assertEquals(thrownDb instanceof CheckoutUserError, false);
  assertEquals(dbError.createdSessions.length, 0);

  // Negative or non-integer redemption count fails closed (non-CheckoutUserError, 0 sessions)
  for (const badCount of [-1, 1.5]) {
    const malformed = makeFakeDeps({
      plan: BUSINESS_PLAN,
      activeCoupon: makeLiveCoupon({ max_per_user: 2 }),
      userCouponRedemptionsCount: badCount,
    });
    const thrownBad = await assertRejects(
      () =>
        handleCheckoutRequest(malformed.deps, {
          user: { id: "user-1", email: "buyer@example.com" },
          body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
          origin: "https://postora.cloud",
        }),
      Error,
      "Coupon redemption count unavailable",
    );
    assertEquals(thrownBad instanceof CheckoutUserError, false);
    assertEquals(malformed.createdSessions.length, 0);
  }
});

Deno.test("#801: first-month Pro monthly offer ignores client coupon without querying coupons or redemptions", async () => {
  const {
    deps,
    createdSessions,
    createdCoupons,
    findActiveCouponCalls,
    countUserCouponRedemptionsCalls,
  } = makeFakeDeps({
    globalActiveSubCount: 5,
    activeCoupon: makeLiveCoupon({
      discount_type: "free_trial",
      expires_at: "2020-01-01T00:00:00.000Z",
      max_per_user: 1,
    }),
  });

  const result = await handleCheckoutRequest(deps, {
    user: { id: "user-1", email: "newuser@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "monthly", coupon_code: "EXPIRED_OR_BAD" },
    origin: "https://postora.cloud",
  });

  assertEquals(result.first_month_offer_applied, true);
  assertEquals(result.discount_applied, false);
  assertEquals(findActiveCouponCalls.length, 0);
  assertEquals(countUserCouponRedemptionsCalls.length, 0);
  assertEquals(createdCoupons.length, 0);
  assertEquals(createdSessions.length, 1);
});

Deno.test("#802 R2: min_plan_value uses effective checkout price for Pro yearly promo vs regular", async () => {
  // Pro yearly promo ($99.99) rejects min_plan_value: 150
  const promoTooHigh = makeFakeDeps({
    plan: PRO_PLAN,
    globalActiveSubCount: 10,
    activeCoupon: makeLiveCoupon({ min_plan_value: 150 }),
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(promoTooHigh.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: PRO_PLAN.id, price_type: "yearly", coupon_code: "LIVE20" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "This coupon requires a higher plan value",
  );
  assertEquals(promoTooHigh.createdSessions.length, 0);

  // Pro yearly promo ($99.99) accepts min_plan_value: 99.99
  const promoExact = makeFakeDeps({
    plan: PRO_PLAN,
    globalActiveSubCount: 10,
    activeCoupon: makeLiveCoupon({ min_plan_value: 99.99 }),
  });
  const promoExactRes = await handleCheckoutRequest(promoExact.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "yearly", coupon_code: "LIVE20" },
    origin: "https://postora.cloud",
  });
  assertEquals(promoExactRes.discount_applied, true);
  assertEquals(
    promoExact.createdSessions[0].line_items,
    [{ price: PRO_YEARLY_PROMO_PRICE_ID, quantity: 1 }],
  );

  // Regular Pro yearly ($199.99, >= 100 active subs) accepts min_plan_value: 150
  const regularAllowed = makeFakeDeps({
    plan: PRO_PLAN,
    globalActiveSubCount: 100,
    activeCoupon: makeLiveCoupon({ min_plan_value: 150 }),
  });
  const regularRes = await handleCheckoutRequest(regularAllowed.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "yearly", coupon_code: "LIVE20" },
    origin: "https://postora.cloud",
  });
  assertEquals(regularRes.discount_applied, true);
  assertEquals(
    regularAllowed.createdSessions[0].line_items,
    [{ price: REGULAR_PRICE_IDS.pro.yearly, quantity: 1 }],
  );
});

Deno.test("#802 R2: fixed coupons cap Stripe amount_off and CheckoutResult.discount_amount to effective plan price", async () => {
  // (a) $80 fixed coupon on Business monthly ($49.99) caps to 4999 cents / $49.99
  const bizOver = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({
      id: "coupon-biz-over",
      code: "BIZ80",
      discount_type: "fixed",
      discount_amount: 80,
    }),
  });
  const bizOverRes = await handleCheckoutRequest(bizOver.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "BIZ80" },
    origin: "https://postora.cloud",
  });
  assertEquals(bizOver.createdCoupons[0].amount_off, 4999);
  assertEquals(bizOver.createdCoupons[0].currency, "usd");
  assertEquals(bizOverRes.discount_amount, 49.99);

  // (b) $49.99 fixed coupon on Business monthly ($49.99) matches exact 4999 cents / $49.99
  const bizExact = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({
      id: "coupon-biz-exact",
      code: "BIZEXACT",
      discount_type: "fixed",
      discount_amount: 49.99,
    }),
  });
  const bizExactRes = await handleCheckoutRequest(bizExact.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "BIZEXACT" },
    origin: "https://postora.cloud",
  });
  assertEquals(bizExact.createdCoupons[0].amount_off, 4999);
  assertEquals(bizExactRes.discount_amount, 49.99);

  // (c) $120 fixed coupon on Pro yearly promo ($99.99) caps to 9999 cents / $99.99
  const promoOver = makeFakeDeps({
    plan: PRO_PLAN,
    globalActiveSubCount: 10,
    activeCoupon: makeLiveCoupon({
      id: "coupon-promo-over",
      code: "PRO120",
      discount_type: "fixed",
      discount_amount: 120,
    }),
  });
  const promoOverRes = await handleCheckoutRequest(promoOver.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "yearly", coupon_code: "PRO120" },
    origin: "https://postora.cloud",
  });
  assertEquals(promoOver.createdCoupons[0].amount_off, 9999);
  assertEquals(promoOverRes.discount_amount, 99.99);
});

Deno.test("#802 R2: pre-DB discount validation, malformed vs exhausted limits copy, and Stripe coupon name truncation", async () => {
  // free_trial with max_per_user: 1 rejects before querying coupon_redemptions
  const freeTrial = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({
      id: "coupon-trial-pre-db",
      code: "TRIAL1",
      discount_type: "free_trial",
      discount_amount: 0,
      trial_days: 7,
      max_per_user: 1,
    }),
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(freeTrial.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "TRIAL1" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "This coupon type is not supported for online checkout",
  );
  assertEquals(freeTrial.countUserCouponRedemptionsCalls.length, 0);

  // Malformed max_redemptions (-1, 1.5, "0x2") reject as invalid coupon, while 0 uses limit copy
  for (const badMax of [-1, 1.5, "0x2"]) {
    const malformed = makeFakeDeps({
      plan: BUSINESS_PLAN,
      activeCoupon: makeLiveCoupon({ max_redemptions: badMax as number, total_redemptions: 0 }),
    });
    await assertRejects(
      () =>
        handleCheckoutRequest(malformed.deps, {
          user: { id: "user-1", email: "buyer@example.com" },
          body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
          origin: "https://postora.cloud",
        }),
      CheckoutUserError,
      "Invalid or expired coupon code",
    );
  }
  const zeroMaxRedemptions = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({ max_redemptions: 0, total_redemptions: 0 }),
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(zeroMaxRedemptions.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "This coupon has reached its usage limit",
  );

  // Malformed max_per_user (-1, 1.5) reject as invalid coupon, while 0 uses limit copy
  for (const badPerUser of [-1, 1.5]) {
    const malformed = makeFakeDeps({
      plan: BUSINESS_PLAN,
      activeCoupon: makeLiveCoupon({ max_per_user: badPerUser }),
    });
    await assertRejects(
      () =>
        handleCheckoutRequest(malformed.deps, {
          user: { id: "user-1", email: "buyer@example.com" },
          body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
          origin: "https://postora.cloud",
        }),
      CheckoutUserError,
      "Invalid or expired coupon code",
    );
  }
  const zeroMaxPerUser = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({ max_per_user: 0 }),
  });
  await assertRejects(
    () =>
      handleCheckoutRequest(zeroMaxPerUser.deps, {
        user: { id: "user-1", email: "buyer@example.com" },
        body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "LIVE20" },
        origin: "https://postora.cloud",
      }),
    CheckoutUserError,
    "You have already reached the usage limit for this coupon",
  );

  // Coupon code > 33 chars truncates Stripe coupon name to <= 40 chars
  const longCode = "VERY_LONG_PROMOTIONAL_COUPON_CODE_2026_WINTER";
  const longName = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: makeLiveCoupon({
      id: "coupon-long-code",
      code: longCode,
      discount_type: "percentage",
      discount_amount: 15,
    }),
  });
  await handleCheckoutRequest(longName.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: longCode },
    origin: "https://postora.cloud",
  });
  const createdName = longName.createdCoupons[0].name as string;
  assertEquals(createdName.length <= MAX_STRIPE_COUPON_NAME_LENGTH, true);
  assertEquals(createdName.length, MAX_STRIPE_COUPON_NAME_LENGTH);
});

Deno.test("#800 P2-4: deriveStripeIdempotencyKey is deterministic, <= 80 ASCII chars, and input-sensitive", async () => {
  const keyA1 = await deriveStripeIdempotencyKey("postora_sess", ["user-1", "cus_1", "price_1"]);
  const keyA2 = await deriveStripeIdempotencyKey("postora_sess", ["user-1", "cus_1", "price_1"]);
  const keyB = await deriveStripeIdempotencyKey("postora_sess", ["user-1", "cus_2", "price_1"]);
  const keyC = await deriveStripeIdempotencyKey("postora_cpn", ["user-1", "cus_1", "price_1"]);

  assertEquals(keyA1, keyA2);
  assertEquals(keyA1 !== keyB, true);
  assertEquals(keyA1 !== keyC, true);
  assertEquals(keyA1.length <= 80, true);
  assertEquals(/^postora_sess_[0-9a-f]{64}$/.test(keyA1), true);
  assertEquals(/^postora_cpn_[0-9a-f]{64}$/.test(keyC), true);
});

Deno.test("#800 P2-4: bucketed Stripe idempotency keys match within 60s window and rotate in next bucket", async () => {
  const coupon: CheckoutCoupon = {
    id: "coupon-idem-1",
    code: "IDEM10",
    discount_type: "fixed",
    discount_amount: 10,
    valid_from: null,
    expires_at: null,
    max_redemptions: 100,
    total_redemptions: 0,
    max_per_user: 5,
  };
  const baseBucketStart = 1_700_000_040_000; // exact multiple of 60_000

  const attempt1 = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: coupon,
    requestStartMs: baseBucketStart + 1_000,
    getNowMs: () => baseBucketStart + 1_000,
  });
  await handleCheckoutRequest(attempt1.deps, {
    user: { id: "user-idem", email: "idem@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "IDEM10" },
    origin: "https://postora.cloud",
  });

  const attempt2 = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: coupon,
    requestStartMs: baseBucketStart + CHECKOUT_IDEMPOTENCY_BUCKET_MS - 1,
    getNowMs: () => baseBucketStart + CHECKOUT_IDEMPOTENCY_BUCKET_MS - 1,
  });
  await handleCheckoutRequest(attempt2.deps, {
    user: { id: "user-idem", email: "idem@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "IDEM10" },
    origin: "https://postora.cloud",
  });

  const attemptNextBucket = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: coupon,
    requestStartMs: baseBucketStart + CHECKOUT_IDEMPOTENCY_BUCKET_MS,
    getNowMs: () => baseBucketStart + CHECKOUT_IDEMPOTENCY_BUCKET_MS,
  });
  await handleCheckoutRequest(attemptNextBucket.deps, {
    user: { id: "user-idem", email: "idem@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: "IDEM10" },
    origin: "https://postora.cloud",
  });

  // Same 60s window => identical keys on all three Stripe mutating calls
  const custKey1 = attempt1.customerCreateOptions[0]?.idempotencyKey;
  const cpnKey1 = attempt1.couponCreateOptions[0]?.idempotencyKey;
  const sessKey1 = attempt1.sessionCreateOptions[0]?.idempotencyKey;
  assertEquals(typeof custKey1, "string");
  assertEquals(typeof cpnKey1, "string");
  assertEquals(typeof sessKey1, "string");
  assertEquals(custKey1!.length <= 80, true);
  assertEquals(cpnKey1!.length <= 80, true);
  assertEquals(sessKey1!.length <= 80, true);
  assertEquals(attempt2.customerCreateOptions[0]?.idempotencyKey, custKey1);
  assertEquals(attempt2.couponCreateOptions[0]?.idempotencyKey, cpnKey1);
  assertEquals(attempt2.sessionCreateOptions[0]?.idempotencyKey, sessKey1);

  // Next 60s bucket => distinct keys on all three Stripe mutating calls
  assertEquals(attemptNextBucket.customerCreateOptions[0]?.idempotencyKey !== custKey1, true);
  assertEquals(attemptNextBucket.couponCreateOptions[0]?.idempotencyKey !== cpnKey1, true);
  assertEquals(attemptNextBucket.sessionCreateOptions[0]?.idempotencyKey !== sessKey1, true);
});

Deno.test("#800 P2-4: client idempotency_key is bucket-free, request-shaping, and validated strictly", async () => {
  const couponA: CheckoutCoupon = {
    id: "coupon-a",
    code: "SAVE10",
    discount_type: "percentage",
    discount_amount: 10,
    valid_from: null,
    expires_at: null,
    max_redemptions: 100,
    total_redemptions: 0,
    max_per_user: 5,
  };
  const couponB: CheckoutCoupon = {
    ...couponA,
    id: "coupon-b",
    code: "SAVE15",
    discount_amount: 15,
  };
  const baseBucketStart = 1_700_000_040_000;

  // Body key in bucket 0 vs header key in bucket 1 => exact same Stripe keys
  const bodyRun = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: couponA,
    requestStartMs: baseBucketStart,
    getNowMs: () => baseBucketStart,
  });
  await handleCheckoutRequest(bodyRun.deps, {
    user: { id: "user-client", email: "client@example.com" },
    body: {
      plan_id: BUSINESS_PLAN.id,
      price_type: "monthly",
      coupon_code: "SAVE10",
      idempotency_key: "client_retry_key_01",
    },
    origin: "https://postora.cloud",
  });

  const headerRunNextBucket = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: couponA,
    requestStartMs: baseBucketStart + 5 * CHECKOUT_IDEMPOTENCY_BUCKET_MS,
    getNowMs: () => baseBucketStart + 5 * CHECKOUT_IDEMPOTENCY_BUCKET_MS,
  });
  await handleCheckoutRequest(headerRunNextBucket.deps, {
    user: { id: "user-client", email: "client@example.com" },
    body: {
      plan_id: BUSINESS_PLAN.id,
      price_type: "monthly",
      coupon_code: "SAVE10",
    },
    origin: "https://postora.cloud",
    idempotencyKey: "client_retry_key_01",
  });

  assertEquals(
    headerRunNextBucket.customerCreateOptions[0]?.idempotencyKey,
    bodyRun.customerCreateOptions[0]?.idempotencyKey,
  );
  assertEquals(
    headerRunNextBucket.couponCreateOptions[0]?.idempotencyKey,
    bodyRun.couponCreateOptions[0]?.idempotencyKey,
  );
  assertEquals(
    headerRunNextBucket.sessionCreateOptions[0]?.idempotencyKey,
    bodyRun.sessionCreateOptions[0]?.idempotencyKey,
  );

  // Changing plan, coupon, origin, or customer changes the derived session key
  const diffPlanRun = makeFakeDeps({
    plan: PRO_PLAN,
    globalActiveSubCount: 100, // disable first-month offer so checkout uses regular price
    requestStartMs: baseBucketStart,
    getNowMs: () => baseBucketStart,
  });
  await handleCheckoutRequest(diffPlanRun.deps, {
    user: { id: "user-client", email: "client@example.com" },
    body: {
      plan_id: PRO_PLAN.id,
      price_type: "monthly",
      idempotency_key: "client_retry_key_01",
    },
    origin: "https://postora.cloud",
  });
  assertEquals(
    diffPlanRun.sessionCreateOptions[0]?.idempotencyKey !==
      bodyRun.sessionCreateOptions[0]?.idempotencyKey,
    true,
  );

  const diffCouponRun = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: couponB,
    requestStartMs: baseBucketStart,
    getNowMs: () => baseBucketStart,
  });
  await handleCheckoutRequest(diffCouponRun.deps, {
    user: { id: "user-client", email: "client@example.com" },
    body: {
      plan_id: BUSINESS_PLAN.id,
      price_type: "monthly",
      coupon_code: "SAVE15",
      idempotency_key: "client_retry_key_01",
    },
    origin: "https://postora.cloud",
  });
  assertEquals(
    diffCouponRun.sessionCreateOptions[0]?.idempotencyKey !==
      bodyRun.sessionCreateOptions[0]?.idempotencyKey,
    true,
  );

  const diffOriginRun = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: couponA,
    requestStartMs: baseBucketStart,
    getNowMs: () => baseBucketStart,
  });
  await handleCheckoutRequest(diffOriginRun.deps, {
    user: { id: "user-client", email: "client@example.com" },
    body: {
      plan_id: BUSINESS_PLAN.id,
      price_type: "monthly",
      coupon_code: "SAVE10",
      idempotency_key: "client_retry_key_01",
    },
    origin: "https://staging.postora.cloud",
  });
  assertEquals(
    diffOriginRun.sessionCreateOptions[0]?.idempotencyKey !==
      bodyRun.sessionCreateOptions[0]?.idempotencyKey,
    true,
  );

  const diffCustomerRun = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: couponA,
    stripeCustomers: [{ id: "cus_other_existing", metadata: { user_id: "user-client" } }],
    requestStartMs: baseBucketStart,
    getNowMs: () => baseBucketStart,
  });
  await handleCheckoutRequest(diffCustomerRun.deps, {
    user: { id: "user-client", email: "client@example.com" },
    body: {
      plan_id: BUSINESS_PLAN.id,
      price_type: "monthly",
      coupon_code: "SAVE10",
      idempotency_key: "client_retry_key_01",
    },
    origin: "https://postora.cloud",
  });
  assertEquals(
    diffCustomerRun.sessionCreateOptions[0]?.idempotencyKey !==
      bodyRun.sessionCreateOptions[0]?.idempotencyKey,
    true,
  );

  // Invalid client keys reject with CheckoutUserError 400 and 0 Stripe calls
  for (const invalidKey of ["", "   ", null, 12345, "bad key with space", "a".repeat(129)]) {
    let stripeCalls = 0;
    const invalidDeps = makeFakeDeps({
      plan: BUSINESS_PLAN,
      onSubscriptionsList: () => {
        stripeCalls += 1;
      },
    });
    const origList = invalidDeps.deps.stripe.customers.list;
    invalidDeps.deps.stripe.customers.list = async (args) => {
      stripeCalls += 1;
      return origList(args);
    };
    const err = await assertRejects(
      () =>
        handleCheckoutRequest(invalidDeps.deps, {
          user: { id: "user-client", email: "client@example.com" },
          body: {
            plan_id: BUSINESS_PLAN.id,
            price_type: "monthly",
            idempotency_key: invalidKey,
          },
          origin: "https://postora.cloud",
        }),
      CheckoutUserError,
      "Invalid idempotency key",
    ) as CheckoutUserError;
    assertEquals(err.status, 400);
    assertEquals(stripeCalls, 0);
  }

  // Conflicting body vs header keys reject with CheckoutUserError 400
  const conflictDeps = makeFakeDeps({ plan: BUSINESS_PLAN });
  const conflictErr = await assertRejects(
    () =>
      handleCheckoutRequest(conflictDeps.deps, {
        user: { id: "user-client", email: "client@example.com" },
        body: {
          plan_id: BUSINESS_PLAN.id,
          price_type: "monthly",
          idempotency_key: "body-key-1",
        },
        origin: "https://postora.cloud",
        idempotencyKey: "header-key-2",
      }),
    CheckoutUserError,
    "Conflicting idempotency key",
  ) as CheckoutUserError;
  assertEquals(conflictErr.status, 400);
  assertEquals(conflictDeps.createdSessions.length, 0);

  // Matching trimmed body + header keys succeed
  const matchingDeps = makeFakeDeps({ plan: BUSINESS_PLAN });
  const matchingRes = await handleCheckoutRequest(matchingDeps.deps, {
    user: { id: "user-client", email: "client@example.com" },
    body: {
      plan_id: BUSINESS_PLAN.id,
      price_type: "monthly",
      idempotency_key: "  same_key_42  ",
    },
    origin: "https://postora.cloud",
    idempotencyKey: "same_key_42",
  });
  assertEquals(Boolean(matchingRes.session_id), true);
  assertEquals(matchingDeps.createdSessions.length, 1);
});

Deno.test("#800 GR-005: fixed coupon fails closed when plan price is null or 0 while percentage succeeds", async () => {
  const fixedCoupon: CheckoutCoupon = {
    id: "coupon-fixed-fail-closed",
    code: "FLAT10",
    discount_type: "fixed",
    discount_amount: 10,
    valid_from: null,
    expires_at: null,
    max_redemptions: 100,
    total_redemptions: 0,
    max_per_user: 5,
  };

  for (const badPrice of [null, 0, 0.004, 0.005, 0.009] as const) {
    const harness = makeFakeDeps({
      plan: {
        id: "plan-biz",
        slug: "business",
        name: "Business",
        price_monthly: badPrice,
        price_yearly: 499.99,
      },
      activeCoupon: fixedCoupon,
    });
    const err = await assertRejects(
      () =>
        handleCheckoutRequest(harness.deps, {
          user: { id: "user-1", email: "buyer@example.com" },
          body: { plan_id: "plan-biz", price_type: "monthly", coupon_code: "FLAT10" },
          origin: "https://postora.cloud",
        }),
      Error,
      "Plan price unavailable for fixed coupon",
    );
    assertEquals(err instanceof CheckoutUserError, false);
    assertEquals(harness.createdCoupons.length, 0);
    assertEquals(harness.createdSessions.length, 0);
  }

  // Exact 1-cent plan price succeeds and caps fixed coupon amount_off to 1 cent ($0.01)
  const oneCentHarness = makeFakeDeps({
    plan: {
      id: "plan-biz",
      slug: "business",
      name: "Business",
      price_monthly: 0.01,
      price_yearly: 499.99,
    },
    activeCoupon: fixedCoupon,
  });
  const oneCentRes = await handleCheckoutRequest(oneCentHarness.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: "plan-biz", price_type: "monthly", coupon_code: "FLAT10" },
    origin: "https://postora.cloud",
  });
  assertEquals(oneCentRes.discount_applied, true);
  assertEquals(oneCentRes.discount_amount, 0.01);
  assertEquals(oneCentHarness.createdCoupons.length, 1);
  assertEquals(oneCentHarness.createdCoupons[0].amount_off, 1);
  assertEquals(oneCentHarness.createdCoupons[0].currency, "usd");
  assertEquals(oneCentHarness.createdSessions.length, 1);

  // Percentage coupon on null price_monthly (and no min_plan_value) still succeeds
  const pctHarness = makeFakeDeps({
    plan: {
      id: "plan-biz",
      slug: "business",
      name: "Business",
      price_monthly: null,
      price_yearly: 499.99,
    },
    activeCoupon: {
      id: "coupon-pct-ok",
      code: "PCT20",
      discount_type: "percentage",
      discount_amount: 20,
      min_plan_value: null,
      valid_from: null,
      expires_at: null,
      max_redemptions: 100,
      total_redemptions: 0,
      max_per_user: 5,
    },
  });
  const pctRes = await handleCheckoutRequest(pctHarness.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: "plan-biz", price_type: "monthly", coupon_code: "PCT20" },
    origin: "https://postora.cloud",
  });
  assertEquals(pctRes.discount_applied, true);
  assertEquals(pctHarness.createdCoupons.length, 1);
  assertEquals(pctHarness.createdSessions.length, 1);
});

Deno.test("#800 GR-006: truncateCodePoints and coupon name truncation preserve astral emoji", async () => {
  assertEquals(truncateCodePoints("hello", 0), "");
  assertEquals(truncateCodePoints("hello", -3), "");
  assertEquals(truncateCodePoints("hello", Number.NaN), "");
  assertEquals(truncateCodePoints("abcdef", 4), "abcd");
  assertEquals(truncateCodePoints("abc🎁def", 4), "abc🎁");
  assertEquals(truncateCodePoints("abc🎁def", 3), "abc");

  const emojiCode = "A".repeat(32) + "🎁EXTRA";
  const harness = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: {
      id: "coupon-emoji",
      code: emojiCode,
      discount_type: "percentage",
      discount_amount: 15,
      valid_from: null,
      expires_at: null,
      max_redemptions: 100,
      total_redemptions: 0,
      max_per_user: 5,
    },
  });
  await handleCheckoutRequest(harness.deps, {
    user: { id: "user-1", email: "buyer@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly", coupon_code: emojiCode },
    origin: "https://postora.cloud",
  });

  const createdName = harness.createdCoupons[0].name as string;
  assertEquals(Array.from(createdName).length, MAX_STRIPE_COUPON_NAME_LENGTH);
  assertEquals(createdName.endsWith("🎁"), true);
  assertEquals(createdName.length, 41); // 7 ("Promo: ") + 32 ("A") + 2 (surrogate pair for 🎁)
  assertEquals(typeof encodeURIComponent(createdName), "string");
});

Deno.test("#803 GR-001: two-attempt stateful customers.create replay rejects foreign and deleted exclusions without leaking PII", async () => {
  const transitions: Array<{
    name: string;
    mutatedRecord: {
      id: string;
      deleted?: boolean;
      metadata?: Record<string, string | null | undefined>;
    };
  }> = [
    {
      name: "foreign",
      mutatedRecord: {
        id: "cus_replayed",
        metadata: { supabase_user_id: "other-user" },
      },
    },
    {
      name: "deleted",
      mutatedRecord: {
        id: "cus_replayed",
        deleted: true,
      },
    },
  ];

  for (const transition of transitions) {
    const email = "gr001@example.com";
    const userId = "user-gr001";
    const cachedCustomers = new Map<
      string,
      { id: string; metadata?: Record<string, string> }
    >();
    const uniqueCustomerKeys = new Set<string>();
    const logs: Array<{ step: string; details?: unknown }> = [];
    let listRecords: Array<{
      id: string;
      deleted?: boolean;
      metadata?: Record<string, string | null | undefined>;
    }> = [];
    let sessionCreateAttempt = 0;
    let attempt2SessionsCreated = 0;

    const harness = makeFakeDeps({
      plan: BUSINESS_PLAN,
      logStep: (step, details) => logs.push({ step, details }),
    });
    harness.deps.stripe.customers.list = async () => ({
      data: listRecords,
      has_more: false,
    });
    harness.deps.stripe.customers.create = async (_params, options) => {
      const key = options?.idempotencyKey;
      assertEquals(typeof key, "string", `${transition.name}: customer idempotencyKey required`);
      uniqueCustomerKeys.add(key!);
      const cached = cachedCustomers.get(key!);
      if (cached) {
        return cached;
      }
      const created = {
        id: "cus_replayed",
        metadata: { supabase_user_id: userId },
      };
      cachedCustomers.set(key!, created);
      return created;
    };
    harness.deps.stripe.checkout.sessions.create = async () => {
      sessionCreateAttempt += 1;
      if (sessionCreateAttempt === 1) {
        throw new Error("transient stripe timeout");
      }
      attempt2SessionsCreated += 1;
      return { id: "cs_should_not_exist", url: "https://checkout.stripe.com/c/pay/cs_nope" };
    };

    // Attempt 1 creates cus_replayed and caches it under idempotencyKey, then fails transiently
    await assertRejects(
      () =>
        handleCheckoutRequest(harness.deps, {
          user: { id: userId, email },
          body: {
            plan_id: BUSINESS_PLAN.id,
            price_type: "monthly",
            idempotency_key: "gr001-retry",
          },
          origin: "https://postora.cloud",
        }),
      Error,
      "transient stripe timeout",
    );
    assertEquals(uniqueCustomerKeys.size, 1, transition.name);

    // Mutate shared customers.list state before attempt 2
    listRecords = [transition.mutatedRecord];
    logs.length = 0;

    await assertRejects(
      () =>
        handleCheckoutRequest(harness.deps, {
          user: { id: userId, email },
          body: {
            plan_id: BUSINESS_PLAN.id,
            price_type: "monthly",
            idempotency_key: "gr001-retry",
          },
          origin: "https://postora.cloud",
        }),
      CheckoutHistoryVerificationError,
      UNABLE_TO_VERIFY_HISTORY_ERROR,
    );

    assertEquals(uniqueCustomerKeys.size, 1, transition.name);
    assertEquals(attempt2SessionsCreated, 0, transition.name);

    const excludedLog = logs.find(
      (entry) => entry.step === "Stripe customer create returned excluded or invalid customer",
    );
    assertEquals(Boolean(excludedLog), true, `${transition.name}: expected refusal log`);
    const serializedLog = JSON.stringify(excludedLog);
    assertEquals(serializedLog.includes(email), false, `${transition.name}: log leaked email`);
    assertEquals(
      serializedLog.includes("cus_replayed"),
      false,
      `${transition.name}: log leaked customer id`,
    );
  }
});

Deno.test("#803 GR-001: stored customer confirmed missing during subscriptions.list then replayed by customers.create fails closed", async () => {
  const userId = "user-gr001-stored";
  const email = "stored-missing@example.com";
  let retrieveCount = 0;

  const harness = makeFakeDeps({
    plan: BUSINESS_PLAN,
    userSubscriptions: [{ stripe_customer_id: "cus_stored_gone", stripe_subscription_id: null }],
    stripeCustomers: [],
    priorStripeSubListErrorsByCustomer: {
      cus_stored_gone: {
        statusCode: 404,
        code: "resource_missing",
        message: "No such customer: cus_stored_gone",
      },
    },
  });
  harness.deps.stripe.customers.retrieve = async (id: string) => {
    retrieveCount += 1;
    if (retrieveCount === 1) {
      return { id, metadata: { supabase_user_id: userId } };
    }
    throw {
      statusCode: 404,
      code: "resource_missing",
      message: `No such customer: ${id}`,
    };
  };
  harness.deps.stripe.customers.create = async () => ({
    id: "cus_stored_gone",
    metadata: { supabase_user_id: userId },
  });

  await assertRejects(
    () =>
      handleCheckoutRequest(harness.deps, {
        user: { id: userId, email },
        body: {
          plan_id: BUSINESS_PLAN.id,
          price_type: "monthly",
          idempotency_key: "gr001-stored-replay",
        },
        origin: "https://postora.cloud",
      }),
    CheckoutHistoryVerificationError,
    UNABLE_TO_VERIFY_HISTORY_ERROR,
  );
  assertEquals(retrieveCount, 2);
  assertEquals(harness.createdSessions.length, 0);
});

Deno.test("#803 GR-001: direct invalid customers.create responses reject with CheckoutHistoryVerificationError and 0 sessions", async () => {
  const invalidResponses: Array<{
    name: string;
    response: {
      id: string;
      deleted?: boolean;
      metadata?: Record<string, string | null | undefined>;
    };
  }> = [
    { name: "deleted", response: { id: "cus_del_direct", deleted: true } },
    {
      name: "foreign",
      response: { id: "cus_foreign_direct", metadata: { supabase_user_id: "other-user" } },
    },
    { name: "blank id", response: { id: "   " } },
  ];

  for (const testCase of invalidResponses) {
    const harness = makeFakeDeps({ plan: BUSINESS_PLAN });
    harness.deps.stripe.customers.create = async () => testCase.response;

    await assertRejects(
      () =>
        handleCheckoutRequest(harness.deps, {
          user: { id: "user-gr001-direct", email: "direct@example.com" },
          body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly" },
          origin: "https://postora.cloud",
        }),
      CheckoutHistoryVerificationError,
      UNABLE_TO_VERIFY_HISTORY_ERROR,
    );
    assertEquals(harness.createdSessions.length, 0, testCase.name);
  }
});

Deno.test("#803 P1-1/GR-002: single-field mutations produce distinct coupon and session idempotency keys", async () => {
  const fixedClientKey = "client_payload_fields_01";
  const fixedCustomer = [{ id: "cus_trusted_fixed", metadata: { supabase_user_id: "user-payload" } }];
  const baseBucketStart = 1_700_000_040_000;

  const baseCoupon: CheckoutCoupon = {
    id: "coupon-payload-base",
    code: "CODE_ONE",
    discount_type: "percentage",
    discount_amount: 10,
    valid_from: null,
    expires_at: null,
    max_redemptions: 100,
    total_redemptions: 0,
    max_per_user: 5,
  };

  async function runCheckout(params: {
    plan: CheckoutPlan;
    priceType: "monthly" | "yearly";
    coupon?: CheckoutCoupon | null;
    referralCode?: string;
    globalActiveSubCount?: number;
  }) {
    const harness = makeFakeDeps({
      plan: params.plan,
      activeCoupon: params.coupon ?? null,
      stripeCustomers: fixedCustomer,
      globalActiveSubCount: params.globalActiveSubCount ?? 100,
      requestStartMs: baseBucketStart,
      getNowMs: () => baseBucketStart,
    });
    await handleCheckoutRequest(harness.deps, {
      user: { id: "user-payload", email: "payload@example.com" },
      body: {
        plan_id: params.plan.id,
        price_type: params.priceType,
        coupon_code: params.coupon ? params.coupon.code : undefined,
        referral_code: params.referralCode,
        idempotency_key: fixedClientKey,
      },
      origin: "https://postora.cloud",
    });
    return {
      couponKey: harness.couponCreateOptions[0]?.idempotencyKey,
      sessionKey: harness.sessionCreateOptions[0]?.idempotencyKey,
    };
  }

  const base = await runCheckout({
    plan: BUSINESS_PLAN,
    priceType: "monthly",
    coupon: baseCoupon,
    referralCode: "REF1",
  });
  assertEquals(typeof base.couponKey, "string");
  assertEquals(typeof base.sessionKey, "string");

  // plan.id changed alone (same slug/name/priceId)
  const diffPlanId = await runCheckout({
    plan: { ...BUSINESS_PLAN, id: "plan-biz-alt" },
    priceType: "monthly",
    coupon: baseCoupon,
    referralCode: "REF1",
  });
  assertEquals(diffPlanId.sessionKey !== base.sessionKey, true);

  // plan.name changed alone (same id/slug/priceId)
  const diffPlanName = await runCheckout({
    plan: { ...BUSINESS_PLAN, name: "Business Plus" },
    priceType: "monthly",
    coupon: baseCoupon,
    referralCode: "REF1",
  });
  assertEquals(diffPlanName.sessionKey !== base.sessionKey, true);

  // plan.slug changed (business vs pro with globalActiveSubCount: 100)
  const diffPlanSlug = await runCheckout({
    plan: { ...PRO_PLAN, id: BUSINESS_PLAN.id, name: BUSINESS_PLAN.name },
    priceType: "monthly",
    coupon: baseCoupon,
    referralCode: "REF1",
    globalActiveSubCount: 100,
  });
  assertEquals(diffPlanSlug.sessionKey !== base.sessionKey, true);

  // priceType changed (monthly vs yearly)
  const diffPriceType = await runCheckout({
    plan: BUSINESS_PLAN,
    priceType: "yearly",
    coupon: baseCoupon,
    referralCode: "REF1",
  });
  assertEquals(diffPriceType.sessionKey !== base.sessionKey, true);

  // referral_code changed (REF1 vs REF2)
  const diffReferral = await runCheckout({
    plan: BUSINESS_PLAN,
    priceType: "monthly",
    coupon: baseCoupon,
    referralCode: "REF2",
  });
  assertEquals(diffReferral.sessionKey !== base.sessionKey, true);

  // validCoupon.code changed alone (same validCoupon.id & discount)
  const diffCouponCode = await runCheckout({
    plan: BUSINESS_PLAN,
    priceType: "monthly",
    coupon: { ...baseCoupon, code: "CODE_TWO" },
    referralCode: "REF1",
  });
  assertEquals(diffCouponCode.couponKey !== base.couponKey, true);
  assertEquals(diffCouponCode.sessionKey !== base.sessionKey, true);

  // Suffix beyond 33 code points of a long coupon code changed (identical truncated couponName)
  const longCode1 = "A".repeat(33) + "1";
  const longCode2 = "A".repeat(33) + "2";
  assertEquals(
    truncateCodePoints(`Promo: ${longCode1}`, MAX_STRIPE_COUPON_NAME_LENGTH),
    truncateCodePoints(`Promo: ${longCode2}`, MAX_STRIPE_COUPON_NAME_LENGTH),
  );
  const longRun1 = await runCheckout({
    plan: BUSINESS_PLAN,
    priceType: "monthly",
    coupon: { ...baseCoupon, code: longCode1 },
    referralCode: "REF1",
  });
  const longRun2 = await runCheckout({
    plan: BUSINESS_PLAN,
    priceType: "monthly",
    coupon: { ...baseCoupon, code: longCode2 },
    referralCode: "REF1",
  });
  assertEquals(longRun1.couponKey !== longRun2.couponKey, true);
  assertEquals(longRun1.sessionKey !== longRun2.sessionKey, true);
});

Deno.test("#803 P2-1: multi-tenant checkout requests with identical client idempotency_key derive distinct Stripe keys", async () => {
  const sharedCoupon: CheckoutCoupon = {
    id: "coupon-shared-tenant",
    code: "TENANT10",
    discount_type: "percentage",
    discount_amount: 10,
    valid_from: null,
    expires_at: null,
    max_redemptions: 100,
    total_redemptions: 0,
    max_per_user: 5,
  };
  const sharedKey = "shared-client-key-01";
  const fixedNow = 1_700_000_040_000;

  const tenant1 = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: sharedCoupon,
    requestStartMs: fixedNow,
    getNowMs: () => fixedNow,
  });
  await handleCheckoutRequest(tenant1.deps, {
    user: { id: "user-tenant-1", email: "tenant1@example.com" },
    body: {
      plan_id: BUSINESS_PLAN.id,
      price_type: "monthly",
      coupon_code: "TENANT10",
      idempotency_key: sharedKey,
    },
    origin: "https://postora.cloud",
  });

  const tenant2 = makeFakeDeps({
    plan: BUSINESS_PLAN,
    activeCoupon: sharedCoupon,
    requestStartMs: fixedNow,
    getNowMs: () => fixedNow,
  });
  await handleCheckoutRequest(tenant2.deps, {
    user: { id: "user-tenant-2", email: "tenant2@example.com" },
    body: {
      plan_id: BUSINESS_PLAN.id,
      price_type: "monthly",
      coupon_code: "TENANT10",
      idempotency_key: sharedKey,
    },
    origin: "https://postora.cloud",
  });

  const cust1 = tenant1.customerCreateOptions[0]?.idempotencyKey;
  const cust2 = tenant2.customerCreateOptions[0]?.idempotencyKey;
  const cpn1 = tenant1.couponCreateOptions[0]?.idempotencyKey;
  const cpn2 = tenant2.couponCreateOptions[0]?.idempotencyKey;
  const sess1 = tenant1.sessionCreateOptions[0]?.idempotencyKey;
  const sess2 = tenant2.sessionCreateOptions[0]?.idempotencyKey;

  assertEquals(/^postora_cust_[0-9a-f]{64}$/.test(cust1 ?? ""), true);
  assertEquals(/^postora_cust_[0-9a-f]{64}$/.test(cust2 ?? ""), true);
  assertEquals(/^postora_cpn_[0-9a-f]{64}$/.test(cpn1 ?? ""), true);
  assertEquals(/^postora_cpn_[0-9a-f]{64}$/.test(cpn2 ?? ""), true);
  assertEquals(/^postora_sess_[0-9a-f]{64}$/.test(sess1 ?? ""), true);
  assertEquals(/^postora_sess_[0-9a-f]{64}$/.test(sess2 ?? ""), true);

  assertEquals(cust1 !== cust2, true);
  assertEquals(cpn1 !== cpn2, true);
  assertEquals(sess1 !== sess2, true);
});
