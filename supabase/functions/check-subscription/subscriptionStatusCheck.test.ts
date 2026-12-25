import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import { buildSafeErrorDiagnostics } from "../_shared/billingLogRedaction.ts";
import { RequestBudgetError } from "../_shared/requestBudget.ts";
import { DEFAULT_STRIPE_MAX_CALLS } from "../stripe-webhook/subscriptionSelection.ts";
import {
  handleCheckoutRequest,
  type StripeCheckoutClient,
} from "../stripe-checkout/checkoutHandler.ts";
import {
  resetOfferEligibilityCache,
  type UserSubscriptionHistoryClient,
  type UserSubscriptionHistoryRow,
} from "./offerEligibility.ts";
import {
  checkUserSubscriptionStatus,
  CUSTOMER_SUBSCRIPTION_CONCURRENCY,
  DEFAULT_CHECK_SUBSCRIPTION_MAX_STRIPE_CALLS,
  maskEmail,
  MAX_STRIPE_CUSTOMERS_PER_EMAIL,
  MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER,
  pickBestActiveSubscription,
  resolveSubscriptionPlanSlug,
  type CheckSubscriptionStripeClient,
  type CheckSubscriptionStripeSub,
} from "./subscriptionStatusCheck.ts";

const PRICE_PRO_MONTHLY = "price_1TMF1W07RNvknHFcjDqtIPiG";
const PRICE_PRO_MONTHLY_LEGACY_PROMO = "price_1TMF1a07RNvknHFcuZUDzZSb";
const PRICE_PRO_YEARLY = "price_1TMF1W07RNvknHFce9mxczSu";
const PRICE_BUSINESS_MONTHLY = "price_1TMF1X07RNvknHFcCXqavjD7";

function makeSubscription(overrides: {
  id: string;
  status: string;
  customer?: string;
  priceId?: string | null;
  productId?: string | null;
  periodEndSec?: number | null;
  topLevelPeriodEndSec?: number | null;
  cancelAtPeriodEnd?: boolean;
  metadata?: Record<string, string>;
}): CheckSubscriptionStripeSub {
  const priceId = overrides.priceId === undefined ? PRICE_PRO_MONTHLY : overrides.priceId;
  const productId = overrides.productId === undefined ? "prod_pro_live" : overrides.productId;
  return {
    id: overrides.id,
    status: overrides.status,
    customer: overrides.customer ?? "cus_default",
    cancel_at_period_end: overrides.cancelAtPeriodEnd ?? false,
    metadata: overrides.metadata ?? null,
    current_period_end: overrides.topLevelPeriodEndSec ?? null,
    items: {
      data: [
        {
          price: priceId ? { id: priceId, product: productId } : null,
          current_period_start: 1_700_000_000,
          current_period_end:
            overrides.periodEndSec === undefined ? 1_702_592_000 : overrides.periodEndSec,
        },
      ],
    },
  };
}

function makeHistoryClient(
  rows: UserSubscriptionHistoryRow[],
  error: { message: string; code?: string } | null = null,
): UserSubscriptionHistoryClient {
  return {
    from: () => ({
      select: () => ({
        eq: () => Promise.resolve({ data: error ? null : rows, error }),
      }),
    }),
  };
}

interface FakeStripeConfig {
  customerPages?: Array<{
    data: Array<{
      id: string;
      deleted?: boolean;
      metadata?: Record<string, string | null | undefined> | null;
    }>;
    has_more: boolean;
  }>;
  customersById?: Record<
    string,
    {
      id: string;
      deleted?: boolean;
      metadata?: Record<string, string | null | undefined> | null;
    }
  >;
  customerRetrieveErrorsById?: Record<string, unknown>;
  onCustomersList?: (startingAfter?: string) => void;
  subscriptionsByCustomer?: Record<string, CheckSubscriptionStripeSub[]>;
  subscriptionPagesByCustomer?: Record<
    string,
    Array<{ data: CheckSubscriptionStripeSub[]; has_more: boolean }>
  >;
  subscriptionListErrorsByCustomer?: Record<string, unknown>;
  onSubscriptionsList?: (customer?: string, startingAfter?: string) => Promise<void> | void;
  subscriptionsById?: Record<string, CheckSubscriptionStripeSub>;
  subscriptionRetrieveErrorsById?: Record<string, unknown>;
  globalActiveCount?: number;
}

function makeFakeStripe(config: FakeStripeConfig): CheckSubscriptionStripeClient {
  const customerPages = config.customerPages ?? [];
  const hasCustomerRetrieve = Boolean(config.customersById || config.customerRetrieveErrorsById);

  return {
    customers: {
      // deno-lint-ignore require-await
      list: async ({ starting_after }) => {
        config.onCustomersList?.(starting_after);
        if (!starting_after) {
          return customerPages[0] ?? { data: [], has_more: false };
        }
        const prevPageIndex = customerPages.findIndex((page) =>
          page.data.some((customer) => customer.id === starting_after)
        );
        if (prevPageIndex >= 0 && prevPageIndex + 1 < customerPages.length) {
          return customerPages[prevPageIndex + 1];
        }
        return { data: [], has_more: false };
      },
      ...(hasCustomerRetrieve
        ? {
          // deno-lint-ignore require-await
          retrieve: async (id: string) => {
            if (config.customerRetrieveErrorsById?.[id]) {
              throw config.customerRetrieveErrorsById[id];
            }
            const customer = config.customersById?.[id];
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
    },
    subscriptions: {
      list: async ({ customer, status, starting_after }) => {
        if (config.onSubscriptionsList) {
          await config.onSubscriptionsList(customer, starting_after);
        }

        if (!customer && status === "active") {
          const count = config.globalActiveCount ?? 0;
          return {
            data: Array.from({ length: count }, (_, idx) =>
              makeSubscription({ id: `sub_global_${idx}`, status: "active" })
            ),
            has_more: false,
          };
        }

        if (customer && config.subscriptionListErrorsByCustomer?.[customer]) {
          throw config.subscriptionListErrorsByCustomer[customer];
        }

        if (customer && config.subscriptionPagesByCustomer?.[customer]) {
          const pages = config.subscriptionPagesByCustomer[customer];
          if (!starting_after) return pages[0] ?? { data: [], has_more: false };
          const prevIdx = pages.findIndex((page) =>
            page.data.some((sub) => sub.id === starting_after)
          );
          return prevIdx >= 0 && prevIdx + 1 < pages.length
            ? pages[prevIdx + 1]
            : { data: [], has_more: false };
        }

        const all = customer ? (config.subscriptionsByCustomer?.[customer] ?? []) : [];
        const filtered = status === "active"
          ? all.filter((sub) => sub.status === "active")
          : all;
        return { data: filtered, has_more: false };
      },
      // deno-lint-ignore require-await
      retrieve: async (id: string) => {
        if (config.subscriptionRetrieveErrorsById?.[id]) {
          throw config.subscriptionRetrieveErrorsById[id];
        }
        const sub = config.subscriptionsById?.[id];
        if (!sub) {
          throw { statusCode: 404, code: "resource_missing", message: `No such subscription: ${id}` };
        }
        return sub;
      },
    },
  };
}

Deno.test("#573 regression: finds active subscription on 2nd Stripe customer for the same email", async () => {
  resetOfferEligibilityCache();
  const activeSub = makeSubscription({
    id: "sub_second_customer",
    status: "active",
    customer: "cus_second",
    priceId: PRICE_PRO_MONTHLY,
    productId: "prod_pro_123",
    periodEndSec: 1_800_000_000,
    cancelAtPeriodEnd: true,
  });

  const stripe = makeFakeStripe({
    customerPages: [
      {
        data: [
          { id: "cus_first" },
          { id: "cus_second", metadata: { supabase_user_id: "user-1" } },
        ],
        has_more: false,
      },
    ],
    subscriptionsByCustomer: {
      cus_first: [],
      cus_second: [activeSub],
    },
  });

  const result = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe,
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: true,
  });

  assertEquals(result, {
    subscribed: true,
    product_id: "prod_pro_123",
    price_id: PRICE_PRO_MONTHLY,
    plan_slug: "pro",
    subscription_end: new Date(1_800_000_000 * 1000).toISOString(),
    cancel_at_period_end: true,
    first_month_offer_eligible: false,
    promo_remaining_slots: 0,
  });
});

Deno.test("legacy $5/month promo price resolves to pro plan slug", async () => {
  resetOfferEligibilityCache();
  const promoSub = makeSubscription({
    id: "sub_legacy_promo",
    status: "active",
    customer: "cus_legacy_promo",
    priceId: PRICE_PRO_MONTHLY_LEGACY_PROMO,
    productId: "prod_pro_promo",
    periodEndSec: 1_800_000_000,
  });

  assertEquals(resolveSubscriptionPlanSlug(promoSub), "pro");

  const res = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: makeFakeStripe({
      customerPages: [
        { data: [{ id: "cus_legacy_promo", metadata: { supabase_user_id: "user-1" } }], has_more: false },
      ],
      subscriptionsByCustomer: { cus_legacy_promo: [promoSub] },
    }),
    userId: "user-1",
    userEmail: "promo@example.com",
    includeOfferEligibility: false,
  });

  assertEquals(res.subscribed, true);
  assertEquals(res.price_id, PRICE_PRO_MONTHLY_LEGACY_PROMO);
  assertEquals(res.plan_slug, "pro");
});

Deno.test("paginates customers and subscriptions with has_more cursors across pages", async () => {
  resetOfferEligibilityCache();
  const cursors: Array<string | undefined> = [];
  const secondPageSub = makeSubscription({
    id: "sub_page2_active",
    status: "active",
    customer: "cus_page2",
    priceId: PRICE_BUSINESS_MONTHLY,
    productId: "prod_biz_123",
    periodEndSec: 1_850_000_000,
  });

  const stripe = makeFakeStripe({
    customerPages: [
      { data: [{ id: "cus_page1" }], has_more: true },
      { data: [{ id: "cus_page2", metadata: { supabase_user_id: "user-1" } }], has_more: false },
    ],
    onCustomersList: (startingAfter) => cursors.push(startingAfter),
    subscriptionPagesByCustomer: {
      cus_page1: [
        {
          data: [makeSubscription({ id: "sub_old_1", status: "canceled", customer: "cus_page1" })],
          has_more: false,
        },
      ],
      cus_page2: [
        {
          data: [makeSubscription({ id: "sub_old_2", status: "canceled", customer: "cus_page2" })],
          has_more: true,
        },
        {
          data: [secondPageSub],
          has_more: false,
        },
      ],
    },
  });

  const result = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe,
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: false,
  });

  assertEquals(cursors, [undefined, "cus_page1"]);
  assertEquals(result.subscribed, true);
  assertEquals(result.price_id, PRICE_BUSINESS_MONTHLY);
  assertEquals(result.product_id, "prod_biz_123");
});

Deno.test("fails closed with error (not unsubscribed) when customer or subscription cap is hit or DB fails", async () => {
  resetOfferEligibilityCache();

  // Hit customer cap (200 items with has_more still true)
  const makePage = (offset: number) => ({
    data: Array.from({ length: 100 }, (_, i) => ({ id: `cus_${offset + i}` })),
    has_more: true,
  });
  const customerCapStripe = makeFakeStripe({
    customerPages: [makePage(0), makePage(100), makePage(200)],
  });

  await assertRejects(
    () =>
      checkUserSubscriptionStatus({
        supabaseClient: makeHistoryClient([]),
        stripe: customerCapStripe,
        userId: "user-1",
        userEmail: "user@example.com",
        includeOfferEligibility: false,
      }),
    Error,
    `safety cap (${MAX_STRIPE_CUSTOMERS_PER_EMAIL} items)`,
  );

  // has_more=true with empty page must also fail closed
  const emptyHasMoreStripe = makeFakeStripe({
    customerPages: [{ data: [], has_more: true }],
  });
  await assertRejects(
    () =>
      checkUserSubscriptionStatus({
        supabaseClient: makeHistoryClient([]),
        stripe: emptyHasMoreStripe,
        userId: "user-1",
        userEmail: "user@example.com",
        includeOfferEligibility: false,
      }),
    Error,
    "empty page",
  );

  // Hit subscription cap (1000 items with has_more still true)
  const makeSubPage = (offset: number) => ({
    data: Array.from({ length: 500 }, (_, i) =>
      makeSubscription({ id: `sub_${offset + i}`, status: "canceled", customer: "cus_1" })
    ),
    has_more: true,
  });
  const subCapStripe = makeFakeStripe({
    customerPages: [{ data: [{ id: "cus_1" }], has_more: false }],
    subscriptionPagesByCustomer: {
      cus_1: [makeSubPage(0), makeSubPage(500), makeSubPage(1000)],
    },
  });
  await assertRejects(
    () =>
      checkUserSubscriptionStatus({
        supabaseClient: makeHistoryClient([]),
        stripe: subCapStripe,
        userId: "user-1",
        userEmail: "user@example.com",
        includeOfferEligibility: false,
      }),
    Error,
    `safety cap (${MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER} items)`,
  );

  // DB error reading user_subscriptions must fail closed instead of pretending no stored customer
  await assertRejects(
    () =>
      checkUserSubscriptionStatus({
        supabaseClient: makeHistoryClient([], { message: "statement timeout" }),
        stripe: makeFakeStripe({}),
        userId: "user-1",
        userEmail: "user@example.com",
        includeOfferEligibility: false,
      }),
    Error,
    "Failed to load user_subscriptions",
  );
});

Deno.test("combines stored and email-matched customers for global comparison across all tiers including enterprise", async () => {
  resetOfferEligibilityCache();

  // Case 1: Stored customer has active enterprise, email search still runs and compares globally
  let case1EmailSearchCalls = 0;
  const storedActive = makeSubscription({
    id: "sub_stored",
    status: "active",
    customer: "cus_stored",
    priceId: "price_ent_live",
    productId: "prod_stored_ent",
    periodEndSec: 1_750_000_000,
    cancelAtPeriodEnd: true,
    metadata: { plan_slug: "enterprise" },
  });
  const storedFirstStripe = makeFakeStripe({
    onCustomersList: () => {
      case1EmailSearchCalls += 1;
    },
    subscriptionsByCustomer: {
      cus_stored: [storedActive],
    },
  });

  const storedResult = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: "cus_stored", stripe_subscription_id: "sub_stored" },
    ]),
    stripe: storedFirstStripe,
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: true,
  });
  assertEquals(case1EmailSearchCalls, 1);
  assertEquals(storedResult.subscribed, true);
  assertEquals(storedResult.plan_slug, "enterprise");
  assertEquals(storedResult.product_id, "prod_stored_ent");
  assertEquals(storedResult.first_month_offer_eligible, false);

  // Case 1b (F1 / fjin regression): Stored active Enterprise (cancel_at_period_end: true, earlier period end)
  // vs email-matched active Enterprise (cancel_at_period_end: false, later period end) -> email-matched winner wins
  const emailEnterpriseStripe = makeFakeStripe({
    customerPages: [
      {
        data: [
          { id: "cus_stored_ent" },
          { id: "cus_email_ent", metadata: { user_id: "user-1" } },
        ],
        has_more: false,
      },
    ],
    subscriptionsByCustomer: {
      cus_stored_ent: [
        makeSubscription({
          id: "sub_stored_ent_old",
          status: "active",
          customer: "cus_stored_ent",
          priceId: "price_ent_live",
          productId: "prod_stored_ent",
          periodEndSec: 1_750_000_000,
          cancelAtPeriodEnd: true,
          metadata: { plan_slug: "enterprise" },
        }),
      ],
      cus_email_ent: [
        makeSubscription({
          id: "sub_email_ent_newer",
          status: "active",
          customer: "cus_email_ent",
          priceId: "price_ent_live",
          productId: "prod_email_ent",
          periodEndSec: 1_900_000_000,
          cancelAtPeriodEnd: false,
          metadata: { plan_slug: "enterprise" },
        }),
      ],
    },
  });

  const enterpriseWinnerResult = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: "cus_stored_ent", stripe_subscription_id: "sub_stored_ent_old" },
    ]),
    stripe: emailEnterpriseStripe,
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: false,
  });
  assertEquals(enterpriseWinnerResult.subscribed, true);
  assertEquals(enterpriseWinnerResult.plan_slug, "enterprise");
  assertEquals(enterpriseWinnerResult.product_id, "prod_email_ent");
  assertEquals(enterpriseWinnerResult.cancel_at_period_end, false);
  assertEquals(
    enterpriseWinnerResult.subscription_end,
    new Date(1_900_000_000 * 1000).toISOString(),
  );

  // Case 2: Stored customer has only a canceled subscription -> falls back to email search and finds 2nd customer
  let emailSearchCalls = 0;
  const fallbackStripe = makeFakeStripe({
    customerPages: [
      {
        data: [
          { id: "cus_stored" },
          { id: "cus_recheckout", metadata: { supabase_user_id: "user-1" } },
        ],
        has_more: false,
      },
    ],
    onCustomersList: () => {
      emailSearchCalls += 1;
    },
    subscriptionsByCustomer: {
      cus_stored: [makeSubscription({ id: "sub_canceled", status: "canceled", customer: "cus_stored" })],
      cus_recheckout: [
        makeSubscription({
          id: "sub_new_active",
          status: "active",
          customer: "cus_recheckout",
          priceId: PRICE_BUSINESS_MONTHLY,
          productId: "prod_biz",
        }),
      ],
    },
  });

  const fallbackResult = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: "cus_stored", stripe_subscription_id: "sub_canceled" },
    ]),
    stripe: fallbackStripe,
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: false,
  });
  assertEquals(emailSearchCalls, 1);
  assertEquals(fallbackResult.subscribed, true);
  assertEquals(fallbackResult.price_id, PRICE_BUSINESS_MONTHLY);

  // Case 3: Stored customer has past_due Pro while email-matched customer has active Business -> picks active Business
  const pastDueVsActiveStripe = makeFakeStripe({
    customerPages: [
      {
        data: [
          { id: "cus_stored_past_due" },
          { id: "cus_email_biz", metadata: { user_id: "user-1" } },
        ],
        has_more: false,
      },
    ],
    subscriptionsByCustomer: {
      cus_stored_past_due: [
        makeSubscription({
          id: "sub_stored_past_due_pro",
          status: "past_due",
          customer: "cus_stored_past_due",
          priceId: PRICE_PRO_MONTHLY,
          productId: "prod_pro",
        }),
      ],
      cus_email_biz: [
        makeSubscription({
          id: "sub_email_active_biz",
          status: "active",
          customer: "cus_email_biz",
          priceId: PRICE_BUSINESS_MONTHLY,
          productId: "prod_biz",
        }),
      ],
    },
  });

  const precedenceResult = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: "cus_stored_past_due", stripe_subscription_id: "sub_stored_past_due_pro" },
    ]),
    stripe: pastDueVsActiveStripe,
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: false,
  });
  assertEquals(precedenceResult.subscribed, true);
  assertEquals(precedenceResult.plan_slug, "business");
  assertEquals(precedenceResult.price_id, PRICE_BUSINESS_MONTHLY);

  // Case 4: Non-empty storedCustomerSubs still retrieves unseen storedSubscriptionIds
  const unseenStoredSubStripe = makeFakeStripe({
    subscriptionsByCustomer: {
      cus_stored_pro: [
        makeSubscription({
          id: "sub_stored_pro",
          status: "past_due",
          customer: "cus_stored_pro",
          priceId: PRICE_PRO_MONTHLY,
        }),
      ],
    },
    subscriptionsById: {
      sub_unseen_ent: makeSubscription({
        id: "sub_unseen_ent",
        status: "active",
        customer: "cus_newer",
        priceId: "price_ent",
        productId: "prod_ent",
        metadata: { plan_slug: "enterprise" },
      }),
    },
  });

  const unseenRetrievedRes = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: "cus_stored_pro", stripe_subscription_id: "sub_unseen_ent" },
    ]),
    stripe: unseenStoredSubStripe,
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: false,
  });
  assertEquals(unseenRetrievedRes.subscribed, true);
  assertEquals(unseenRetrievedRes.plan_slug, "enterprise");
  assertEquals(unseenRetrievedRes.product_id, "prod_ent");
});

Deno.test("pickBestActiveSubscription follows deterministic precedence: active/trialing -> highest plan -> latest period end", () => {
  const cases: Array<{
    name: string;
    subs: CheckSubscriptionStripeSub[];
    expectedId: string | null;
  }> = [
    {
      name: "active Pro beats past_due Business",
      subs: [
        makeSubscription({
          id: "sub_past_due_biz",
          status: "past_due",
          priceId: PRICE_BUSINESS_MONTHLY,
          periodEndSec: 1_900_000_000,
        }),
        makeSubscription({
          id: "sub_active_pro",
          status: "active",
          priceId: PRICE_PRO_MONTHLY,
          periodEndSec: 1_700_000_000,
        }),
      ],
      expectedId: "sub_active_pro",
    },
    {
      name: "trialing Pro beats unpaid Business",
      subs: [
        makeSubscription({
          id: "sub_unpaid_biz",
          status: "unpaid",
          priceId: PRICE_BUSINESS_MONTHLY,
          periodEndSec: 1_900_000_000,
        }),
        makeSubscription({
          id: "sub_trialing_pro",
          status: "trialing",
          priceId: PRICE_PRO_MONTHLY,
          periodEndSec: 1_700_000_000,
        }),
      ],
      expectedId: "sub_trialing_pro",
    },
    {
      name: "active Business Monthly beats active Pro Yearly despite earlier period end",
      subs: [
        makeSubscription({
          id: "sub_pro_yearly",
          status: "active",
          priceId: PRICE_PRO_YEARLY,
          periodEndSec: 1_900_000_000,
        }),
        makeSubscription({
          id: "sub_biz_monthly",
          status: "active",
          priceId: PRICE_BUSINESS_MONTHLY,
          periodEndSec: 1_750_000_000,
        }),
      ],
      expectedId: "sub_biz_monthly",
    },
    {
      name: "within same status and plan, latest period end wins",
      subs: [
        makeSubscription({
          id: "sub_pro_earlier",
          status: "active",
          priceId: PRICE_PRO_MONTHLY,
          periodEndSec: 1_750_000_000,
        }),
        makeSubscription({
          id: "sub_pro_later",
          status: "active",
          priceId: PRICE_PRO_MONTHLY,
          periodEndSec: 1_850_000_000,
        }),
      ],
      expectedId: "sub_pro_later",
    },
    {
      name: "non-entitling statuses (canceled, incomplete, paused) are ignored",
      subs: [
        makeSubscription({ id: "sub_c", status: "canceled" }),
        makeSubscription({ id: "sub_i", status: "incomplete" }),
        makeSubscription({ id: "sub_p", status: "paused" }),
      ],
      expectedId: null,
    },
  ];

  for (const testCase of cases) {
    const picked = pickBestActiveSubscription(testCase.subs);
    assertEquals(picked?.id ?? null, testCase.expectedId, testCase.name);
  }
});

Deno.test("offer eligibility checks prior subscriptions across ALL paginated and stored customers", async () => {
  resetOfferEligibilityCache();

  // Prior canceled subscription on 2nd customer (page 2) denies first-month offer
  const priorOnSecondCustomerStripe = makeFakeStripe({
    customerPages: [
      { data: [{ id: "cus_1" }], has_more: true },
      { data: [{ id: "cus_2" }], has_more: false },
    ],
    subscriptionsByCustomer: {
      cus_1: [],
      cus_2: [makeSubscription({ id: "sub_prior", status: "canceled", customer: "cus_2" })],
    },
    globalActiveCount: 2,
  });

  const deniedBySecondCustomer = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: priorOnSecondCustomerStripe,
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });
  assertEquals(deniedBySecondCustomer.subscribed, false);
  assertEquals(deniedBySecondCustomer.first_month_offer_eligible, false);
  assertEquals(deniedBySecondCustomer.promo_remaining_slots, 0);

  // Prior canceled subscription on stored customer denies offer even when email customer has none
  const priorOnStoredStripe = makeFakeStripe({
    customerPages: [{ data: [{ id: "cus_email" }], has_more: false }],
    subscriptionsByCustomer: {
      cus_stored_old: [
        makeSubscription({ id: "sub_stored_old", status: "canceled", customer: "cus_stored_old" }),
      ],
      cus_email: [],
    },
    globalActiveCount: 2,
  });

  const deniedByStoredCustomer = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: "cus_stored_old", stripe_subscription_id: null },
    ]),
    stripe: priorOnStoredStripe,
    userId: "user-2",
    userEmail: "user2@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });
  assertEquals(deniedByStoredCustomer.subscribed, false);
  assertEquals(deniedByStoredCustomer.first_month_offer_eligible, false);
  assertEquals(deniedByStoredCustomer.promo_remaining_slots, 0);

  // Truly new user across two empty customers on a single page gets the offer
  const cleanTwoCustomersStripe = makeFakeStripe({
    customerPages: [
      { data: [{ id: "cus_a" }, { id: "cus_b" }], has_more: false },
    ],
    subscriptionsByCustomer: {
      cus_a: [],
      cus_b: [],
    },
    globalActiveCount: 2,
  });

  const eligibleResult = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: cleanTwoCustomersStripe,
    userId: "user-3",
    userEmail: "newuser@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });
  assertEquals(eligibleResult.subscribed, false);
  assertEquals(eligibleResult.first_month_offer_eligible, true);
  assertEquals(eligibleResult.promo_remaining_slots, 98);

  // Unified Part 3 parity (#798): page-1 has_more=true paginates cleanly when total customers <= 200
  const paginatedTwoCustomersStripe = makeFakeStripe({
    customerPages: [
      { data: [{ id: "cus_a" }], has_more: true },
      { data: [{ id: "cus_b" }], has_more: false },
    ],
    subscriptionsByCustomer: {
      cus_a: [],
      cus_b: [],
    },
    globalActiveCount: 2,
  });

  const paginatedBridgeResult = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: paginatedTwoCustomersStripe,
    userId: "user-3-paged",
    userEmail: "newuser-paged@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });
  assertEquals(paginatedBridgeResult.subscribed, false);
  assertEquals(paginatedBridgeResult.first_month_offer_eligible, true);
  assertEquals(paginatedBridgeResult.promo_remaining_slots, 98);
});

Deno.test("masks emails and never passes full email PII into logs", async () => {
  resetOfferEligibilityCache();
  assertEquals(maskEmail("alice@example.com"), "a***@example.com");
  assertEquals(maskEmail("a@example.com"), "****@example.com");
  assertEquals(maskEmail("invalid-email"), "***");

  const logEntries: string[] = [];
  const secretEmail = "sensitive.customer@example.org";
  const stripe = makeFakeStripe({
    customerPages: [
      { data: [{ id: "cus_1", metadata: { supabase_user_id: "user-1" } }], has_more: false },
    ],
    subscriptionsByCustomer: {
      cus_1: [makeSubscription({ id: "sub_1", status: "active", customer: "cus_1" })],
    },
  });

  await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe,
    userId: "user-1",
    userEmail: secretEmail,
    includeOfferEligibility: false,
    logStep: (step, details) => {
      logEntries.push(`${step}:${JSON.stringify(details ?? null)}`);
    },
  });

  const combinedLogs = logEntries.join("\n");
  assertEquals(combinedLogs.includes(secretEmail), false);
  assertStringIncludes(combinedLogs, "Active subscription found");
});

Deno.test("excludes foreign-owned email customers and enforces offer-history parity on retained customers", async () => {
  resetOfferEligibilityCache();
  const queriedCustomers: string[] = [];

  // Part A: Foreign email customers are never queried; clean retained customers remain offer-eligible
  const cleanRetainedStripe = makeFakeStripe({
    customerPages: [
      {
        data: [
          { id: "cus_foreign_supa", metadata: { supabase_user_id: "other-user" } },
          { id: "cus_foreign_uid", metadata: { user_id: "other-user-2" } },
          { id: "cus_owned", metadata: { supabase_user_id: "user-1" } },
          { id: "cus_unowned", metadata: null },
        ],
        has_more: false,
      },
    ],
    onSubscriptionsList: (customer) => {
      if (customer) queriedCustomers.push(customer);
    },
    subscriptionsByCustomer: {
      cus_foreign_supa: [
        makeSubscription({ id: "sub_foreign_active", status: "active", customer: "cus_foreign_supa" }),
      ],
      cus_foreign_uid: [
        makeSubscription({ id: "sub_foreign_canceled", status: "canceled", customer: "cus_foreign_uid" }),
      ],
      cus_stored: [],
      cus_owned: [],
      cus_unowned: [],
    },
    globalActiveCount: 3,
  });

  const cleanResult = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: "cus_stored", stripe_subscription_id: null },
    ]),
    stripe: cleanRetainedStripe,
    userId: "user-1",
    userEmail: "shared@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });

  assertEquals(queriedCustomers.includes("cus_foreign_supa"), false);
  assertEquals(queriedCustomers.includes("cus_foreign_uid"), false);
  // #589 Part 3: unified foreign-customer exclusion matches stripe-checkout, so clean retained
  // customers remain offer-eligible without inspecting foreign customers' subscriptions.
  assertEquals(cleanResult, {
    subscribed: false,
    product_id: null,
    price_id: null,
    plan_slug: null,
    subscription_end: null,
    cancel_at_period_end: false,
    first_month_offer_eligible: true,
    promo_remaining_slots: 97,
  });

  // Part B: A retained customer with a foreign-tagged or canceled raw subscription never entitles user-1,
  // but still counts as prior Stripe history for offer eligibility (matching checkout).
  const rawHistoryStripe = makeFakeStripe({
    customerPages: [
      {
        data: [{ id: "cus_owned", metadata: { supabase_user_id: "user-1" } }],
        has_more: false,
      },
    ],
    subscriptionsByCustomer: {
      cus_owned: [
        makeSubscription({
          id: "sub_owned_foreign_meta",
          status: "canceled",
          customer: "cus_owned",
          metadata: { user_id: "other-user" },
        }),
      ],
    },
    globalActiveCount: 3,
  });

  const parityResult = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: rawHistoryStripe,
    userId: "user-1",
    userEmail: "shared@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });
  assertEquals(parityResult, {
    subscribed: false,
    product_id: null,
    price_id: null,
    plan_slug: null,
    subscription_end: null,
    cancel_at_period_end: false,
    first_month_offer_eligible: false,
    promo_remaining_slots: 0,
  });
});

Deno.test("skips 404 stored customer without re-querying and falls back to stored stripe_subscription_id", async () => {
  resetOfferEligibilityCache();
  const queriedCustomers: string[] = [];
  const logs: string[] = [];

  // Case 1: Stored customer 404s, stored subscription retrieve finds active owned sub
  const retrieveFallbackStripe = makeFakeStripe({
    onSubscriptionsList: (customer) => {
      if (customer) queriedCustomers.push(customer);
    },
    subscriptionListErrorsByCustomer: {
      cus_deleted: { statusCode: 404, code: "resource_missing", message: "No such customer" },
    },
    subscriptionsById: {
      sub_stored_live: makeSubscription({
        id: "sub_stored_live",
        status: "active",
        customer: "cus_new_live",
        priceId: "price_ent_live",
        productId: "prod_ent_live",
        metadata: { user_id: "user-1", plan_slug: "enterprise" },
      }),
    },
  });

  const retrievedRes = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: "cus_deleted", stripe_subscription_id: "sub_stored_live" },
    ]),
    stripe: retrieveFallbackStripe,
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: false,
    logStep: (step) => logs.push(step),
  });
  assertEquals(retrievedRes.subscribed, true);
  assertEquals(retrievedRes.plan_slug, "enterprise");
  assertEquals(retrievedRes.product_id, "prod_ent_live");
  assertEquals(logs.includes("Stored Stripe customer not found, skipping"), true);

  // Case 2: Stored customer & stored sub both 404 (with no stripe_subscription_id on offer row):
  // deleted customer is omitted from allCustomerIds and not re-queried in email loop or offer check
  queriedCustomers.length = 0;
  const offerAfter404Stripe = makeFakeStripe({
    customerPages: [{ data: [{ id: "cus_deleted" }, { id: "cus_clean" }], has_more: false }],
    onSubscriptionsList: (customer) => {
      if (customer) queriedCustomers.push(customer);
    },
    subscriptionListErrorsByCustomer: {
      cus_deleted: { statusCode: 404, code: "resource_missing" },
    },
    subscriptionsByCustomer: {
      cus_clean: [],
    },
    globalActiveCount: 5,
  });

  const offerRes = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: "cus_deleted", stripe_subscription_id: null },
    ]),
    stripe: offerAfter404Stripe,
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });
  assertEquals(queriedCustomers, ["cus_deleted", "cus_clean"]);
  assertEquals(offerRes.subscribed, false);
  assertEquals(offerRes.first_month_offer_eligible, true);
  assertEquals(offerRes.promo_remaining_slots, 95);

  // Case 3: Foreign-owned stored subscription is skipped on retrieve, and non-404 customer error rethrows
  const foreignSubStripe = makeFakeStripe({
    subscriptionListErrorsByCustomer: {
      cus_deleted: { statusCode: 404, code: "resource_missing" },
    },
    subscriptionsById: {
      sub_foreign: makeSubscription({
        id: "sub_foreign",
        status: "active",
        metadata: { supabase_user_id: "someone-else" },
      }),
    },
  });
  const foreignRes = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: "cus_deleted", stripe_subscription_id: "sub_foreign" },
    ]),
    stripe: foreignSubStripe,
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: false,
  });
  assertEquals(foreignRes.subscribed, false);

  const serverErrStripe = makeFakeStripe({
    subscriptionListErrorsByCustomer: {
      cus_broken: { statusCode: 500, message: "Stripe internal error" },
    },
  });
  await assertRejects(
    () =>
      checkUserSubscriptionStatus({
        supabaseClient: makeHistoryClient([
          { stripe_customer_id: "cus_broken", stripe_subscription_id: null },
        ]),
        stripe: serverErrStripe,
        userId: "user-1",
        userEmail: "user@example.com",
        includeOfferEligibility: false,
      }),
  );
});

Deno.test("resolves plan_slug from canonical priceToPlanSlug catalog before static map and metadata", async () => {
  resetOfferEligibilityCache();
  const customPriceId = "price_dynamic_enterprise_2027";
  const dynamicSub = makeSubscription({
    id: "sub_dynamic",
    status: "active",
    customer: "cus_1",
    priceId: customPriceId,
    productId: "prod_ent",
    metadata: { plan_slug: "pro" },
  });
  const staticBizSub = makeSubscription({
    id: "sub_static_biz",
    status: "active",
    customer: "cus_1",
    priceId: PRICE_BUSINESS_MONTHLY,
    periodEndSec: 1_900_000_000,
  });

  const catalog = { [customPriceId]: "enterprise" };
  assertEquals(resolveSubscriptionPlanSlug(dynamicSub, catalog), "enterprise");
  assertEquals(
    resolveSubscriptionPlanSlug(
      makeSubscription({
        id: "sub_bad_meta",
        status: "active",
        priceId: "price_unknown",
        metadata: { plan_slug: "not_a_real_plan" },
      }),
    ),
    null,
  );

  // Catalog enterprise outranks static Business subscription
  const picked = pickBestActiveSubscription([staticBizSub, dynamicSub], catalog);
  assertEquals(picked?.id, "sub_dynamic");

  const res = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: makeFakeStripe({
      customerPages: [
        { data: [{ id: "cus_1", metadata: { supabase_user_id: "user-1" } }], has_more: false },
      ],
      subscriptionsByCustomer: { cus_1: [staticBizSub, dynamicSub] },
    }),
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: false,
    priceToPlanSlug: catalog,
  });
  assertEquals(res.plan_slug, "enterprise");
  assertEquals(res.price_id, customPriceId);
});

Deno.test("processes email-matched customers in bounded batches of 5 and fails closed on request budget timeout", async () => {
  resetOfferEligibilityCache();
  const customerIds = Array.from({ length: 12 }, (_, i) => `cus_batch_${i}`);
  let inFlight = 0;
  let maxInFlight = 0;

  const batchedStripe = makeFakeStripe({
    customerPages: [
      {
        data: customerIds.map((id) => ({ id, metadata: { supabase_user_id: "user-1" } })),
        has_more: false,
      },
    ],
    onSubscriptionsList: async (customer) => {
      if (!customer) return;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
    },
    subscriptionsByCustomer: Object.fromEntries(
      customerIds.map((id) => [
        id,
        id === "cus_batch_11"
          ? [makeSubscription({ id: "sub_last", status: "active", customer: id })]
          : [],
      ]),
    ),
  });

  const res = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: batchedStripe,
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: false,
  });
  assertEquals(res.subscribed, true);
  assertEquals(maxInFlight, CUSTOMER_SUBSCRIPTION_CONCURRENCY);

  // Request-wide deadline exceeded between batches fails closed with timeout error
  let fakeClockMs = 1_000;
  let batchesStarted = 0;
  const timeoutStripe = makeFakeStripe({
    customerPages: [{ data: customerIds.map((id) => ({ id })), has_more: false }],
    onSubscriptionsList: (customer) => {
      if (customer) {
        batchesStarted += 1;
        if (batchesStarted === 5) {
          fakeClockMs += 10_000;
        }
      }
    },
  });

  await assertRejects(
    () =>
      checkUserSubscriptionStatus({
        supabaseClient: makeHistoryClient([]),
        stripe: timeoutStripe,
        userId: "user-1",
        userEmail: "user@example.com",
        includeOfferEligibility: false,
        requestBudgetMs: 10_000,
        getNowMs: () => fakeClockMs,
      }),
    Error,
    "timeout",
  );
  assertEquals(batchesStarted, 5);
});

Deno.test("preserves stripe.subscriptions receiver on retrieve and enforces deadline after final page and offer lookup", async () => {
  resetOfferEligibilityCache();

  // 1) Receiver preservation regression test (F1)
  const receiverStripe = makeFakeStripe({
    subscriptionListErrorsByCustomer: {
      cus_gone: { statusCode: 404, code: "resource_missing" },
    },
  });
  const subscriptionsResource = receiverStripe.subscriptions;
  const expectedSub = makeSubscription({
    id: "sub_receiver_ok",
    status: "active",
    customer: "cus_live",
    priceId: PRICE_BUSINESS_MONTHLY,
    productId: "prod_receiver",
  });
  subscriptionsResource.retrieve = async function (this: unknown, id: string) {
    if (this !== subscriptionsResource) {
      throw new TypeError("Detached Stripe subscriptions.retrieve lost `this` receiver");
    }
    if (id === "sub_receiver_ok") return expectedSub;
    throw { statusCode: 404, code: "resource_missing" };
  };

  const receiverRes = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: "cus_gone", stripe_subscription_id: "sub_receiver_ok" },
    ]),
    stripe: receiverStripe,
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: false,
  });
  assertEquals(receiverRes.subscribed, true);
  assertEquals(receiverRes.product_id, "prod_receiver");

  // 2) Clock crossing 10,000ms during the FINAL subscription page fails closed with timeout (F5)
  let finalPageClockMs = 1_000;
  const finalPageTimeoutStripe = makeFakeStripe({
    customerPages: [{ data: [{ id: "cus_final" }], has_more: false }],
    onSubscriptionsList: (customer) => {
      if (customer === "cus_final") {
        finalPageClockMs += 10_000;
      }
    },
    subscriptionsByCustomer: {
      cus_final: [makeSubscription({ id: "sub_final", status: "active", customer: "cus_final" })],
    },
  });

  await assertRejects(
    () =>
      checkUserSubscriptionStatus({
        supabaseClient: makeHistoryClient([]),
        stripe: finalPageTimeoutStripe,
        userId: "user-1",
        userEmail: "user@example.com",
        includeOfferEligibility: false,
        requestBudgetMs: 10_000,
        getNowMs: () => finalPageClockMs,
      }),
    Error,
    "timeout",
  );

  // 3) Clock crossing 10,000ms during offer lookup fails closed with timeout (F5)
  resetOfferEligibilityCache();
  let offerClockMs = 1_000;
  const offerTimeoutStripe = makeFakeStripe({
    customerPages: [{ data: [{ id: "cus_clean" }], has_more: false }],
    onSubscriptionsList: (customer) => {
      if (!customer) {
        offerClockMs += 10_000;
      }
    },
    subscriptionsByCustomer: {
      cus_clean: [],
    },
    globalActiveCount: 2,
  });

  await assertRejects(
    () =>
      checkUserSubscriptionStatus({
        supabaseClient: makeHistoryClient([]),
        stripe: offerTimeoutStripe,
        userId: "user-1",
        userEmail: "user@example.com",
        includeOfferEligibility: true,
        requestBudgetMs: 10_000,
        getNowMs: () => offerClockMs,
      }),
    Error,
    "timeout",
  );
});

Deno.test("rejects stored DB customer with foreign metadata.user_id and skips deleted stored customers via retrieve", async () => {
  resetOfferEligibilityCache();
  const queriedCustomers: string[] = [];

  const stripe = makeFakeStripe({
    customerPages: [
      {
        data: [
          { id: "cus_email_foreign", metadata: { user_id: "other-user" } },
          { id: "cus_own_clean", metadata: { supabase_user_id: "user-1" } },
        ],
        has_more: false,
      },
    ],
    customersById: {
      cus_db_foreign: { id: "cus_db_foreign", metadata: { user_id: "other-user" } },
      cus_db_deleted_flag: { id: "cus_db_deleted_flag", deleted: true },
    },
    onSubscriptionsList: (customer) => {
      if (customer) queriedCustomers.push(customer);
    },
    subscriptionsByCustomer: {
      // Untagged active subscription on a foreign-owned stored DB customer must NEVER leak or deny offer
      cus_db_foreign: [
        makeSubscription({
          id: "sub_untagged_on_foreign_cus",
          status: "active",
          customer: "cus_db_foreign",
          metadata: {},
        }),
      ],
      cus_email_foreign: [
        makeSubscription({
          id: "sub_untagged_on_email_foreign",
          status: "active",
          customer: "cus_email_foreign",
          metadata: {},
        }),
      ],
      cus_own_clean: [],
    },
    globalActiveCount: 4,
  });

  const result = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: "cus_db_foreign", stripe_subscription_id: null },
      { stripe_customer_id: "cus_email_foreign", stripe_subscription_id: null },
      { stripe_customer_id: "cus_db_deleted_flag", stripe_subscription_id: null },
      { stripe_customer_id: "cus_db_404", stripe_subscription_id: null },
    ]),
    stripe,
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });

  assertEquals(queriedCustomers, ["cus_own_clean"]);
  // #589 Part 3: unified foreign-customer exclusion matches stripe-checkout, so clean retained
  // customers remain offer-eligible without inspecting foreign or deleted customers.
  assertEquals(result, {
    subscribed: false,
    product_id: null,
    price_id: null,
    plan_slug: null,
    subscription_end: null,
    cancel_at_period_end: false,
    first_month_offer_eligible: true,
    promo_remaining_slots: 96,
  });
});

Deno.test("geyA regression: unrecognized DB catalog slug falls back to static PRICE_TO_PLAN_SLUG and metadata", async () => {
  resetOfferEligibilityCache();

  const bizSub = makeSubscription({
    id: "sub_biz_unrecognized_catalog",
    status: "active",
    customer: "cus_1",
    priceId: PRICE_BUSINESS_MONTHLY,
    productId: "prod_biz",
    periodEndSec: 1_800_000_000,
  });
  const proSub = makeSubscription({
    id: "sub_pro_later",
    status: "active",
    customer: "cus_1",
    priceId: PRICE_PRO_MONTHLY,
    productId: "prod_pro",
    periodEndSec: 1_900_000_000,
  });
  const unmappedWithMeta = makeSubscription({
    id: "sub_unmapped_with_meta",
    status: "active",
    customer: "cus_1",
    priceId: "price_custom_unknown",
    metadata: { plan_slug: "enterprise" },
  });

  const bogusCatalog = {
    [PRICE_BUSINESS_MONTHLY]: "bogus_tier",
    price_custom_unknown: "legacy_unknown_slug",
  };

  // Must ignore unrecognized catalog slug and resolve to static PRICE_TO_PLAN_SLUG ("business")
  assertEquals(resolveSubscriptionPlanSlug(bizSub, bogusCatalog), "business");
  // When price is not in static map either, unrecognized catalog slug falls back to recognized metadata
  assertEquals(resolveSubscriptionPlanSlug(unmappedWithMeta, bogusCatalog), "enterprise");
  // Tier ranking uses resolved "business" (rank 3 > "pro" rank 2) instead of 0
  assertEquals(
    pickBestActiveSubscription([proSub, bizSub], bogusCatalog)?.id,
    "sub_biz_unrecognized_catalog",
  );

  const res = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: makeFakeStripe({
      customerPages: [
        { data: [{ id: "cus_1", metadata: { supabase_user_id: "user-1" } }], has_more: false },
      ],
      subscriptionsByCustomer: { cus_1: [proSub, bizSub] },
    }),
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: false,
    priceToPlanSlug: bogusCatalog,
  });
  assertEquals(res.plan_slug, "business");
  assertEquals(res.price_id, PRICE_BUSINESS_MONTHLY);
});

Deno.test("geyD regression: fails closed on later-page resource_missing during stored customer subscription pagination", async () => {
  resetOfferEligibilityCache();

  const stripe: CheckSubscriptionStripeClient = {
    customers: {
      // deno-lint-ignore require-await
      list: async () => ({ data: [], has_more: false }),
      // deno-lint-ignore require-await
      retrieve: async (id) => ({ id, metadata: { user_id: "user-1" } }),
    },
    subscriptions: {
      // deno-lint-ignore require-await
      list: async ({ starting_after }) => {
        if (!starting_after) {
          return {
            data: [
              makeSubscription({
                id: "sub_page1_canceled",
                status: "canceled",
                customer: "cus_stored_paged",
              }),
            ],
            has_more: true,
          };
        }
        throw {
          statusCode: 404,
          code: "resource_missing",
          message: `No such subscription: ${starting_after}`,
        };
      },
    },
  };

  await assertRejects(
    () =>
      checkUserSubscriptionStatus({
        supabaseClient: makeHistoryClient([
          { stripe_customer_id: "cus_stored_paged", stripe_subscription_id: null },
        ]),
        stripe,
        userId: "user-1",
        userEmail: "user@example.com",
        includeOfferEligibility: true,
      }),
  );

  // Page-1 resource_missing when customers.retrieve confirms customer exists also fails closed
  const page1False404Stripe: CheckSubscriptionStripeClient = {
    customers: {
      // deno-lint-ignore require-await
      list: async () => ({ data: [], has_more: false }),
      // deno-lint-ignore require-await
      retrieve: async (id) => ({ id, deleted: false, metadata: { user_id: "user-1" } }),
    },
    subscriptions: {
      // deno-lint-ignore require-await
      list: async () => {
        throw { statusCode: 404, code: "resource_missing", message: "Unexpected 404" };
      },
    },
  };

  await assertRejects(
    () =>
      checkUserSubscriptionStatus({
        supabaseClient: makeHistoryClient([
          { stripe_customer_id: "cus_stored_exists", stripe_subscription_id: null },
        ]),
        stripe: page1False404Stripe,
        userId: "user-1",
        userEmail: "user@example.com",
        includeOfferEligibility: false,
      }),
  );
});

Deno.test("gexz & gex1 regression: requires trusted ownership link for email matches and validates unseen fallback sub customer ownership", async () => {
  resetOfferEligibilityCache();

  // 1) Untagged email-only customer + untagged active subscription (no DB link) must NOT grant entitlement
  const untaggedEmailOnly = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: makeFakeStripe({
      customerPages: [{ data: [{ id: "cus_untagged_legacy", metadata: null }], has_more: false }],
      subscriptionsByCustomer: {
        cus_untagged_legacy: [
          makeSubscription({
            id: "sub_untagged_legacy",
            status: "active",
            customer: "cus_untagged_legacy",
            metadata: {},
          }),
        ],
      },
      globalActiveCount: 5,
    }),
    userId: "user-1",
    userEmail: "recycled@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });
  assertEquals(untaggedEmailOnly.subscribed, false);
  assertEquals(untaggedEmailOnly.first_month_offer_eligible, false);

  // 2) Untagged email-only customer WITH subscription metadata.user_id matching caller DOES grant entitlement
  const subTaggedRes = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: makeFakeStripe({
      customerPages: [{ data: [{ id: "cus_untagged_cus", metadata: null }], has_more: false }],
      subscriptionsByCustomer: {
        cus_untagged_cus: [
          makeSubscription({
            id: "sub_owned_by_meta",
            status: "active",
            customer: "cus_untagged_cus",
            metadata: { user_id: "user-1" },
          }),
        ],
      },
    }),
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: false,
  });
  assertEquals(subTaggedRes.subscribed, true);

  // 3) DB-linked stripe_customer_id + untagged customer + untagged subscription grants entitlement
  const dbLinkedRes = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: "cus_db_untagged", stripe_subscription_id: null },
    ]),
    stripe: makeFakeStripe({
      customerPages: [{ data: [{ id: "cus_db_untagged", metadata: null }], has_more: false }],
      subscriptionsByCustomer: {
        cus_db_untagged: [
          makeSubscription({
            id: "sub_untagged_on_db",
            status: "active",
            customer: "cus_db_untagged",
            metadata: {},
          }),
        ],
      },
    }),
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: false,
  });
  assertEquals(dbLinkedRes.subscribed, true);

  // 4) Unseen stored stripe_subscription_id whose customer is foreign-owned on retrieve is excluded
  const foreignSubCusRes = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: null, stripe_subscription_id: "sub_unseen_foreign_cus" },
    ]),
    stripe: makeFakeStripe({
      subscriptionsById: {
        sub_unseen_foreign_cus: makeSubscription({
          id: "sub_unseen_foreign_cus",
          status: "active",
          customer: "cus_foreign_unseen",
          metadata: {},
        }),
      },
      customersById: {
        cus_foreign_unseen: {
          id: "cus_foreign_unseen",
          metadata: { supabase_user_id: "other-user" },
        },
      },
    }),
    userId: "user-1",
    userEmail: "user@example.com",
    includeOfferEligibility: false,
  });
  assertEquals(foreignSubCusRes.subscribed, false);
});

Deno.test("PR #797 Round 2: unified Part 3 parity skips foreign customer and paginates 101 customers", async () => {
  resetOfferEligibilityCache();
  const queriedCustomers: string[] = [];

  // 1) Foreign-owned customer alongside user's unsubscribed customer -> eligible and no read for foreign customer
  const foreignAlongsideOwnStripe = makeFakeStripe({
    customerPages: [
      {
        data: [
          { id: "cus_foreign_only", metadata: { supabase_user_id: "other-user" } },
          { id: "cus_user_empty", metadata: { supabase_user_id: "user-1" } },
        ],
        has_more: false,
      },
    ],
    onSubscriptionsList: (customer) => {
      if (customer) queriedCustomers.push(customer);
    },
    subscriptionsByCustomer: {
      cus_foreign_only: [
        makeSubscription({ id: "sub_foreign", status: "active", customer: "cus_foreign_only" }),
      ],
      cus_user_empty: [],
    },
    globalActiveCount: 2,
  });

  const foreignBridgeResult = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: foreignAlongsideOwnStripe,
    userId: "user-1",
    userEmail: "shared@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });
  assertEquals(queriedCustomers, ["cus_user_empty"]);
  assertEquals(foreignBridgeResult.subscribed, false);
  assertEquals(foreignBridgeResult.first_month_offer_eligible, true);
  assertEquals(foreignBridgeResult.promo_remaining_slots, 98);

  // 2) 101 unsubscribed email-matched Stripe customers -> eligible with unified Part 3 parity
  const page1Customers = Array.from({ length: 100 }, (_, i) => ({
    id: `cus_101_${i}`,
    metadata: { supabase_user_id: "user-1" },
  }));
  const page2Customers = [
    { id: "cus_101_100", metadata: { supabase_user_id: "user-1" } },
  ];
  const hundredOneStripe = makeFakeStripe({
    customerPages: [
      { data: page1Customers, has_more: true },
      { data: page2Customers, has_more: false },
    ],
    subscriptionsByCustomer: {},
    globalActiveCount: 2,
  });

  const hundredOneResult = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: hundredOneStripe,
    userId: "user-1",
    userEmail: "many@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });
  assertEquals(hundredOneResult.subscribed, false);
  assertEquals(hundredOneResult.first_month_offer_eligible, true);
  assertEquals(hundredOneResult.promo_remaining_slots, 98);
});

Deno.test("PR #797 Round 2: preserves user_subscriptions error.code for safe timeout diagnostics", async () => {
  resetOfferEligibilityCache();

  const err = await assertRejects(
    () =>
      checkUserSubscriptionStatus({
        supabaseClient: makeHistoryClient([], { message: "boom", code: "57014" }),
        stripe: makeFakeStripe({}),
        userId: "user-1",
        userEmail: "user@example.com",
        includeOfferEligibility: false,
      }),
    Error,
    "Failed to load user_subscriptions: boom",
  ) as Error & { code?: string };

  assertEquals(err.code, "57014");
  assertEquals(buildSafeErrorDiagnostics(err), {
    code: "57014",
    name: "Error",
    timedOut: true,
  });
});

Deno.test("PR #797 Round 3 (Astra P1-2): skips foreign DB row sub_b retrieve while still retrieving missing own sub_a", async () => {
  resetOfferEligibilityCache();
  const listedCustomers: string[] = [];
  const retrievedSubIds: string[] = [];

  const stripe = makeFakeStripe({
    customerPages: [
      {
        data: [
          { id: "cus_b", metadata: { user_id: "b" } },
          { id: "cus_own", metadata: { user_id: "a" } },
        ],
        has_more: false,
      },
    ],
    onSubscriptionsList: (customer) => {
      if (customer) listedCustomers.push(customer);
    },
    subscriptionsByCustomer: {
      cus_b: [
        makeSubscription({ id: "sub_b", status: "active", customer: "cus_b", metadata: { user_id: "b" } }),
      ],
      cus_own: [],
    },
    globalActiveCount: 2,
  });

  stripe.subscriptions.retrieve = async (id: string) => {
    retrievedSubIds.push(id);
    throw { statusCode: 404, code: "resource_missing", message: `No such subscription: ${id}` };
  };

  const result = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: "cus_b", stripe_subscription_id: "sub_b" },
      { stripe_customer_id: "cus_missing", stripe_subscription_id: "sub_a" },
    ]),
    stripe,
    userId: "a",
    userEmail: "shared@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });

  assertEquals(listedCustomers.includes("cus_b"), false);
  assertEquals(retrievedSubIds.includes("sub_b"), false);
  assertEquals(retrievedSubIds.includes("sub_a"), true);
  assertEquals(result.subscribed, false);
  assertEquals(result.first_month_offer_eligible, false);
  assertEquals(result.promo_remaining_slots, 0);
});

Deno.test("PR #797 Round 3 / #589 Part 3: paginates short page1 has_more, fails closed on 100+0 page2, and skips deleted email customer", async () => {
  resetOfferEligibilityCache();

  // 1) Short page-1 has_more: true (total <= 100) paginates completely and stays eligible
  const shortPage1Stripe = makeFakeStripe({
    customerPages: [
      { data: [{ id: "cus_short_1", metadata: { user_id: "user-1" } }], has_more: true },
      { data: [{ id: "cus_short_2", metadata: { user_id: "user-1" } }], has_more: false },
    ],
    subscriptionsByCustomer: {
      cus_short_1: [],
      cus_short_2: [],
    },
    globalActiveCount: 2,
  });
  const shortPage1Res = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: shortPage1Stripe,
    userId: "user-1",
    userEmail: "short@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });
  assertEquals(shortPage1Res.first_month_offer_eligible, true);
  assertEquals(shortPage1Res.promo_remaining_slots, 98);

  // 2) Page-1 = 100 with has_more: true, page-2 = [] with has_more: false is complete and eligible;
  //    page-2 = [] with has_more: true fails closed by rejecting.
  const hundredCustomers = Array.from({ length: 100 }, (_, i) => ({
    id: `cus_100_${i}`,
    metadata: { user_id: "user-2" },
  }));
  const hundredThenEmptyTerminalStripe = makeFakeStripe({
    customerPages: [
      { data: hundredCustomers, has_more: true },
      { data: [], has_more: false },
    ],
    subscriptionsByCustomer: {},
    globalActiveCount: 2,
  });
  const hundredThenEmptyRes = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: hundredThenEmptyTerminalStripe,
    userId: "user-2",
    userEmail: "hundred@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });
  assertEquals(hundredThenEmptyRes.first_month_offer_eligible, true);
  assertEquals(hundredThenEmptyRes.promo_remaining_slots, 98);

  const hundredThenEmptyHasMoreStripe = makeFakeStripe({
    customerPages: [
      { data: hundredCustomers, has_more: true },
      { data: [], has_more: true },
    ],
    subscriptionsByCustomer: {},
    globalActiveCount: 2,
  });
  await assertRejects(
    () =>
      checkUserSubscriptionStatus({
        supabaseClient: makeHistoryClient([]),
        stripe: hundredThenEmptyHasMoreStripe,
        userId: "user-2",
        userEmail: "hundred-incomplete@example.com",
        includeOfferEligibility: true,
        nowMs: 1_000,
      }),
    Error,
    "has_more=true with an empty page",
  );

  // 3) deleted: true email customer is skipped (0 subscriptions.list calls) and clean live customer stays eligible
  const listedForDeleted: string[] = [];
  const deletedEmailStripe = makeFakeStripe({
    customerPages: [
      {
        data: [
          { id: "cus_deleted_email", deleted: true },
          { id: "cus_live_empty", metadata: { user_id: "user-3" } },
        ],
        has_more: false,
      },
    ],
    onSubscriptionsList: (customer) => {
      if (customer) listedForDeleted.push(customer);
    },
    subscriptionsByCustomer: {
      cus_deleted_email: [
        makeSubscription({ id: "sub_on_deleted", status: "canceled", customer: "cus_deleted_email" }),
      ],
      cus_live_empty: [],
    },
    globalActiveCount: 2,
  });
  const deletedEmailRes = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: deletedEmailStripe,
    userId: "user-3",
    userEmail: "deleted@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });
  assertEquals(listedForDeleted.includes("cus_deleted_email"), false);
  assertEquals(deletedEmailRes.first_month_offer_eligible, true);
  assertEquals(deletedEmailRes.promo_remaining_slots, 98);
});

Deno.test("#589 Part 3 (Unified Parity): checkUserSubscriptionStatus matches handleCheckoutRequest across all eligibility and isolation cases", async () => {
  const parityCases: Array<{
    name: string;
    userEmail?: string;
    dbRows: UserSubscriptionHistoryRow[];
    customerPages?: Array<{
      data: Array<{ id: string; deleted?: boolean; metadata?: Record<string, string> | null }>;
      has_more: boolean;
    }>;
    customersByEmail?: Record<
      string,
      Array<{ id: string; deleted?: boolean; metadata?: Record<string, string> | null }>
    >;
    subscriptionsByCustomer: Record<string, CheckSubscriptionStripeSub[]>;
    subscriptionsById?: Record<string, CheckSubscriptionStripeSub>;
    expectedEligible: boolean;
    expectedCheckoutThrows?: string;
    forbiddenListedCustomers?: string[];
    forbiddenRetrievedSubs?: string[];
    expectedCustomerListEmails?: string[];
  }> = [
    {
      name: "truly new user",
      dbRows: [],
      customerPages: [{ data: [], has_more: false }],
      subscriptionsByCustomer: {},
      expectedEligible: true,
    },
    {
      name: "duplicate active sub on older customer",
      dbRows: [],
      customerPages: [
        { data: [{ id: "cus_new_empty", metadata: { user_id: "a" } }], has_more: true },
        { data: [{ id: "cus_old_active", metadata: { user_id: "a" } }], has_more: false },
      ],
      subscriptionsByCustomer: {
        cus_new_empty: [],
        cus_old_active: [
          makeSubscription({ id: "sub_old_active", status: "active", customer: "cus_old_active", metadata: { user_id: "a" } }),
        ],
      },
      expectedEligible: false,
      expectedCheckoutThrows: "already have an active subscription",
    },
    {
      name: "foreign cus_b + DB row sub_b (0 foreign list/retrieve in both)",
      dbRows: [{ stripe_customer_id: "cus_b", stripe_subscription_id: "sub_b" }],
      customerPages: [
        {
          data: [
            { id: "cus_b", metadata: { user_id: "b" } },
            { id: "cus_own", metadata: { user_id: "a" } },
          ],
          has_more: false,
        },
      ],
      subscriptionsByCustomer: {
        cus_b: [
          makeSubscription({ id: "sub_b", status: "canceled", customer: "cus_b", metadata: { user_id: "b" } }),
        ],
        cus_own: [],
      },
      subscriptionsById: {
        sub_b: makeSubscription({ id: "sub_b", status: "canceled", customer: "cus_b", metadata: { user_id: "b" } }),
      },
      expectedEligible: false,
      forbiddenListedCustomers: ["cus_b"],
      forbiddenRetrievedSubs: ["sub_b"],
    },
    {
      name: "foreign cus_b without DB row sub_b (0 foreign list in both)",
      dbRows: [],
      customerPages: [
        {
          data: [
            { id: "cus_b", metadata: { user_id: "b" } },
            { id: "cus_own", metadata: { user_id: "a" } },
          ],
          has_more: false,
        },
      ],
      subscriptionsByCustomer: {
        cus_b: [
          makeSubscription({ id: "sub_b", status: "active", customer: "cus_b", metadata: { user_id: "b" } }),
        ],
        cus_own: [],
      },
      expectedEligible: true,
      forbiddenListedCustomers: ["cus_b"],
    },
    {
      name: "whitespace-only stripe_subscription_id",
      dbRows: [{ stripe_customer_id: "cus_own", stripe_subscription_id: "   " }],
      customerPages: [{ data: [{ id: "cus_own", metadata: { user_id: "a" } }], has_more: false }],
      subscriptionsByCustomer: { cus_own: [] },
      expectedEligible: true,
    },
    {
      name: "deleted email customer (0 deleted list in both)",
      dbRows: [],
      customerPages: [
        {
          data: [
            { id: "cus_deleted", deleted: true },
            { id: "cus_own", metadata: { user_id: "a" } },
          ],
          has_more: false,
        },
      ],
      subscriptionsByCustomer: {
        cus_deleted: [
          makeSubscription({ id: "sub_deleted_prior", status: "canceled", customer: "cus_deleted" }),
        ],
        cus_own: [],
      },
      expectedEligible: true,
      forbiddenListedCustomers: ["cus_deleted"],
    },
    {
      name: "short page-1 has_more=true",
      dbRows: [],
      customerPages: [
        { data: [{ id: "cus_own", metadata: { user_id: "a" } }], has_more: true },
        { data: [{ id: "cus_page2", metadata: { user_id: "a" } }], has_more: false },
      ],
      subscriptionsByCustomer: { cus_own: [], cus_page2: [] },
      expectedEligible: true,
    },
    {
      name: "101 unsubscribed email-matched customers",
      dbRows: [],
      customerPages: [
        {
          data: Array.from({ length: 100 }, (_, i) => ({
            id: `cus_parity_101_${i}`,
            metadata: { user_id: "a" },
          })),
          has_more: true,
        },
        {
          data: [{ id: "cus_parity_101_100", metadata: { user_id: "a" } }],
          has_more: false,
        },
      ],
      subscriptionsByCustomer: {},
      expectedEligible: true,
    },
    {
      name: "profiles.email !== claims.email (old profile prior sub ignored, only verified new email queried)",
      userEmail: "new@example.com",
      dbRows: [],
      customersByEmail: {
        "old@example.com": [{ id: "cus_old_profile", metadata: { user_id: "a" } }],
        "new@example.com": [],
      },
      subscriptionsByCustomer: {
        cus_old_profile: [
          makeSubscription({
            id: "sub_old_profile",
            status: "canceled",
            customer: "cus_old_profile",
            metadata: { user_id: "a" },
          }),
        ],
      },
      expectedEligible: true,
      forbiddenListedCustomers: ["cus_old_profile"],
      expectedCustomerListEmails: ["new@example.com"],
    },
    {
      name: "case difference (Buyer@example.com matches buyer@example.com active subscription)",
      userEmail: "Buyer@example.com",
      dbRows: [],
      customersByEmail: {
        "buyer@example.com": [{ id: "cus_lower_case", metadata: { user_id: "a" } }],
      },
      subscriptionsByCustomer: {
        cus_lower_case: [
          makeSubscription({
            id: "sub_lower_active",
            status: "active",
            customer: "cus_lower_case",
            metadata: { user_id: "a" },
          }),
        ],
      },
      expectedEligible: false,
      expectedCheckoutThrows: "already have an active subscription",
      expectedCustomerListEmails: ["Buyer@example.com", "buyer@example.com"],
    },
  ];

  for (const testCase of parityCases) {
    resetOfferEligibilityCache();
    const effectiveUserEmail = testCase.userEmail ?? "parity@example.com";
    const checkCustomerListEmails: string[] = [];
    const checkoutCustomerListEmails: string[] = [];
    const checkListedCustomers: string[] = [];
    const checkRetrievedSubs: string[] = [];
    const checkoutListedCustomers: string[] = [];
    const checkoutRetrievedSubs: string[] = [];

    const checkStripe = makeFakeStripe({
      customerPages: testCase.customerPages ?? [{ data: [], has_more: false }],
      subscriptionsByCustomer: testCase.subscriptionsByCustomer,
      globalActiveCount: 2,
      onSubscriptionsList: (customer) => {
        if (customer) checkListedCustomers.push(customer);
      },
    });
    const baseCheckCustomerList = checkStripe.customers.list;
    checkStripe.customers.list = async (params) => {
      checkCustomerListEmails.push(params.email);
      if (testCase.customersByEmail) {
        const allMatching = testCase.customersByEmail[params.email] ?? [];
        const startIdx = params.starting_after
          ? allMatching.findIndex((customer) => customer.id === params.starting_after) + 1
          : 0;
        const sliceStart = startIdx > 0 ? startIdx : 0;
        return {
          data: allMatching.slice(sliceStart, sliceStart + 100),
          has_more: sliceStart + 100 < allMatching.length,
        };
      }
      return await baseCheckCustomerList(params);
    };
    if (testCase.subscriptionsById) {
      checkStripe.subscriptions.retrieve = async (id: string) => {
        checkRetrievedSubs.push(id);
        const sub = testCase.subscriptionsById?.[id];
        if (!sub) {
          throw { statusCode: 404, code: "resource_missing", message: `No such subscription: ${id}` };
        }
        return sub;
      };
    }

    const statusResult = await checkUserSubscriptionStatus({
      supabaseClient: makeHistoryClient(testCase.dbRows),
      stripe: checkStripe,
      userId: "a",
      userEmail: effectiveUserEmail,
      includeOfferEligibility: true,
      nowMs: 1_000,
    });

    const checkoutStripe: StripeCheckoutClient = {
      customers: {
        // deno-lint-ignore require-await
        list: async ({ email, starting_after }) => {
          checkoutCustomerListEmails.push(email);
          if (testCase.customersByEmail) {
            const allMatching = testCase.customersByEmail[email] ?? [];
            const startIdx = starting_after
              ? allMatching.findIndex((customer) => customer.id === starting_after) + 1
              : 0;
            const sliceStart = startIdx > 0 ? startIdx : 0;
            return {
              data: allMatching.slice(sliceStart, sliceStart + 100),
              has_more: sliceStart + 100 < allMatching.length,
            };
          }
          const pages = testCase.customerPages ?? [{ data: [], has_more: false }];
          if (!starting_after) {
            return pages[0] ?? { data: [], has_more: false };
          }
          const prevIdx = pages.findIndex((page) =>
            page.data.some((customer) => customer.id === starting_after)
          );
          if (prevIdx >= 0 && prevIdx + 1 < pages.length) {
            return pages[prevIdx + 1];
          }
          return { data: [], has_more: false };
        },
        // deno-lint-ignore require-await
        create: async () => ({ id: "cus_created" }),
      },
      subscriptions: {
        // deno-lint-ignore require-await
        list: async ({ customer, status }) => {
          if (customer) checkoutListedCustomers.push(customer);
          if (!customer && status === "active") {
            return {
              data: [
                makeSubscription({ id: "sub_g1", status: "active" }),
                makeSubscription({ id: "sub_g2", status: "active" }),
              ],
              has_more: false,
            };
          }
          const subs = customer ? (testCase.subscriptionsByCustomer[customer] ?? []) : [];
          return { data: subs, has_more: false };
        },
        ...(testCase.subscriptionsById
          ? {
            // deno-lint-ignore require-await
            retrieve: async (id: string) => {
              checkoutRetrievedSubs.push(id);
              const sub = testCase.subscriptionsById?.[id];
              if (!sub) {
                throw { statusCode: 404, code: "resource_missing", message: `No such subscription: ${id}` };
              }
              return sub;
            },
          }
          : {}),
      },
      coupons: {
        // deno-lint-ignore require-await
        retrieve: async (id: string) => ({
          id,
          valid: true,
          amount_off: 1499,
          currency: "usd",
          duration: "once",
          applies_to: { products: ["prod_pro_live"] },
        }),
        // deno-lint-ignore require-await
        create: async () => ({ id: "coupon_created" }),
      },
      prices: {
        // deno-lint-ignore require-await
        retrieve: async (id: string) => ({ id, product: "prod_pro_live" }),
      },
      checkout: {
        sessions: {
          // deno-lint-ignore require-await
          create: async () => ({ id: "cs_test_1", url: "https://checkout.stripe.test/cs_test_1" }),
        },
      },
    };

    const checkoutDeps = {
      stripe: checkoutStripe,
      store: {
        // deno-lint-ignore require-await
        findPlanById: async () => ({ id: "plan_pro", slug: "pro", name: "Pro" }),
        // deno-lint-ignore require-await
        findProfileByUserId: async () => ({ full_name: "Parity User" }),
        // deno-lint-ignore require-await
        findUserSubscriptions: async () => testCase.dbRows,
        // deno-lint-ignore require-await
        findActiveCouponByCode: async () => null,
        // deno-lint-ignore require-await
        countUserCouponRedemptions: async () => 0,
        // deno-lint-ignore require-await
        incrementCouponUses: async () => {},
      },
      logStep: () => {},
    };

    const checkoutParams = {
      user: { id: "a", email: effectiveUserEmail },
      body: { plan_id: "plan_pro", price_type: "monthly" },
      origin: "https://postora.cloud",
    };

    if (testCase.expectedCheckoutThrows) {
      await assertRejects(
        () => handleCheckoutRequest(checkoutDeps, checkoutParams),
        Error,
        testCase.expectedCheckoutThrows,
      );
      assertEquals(statusResult.subscribed, true, `${testCase.name}: check-subscription sees active`);
      assertEquals(statusResult.first_month_offer_eligible, false, `${testCase.name}: check-subscription denies offer`);
      assertEquals(statusResult.promo_remaining_slots, 0, `${testCase.name}: remaining slots 0`);
    } else {
      const checkoutResult = await handleCheckoutRequest(checkoutDeps, checkoutParams);
      assertEquals(
        checkoutResult.first_month_offer_applied,
        testCase.expectedEligible,
        `${testCase.name}: checkout eligibility`,
      );
      assertEquals(
        statusResult.first_month_offer_eligible,
        checkoutResult.first_month_offer_applied,
        `${testCase.name}: exact parity between check-subscription and checkout`,
      );
      assertEquals(
        statusResult.promo_remaining_slots,
        testCase.expectedEligible ? 98 : 0,
        `${testCase.name}: remaining slots parity`,
      );
    }

    for (const forbiddenCustomer of testCase.forbiddenListedCustomers ?? []) {
      assertEquals(
        checkListedCustomers.includes(forbiddenCustomer),
        false,
        `${testCase.name}: check-subscription must not list ${forbiddenCustomer}`,
      );
      assertEquals(
        checkoutListedCustomers.includes(forbiddenCustomer),
        false,
        `${testCase.name}: checkout must not list ${forbiddenCustomer}`,
      );
    }
    for (const forbiddenSub of testCase.forbiddenRetrievedSubs ?? []) {
      assertEquals(
        checkRetrievedSubs.includes(forbiddenSub),
        false,
        `${testCase.name}: check-subscription must not retrieve ${forbiddenSub}`,
      );
      assertEquals(
        checkoutRetrievedSubs.includes(forbiddenSub),
        false,
        `${testCase.name}: checkout must not retrieve ${forbiddenSub}`,
      );
    }
    if (testCase.expectedCustomerListEmails) {
      assertEquals(
        checkCustomerListEmails,
        testCase.expectedCustomerListEmails,
        `${testCase.name}: check-subscription customers.list emails`,
      );
      assertEquals(
        checkoutCustomerListEmails,
        testCase.expectedCustomerListEmails,
        `${testCase.name}: checkout customers.list emails`,
      );
    }
  }
});

Deno.test("PR #799 Round 3: checkUserSubscriptionStatus fails closed on combined > 200 distinct customers across email case variants", async () => {
  resetOfferEligibilityCache();
  const customersByEmail: Record<string, Array<{ id: string; metadata: { user_id: string } }>> = {
    "Buyer@example.com": Array.from({ length: 120 }, (_, i) => ({
      id: `cus_upper_${i}`,
      metadata: { user_id: "user-cap" },
    })),
    "buyer@example.com": Array.from({ length: 90 }, (_, i) => ({
      id: `cus_lower_${i}`,
      metadata: { user_id: "user-cap" },
    })),
  };
  const listedEmails: string[] = [];

  const stripe = makeFakeStripe({
    customerPages: [{ data: [], has_more: false }],
    subscriptionsByCustomer: {},
    globalActiveCount: 2,
  });
  stripe.customers.list = async ({ email, starting_after }) => {
    listedEmails.push(email);
    const allMatching = customersByEmail[email] ?? [];
    const startIdx = starting_after
      ? allMatching.findIndex((customer) => customer.id === starting_after) + 1
      : 0;
    const sliceStart = startIdx > 0 ? startIdx : 0;
    return {
      data: allMatching.slice(sliceStart, sliceStart + 100),
      has_more: sliceStart + 100 < allMatching.length,
    };
  };

  await assertRejects(
    () =>
      checkUserSubscriptionStatus({
        supabaseClient: makeHistoryClient([]),
        stripe,
        userId: "user-cap",
        userEmail: "Buyer@example.com",
        includeOfferEligibility: true,
        nowMs: 1_000,
      }),
    Error,
    "exceeded safety cap of 200",
  );

  assertEquals(listedEmails.includes("Buyer@example.com"), true);
  assertEquals(listedEmails.includes("buyer@example.com"), true);
});

Deno.test("#800 P2-2: DEFAULT_CHECK_SUBSCRIPTION_MAX_STRIPE_CALLS equals DEFAULT_STRIPE_MAX_CALLS (300) and bounds Stripe calls only", async () => {
  resetOfferEligibilityCache();
  assertEquals(DEFAULT_STRIPE_MAX_CALLS, 300);
  assertEquals(DEFAULT_CHECK_SUBSCRIPTION_MAX_STRIPE_CALLS, DEFAULT_STRIPE_MAX_CALLS);

  // maxStripeCalls: 2 allows:
  //   1) customers.list (counted)
  //   2) subscriptions.list for cus_1 (counted)
  //   Postgres user_subscriptions query is NOT counted.
  //   3) offer slot check subscriptions.list({ status: "active" }) exceeds cap -> RequestBudgetError(timedOut: false)
  let dbCalls = 0;
  let stripeCalls = 0;
  const supabaseClient: UserSubscriptionHistoryClient = {
    from: () => ({
      select: () => ({
        eq: () => {
          dbCalls += 1;
          return Promise.resolve({ data: [], error: null });
        },
      }),
    }),
  };

  const stripe: CheckSubscriptionStripeClient = {
    customers: {
      // deno-lint-ignore require-await
      list: async () => {
        stripeCalls += 1;
        return { data: [{ id: "cus_1", metadata: { user_id: "user-cap" } }], has_more: false };
      },
    },
    subscriptions: {
      // deno-lint-ignore require-await
      list: async () => {
        stripeCalls += 1;
        return { data: [], has_more: false };
      },
    },
  };

  const err = await assertRejects(
    () =>
      checkUserSubscriptionStatus({
        supabaseClient,
        stripe,
        userId: "user-cap",
        userEmail: "cap@example.com",
        includeOfferEligibility: true,
        maxStripeCalls: 2,
        nowMs: 1_000,
      }),
    RequestBudgetError,
    "exceeded safety cap (2 Stripe API calls)",
  ) as RequestBudgetError;
  assertEquals(err.timedOut, false);
  assertEquals(dbCalls, 1);
  assertEquals(stripeCalls, 2);

  // Raising maxStripeCalls to 3 allows all 3 Stripe calls + 1 DB query to succeed
  resetOfferEligibilityCache();
  dbCalls = 0;
  stripeCalls = 0;
  const ok = await checkUserSubscriptionStatus({
    supabaseClient,
    stripe,
    userId: "user-cap",
    userEmail: "cap@example.com",
    includeOfferEligibility: true,
    maxStripeCalls: 3,
    nowMs: 1_000,
  });
  assertEquals(ok.subscribed, false);
  assertEquals(ok.first_month_offer_eligible, true);
  assertEquals(dbCalls, 1);
  assertEquals(stripeCalls, 3);
});

Deno.test("#800 GR-001: duplicate customer.id foreign/deleted conflict excludes identically across check-subscription and stripe-checkout", async () => {
  const cases: Array<{
    name: string;
    variant2Customer: { id: string; deleted?: boolean; metadata?: Record<string, string> };
  }> = [
    {
      name: "foreign conflict in lowercase variant overrides owned customer in mixed-case variant",
      variant2Customer: { id: "cus_conflict", metadata: { user_id: "other-user" } },
    },
    {
      name: "deleted conflict in lowercase variant overrides owned customer in mixed-case variant",
      variant2Customer: { id: "cus_conflict", deleted: true },
    },
  ];

  for (const testCase of cases) {
    resetOfferEligibilityCache();
    const customersByEmail: Record<
      string,
      Array<{ id: string; deleted?: boolean; metadata?: Record<string, string> }>
    > = {
      "Buyer@example.com": [{ id: "cus_conflict", metadata: { user_id: "a" } }],
      "buyer@example.com": [testCase.variant2Customer],
    };

    const checkSubListCustomers: string[] = [];
    const checkStripe = makeFakeStripe({
      globalActiveCount: 2,
      subscriptionsByCustomer: {
        cus_conflict: [
          makeSubscription({
            id: "sub_conflict_active",
            status: "active",
            customer: "cus_conflict",
            priceId: PRICE_PRO_MONTHLY,
          }),
        ],
      },
      onSubscriptionsList: (customer) => {
        if (customer) checkSubListCustomers.push(customer);
      },
    });
    checkStripe.customers.list = async ({ email }) => ({
      data: customersByEmail[email] ?? [],
      has_more: false,
    });

    const checkRes = await checkUserSubscriptionStatus({
      supabaseClient: makeHistoryClient([]),
      stripe: checkStripe,
      userId: "a",
      userEmail: "Buyer@example.com",
      includeOfferEligibility: true,
      nowMs: 1_000,
    });
    assertEquals(checkRes.subscribed, false, testCase.name);
    assertEquals(checkRes.first_month_offer_eligible, true, testCase.name);
    assertEquals(checkSubListCustomers.includes("cus_conflict"), false, testCase.name);

    const checkoutSubListCustomers: string[] = [];
    const checkoutStripe: StripeCheckoutClient = {
      customers: {
        // deno-lint-ignore require-await
        list: async ({ email }) => ({
          data: customersByEmail[email] ?? [],
          has_more: false,
        }),
        // deno-lint-ignore require-await
        create: async () => ({ id: "cus_new_safe" }),
      },
      subscriptions: {
        // deno-lint-ignore require-await
        list: async ({ customer, status }) => {
          if (customer) checkoutSubListCustomers.push(customer);
          if (!customer && status === "active") {
            return { data: [{ id: "sub_global_1" }, { id: "sub_global_2" }], has_more: false };
          }
          if (customer === "cus_conflict") {
            return { data: [{ id: "sub_conflict_active", status: "active" }], has_more: false };
          }
          return { data: [], has_more: false };
        },
      },
      prices: {
        // deno-lint-ignore require-await
        retrieve: async (id) => ({ id, product: "prod_pro_live" }),
      },
      coupons: {
        // deno-lint-ignore require-await
        retrieve: async (id) => ({
          id,
          valid: true,
          amount_off: 1499,
          currency: "usd",
          duration: "once",
          applies_to: { products: ["prod_pro_live"] },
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

    const checkoutRes = await handleCheckoutRequest(
      {
        stripe: checkoutStripe,
        store: {
          // deno-lint-ignore require-await
          findPlanById: async () => ({
            id: "plan-pro",
            slug: "pro",
            name: "Pro",
            price_monthly: 19.99,
            price_yearly: 199.99,
          }),
          // deno-lint-ignore require-await
          findProfileByUserId: async () => ({ full_name: "Buyer" }),
          // deno-lint-ignore require-await
          findUserSubscriptions: async () => [],
          // deno-lint-ignore require-await
          findActiveCouponByCode: async () => null,
          // deno-lint-ignore require-await
          countUserCouponRedemptions: async () => 0,
          incrementCouponUses: async () => {},
        },
        logStep: () => {},
      },
      {
        user: { id: "a", email: "Buyer@example.com" },
        body: { plan_id: "plan-pro", price_type: "monthly" },
        origin: "https://postora.cloud",
      },
    );
    assertEquals(checkoutRes.first_month_offer_applied, true, testCase.name);
    assertEquals(checkoutSubListCustomers.includes("cus_conflict"), false, testCase.name);
  }
});

Deno.test("#800 GR-001: duplicate non-conflicting customer.id across email variants counts once toward 200 cap and is scanned once", async () => {
  resetOfferEligibilityCache();
  const variant1 = Array.from({ length: 120 }, (_, i) => ({
    id: `cus_dup_${i}`,
    metadata: { user_id: "user-dup" },
  }));
  const variant2 = Array.from({ length: 120 }, (_, i) => ({
    id: `cus_dup_${i}`,
    metadata: { user_id: "user-dup" },
  }));
  const customersByEmail: Record<string, Array<{ id: string; metadata: { user_id: string } }>> = {
    "Buyer@example.com": variant1,
    "buyer@example.com": variant2,
  };
  const scannedCustomers: string[] = [];

  const stripe = makeFakeStripe({
    globalActiveCount: 2,
    onSubscriptionsList: (customer) => {
      if (customer) scannedCustomers.push(customer);
    },
  });
  stripe.customers.list = async ({ email, starting_after }) => {
    const all = customersByEmail[email] ?? [];
    const startIdx = starting_after
      ? all.findIndex((c) => c.id === starting_after) + 1
      : 0;
    return {
      data: all.slice(startIdx, startIdx + 100),
      has_more: startIdx + 100 < all.length,
    };
  };

  const res = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe,
    userId: "user-dup",
    userEmail: "Buyer@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });

  assertEquals(res.subscribed, false);
  assertEquals(res.first_month_offer_eligible, true);
  assertEquals(scannedCustomers.length, 120);
  assertEquals(new Set(scannedCustomers).size, 120);
});

Deno.test("#803 P2-1: reverse duplicate customer.id conflict precedence keeps foreign and deleted excluded", async () => {
  resetOfferEligibilityCache();
  const customersByEmail: Record<
    string,
    Array<{ id: string; deleted?: boolean; metadata?: Record<string, string> }>
  > = {
    "Buyer@example.com": [
      { id: "cus_dup_foreign", metadata: { supabase_user_id: "other-user" } },
      { id: "cus_dup_deleted", deleted: true },
    ],
    "buyer@example.com": [
      { id: "cus_dup_foreign", metadata: { supabase_user_id: "user-1" } },
      { id: "cus_dup_deleted" },
    ],
  };

  const scannedCustomers: string[] = [];
  const stripe = makeFakeStripe({
    globalActiveCount: 2,
    subscriptionsByCustomer: {
      cus_dup_foreign: [
        makeSubscription({
          id: "sub_foreign_active",
          status: "active",
          customer: "cus_dup_foreign",
          priceId: PRICE_PRO_MONTHLY,
        }),
      ],
      cus_dup_deleted: [
        makeSubscription({
          id: "sub_deleted_active",
          status: "active",
          customer: "cus_dup_deleted",
          priceId: PRICE_PRO_MONTHLY,
        }),
      ],
    },
    onSubscriptionsList: (customer) => {
      if (customer) scannedCustomers.push(customer);
    },
  });
  stripe.customers.list = async ({ email }) => ({
    data: customersByEmail[email] ?? [],
    has_more: false,
  });

  const res = await checkUserSubscriptionStatus({
    supabaseClient: makeHistoryClient([]),
    stripe,
    userId: "user-1",
    userEmail: "Buyer@example.com",
    includeOfferEligibility: true,
    nowMs: 1_000,
  });

  assertEquals(res.subscribed, false);
  assertEquals(scannedCustomers.includes("cus_dup_foreign"), false);
  assertEquals(scannedCustomers.includes("cus_dup_deleted"), false);
  assertEquals(scannedCustomers.length, 0);
});
