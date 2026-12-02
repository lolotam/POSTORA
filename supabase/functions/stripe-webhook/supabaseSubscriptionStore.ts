import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import type {
  ReconcileSubscriptionInput,
  ReconcileSubscriptionOutcome,
  SubscriptionRow,
  SubscriptionStore,
  SubscriptionWrite,
} from "./subscriptionStore.ts";

// Limits live on subscription_plans and resolve through effective_user_quotas().
// Writing concrete numbers here would convert every subscriber into a permanent
// override at their plan's values as of that moment, and later edits on
// /admin/plan-quotas would never reach a paying user.
export const CLEARED_QUOTA_OVERRIDES = {
  max_profiles: null,
  max_social_accounts: null,
  max_posts_per_month: null,
  max_posts_per_day: null,
  max_media_uploads_per_day: null,
} as const;

interface PostgrestErrorLike {
  code?: string;
  message?: string;
  details?: string;
}

function storeError(operation: string, error: PostgrestErrorLike): Error {
  return new Error(`${operation} failed: ${error.code ?? "unknown"}`);
}

function isMissingUserFkError(error: PostgrestErrorLike): boolean {
  if (error.code !== "23503") return false;
  const msg = error.message ?? "";
  const details = error.details ?? "";
  return (
    msg.includes("user_subscriptions_user_id_fkey") ||
    details.includes("Key (user_id)=")
  );
}

function isReconcileOutcome(value: unknown): value is ReconcileSubscriptionOutcome {
  return (
    value === "synced" ||
    value === "user_missing" ||
    value === "not_current_subscription" ||
    value === "stale_snapshot"
  );
}

async function insertSubscriberRole(
  supabase: SupabaseClient,
  userId: string,
  now: string,
): Promise<void> {
  const { error: insertError } = await supabase
    .from("user_roles")
    .insert({ user_id: userId, role: "subscriber" });

  if (!insertError) return;
  if (insertError.code !== "23505") {
    throw storeError("promoteToSubscriber.insert", insertError);
  }

  const { error: retryError } = await supabase
    .from("user_roles")
    .update({ role: "subscriber", updated_at: now })
    .eq("user_id", userId)
    .eq("role", "user")
    .select("id");

  if (retryError) {
    if (retryError.code === "23505") {
      // Another writer inserted a subscriber role concurrently alongside a user role.
      const { error: cleanupError } = await supabase
        .from("user_roles")
        .delete()
        .eq("user_id", userId)
        .eq("role", "user");
      if (cleanupError) throw storeError("promoteToSubscriber.cleanup", cleanupError);
      return;
    }
    throw storeError("promoteToSubscriber.retry", retryError);
  }
}

export function createSupabaseSubscriptionStore(
  supabase: SupabaseClient,
): SubscriptionStore {
  return {
    async findBySubscriptionId(id: string): Promise<SubscriptionRow | null> {
      const { data, error } = await supabase
        .from("user_subscriptions")
        .select("user_id, plan_id, status, stripe_customer_id, stripe_subscription_id, stripe_snapshot_at, cancel_at_period_end")
        .eq("stripe_subscription_id", id)
        .maybeSingle();

      if (error) throw storeError("findBySubscriptionId", error);
      return (data as SubscriptionRow | null) ?? null;
    },

    async findByUserId(userId: string): Promise<SubscriptionRow | null> {
      const { data, error } = await supabase
        .from("user_subscriptions")
        .select("user_id, plan_id, status, stripe_customer_id, stripe_subscription_id, stripe_snapshot_at, cancel_at_period_end")
        .eq("user_id", userId)
        .maybeSingle();

      if (error) throw storeError("findByUserId", error);
      return (data as SubscriptionRow | null) ?? null;
    },

    async reconcileSubscription(input: ReconcileSubscriptionInput): Promise<ReconcileSubscriptionOutcome> {
      const {
        row,
        clearCoupon = false,
        expectedCurrentSubscriptionId = null,
        snapshotAt = new Date().toISOString(),
      } = input;
      const { data, error } = await supabase.rpc("reconcile_stripe_subscription", {
        p_user_id: row.user_id,
        p_plan_id: row.plan_id,
        p_status: row.status,
        p_stripe_customer_id: row.stripe_customer_id,
        p_stripe_subscription_id: row.stripe_subscription_id,
        p_current_period_start: row.current_period_start,
        p_current_period_end: row.current_period_end,
        p_cancel_at_period_end: row.cancel_at_period_end,
        p_coupon_id: row.coupon_id ?? null,
        p_clear_coupon: clearCoupon,
        p_expected_current_subscription_id: expectedCurrentSubscriptionId,
        p_snapshot_at: snapshotAt,
      });

      if (error) throw storeError("reconcileSubscription", error);
      if (!isReconcileOutcome(data)) {
        throw new Error("reconcileSubscription failed: invalid RPC result");
      }
      return data;
    },

    async claimCheckoutSideEffects(checkoutSessionId: string, userId: string): Promise<boolean> {
      const { data, error } = await supabase.rpc("claim_stripe_checkout_side_effects", {
        p_checkout_session_id: checkoutSessionId,
        p_user_id: userId,
      });

      if (error) throw storeError("claimCheckoutSideEffects", error);
      return Boolean(data);
    },

    async completeCheckoutWelcomeEmail(
      checkoutSessionId: string,
      succeeded = true,
    ): Promise<void> {
      const { error } = await supabase.rpc("complete_stripe_checkout_welcome_email", {
        p_checkout_session_id: checkoutSessionId,
        p_succeeded: succeeded,
      });

      if (error) throw storeError("completeCheckoutWelcomeEmail", error);
    },

    async upsertForUser(row: SubscriptionWrite): Promise<"written" | "user_missing"> {
      const { error } = await supabase
        .from("user_subscriptions")
        .upsert(row, { onConflict: "user_id" });

      if (error) {
        if (isMissingUserFkError(error)) return "user_missing";
        throw storeError("upsertForUser", error);
      }
      return "written";
    },

    async planIdForPrice(priceId: string): Promise<string | null> {
      const { data, error } = await supabase
        .from("subscription_plan_prices")
        .select("plan_id")
        .eq("stripe_price_id", priceId)
        .maybeSingle();

      if (error) throw storeError("planIdForPrice", error);
      return (data as { plan_id?: string } | null)?.plan_id ?? null;
    },

    async planExists(planId: string): Promise<boolean> {
      const { data, error } = await supabase
        .from("subscription_plans")
        .select("id")
        .eq("id", planId)
        .maybeSingle();

      if (error) throw storeError("planExists", error);
      return Boolean((data as { id?: string } | null)?.id);
    },

    async couponExists(couponId: string): Promise<boolean> {
      const { data, error } = await supabase
        .from("coupons")
        .select("id")
        .eq("id", couponId)
        .maybeSingle();

      if (error) throw storeError("couponExists", error);
      return Boolean((data as { id?: string } | null)?.id);
    },

    async promoteToSubscriber(userId: string): Promise<void> {
      const now = new Date().toISOString();
      const { data: roles, error: lookupError } = await supabase
        .from("user_roles")
        .select("role")
        .eq("user_id", userId);

      if (lookupError) throw storeError("promoteToSubscriber.lookup", lookupError);

      const roleSet = new Set((roles ?? []).map((entry) => String((entry as { role?: unknown }).role)));
      if (roleSet.has("admin")) return;

      if (roleSet.has("subscriber")) {
        if (roleSet.has("user")) {
          const { error: deleteError } = await supabase
            .from("user_roles")
            .delete()
            .eq("user_id", userId)
            .eq("role", "user");
          if (deleteError) throw storeError("promoteToSubscriber.cleanup", deleteError);
        }
        return;
      }

      if (roleSet.has("user")) {
        const { error: updateError } = await supabase
          .from("user_roles")
          .update({ role: "subscriber", updated_at: now })
          .eq("user_id", userId)
          .eq("role", "user");

        if (!updateError) return;
        if (updateError.code !== "23505") {
          throw storeError("promoteToSubscriber.update", updateError);
        }

        const { error: cleanupError } = await supabase
          .from("user_roles")
          .delete()
          .eq("user_id", userId)
          .eq("role", "user");
        if (cleanupError) throw storeError("promoteToSubscriber.cleanup", cleanupError);
        return;
      }

      await insertSubscriberRole(supabase, userId, now);
    },

    async demoteSubscriber(userId: string): Promise<void> {
      const { data: roles, error: lookupError } = await supabase
        .from("user_roles")
        .select("role")
        .eq("user_id", userId);

      if (lookupError) throw storeError("demoteSubscriber.lookup", lookupError);

      const roleSet = new Set((roles ?? []).map((entry) => String((entry as { role?: unknown }).role)));
      if (!roleSet.has("subscriber")) return;

      if (roleSet.has("user")) {
        const { error: deleteError } = await supabase
          .from("user_roles")
          .delete()
          .eq("user_id", userId)
          .eq("role", "subscriber");
        if (deleteError) throw storeError("demoteSubscriber.delete", deleteError);
        return;
      }

      const { error } = await supabase
        .from("user_roles")
        .update({ role: "user", updated_at: new Date().toISOString() })
        .eq("user_id", userId)
        .eq("role", "subscriber");

      if (error) {
        if (error.code === "23505") {
          const { error: deleteError } = await supabase
            .from("user_roles")
            .delete()
            .eq("user_id", userId)
            .eq("role", "subscriber");
          if (deleteError) throw storeError("demoteSubscriber.cleanup", deleteError);
          return;
        }
        throw storeError("demoteSubscriber", error);
      }
    },

    async clearQuotaOverrides(userId: string): Promise<void> {
      const { error } = await supabase
        .from("user_quotas")
        .upsert(
          {
            user_id: userId,
            ...CLEARED_QUOTA_OVERRIDES,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "user_id" },
        );

      if (error) throw storeError("clearQuotaOverrides", error);
    },

    async findReferrerId(referralCode: string): Promise<string | null> {
      const { data, error } = await supabase
        .from("profiles")
        .select("id")
        .eq("referral_code", referralCode)
        .maybeSingle();

      if (error) throw storeError("findReferrerId", error);
      return (data as { id?: string } | null)?.id ?? null;
    },

    async recordReferral(input: {
      referrerId: string;
      referredUserId: string;
      referralCode: string;
      checkoutSessionId?: string | null;
    }): Promise<void> {
      const { error } = await supabase.rpc("record_stripe_referral", {
        p_referrer_id: input.referrerId,
        p_referred_user_id: input.referredUserId,
        p_referral_code: input.referralCode,
        p_checkout_session_id: input.checkoutSessionId ?? null,
      });

      if (error) throw storeError("recordReferral", error);
    },
  };
}
