import { buildSafeErrorDiagnostics } from "../_shared/billingLogRedaction.ts";
import {
  createOperationBudget,
  RequestBudgetError,
  runInBoundedBatches,
  type OperationBudget,
} from "../_shared/requestBudget.ts";
import { extractStripeId, type StripeSubscriptionLike } from "../stripe-webhook/metadata.ts";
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
  normalizeStripeCustomerEmail,
  validateStoredStripeCustomers,
  type StripeCustomerLike,
  type StripeListPage,
} from "../stripe-webhook/subscriptionSelection.ts";
import {
  checkFirstMonthOfferEligibility,
  ensureFirstMonthCoupon,
  getRemainingEarlyBirdSlots,
  NON_TERMINAL_SUBSCRIPTION_STATUSES,
  PRO_YEARLY_PROMO_PRICE_ID,
  REGULAR_PRICE_IDS,
  type StripeCouponLike,
  type StripePromoClient,
} from "./firstMonthOffer.ts";

export interface CheckoutUser {
  id: string;
  email?: string | null;
}

export interface CheckoutPlan {
  id: string;
  slug: string;
  name: string;
  price_monthly?: number | string | null;
  price_yearly?: number | string | null;
}

export interface CheckoutProfile {
  full_name?: string | null;
}

export interface CheckoutUserSubscription {
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
}

export interface CheckoutCoupon {
  id: string;
  code: string;
  discount_type: string;
  discount_amount: number | string;
  trial_days?: number | null;
  max_redemptions: number | null;
  total_redemptions: number;
  max_per_user?: number | null;
  min_plan_value?: number | string | null;
  applicable_plans?: string[] | null;
  valid_from: string | null;
  expires_at: string | null;
}

export interface CheckoutSessionCreateParams {
  customer: string;
  line_items: Array<{ price: string; quantity: number }>;
  mode: "subscription";
  success_url: string;
  cancel_url: string;
  allow_promotion_codes?: boolean;
  discounts?: Array<{ coupon: string }>;
  metadata: Record<string, string>;
  subscription_data: {
    metadata: Record<string, string>;
  };
}

export interface StripeCheckoutClient extends StripePromoClient {
  customers: StripePromoClient["customers"] & {
    retrieve?(id: string): Promise<StripeCustomerLike>;
    create(
      params: {
        email?: string;
        name?: string;
        metadata?: Record<string, string>;
      },
      options?: { idempotencyKey?: string },
    ): Promise<StripeCustomerLike>;
  };
  subscriptions: StripePromoClient["subscriptions"] & {
    retrieve?(id: string): Promise<StripeSubscriptionLike>;
  };
  coupons: StripePromoClient["coupons"] & {
    create(
      params: {
        id?: string;
        amount_off?: number;
        percent_off?: number;
        currency?: string;
        duration: "once";
        name?: string;
        applies_to?: { products: string[] };
        metadata?: Record<string, string>;
        expand?: string[];
      },
      options?: { idempotencyKey?: string },
    ): Promise<StripeCouponLike>;
  };
  checkout: {
    sessions: {
      create(
        params: CheckoutSessionCreateParams,
        options?: { idempotencyKey?: string },
      ): Promise<{
        id: string;
        url: string | null;
      }>;
    };
  };
}

export interface CheckoutStore {
  findPlanById(planId: string): Promise<CheckoutPlan | null>;
  findProfileByUserId(userId: string): Promise<CheckoutProfile | null>;
  findUserSubscriptions(userId: string): Promise<CheckoutUserSubscription[]>;
  findActiveCouponByCode(code: string): Promise<CheckoutCoupon | null>;
  countUserCouponRedemptions(couponId: string, userId: string): Promise<number>;
  incrementCouponUses(couponId: string, nextUses: number): Promise<void>;
}

export interface CheckoutRequestBody {
  plan_id?: unknown;
  price_type?: unknown;
  coupon_code?: unknown;
  referral_code?: unknown;
  idempotency_key?: unknown;
}

export interface CheckoutResult {
  url: string | null;
  session_id: string;
  discount_applied: boolean;
  discount_percent: number;
  discount_amount: number;
  first_month_offer_applied: boolean;
}

export interface CheckoutDeps {
  stripe: StripeCheckoutClient;
  store: CheckoutStore;
  logStep: (step: string, details?: unknown) => void;
  getNowMs?: () => number;
  requestBudgetMs?: number;
  requestStartMs?: number;
  maxStripeCalls?: number;
  couponIncrementTimeoutMs?: number;
  idempotencyKey?: string | null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function uniqueStrings(values: ReadonlyArray<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

export const CUSTOMER_SUBSCRIPTION_CONCURRENCY = 5;
export const CHECKOUT_STRIPE_BUDGET_MS = 10_000;
export const DEFAULT_CHECKOUT_MAX_STRIPE_CALLS = DEFAULT_STRIPE_MAX_CALLS;
export const CHECKOUT_IDEMPOTENCY_BUCKET_MS = 60_000;
export const COUPON_INCREMENT_TIMEOUT_MS = 2_000;
export const MAX_STRIPE_COUPON_AMOUNT_OFF_CENTS = 99_999_999;
export const MAX_STRIPE_COUPON_NAME_LENGTH = 40;
export const PRO_YEARLY_PROMO_PRICE_USD = 99.99;

const CLIENT_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * Truncates `text` to at most `maxCodePoints` Unicode code points so surrogate
 * pairs (e.g. astral emoji) are never split mid-character.
 */
export function truncateCodePoints(text: string, maxCodePoints: number): string {
  if (Number.isNaN(maxCodePoints) || maxCodePoints <= 0) {
    return "";
  }
  return Array.from(text).slice(0, maxCodePoints).join("");
}

/**
 * Derives a deterministic, fixed-length (`<= 80` ASCII chars) Stripe idempotency
 * key from a domain prefix and ordered request-shaping input parts.
 */
export async function deriveStripeIdempotencyKey(
  prefix: string,
  parts: readonly string[],
): Promise<string> {
  const encoded = new TextEncoder().encode(JSON.stringify(parts));
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  const hex = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `${prefix}_${hex}`;
}

function validateProvidedIdempotencyKey(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new CheckoutUserError("Invalid idempotency key");
  }
  const trimmed = raw.trim();
  if (!CLIENT_IDEMPOTENCY_KEY_PATTERN.test(trimmed)) {
    throw new CheckoutUserError("Invalid idempotency key");
  }
  return trimmed;
}

function resolveClientIdempotencyKey(
  rawBodyKey: unknown,
  rawHeaderKey: string | null | undefined,
): string | null {
  const bodyKey = rawBodyKey !== undefined
    ? validateProvidedIdempotencyKey(rawBodyKey)
    : null;
  const headerKey = rawHeaderKey !== undefined && rawHeaderKey !== null
    ? validateProvidedIdempotencyKey(rawHeaderKey)
    : null;

  if (bodyKey !== null && headerKey !== null && bodyKey !== headerKey) {
    throw new CheckoutUserError("Conflicting idempotency key");
  }

  return headerKey ?? bodyKey;
}

export const UNABLE_TO_VERIFY_HISTORY_ERROR =
  "Unable to verify existing subscription history for this account. Please contact support.";
const ALREADY_SUBSCRIBED_ERROR =
  "You already have an active subscription. Please manage your existing subscription from the billing portal.";

export class CheckoutUserError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "CheckoutUserError";
    this.status = status;
  }
}

export class CheckoutHistoryVerificationError extends Error {
  constructor(message = UNABLE_TO_VERIFY_HISTORY_ERROR) {
    super(message);
    this.name = "CheckoutHistoryVerificationError";
  }
}

/**
 * Paginates Stripe list pages using `collectStripePages` (preserving multi-hop
 * cursor cycle detection and safety caps). Rethrows errors originating from
 * `fetchPage` (or its budget wrapper) untouched, while translating pagination
 * integrity/cap failures into `CheckoutHistoryVerificationError`.
 */
async function collectCheckoutPagesWithCap<T extends { id: string }>(
  fetchPage: (startingAfter?: string) => Promise<StripeListPage<T>>,
  maxItems: number,
  onPaginationIncomplete?: () => void,
): Promise<T[]> {
  let fetchError: unknown;
  let hasFetchError = false;
  try {
    return await collectStripePages(async (startingAfter) => {
      try {
        return await fetchPage(startingAfter);
      } catch (err) {
        hasFetchError = true;
        fetchError = err;
        throw err;
      }
    }, maxItems);
  } catch (error) {
    if (hasFetchError && error === fetchError) {
      throw error;
    }
    onPaginationIncomplete?.();
    throw new CheckoutHistoryVerificationError(UNABLE_TO_VERIFY_HISTORY_ERROR);
  }
}

async function paginateCustomersForEmail(
  stripe: StripeCheckoutClient,
  email: string,
  expectedUserId: string,
  budget: OperationBudget,
  logStep: CheckoutDeps["logStep"],
): Promise<{
  taggedCustomerIds: string[];
  untaggedCustomerIds: string[];
  foreignCustomerIds: string[];
  deletedCustomerIds: string[];
  resolvedCustomerIds: string[];
}> {
  const customers = await collectCheckoutPagesWithCap(
    (startingAfter) =>
      budget.run(
        () =>
          stripe.customers.list({
            email,
            limit: 100,
            ...(startingAfter ? { starting_after: startingAfter } : {}),
          }),
        { countCall: true },
      ),
    MAX_STRIPE_CUSTOMERS_PER_EMAIL,
    () => logStep("Customer pagination incomplete, rejecting checkout"),
  );

  const taggedCustomerIds: string[] = [];
  const untaggedCustomerIds: string[] = [];
  const foreignCustomerIds: string[] = [];
  const deletedCustomerIds: string[] = [];
  const resolvedCustomerIds: string[] = [];

  for (const customer of customers) {
    resolvedCustomerIds.push(customer.id);
    if (customer.deleted === true) {
      deletedCustomerIds.push(customer.id);
      continue;
    }
    const customerOwner = extractMetadataUserId(customer.metadata);
    if (customerOwner !== null && customerOwner !== expectedUserId) {
      foreignCustomerIds.push(customer.id);
      continue;
    }
    if (customerOwner === expectedUserId) {
      taggedCustomerIds.push(customer.id);
    } else {
      untaggedCustomerIds.push(customer.id);
    }
  }

  return {
    taggedCustomerIds,
    untaggedCustomerIds,
    foreignCustomerIds,
    deletedCustomerIds,
    resolvedCustomerIds,
  };
}

async function resolveUserStripeCustomers(params: {
  stripe: StripeCheckoutClient;
  emails: readonly string[];
  dbCustomerIds: readonly string[];
  expectedUserId: string;
  budget: OperationBudget;
  logStep: CheckoutDeps["logStep"];
}): Promise<{
  customerIds: string[];
  trustedCustomerIds: string[];
  foreignCustomerIds: Set<string>;
  missingCustomerIds: Set<string>;
}> {
  const orderedTagged: string[] = [];
  const orderedUntagged: string[] = [];
  const foreignCustomerIds = new Set<string>();
  const missingCustomerIds = new Set<string>();
  const resolvedByEmailIds = new Set<string>();

  for (const email of params.emails) {
    const pageResult = await paginateCustomersForEmail(
      params.stripe,
      email,
      params.expectedUserId,
      params.budget,
      params.logStep,
    );
    for (const id of pageResult.foreignCustomerIds) foreignCustomerIds.add(id);
    for (const id of pageResult.deletedCustomerIds) missingCustomerIds.add(id);
    for (const id of pageResult.resolvedCustomerIds) resolvedByEmailIds.add(id);
    if (resolvedByEmailIds.size > MAX_STRIPE_CUSTOMERS_PER_EMAIL) {
      params.logStep("Customer pagination incomplete, rejecting checkout");
      throw new CheckoutHistoryVerificationError(UNABLE_TO_VERIFY_HISTORY_ERROR);
    }
    orderedTagged.push(...pageResult.taggedCustomerIds);
    orderedUntagged.push(...pageResult.untaggedCustomerIds);
  }

  const validDbCustomerIds = await validateStoredStripeCustomers({
    stripe: params.stripe,
    storedCustomerIds: params.dbCustomerIds,
    resolvedByEmailIds,
    foreignCustomerIds,
    missingCustomerIds,
    userId: params.expectedUserId,
    concurrency: CUSTOMER_SUBSCRIPTION_CONCURRENCY,
    runOperation: (op) => params.budget.run(op, { countCall: true }),
    checkBudget: params.budget.checkBudget,
    onMissing: () =>
      params.logStep("Stored Stripe customer not found, skipping"),
    onForeign: () =>
      params.logStep("Stored Stripe customer belongs to another user, skipping"),
  });

  const retainedTagged = orderedTagged.filter(
    (id) => !missingCustomerIds.has(id) && !foreignCustomerIds.has(id),
  );
  const retainedUntagged = orderedUntagged.filter(
    (id) => !missingCustomerIds.has(id) && !foreignCustomerIds.has(id),
  );

  // Only DB-linked or metadata-verified customers are trusted for billing reuse.
  // Untagged email matches are scanned for duplicate/offer history but never reused.
  const trustedCustomerIds = uniqueStrings([
    ...validDbCustomerIds,
    ...retainedTagged,
  ]);
  const customerIds = uniqueStrings([
    ...trustedCustomerIds,
    ...retainedUntagged,
  ]);

  return { customerIds, trustedCustomerIds, foreignCustomerIds, missingCustomerIds };
}

type CheckoutListedSubscription = {
  id: string;
  status?: string;
  metadata?: Record<string, string | null | undefined> | null;
};

async function scanCustomerSubscriptionsForCheckout(params: {
  stripe: StripeCheckoutClient;
  customerId: string;
  isStoredCustomer: boolean;
  expectedUserId: string;
  seenSubIds: Set<string>;
  budget: OperationBudget;
  logStep: CheckoutDeps["logStep"];
}): Promise<{ hasSubs: boolean; missing: boolean }> {
  let currentStartingAfter: string | undefined;
  try {
    const subs = await collectCheckoutPagesWithCap<CheckoutListedSubscription>(
      (startingAfter) => {
        currentStartingAfter = startingAfter;
        return params.budget.run(
          () =>
            params.stripe.subscriptions.list({
              customer: params.customerId,
              status: "all",
              limit: 100,
              ...(startingAfter ? { starting_after: startingAfter } : {}),
            }),
          { countCall: true },
        );
      },
      MAX_STRIPE_SUBSCRIPTIONS_PER_CUSTOMER,
      () => params.logStep("Customer subscription pagination incomplete, rejecting checkout"),
    );

    const hasSubs = subs.length > 0;
    for (const sub of subs) {
      params.seenSubIds.add(sub.id);
      const subOwner = extractMetadataUserId(sub.metadata);
      if (subOwner !== null && subOwner !== params.expectedUserId) {
        continue;
      }
      if (sub.status && NON_TERMINAL_SUBSCRIPTION_STATUSES.has(sub.status)) {
        params.logStep("User already has non-terminal subscription", {
          subscriptionId: sub.id,
          status: sub.status,
        });
        throw new CheckoutUserError(ALREADY_SUBSCRIBED_ERROR);
      }
    }

    return { hasSubs, missing: false };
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
        runOperation: (op) => params.budget.run(op, { countCall: true }),
      })
    ) {
      params.budget.checkBudget();
      params.logStep("Stored Stripe customer not found, skipping");
      return { hasSubs: false, missing: true };
    }
    throw error;
  }
}

async function assertNoNonTerminalSubscription(params: {
  stripe: StripeCheckoutClient;
  customerIds: readonly string[];
  storedCustomerIds: ReadonlySet<string>;
  expectedUserId: string;
  budget: OperationBudget;
  logStep: CheckoutDeps["logStep"];
}): Promise<{
  hasPriorSubscription: boolean;
  activeCustomerIds: string[];
  seenSubIds: Set<string>;
  missingCustomerIds: Set<string>;
}> {
  let hasPriorSubscription = false;
  const missingStoredCustomerIds = new Set<string>();
  const seenSubIds = new Set<string>();

  await runInBoundedBatches(
    params.customerIds,
    CUSTOMER_SUBSCRIPTION_CONCURRENCY,
    params.budget.checkBudget,
    async (customerId) => {
      const result = await scanCustomerSubscriptionsForCheckout({
        stripe: params.stripe,
        customerId,
        isStoredCustomer: params.storedCustomerIds.has(customerId),
        expectedUserId: params.expectedUserId,
        seenSubIds,
        budget: params.budget,
        logStep: params.logStep,
      });
      if (result.hasSubs) hasPriorSubscription = true;
      if (result.missing) missingStoredCustomerIds.add(customerId);
    },
  );

  return {
    hasPriorSubscription,
    activeCustomerIds: params.customerIds.filter((id) => !missingStoredCustomerIds.has(id)),
    seenSubIds,
    missingCustomerIds: missingStoredCustomerIds,
  };
}

async function verifyStoredFallbackSubscriptions(params: {
  stripe: StripeCheckoutClient;
  storedSubscriptionIds: readonly string[];
  seenSubIds: ReadonlySet<string>;
  foreignCustomerIds: Set<string>;
  excludedCustomerIds: Set<string>;
  knownCustomerIds: Set<string>;
  expectedUserId: string;
  budget: OperationBudget;
  logStep: CheckoutDeps["logStep"];
}): Promise<void> {
  if (typeof params.stripe.subscriptions.retrieve !== "function") return;

  const unseenSubIds = params.storedSubscriptionIds.filter((id) => !params.seenSubIds.has(id));
  if (unseenSubIds.length === 0) return;

  await runInBoundedBatches(
    unseenSubIds,
    CUSTOMER_SUBSCRIPTION_CONCURRENCY,
    params.budget.checkBudget,
    async (subId) => {
      let sub: StripeSubscriptionLike;
      try {
        // Call retrieve directly on params.stripe.subscriptions to preserve the SDK `this` receiver.
        sub = await params.budget.run(() => {
          if (typeof params.stripe.subscriptions.retrieve !== "function") {
            throw new Error("Stripe subscriptions.retrieve is not available");
          }
          return params.stripe.subscriptions.retrieve(subId);
        }, { countCall: true });
      } catch (error) {
        if (isStripeNotFoundError(error)) {
          params.budget.checkBudget();
          params.logStep("Stored Stripe subscription not found, skipping", {
            subscriptionId: subId,
          });
          return;
        }
        throw error;
      }

      const subOwner = extractMetadataUserId(sub.metadata);
      if (subOwner !== null && subOwner !== params.expectedUserId) {
        params.logStep("Stored Stripe subscription belongs to another user, skipping", {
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
          expectedUserId: params.expectedUserId,
          foreignCustomerIds: params.foreignCustomerIds,
          knownCustomerIds: params.knownCustomerIds,
          runOperation: (op) => params.budget.run(op, { countCall: true }),
          checkBudget: params.budget.checkBudget,
          onForeign: () =>
            params.logStep(
              "Stored Stripe subscription customer belongs to another user, skipping",
            ),
        })
      ) {
        params.excludedCustomerIds.add(subCustomerId);
        return;
      }

      if (sub.status && NON_TERMINAL_SUBSCRIPTION_STATUSES.has(sub.status)) {
        params.logStep("User already has non-terminal subscription", {
          subscriptionId: sub.id,
          status: sub.status,
        });
        throw new CheckoutUserError(ALREADY_SUBSCRIBED_ERROR);
      }
    },
  );
}

export type ValidatedCouponDiscount =
  | { kind: "percentage"; percentOff: number }
  | { kind: "fixed"; amountOffUsd: number; amountOffCents: number };

const STRICT_DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

function parseFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!STRICT_DECIMAL_PATTERN.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function resolveValidatedCouponDiscount(
  coupon: CheckoutCoupon,
): ValidatedCouponDiscount {
  const discountType = typeof coupon.discount_type === "string"
    ? coupon.discount_type.trim().toLowerCase()
    : "";

  if (discountType === "percentage") {
    const v = parseFiniteNumber(coupon.discount_amount);
    if (
      v === null ||
      v <= 0 ||
      v > 100 ||
      Math.round(v * 100) / 100 !== v
    ) {
      throw new CheckoutUserError("Invalid or expired coupon code");
    }
    return { kind: "percentage", percentOff: v };
  }

  if (discountType === "fixed") {
    const v = parseFiniteNumber(coupon.discount_amount);
    if (v === null || v <= 0 || Math.round(v * 100) / 100 !== v) {
      throw new CheckoutUserError("Invalid or expired coupon code");
    }
    const amountOffCents = Math.round(v * 100);
    if (
      !Number.isSafeInteger(amountOffCents) ||
      amountOffCents < 1 ||
      amountOffCents > MAX_STRIPE_COUPON_AMOUNT_OFF_CENTS
    ) {
      throw new CheckoutUserError("Invalid or expired coupon code");
    }
    return {
      kind: "fixed",
      amountOffUsd: amountOffCents / 100,
      amountOffCents,
    };
  }

  if (discountType === "free_trial") {
    throw new CheckoutUserError(
      "This coupon type is not supported for online checkout",
    );
  }

  throw new CheckoutUserError("Invalid or expired coupon code");
}

function resolveEffectiveCheckoutPriceUsd(
  plan: CheckoutPlan,
  priceType: "monthly" | "yearly",
  priceId: string,
): number | null {
  if (priceId === PRO_YEARLY_PROMO_PRICE_ID) {
    return PRO_YEARLY_PROMO_PRICE_USD;
  }
  const rawPlanPrice = priceType === "yearly" ? plan.price_yearly : plan.price_monthly;
  const parsed = parseFiniteNumber(rawPlanPrice);
  return parsed !== null && parsed > 0 ? parsed : null;
}

async function validateClientCoupon(params: {
  store: CheckoutStore;
  couponCode: string;
  userId: string;
  plan: CheckoutPlan;
  priceType: "monthly" | "yearly";
  priceId: string;
  nowMs: number;
  budget: OperationBudget;
  logStep: CheckoutDeps["logStep"];
}): Promise<{
  coupon: CheckoutCoupon;
  discount: ValidatedCouponDiscount;
  totalRedemptions: number;
}> {
  const { store, couponCode, userId, plan, priceType, priceId, nowMs, budget, logStep } = params;
  if (!Number.isFinite(nowMs)) {
    throw new Error("Invalid checkout timestamp");
  }

  logStep("Validating coupon", { couponCode });
  const coupon = await budget.run(() =>
    store.findActiveCouponByCode(couponCode.toUpperCase())
  );
  if (!coupon || !asNonEmptyString(coupon.id) || !asNonEmptyString(coupon.code)) {
    throw new CheckoutUserError("Invalid or expired coupon code");
  }

  if (coupon.valid_from !== null && coupon.valid_from !== undefined) {
    if (typeof coupon.valid_from !== "string") {
      throw new CheckoutUserError("Invalid or expired coupon code");
    }
    const validFromMs = Date.parse(coupon.valid_from);
    if (!Number.isFinite(validFromMs)) {
      throw new CheckoutUserError("Invalid or expired coupon code");
    }
    if (nowMs < validFromMs) {
      throw new CheckoutUserError("This coupon is not yet valid");
    }
  }

  if (coupon.expires_at !== null && coupon.expires_at !== undefined) {
    if (typeof coupon.expires_at !== "string") {
      throw new CheckoutUserError("Invalid or expired coupon code");
    }
    const expiresAtMs = Date.parse(coupon.expires_at);
    if (!Number.isFinite(expiresAtMs)) {
      throw new CheckoutUserError("Invalid or expired coupon code");
    }
    if (nowMs >= expiresAtMs) {
      throw new CheckoutUserError("This coupon has expired");
    }
  }

  const totalRedemptions = parseFiniteNumber(coupon.total_redemptions);
  if (
    totalRedemptions === null ||
    !Number.isSafeInteger(totalRedemptions) ||
    totalRedemptions < 0
  ) {
    throw new CheckoutUserError("Invalid or expired coupon code");
  }

  if (coupon.max_redemptions !== null && coupon.max_redemptions !== undefined) {
    const maxRedemptions = parseFiniteNumber(coupon.max_redemptions);
    if (
      maxRedemptions === null ||
      !Number.isSafeInteger(maxRedemptions) ||
      maxRedemptions < 0
    ) {
      throw new CheckoutUserError("Invalid or expired coupon code");
    }
    if (maxRedemptions === 0 || totalRedemptions >= maxRedemptions) {
      throw new CheckoutUserError("This coupon has reached its usage limit");
    }
  }

  if (coupon.applicable_plans !== null && coupon.applicable_plans !== undefined) {
    if (
      !Array.isArray(coupon.applicable_plans) ||
      coupon.applicable_plans.some((item) => typeof item !== "string")
    ) {
      throw new CheckoutUserError("Invalid or expired coupon code");
    }
    if (coupon.applicable_plans.length > 0) {
      const planSlugNorm = typeof plan.slug === "string" ? plan.slug.trim().toLowerCase() : "";
      const planIdNorm = typeof plan.id === "string" ? plan.id.trim().toLowerCase() : "";
      const matchesPlan = coupon.applicable_plans.some((candidate) => {
        const normalized = candidate.trim().toLowerCase();
        if (normalized.length === 0) return false;
        return (
          (planSlugNorm.length > 0 && normalized === planSlugNorm) ||
          (planIdNorm.length > 0 && normalized === planIdNorm)
        );
      });
      if (!matchesPlan) {
        throw new CheckoutUserError(
          "This coupon is not applicable to the selected plan",
        );
      }
    }
  }

  const effectiveCheckoutPriceUsd = resolveEffectiveCheckoutPriceUsd(
    plan,
    priceType,
    priceId,
  );

  if (coupon.min_plan_value !== null && coupon.min_plan_value !== undefined) {
    const minPlanValue = parseFiniteNumber(coupon.min_plan_value);
    if (minPlanValue === null || minPlanValue < 0) {
      throw new CheckoutUserError("Invalid or expired coupon code");
    }
    if (minPlanValue > 0) {
      if (
        effectiveCheckoutPriceUsd === null ||
        effectiveCheckoutPriceUsd < minPlanValue
      ) {
        throw new CheckoutUserError("This coupon requires a higher plan value");
      }
    }
  }

  let discount = resolveValidatedCouponDiscount(coupon);
  if (discount.kind === "fixed") {
    if (effectiveCheckoutPriceUsd === null || effectiveCheckoutPriceUsd < 0.01) {
      throw new Error("Plan price unavailable for fixed coupon");
    }
    const effectivePriceCents = Math.round(effectiveCheckoutPriceUsd * 100);
    if (!Number.isSafeInteger(effectivePriceCents) || effectivePriceCents < 1) {
      throw new Error("Plan price unavailable for fixed coupon");
    }
    if (discount.amountOffCents > effectivePriceCents) {
      discount = {
        kind: "fixed",
        amountOffCents: effectivePriceCents,
        amountOffUsd: effectivePriceCents / 100,
      };
    }
  }

  if (coupon.max_per_user !== null && coupon.max_per_user !== undefined) {
    const maxPerUser = parseFiniteNumber(coupon.max_per_user);
    if (
      maxPerUser === null ||
      !Number.isSafeInteger(maxPerUser) ||
      maxPerUser < 0
    ) {
      throw new CheckoutUserError("Invalid or expired coupon code");
    }
    if (maxPerUser === 0) {
      throw new CheckoutUserError(
        "You have already reached the usage limit for this coupon",
      );
    }
    const userRedemptions = await budget.run(() =>
      store.countUserCouponRedemptions(coupon.id, userId)
    );
    if (
      typeof userRedemptions !== "number" ||
      !Number.isSafeInteger(userRedemptions) ||
      userRedemptions < 0
    ) {
      throw new Error("Coupon redemption count unavailable");
    }
    if (userRedemptions >= maxPerUser) {
      throw new CheckoutUserError(
        "You have already reached the usage limit for this coupon",
      );
    }
  }

  logStep("Valid coupon found", {
    discountType: discount.kind,
    discountPercent: discount.kind === "percentage" ? discount.percentOff : 0,
    discountAmount: discount.kind === "fixed" ? discount.amountOffUsd : 0,
  });
  return { coupon, discount, totalRedemptions };
}

async function resolveOrCreateCustomer(params: {
  stripe: StripeCheckoutClient;
  trustedCustomerIds: readonly string[];
  excludedCustomerIds: ReadonlySet<string>;
  email: string;
  fullName: string | undefined;
  userId: string;
  attemptScope: string;
  budget: OperationBudget;
  logStep: CheckoutDeps["logStep"];
}): Promise<string> {
  if (params.trustedCustomerIds.length > 0) {
    return params.trustedCustomerIds[0];
  }
  const customerCreateParams = {
    email: params.email,
    name: params.fullName,
    metadata: {
      supabase_user_id: params.userId,
    },
  };
  const idempotencyKey = await deriveStripeIdempotencyKey("postora_cust", [
    params.userId,
    params.attemptScope,
    JSON.stringify(customerCreateParams),
  ]);
  const customer = await params.budget.run(
    () => params.stripe.customers.create(customerCreateParams, { idempotencyKey }),
    { countCall: true },
  );
  const createdCustomerId = asNonEmptyString(customer?.id);
  const createdOwner = extractMetadataUserId(customer?.metadata);
  const isExcluded =
    createdCustomerId !== null && params.excludedCustomerIds.has(createdCustomerId);
  const isDeleted = customer?.deleted === true;
  const isForeignOwner = createdOwner !== null && createdOwner !== params.userId;
  if (!createdCustomerId || isExcluded || isDeleted || isForeignOwner) {
    params.logStep("Stripe customer create returned excluded or invalid customer", {
      missingId: createdCustomerId === null,
      excluded: isExcluded,
      deleted: isDeleted,
      foreignOwner: isForeignOwner,
    });
    throw new CheckoutHistoryVerificationError(UNABLE_TO_VERIFY_HISTORY_ERROR);
  }
  return createdCustomerId;
}

async function runPostSessionCouponIncrement(params: {
  store: CheckoutStore;
  couponId: string;
  nextUses: number;
  verifiedEmail: string;
  couponIncrementTimeoutMs?: number;
  logStep: CheckoutDeps["logStep"];
}): Promise<void> {
  const { store, couponId, nextUses, verifiedEmail, logStep } = params;
  const timeoutMs =
    typeof params.couponIncrementTimeoutMs === "number" &&
      Number.isFinite(params.couponIncrementTimeoutMs) &&
      params.couponIncrementTimeoutMs > 0
      ? params.couponIncrementTimeoutMs
      : COUPON_INCREMENT_TIMEOUT_MS;

  let timerId: ReturnType<typeof setTimeout> | undefined;
  try {
    const incrementPromise = Promise.resolve().then(() =>
      store.incrementCouponUses(couponId, nextUses)
    );
    incrementPromise.catch(() => {});

    const timeoutPromise = new Promise<never>((_, reject) => {
      timerId = setTimeout(() => {
        const err = new Error("Coupon usage increment timed out");
        err.name = "TimeoutError";
        reject(err);
      }, timeoutMs);
    });

    await Promise.race([incrementPromise, timeoutPromise]);
  } catch (err) {
    logStep("Failed to increment coupon usage after session creation", {
      couponId,
      ...buildSafeErrorDiagnostics(err, verifiedEmail),
    });
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

async function resolvePricingAndOffer(params: {
  stripe: StripeCheckoutClient;
  planSlug: string;
  priceType: "monthly" | "yearly";
  customerIds: readonly string[];
  hasDbStripeSubscription: boolean;
  hasPriorStripeSubscription: boolean;
  verifiedEmail: string;
  budget: OperationBudget;
  logStep: CheckoutDeps["logStep"];
}): Promise<{
  priceId: string;
  firstMonthOfferApplied: boolean;
  offerCouponId?: string;
}> {
  const priceConfig = REGULAR_PRICE_IDS[params.planSlug as keyof typeof REGULAR_PRICE_IDS];
  if (!priceConfig) {
    throw new CheckoutUserError(`No price configuration found for plan: ${params.planSlug}`);
  }

  let priceId: string = params.priceType === "yearly" ? priceConfig.yearly : priceConfig.monthly;
  const runStripeOp = <T>(op: () => Promise<T>) => params.budget.run(op, { countCall: true });

  if (params.planSlug === "pro" && params.priceType === "monthly") {
    const eligibility = await checkFirstMonthOfferEligibility({
      stripe: params.stripe,
      customerIds: params.customerIds,
      hasDbStripeSubscription: params.hasDbStripeSubscription,
      hasPriorStripeSubscription: params.hasPriorStripeSubscription,
      hasUncheckedCustomerPages: false,
      runStripeOp,
    });
    params.logStep("First-month offer eligibility checked", eligibility);

    if (eligibility.eligible) {
      const offerCouponId = await ensureFirstMonthCoupon(params.stripe, runStripeOp);
      params.logStep("First-month discount applied", {
        priceId,
        couponId: offerCouponId,
        remainingSlots: eligibility.remainingSlots,
      });
      return { priceId, firstMonthOfferApplied: true, offerCouponId };
    }
    return { priceId, firstMonthOfferApplied: false };
  }

  if (params.planSlug === "pro" && params.priceType === "yearly") {
    try {
      const remainingSlots = await getRemainingEarlyBirdSlots(params.stripe, runStripeOp);
      if (remainingSlots > 0) {
        priceId = PRO_YEARLY_PROMO_PRICE_ID;
        params.logStep("Yearly promotional price applied", { priceId, remainingSlots });
      }
    } catch (promoErr) {
      if (promoErr instanceof RequestBudgetError) {
        throw promoErr;
      }
      params.logStep(
        "Error checking yearly promo eligibility, using regular price",
        buildSafeErrorDiagnostics(promoErr, params.verifiedEmail),
      );
    }
  }

  return { priceId, firstMonthOfferApplied: false };
}

/**
 * Orchestrates authenticated Stripe Checkout session creation under a shared
 * request-wide wall-clock deadline (`CHECKOUT_STRIPE_BUDGET_MS`) and a bounded
 * Stripe API call budget (`DEFAULT_CHECKOUT_MAX_STRIPE_CALLS`).
 */
export async function handleCheckoutRequest(
  deps: CheckoutDeps,
  params: {
    user: CheckoutUser;
    body: CheckoutRequestBody;
    origin: string;
    idempotencyKey?: string | null;
  },
): Promise<CheckoutResult> {
  const userId = asNonEmptyString(params.user.id);
  if (!userId) {
    throw new CheckoutUserError("Unauthorized: missing user ID", 401);
  }

  const verifiedEmail = asNonEmptyString(params.user.email);
  if (!verifiedEmail) {
    throw new CheckoutUserError("Unauthorized: user email not available", 401);
  }

  const planId = asNonEmptyString(params.body.plan_id);
  const priceType = params.body.price_type === "monthly" || params.body.price_type === "yearly"
    ? params.body.price_type
    : null;
  const couponCode = asNonEmptyString(params.body.coupon_code);
  const referralCode = asNonEmptyString(params.body.referral_code) ?? "";

  if (!planId || !params.body.price_type) {
    throw new CheckoutUserError("Missing plan_id or price_type");
  }
  if (!priceType) {
    throw new CheckoutUserError(`Invalid price_type: ${String(params.body.price_type)}`);
  }

  const rawHeaderIdempotencyKey = params.idempotencyKey !== undefined
    ? params.idempotencyKey
    : deps.idempotencyKey;
  const clientIdempotencyKey = resolveClientIdempotencyKey(
    params.body.idempotency_key,
    rawHeaderIdempotencyKey,
  );

  const getNowMs = deps.getNowMs ?? (() => Date.now());
  const requestStartMs = deps.requestStartMs ?? getNowMs();
  const budget = createOperationBudget({
    budgetMs: deps.requestBudgetMs ?? CHECKOUT_STRIPE_BUDGET_MS,
    startMs: requestStartMs,
    getNowMs,
    maxCalls: deps.maxStripeCalls ?? DEFAULT_CHECKOUT_MAX_STRIPE_CALLS,
    timeoutMessage: UNABLE_TO_VERIFY_HISTORY_ERROR,
    callCapMessage: UNABLE_TO_VERIFY_HISTORY_ERROR,
  });

  const attemptScope = clientIdempotencyKey !== null
    ? `client:${clientIdempotencyKey}`
    : `bucket:${Math.floor(requestStartMs / CHECKOUT_IDEMPOTENCY_BUCKET_MS)}`;

  deps.logStep("Checkout request", {
    plan_id: planId,
    price_type: priceType,
    hasCouponCode: Boolean(couponCode),
    hasReferralCode: Boolean(referralCode),
  });

  const plan = await budget.run(() => deps.store.findPlanById(planId));
  if (!plan) {
    throw new CheckoutUserError("Plan not found");
  }
  deps.logStep("Plan found", { slug: plan.slug, name: plan.name });

  const [profile, existingSubs] = await Promise.all([
    budget.run(() => deps.store.findProfileByUserId(userId)),
    budget.run(() => deps.store.findUserSubscriptions(userId)),
  ]);

  const dbCustomerIds = uniqueStrings(existingSubs.map((sub) => sub.stripe_customer_id));
  const candidateEmails = getStripeEmailLookupVariants(verifiedEmail);
  const {
    customerIds,
    trustedCustomerIds,
    foreignCustomerIds,
    missingCustomerIds,
  } = await resolveUserStripeCustomers({
    stripe: deps.stripe,
    emails: candidateEmails,
    dbCustomerIds,
    expectedUserId: userId,
    budget,
    logStep: deps.logStep,
  });

  const {
    hasPriorSubscription,
    activeCustomerIds,
    seenSubIds,
    missingCustomerIds: missingSubscriptionCustomerIds,
  } = await assertNoNonTerminalSubscription({
    stripe: deps.stripe,
    customerIds,
    storedCustomerIds: new Set(dbCustomerIds),
    expectedUserId: userId,
    budget,
    logStep: deps.logStep,
  });

  const excludedCustomerIds = new Set<string>([
    ...foreignCustomerIds,
    ...missingCustomerIds,
    ...missingSubscriptionCustomerIds,
  ]);

  const foreignLinkedSubIds = new Set(
    uniqueStrings(
      existingSubs
        .filter((row) => {
          const rowCustomerId = typeof row.stripe_customer_id === "string"
            ? row.stripe_customer_id.trim()
            : "";
          return rowCustomerId.length > 0 && foreignCustomerIds.has(rowCustomerId);
        })
        .map((row) => row.stripe_subscription_id),
    ),
  );
  const eligibleStoredSubscriptionIds = uniqueStrings(
    existingSubs
      .filter((row) => {
        const rowCustomerId = typeof row.stripe_customer_id === "string"
          ? row.stripe_customer_id.trim()
          : "";
        return !rowCustomerId || !foreignCustomerIds.has(rowCustomerId);
      })
      .map((row) => row.stripe_subscription_id),
  ).filter((subId) => !foreignLinkedSubIds.has(subId));

  await verifyStoredFallbackSubscriptions({
    stripe: deps.stripe,
    storedSubscriptionIds: eligibleStoredSubscriptionIds,
    seenSubIds,
    foreignCustomerIds,
    excludedCustomerIds,
    knownCustomerIds: new Set(activeCustomerIds),
    expectedUserId: userId,
    budget,
    logStep: deps.logStep,
  });

  budget.checkBudget();
  const hasDbStripeSubscription = existingSubs.some(
    (sub) =>
      typeof sub.stripe_subscription_id === "string" &&
      sub.stripe_subscription_id.trim().length > 0,
  );
  const { priceId, firstMonthOfferApplied, offerCouponId } = await resolvePricingAndOffer({
    stripe: deps.stripe,
    planSlug: plan.slug,
    priceType,
    customerIds: activeCustomerIds,
    hasDbStripeSubscription,
    hasPriorStripeSubscription: hasPriorSubscription,
    verifiedEmail,
    budget,
    logStep: deps.logStep,
  });

  deps.logStep("Using price ID", { priceId, priceType, firstMonthOfferApplied });

  let appliedCouponId = offerCouponId;
  let validCoupon: CheckoutCoupon | null = null;
  let validatedDiscount: ValidatedCouponDiscount | null = null;
  let totalRedemptions = 0;

  if (firstMonthOfferApplied && couponCode) {
    deps.logStep("Ignoring client coupon because first-month offer applies");
  } else if (couponCode) {
    const validated = await validateClientCoupon({
      store: deps.store,
      couponCode,
      userId,
      plan,
      priceType,
      priceId,
      nowMs: getNowMs(),
      budget,
      logStep: deps.logStep,
    });
    validCoupon = validated.coupon;
    validatedDiscount = validated.discount;
    totalRedemptions = validated.totalRedemptions;

    const couponToCreate = validCoupon;
    const discount = validatedDiscount;
    const couponName = truncateCodePoints(
      `Promo: ${couponToCreate.code}`,
      MAX_STRIPE_COUPON_NAME_LENGTH,
    );
    const couponCreateParams = {
      ...(discount.kind === "percentage"
        ? { percent_off: discount.percentOff }
        : { amount_off: discount.amountOffCents, currency: "usd" }),
      duration: "once" as const,
      name: couponName,
      metadata: {
        postora_coupon_id: couponToCreate.id,
        postora_coupon_code: couponToCreate.code,
      },
    };
    const couponIdempotencyKey = await deriveStripeIdempotencyKey("postora_cpn", [
      userId,
      attemptScope,
      JSON.stringify(couponCreateParams),
    ]);
    const stripeCoupon = await budget.run(
      () =>
        deps.stripe.coupons.create(couponCreateParams, {
          idempotencyKey: couponIdempotencyKey,
        }),
      { countCall: true },
    );
    appliedCouponId = stripeCoupon.id;
    deps.logStep("Created Stripe coupon", { stripeCouponId: appliedCouponId });
  }

  const trustedSet = new Set(trustedCustomerIds);
  const trustedActiveCustomerIds = activeCustomerIds.filter(
    (id) => trustedSet.has(id) && !excludedCustomerIds.has(id),
  );
  const normalizedEmail = normalizeStripeCustomerEmail(verifiedEmail);
  const fullName = asNonEmptyString(profile?.full_name) ?? undefined;
  const customerId = await resolveOrCreateCustomer({
    stripe: deps.stripe,
    trustedCustomerIds: trustedActiveCustomerIds,
    excludedCustomerIds,
    email: normalizedEmail,
    fullName,
    userId,
    attemptScope,
    budget,
    logStep: deps.logStep,
  });
  deps.logStep("Customer resolved", { reusedTrustedCustomer: trustedActiveCustomerIds.length > 0 });

  // Stripe Checkout rejects combining `discounts` with `allow_promotion_codes`.
  const discountParams = appliedCouponId
    ? { discounts: [{ coupon: appliedCouponId }] }
    : { allow_promotion_codes: true };

  const sessionConfig: CheckoutSessionCreateParams = {
    customer: customerId,
    line_items: [{ price: priceId, quantity: 1 }],
    mode: "subscription",
    success_url: `${params.origin}/subscription/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${params.origin}/subscription/cancel`,
    ...discountParams,
    metadata: {
      user_id: userId,
      plan_id: plan.id,
      plan_slug: plan.slug,
      plan_name: plan.name,
      price_type: priceType,
      coupon_id: validCoupon?.id || "",
      coupon_code: validCoupon?.code || "",
      referral_code: referralCode,
      first_month_offer_applied: firstMonthOfferApplied ? "true" : "false",
    },
    subscription_data: {
      metadata: {
        user_id: userId,
        plan_id: plan.id,
        plan_slug: plan.slug,
      },
    },
  };

  const sessionIdempotencyKey = await deriveStripeIdempotencyKey("postora_sess", [
    userId,
    attemptScope,
    JSON.stringify(sessionConfig),
  ]);

  const session = await budget.run(
    () =>
      deps.stripe.checkout.sessions.create(sessionConfig, {
        idempotencyKey: sessionIdempotencyKey,
      }),
    { countCall: true },
  );
  deps.logStep("Checkout session created", { hasUrl: Boolean(session.url) });

  if (validCoupon) {
    await runPostSessionCouponIncrement({
      store: deps.store,
      couponId: validCoupon.id,
      nextUses: totalRedemptions + 1,
      verifiedEmail,
      couponIncrementTimeoutMs: deps.couponIncrementTimeoutMs,
      logStep: deps.logStep,
    });
  }

  return {
    url: session.url,
    session_id: session.id,
    discount_applied: Boolean(validCoupon),
    discount_percent: validatedDiscount?.kind === "percentage" ? validatedDiscount.percentOff : 0,
    discount_amount: validatedDiscount?.kind === "fixed" ? validatedDiscount.amountOffUsd : 0,
    first_month_offer_applied: firstMonthOfferApplied,
  };
}
