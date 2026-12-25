import { buildSafeErrorDiagnostics } from "../_shared/billingLogRedaction.ts";
import { RequestBudgetError } from "../_shared/requestBudget.ts";
import {
  checkFirstMonthOfferEligibility,
  getRemainingEarlyBirdSlots,
  type RunStripeOp,
  type StripePromoClient,
} from "../stripe-checkout/firstMonthOffer.ts";

export const REMAINING_SLOTS_CACHE_TTL_MS = 5 * 60 * 1000;

interface RemainingSlotsCacheEntry {
  remainingSlots: number;
  expiresAtMs: number;
}

let remainingSlotsCache: RemainingSlotsCacheEntry | null = null;

export function resetOfferEligibilityCache(): void {
  remainingSlotsCache = null;
}

export async function getCachedRemainingEarlyBirdSlots(
  stripe: Pick<StripePromoClient, "subscriptions">,
  nowMs = Date.now(),
  runStripeOp?: RunStripeOp,
): Promise<number> {
  if (remainingSlotsCache && nowMs < remainingSlotsCache.expiresAtMs) {
    return remainingSlotsCache.remainingSlots;
  }

  const remainingSlots = await getRemainingEarlyBirdSlots(stripe, runStripeOp);
  remainingSlotsCache = {
    remainingSlots,
    expiresAtMs: nowMs + REMAINING_SLOTS_CACHE_TTL_MS,
  };
  return remainingSlots;
}

export interface UserSubscriptionHistoryRow {
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
}

export interface UserSubscriptionHistoryClient {
  from(table: "user_subscriptions"): {
    select(columns: string): {
      eq(column: string, value: string): PromiseLike<{
        data: UserSubscriptionHistoryRow[] | null;
        error: { message: string; code?: string } | null;
      }>;
    };
  };
}

export async function resolveFirstMonthOfferStatus(params: {
  supabaseClient: UserSubscriptionHistoryClient;
  stripe: Pick<StripePromoClient, "subscriptions">;
  userId: string;
  customerIds: readonly string[];
  hasUncheckedCustomerPages?: boolean;
  prefetchedUserSubscriptions?: readonly UserSubscriptionHistoryRow[];
  checkedCustomerIds?: readonly string[];
  hasPriorStripeSubscription?: boolean;
  nowMs?: number;
  runStripeOp?: <T>(op: () => Promise<T>) => Promise<T>;
  logStep?: (step: string, details?: unknown) => void;
}): Promise<{ first_month_offer_eligible: boolean; promo_remaining_slots: number }> {
  try {
    if (params.hasUncheckedCustomerPages || params.hasPriorStripeSubscription) {
      return { first_month_offer_eligible: false, promo_remaining_slots: 0 };
    }

    let rows: readonly UserSubscriptionHistoryRow[];
    if (params.prefetchedUserSubscriptions) {
      rows = params.prefetchedUserSubscriptions;
    } else {
      const { data: dbSubs, error: dbSubsError } = await params.supabaseClient
        .from("user_subscriptions")
        .select("stripe_customer_id, stripe_subscription_id")
        .eq("user_id", params.userId);

      if (dbSubsError) {
        params.logStep?.(
          "DB subscription history lookup failed, failing closed on offer",
          buildSafeErrorDiagnostics(dbSubsError),
        );
        return { first_month_offer_eligible: false, promo_remaining_slots: 0 };
      }
      rows = dbSubs ?? [];
    }

    const hasDbStripeSubscription = rows.some(
      (row) =>
        typeof row.stripe_subscription_id === "string" &&
        row.stripe_subscription_id.trim().length > 0,
    );
    const alreadyChecked = new Set(
      (params.checkedCustomerIds ?? [])
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter((id) => id.length > 0),
    );
    const mergedCustomerIds = Array.from(
      new Set([
        ...params.customerIds
          .map((id) => (typeof id === "string" ? id.trim() : ""))
          .filter((id) => id.length > 0),
        ...rows
          .map((row) => (typeof row.stripe_customer_id === "string" ? row.stripe_customer_id.trim() : ""))
          .filter((id) => id.length > 0),
      ]),
    ).filter((id) => !alreadyChecked.has(id));

    const eligibility = await checkFirstMonthOfferEligibility({
      stripe: params.stripe,
      customerIds: mergedCustomerIds,
      hasDbStripeSubscription,
      getRemainingSlots: () =>
        getCachedRemainingEarlyBirdSlots(params.stripe, params.nowMs, params.runStripeOp),
      runStripeOp: params.runStripeOp,
    });

    return {
      first_month_offer_eligible: eligibility.eligible,
      promo_remaining_slots: eligibility.remainingSlots,
    };
  } catch (err) {
    if (err instanceof RequestBudgetError) {
      throw err;
    }
    params.logStep?.(
      "First-month offer eligibility check failed, failing closed",
      buildSafeErrorDiagnostics(err),
    );
    return { first_month_offer_eligible: false, promo_remaining_slots: 0 };
  }
}
