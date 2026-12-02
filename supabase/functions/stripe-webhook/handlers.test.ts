import { assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  handleStripeEvent,
  MAX_INCOMPLETE_CHECKOUT_ATTEMPTS,
  type HandlerDeps,
  type StripeEventLike,
} from "./handlers.ts";
import type { StripeSubscriptionLike } from "./metadata.ts";
import { FakeSubscriptionStore } from "./subscriptionStoreFake.ts";

const USER_ID = "f54f150c-1111-4111-8111-111111111111";
const REFERRER_ID = "aaaaaaaa-1111-4111-8111-111111111111";
const PRO_PLAN_ID = "11111111-1111-4111-8111-111111111111";
const COUPON_ID = "33333333-3333-4333-8333-333333333333";

interface SentEmail {
  type: string;
  userId: string;
  data: Record<string, unknown>;
}

function makeSub(overrides: Partial<StripeSubscriptionLike> = {}): StripeSubscriptionLike {
  return {
    id: "sub_live_1",
    status: "active",
    customer: "cus_live_1",
    cancel_at_period_end: false,
    metadata: { user_id: USER_ID, plan_id: PRO_PLAN_ID },
    items: {
      data: [
        {
          price: { id: "price_pro_monthly" },
          current_period_start: 1796086538,
          current_period_end: 1798764938,
        },
      ],
    },
    ...overrides,
  };
}

function makeEnv() {
  const store = new FakeSubscriptionStore();
  store.plans.add(PRO_PLAN_ID);
  store.prices.set("price_pro_monthly", PRO_PLAN_ID);
  store.rolesByUser.set(USER_ID, "user");

  const subscriptions = new Map<string, StripeSubscriptionLike>();
  const retrievedIds: string[] = [];
  const emails: SentEmail[] = [];
  const logs: string[] = [];
  let retrieveError: Error | null = null;
  let emailError: Error | null = null;

  const deps: HandlerDeps = {
    store,
    // deno-lint-ignore require-await
    retrieveSubscription: async (id: string) => {
      retrievedIds.push(id);
      if (retrieveError) throw retrieveError;
      const sub = subscriptions.get(id);
      if (!sub) throw new Error(`Missing test subscription ${id}`);
      return sub;
    },
    // deno-lint-ignore require-await
    sendEmail: async (type, userId, data) => {
      if (emailError) throw emailError;
      emails.push({ type, userId, data });
    },
    log: (step) => logs.push(step),
  };

  return {
    store,
    subscriptions,
    retrievedIds,
    emails,
    logs,
    deps,
    setRetrieveError: (err: Error | null) => {
      retrieveError = err;
    },
    setEmailError: (err: Error | null) => {
      emailError = err;
    },
  };
}

function makeEvent(
  type: string,
  object: Record<string, unknown>,
  previousAttributes?: Record<string, unknown>,
): StripeEventLike {
  return {
    id: `evt_${type}`,
    type,
    data: { object, previous_attributes: previousAttributes },
  };
}

Deno.test("1. checkout.session.completed with live metadata shape writes row without coupon_id, skips referral lookup, sends welcome email", async () => {
  const env = makeEnv();
  env.subscriptions.set("sub_live_1", makeSub());

  const event = makeEvent("checkout.session.completed", {
    id: "cs_1",
    mode: "subscription",
    subscription: "sub_live_1",
    client_reference_id: null,
    metadata: {
      user_id: USER_ID,
      plan_id: PRO_PLAN_ID,
      plan_slug: "pro",
      plan_name: "Pro",
      price_type: "monthly",
      coupon_id: "",
      referral_code: "",
    },
  });

  const res = await handleStripeEvent(env.deps, event);
  assertEquals(res, { outcome: "processed", userId: USER_ID });
  const write = env.store.writesByUser.get(USER_ID)!;
  assertEquals("coupon_id" in write, false);
  assertEquals(env.store.calls.includes("findReferrerId"), false);
  assertEquals(env.emails, [{ type: "subscription_created", userId: USER_ID, data: { plan_name: "Pro" } }]);
});

Deno.test("2. customer.subscription.created first, then checkout.session.completed: row converged, welcome email and referral run once", async () => {
  const env = makeEnv();
  env.store.referrersByCode.set("FRIEND10", REFERRER_ID);
  env.subscriptions.set("sub_live_1", makeSub());

  const subCreated = makeEvent("customer.subscription.created", { id: "sub_live_1" });
  const r1 = await handleStripeEvent(env.deps, subCreated);
  assertEquals(r1, { outcome: "processed", userId: USER_ID });
  assertEquals(env.emails.length, 0);
  assertEquals(env.store.referrals.length, 0);

  const checkoutDone = makeEvent("checkout.session.completed", {
    id: "cs_1",
    mode: "subscription",
    subscription: "sub_live_1",
    metadata: {
      user_id: USER_ID,
      plan_id: PRO_PLAN_ID,
      plan_name: "Pro",
      referral_code: "FRIEND10",
    },
  });
  const r2 = await handleStripeEvent(env.deps, checkoutDone);
  assertEquals(r2, { outcome: "processed", userId: USER_ID });
  assertEquals(env.emails.length, 1);
  assertEquals(env.store.referrals.length, 1);
});

Deno.test("3. checkout with mode: payment is ignored without retrieving subscription", async () => {
  const env = makeEnv();
  const res = await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.completed", { id: "cs_pay", mode: "payment" }),
  );
  assertEquals(res.outcome, "ignored");
  assertEquals(env.retrievedIds.length, 0);
});

Deno.test("4. checkout without user_id or with non-UUID plan_id returns ignored: missing_metadata", async () => {
  const env = makeEnv();
  const r1 = await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.completed", {
      mode: "subscription",
      subscription: "sub_1",
      metadata: { plan_id: PRO_PLAN_ID },
    }),
  );
  assertEquals(r1, { outcome: "ignored", reason: "missing_metadata" });

  const r2 = await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.completed", {
      mode: "subscription",
      subscription: "sub_1",
      metadata: { user_id: USER_ID, plan_id: "not-a-uuid" },
    }),
  );
  assertEquals(r2, { outcome: "ignored", reason: "missing_metadata" });
});

Deno.test("5. checkout with non-existent coupon_id UUID writes without coupon_id", async () => {
  const env = makeEnv();
  env.subscriptions.set("sub_live_1", makeSub());

  await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.completed", {
      mode: "subscription",
      subscription: "sub_live_1",
      metadata: { user_id: USER_ID, plan_id: PRO_PLAN_ID, coupon_id: COUPON_ID },
    }),
  );
  assertEquals("coupon_id" in env.store.writesByUser.get(USER_ID)!, false);
});

Deno.test("6. checkout referral records valid referrer and skips self-referral", async () => {
  const env = makeEnv();
  env.store.referrersByCode.set("SELF", USER_ID);
  env.store.referrersByCode.set("OTHER", REFERRER_ID);
  env.subscriptions.set("sub_live_1", makeSub());

  await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.completed", {
      id: "cs_self",
      mode: "subscription",
      subscription: "sub_live_1",
      metadata: { user_id: USER_ID, plan_id: PRO_PLAN_ID, referral_code: "SELF" },
    }),
  );
  assertEquals(env.store.referrals.length, 0);

  await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.completed", {
      id: "cs_other",
      mode: "subscription",
      subscription: "sub_live_1",
      metadata: { user_id: USER_ID, plan_id: PRO_PLAN_ID, referral_code: "OTHER" },
    }),
  );
  assertEquals(env.store.referrals, [
    {
      referrerId: REFERRER_ID,
      referredUserId: USER_ID,
      referralCode: "OTHER",
      checkoutSessionId: "cs_other",
    },
  ]);
});

Deno.test("7. failing recordReferral or sendEmail does not fail the event", async () => {
  const env = makeEnv();
  env.store.referrersByCode.set("OTHER", REFERRER_ID);
  env.store.failOn("recordReferral", new Error("23505 duplicate referral"));
  env.setEmailError(new Error("Resend 502"));
  env.subscriptions.set("sub_live_1", makeSub());

  const res = await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.completed", {
      id: "cs_err",
      mode: "subscription",
      subscription: "sub_live_1",
      metadata: { user_id: USER_ID, plan_id: PRO_PLAN_ID, referral_code: "OTHER" },
    }),
  );
  assertEquals(res, { outcome: "processed", userId: USER_ID });
});

Deno.test("8. out-of-order deleted before checkout: both ignored, nothing written, no welcome email", async () => {
  const env = makeEnv();
  env.subscriptions.set("sub_live_1", makeSub({ status: "canceled" }));

  const r1 = await handleStripeEvent(
    env.deps,
    makeEvent("customer.subscription.deleted", { id: "sub_live_1" }),
  );
  assertEquals(r1, { outcome: "ignored", reason: "not_current_subscription" });

  const r2 = await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.completed", {
      mode: "subscription",
      subscription: "sub_live_1",
      metadata: { user_id: USER_ID, plan_id: PRO_PLAN_ID },
    }),
  );
  assertEquals(r2.outcome, "ignored");
  assertEquals(env.store.writesByUser.size, 0);
  assertEquals(env.emails.length, 0);
});

Deno.test("9. customer.subscription.updated sends cancellation email only when cancel_at_period_end transitions false -> true", async () => {
  const env = makeEnv();
  env.subscriptions.set("sub_live_1", makeSub({ cancel_at_period_end: true }));

  await handleStripeEvent(
    env.deps,
    makeEvent("customer.subscription.updated", { id: "sub_live_1" }, { cancel_at_period_end: false }),
  );
  assertEquals(env.emails.length, 1);
  assertEquals(env.emails[0].type, "subscription_cancelled");
  assertEquals(typeof env.emails[0].data.end_date, "string");

  await handleStripeEvent(
    env.deps,
    makeEvent("customer.subscription.updated", { id: "sub_live_1" }, {}),
  );
  assertEquals(env.emails.length, 1);
});

Deno.test("10. invoice.paid advances period on renewal and returns past_due to active", async () => {
  const env = makeEnv();
  env.store.rolesByUser.set(USER_ID, "subscriber");
  env.store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "past_due",
    stripe_subscription_id: "sub_live_1",
    cancel_at_period_end: false,
  });
  const renewedEnd = 1801443338;
  env.subscriptions.set(
    "sub_live_1",
    makeSub({
      status: "active",
      items: {
        data: [
          {
            price: { id: "price_pro_monthly" },
            current_period_start: 1798764938,
            current_period_end: renewedEnd,
          },
        ],
      },
    }),
  );

  const res = await handleStripeEvent(
    env.deps,
    makeEvent("invoice.paid", {
      id: "in_1",
      parent: { subscription_details: { subscription: "sub_live_1" } },
    }),
  );
  assertEquals(res, { outcome: "processed", userId: USER_ID });
  assertEquals(env.store.writesByUser.get(USER_ID)?.status, "active");
  assertEquals(
    env.store.writesByUser.get(USER_ID)?.current_period_end,
    new Date(renewedEnd * 1000).toISOString(),
  );
});

Deno.test("11. invoice.paid without subscription is ignored as not_a_subscription_invoice", async () => {
  const env = makeEnv();
  const res = await handleStripeEvent(env.deps, makeEvent("invoice.paid", { id: "in_credits" }));
  assertEquals(res, { outcome: "ignored", reason: "not_a_subscription_invoice" });
  assertEquals(env.retrievedIds.length, 0);
});

Deno.test("12. invoice.payment_failed sets past_due, sends payment_failed email, keeps subscriber role", async () => {
  const env = makeEnv();
  env.store.rolesByUser.set(USER_ID, "subscriber");
  env.store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_live_1",
    cancel_at_period_end: false,
  });
  env.subscriptions.set("sub_live_1", makeSub({ status: "past_due" }));

  const res = await handleStripeEvent(
    env.deps,
    makeEvent("invoice.payment_failed", { id: "in_fail", subscription: "sub_live_1" }),
  );
  assertEquals(res, { outcome: "processed", userId: USER_ID });
  assertEquals(env.store.writesByUser.get(USER_ID)?.status, "past_due");
  assertEquals(env.store.rolesByUser.get(USER_ID), "subscriber");
  assertEquals(env.emails, [{ type: "payment_failed", userId: USER_ID, data: {} }]);
});

Deno.test("13. invoice.payment_succeeded is ignored as handled_by_invoice_paid without retrieving", async () => {
  const env = makeEnv();
  const res = await handleStripeEvent(
    env.deps,
    makeEvent("invoice.payment_succeeded", { id: "in_1", subscription: "sub_live_1" }),
  );
  assertEquals(res, { outcome: "ignored", reason: "handled_by_invoice_paid" });
  assertEquals(env.retrievedIds.length, 0);
});

Deno.test("14. unknown event type is ignored as unhandled_type", async () => {
  const env = makeEnv();
  const res = await handleStripeEvent(env.deps, makeEvent("payment_intent.succeeded", { id: "pi_1" }));
  assertEquals(res, { outcome: "ignored", reason: "unhandled_type" });
});

Deno.test("15. retrieveSubscription throw propagates", async () => {
  const env = makeEnv();
  env.setRetrieveError(new Error("Stripe 503"));
  await assertRejects(
    () => handleStripeEvent(env.deps, makeEvent("invoice.paid", { subscription: "sub_live_1" })),
    Error,
    "Stripe 503",
  );
});

Deno.test("16. uses live subscription from retrieveSubscription, not event snapshot", async () => {
  const env = makeEnv();
  env.store.rolesByUser.set(USER_ID, "subscriber");
  env.store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_live_1",
    cancel_at_period_end: false,
  });
  // Live Stripe returns canceled even though event snapshot says active
  env.subscriptions.set("sub_live_1", makeSub({ status: "canceled" }));

  const res = await handleStripeEvent(
    env.deps,
    makeEvent("customer.subscription.updated", { id: "sub_live_1", status: "active" }),
  );
  assertEquals(res, { outcome: "processed", userId: USER_ID });
  assertEquals(env.store.writesByUser.get(USER_ID)?.status, "cancelled");
});

Deno.test("17. checkout.session.async_payment_succeeded activates subscription, records referral, and sends welcome email", async () => {
  const env = makeEnv();
  env.store.referrersByCode.set("FRIEND10", REFERRER_ID);
  env.subscriptions.set("sub_live_1", makeSub());

  const res = await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.async_payment_succeeded", {
      id: "cs_async_17",
      mode: "subscription",
      subscription: "sub_live_1",
      metadata: {
        user_id: USER_ID,
        plan_id: PRO_PLAN_ID,
        plan_name: "Pro",
        referral_code: "FRIEND10",
      },
    }),
  );

  assertEquals(res, { outcome: "processed", userId: USER_ID });
  assertEquals(env.store.writesByUser.get(USER_ID)?.status, "active");
  assertEquals(env.store.referrals.length, 1);
  assertEquals(env.emails, [{ type: "subscription_created", userId: USER_ID, data: { plan_name: "Pro" } }]);
});

Deno.test("18. checkout with incomplete subscription retries below cap and ignores at MAX_INCOMPLETE_CHECKOUT_ATTEMPTS", async () => {
  const env = makeEnv();
  env.subscriptions.set("sub_live_1", makeSub({ status: "incomplete" }));
  const sessionObj = {
    id: "cs_incomplete_18",
    mode: "subscription",
    subscription: "sub_live_1",
    metadata: { user_id: USER_ID, plan_id: PRO_PLAN_ID },
  };

  await assertRejects(
    () => handleStripeEvent(env.deps, makeEvent("checkout.session.completed", sessionObj), 1),
    Error,
    "checkout_subscription_incomplete_retry",
  );
  assertEquals(env.store.writesByUser.size, 0);

  const capped = await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.completed", sessionObj),
    MAX_INCOMPLETE_CHECKOUT_ATTEMPTS,
  );
  assertEquals(capped, {
    outcome: "ignored",
    reason: "subscription_still_incomplete",
    userId: USER_ID,
  });
});

Deno.test("19. checkout syncing a non-entitling (cancelled) subscription skips referral and welcome email", async () => {
  const env = makeEnv();
  env.store.referrersByCode.set("FRIEND10", REFERRER_ID);
  env.store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_live_1",
    cancel_at_period_end: false,
  });
  env.subscriptions.set("sub_live_1", makeSub({ status: "canceled" }));

  const res = await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.completed", {
      id: "cs_cancelled_19",
      mode: "subscription",
      subscription: "sub_live_1",
      metadata: {
        user_id: USER_ID,
        plan_id: PRO_PLAN_ID,
        plan_name: "Pro",
        referral_code: "FRIEND10",
      },
    }),
  );

  assertEquals(res, { outcome: "processed", userId: USER_ID });
  assertEquals(env.store.referrals.length, 0);
  assertEquals(env.emails.length, 0);
});

Deno.test("20. invoice.payment_failed skips payment_failed email when live subscription is active", async () => {
  const env = makeEnv();
  env.store.rolesByUser.set(USER_ID, "subscriber");
  env.store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_live_1",
    cancel_at_period_end: false,
  });
  env.subscriptions.set("sub_live_1", makeSub({ status: "active" }));

  const res = await handleStripeEvent(
    env.deps,
    makeEvent("invoice.payment_failed", { id: "in_stale_fail", subscription: "sub_live_1" }),
  );

  assertEquals(res, { outcome: "processed", userId: USER_ID });
  assertEquals(env.emails.length, 0);
});

Deno.test("21. checkout.session.completed + async_payment_succeeded sharing session.id run referral and email only once", async () => {
  const env = makeEnv();
  env.store.referrersByCode.set("FRIEND10", REFERRER_ID);
  env.subscriptions.set("sub_live_1", makeSub({ status: "active" }));

  const sharedSession = {
    id: "cs_shared_async",
    mode: "subscription",
    subscription: "sub_live_1",
    metadata: {
      user_id: USER_ID,
      plan_id: PRO_PLAN_ID,
      plan_name: "Pro",
      referral_code: "FRIEND10",
    },
  };

  await handleStripeEvent(env.deps, makeEvent("checkout.session.completed", sharedSession));
  await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.async_payment_succeeded", sharedSession),
  );

  assertEquals(env.store.referrals.length, 1);
  assertEquals(env.emails.length, 1);
});

Deno.test("22. replacement relink during cancelled checkout/invoice does not fire side effects for the replacement subscription", async () => {
  const env = makeEnv();
  env.store.referrersByCode.set("FRIEND10", REFERRER_ID);
  env.store.rolesByUser.set(USER_ID, "subscriber");
  env.store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_ended",
    cancel_at_period_end: false,
  });

  const endedSub = makeSub({ id: "sub_ended", status: "canceled", customer: "cus_live_1" });
  const replacementSub = makeSub({ id: "sub_replacement", status: "past_due", customer: "cus_live_1" });
  env.subscriptions.set("sub_ended", endedSub);
  env.deps.lookup = {
    retrieveSubscription: () => Promise.resolve(null),
    listCustomerSubscriptions: () => Promise.resolve([endedSub, replacementSub]),
  };

  const checkoutRes = await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.completed", {
      id: "cs_ended",
      mode: "subscription",
      subscription: "sub_ended",
      metadata: {
        user_id: USER_ID,
        plan_id: PRO_PLAN_ID,
        plan_name: "Pro",
        referral_code: "FRIEND10",
      },
    }),
  );

  assertEquals(checkoutRes, { outcome: "processed", userId: USER_ID });
  assertEquals(env.store.writesByUser.get(USER_ID)?.stripe_subscription_id, "sub_replacement");
  assertEquals(env.store.referrals.length, 0);
  assertEquals(env.emails.length, 0);

  // Reset user back to sub_ended and test invoice.payment_failed replacement to past_due sub_replacement
  env.store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_subscription_id: "sub_ended",
    cancel_at_period_end: false,
  });
  const failRes = await handleStripeEvent(
    env.deps,
    makeEvent("invoice.payment_failed", { id: "in_old_sub", subscription: "sub_ended" }),
  );
  assertEquals(failRes, { outcome: "processed", userId: USER_ID });
  assertEquals(env.emails.length, 0);
});

Deno.test("23. checkout encountering stale_snapshot skips overwrite, preserves coupon_id, and runs referral and welcome email once", async () => {
  const env = makeEnv();
  env.store.coupons.add(COUPON_ID);
  env.store.referrersByCode.set("FRIEND10", REFERRER_ID);
  env.store.rolesByUser.set(USER_ID, "subscriber");
  env.store.subscriptionsByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_customer_id: "cus_live_1",
    stripe_subscription_id: "sub_live_1",
    stripe_snapshot_at: "2099-01-01T00:00:00.000Z",
    cancel_at_period_end: false,
  });
  env.store.writesByUser.set(USER_ID, {
    user_id: USER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_customer_id: "cus_live_1",
    stripe_subscription_id: "sub_live_1",
    current_period_start: "2026-12-01T00:00:00.000Z",
    current_period_end: "2027-01-01T00:00:00.000Z",
    cancel_at_period_end: false,
  });
  env.subscriptions.set("sub_live_1", makeSub());

  const res = await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.completed", {
      id: "cs_stale_checkout",
      mode: "subscription",
      subscription: "sub_live_1",
      metadata: {
        user_id: USER_ID,
        plan_id: PRO_PLAN_ID,
        plan_name: "Pro",
        coupon_id: COUPON_ID,
        referral_code: "FRIEND10",
      },
    }),
  );

  assertEquals(res, { outcome: "processed", userId: USER_ID });
  assertEquals(env.store.writesByUser.get(USER_ID)?.coupon_id, COUPON_ID);
  assertEquals(
    env.store.subscriptionsByUser.get(USER_ID)?.stripe_snapshot_at,
    "2099-01-01T00:00:00.000Z",
  );
  assertEquals(env.store.referrals.length, 1);
  assertEquals(env.emails, [{ type: "subscription_created", userId: USER_ID, data: { plan_name: "Pro" } }]);
});

Deno.test("24. transient failure of referral or welcome email allows subsequent checkout delivery to complete missed work", async () => {
  const env = makeEnv();
  env.store.referrersByCode.set("FRIEND10", REFERRER_ID);
  env.store.failOn("recordReferral", new Error("transient db error"));
  env.setEmailError(new Error("Resend 503"));
  env.subscriptions.set("sub_live_1", makeSub());

  const session = {
    id: "cs_retry_effects",
    mode: "subscription",
    subscription: "sub_live_1",
    metadata: {
      user_id: USER_ID,
      plan_id: PRO_PLAN_ID,
      plan_name: "Pro",
      referral_code: "FRIEND10",
    },
  };

  const first = await handleStripeEvent(env.deps, makeEvent("checkout.session.completed", session));
  assertEquals(first, { outcome: "processed", userId: USER_ID });
  assertEquals(env.store.referrals.length, 0);
  assertEquals(env.emails.length, 0);

  env.store.clearFailure("recordReferral");
  env.setEmailError(null);

  const second = await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.async_payment_succeeded", session),
  );
  assertEquals(second, { outcome: "processed", userId: USER_ID });
  assertEquals(env.store.referrals.length, 1);
  assertEquals(env.emails.length, 1);

  // Third replay does not duplicate already completed referral or welcome email.
  await handleStripeEvent(env.deps, makeEvent("checkout.session.completed", session));
  assertEquals(env.store.referrals.length, 1);
  assertEquals(env.emails.length, 1);
});

Deno.test("25. checkout refuses coupon, referral, and welcome email when reconciled owner differs from metadata user_id", async () => {
  const OTHER_OWNER_ID = "bbbbbbbb-2222-4222-8222-222222222222";
  const env = makeEnv();
  env.store.coupons.add(COUPON_ID);
  env.store.referrersByCode.set("FRIEND10", REFERRER_ID);
  env.store.rolesByUser.set(OTHER_OWNER_ID, "subscriber");
  env.store.subscriptionsByUser.set(OTHER_OWNER_ID, {
    user_id: OTHER_OWNER_ID,
    plan_id: PRO_PLAN_ID,
    status: "active",
    stripe_customer_id: "cus_live_1",
    stripe_subscription_id: "sub_live_1",
    cancel_at_period_end: false,
  });
  env.subscriptions.set("sub_live_1", makeSub({ metadata: { user_id: OTHER_OWNER_ID, plan_id: PRO_PLAN_ID } }));

  const syncedRes = await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.completed", {
      id: "cs_mismatch_synced",
      mode: "subscription",
      subscription: "sub_live_1",
      metadata: {
        user_id: USER_ID,
        plan_id: PRO_PLAN_ID,
        plan_name: "Pro",
        coupon_id: COUPON_ID,
        referral_code: "FRIEND10",
      },
    }),
  );

  assertEquals(syncedRes, { outcome: "processed", userId: OTHER_OWNER_ID });
  assertEquals(env.store.writesByUser.has(USER_ID), false);
  assertEquals(env.store.writesByUser.get(OTHER_OWNER_ID)?.coupon_id, undefined);
  assertEquals(env.store.referrals.length, 0);
  assertEquals(env.emails.length, 0);
  assertEquals(
    env.logs.some((msg) => msg.includes("Refusing checkout side effects")),
    true,
  );

  // Also verify stale_snapshot with mismatching metadata refuses side effects.
  env.logs.length = 0;
  env.store.subscriptionsByUser.set(OTHER_OWNER_ID, {
    ...env.store.subscriptionsByUser.get(OTHER_OWNER_ID)!,
    stripe_snapshot_at: "2099-01-01T00:00:00.000Z",
  });
  const staleRes = await handleStripeEvent(
    env.deps,
    makeEvent("checkout.session.completed", {
      id: "cs_mismatch_stale",
      mode: "subscription",
      subscription: "sub_live_1",
      metadata: {
        user_id: USER_ID,
        plan_id: PRO_PLAN_ID,
        plan_name: "Pro",
        coupon_id: COUPON_ID,
        referral_code: "FRIEND10",
      },
    }),
  );

  assertEquals(staleRes, { outcome: "processed", userId: OTHER_OWNER_ID });
  assertEquals(env.store.writesByUser.get(OTHER_OWNER_ID)?.coupon_id, undefined);
  assertEquals(env.store.referrals.length, 0);
  assertEquals(env.emails.length, 0);
  assertEquals(
    env.logs.some((msg) => msg.includes("Refusing checkout side effects")),
    true,
  );
});
