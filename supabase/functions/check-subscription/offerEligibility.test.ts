import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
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

Deno.test("PR #797 Round 2: trims customer/subscription IDs and fails closed on hasUncheckedCustomerPages", async () => {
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

  // Whitespace-padded DB customer ID matching checkedCustomerIds suppresses extra subscriptions.list;
  // whitespace-only stripe_subscription_id temporarily sets hasDbStripeSubscription = true for parity
  // with checkoutHandler.ts:360 (Boolean check) until #589 Part 3 aligns trimming in both endpoints.
  const trimmedResult = await resolveFirstMonthOfferStatus({
    supabaseClient: makeHistoryClient([
      { stripe_customer_id: " cus_123 ", stripe_subscription_id: "   " },
    ]),
    stripe,
    userId: "user-trim",
    customerIds: [],
    checkedCustomerIds: ["cus_123"],
    nowMs: 1_000,
  });
  assertEquals(queriedCustomers, []);
  assertEquals(trimmedResult, { first_month_offer_eligible: false, promo_remaining_slots: 0 });

  // hasUncheckedCustomerPages: true fails closed to false/0 even when stripe would report eligible.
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
