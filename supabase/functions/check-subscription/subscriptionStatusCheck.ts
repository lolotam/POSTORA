import {
  PRO_YEARLY_PROMO_PRICE_ID,
  REGULAR_PRICE_IDS,
  type StripePromoClient,
} from "../stripe-checkout/firstMonthOffer.ts";
import {
  extractStripeId,
  firstPriceId,
  type StripeSubscriptionLike,
} from "../stripe-webhook/metadata.ts";
import {
  collectStripePages,
  type StripeCustomerLike,
  type StripeListPage,
} from "../stripe-webhook/subscriptionSelection.ts";
import {
  mapStripeSubscriptionStatus,
  resolveSubscriptionPeriod,
} from "../stripe-webhook/subscriptionStatus.ts";
import {
  resolveFirstMonthOfferStatus,
  type UserSubscriptionHistoryClient,
  type UserSubscriptionHistoryRow,
} from "./offerEligibility.ts";

/**
 * Maximum number of Stripe customers fetched when paginating by email.
 * Prevents unbounded pagination loops and fails closed if exceeded.
 */
export const MAX_STRIPE_CUSTOMERS_PER_EMAIL = 200;

/**
 * Maximum number of subscriptions fetched per Stripe customer.
 * Prevents unbounded pagination loops and fails closed if exceeded.
 */
export const MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER = 1000;

/**
 * Known Stripe price ID -> Postora plan slug mapping.
 * Includes legacy promo price_1TMF1a07RNvknHFcuZUDzZSb so existing $5/month
 * subscribers continue to resolve to Pro.
 */
export const PRICE_TO_PLAN_SLUG: Readonly<Record<string, string>> = {
  [REGULAR_PRICE_IDS.pro.monthly]: "pro", // Pro Monthly (live)
  [REGULAR_PRICE_IDS.pro.yearly]: "pro", // Pro Yearly (live)
  "price_1TMF1a07RNvknHFcuZUDzZSb": "pro", // Pro Monthly Promo (legacy live)
  [PRO_YEARLY_PROMO_PRICE_ID]: "pro", // Pro Yearly Promo (live)
  [REGULAR_PRICE_IDS.business.monthly]: "business", // Business Monthly (live)
  [REGULAR_PRICE_IDS.business.yearly]: "business", // Business Yearly (live)
};

const PLAN_TIER_RANK: Readonly<Record<string, number>> = {
  free: 1,
  pro: 2,
  business: 3,
  enterprise: 4,
};

export interface CheckSubscriptionStripeSub extends StripeSubscriptionLike {
  items?: {
    data?: Array<{
      price?: {
        id?: string | null;
        product?: string | { id?: string | null } | null;
      } | null;
      current_period_start?: number | null;
      current_period_end?: number | null;
    }> | null;
  } | null;
}

export interface CheckSubscriptionStripeClient {
  customers: {
    list(params: {
      email: string;
      limit: number;
      starting_after?: string;
    }): Promise<StripeListPage<StripeCustomerLike>>;
  };
  subscriptions: {
    list(params: {
      customer?: string;
      status: "active" | "all";
      limit: number;
      starting_after?: string;
    }): Promise<StripeListPage<CheckSubscriptionStripeSub>>;
  };
}

export interface CheckSubscriptionInput {
  supabaseClient: UserSubscriptionHistoryClient;
  stripe: CheckSubscriptionStripeClient;
  userId: string;
  userEmail: string;
  includeOfferEligibility: boolean;
  nowMs?: number;
  logStep?: (step: string, details?: unknown) => void;
}

export interface CheckSubscriptionResponse {
  subscribed: boolean;
  product_id: string | null;
  price_id: string | null;
  subscription_end: string | null;
  cancel_at_period_end: boolean;
  first_month_offer_eligible?: boolean;
  promo_remaining_slots?: number;
}

/**
 * Masks an email address before writing to logs so full emails never appear in logs.
 */
export function maskEmail(email: string): string {
  const trimmed = email.trim();
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0) return "***";
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  const prefix = local.length > 1 ? local[0] : "*";
  return `${prefix}***@${domain || "***"}`;
}

function uniqueNonEmptyStrings(values: ReadonlyArray<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    if (typeof val !== "string") continue;
    const trimmed = val.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function getStatusTierRank(stripeStatus: string): number {
  const mapped = mapStripeSubscriptionStatus(stripeStatus);
  if (mapped === "active") return 2;
  if (mapped === "past_due") return 1;
  return 0;
}

/**
 * Resolves a numeric plan tier rank (`enterprise` > `business` > `pro` > `free` > unknown)
 * from the first item's Stripe price ID or `subscription.metadata.plan_slug`.
 */
export function getSubscriptionPlanRank(subscription: CheckSubscriptionStripeSub): number {
  const priceId = firstPriceId(subscription);
  const slugFromPrice = priceId ? PRICE_TO_PLAN_SLUG[priceId] : undefined;
  const slugFromMetadata =
    typeof subscription.metadata?.plan_slug === "string"
      ? subscription.metadata.plan_slug.trim().toLowerCase()
      : undefined;
  const planSlug = slugFromPrice ?? slugFromMetadata;
  return planSlug ? (PLAN_TIER_RANK[planSlug] ?? 0) : 0;
}

function getPeriodEndMs(subscription: CheckSubscriptionStripeSub): number {
  const endIso = resolveSubscriptionPeriod(subscription).end;
  if (!endIso) return 0;
  const parsed = Date.parse(endIso);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Selects the single best entitling Stripe subscription across a user's customers.
 *
 * Eligible statuses: only Stripe statuses that grant service entitlement in Postora
 * (`active`, `trialing`, `past_due`, `unpaid`). Terminal or unactivated statuses
 * (`canceled`, `incomplete`, `incomplete_expired`, `paused`, unknown) are excluded.
 *
 * Deterministic precedence (highest to lowest):
 * 1. Status tier: `active` / `trialing` (rank 2) over other entitling statuses
 *    (`past_due` / `unpaid`, rank 1).
 * 2. Plan tier: higher plan wins (`enterprise` > `business` > `pro` > `free` > unknown),
 *    resolved from the first subscription item's price ID (`PRICE_TO_PLAN_SLUG`) or
 *    `subscription.metadata.plan_slug`.
 * 3. Latest period end: later `current_period_end` timestamp wins (read from
 *    `items.data[0].current_period_end` with fallback to top-level `current_period_end`).
 * 4. Tie-breaker: `subscription.id` descending (lexicographical) for determinism.
 */
export function pickBestActiveSubscription(
  subs: readonly CheckSubscriptionStripeSub[],
): CheckSubscriptionStripeSub | null {
  const eligible = subs.filter((sub) => getStatusTierRank(sub.status) > 0);
  if (eligible.length === 0) return null;

  eligible.sort((a, b) => {
    const statusDiff = getStatusTierRank(b.status) - getStatusTierRank(a.status);
    if (statusDiff !== 0) return statusDiff;

    const planDiff = getSubscriptionPlanRank(b) - getSubscriptionPlanRank(a);
    if (planDiff !== 0) return planDiff;

    const periodDiff = getPeriodEndMs(b) - getPeriodEndMs(a);
    if (periodDiff !== 0) return periodDiff;

    return b.id.localeCompare(a.id);
  });

  return eligible[0];
}

async function paginateWithHardCap<T extends { id: string }>(
  fetchPage: (startingAfter?: string) => Promise<StripeListPage<T>>,
  maxItems: number,
  label: string,
): Promise<T[]> {
  const items = await collectStripePages(async (startingAfter) => {
    const page = await fetchPage(startingAfter);
    if (page.has_more && page.data.length === 0) {
      throw new Error(`${label} returned has_more=true with an empty page`);
    }
    return page;
  }, maxItems);

  if (items.length > maxItems) {
    throw new Error(`${label} exceeded safety cap (${maxItems} items)`);
  }
  return items;
}

async function listCustomerSubscriptionsCapped(
  stripe: CheckSubscriptionStripeClient,
  customerId: string,
): Promise<CheckSubscriptionStripeSub[]> {
  return await paginateWithHardCap(
    (startingAfter) =>
      stripe.subscriptions.list({
        customer: customerId,
        status: "all",
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER,
    "Stripe subscription list",
  );
}

async function listEmailCustomersCapped(
  stripe: CheckSubscriptionStripeClient,
  email: string,
): Promise<StripeCustomerLike[]> {
  return await paginateWithHardCap(
    (startingAfter) =>
      stripe.customers.list({
        email,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    MAX_STRIPE_CUSTOMERS_PER_EMAIL,
    "Stripe customer list",
  );
}

async function fetchStoredUserSubscriptions(
  supabaseClient: UserSubscriptionHistoryClient,
  userId: string,
): Promise<UserSubscriptionHistoryRow[]> {
  const { data, error } = await supabaseClient
    .from("user_subscriptions")
    .select("stripe_customer_id, stripe_subscription_id")
    .eq("user_id", userId);

  if (error) {
    throw new Error(`Failed to load user_subscriptions: ${error.message}`);
  }
  return data ?? [];
}

function buildSubscribedResponse(
  subscription: CheckSubscriptionStripeSub,
  includeOfferEligibility: boolean,
  logStep?: (step: string, details?: unknown) => void,
): CheckSubscriptionResponse {
  const subscriptionEnd = resolveSubscriptionPeriod(subscription).end;
  const cancelAtPeriodEnd = Boolean(subscription.cancel_at_period_end);
  const priceId = firstPriceId(subscription);
  const productId = extractStripeId(subscription.items?.data?.[0]?.price?.product);

  logStep?.("Active subscription found", {
    subscriptionId: subscription.id,
    status: subscription.status,
    endDate: subscriptionEnd,
    cancelAtPeriodEnd,
    productId,
    priceId,
  });

  return {
    subscribed: true,
    product_id: productId,
    price_id: priceId,
    subscription_end: subscriptionEnd,
    cancel_at_period_end: cancelAtPeriodEnd,
    ...(includeOfferEligibility
      ? { first_month_offer_eligible: false, promo_remaining_slots: 0 }
      : {}),
  };
}

/**
 * Resolves a user's live Stripe subscription status and optional first-month offer eligibility.
 *
 * Customer resolution order:
 * 1. Prefer any `stripe_customer_id` stored on the user's `user_subscriptions` row before
 *    searching Stripe by email. If an entitling subscription exists there, return it directly.
 * 2. Otherwise, paginate ALL Stripe customers matching `userEmail` up to
 *    `MAX_STRIPE_CUSTOMERS_PER_EMAIL` (failing closed if exceeded), inspect every customer,
 *    and select the single best entitling subscription using `pickBestActiveSubscription`.
 * 3. When no entitling subscription exists and `includeOfferEligibility` is true, evaluate
 *    offer eligibility across the full combined customer set (stored + email-matched).
 */
export async function checkUserSubscriptionStatus(
  input: CheckSubscriptionInput,
): Promise<CheckSubscriptionResponse> {
  const dbRows = await fetchStoredUserSubscriptions(input.supabaseClient, input.userId);
  const storedCustomerIds = uniqueNonEmptyStrings(dbRows.map((row) => row.stripe_customer_id));
  const checkedSubsByCustomer = new Map<string, CheckSubscriptionStripeSub[]>();

  for (const customerId of storedCustomerIds) {
    const subs = await listCustomerSubscriptionsCapped(input.stripe, customerId);
    checkedSubsByCustomer.set(customerId, subs);
  }

  const bestStoredSub = pickBestActiveSubscription(
    Array.from(checkedSubsByCustomer.values()).flat(),
  );
  if (bestStoredSub) {
    return buildSubscribedResponse(bestStoredSub, input.includeOfferEligibility, input.logStep);
  }

  const emailCustomers = await listEmailCustomersCapped(input.stripe, input.userEmail);
  const allCustomerIds = uniqueNonEmptyStrings([
    ...storedCustomerIds,
    ...emailCustomers.map((customer) => customer.id),
  ]);

  if (allCustomerIds.length > 0) {
    input.logStep?.("Resolved Stripe customers", { customerCount: allCustomerIds.length });
  } else {
    input.logStep?.("No Stripe customer found, returning unsubscribed");
  }

  for (const customerId of allCustomerIds) {
    if (!checkedSubsByCustomer.has(customerId)) {
      const subs = await listCustomerSubscriptionsCapped(input.stripe, customerId);
      checkedSubsByCustomer.set(customerId, subs);
    }
  }

  const allSubs = Array.from(checkedSubsByCustomer.values()).flat();
  const bestSub = pickBestActiveSubscription(allSubs);
  if (bestSub) {
    return buildSubscribedResponse(bestSub, input.includeOfferEligibility, input.logStep);
  }

  input.logStep?.("No active subscription found");

  const offerStatus = input.includeOfferEligibility
    ? await resolveFirstMonthOfferStatus({
      supabaseClient: input.supabaseClient,
      stripe: input.stripe as unknown as Pick<StripePromoClient, "subscriptions">,
      userId: input.userId,
      customerIds: allCustomerIds,
      hasUncheckedCustomerPages: false,
      prefetchedUserSubscriptions: dbRows,
      checkedCustomerIds: allCustomerIds,
      hasPriorStripeSubscription: allSubs.length > 0,
      nowMs: input.nowMs,
      logStep: input.logStep,
    })
    : {};

  return {
    subscribed: false,
    product_id: null,
    price_id: null,
    subscription_end: null,
    cancel_at_period_end: false,
    ...offerStatus,
  };
}
