import {
  extractMetadataUserId,
  MAX_STRIPE_CUSTOMERS_PER_EMAIL,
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
}

export interface CheckoutProfile {
  email?: string | null;
  full_name?: string | null;
}

export interface CheckoutUserSubscription {
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
}

export interface CheckoutCoupon {
  id: string;
  code: string;
  discount_amount: number | null;
  discount_percent: number | null;
  valid_from: string | null;
  valid_until: string | null;
  max_uses: number | null;
  current_uses: number | null;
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
    create(params: {
      email?: string;
      name?: string;
      metadata?: Record<string, string>;
    }): Promise<{ id: string }>;
  };
  coupons: StripePromoClient["coupons"] & {
    create(params: {
      id?: string;
      amount_off?: number;
      percent_off?: number;
      currency?: string;
      duration: "once";
      name?: string;
      applies_to?: { products: string[] };
      metadata?: Record<string, string>;
      expand?: string[];
    }): Promise<StripeCouponLike>;
  };
  checkout: {
    sessions: {
      create(params: CheckoutSessionCreateParams): Promise<{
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
  incrementCouponUses(couponId: string, nextUses: number): Promise<void>;
}

export interface CheckoutRequestBody {
  plan_id?: unknown;
  price_type?: unknown;
  coupon_code?: unknown;
  referral_code?: unknown;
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
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

export const CUSTOMER_SUBSCRIPTION_CONCURRENCY = 5;

async function paginateCustomersForEmail(
  stripe: StripeCheckoutClient,
  email: string,
  expectedUserId?: string,
): Promise<{
  taggedCustomerIds: string[];
  untaggedCustomerIds: string[];
  hasMoreCustomers: boolean;
}> {
  const taggedCustomerIds: string[] = [];
  const untaggedCustomerIds: string[] = [];
  let startingAfter: string | undefined;
  let fetchedForEmail = 0;

  while (true) {
    const page = await stripe.customers.list({
      email,
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    fetchedForEmail += page.data.length;

    for (const customer of page.data) {
      const customerOwner = expectedUserId
        ? extractMetadataUserId(customer.metadata)
        : null;
      if (expectedUserId && customerOwner && customerOwner !== expectedUserId) {
        continue;
      }
      if (expectedUserId && customerOwner === expectedUserId) {
        taggedCustomerIds.push(customer.id);
      } else {
        untaggedCustomerIds.push(customer.id);
      }
    }

    if (!page.has_more) {
      return { taggedCustomerIds, untaggedCustomerIds, hasMoreCustomers: false };
    }
    if (page.data.length === 0 || fetchedForEmail >= MAX_STRIPE_CUSTOMERS_PER_EMAIL) {
      return { taggedCustomerIds, untaggedCustomerIds, hasMoreCustomers: true };
    }
    const nextCursor = page.data[page.data.length - 1].id;
    if (nextCursor === startingAfter) {
      return { taggedCustomerIds, untaggedCustomerIds, hasMoreCustomers: true };
    }
    startingAfter = nextCursor;
  }
}

async function resolveUserStripeCustomers(params: {
  stripe: StripeCheckoutClient;
  emails: readonly string[];
  dbCustomerIds: readonly string[];
  expectedUserId?: string;
}): Promise<{ customerIds: string[]; hasMoreCustomers: boolean }> {
  const orderedTagged: string[] = [];
  const orderedUntagged: string[] = [];
  let hasMoreCustomers = false;

  for (const email of params.emails) {
    const pageResult = await paginateCustomersForEmail(
      params.stripe,
      email,
      params.expectedUserId,
    );
    if (pageResult.hasMoreCustomers) hasMoreCustomers = true;
    orderedTagged.push(...pageResult.taggedCustomerIds);
    orderedUntagged.push(...pageResult.untaggedCustomerIds);
  }

  // Ownership precedence: DB-linked customers first, then metadata-tagged owner, then untagged email matches.
  const customerIds = uniqueStrings([
    ...params.dbCustomerIds,
    ...orderedTagged,
    ...orderedUntagged,
  ]);

  return { customerIds, hasMoreCustomers };
}

async function assertNoNonTerminalSubscription(
  stripe: StripeCheckoutClient,
  customerIds: readonly string[],
  logStep: CheckoutDeps["logStep"],
): Promise<{ hasPriorSubscription: boolean }> {
  let hasPriorSubscription = false;

  for (let i = 0; i < customerIds.length; i += CUSTOMER_SUBSCRIPTION_CONCURRENCY) {
    const batch = customerIds.slice(i, i + CUSTOMER_SUBSCRIPTION_CONCURRENCY);
    await Promise.all(
      batch.map(async (customerId) => {
        let startingAfter: string | undefined;
        while (true) {
          const page = await stripe.subscriptions.list({
            customer: customerId,
            status: "all",
            limit: 100,
            ...(startingAfter ? { starting_after: startingAfter } : {}),
          });
          if (page.data.length > 0) {
            hasPriorSubscription = true;
          }
          for (const sub of page.data) {
            if (sub.status && NON_TERMINAL_SUBSCRIPTION_STATUSES.has(sub.status)) {
              logStep("User already has non-terminal subscription", {
                subscriptionId: sub.id,
                status: sub.status,
              });
              throw new Error(
                "You already have an active subscription. Please manage your existing subscription from the billing portal.",
              );
            }
          }
          if (!page.has_more || page.data.length === 0) break;
          const nextCursor = page.data[page.data.length - 1].id;
          if (nextCursor === startingAfter) break;
          startingAfter = nextCursor;
        }
      }),
    );
  }

  return { hasPriorSubscription };
}

async function validateClientCoupon(
  store: CheckoutStore,
  couponCode: string,
  logStep: CheckoutDeps["logStep"],
): Promise<CheckoutCoupon> {
  logStep("Validating coupon", { couponCode });
  const coupon = await store.findActiveCouponByCode(couponCode.toUpperCase());
  if (!coupon) {
    throw new Error("Invalid or expired coupon code");
  }

  const now = new Date();
  const validFrom = coupon.valid_from ? new Date(coupon.valid_from) : null;
  const validUntil = coupon.valid_until ? new Date(coupon.valid_until) : null;

  if (validFrom && now < validFrom) {
    throw new Error("This coupon is not yet valid");
  }
  if (validUntil && now > validUntil) {
    throw new Error("This coupon has expired");
  }
  if (coupon.max_uses && (coupon.current_uses ?? 0) >= coupon.max_uses) {
    throw new Error("This coupon has reached its usage limit");
  }

  logStep("Valid coupon found", {
    discountAmount: coupon.discount_amount || 0,
    discountPercent: coupon.discount_percent || 0,
  });
  return coupon;
}

async function resolveOrCreateCustomer(params: {
  stripe: StripeCheckoutClient;
  candidateCustomerIds: readonly string[];
  email: string | undefined;
  fullName: string | undefined;
  userId: string;
}): Promise<string> {
  if (params.candidateCustomerIds.length > 0) {
    return params.candidateCustomerIds[0];
  }
  const customer = await params.stripe.customers.create({
    email: params.email,
    name: params.fullName,
    metadata: {
      supabase_user_id: params.userId,
    },
  });
  return customer.id;
}

async function resolvePricingAndOffer(params: {
  stripe: StripeCheckoutClient;
  planSlug: string;
  priceType: "monthly" | "yearly";
  customerIds: readonly string[];
  hasDbStripeSubscription: boolean;
  hasPriorStripeSubscription: boolean;
  hasUncheckedCustomerPages: boolean;
  logStep: CheckoutDeps["logStep"];
}): Promise<{
  priceId: string;
  firstMonthOfferApplied: boolean;
  offerCouponId?: string;
}> {
  const priceConfig = REGULAR_PRICE_IDS[params.planSlug as keyof typeof REGULAR_PRICE_IDS];
  if (!priceConfig) {
    throw new Error(`No price configuration found for plan: ${params.planSlug}`);
  }

  let priceId: string = params.priceType === "yearly" ? priceConfig.yearly : priceConfig.monthly;

  if (params.planSlug === "pro" && params.priceType === "monthly") {
    const eligibility = await checkFirstMonthOfferEligibility({
      stripe: params.stripe,
      customerIds: params.customerIds,
      hasDbStripeSubscription: params.hasDbStripeSubscription,
      hasPriorStripeSubscription: params.hasPriorStripeSubscription,
      hasUncheckedCustomerPages: params.hasUncheckedCustomerPages,
    });
    params.logStep("First-month offer eligibility checked", eligibility);

    if (eligibility.eligible) {
      const offerCouponId = await ensureFirstMonthCoupon(params.stripe);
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
      const remainingSlots = await getRemainingEarlyBirdSlots(params.stripe);
      if (remainingSlots > 0) {
        priceId = PRO_YEARLY_PROMO_PRICE_ID;
        params.logStep("Yearly promotional price applied", { priceId, remainingSlots });
      }
    } catch (promoErr) {
      params.logStep("Error checking yearly promo eligibility, using regular price", {
        error: promoErr instanceof Error ? promoErr.message : String(promoErr),
      });
    }
  }

  return { priceId, firstMonthOfferApplied: false };
}

export async function handleCheckoutRequest(
  deps: CheckoutDeps,
  params: {
    user: CheckoutUser;
    body: CheckoutRequestBody;
    origin: string;
  },
): Promise<CheckoutResult> {
  const planId = asNonEmptyString(params.body.plan_id);
  const priceType = params.body.price_type === "monthly" || params.body.price_type === "yearly"
    ? params.body.price_type
    : null;
  const couponCode = asNonEmptyString(params.body.coupon_code);
  const referralCode = asNonEmptyString(params.body.referral_code) ?? "";

  if (!planId || !params.body.price_type) {
    throw new Error("Missing plan_id or price_type");
  }
  if (!priceType) {
    throw new Error(`Invalid price_type: ${String(params.body.price_type)}`);
  }

  deps.logStep("Checkout request", {
    plan_id: planId,
    price_type: priceType,
    hasCouponCode: Boolean(couponCode),
    hasReferralCode: Boolean(referralCode),
  });

  const plan = await deps.store.findPlanById(planId);
  if (!plan) {
    throw new Error("Plan not found");
  }
  deps.logStep("Plan found", { slug: plan.slug, name: plan.name });

  const [profile, existingSubs] = await Promise.all([
    deps.store.findProfileByUserId(params.user.id),
    deps.store.findUserSubscriptions(params.user.id),
  ]);

  const dbCustomerIds = uniqueStrings(existingSubs.map((sub) => sub.stripe_customer_id));
  const candidateEmails = uniqueStrings([profile?.email, params.user.email]);
  const { customerIds, hasMoreCustomers } = await resolveUserStripeCustomers({
    stripe: deps.stripe,
    emails: candidateEmails,
    dbCustomerIds,
    expectedUserId: params.user.id,
  });

  if (hasMoreCustomers) {
    deps.logStep("Customer pagination incomplete, rejecting checkout", {
      customerCount: customerIds.length,
    });
    throw new Error(
      "Unable to verify existing subscription history for this account. Please contact support.",
    );
  }

  const { hasPriorSubscription } = await assertNoNonTerminalSubscription(
    deps.stripe,
    customerIds,
    deps.logStep,
  );

  const hasDbStripeSubscription = existingSubs.some((sub) => Boolean(sub.stripe_subscription_id));
  const { priceId, firstMonthOfferApplied, offerCouponId } = await resolvePricingAndOffer({
    stripe: deps.stripe,
    planSlug: plan.slug,
    priceType,
    customerIds,
    hasDbStripeSubscription,
    hasPriorStripeSubscription: hasPriorSubscription,
    hasUncheckedCustomerPages: hasMoreCustomers,
    logStep: deps.logStep,
  });

  deps.logStep("Using price ID", { priceId, priceType, firstMonthOfferApplied });

  let appliedCouponId = offerCouponId;
  let validCoupon: CheckoutCoupon | null = null;
  let discountAmount = 0;
  let discountPercent = 0;

  if (firstMonthOfferApplied && couponCode) {
    deps.logStep("Ignoring client coupon because first-month offer applies");
  } else if (couponCode) {
    validCoupon = await validateClientCoupon(deps.store, couponCode, deps.logStep);
    discountAmount = validCoupon.discount_amount || 0;
    discountPercent = validCoupon.discount_percent || 0;

    const stripeCoupon = await deps.stripe.coupons.create({
      ...(discountPercent > 0
        ? { percent_off: discountPercent }
        : { amount_off: Math.round(discountAmount * 100), currency: "usd" }),
      duration: "once",
      name: `Promo: ${validCoupon.code}`,
      metadata: {
        postora_coupon_id: validCoupon.id,
        postora_coupon_code: validCoupon.code,
      },
    });
    appliedCouponId = stripeCoupon.id;
    deps.logStep("Created Stripe coupon", { stripeCouponId: appliedCouponId });
  }

  const customerId = await resolveOrCreateCustomer({
    stripe: deps.stripe,
    candidateCustomerIds: customerIds,
    email: profile?.email || params.user.email || undefined,
    fullName: profile?.full_name || undefined,
    userId: params.user.id,
  });
  deps.logStep("Customer resolved", { customerId });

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
      user_id: params.user.id,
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
        user_id: params.user.id,
        plan_id: plan.id,
        plan_slug: plan.slug,
      },
    },
  };

  const session = await deps.stripe.checkout.sessions.create(sessionConfig);
  deps.logStep("Checkout session created", { sessionId: session.id, url: session.url });

  if (validCoupon) {
    await deps.store.incrementCouponUses(
      validCoupon.id,
      (validCoupon.current_uses || 0) + 1,
    );
  }

  return {
    url: session.url,
    session_id: session.id,
    discount_applied: !!validCoupon,
    discount_percent: discountPercent,
    discount_amount: discountAmount,
    first_month_offer_applied: firstMonthOfferApplied,
  };
}
