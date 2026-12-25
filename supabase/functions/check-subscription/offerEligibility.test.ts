import { assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { RequestBudgetError } from "../_shared/requestBudget.ts";
import {
  REMAINING_SLOTS_CACHE_TTL_MS,
  resetOfferEligibilityCache,
  resolveFirstMonthOfferStatus,
  type UserSubscriptionHistoryClient,
} from "./offerEligibility.ts";

function makeHistoryClient(
  rows: Array<{ stripe_customer_id: string | null; stripe_subscription_id: string | null }>,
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

Deno.test("caches remaining slots for 5 minutes across repeated eligibility checks", async () => {
  resetOfferEligibilityCache();
  let globalListCalls = 0;

  const stripe = {
    subscriptions: {
      // deno-lint-ignore require-await
      list: async ({ customer, status }: { customer?: string; status: "active" | "all" }) => {
        if (!customer && status === "active") {
          globalListCalls += 1;
          return { data: [{ id: "sub_1" }, { id: "sub_2" }], has_more: false };
        }
        return { data: [] };
      },
    },
  };

  const first = await resolveFirstMonthOfferStatus({
    supabaseClient: makeHistoryClient([]),
    stripe,
    userId: "user-1",
    customerIds: ["cus_1"],
    nowMs: 1_000,
  });
  assertEquals(first, { first_month_offer_eligible: true, promo_remaining_slots: 98 });
  assertEquals(globalListCalls, 1);

  const second = await resolveFirstMonthOfferStatus({
    supabaseClient: makeHistoryClient([]),
    stripe,
    userId: "user-2",
    customerIds: ["cus_2"],
    nowMs: 1_000 + REMAINING_SLOTS_CACHE_TTL_MS - 1,
  });
  assertEquals(second, { first_month_offer_eligible: true, promo_remaining_slots: 98 });
  assertEquals(globalListCalls, 1);

  // After TTL expires, fetches fresh count
  const third = await resolveFirstMonthOfferStatus({
    supabaseClient: makeHistoryClient([]),
    stripe,
    userId: "user-3",
    customerIds: ["cus_3"],
    nowMs: 1_000 + REMAINING_SLOTS_CACHE_TTL_MS,
  });
  assertEquals(third, { first_month_offer_eligible: true, promo_remaining_slots: 98 });
  assertEquals(globalListCalls, 2);
});

Deno.test("fails closed to false/0 on Stripe 429 or DB errors without throwing", async () => {
  resetOfferEligibilityCache();
  const rateLimitedStripe = {
    subscriptions: {
      // deno-lint-ignore require-await
      list: async () => {
        throw { statusCode: 429, code: "rate_limit", message: "Too Many Requests" };
      },
    },
  };

  const rateLimitedResult = await resolveFirstMonthOfferStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: rateLimitedStripe,
    userId: "user-1",
    customerIds: ["cus_1"],
    nowMs: 1_000,
  });
  assertEquals(rateLimitedResult, { first_month_offer_eligible: false, promo_remaining_slots: 0 });

  const dbErrorResult = await resolveFirstMonthOfferStatus({
    supabaseClient: makeHistoryClient([], { message: "connection timeout" }),
    stripe: rateLimitedStripe,
    userId: "user-1",
    customerIds: ["cus_1"],
    nowMs: 1_000,
  });
  assertEquals(dbErrorResult, { first_month_offer_eligible: false, promo_remaining_slots: 0 });

  const truncatedCustomerListResult = await resolveFirstMonthOfferStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: rateLimitedStripe,
    userId: "user-1",
    customerIds: ["cus_1"],
    hasUncheckedCustomerPages: true,
    nowMs: 1_000,
  });
  assertEquals(truncatedCustomerListResult, {
    first_month_offer_eligible: false,
    promo_remaining_slots: 0,
  });
});

Deno.test("trims padded DB customer IDs matching checkedCustomerIds without extra Stripe lookups", async () => {
  resetOfferEligibilityCache();
  const queriedCustomers: string[] = [];

  const stripe = {
    subscriptions: {
      // deno-lint-ignore require-await
      list: async ({ customer, status }: { customer?: string; status: "active" | "all" }) => {
        if (customer) {
          queriedCustomers.push(customer);
          return { data: [], has_more: false };
        }
        if (status === "active") {
          return { data: [{ id: "sub_1" }, { id: "sub_2" }], has_more: false };
        }
        return { data: [], has_more: false };
      },
    },
  };

  const trimmedCustomerResult = await resolveFirstMonthOfferStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: " cus_123 ", stripe_subscription_id: null },
    ]),
    stripe,
    userId: "user-trim-customer",
    customerIds: [],
    checkedCustomerIds: ["cus_123"],
    nowMs: 1_000,
  });
  assertEquals(queriedCustomers, []);
  assertEquals(trimmedCustomerResult, {
    first_month_offer_eligible: true,
    promo_remaining_slots: 98,
  });
});

Deno.test("treats whitespace-only stripe_subscription_id as empty for parity with checkoutHandler", async () => {
  resetOfferEligibilityCache();
  const queriedCustomers: string[] = [];

  const stripe = {
    subscriptions: {
      // deno-lint-ignore require-await
      list: async ({ customer, status }: { customer?: string; status: "active" | "all" }) => {
        if (customer) {
          queriedCustomers.push(customer);
          return { data: [], has_more: false };
        }
        if (status === "active") {
          return { data: [{ id: "sub_1" }, { id: "sub_2" }], has_more: false };
        }
        return { data: [], has_more: false };
      },
    },
  };

  const whitespaceSubResult = await resolveFirstMonthOfferStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: "cus_123", stripe_subscription_id: "   " },
    ]),
    stripe,
    userId: "user-trim-sub",
    customerIds: [],
    checkedCustomerIds: ["cus_123"],
    nowMs: 1_000,
  });
  assertEquals(queriedCustomers, []);
  assertEquals(whitespaceSubResult, {
    first_month_offer_eligible: true,
    promo_remaining_slots: 98,
  });
});

Deno.test("PR #797 Round 2: fails closed on hasUncheckedCustomerPages even when Stripe reports eligible", async () => {
  resetOfferEligibilityCache();
  const stripe = {
    subscriptions: {
      // deno-lint-ignore require-await
      list: async ({ status }: { customer?: string; status: "active" | "all" }) => {
        if (status === "active") {
          return { data: [{ id: "sub_1" }, { id: "sub_2" }], has_more: false };
        }
        return { data: [], has_more: false };
      },
    },
  };

  const uncheckedResult = await resolveFirstMonthOfferStatus({
    supabaseClient: makeHistoryClient([]),
    stripe,
    userId: "user-unchecked",
    customerIds: ["cus_456"],
    hasUncheckedCustomerPages: true,
    nowMs: 1_000,
  });
  assertEquals(uncheckedResult, { first_month_offer_eligible: false, promo_remaining_slots: 0 });
});

Deno.test("#800 P2-2: resolveFirstMonthOfferStatus forwards runStripeOp and rethrows RequestBudgetError while isolating other errors", async () => {
  resetOfferEligibilityCache();
  let runStripeOpCalls = 0;

  const stripe = {
    subscriptions: {
      // deno-lint-ignore require-await
      list: async ({ status }: { customer?: string; status: "active" | "all" }) => {
        if (status === "active") {
          return { data: [{ id: "sub_1" }], has_more: false };
        }
        return { data: [], has_more: false };
      },
    },
  };

  // 1) runStripeOp wraps the uncached early-bird slot check
  const okResult = await resolveFirstMonthOfferStatus({
    supabaseClient: makeHistoryClient([]),
    stripe,
    userId: "user-op",
    customerIds: ["cus_op"],
    checkedCustomerIds: ["cus_op"],
    nowMs: 1_000,
    runStripeOp: async (op) => {
      runStripeOpCalls += 1;
      return await op();
    },
  });
  assertEquals(okResult, { first_month_offer_eligible: true, promo_remaining_slots: 99 });
  assertEquals(runStripeOpCalls, 1);

  // 2) RequestBudgetError (timedOut: true and false) MUST rethrow, not degrade to false/0
  for (const timedOut of [true, false]) {
    resetOfferEligibilityCache();
    const err = await assertRejects(
      () =>
        resolveFirstMonthOfferStatus({
          supabaseClient: makeHistoryClient([]),
          stripe,
          userId: "user-budget",
          customerIds: ["cus_budget"],
          checkedCustomerIds: ["cus_budget"],
          nowMs: 1_000,
          runStripeOp: async () => {
            throw new RequestBudgetError(
              timedOut ? "Budget timed out" : "Call cap exhausted",
              timedOut,
            );
          },
        }),
      RequestBudgetError,
    ) as RequestBudgetError;
    assertEquals(err.timedOut, timedOut);
  }

  // 3) Non-budget Stripe error still isolates to { first_month_offer_eligible: false, promo_remaining_slots: 0 }
  resetOfferEligibilityCache();
  const isolated = await resolveFirstMonthOfferStatus({
    supabaseClient: makeHistoryClient([]),
    stripe: {
      subscriptions: {
        // deno-lint-ignore require-await
        list: async () => {
          throw new Error("Stripe transient failure");
        },
      },
    },
    userId: "user-isolated",
    customerIds: ["cus_isolated"],
    checkedCustomerIds: ["cus_isolated"],
    nowMs: 1_000,
    runStripeOp: async (op) => await op(),
  });
  assertEquals(isolated, { first_month_offer_eligible: false, promo_remaining_slots: 0 });
});
