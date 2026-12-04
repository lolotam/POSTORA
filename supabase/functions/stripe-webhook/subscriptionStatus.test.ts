import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  mapStripeSubscriptionStatus,
  resolveSubscriptionPeriod,
} from "./subscriptionStatus.ts";

// user_subscriptions_status_check permits exactly these values. Every mapped
// result must be a member or the whole UPDATE violates the constraint.
const PERMITTED = ["active", "cancelled", "expired", "past_due"] as const;

Deno.test("mapStripeSubscriptionStatus: every Stripe status maps to a permitted value", () => {
  const stripeStatuses = [
    "active",
    "trialing",
    "past_due",
    "unpaid",
    "canceled",
    "cancelled",
    "incomplete",
    "incomplete_expired",
    "paused",
  ];

  for (const stripeStatus of stripeStatuses) {
    const mapped = mapStripeSubscriptionStatus(stripeStatus);
    assertEquals(
      (PERMITTED as readonly string[]).includes(mapped),
      true,
      `Stripe status "${stripeStatus}" mapped to "${mapped}", which user_subscriptions_status_check rejects`,
    );
  }
});

Deno.test("mapStripeSubscriptionStatus: active and past_due map identity", () => {
  assertEquals(mapStripeSubscriptionStatus("active"), "active");
  assertEquals(mapStripeSubscriptionStatus("past_due"), "past_due");
});

Deno.test("mapStripeSubscriptionStatus: Stripe's one-L 'canceled' becomes two-L 'cancelled'", () => {
  assertEquals(mapStripeSubscriptionStatus("canceled"), "cancelled");
});

Deno.test("mapStripeSubscriptionStatus: trialing keeps service (active)", () => {
  assertEquals(mapStripeSubscriptionStatus("trialing"), "active");
});

Deno.test("mapStripeSubscriptionStatus: unpaid dunning maps to past_due, not expired", () => {
  assertEquals(mapStripeSubscriptionStatus("unpaid"), "past_due");
});

Deno.test("mapStripeSubscriptionStatus: never-activated states map to expired", () => {
  assertEquals(mapStripeSubscriptionStatus("incomplete"), "expired");
  assertEquals(mapStripeSubscriptionStatus("incomplete_expired"), "expired");
});

Deno.test("mapStripeSubscriptionStatus: unknown statuses fail closed to expired", () => {
  // F9 (CodeRabbit round 1, 2026-08-23): this comment used to say the
  // arbiter entitles only on 'active'. It entitles on 'active' OR
  // 'past_due' (effective_user_quotas() - see
  // supabase/migrations/20260823140100_effective_user_quotas.sql), and
  // unpaid -> past_due above is deliberate so dunning customers stay
  // entitled. 'expired' (this fallback) and 'cancelled' are the only two
  // statuses that are NOT entitling, so the fallback for unrecognized
  // statuses must map to one of those two, not to 'active' or 'past_due'.
  assertEquals(mapStripeSubscriptionStatus("paused"), "expired");
  assertEquals(mapStripeSubscriptionStatus("some_future_stripe_status"), "expired");
  assertEquals(mapStripeSubscriptionStatus(""), "expired");
});

Deno.test("resolveSubscriptionPeriod: guards out-of-range and non-finite timestamps without throwing RangeError", () => {
  assertEquals(
    resolveSubscriptionPeriod({
      items: { data: [{ current_period_start: 1_700_000_000, current_period_end: 1_702_592_000 }] },
      current_period_start: 1_600_000_000,
      current_period_end: 1_600_000_000,
    }),
    {
      start: new Date(1_700_000_000 * 1000).toISOString(),
      end: new Date(1_702_592_000 * 1000).toISOString(),
    },
  );

  for (const badSeconds of [NaN, Infinity, -Infinity, 1e16, -1e16, Number.MAX_SAFE_INTEGER, "1700000000", null]) {
    assertEquals(
      resolveSubscriptionPeriod({
        items: { data: [{ current_period_start: badSeconds, current_period_end: badSeconds }] },
      }),
      { start: null, end: null },
    );
  }
});
