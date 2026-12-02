import { assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import type { StripeSubscriptionLike } from "./metadata.ts";
import { FakeSubscriptionStore } from "./subscriptionStoreFake.ts";
import {
  resolvePlanIdFromPriceOrMetadata,
  syncSubscriptionFromStripe,
  type StripeSubscriptionLookup,
} from "./subscriptionSync.ts";

const USER_ID = "f54f150c-1111-4111-8111-111111111111";
const PRO_PLAN_ID = "11111111-1111-4111-8111-111111111111";
const BIZ_PLAN_ID = "22222222-2222-4222-8222-222222222222";
const COUPON_ID = "33333333-3333-4333-8333-333333333333";

function makeSubscription(overrides: Partial<StripeSubscriptionLike> = {}): StripeSubscriptionLike {
  return {
    id: "sub_live_1",
    status: "active",
    customer: "cus_live_1",
    cancel_at_period_end: false,
    metadata: {},
    items: {
      data: [
        {
          price: { id: "price_pro_monthly" },
          current_period_start: 1796086538, // 2026-12-01T00:55:38.000Z
          current_period_end: 1798764938,   // 2027-01-01T00:55:38.000Z
        },
      ],
    },
    ...overrides,
  };
}

function makeSeededStore(): FakeSubscriptionStore {
  const store = new FakeSubscriptionStore();
  store.plans.add(PRO_PLAN_ID);
  store.plans.add(BIZ_PLAN_ID);
  store.prices.set("price_pro_monthly", PRO_PLAN_ID);
  store.prices.set("price_pro_promo_monthly", PRO_PLAN_ID);
  store.prices.set("price_pro_yearly", PRO_PLAN_ID);
  store.prices.set("price_biz_monthly", BIZ_PLAN_ID);
  store.rolesByUser.set(USER_ID, "user");
  return store;
}

Deno.test("1. new paying user: writes plan, active, Stripe ids, item period and promotes user -> subscriber", async () => {
  const store = makeSeededStore();
  const sub = makeSubscription({ metadata: { user_id: USER_ID } });

  const result = await syncSubscriptionFromStripe(store, sub);

  assertEquals(result, { outcome: "synced", userId: USER_ID, status: "active", planId: PRO_PLAN_ID, subscriptionId: "sub_live_1" });
  const written = store.writesByUser.get(USER_ID)!;
  assertEquals(written.plan_id, PRO_PLAN_ID);
  assertEquals(written.status, "active");
  assertEquals(written.stripe_customer_id, "cus_live_1");
  assertEquals(written.stripe_subscription_id, "sub_live_1");
  assertEquals(written.current_period_start, new Date(1796086538 * 1000).toISOString());
  assertEquals(written.current_period_end, new Date(1798764938 * 1000).toISOString());
  assertEquals(store.rolesByUser.get(USER_ID), "subscriber");
  assertEquals(store.calls.includes("reconcileSubscription"), true);
  assertEquals(store.overridesByUser.get(USER_ID)?.max_profiles, null);
});

Deno.test("2. yearly subscription: current_period_end uses item value a year ahead, not now + 30 days", async () => {
  const store = makeSeededStore();
  const startSec = 1796086538;
  const yearAheadSec = startSec + 365 * 24 * 60 * 60;
  const sub = makeSubscription({
    metadata: { user_id: USER_ID },
    items: {
      data: [
        {
          price: { id: "price_pro_yearly" },
          current_period_start: startSec,
          current_period_end: yearAheadSec,
        },
      ],
    },
  });

  await syncSubscriptionFromStripe(store, sub);
  assertEquals(
    store.writesByUser.get(USER_ID)?.current_period_end,
    new Date(yearAheadSec * 1000).toISOString(),
  );
});

Deno.test("3. replay of already-upgraded customer (f54f150c shape): preserves override, promotes role", async () => {
  const store = makeSeededStore();
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_jLms43",
    cancel_at_period_end: false,
  });
  store.overridesByUser.set(USER_ID, {
    max_profiles: 25,
    max_social_accounts: 50,
    max_posts_per_month: null,
    max_posts_per_day: null,
    max_media_uploads_per_day: null,
  });

  const sub = makeSubscription({
    id: "sub_jLms43",
    items: {
      data: [
        {
          price: { id: "price_pro_promo_monthly" },
          current_period_start: 1796086538,
          current_period_end: 1798764938,
        },
      ],
    },
  });

  const result = await syncSubscriptionFromStripe(store, sub, {
    userId: USER_ID,
    planId: PRO_PLAN_ID,
  });

  assertEquals(result, { outcome: "synced", userId: USER_ID, status: "active", planId: PRO_PLAN_ID, subscriptionId: "sub_jLms43" });
  assertEquals(store.rolesByUser.get(USER_ID), "subscriber");
  // Deliberate admin override must NOT be cleared on replay when plan did not change.
  assertEquals(store.overridesByUser.get(USER_ID)?.max_profiles, 25);
  assertEquals(store.calls.includes("clearQuotaOverrides"), false);
});

Deno.test("4. plan from metadata when price is unmapped and metadata.plan_id exists", async () => {
  const store = makeSeededStore();
  const sub = makeSubscription({
    metadata: { user_id: USER_ID, plan_id: BIZ_PLAN_ID },
    items: { data: [{ price: { id: "price_unmapped" }, current_period_start: 1, current_period_end: 2 }] },
  });

  const result = await syncSubscriptionFromStripe(store, sub);
  assertEquals(result, { outcome: "synced", userId: USER_ID, status: "active", planId: BIZ_PLAN_ID, subscriptionId: "sub_live_1" });
});

Deno.test("5. plan precedence: mapped price overrides conflicting metadata.plan_id", async () => {
  const store = makeSeededStore();
  const sub = makeSubscription({
    metadata: { user_id: USER_ID, plan_id: PRO_PLAN_ID },
    items: { data: [{ price: { id: "price_biz_monthly" }, current_period_start: 1, current_period_end: 2 }] },
  });

  const result = await syncSubscriptionFromStripe(store, sub, { planId: PRO_PLAN_ID });
  assertEquals(result, { outcome: "synced", userId: USER_ID, status: "active", planId: BIZ_PLAN_ID, subscriptionId: "sub_live_1" });
});

Deno.test("6. unknown price and no metadata keeps existing row plan_id", async () => {
  const store = makeSeededStore();
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: BIZ_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_live_1",
    cancel_at_period_end: false,
  });
  const warnings: string[] = [];
  const sub = makeSubscription({
    items: { data: [{ price: { id: "price_unmapped" }, current_period_start: 1, current_period_end: 2 }] },
  });

  const result = await syncSubscriptionFromStripe(store, sub, {}, (msg) => warnings.push(msg));
  assertEquals(result, { outcome: "synced", userId: USER_ID, status: "active", planId: BIZ_PLAN_ID, subscriptionId: "sub_live_1" });
  assertEquals(warnings.length > 0, true);
});

Deno.test("7. unknown price, no metadata, no existing row throws plan_unresolved", async () => {
  const store = makeSeededStore();
  const sub = makeSubscription({
    metadata: { user_id: USER_ID },
    items: { data: [{ price: { id: "price_unmapped" } }] },
  });

  await assertRejects(
    () => syncSubscriptionFromStripe(store, sub),
    Error,
    "plan_unresolved",
  );
  assertEquals(store.writesByUser.size, 0);
});

Deno.test("8. metadata.plan_id that is non-UUID or non-existent plan is rejected", async () => {
  const store = makeSeededStore();
  const subNonUuid = makeSubscription({
    metadata: { user_id: USER_ID, plan_id: "not-a-uuid" },
    items: { data: [{ price: { id: "price_unmapped" } }] },
  });
  await assertRejects(() => syncSubscriptionFromStripe(store, subNonUuid), Error, "plan_unresolved");

  const subMissingPlan = makeSubscription({
    metadata: { user_id: USER_ID, plan_id: "99999999-9999-4999-8999-999999999999" },
    items: { data: [{ price: { id: "price_unmapped" } }] },
  });
  await assertRejects(() => syncSubscriptionFromStripe(store, subMissingPlan), Error, "plan_unresolved");
});

Deno.test("9. no user anywhere returns ignored: no_user and writes nothing", async () => {
  const store = makeSeededStore();
  const sub = makeSubscription({ metadata: {} });

  const result = await syncSubscriptionFromStripe(store, sub);
  assertEquals(result, { outcome: "ignored", reason: "no_user" });
  assertEquals(store.writesByUser.size, 0);
});

Deno.test("10. past_due keeps subscriber role and leaves overrides untouched", async () => {
  const store = makeSeededStore();
  store.rolesByUser.set(USER_ID, "subscriber");
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_live_1",
    cancel_at_period_end: false,
  });
  store.overridesByUser.set(USER_ID, {
    max_profiles: 99,
    max_social_accounts: null,
    max_posts_per_month: null,
    max_posts_per_day: null,
    max_media_uploads_per_day: null,
  });

  const sub = makeSubscription({ status: "past_due" });
  const result = await syncSubscriptionFromStripe(store, sub);

  assertEquals(result, { outcome: "synced", userId: USER_ID, status: "past_due", planId: PRO_PLAN_ID, subscriptionId: "sub_live_1" });
  assertEquals(store.rolesByUser.get(USER_ID), "subscriber");
  assertEquals(store.overridesByUser.get(USER_ID)?.max_profiles, 99);
});

Deno.test("11. canceled for linked subscription writes cancelled, demotes subscriber -> user, clears overrides", async () => {
  const store = makeSeededStore();
  store.rolesByUser.set(USER_ID, "subscriber");
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_live_1",
    cancel_at_period_end: false,
  });
  store.overridesByUser.set(USER_ID, {
    max_profiles: 99,
    max_social_accounts: null,
    max_posts_per_month: null,
    max_posts_per_day: null,
    max_media_uploads_per_day: null,
  });

  const sub = makeSubscription({ status: "canceled" });
  const result = await syncSubscriptionFromStripe(store, sub);

  assertEquals(result, { outcome: "synced", userId: USER_ID, status: "cancelled", planId: PRO_PLAN_ID, subscriptionId: "sub_live_1" });
  assertEquals(store.rolesByUser.get(USER_ID), "user");
  assertEquals(store.overridesByUser.get(USER_ID)?.max_profiles, null);
});

Deno.test("12 & 13. admin role is never demoted on cancel or changed on promote", async () => {
  const store = makeSeededStore();
  store.rolesByUser.set(USER_ID, "admin");
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_live_1",
    cancel_at_period_end: false,
  });

  await syncSubscriptionFromStripe(store, makeSubscription({ status: "active" }));
  assertEquals(store.rolesByUser.get(USER_ID), "admin");

  await syncSubscriptionFromStripe(store, makeSubscription({ status: "canceled" }));
  assertEquals(store.rolesByUser.get(USER_ID), "admin");
});

Deno.test("14. user with no role row gets one subscriber row", async () => {
  const store = makeSeededStore();
  store.rolesByUser.delete(USER_ID);
  const sub = makeSubscription({ metadata: { user_id: USER_ID } });

  await syncSubscriptionFromStripe(store, sub);
  assertEquals(store.rolesByUser.get(USER_ID), "subscriber");
});

Deno.test("15. guard: canceled subscription A ignored when row holds subscription B", async () => {
  const store = makeSeededStore();
  store.rolesByUser.set(USER_ID, "subscriber");
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: BIZ_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_B",
    cancel_at_period_end: false,
  });
  store.overridesByUser.set(USER_ID, {
    max_profiles: 50,
    max_social_accounts: null,
    max_posts_per_month: null,
    max_posts_per_day: null,
    max_media_uploads_per_day: null,
  });

  const subA = makeSubscription({ id: "sub_A", status: "canceled", metadata: { user_id: USER_ID } });
  const result = await syncSubscriptionFromStripe(store, subA);

  assertEquals(result, { outcome: "ignored", reason: "not_current_subscription" });
  assertEquals(store.writesByUser.size, 0);
  assertEquals(store.rolesByUser.get(USER_ID), "subscriber");
  assertEquals(store.overridesByUser.get(USER_ID)?.max_profiles, 50);
});

Deno.test("16. guard: canceled subscription ignored when user holds an admin grant (null stripe_subscription_id)", async () => {
  const store = makeSeededStore();
  store.rolesByUser.set(USER_ID, "subscriber");
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: null,
    cancel_at_period_end: false,
  });
  store.overridesByUser.set(USER_ID, {
    max_profiles: 42,
    max_social_accounts: null,
    max_posts_per_month: null,
    max_posts_per_day: null,
    max_media_uploads_per_day: null,
  });

  const result = await syncSubscriptionFromStripe(
    store,
    makeSubscription({ id: "sub_old", status: "canceled", metadata: { user_id: USER_ID } }),
  );

  assertEquals(result, { outcome: "ignored", reason: "not_current_subscription" });
  assertEquals(store.writesByUser.size, 0);
  assertEquals(store.rolesByUser.get(USER_ID), "subscriber");
  assertEquals(store.overridesByUser.get(USER_ID)?.max_profiles, 42);
});

Deno.test("17a. guard: incomplete_expired with no existing row is ignored and writes nothing", async () => {
  const store = makeSeededStore();
  const result = await syncSubscriptionFromStripe(
    store,
    makeSubscription({ status: "incomplete_expired", metadata: { user_id: USER_ID } }),
  );

  assertEquals(result, { outcome: "ignored", reason: "not_current_subscription" });
  assertEquals(store.writesByUser.size, 0);
});

Deno.test("17b. replacement: active subscription B replaces cancelled subscription A and logs warning", async () => {
  const store = makeSeededStore();
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "cancelled",
    stripe_subscription_id: "sub_A",
    cancel_at_period_end: false,
  });
  const logs: string[] = [];

  const result = await syncSubscriptionFromStripe(
    store,
    makeSubscription({ id: "sub_B", status: "active", metadata: { user_id: USER_ID } }),
    {},
    (step) => logs.push(step),
  );

  assertEquals(result, { outcome: "synced", userId: USER_ID, status: "active", planId: PRO_PLAN_ID, subscriptionId: "sub_B" });
  assertEquals(store.subscriptionsByUser.get(USER_ID)?.stripe_subscription_id, "sub_B");
  assertEquals(logs.length > 0, true);
});

Deno.test("17c. paid subscription takes over an admin grant row (null stripe_subscription_id)", async () => {
  const store = makeSeededStore();
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: null,
    cancel_at_period_end: false,
  });

  const sub = makeSubscription({
    id: "sub_paid_1",
    items: { data: [{ price: { id: "price_biz_monthly" }, current_period_start: 1, current_period_end: 2 }] },
    metadata: { user_id: USER_ID },
  });

  const result = await syncSubscriptionFromStripe(store, sub);
  assertEquals(result, { outcome: "synced", userId: USER_ID, status: "active", planId: BIZ_PLAN_ID, subscriptionId: "sub_paid_1" });
  assertEquals(store.subscriptionsByUser.get(USER_ID)?.stripe_subscription_id, "sub_paid_1");
});

Deno.test("17d. plan change pro -> business updates plan and clears overrides", async () => {
  const store = makeSeededStore();
  store.rolesByUser.set(USER_ID, "subscriber");
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_live_1",
    cancel_at_period_end: false,
  });
  store.overridesByUser.set(USER_ID, {
    max_profiles: 20,
    max_social_accounts: null,
    max_posts_per_month: null,
    max_posts_per_day: null,
    max_media_uploads_per_day: null,
  });

  const sub = makeSubscription({
    items: { data: [{ price: { id: "price_biz_monthly" }, current_period_start: 1, current_period_end: 2 }] },
  });

  const result = await syncSubscriptionFromStripe(store, sub);
  assertEquals(result, { outcome: "synced", userId: USER_ID, status: "active", planId: BIZ_PLAN_ID, subscriptionId: "sub_live_1" });
  assertEquals(store.overridesByUser.get(USER_ID)?.max_profiles, null);
});

Deno.test("18. coupon_id is written when hint has one and absent when null", async () => {
  const store = makeSeededStore();
  await syncSubscriptionFromStripe(
    store,
    makeSubscription({ metadata: { user_id: USER_ID } }),
    { couponId: COUPON_ID },
  );
  assertEquals(store.writesByUser.get(USER_ID)?.coupon_id, COUPON_ID);

  await syncSubscriptionFromStripe(
    store,
    makeSubscription({ metadata: { user_id: USER_ID } }),
    { couponId: null },
  );
  assertEquals("coupon_id" in store.writesByUser.get(USER_ID)!, false);
});

Deno.test("19. reconcileSubscription returning user_missing stops without mutating state", async () => {
  const store = makeSeededStore();
  store.missingUsers.add(USER_ID);

  const result = await syncSubscriptionFromStripe(store, makeSubscription({ metadata: { user_id: USER_ID } }));
  assertEquals(result, { outcome: "ignored", reason: "user_missing" });
  assertEquals(store.writesByUser.size, 0);
  assertEquals(store.rolesByUser.get(USER_ID), "user");
  assertEquals(store.overridesByUser.size, 0);
});

Deno.test("20. reconcileSubscription throw propagates without partial role or quota mutations", async () => {
  const store = makeSeededStore();
  store.failOn("reconcileSubscription", new Error("reconcileSubscription failed: 23503"));

  await assertRejects(
    () => syncSubscriptionFromStripe(store, makeSubscription({ metadata: { user_id: USER_ID } })),
    Error,
    "23503",
  );
  assertEquals(store.writesByUser.size, 0);
  assertEquals(store.rolesByUser.get(USER_ID), "user");
  assertEquals(store.overridesByUser.size, 0);
});

Deno.test("21. stale hintPlanId falls through to valid subscription metadata plan_id", async () => {
  const store = makeSeededStore();
  const staleHintPlanId = "00000000-0000-4000-8000-000000009999";

  const resolved = await resolvePlanIdFromPriceOrMetadata(
    store,
    makeSubscription({
      items: { data: [{ price: { id: "price_unknown" }, current_period_start: 1, current_period_end: 2 }] },
      metadata: { user_id: USER_ID, plan_id: BIZ_PLAN_ID },
    }),
    staleHintPlanId,
  );

  assertEquals(resolved, BIZ_PLAN_ID);
});

Deno.test("22. unknown Stripe status (paused) on linked subscription maps to expired and demotes", async () => {
  const store = makeSeededStore();
  store.rolesByUser.set(USER_ID, "subscriber");
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_live_1",
    cancel_at_period_end: false,
  });

  const result = await syncSubscriptionFromStripe(store, makeSubscription({ status: "paused" }));
  assertEquals(result, { outcome: "synced", userId: USER_ID, status: "expired", planId: PRO_PLAN_ID, subscriptionId: "sub_live_1" });
  assertEquals(store.rolesByUser.get(USER_ID), "user");
  assertEquals(store.overridesByUser.get(USER_ID)?.max_profiles, null);
});

Deno.test("23. replacement sub with unresolvable plan does not fall back to previous sub plan_id", async () => {
  const store = makeSeededStore();
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "cancelled",
    stripe_subscription_id: "sub_old_cancelled",
    cancel_at_period_end: false,
  });

  await assertRejects(
    () =>
      syncSubscriptionFromStripe(
        store,
        makeSubscription({
          id: "sub_new_unknown",
          items: { data: [{ price: { id: "price_unknown" }, current_period_start: 1, current_period_end: 2 }] },
          metadata: { user_id: USER_ID },
        }),
      ),
    Error,
    "plan_unresolved",
  );
});

Deno.test("24. Item 6: refuses to overwrite an active linked subscription when Stripe says it is still active", async () => {
  const store = makeSeededStore();
  store.rolesByUser.set(USER_ID, "subscriber");
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_A",
    cancel_at_period_end: false,
  });
  const lookup: StripeSubscriptionLookup = {
    retrieveSubscription: (id) =>
      Promise.resolve(id === "sub_A" ? makeSubscription({ id: "sub_A", status: "active" }) : null),
    listCustomerSubscriptions: () => Promise.resolve([]),
  };

  const result = await syncSubscriptionFromStripe(
    store,
    makeSubscription({ id: "sub_B", status: "active", metadata: { user_id: USER_ID } }),
    {},
    undefined,
    lookup,
  );

  assertEquals(result, { outcome: "ignored", reason: "not_current_subscription" });
  assertEquals(store.subscriptionsByUser.get(USER_ID)?.stripe_subscription_id, "sub_A");
});

Deno.test("25. Item 6: relinks to new subscription when Stripe confirms previously linked subscription is canceled", async () => {
  const store = makeSeededStore();
  store.rolesByUser.set(USER_ID, "subscriber");
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_A",
    cancel_at_period_end: false,
  });
  const lookup: StripeSubscriptionLookup = {
    retrieveSubscription: (id) =>
      Promise.resolve(id === "sub_A" ? makeSubscription({ id: "sub_A", status: "canceled" }) : null),
    listCustomerSubscriptions: () => Promise.resolve([]),
  };

  const result = await syncSubscriptionFromStripe(
    store,
    makeSubscription({
      id: "sub_B",
      status: "active",
      items: { data: [{ price: { id: "price_biz_monthly" }, current_period_start: 1, current_period_end: 2 }] },
      metadata: { user_id: USER_ID },
    }),
    {},
    undefined,
    lookup,
  );

  assertEquals(result, { outcome: "synced", userId: USER_ID, status: "active", planId: BIZ_PLAN_ID, subscriptionId: "sub_B" });
  assertEquals(store.subscriptionsByUser.get(USER_ID)?.stripe_subscription_id, "sub_B");
});

Deno.test("26. Item 6: cancelling linked sub relinks to remaining entitling customer subscription instead of demoting", async () => {
  const store = makeSeededStore();
  store.rolesByUser.set(USER_ID, "subscriber");
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_A",
    cancel_at_period_end: false,
  });
  const remainingSub = makeSubscription({
    id: "sub_B",
    status: "trialing",
    items: { data: [{ price: { id: "price_biz_monthly" }, current_period_start: 10, current_period_end: 20 }] },
    metadata: { user_id: USER_ID },
  });
  const lookup: StripeSubscriptionLookup = {
    retrieveSubscription: () => Promise.resolve(null),
    listCustomerSubscriptions: () =>
      Promise.resolve([
        makeSubscription({ id: "sub_A", status: "canceled" }),
        remainingSub,
      ]),
  };

  const result = await syncSubscriptionFromStripe(
    store,
    makeSubscription({ id: "sub_A", status: "canceled", customer: "cus_123" }),
    {},
    undefined,
    lookup,
  );

  assertEquals(result, { outcome: "synced", userId: USER_ID, status: "active", planId: BIZ_PLAN_ID, subscriptionId: "sub_B" });
  assertEquals(store.subscriptionsByUser.get(USER_ID)?.stripe_subscription_id, "sub_B");
  assertEquals(store.rolesByUser.get(USER_ID), "subscriber");
});

Deno.test("27. coupon preserved on renewal (couponId undefined) and cleared on explicit null", async () => {
  const store = makeSeededStore();
  await syncSubscriptionFromStripe(
    store,
    makeSubscription({ metadata: { user_id: USER_ID } }),
    { couponId: COUPON_ID },
  );
  assertEquals(store.writesByUser.get(USER_ID)?.coupon_id, COUPON_ID);

  // Undefined couponId (e.g., invoice.paid / customer.subscription.updated) preserves existing coupon.
  await syncSubscriptionFromStripe(
    store,
    makeSubscription({ metadata: { user_id: USER_ID } }),
    {},
  );
  assertEquals(store.writesByUser.get(USER_ID)?.coupon_id, COUPON_ID);

  // Explicit null (e.g., new checkout with no coupon) clears coupon.
  await syncSubscriptionFromStripe(
    store,
    makeSubscription({ metadata: { user_id: USER_ID } }),
    { couponId: null },
  );
  assertEquals("coupon_id" in store.writesByUser.get(USER_ID)!, false);
});

Deno.test("28. relink passes expectedCurrentSubscriptionId (sub_A) and refuses if sub_C took over concurrently", async () => {
  const store = makeSeededStore();
  store.rolesByUser.set(USER_ID, "subscriber");
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_A",
    cancel_at_period_end: false,
  });

  const lookup: StripeSubscriptionLookup = {
    // deno-lint-ignore require-await
    retrieveSubscription: async (id) => {
      if (id === "sub_A") {
        // Concurrent request installed sub_C while we checked sub_A in Stripe!
        store.subscriptionsByUser.set(USER_ID, {
          user_id: USER_ID,
          plan_id: BIZ_PLAN_ID,
          status: "active",
          stripe_subscription_id: "sub_C",
          cancel_at_period_end: false,
        });
        return makeSubscription({ id: "sub_A", status: "canceled" });
      }
      return null;
    },
    listCustomerSubscriptions: () => Promise.resolve([]),
  };

  const res = await syncSubscriptionFromStripe(
    store,
    makeSubscription({ id: "sub_B", status: "active", metadata: { user_id: USER_ID } }),
    {},
    undefined,
    lookup,
  );

  assertEquals(res, { outcome: "ignored", reason: "not_current_subscription" });
  assertEquals(store.subscriptionsByUser.get(USER_ID)?.stripe_subscription_id, "sub_C");
});

Deno.test("29. monotonic snapshot: older snapshotAt returns ignored stale_snapshot leaving newer state intact", async () => {
  const store = makeSeededStore();
  await syncSubscriptionFromStripe(
    store,
    makeSubscription({ id: "sub_live_1", status: "active", metadata: { user_id: USER_ID } }),
    { snapshotAt: "2026-12-02T10:05:00.000Z" },
  );

  const staleRes = await syncSubscriptionFromStripe(
    store,
    makeSubscription({ id: "sub_live_1", status: "past_due", metadata: { user_id: USER_ID } }),
    { snapshotAt: "2026-12-02T10:02:00.000Z" },
  );

  assertEquals(staleRes, { outcome: "ignored", reason: "stale_snapshot" });
  assertEquals(store.subscriptionsByUser.get(USER_ID)?.status, "active");
});

Deno.test("30. replacement ranking uses Basil item period_end and deterministic id tie-breaker", async () => {
  const store = makeSeededStore();
  store.rolesByUser.set(USER_ID, "subscriber");
  store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_A",
    cancel_at_period_end: false,
  });

  const subEarlierItem = makeSubscription({
    id: "sub_Z_shorter",
    status: "active",
    items: { data: [{ price: { id: "price_pro_monthly" }, current_period_start: 100, current_period_end: 200 }] },
    metadata: { user_id: USER_ID },
  });
  const subLongerItem = makeSubscription({
    id: "sub_B_longer",
    status: "active",
    items: { data: [{ price: { id: "price_biz_monthly" }, current_period_start: 100, current_period_end: 500 }] },
    metadata: { user_id: USER_ID },
  });

  const lookup: StripeSubscriptionLookup = {
    retrieveSubscription: () => Promise.resolve(null),
    listCustomerSubscriptions: () => Promise.resolve([subEarlierItem, subLongerItem]),
  };

  const res = await syncSubscriptionFromStripe(
    store,
    makeSubscription({ id: "sub_A", status: "canceled", customer: "cus_123" }),
    {},
    undefined,
    lookup,
  );

  assertEquals(res, {
    outcome: "synced",
    userId: USER_ID,
    status: "active",
    planId: BIZ_PLAN_ID,
    subscriptionId: "sub_B_longer",
  });
});
