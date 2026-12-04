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
  extractMetadataUserId,
  isStripeNotFoundError,
  MAX_STRIPE_CUSTOMERS_PER_EMAIL,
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

export { MAX_STRIPE_CUSTOMERS_PER_EMAIL };

/**
 * Maximum number of subscriptions fetched per Stripe customer.
 * Prevents unbounded pagination loops and fails closed if exceeded.
 */
export const MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER = 1000;

/**
 * Maximum number of concurrent Stripe customer subscription lookups.
 */
export const CUSTOMER_SUBSCRIPTION_CONCURRENCY = 5;

/**
 * Default request-wide time budget (in ms) for Stripe API pagination and batches.
 */
export const DEFAULT_STRIPE_REQUEST_BUDGET_MS = 10_000;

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

const TOP_STATUS_TIER_RANK = 2;
const TOP_PLAN_TIER_RANK = Math.max(...Object.values(PLAN_TIER_RANK));

type RunWithBudget = <T>(operation: () => Promise<T>) => Promise<T>;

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
    retrieve?(id: string): Promise<CheckSubscriptionStripeSub>;
  };
}

export interface CheckSubscriptionInput {
  supabaseClient: UserSubscriptionHistoryClient;
  stripe: CheckSubscriptionStripeClient;
  userId: string;
  userEmail: string;
  includeOfferEligibility: boolean;
  priceToPlanSlug?: Readonly<Record<string, string>>;
  requestBudgetMs?: number;
  getNowMs?: () => number;
  nowMs?: number;
  logStep?: (step: string, details?: unknown) => void;
}

export interface CheckSubscriptionResponse {
  subscribed: boolean;
  product_id: string | null;
  price_id: string | null;
  plan_slug: string | null;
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

function isOwnedOrUnownedByUser(
  metadata: Record<string, string | null | undefined> | null | undefined,
  userId: string,
): boolean {
  const ownerId = extractMetadataUserId(metadata);
  return ownerId === null || ownerId === userId;
}

function filterOwnedSubscriptionsForUser(
  subs: readonly CheckSubscriptionStripeSub[],
  userId: string,
): CheckSubscriptionStripeSub[] {
  return subs.filter((sub) => isOwnedOrUnownedByUser(sub.metadata, userId));
}

function deduplicateSubsById(
  subs: readonly CheckSubscriptionStripeSub[],
): CheckSubscriptionStripeSub[] {
  const seen = new Set<string>();
  const out: CheckSubscriptionStripeSub[] = [];
  for (const sub of subs) {
    if (!seen.has(sub.id)) {
      seen.add(sub.id);
      out.push(sub);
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
 * Resolves the canonical Postora plan slug for a Stripe subscription.
 * Prefers the DB-backed `priceToPlanSlug` map, then static `PRICE_TO_PLAN_SLUG`,
 * and finally a recognized `subscription.metadata.plan_slug`.
 */
export function resolveSubscriptionPlanSlug(
  subscription: CheckSubscriptionStripeSub,
  priceToPlanSlug?: Readonly<Record<string, string>>,
): string | null {
  const priceId = firstPriceId(subscription);
  const rawFromPrice = priceId
    ? (priceToPlanSlug?.[priceId] ?? PRICE_TO_PLAN_SLUG[priceId])
    : undefined;
  const slugFromPrice = typeof rawFromPrice === "string"
    ? rawFromPrice.trim().toLowerCase()
    : "";
  if (slugFromPrice) return slugFromPrice;

  const slugFromMetadata = typeof subscription.metadata?.plan_slug === "string"
    ? subscription.metadata.plan_slug.trim().toLowerCase()
    : "";
  return slugFromMetadata && Object.hasOwn(PLAN_TIER_RANK, slugFromMetadata)
    ? slugFromMetadata
    : null;
}

/**
 * Resolves a numeric plan tier rank (`enterprise` > `business` > `pro` > `free` > unknown)
 * from the first item's Stripe price ID or `subscription.metadata.plan_slug`.
 */
export function getSubscriptionPlanRank(
  subscription: CheckSubscriptionStripeSub,
  priceToPlanSlug?: Readonly<Record<string, string>>,
): number {
  const planSlug = resolveSubscriptionPlanSlug(subscription, priceToPlanSlug);
  return planSlug && Object.hasOwn(PLAN_TIER_RANK, planSlug)
    ? PLAN_TIER_RANK[planSlug]
    : 0;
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
 *    resolved via `resolveSubscriptionPlanSlug`.
 * 3. Latest period end: later `current_period_end` timestamp wins (read from
 *    `items.data[0].current_period_end` with fallback to top-level `current_period_end`).
 * 4. Tie-breaker: `subscription.id` descending (lexicographical) for determinism.
 */
export function pickBestActiveSubscription(
  subs: readonly CheckSubscriptionStripeSub[],
  priceToPlanSlug?: Readonly<Record<string, string>>,
): CheckSubscriptionStripeSub | null {
  const eligible = subs.filter((sub) => getStatusTierRank(sub.status) > 0);
  if (eligible.length === 0) return null;

  eligible.sort((a, b) => {
    const statusDiff = getStatusTierRank(b.status) - getStatusTierRank(a.status);
    if (statusDiff !== 0) return statusDiff;

    const planDiff =
      getSubscriptionPlanRank(b, priceToPlanSlug) -
      getSubscriptionPlanRank(a, priceToPlanSlug);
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
  runWithBudget?: RunWithBudget,
): Promise<T[]> {
  const items = await collectStripePages(async (startingAfter) => {
    const page = runWithBudget
      ? await runWithBudget(() => fetchPage(startingAfter))
      : await fetchPage(startingAfter);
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
  runWithBudget?: RunWithBudget,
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
    runWithBudget,
  );
}

async function listEmailCustomersCapped(
  stripe: CheckSubscriptionStripeClient,
  email: string,
  runWithBudget?: RunWithBudget,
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
    runWithBudget,
  );
}

async function runInBoundedBatches<T>(
  items: readonly T[],
  concurrency: number,
  checkBudget: () => void,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < items.length; i += concurrency) {
    checkBudget();
    const batch = items.slice(i, i + concurrency);
    await Promise.all(batch.map(worker));
    checkBudget();
  }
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
  priceToPlanSlug?: Readonly<Record<string, string>>,
  logStep?: (step: string, details?: unknown) => void,
): CheckSubscriptionResponse {
  const subscriptionEnd = resolveSubscriptionPeriod(subscription).end;
  const cancelAtPeriodEnd = Boolean(subscription.cancel_at_period_end);
  const priceId = firstPriceId(subscription);
  const productId = extractStripeId(subscription.items?.data?.[0]?.price?.product);
  const planSlug = resolveSubscriptionPlanSlug(subscription, priceToPlanSlug);

  logStep?.("Active subscription found", {
    subscriptionId: subscription.id,
    status: subscription.status,
    endDate: subscriptionEnd,
    cancelAtPeriodEnd,
    productId,
    priceId,
    planSlug,
  });

  return {
    subscribed: true,
    product_id: productId,
    price_id: priceId,
    plan_slug: planSlug,
    subscription_end: subscriptionEnd,
    cancel_at_period_end: cancelAtPeriodEnd,
    ...(includeOfferEligibility
      ? { first_month_offer_eligible: false, promo_remaining_slots: 0 }
      : {}),
  };
}

async function fetchStoredCustomerSubscriptions(params: {
  stripe: CheckSubscriptionStripeClient;
  storedCustomerIds: readonly string[];
  userId: string;
  checkedSubsByCustomer: Map<string, CheckSubscriptionStripeSub[]>;
  customersWithRawSubs: Set<string>;
  missingStoredCustomerIds: Set<string>;
  checkBudget: () => void;
  runWithBudget: RunWithBudget;
  logStep?: (step: string, details?: unknown) => void;
}): Promise<void> {
  await runInBoundedBatches(
    params.storedCustomerIds,
    CUSTOMER_SUBSCRIPTION_CONCURRENCY,
    params.checkBudget,
    async (customerId) => {
      try {
        const subs = await listCustomerSubscriptionsCapped(
          params.stripe,
          customerId,
          params.runWithBudget,
        );
        if (subs.length > 0) {
          params.customersWithRawSubs.add(customerId);
        }
        params.checkedSubsByCustomer.set(
          customerId,
          filterOwnedSubscriptionsForUser(subs, params.userId),
        );
      } catch (error) {
        if (isStripeNotFoundError(error)) {
          params.checkBudget();
          params.logStep?.("Stored Stripe customer not found, skipping", { customerId });
          params.missingStoredCustomerIds.add(customerId);
        } else {
          throw error;
        }
      }
    },
  );
}

async function retrieveStoredFallbackSubscriptions(params: {
  stripe: CheckSubscriptionStripeClient;
  storedSubscriptionIds: readonly string[];
  seenSubIds: ReadonlySet<string>;
  userId: string;
  checkBudget: () => void;
  runWithBudget: RunWithBudget;
  logStep?: (step: string, details?: unknown) => void;
}): Promise<CheckSubscriptionStripeSub[]> {
  if (typeof params.stripe.subscriptions.retrieve !== "function") return [];

  const unseenIds = params.storedSubscriptionIds.filter((id) => !params.seenSubIds.has(id));
  const retrieved: CheckSubscriptionStripeSub[] = [];

  await runInBoundedBatches(
    unseenIds,
    CUSTOMER_SUBSCRIPTION_CONCURRENCY,
    params.checkBudget,
    async (subId) => {
      try {
        // Call retrieve directly on params.stripe.subscriptions so the SDK `this` receiver is preserved.
        const sub = await params.runWithBudget(() => {
          if (typeof params.stripe.subscriptions.retrieve !== "function") {
            throw new Error("Stripe subscriptions.retrieve is not available");
          }
          return params.stripe.subscriptions.retrieve(subId);
        });
        if (isOwnedOrUnownedByUser(sub.metadata, params.userId)) {
          retrieved.push(sub);
        }
      } catch (error) {
        if (isStripeNotFoundError(error)) {
          params.checkBudget();
          params.logStep?.("Stored Stripe subscription not found, skipping", {
            subscriptionId: subId,
          });
        } else {
          throw error;
        }
      }
    },
  );

  return retrieved;
}

/**
 * Resolves a user's live Stripe subscription status and optional first-month offer eligibility.
 *
 * Customer resolution order:
 * 1. Check any `stripe_customer_id` stored on `user_subscriptions` (skipping deleted 404
 *    customers) and retrieve unseen stored `stripe_subscription_id` rows. Only short-circuit
 *    before email lookup when a stored subscription already holds top status and plan tier.
 * 2. Otherwise, paginate ALL Stripe customers matching `userEmail` up to
 *    `MAX_STRIPE_CUSTOMERS_PER_EMAIL`, exclude customers/subscriptions explicitly
 *    owned by another `user_id`, fetch remaining customers in bounded batches of 5 under
 *    a request-wide time budget, and pick the global best via `pickBestActiveSubscription`.
 * 3. When no entitling subscription exists and `includeOfferEligibility` is true, evaluate
 *    offer eligibility across all retained customers (counting raw prior subscriptions for
 *    checkout parity).
 */
export async function checkUserSubscriptionStatus(
  input: CheckSubscriptionInput,
): Promise<CheckSubscriptionResponse> {
  const getNowMs = input.getNowMs ?? (() => Date.now());
  const budgetMs = input.requestBudgetMs ?? DEFAULT_STRIPE_REQUEST_BUDGET_MS;
  const startMs = getNowMs();
  const checkBudget = () => {
    if (getNowMs() - startMs >= budgetMs) {
      throw new Error(`Stripe subscription check timeout: exceeded ${budgetMs}ms request budget`);
    }
  };
  const runWithBudget: RunWithBudget = async <T>(operation: () => Promise<T>): Promise<T> => {
    checkBudget();
    const remainingMs = Math.max(0, budgetMs - (getNowMs() - startMs));
    let timerId: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timerId = setTimeout(() => {
          reject(
            new Error(`Stripe subscription check timeout: exceeded ${budgetMs}ms request budget`),
          );
        }, remainingMs);
      });
      const result = await Promise.race([operation(), timeoutPromise]);
      checkBudget();
      return result;
    } catch (error) {
      checkBudget();
      throw error;
    } finally {
      if (timerId !== undefined) {
        clearTimeout(timerId);
      }
    }
  };

  const dbRows = await runWithBudget(() =>
    fetchStoredUserSubscriptions(input.supabaseClient, input.userId)
  );
  const storedCustomerIds = uniqueNonEmptyStrings(dbRows.map((row) => row.stripe_customer_id));
  const storedSubscriptionIds = uniqueNonEmptyStrings(
    dbRows.map((row) => row.stripe_subscription_id),
  );
  const checkedSubsByCustomer = new Map<string, CheckSubscriptionStripeSub[]>();
  const customersWithRawSubs = new Set<string>();
  const missingStoredCustomerIds = new Set<string>();

  await fetchStoredCustomerSubscriptions({
    stripe: input.stripe,
    storedCustomerIds,
    userId: input.userId,
    checkedSubsByCustomer,
    customersWithRawSubs,
    missingStoredCustomerIds,
    checkBudget,
    runWithBudget,
    logStep: input.logStep,
  });

  const storedCustomerSubs = Array.from(checkedSubsByCustomer.values()).flat();
  const retrievedStoredSubs = await retrieveStoredFallbackSubscriptions({
    stripe: input.stripe,
    storedSubscriptionIds,
    seenSubIds: new Set(storedCustomerSubs.map((sub) => sub.id)),
    userId: input.userId,
    checkBudget,
    runWithBudget,
    logStep: input.logStep,
  });

  const bestStoredSub = pickBestActiveSubscription(
    deduplicateSubsById([...storedCustomerSubs, ...retrievedStoredSubs]),
    input.priceToPlanSlug,
  );
  if (
    bestStoredSub &&
    getStatusTierRank(bestStoredSub.status) >= TOP_STATUS_TIER_RANK &&
    getSubscriptionPlanRank(bestStoredSub, input.priceToPlanSlug) >= TOP_PLAN_TIER_RANK
  ) {
    return buildSubscribedResponse(
      bestStoredSub,
      input.includeOfferEligibility,
      input.priceToPlanSlug,
      input.logStep,
    );
  }

  const emailCustomers = await listEmailCustomersCapped(
    input.stripe,
    input.userEmail,
    runWithBudget,
  );
  const ownedEmailCustomers = emailCustomers.filter(
    (customer) =>
      !missingStoredCustomerIds.has(customer.id) &&
      isOwnedOrUnownedByUser(customer.metadata, input.userId),
  );
  const validStoredCustomerIds = storedCustomerIds.filter(
    (id) => !missingStoredCustomerIds.has(id),
  );
  const allCustomerIds = uniqueNonEmptyStrings([
    ...validStoredCustomerIds,
    ...ownedEmailCustomers.map((customer) => customer.id),
  ]);

  if (allCustomerIds.length > 0) {
    input.logStep?.("Resolved Stripe customers", { customerCount: allCustomerIds.length });
  } else {
    input.logStep?.("No Stripe customer found, returning unsubscribed");
  }

  const pendingCustomerIds = allCustomerIds.filter((id) => !checkedSubsByCustomer.has(id));
  await runInBoundedBatches(
    pendingCustomerIds,
    CUSTOMER_SUBSCRIPTION_CONCURRENCY,
    checkBudget,
    async (customerId) => {
      const subs = await listCustomerSubscriptionsCapped(
        input.stripe,
        customerId,
        runWithBudget,
      );
      if (subs.length > 0) {
        customersWithRawSubs.add(customerId);
      }
      checkedSubsByCustomer.set(
        customerId,
        filterOwnedSubscriptionsForUser(subs, input.userId),
      );
    },
  );

  const allSubs = deduplicateSubsById([
    ...Array.from(checkedSubsByCustomer.values()).flat(),
    ...retrievedStoredSubs,
  ]);
  const bestSub = pickBestActiveSubscription(allSubs, input.priceToPlanSlug);
  if (bestSub) {
    return buildSubscribedResponse(
      bestSub,
      input.includeOfferEligibility,
      input.priceToPlanSlug,
      input.logStep,
    );
  }

  input.logStep?.("No active subscription found");

  const hasPriorStripeSubscription =
    allCustomerIds.some((id) => customersWithRawSubs.has(id)) || allSubs.length > 0;

  const offerStatus = input.includeOfferEligibility
    ? await runWithBudget(() =>
      resolveFirstMonthOfferStatus({
        supabaseClient: input.supabaseClient,
        stripe: input.stripe as unknown as Pick<StripePromoClient, "subscriptions">,
        userId: input.userId,
        customerIds: allCustomerIds,
        hasUncheckedCustomerPages: false,
        prefetchedUserSubscriptions: dbRows,
        checkedCustomerIds: uniqueNonEmptyStrings([
          ...allCustomerIds,
          ...Array.from(missingStoredCustomerIds),
        ]),
        hasPriorStripeSubscription,
        nowMs: input.nowMs ?? getNowMs(),
        logStep: input.logStep,
      })
    )
    : {};

  return {
    subscribed: false,
    product_id: null,
    price_id: null,
    plan_slug: null,
    subscription_end: null,
    cancel_at_period_end: false,
    ...offerStatus,
  };
}
