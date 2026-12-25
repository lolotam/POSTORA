import { maskEmail } from "../_shared/billingLogRedaction.ts";
import { createOperationBudget, runInBoundedBatches } from "../_shared/requestBudget.ts";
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
  confirmStoredCustomerMissing,
  DEFAULT_STRIPE_MAX_CALLS,
  extractMetadataUserId,
  getStripeEmailLookupVariants,
  isStripeCustomerForeignOrDeleted,
  isStripeNotFoundError,
  MAX_STRIPE_CUSTOMERS_PER_EMAIL,
  MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER,
  validateStoredStripeCustomers,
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

export { maskEmail, MAX_STRIPE_CUSTOMERS_PER_EMAIL, MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER };

/**
 * Maximum number of concurrent Stripe customer subscription lookups.
 */
export const CUSTOMER_SUBSCRIPTION_CONCURRENCY = 5;

/**
 * Default request-wide time budget (in ms) for Stripe API pagination and batches.
 */
export const DEFAULT_STRIPE_REQUEST_BUDGET_MS = 10_000;

/**
 * Default request-wide Stripe API call cap for `check-subscription`, symmetric
 * with `stripe-checkout`.
 */
export const DEFAULT_CHECK_SUBSCRIPTION_MAX_STRIPE_CALLS = DEFAULT_STRIPE_MAX_CALLS;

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

export const PLAN_TIER_RANK: Readonly<Record<string, number>> = {
  free: 1,
  pro: 2,
  business: 3,
  enterprise: 4,
};

export const VALID_STRIPE_PLAN_SLUGS: ReadonlySet<string> = new Set(Object.keys(PLAN_TIER_RANK));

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
    retrieve?(id: string): Promise<StripeCustomerLike>;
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
  requestStartMs?: number;
  maxStripeCalls?: number;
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

export function normalizeRecognizedPlanSlug(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  return normalized && VALID_STRIPE_PLAN_SLUGS.has(normalized) ? normalized : null;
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

function filterEntitlingSubscriptionsForCustomer(params: {
  subs: readonly CheckSubscriptionStripeSub[];
  userId: string;
  isTrustedCustomer: boolean;
}): CheckSubscriptionStripeSub[] {
  return params.subs.filter((sub) => {
    const ownerId = extractMetadataUserId(sub.metadata);
    if (ownerId !== null) {
      return ownerId === params.userId;
    }
    // An untagged email-only customer has no trusted account link; untagged
    // subscriptions on it must not grant live subscription status.
    return params.isTrustedCustomer;
  });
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
 * Prefers a recognized DB-backed `priceToPlanSlug` entry, then static
 * `PRICE_TO_PLAN_SLUG`, and finally a recognized `subscription.metadata.plan_slug`.
 */
export function resolveSubscriptionPlanSlug(
  subscription: CheckSubscriptionStripeSub,
  priceToPlanSlug?: Readonly<Record<string, string>>,
): string | null {
  const priceId = firstPriceId(subscription);
  const slugFromCatalog = priceId
    ? normalizeRecognizedPlanSlug(priceToPlanSlug?.[priceId])
    : null;
  if (slugFromCatalog) return slugFromCatalog;

  const slugFromStaticMap = priceId
    ? normalizeRecognizedPlanSlug(PRICE_TO_PLAN_SLUG[priceId])
    : null;
  if (slugFromStaticMap) return slugFromStaticMap;

  return normalizeRecognizedPlanSlug(subscription.metadata?.plan_slug);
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

async function listCustomerSubscriptionsCapped(params: {
  stripe: CheckSubscriptionStripeClient;
  customerId: string;
  isStoredCustomer: boolean;
  runWithBudget: RunWithBudget;
  checkBudget: () => void;
}): Promise<{ subs: CheckSubscriptionStripeSub[]; missing: boolean }> {
  let currentStartingAfter: string | undefined;
  try {
    const subs = await paginateWithHardCap(
      (startingAfter) => {
        currentStartingAfter = startingAfter;
        return params.stripe.subscriptions.list({
          customer: params.customerId,
          status: "all",
          limit: 100,
          ...(startingAfter ? { starting_after: startingAfter } : {}),
        });
      },
      MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER,
      "Stripe subscription list",
      params.runWithBudget,
    );
    return { subs, missing: false };
  } catch (error) {
    // Only treat page-1 not-found on a stored customer as missing after confirming via retrieve;
    // later-page cursor errors must fail closed rather than discarding earlier pages.
    if (
      params.isStoredCustomer &&
      !currentStartingAfter &&
      isStripeNotFoundError(error) &&
      await confirmStoredCustomerMissing({
        stripe: params.stripe,
        customerId: params.customerId,
        runOperation: params.runWithBudget,
      })
    ) {
      params.checkBudget();
      return { subs: [], missing: true };
    }
    throw error;
  }
}

async function listEmailCustomersCapped(
  stripe: CheckSubscriptionStripeClient,
  email: string,
  runWithBudget?: RunWithBudget,
): Promise<StripeCustomerLike[]> {
  const variants = getStripeEmailLookupVariants(email);
  const resolvedByEmailIds = new Set<string>();
  const allCustomers: StripeCustomerLike[] = [];

  for (const candidateEmail of variants) {
    const customers = await paginateWithHardCap(
      (startingAfter) =>
        stripe.customers.list({
          email: candidateEmail,
          limit: 100,
          ...(startingAfter ? { starting_after: startingAfter } : {}),
        }),
      MAX_STRIPE_CUSTOMERS_PER_EMAIL,
      "Stripe customer list",
      runWithBudget,
    );
    for (const customer of customers) {
      resolvedByEmailIds.add(customer.id);
      allCustomers.push(customer);
    }
    if (resolvedByEmailIds.size > MAX_STRIPE_CUSTOMERS_PER_EMAIL) {
      throw new Error(
        `Stripe customer list exceeded safety cap of ${MAX_STRIPE_CUSTOMERS_PER_EMAIL} items`,
      );
    }
  }

  return allCustomers;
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
    const wrapped = new Error(`Failed to load user_subscriptions: ${error.message}`) as Error & {
      code?: string;
    };
    if (typeof error.code === "string" && error.code.length > 0) {
      wrapped.code = error.code;
    }
    throw wrapped;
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

async function retrieveStoredFallbackSubscriptions(params: {
  stripe: CheckSubscriptionStripeClient;
  storedSubscriptionIds: readonly string[];
  seenSubIds: ReadonlySet<string>;
  foreignCustomerIds: Set<string>;
  knownCustomerIds: Set<string>;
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
        const subOwner = extractMetadataUserId(sub.metadata);
        if (subOwner !== null && subOwner !== params.userId) {
          params.logStep?.("Stored Stripe subscription belongs to another user, skipping", {
            subscriptionId: subId,
          });
          return;
        }
        const subCustomerId = extractStripeId(sub.customer);
        if (
          subCustomerId &&
          await isStripeCustomerForeignOrDeleted({
            stripe: params.stripe,
            customerId: subCustomerId,
            expectedUserId: params.userId,
            foreignCustomerIds: params.foreignCustomerIds,
            knownCustomerIds: params.knownCustomerIds,
            runOperation: params.runWithBudget,
            checkBudget: params.checkBudget,
            onForeign: () =>
              params.logStep?.(
                "Stored Stripe subscription customer belongs to another user, skipping",
              ),
          })
        ) {
          return;
        }
        retrieved.push(sub);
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
 * 1. Load stored `user_subscriptions` rows (`stripe_customer_id`, `stripe_subscription_id`)
 *    and paginate ALL Stripe customers matching `getStripeEmailLookupVariants(userEmail)` up to
 *    a combined `MAX_STRIPE_CUSTOMERS_PER_EMAIL`, excluding any customer explicitly owned by
 *    another `user_id` or marked deleted.
 * 2. Validate any stored `stripe_customer_id` not seen in email pagination via `customers.retrieve`
 *    (when available), skipping 404/deleted or foreign-owned customers.
 * 3. Fetch subscriptions for all retained customers in bounded batches of 5 (plus unseen stored
 *    `stripe_subscription_id` rows not tied to foreign customers via `subscriptions.retrieve`)
 *    under a request-wide time budget, and always select the global best via `pickBestActiveSubscription`.
 * 4. When no entitling subscription exists and `includeOfferEligibility` is true, evaluate
 *    offer eligibility across retained customers with full parity against `stripe-checkout`
 *    (counting raw prior subscriptions on retained customers and non-empty DB
 *    `stripe_subscription_id` rows, while excluding deleted or foreign-owned customers
 *    without reading their subscriptions).
 */
export async function checkUserSubscriptionStatus(
  input: CheckSubscriptionInput,
): Promise<CheckSubscriptionResponse> {
  const getNowMs = input.getNowMs ?? (() => Date.now());
  const budgetMs = input.requestBudgetMs ?? DEFAULT_STRIPE_REQUEST_BUDGET_MS;
  const startMs = input.requestStartMs ?? getNowMs();
  const maxStripeCalls = input.maxStripeCalls ?? DEFAULT_CHECK_SUBSCRIPTION_MAX_STRIPE_CALLS;
  const budget = createOperationBudget({
    budgetMs,
    startMs,
    getNowMs,
    maxCalls: maxStripeCalls,
    timeoutMessage: `Stripe subscription check timeout: exceeded ${budgetMs}ms request budget`,
    callCapMessage: `Stripe subscription check exceeded safety cap (${maxStripeCalls} Stripe API calls)`,
  });
  const checkBudget = budget.checkBudget;
  const runWithBudget: RunWithBudget = (operation) => budget.run(operation);
  const runStripeWithBudget: RunWithBudget = (operation) =>
    budget.run(operation, { countCall: true });

  const dbRows = await runWithBudget(() =>
    fetchStoredUserSubscriptions(input.supabaseClient, input.userId)
  );
  const storedCustomerIds = uniqueNonEmptyStrings(dbRows.map((row) => row.stripe_customer_id));
  const storedCustomerIdSet = new Set(storedCustomerIds);

  const emailCustomers = await listEmailCustomersCapped(
    input.stripe,
    input.userEmail,
    runStripeWithBudget,
  );
  const resolvedByEmailIds = new Set<string>();
  const foreignCustomerIds = new Set<string>();
  const missingStoredCustomerIds = new Set<string>();
  const rawTaggedEmailCustomerIds: string[] = [];
  const rawUntaggedEmailCustomerIds: string[] = [];

  for (const customer of emailCustomers) {
    resolvedByEmailIds.add(customer.id);
    if (customer.deleted === true) {
      missingStoredCustomerIds.add(customer.id);
      continue;
    }
    const ownerId = extractMetadataUserId(customer.metadata);
    if (ownerId !== null && ownerId !== input.userId) {
      foreignCustomerIds.add(customer.id);
      continue;
    }
    if (ownerId === input.userId) {
      rawTaggedEmailCustomerIds.push(customer.id);
    } else {
      rawUntaggedEmailCustomerIds.push(customer.id);
    }
  }

  const validStoredCustomerIds = await validateStoredStripeCustomers({
    stripe: input.stripe,
    storedCustomerIds,
    resolvedByEmailIds,
    foreignCustomerIds,
    missingCustomerIds: missingStoredCustomerIds,
    userId: input.userId,
    concurrency: CUSTOMER_SUBSCRIPTION_CONCURRENCY,
    runOperation: runStripeWithBudget,
    checkBudget,
    onMissing: () =>
      input.logStep?.("Stored Stripe customer not found, skipping"),
    onForeign: () =>
      input.logStep?.("Stored Stripe customer belongs to another user, skipping"),
  });

  const taggedEmailCustomerIds = uniqueNonEmptyStrings(
    rawTaggedEmailCustomerIds.filter(
      (id) => !missingStoredCustomerIds.has(id) && !foreignCustomerIds.has(id),
    ),
  );
  const untaggedEmailCustomerIds = uniqueNonEmptyStrings(
    rawUntaggedEmailCustomerIds.filter(
      (id) => !missingStoredCustomerIds.has(id) && !foreignCustomerIds.has(id),
    ),
  );

  const trustedCustomerIds = new Set<string>([
    ...validStoredCustomerIds,
    ...taggedEmailCustomerIds,
  ]);
  const candidateCustomerIds = uniqueNonEmptyStrings([
    ...validStoredCustomerIds,
    ...taggedEmailCustomerIds,
    ...untaggedEmailCustomerIds,
  ]);
  const checkedSubsByCustomer = new Map<string, CheckSubscriptionStripeSub[]>();
  const customersWithRawSubs = new Set<string>();

  await runInBoundedBatches(
    candidateCustomerIds,
    CUSTOMER_SUBSCRIPTION_CONCURRENCY,
    checkBudget,
    async (customerId) => {
      const result = await listCustomerSubscriptionsCapped({
        stripe: input.stripe,
        customerId,
        isStoredCustomer: storedCustomerIdSet.has(customerId),
        runWithBudget: runStripeWithBudget,
        checkBudget,
      });
      if (result.missing) {
        input.logStep?.("Stored Stripe customer not found, skipping");
        missingStoredCustomerIds.add(customerId);
        return;
      }
      if (result.subs.length > 0) {
        customersWithRawSubs.add(customerId);
      }
      checkedSubsByCustomer.set(
        customerId,
        filterEntitlingSubscriptionsForCustomer({
          subs: result.subs,
          userId: input.userId,
          isTrustedCustomer: trustedCustomerIds.has(customerId),
        }),
      );
    },
  );

  const allCustomerIds = candidateCustomerIds.filter((id) => !missingStoredCustomerIds.has(id));
  if (allCustomerIds.length > 0) {
    input.logStep?.("Resolved Stripe customers", { customerCount: allCustomerIds.length });
  } else {
    input.logStep?.("No Stripe customer found, returning unsubscribed");
  }

  const storedCustomerSubs = Array.from(checkedSubsByCustomer.values()).flat();
  const foreignLinkedSubIds = new Set(
    uniqueNonEmptyStrings(
      dbRows
        .filter((row) => {
          const rowCustomerId = typeof row.stripe_customer_id === "string"
            ? row.stripe_customer_id.trim()
            : "";
          return rowCustomerId.length > 0 && foreignCustomerIds.has(rowCustomerId);
        })
        .map((row) => row.stripe_subscription_id),
    ),
  );
  const eligibleStoredSubscriptionIds = uniqueNonEmptyStrings(
    dbRows
      .filter((row) => {
        const rowCustomerId = typeof row.stripe_customer_id === "string"
          ? row.stripe_customer_id.trim()
          : "";
        return !rowCustomerId || !foreignCustomerIds.has(rowCustomerId);
      })
      .map((row) => row.stripe_subscription_id),
  ).filter((subId) => !foreignLinkedSubIds.has(subId));
  const retrievedStoredSubs = await retrieveStoredFallbackSubscriptions({
    stripe: input.stripe,
    storedSubscriptionIds: eligibleStoredSubscriptionIds,
    seenSubIds: new Set(storedCustomerSubs.map((sub) => sub.id)),
    foreignCustomerIds,
    knownCustomerIds: new Set(allCustomerIds),
    userId: input.userId,
    checkBudget,
    runWithBudget: runStripeWithBudget,
    logStep: input.logStep,
  });

  const allSubs = deduplicateSubsById([
    ...storedCustomerSubs,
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
          ...Array.from(foreignCustomerIds),
        ]),
        hasPriorStripeSubscription,
        nowMs: input.nowMs ?? getNowMs(),
        runStripeOp: runStripeWithBudget,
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
