import { extractStripeId } from "../stripe-webhook/metadata.ts";
import { isStripeNotFoundError } from "../stripe-webhook/subscriptionSelection.ts";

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
export const FIRST_MONTH_DISCOUNT_AMOUNT_CENTS = 1499;
export const FIRST_MONTH_DISCOUNT_CURRENCY = "usd";
export const FIRST_MONTH_DISCOUNT_DURATION = "once";

export interface StripeCouponLike {
  id: string;
  valid?: boolean | null;
  amount_off?: number | null;
  currency?: string | null;
  duration?: string | null;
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
    }): Promise<{ data: Array<{ id: string }> }>;
  };
  subscriptions: {
    list(params: {
      customer?: string;
      status: "active" | "all";
      limit: number;
    }): Promise<{ data: Array<{ id: string; status?: string }>; has_more?: boolean }>;
  };
  prices: {
    retrieve(id: string): Promise<StripePriceLike>;
  };
  coupons: {
    retrieve(id: string): Promise<StripeCouponLike>;
    create(params: {
      id: string;
      amount_off: number;
      currency: string;
      duration: "once";
      name: string;
      applies_to?: { products: string[] };
    }): Promise<StripeCouponLike>;
  };
}

export interface FirstMonthEligibilityResult {
  eligible: boolean;
  remainingSlots: number;
  reason: "eligible" | "prior_subscription" | "limit_reached";
}

export function isStripeAlreadyExistsError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { statusCode?: number; code?: string; message?: string };
  if (err.code === "resource_already_exists") return true;
  return typeof err.message === "string" && /already exists/i.test(err.message);
}

export function validateFirstMonthCoupon(coupon: StripeCouponLike): void {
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
}

export async function getRemainingEarlyBirdSlots(
  stripe: Pick<StripePromoClient, "subscriptions">,
): Promise<number> {
  const activeSubs = await stripe.subscriptions.list({
    status: "active",
    limit: PROMO_USER_LIMIT,
  });
  if (activeSubs.has_more) return 0;
  return Math.max(0, PROMO_USER_LIMIT - activeSubs.data.length);
}

export async function checkFirstMonthOfferEligibility(params: {
  stripe: Pick<StripePromoClient, "subscriptions">;
  customerIds: readonly string[];
  hasDbStripeSubscription: boolean;
}): Promise<FirstMonthEligibilityResult> {
  if (params.hasDbStripeSubscription) {
    return { eligible: false, remainingSlots: 0, reason: "prior_subscription" };
  }

  for (const customerId of params.customerIds) {
    const priorSubs = await params.stripe.subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 1,
    });
    if (priorSubs.data.length > 0) {
      return { eligible: false, remainingSlots: 0, reason: "prior_subscription" };
    }
  }

  const remainingSlots = await getRemainingEarlyBirdSlots(params.stripe);
  if (remainingSlots <= 0) {
    return { eligible: false, remainingSlots: 0, reason: "limit_reached" };
  }

  return { eligible: true, remainingSlots, reason: "eligible" };
}

export async function ensureFirstMonthCoupon(
  stripe: Pick<StripePromoClient, "coupons" | "prices">,
): Promise<string> {
  try {
    const existing = await stripe.coupons.retrieve(FIRST_MONTH_COUPON_ID);
    validateFirstMonthCoupon(existing);
    return existing.id;
  } catch (error) {
    if (!isStripeNotFoundError(error)) {
      throw error;
    }
  }

  const proPrice = await stripe.prices.retrieve(REGULAR_PRICE_IDS.pro.monthly);
  const proProductId = extractStripeId(proPrice.product);

  try {
    const created = await stripe.coupons.create({
      id: FIRST_MONTH_COUPON_ID,
      amount_off: FIRST_MONTH_DISCOUNT_AMOUNT_CENTS,
      currency: FIRST_MONTH_DISCOUNT_CURRENCY,
      duration: FIRST_MONTH_DISCOUNT_DURATION,
      name: "Pro First Month ($5)",
      ...(proProductId ? { applies_to: { products: [proProductId] } } : {}),
    });
    validateFirstMonthCoupon(created);
    return created.id;
  } catch (createError) {
    if (isStripeAlreadyExistsError(createError)) {
      const concurrent = await stripe.coupons.retrieve(FIRST_MONTH_COUPON_ID);
      validateFirstMonthCoupon(concurrent);
      return concurrent.id;
    }
    throw createError;
  }
}
