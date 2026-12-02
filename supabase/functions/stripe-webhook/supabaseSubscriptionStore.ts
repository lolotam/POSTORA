import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import type {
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
}

function storeError(operation: string, error: PostgrestErrorLike): Error {
  return new Error(`${operation} failed: ${error.code ?? "unknown"}`);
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

  if (retryError) throw storeError("promoteToSubscriber.retry", retryError);
}

export function createSupabaseSubscriptionStore(
  supabase: SupabaseClient,
): SubscriptionStore {
  return {
    async findBySubscriptionId(id: string): Promise<SubscriptionRow | null> {
      const { data, error } = await supabase
        .from("user_subscriptions")
        .select("user_id, plan_id, status, stripe_subscription_id, cancel_at_period_end")
        .eq("stripe_subscription_id", id)
        .maybeSingle();

      if (error) throw storeError("findBySubscriptionId", error);
      return (data as SubscriptionRow | null) ?? null;
    },

    async findByUserId(userId: string): Promise<SubscriptionRow | null> {
      const { data, error } = await supabase
        .from("user_subscriptions")
        .select("user_id, plan_id, status, stripe_subscription_id, cancel_at_period_end")
        .eq("user_id", userId)
        .maybeSingle();

      if (error) throw storeError("findByUserId", error);
      return (data as SubscriptionRow | null) ?? null;
    },

    async upsertForUser(row: SubscriptionWrite): Promise<"written" | "user_missing"> {
      const { error } = await supabase
        .from("user_subscriptions")
        .upsert(row, { onConflict: "user_id" });

      if (error) {
        if (error.code === "23503") return "user_missing";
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
      const { data: updated, error: updateError } = await supabase
        .from("user_roles")
        .update({ role: "subscriber", updated_at: now })
        .eq("user_id", userId)
        .eq("role", "user")
        .select("id");

      if (updateError) throw storeError("promoteToSubscriber.update", updateError);
      if (updated && updated.length > 0) return;

      const { data: existing, error: lookupError } = await supabase
        .from("user_roles")
        .select("id")
        .eq("user_id", userId)
        .limit(1)
        .maybeSingle();

      if (lookupError) throw storeError("promoteToSubscriber.lookup", lookupError);
      if (existing) return;

      await insertSubscriberRole(supabase, userId, now);
    },

    async demoteSubscriber(userId: string): Promise<void> {
      const { error } = await supabase
        .from("user_roles")
        .update({ role: "user", updated_at: new Date().toISOString() })
        .eq("user_id", userId)
        .eq("role", "subscriber");

      if (error) throw storeError("demoteSubscriber", error);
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
    }): Promise<void> {
      const { error: refError } = await supabase
        .from("referrals")
        .insert({
          referrer_id: input.referrerId,
          referred_user_id: input.referredUserId,
          referral_code: input.referralCode,
          status: "completed",
          reward_amount: 10.00,
          completed_at: new Date().toISOString(),
        });

      if (refError) throw storeError("recordReferral.insert", refError);

      const { error: profileError } = await supabase
        .from("profiles")
        .update({ referred_by: input.referrerId })
        .eq("id", input.referredUserId);

      if (profileError) throw storeError("recordReferral.profile", profileError);
    },
  };
}
