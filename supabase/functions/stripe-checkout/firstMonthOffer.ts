import { extractStripeId } from "../stripe-webhook/metadata.ts";
import {
  isStripeNotFoundError,
  type StripeCustomerLike,
} from "../stripe-webhook/subscriptionSelection.ts";

export const REGULAR_PRICE_IDS = {
  pro: {
    monthly: "price_1TMF1W07RNvknHFcjDqtIPiG", // $19.99/month (live)
    yearly: "price_1TMF1W07RNvknHFce9mxczSu", // $199.99/year (live)
  },
  business: {
    monthly: "price_1TMF1X07RNvknHFcCXqavjD7", // $49.99/month (live)
    yearly: "price_1TMF1Y07RNvknHFcnV3Lan1K", // $499.99/year (live)
  },
} as const;

// Yearly promo price remains active for Phase B (out of scope to change).
// Monthly promo price price_1TMF1a07RNvknHFcuZUDzZSb MUST NOT be used for new checkouts.
export const PRO_YEARLY_PROMO_PRICE_ID = "price_1TMF1b07RNvknHFckI9I49oD";

export const PROMO_USER_LIMIT = 100;

export const FIRST_MONTH_COUPON_ID = "postora_pro_first_month_5";
export const PRO_REGULAR_MONTHLY_PRICE_CENTS = 1999;
export const FIRST_MONTH_DISCOUNT_AMOUNT_CENTS = 1499;
export const FIRST_MONTH_DISCOUNT_CURRENCY = "usd";
export const FIRST_MONTH_DISCOUNT_DURATION = "once";

export const NON_TERMINAL_SUBSCRIPTION_STATUSES = new Set([
  "active",
  "trialing",
  "past_due",
  "unpaid",
  "incomplete",
  "paused",
]);

export interface StripeCouponLike {
  id: string;
  valid?: boolean | null;
  amount_off?: number | null;
  currency?: string | null;
  duration?: string | null;
  applies_to?: {
    products?: string[] | null;
  } | null;
}

export interface StripePriceLike {
  id: string;
  product?: string | { id?: string | null } | null;
}

export interface StripePromoClient {
  customers: {
    list(params: {
      email: string;
      limit: number;
      starting_after?: string;
    }): Promise<{
      data: StripeCustomerLike[];
      has_more?: boolean;
    }>;
  };
  subscriptions: {
    list(params: {
      customer?: string;
      status: "active" | "all";
      limit: number;
      starting_after?: string;
    }): Promise<{
      data: Array<{
        id: string;
        status?: string;
        metadata?: Record<string, string | null | undefined> | null;
      }>;
      has_more?: boolean;
    }>;
  };
  prices: {
    retrieve(id: string): Promise<StripePriceLike>;
  };
  coupons: {
    retrieve(id: string, params?: { expand?: string[] }): Promise<StripeCouponLike>;
    create(params: {
      id: string;
      amount_off: number;
      currency: string;
      duration: "once";
      name: string;
      applies_to: { products: string[] };
      expand?: string[];
    }): Promise<StripeCouponLike>;
  };
}

export interface FirstMonthEligibilityResult {
  eligible: boolean;
  remainingSlots: number;
  reason: "eligible" | "prior_subscription" | "limit_reached" | "customer_history_incomplete";
}

export function isStripeAlreadyExistsError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { statusCode?: number; code?: string; message?: string };
  if (err.code === "resource_already_exists") return true;
  return typeof err.message === "string" && /already exists/i.test(err.message);
}

export function validateFirstMonthCoupon(
  coupon: StripeCouponLike,
  expectedProProductId: string,
): void {
  if (coupon.valid === false) {
    throw new Error(`First-month Stripe coupon ${FIRST_MONTH_COUPON_ID} is not valid`);
  }
  if (
    coupon.amount_off !== FIRST_MONTH_DISCOUNT_AMOUNT_CENTS ||
    (coupon.currency ?? "").toLowerCase() !== FIRST_MONTH_DISCOUNT_CURRENCY ||
    coupon.duration !== FIRST_MONTH_DISCOUNT_DURATION
  ) {
    throw new Error(
      `First-month Stripe coupon ${FIRST_MONTH_COUPON_ID} has unexpected discount terms`,
    );
  }
  const products = coupon.applies_to?.products;
  if (
    !Array.isArray(products) ||
    products.length !== 1 ||
    products[0] !== expectedProProductId
  ) {
    throw new Error(
      `First-month Stripe coupon ${FIRST_MONTH_COUPON_ID} is not restricted to Pro product ${expectedProProductId}`,
    );
  }
}

export type RunStripeOp = <T>(operation: () => Promise<T>) => Promise<T>;

const defaultRunStripeOp: RunStripeOp = (operation) => operation();

export async function getRemainingEarlyBirdSlots(
  stripe: Pick<StripePromoClient, "subscriptions">,
  runStripeOp: RunStripeOp = defaultRunStripeOp,
): Promise<number> {
  const activeSubs = await runStripeOp(() =>
    stripe.subscriptions.list({
      status: "active",
      limit: PROMO_USER_LIMIT,
    })
  );
  if (activeSubs.has_more) return 0;
  return Math.max(0, PROMO_USER_LIMIT - activeSubs.data.length);
}

export async function checkFirstMonthOfferEligibility(params: {
  stripe: Pick<StripePromoClient, "subscriptions">;
  customerIds: readonly string[];
  hasDbStripeSubscription: boolean;
  hasPriorStripeSubscription?: boolean;
  hasUncheckedCustomerPages?: boolean;
  getRemainingSlots?: () => Promise<number>;
  runStripeOp?: RunStripeOp;
}): Promise<FirstMonthEligibilityResult> {
  if (params.hasDbStripeSubscription || params.hasPriorStripeSubscription) {
    return { eligible: false, remainingSlots: 0, reason: "prior_subscription" };
  }

  if (params.hasUncheckedCustomerPages) {
    return { eligible: false, remainingSlots: 0, reason: "customer_history_incomplete" };
  }

  const runOp = params.runStripeOp ?? defaultRunStripeOp;
  if (params.hasPriorStripeSubscription === undefined) {
    for (const customerId of params.customerIds) {
      const priorSubs = await runOp(() =>
        params.stripe.subscriptions.list({
          customer: customerId,
          status: "all",
          limit: 1,
        })
      );
      if (priorSubs.data.length > 0) {
        return { eligible: false, remainingSlots: 0, reason: "prior_subscription" };
      }
    }
  }

  const remainingSlots = params.getRemainingSlots
    ? await params.getRemainingSlots()
    : await getRemainingEarlyBirdSlots(params.stripe, runOp);
  if (remainingSlots <= 0) {
    return { eligible: false, remainingSlots: 0, reason: "limit_reached" };
  }

  return { eligible: true, remainingSlots, reason: "eligible" };
}

export async function ensureFirstMonthCoupon(
  stripe: Pick<StripePromoClient, "coupons" | "prices">,
  runStripeOp: RunStripeOp = defaultRunStripeOp,
): Promise<string> {
  const proPrice = await runOpRetrievePrice(stripe, runStripeOp);
  const proProductId = extractStripeId(proPrice.product);
  if (!proProductId) {
    throw new Error(
      `Unable to resolve Pro Stripe product ID from price ${REGULAR_PRICE_IDS.pro.monthly}`,
    );
  }

  try {
    const existing = await runStripeOp(() =>
      stripe.coupons.retrieve(FIRST_MONTH_COUPON_ID, {
        expand: ["applies_to"],
      })
    );
    validateFirstMonthCoupon(existing, proProductId);
    return existing.id;
  } catch (error) {
    if (!isStripeNotFoundError(error)) {
      throw error;
    }
  }

  try {
    const created = await runStripeOp(() =>
      stripe.coupons.create({
        id: FIRST_MONTH_COUPON_ID,
        amount_off: FIRST_MONTH_DISCOUNT_AMOUNT_CENTS,
        currency: FIRST_MONTH_DISCOUNT_CURRENCY,
        duration: FIRST_MONTH_DISCOUNT_DURATION,
        name: "Pro First Month ($5)",
        applies_to: { products: [proProductId] },
        expand: ["applies_to"],
      })
    );
    validateFirstMonthCoupon(created, proProductId);
    return created.id;
  } catch (createError) {
    if (isStripeAlreadyExistsError(createError)) {
      const concurrent = await runStripeOp(() =>
        stripe.coupons.retrieve(FIRST_MONTH_COUPON_ID, {
          expand: ["applies_to"],
        })
      );
      validateFirstMonthCoupon(concurrent, proProductId);
      return concurrent.id;
    }
    throw createError;
  }
}

function runOpRetrievePrice(
  stripe: Pick<StripePromoClient, "prices">,
  runStripeOp: RunStripeOp,
): Promise<StripePriceLike> {
  return runStripeOp(() => stripe.prices.retrieve(REGULAR_PRICE_IDS.pro.monthly));
}
