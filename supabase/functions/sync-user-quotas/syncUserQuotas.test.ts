import { assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import type Stripe from "https://esm.sh/stripe@18.5.0";
import { syncUserQuotas } from "./syncUserQuotas.ts";

const PRO_PLAN_ID = "11111111-1111-4111-8111-111111111111";
const BIZ_PLAN_ID = "22222222-2222-4222-8222-222222222222";

interface Call {
  table: string;
  op: "upsert" | "select" | "update" | "insert";
  payload?: unknown;
}

interface FakeDbOptions {
  priceMap?: Record<string, string>;
  plans?: Record<string, { id: string; slug: string }>;
  roles?: Record<string, string>;
}

function fakeSupabase(opts: FakeDbOptions = {}) {
  const calls: Call[] = [];
  const priceMap = opts.priceMap ?? {
    "price_1TMF1W07RNvknHFcjDqtIPiG": PRO_PLAN_ID,
    "price_1TMF1a07RNvknHFcuZUDzZSb": PRO_PLAN_ID,
  };
  const plans = opts.plans ?? {
    [PRO_PLAN_ID]: { id: PRO_PLAN_ID, slug: "pro" },
    [BIZ_PLAN_ID]: { id: BIZ_PLAN_ID, slug: "business" },
  };
  const roles = { ...(opts.roles ?? {}) };

  const client = {
    rpc: (fn: string, args: Record<string, unknown>) => {
      if (fn !== "reconcile_stripe_subscription") {
        return Promise.resolve({ data: null, error: { code: "42883", message: `Unknown rpc ${fn}` } });
      }
      const userId = args.p_user_id as string;
      const status = args.p_status as string;
      calls.push({
        table: "user_subscriptions",
        op: "upsert",
        payload: {
          user_id: userId,
          plan_id: args.p_plan_id,
          status,
          stripe_customer_id: args.p_stripe_customer_id,
          stripe_subscription_id: args.p_stripe_subscription_id,
          current_period_start: args.p_current_period_start,
          current_period_end: args.p_current_period_end,
          cancel_at_period_end: args.p_cancel_at_period_end,
        },
      });
      if (status === "active" || status === "past_due") {
        if (roles[userId] !== "admin") {
          roles[userId] = "subscriber";
        }
      } else if (roles[userId] === "subscriber") {
        roles[userId] = "user";
      }
      return Promise.resolve({ data: "synced", error: null });
    },
    from: (table: string) => ({
      select: (_columns: string) => ({
        eq: (_col: string, val: string) => ({
          maybeSingle: () => {
            calls.push({ table, op: "select" });
            if (table === "subscription_plan_prices") {
              const planId = priceMap[val];
              return Promise.resolve({
                data: planId ? { plan_id: planId } : null,
                error: null,
              });
            }
            if (table === "subscription_plans") {
              const plan = plans[val];
              return Promise.resolve({ data: plan ?? null, error: null });
            }
            return Promise.resolve({ data: null, error: null });
          },
          limit: (_n: number) => ({
            maybeSingle: () => {
              calls.push({ table, op: "select" });
              if (table === "user_roles") {
                const role = roles[val];
                return Promise.resolve({
                  data: role ? { id: `role-${val}`, role } : null,
                  error: null,
                });
              }
              return Promise.resolve({ data: null, error: null });
            },
          }),
        }),
      }),
      upsert: (payload: unknown, _opts: unknown) => {
        calls.push({ table, op: "upsert", payload });
        return Promise.resolve({ error: null });
      },
      update: (payload: Record<string, unknown>) => ({
        eq: (_col1: string, userId: string) => ({
          eq: (_col2: string, expectedRole: string) => ({
            select: (_cols: string) => {
              calls.push({ table, op: "update", payload });
              if (table === "user_roles" && roles[userId] === expectedRole) {
                roles[userId] = payload.role as string;
                return Promise.resolve({ data: [{ id: `role-${userId}` }], error: null });
              }
              return Promise.resolve({ data: [], error: null });
            },
          }),
        }),
      }),
      insert: (payload: Record<string, unknown>) => {
        calls.push({ table, op: "insert", payload });
        if (table === "user_roles") {
          roles[payload.user_id as string] = payload.role as string;
        }
        return Promise.resolve({ error: null });
      },
    }),
  };
  return { client: client as unknown as SupabaseClient, calls, roles };
}

function fakeStripeWithActiveSubscription(
  priceId: string,
  opts: {
    status?: string;
    itemPeriod?: { start: number; end: number };
    metadata?: Record<string, string>;
  } = {},
) {
  const itemPeriod = opts.itemPeriod ?? { start: 1700000000, end: 1702592000 };
  return {
    customers: {
      // deno-lint-ignore require-await
      list: async (_args: unknown) => ({ data: [{ id: "cus_123" }] }),
    },
    subscriptions: {
      // deno-lint-ignore require-await
      list: async (args: { status?: string }) => {
        const wantedStatus = args?.status;
        const subStatus = opts.status ?? "active";
        if (wantedStatus && wantedStatus !== "all" && wantedStatus !== subStatus) {
          return { data: [] };
        }
        return {
          data: [
            {
              id: "sub_123",
              status: subStatus,
              metadata: opts.metadata ?? {},
              items: {
                data: [
                  {
                    price: { id: priceId },
                    current_period_start: itemPeriod.start,
                    current_period_end: itemPeriod.end,
                  },
                ],
              },
              cancel_at_period_end: false,
            },
          ],
        };
      },
    },
  } as unknown as Stripe;
}

function fakeStripeWithNoCustomer() {
  return {
    customers: {
      // deno-lint-ignore require-await
      list: async (_args: unknown) => ({ data: [] }),
    },
    subscriptions: {
      // deno-lint-ignore require-await
      list: async (_args: unknown) => ({ data: [] }),
    },
  } as unknown as Stripe;
}

Deno.test("syncUserQuotas repairs user_subscriptions with the resolved plan BEFORE clearing overrides (missed webhook)", async () => {
  const { client, calls, roles } = fakeSupabase({ roles: { "user-1": "user" } });
  const stripe = fakeStripeWithActiveSubscription("price_1TMF1W07RNvknHFcjDqtIPiG");

  const planSlug = await syncUserQuotas(client, stripe, "user-1", "user1@example.com");

  assertEquals(planSlug, "pro");
  assertEquals(roles["user-1"], "subscriber");

  const subUpsert = calls.find((c) => c.table === "user_subscriptions" && c.op === "upsert");
  const quotaUpsert = calls.find((c) => c.table === "user_quotas" && c.op === "upsert");

  if (!subUpsert) {
    throw new Error("syncUserQuotas never wrote user_subscriptions — the resolved plan never takes effect");
  }
  assertEquals((subUpsert.payload as Record<string, unknown>).plan_id, PRO_PLAN_ID);
  assertEquals((subUpsert.payload as Record<string, unknown>).status, "active");
  assertEquals((subUpsert.payload as Record<string, unknown>).user_id, "user-1");

  if (!quotaUpsert) {
    throw new Error("syncUserQuotas never cleared the per-user override");
  }

  const subIndex = calls.indexOf(subUpsert);
  const quotaIndex = calls.indexOf(quotaUpsert);
  if (subIndex === -1 || quotaIndex === -1 || subIndex >= quotaIndex) {
    throw new Error(
      `user_subscriptions must be repaired before user_quotas overrides are cleared (subIndex=${subIndex}, quotaIndex=${quotaIndex})`,
    );
  }
});

Deno.test("syncUserQuotas resolves promo price price_1TMF1a07RNvknHFcuZUDzZSb to pro", async () => {
  const { client, calls, roles } = fakeSupabase({ roles: { "user-promo": "user" } });
  const stripe = fakeStripeWithActiveSubscription("price_1TMF1a07RNvknHFcuZUDzZSb");

  const planSlug = await syncUserQuotas(client, stripe, "user-promo", "promo@example.com");

  assertEquals(planSlug, "pro");
  assertEquals(roles["user-promo"], "subscriber");
  const subUpsert = calls.find((c) => c.table === "user_subscriptions" && c.op === "upsert");
  assertEquals((subUpsert?.payload as Record<string, unknown>).plan_id, PRO_PLAN_ID);
});

Deno.test("syncUserQuotas falls back to subscription.metadata.plan_id when price is unmapped", async () => {
  const { client, calls } = fakeSupabase();
  const stripe = fakeStripeWithActiveSubscription("price_unmapped", {
    metadata: { plan_id: BIZ_PLAN_ID },
  });

  const planSlug = await syncUserQuotas(client, stripe, "user-meta", "meta@example.com");
  assertEquals(planSlug, "business");
  const subUpsert = calls.find((c) => c.table === "user_subscriptions" && c.op === "upsert");
  assertEquals((subUpsert?.payload as Record<string, unknown>).plan_id, BIZ_PLAN_ID);
});

Deno.test("syncUserQuotas never demotes or overwrites an admin role", async () => {
  const { client, roles } = fakeSupabase({ roles: { "admin-1": "admin" } });
  const stripe = fakeStripeWithActiveSubscription("price_1TMF1W07RNvknHFcjDqtIPiG");

  const planSlug = await syncUserQuotas(client, stripe, "admin-1", "admin@example.com");
  assertEquals(planSlug, "pro");
  assertEquals(roles["admin-1"], "admin");
});

Deno.test("syncUserQuotas writes nothing to user_subscriptions for a free (no Stripe subscription) user", async () => {
  const { client, calls } = fakeSupabase();
  const stripe = fakeStripeWithNoCustomer();

  const planSlug = await syncUserQuotas(client, stripe, "user-2", "user2@example.com");

  assertEquals(planSlug, "free");
  const subUpsert = calls.find((c) => c.table === "user_subscriptions" && c.op === "upsert");
  assertEquals(subUpsert, undefined);

  const quotaUpsert = calls.find((c) => c.table === "user_quotas" && c.op === "upsert");
  if (!quotaUpsert) {
    throw new Error("syncUserQuotas never cleared the per-user override for a free user");
  }
});

Deno.test("syncUserQuotas treats a past_due Stripe subscription as entitled, same as active", async () => {
  const { client, calls } = fakeSupabase();
  const stripe = fakeStripeWithActiveSubscription("price_1TMF1W07RNvknHFcjDqtIPiG", {
    status: "past_due",
  });

  const planSlug = await syncUserQuotas(client, stripe, "user-3", "user3@example.com");

  assertEquals(planSlug, "pro");

  const subUpsert = calls.find((c) => c.table === "user_subscriptions" && c.op === "upsert");
  if (!subUpsert) {
    throw new Error(
      "syncUserQuotas never wrote user_subscriptions for a past_due customer - dunning customer stranded on free",
    );
  }
  assertEquals((subUpsert.payload as Record<string, unknown>).plan_id, PRO_PLAN_ID);
  assertEquals((subUpsert.payload as Record<string, unknown>).status, "past_due");
});

Deno.test("syncUserQuotas reads the billing period from the subscription item (Stripe Basil), not the removed top-level field", async () => {
  const { client, calls } = fakeSupabase();
  const itemPeriod = { start: 1712000000, end: 1714592000 };
  const stripe = fakeStripeWithActiveSubscription("price_1TMF1W07RNvknHFcjDqtIPiG", {
    itemPeriod,
  });

  await syncUserQuotas(client, stripe, "user-4", "user4@example.com");

  const subUpsert = calls.find((c) => c.table === "user_subscriptions" && c.op === "upsert");
  if (!subUpsert) {
    throw new Error("syncUserQuotas never wrote user_subscriptions");
  }
  const payload = subUpsert.payload as Record<string, unknown>;
  assertEquals(payload.current_period_start, new Date(itemPeriod.start * 1000).toISOString());
  assertEquals(payload.current_period_end, new Date(itemPeriod.end * 1000).toISOString());
});

Deno.test("syncUserQuotas maps trialing -> active and unpaid -> past_due", async () => {
  const trialDb = fakeSupabase({ roles: { "user-trial": "user" } });
  const trialStripe = fakeStripeWithActiveSubscription("price_1TMF1W07RNvknHFcjDqtIPiG", {
    status: "trialing",
  });
  const trialSlug = await syncUserQuotas(trialDb.client, trialStripe, "user-trial", "trial@example.com");
  assertEquals(trialSlug, "pro");
  assertEquals(
    (trialDb.calls.find((c) => c.table === "user_subscriptions" && c.op === "upsert")?.payload as Record<string, unknown>)?.status,
    "active",
  );
  assertEquals(trialDb.roles["user-trial"], "subscriber");

  const unpaidDb = fakeSupabase({ roles: { "user-unpaid": "user" } });
  const unpaidStripe = fakeStripeWithActiveSubscription("price_1TMF1W07RNvknHFcjDqtIPiG", {
    status: "unpaid",
  });
  const unpaidSlug = await syncUserQuotas(unpaidDb.client, unpaidStripe, "user-unpaid", "unpaid@example.com");
  assertEquals(unpaidSlug, "pro");
  assertEquals(
    (unpaidDb.calls.find((c) => c.table === "user_subscriptions" && c.op === "upsert")?.payload as Record<string, unknown>)?.status,
    "past_due",
  );
  assertEquals(unpaidDb.roles["user-unpaid"], "subscriber");
});

Deno.test("syncUserQuotas throws before touching quotas or roles when an entitling subscription has an unresolvable plan", async () => {
  const { client, calls, roles } = fakeSupabase({ roles: { "user-paid": "subscriber" } });
  const stripe = fakeStripeWithActiveSubscription("price_completely_unknown", {
    status: "active",
    metadata: {},
  });

  await assertRejects(
    () => syncUserQuotas(client, stripe, "user-paid", "paid@example.com"),
    Error,
    "Unresolvable Stripe plan",
  );

  assertEquals(calls.some((c) => c.table === "user_quotas" && c.op === "upsert"), false);
  assertEquals(calls.some((c) => c.table === "user_subscriptions" && c.op === "upsert"), false);
  assertEquals(roles["user-paid"], "subscriber");
});
