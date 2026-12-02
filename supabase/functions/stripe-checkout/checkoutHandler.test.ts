import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  handleCheckoutRequest,
  type CheckoutCoupon,
  type CheckoutDeps,
  type CheckoutPlan,
  type CheckoutSessionCreateParams,
  type CheckoutStore,
  type CheckoutUserSubscription,
  type StripeCheckoutClient,
} from "./checkoutHandler.ts";
import {
  FIRST_MONTH_COUPON_ID,
  PRO_YEARLY_PROMO_PRICE_ID,
  REGULAR_PRICE_IDS,
} from "./firstMonthOffer.ts";

const PRO_PLAN: CheckoutPlan = { id: "plan-pro", slug: "pro", name: "Pro" };
const BUSINESS_PLAN: CheckoutPlan = { id: "plan-biz", slug: "business", name: "Business" };

interface FakeHarnessOptions {
  plan?: CheckoutPlan | null;
  userSubscriptions?: CheckoutUserSubscription[];
  activeCoupon?: CheckoutCoupon | null;
  stripeCustomers?: Array<{ id: string }>;
  priorStripeSubsByCustomer?: Record<string, Array<{ id: string; status?: string }>>;
  activeStripeSubsByCustomer?: Record<string, Array<{ id: string; status?: string }>>;
  globalActiveSubCount?: number;
  globalActiveHasMore?: boolean;
  existingCoupon?: {
    id: string;
    valid?: boolean;
    amount_off?: number;
    currency?: string;
    duration?: string;
  } | null;
  couponRetrieveError?: unknown;
  couponCreateError?: unknown;
  globalSubsListError?: unknown;
  proProductId?: string;
}

function makeFakeDeps(opts: FakeHarnessOptions = {}) {
  const createdSessions: CheckoutSessionCreateParams[] = [];
  const createdCoupons: Array<Record<string, unknown>> = [];
  const incrementedCoupons: Array<{ id: string; nextUses: number }> = [];
  let createdCustomerCount = 0;

  let storedCoupon = opts.existingCoupon === undefined
    ? {
      id: FIRST_MONTH_COUPON_ID,
      valid: true,
      amount_off: 1499,
      currency: "usd",
      duration: "once",
    }
    : opts.existingCoupon;

  const stripe: StripeCheckoutClient = {
    customers: {
      // deno-lint-ignore require-await
      list: async () => ({ data: opts.stripeCustomers ?? [] }),
      // deno-lint-ignore require-await
      create: async () => {
        createdCustomerCount += 1;
        return { id: `cus_new_${createdCustomerCount}` };
      },
    },
    subscriptions: {
      // deno-lint-ignore require-await
      list: async ({ customer, status }) => {
        if (!customer && status === "active") {
          if (opts.globalSubsListError) throw opts.globalSubsListError;
          const count = opts.globalActiveSubCount ?? 0;
          return {
            data: Array.from({ length: count }, (_, i) => ({ id: `sub_active_${i}` })),
            has_more: opts.globalActiveHasMore ?? false,
          };
        }
        if (customer && status === "active") {
          return { data: opts.activeStripeSubsByCustomer?.[customer] ?? [] };
        }
        if (customer && status === "all") {
          return { data: opts.priorStripeSubsByCustomer?.[customer] ?? [] };
        }
        return { data: [] };
      },
    },
    prices: {
      // deno-lint-ignore require-await
      retrieve: async (id: string) => ({
        id,
        product: opts.proProductId ?? "prod_pro_live",
      }),
    },
    coupons: {
      // deno-lint-ignore require-await
      retrieve: async (id: string) => {
        if (opts.couponRetrieveError) throw opts.couponRetrieveError;
        if (!storedCoupon || storedCoupon.id !== id) {
          throw { statusCode: 404, code: "resource_missing", message: `No such coupon: ${id}` };
        }
        return storedCoupon;
      },
      // deno-lint-ignore require-await
      create: async (params) => {
        if (opts.couponCreateError) throw opts.couponCreateError;
        createdCoupons.push(params as unknown as Record<string, unknown>);
        const created = {
          id: params.id ?? `cpn_${createdCoupons.length}`,
          valid: true,
          amount_off: params.amount_off ?? null,
          currency: params.currency ?? null,
          duration: params.duration,
        };
        if (params.id === FIRST_MONTH_COUPON_ID) {
          storedCoupon = {
            id: created.id,
            valid: true,
            amount_off: created.amount_off ?? 1499,
            currency: created.currency ?? "usd",
            duration: created.duration,
          };
        }
        return created;
      },
    },
    checkout: {
      sessions: {
        // deno-lint-ignore require-await
        create: async (params) => {
          createdSessions.push(params);
          return { id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" };
        },
      },
    },
  };

  const store: CheckoutStore = {
    // deno-lint-ignore require-await
    findPlanById: async () => (opts.plan === undefined ? PRO_PLAN : opts.plan),
    // deno-lint-ignore require-await
    findProfileByUserId: async () => ({ email: "user@example.com", full_name: "Test User" }),
    // deno-lint-ignore require-await
    findUserSubscriptions: async () => opts.userSubscriptions ?? [],
    // deno-lint-ignore require-await
    findActiveCouponByCode: async () => opts.activeCoupon ?? null,
    // deno-lint-ignore require-await
    incrementCouponUses: async (id, nextUses) => {
      incrementedCoupons.push({ id, nextUses });
    },
  };

  const deps: CheckoutDeps = { stripe, store, logStep: () => {} };
  return { deps, createdSessions, createdCoupons, incrementedCoupons };
}

Deno.test("eligible new user on Pro monthly gets $19.99 price with once-$14.99 discount and promo codes disabled", async () => {
  const { deps, createdSessions, createdCoupons, incrementedCoupons } = makeFakeDeps({
    globalActiveSubCount: 12,
    activeCoupon: {
      id: "coupon-db-1",
      code: "EXTRA20",
      discount_amount: 0,
      discount_percent: 20,
      valid_from: null,
      valid_until: null,
      max_uses: 100,
      current_uses: 5,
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

Deno.test("fails closed when Stripe coupon retrieval or creation or eligibility check errors", async () => {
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
      discount_amount: 10,
      discount_percent: 0,
      valid_from: null,
      valid_until: null,
      max_uses: 10,
      current_uses: 1,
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

Deno.test("blocks duplicate active subscription on customer", async () => {
  const { deps, createdSessions } = makeFakeDeps({
    stripeCustomers: [{ id: "cus_active" }],
    activeStripeSubsByCustomer: {
      cus_active: [{ id: "sub_live", status: "active" }],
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
});

Deno.test("leaves Pro yearly promo and Business plan pricing untouched", async () => {
  const proYearly = makeFakeDeps({ globalActiveSubCount: 10 });
  await handleCheckoutRequest(proYearly.deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: PRO_PLAN.id, price_type: "yearly" },
    origin: "https://postora.cloud",
  });
  assertEquals(proYearly.createdSessions[0].line_items, [{ price: PRO_YEARLY_PROMO_PRICE_ID, quantity: 1 }]);
  assertEquals(proYearly.createdSessions[0].discounts, undefined);

  const bizMonthly = makeFakeDeps({ plan: BUSINESS_PLAN, globalActiveSubCount: 10 });
  await handleCheckoutRequest(bizMonthly.deps, {
    user: { id: "user-1", email: "user@example.com" },
    body: { plan_id: BUSINESS_PLAN.id, price_type: "monthly" },
    origin: "https://postora.cloud",
  });
  assertEquals(bizMonthly.createdSessions[0].line_items, [{ price: REGULAR_PRICE_IDS.business.monthly, quantity: 1 }]);
  assertEquals(bizMonthly.createdSessions[0].discounts, undefined);
});
