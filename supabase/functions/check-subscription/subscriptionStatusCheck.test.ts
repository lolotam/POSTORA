import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  resetOfferEligibilityCache,
  type UserSubscriptionHistoryClient,
  type UserSubscriptionHistoryRow,
} from "./offerEligibility.ts";
import {
  checkUserSubscriptionStatus,
  maskEmail,
  MAX_STRIPE_CUSTOMERS_PER_EMAIL,
  MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER,
  pickBestActiveSubscription,
  type CheckSubscriptionStripeClient,
  type CheckSubscriptionStripeSub,
} from "./subscriptionStatusCheck.ts";

const PRICE_PRO_MONTHLY = "price_1TMF1W07RNvknHFcjDqtIPiG";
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
  error: { message: string } | null = null,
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
  customerPages?: Array<{ data: Array<{ id: string }>; has_more: boolean }>;
  onCustomersList?: (startingAfter?: string) => void;
  subscriptionsByCustomer?: Record<string, CheckSubscriptionStripeSub[]>;
  subscriptionPagesByCustomer?: Record<
    string,
    Array<{ data: CheckSubscriptionStripeSub[]; has_more: boolean }>
  >;
  globalActiveCount?: number;
}

function makeFakeStripe(config: FakeStripeConfig): CheckSubscriptionStripeClient {
  const customerPages = config.customerPages ?? [];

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
    },
    subscriptions: {
      // deno-lint-ignore require-await
      list: async ({ customer, status, starting_after }) => {
        if (!customer && status === "active") {
          const count = config.globalActiveCount ?? 0;
          return {
            data: Array.from({ length: count }, (_, idx) =>
              makeSubscription({ id: `sub_global_${idx}`, status: "active" })
            ),
            has_more: false,
          };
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
      { data: [{ id: "cus_first" }, { id: "cus_second" }], has_more: false },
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
    subscription_end: new Date(1_800_000_000 * 1000).toISOString(),
    cancel_at_period_end: true,
    first_month_offer_eligible: false,
    promo_remaining_slots: 0,
  });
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
      { data: [{ id: "cus_page2" }], has_more: false },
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

Deno.test("prefers stored user_subscriptions.stripe_customer_id before email search and falls back when stale", async () => {
  resetOfferEligibilityCache();

  // Case 1: Stored customer has active subscription -> email search is never called
  const storedActive = makeSubscription({
    id: "sub_stored",
    status: "active",
    customer: "cus_stored",
    priceId: PRICE_PRO_MONTHLY,
    productId: "prod_stored",
  });
  const storedFirstStripe = makeFakeStripe({
    onCustomersList: () => {
      throw new Error("email search should not run when stored customer has an active subscription");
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
  assertEquals(storedResult.subscribed, true);
  assertEquals(storedResult.product_id, "prod_stored");
  assertEquals(storedResult.first_month_offer_eligible, false);

  // Case 2: Stored customer has only a canceled subscription -> falls back to email search and finds 2nd customer
  let emailSearchCalls = 0;
  const fallbackStripe = makeFakeStripe({
    customerPages: [
      { data: [{ id: "cus_stored" }, { id: "cus_recheckout" }], has_more: false },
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

  // Truly new user across two empty customers gets the offer
  const cleanTwoCustomersStripe = makeFakeStripe({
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
});

Deno.test("masks emails and never passes full email PII into logs", async () => {
  resetOfferEligibilityCache();
  assertEquals(maskEmail("alice@example.com"), "a***@example.com");
  assertEquals(maskEmail("a@example.com"), "****@example.com");
  assertEquals(maskEmail("invalid-email"), "***");

  const logEntries: string[] = [];
  const secretEmail = "sensitive.customer@example.org";
  const stripe = makeFakeStripe({
    customerPages: [{ data: [{ id: "cus_1" }], has_more: false }],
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
