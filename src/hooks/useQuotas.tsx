import { useCallback, useEffect, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { useUserRole } from "@/hooks/useUserRole";
import { useSubscription } from "@/hooks/useSubscription";
import { whatsappBrowserDeleteFailure } from "@/lib/whatsappAccountDelete";
import { fetchPostQuotaStatus } from "@/features/post-quota/infrastructure/postQuotaGateway";
import type { PostQuota } from "@/features/post-quota/domain/postQuota";

// Round-2 fix (final review I2): the five max_* columns are NULL-means-inherit
// (see resolvePlanLimits below and supabase/migrations/20260823140100). This
// interface previously declared them non-null `number`, which was a lying
// type that let every `?? <hardcoded default>` consumer compile without the
// compiler ever flagging them. types.ts (the generated Supabase schema) has
// always had these correctly as `number | null` — this interface must match it.
export interface UserQuota {
  id: string;
  user_id: string;
  max_profiles: number | null;
  max_social_accounts: number | null;
  max_posts_per_month: number | null;
  posts_this_month: number;
  max_posts_per_day: number | null;
  posts_today: number;
  daily_reset_date: string;
  quota_reset_date: string;
  media_uploads_today: number;
  max_media_uploads_per_day: number | null;
  media_daily_reset_date: string;
  created_at: string;
  updated_at: string;
}

/** Last-resort limits, used ONLY when the subscription_plans query fails.
 *  The database's effective_user_quotas() holds the same numbers; these two
 *  must stay in sync so an outage never enforces something the DB disagrees with. */
export const FREE_TIER_FALLBACK: QuotaLimits = {
  max_profiles: 2,
  max_social_accounts: 3,
  max_posts_per_month: 30,
  max_posts_per_day: 2,
  max_media_uploads_per_day: 20,
};

export interface QuotaLimits {
  max_profiles: number;
  max_social_accounts: number;
  max_posts_per_month: number;
  max_posts_per_day: number;
  max_media_uploads_per_day: number;
}

type PlanRow = (Partial<QuotaLimits> & { profile_limit?: number | null }) | null;

/** Mirrors the SQL arbiter effective_user_quotas(): override -> plan -> fallback,
 *  resolved per column. A null override column means inherit, NOT zero. */
export function resolvePlanLimits(plan: PlanRow, override: Partial<QuotaLimits> | null): QuotaLimits {
  const pick = (o: number | null | undefined, p: number | null | undefined, f: number) =>
    o ?? p ?? f;
  return {
    max_profiles: pick(override?.max_profiles, plan?.profile_limit, FREE_TIER_FALLBACK.max_profiles),
    max_social_accounts: pick(override?.max_social_accounts, plan?.max_social_accounts, FREE_TIER_FALLBACK.max_social_accounts),
    max_posts_per_month: pick(override?.max_posts_per_month, plan?.max_posts_per_month, FREE_TIER_FALLBACK.max_posts_per_month),
    max_posts_per_day: pick(override?.max_posts_per_day, plan?.max_posts_per_day, FREE_TIER_FALLBACK.max_posts_per_day),
    max_media_uploads_per_day: pick(override?.max_media_uploads_per_day, plan?.max_media_uploads_per_day, FREE_TIER_FALLBACK.max_media_uploads_per_day),
  };
}

/** The denial message must quote the resolved limit (which may be a lowered plan
 *  value), never a hardcoded free-tier default. */
export function mediaUploadLimitMessage(max: number): string {
  return `You've reached your daily limit of ${max} media uploads. Upgrade to Pro for unlimited uploads.`;
}

// F6 (CodeRabbit round 1, 2026-08-23): query-option factories, shared
// between the reactive useQuery() calls below (for render-time display)
// and queryClient.ensureQueryData() inside the enforcement helpers (for a
// readiness-awaited decision). Extracted so both call sites use the
// identical queryKey/queryFn — a mismatch would mean the imperative
// ensureQueryData() call populates a different cache entry than the one
// useQuery() is reading, defeating the point of awaiting it.
function dbQuotaLimitsQueryOptions(userId: string | undefined) {
  return {
    queryKey: ["user-quota-limits", userId] as const,
    queryFn: async () => {
      if (!userId) return null;
      const { data, error } = await supabase
        .from("user_quotas")
        .select("max_profiles, max_social_accounts, max_posts_per_month, max_posts_per_day, max_media_uploads_per_day")
        .eq("user_id", userId)
        .maybeSingle();
      if (error || !data) return null;
      return data;
    },
    enabled: !!userId,
    staleTime: 60_000,
  };
}

function planEntitlementsQueryOptions(planSlug: string) {
  return {
    queryKey: ["plan-entitlements", planSlug] as const,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("subscription_plans")
        .select("profile_limit, max_social_accounts, max_posts_per_month, max_posts_per_day, max_media_uploads_per_day")
        .eq("slug", planSlug)
        .maybeSingle();
      if (error) {
        console.error("Error fetching plan entitlements:", error);
        return null;
      }
      return data;
    },
    staleTime: 60_000,
  };
}

/**
 * The quotas of the account, and the HINT of the capacity of a day.
 *
 * The hint is display only: it never refuses anything and never disables a
 * submit. The server decides whether a post may be created, and the refusal
 * it raises is what the customer reads.
 *
 * @param publishAt The moment the post would publish at. It is the day its
 * quota is counted against, so it is the day the hint is about.
 * @param excludePostId A post to leave out of the count: the post being
 * edited, whose own reservation must not count against the day it is moved
 * to.
 */
export function useQuotas(publishAt?: string | null, excludePostId?: string | null) {
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { isAdmin } = useUserRole();
  const { planSlug, isSubscribed, isLoading: isSubscriptionLoading } = useSubscription();

  // Determine effective limits based on subscription
  const effectivePlanSlug = isSubscribed ? planSlug : "free";

  // R2 fix (CodeRabbit round 2, 2026-08-23): effectivePlanSlug above is
  // derived from useSubscription(), which is ITSELF a pending react-query
  // query on first render. While it is pending, isSubscribed defaults to
  // false, so effectivePlanSlug defaults to "free" - and getReadyPlanLimits()
  // below used to dutifully await the FREE plan-entitlements row and hand
  // Free-tier limits to a paying user whose subscription simply hadn't
  // loaded yet. The F6 readiness gate (awaiting the plan/override queries)
  // closed the wrong window: it never questioned whether effectivePlanSlug
  // ITSELF was trustworthy yet.
  //
  // Refs mirror the latest COMMITTED render's values so getReadyPlanLimits()
  // (a closure that may have been created on an earlier, still-loading
  // render) can read the CURRENT state instead of the stale snapshot it
  // captured. A resolver queue + effect (rather than polling) wakes any
  // in-flight getReadyPlanLimits() call the moment isSubscriptionLoading
  // flips to false on a later render.
  //
  // R3 fix (CodeRabbit round 3, 2026-08-23): the refs used to be written
  // directly in the render body (`ref.current = value` with no effect).
  // React may call a component's render function without ever committing
  // the result - a render superseded by a higher-priority update, or one
  // thrown away under concurrent rendering - and a plain render-phase write
  // has no way to distinguish "this render committed" from "this render was
  // discarded." A ref mutated during a discarded render would keep a value
  // that was never actually part of committed state, so
  // waitForSubscriptionSettled() and effectivePlanSlugRef consumers could
  // act on work React threw away - on this hook, an entitlement decision
  // made against a plan slug that was never real. Writing both refs inside
  // useEffect fixes this: effects only run after a commit, so the refs are
  // guaranteed to mirror committed state.
  //
  // The flush is done in THIS SAME effect body, after the ref writes -
  // values first, wake second - so a waiter woken here can never read a ref
  // that still holds the previous render's value. Deliberately this effect
  // returns NO cleanup: an earlier version returned flushSubscriptionReadyWaiters
  // as this effect's cleanup, which fires on every dependency change (not
  // just unmount) - including a render where effectivePlanSlug changes while
  // isSubscriptionLoading is STILL true, which would wake a waiter before it
  // should be woken. The unmount-only flush lives in its own effect below.
  const isSubscriptionLoadingRef = useRef(isSubscriptionLoading);
  const effectivePlanSlugRef = useRef(effectivePlanSlug);
  const subscriptionReadyWaitersRef = useRef<Array<() => void>>([]);

  const flushSubscriptionReadyWaiters = useCallback(() => {
    if (subscriptionReadyWaitersRef.current.length === 0) return;
    const waiters = subscriptionReadyWaitersRef.current;
    subscriptionReadyWaitersRef.current = [];
    waiters.forEach((resolve) => resolve());
  }, []);

  useEffect(() => {
    isSubscriptionLoadingRef.current = isSubscriptionLoading;
    effectivePlanSlugRef.current = effectivePlanSlug;
    if (!isSubscriptionLoading) flushSubscriptionReadyWaiters();
  }, [isSubscriptionLoading, effectivePlanSlug, flushSubscriptionReadyWaiters]);

  // Unmount-only, deliberately separate from the effect above: an empty
  // dependency array means this effect's cleanup runs exactly once, on
  // unmount, never on an intermediate isSubscriptionLoading/effectivePlanSlug
  // change. Unmounting must not leave a canX() caller awaiting forever.
  useEffect(() => {
    return flushSubscriptionReadyWaiters;
  }, [flushSubscriptionReadyWaiters]);

  const waitForSubscriptionSettled = (): Promise<void> => {
    if (!isSubscriptionLoadingRef.current) return Promise.resolve();
    return new Promise((resolve) => {
      subscriptionReadyWaitersRef.current.push(resolve);
    });
  };

  // Per-user override row (user_quotas). NULL columns mean inherit from the plan.
  const { data: dbQuotaLimits, isLoading: isLoadingDbQuotaLimits } = useQuery(
    dbQuotaLimitsQueryOptions(user?.id),
  );

  // A dedicated plan query rather than useSubscription: that hook returns
  // dbSubscription: null for a user with no subscription row, so it never
  // carries a plan row for free users — who are the majority.
  const { data: planRow, isLoading: isLoadingPlanRow } = useQuery(
    planEntitlementsQueryOptions(effectivePlanSlug),
  );

  // F6: true while either query backing planLimits hasn't settled yet.
  // Exposed so a display consumer can show a loading state instead of the
  // FREE_TIER_FALLBACK placeholder if it chooses to.
  const isEntitlementsLoading = isLoadingDbQuotaLimits || isLoadingPlanRow;

  // Resolution order mirrors the SQL arbiter effective_user_quotas():
  // per-user override -> plan -> FREE_TIER_FALLBACK. A NULL override column
  // means inherit from the plan; the old pickMax() "higher of the two" logic
  // is gone — an admin override may legitimately LOWER a limit.
  const planLimits = resolvePlanLimits(planRow ?? null, dbQuotaLimits ?? null);

  // F6: the enforcement helpers below (canCreateProfile, canConnectSocialAccount,
  // canCreatePost, canUploadMedia) must never make an allow/deny decision
  // off `planLimits` while it is still the FREE_TIER_FALLBACK placeholder
  // (nothing resolved yet). queryClient.ensureQueryData() returns the
  // already-cached value if fresh, or awaits the in-flight/next fetch — so
  // a helper called during the loading window now waits for the REAL data
  // instead of deciding against a hardcoded Free-tier stand-in. Never
  // flips to "allow everything": it always resolves to real data, it just
  // may take a moment longer while data is in flight.
  const getReadyPlanLimits = async (): Promise<QuotaLimits> => {
    if (!user?.id) return planLimits;

    // R2: must not derive the plan-entitlements lookup below from
    // effectivePlanSlug while useSubscription()'s own query is still
    // pending - see the comment above waitForSubscriptionSettled().
    await waitForSubscriptionSettled();
    const resolvedPlanSlug = effectivePlanSlugRef.current;

    const [db, plan] = await Promise.all([
      queryClient.ensureQueryData(dbQuotaLimitsQueryOptions(user.id)),
      queryClient.ensureQueryData(planEntitlementsQueryOptions(resolvedPlanSlug)),
    ]);
    return resolvePlanLimits(plan ?? null, db ?? null);
  };

  // The counters of the POST quota are NOT reset here.
  //
  // The days and the months of the post quota are counted by the DATABASE,
  // in the timezone of the account, against the day the post PUBLISHES on --
  // not against the day the row was created. A browser that reset the
  // counters would reset them on the browser's clock and in the browser's
  // timezone, so a post created at 23:30 in Kuwait would be counted on a
  // different day than the one the server counts it on, and the two would
  // disagree in a way nobody could explain.
  //
  // The media counters ARE still reset here: they belong to the media
  // upload limit, which the media_files trigger charges and which the plan
  // does not move.
  const {
    data: quota,
    isLoading,
    isError: isQuotaError,
    error: quotaError,
  } = useQuery({
    queryKey: ["user-quota", user?.id],
    queryFn: async (): Promise<UserQuota | null> => {
      if (!user?.id) return null;

      const { data, error } = await supabase
        .from("user_quotas")
        .select("*")
        .eq("user_id", user.id)
        .maybeSingle();

      if (error) {
        console.error("Error fetching quota:", error);
        throw error;
      }

      if (!data) return null;

      // Normalize stale counters: if reset dates have expired, zero the counters
      const now = new Date();
      const updates: {
        media_uploads_today?: number;
        media_daily_reset_date?: string;
      } = {};
      const normalized = { ...data } as UserQuota;

      // Media daily reset check
      const mediaReset = new Date(data.media_daily_reset_date || now);
      if (now >= mediaReset) {
        const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
        normalized.media_uploads_today = 0;
        updates.media_uploads_today = 0;
        updates.media_daily_reset_date = nextMidnight.toISOString();
        normalized.media_daily_reset_date = nextMidnight.toISOString();
      }

      // Persist corrections in the background (fire-and-forget)
      if (Object.keys(updates).length > 0) {
        supabase
          .from("user_quotas")
          .update(updates)
          .eq("user_id", user.id)
          .then(({ error: updateErr }) => {
            if (updateErr) console.error("Failed to persist quota reset:", updateErr);
          });
      }

      return normalized;
    },
    enabled: !!user?.id,
    retry: false,
  });

  // The capacity of the day the post would publish on, as a HINT.
  //
  // The hint is DISPLAY ONLY. It never disables or blocks a submit: the
  // limits and the counting live in the database, and the database refuses
  // the write that crosses a limit. A hint that said "you may not post" would
  // be a second, worse copy of the rule -- and it would be wrong whenever the
  // browser and the server saw a different day.
  //
  // The target time is the moment the post would publish at, because that is
  // the day its quota is counted against. A failed read shows nothing.
  const {
    data: postQuota,
    isLoading: isPostQuotaLoading,
  } = useQuery<PostQuota | null>({
    queryKey: ["post-quota-status", user?.id, publishAt ?? null, excludePostId ?? null],
    queryFn: () => fetchPostQuotaStatus(publishAt ?? null, excludePostId ?? null),
    enabled: !!user?.id,
    retry: false,
  });

  // Helper to check if unlimited (-1 means unlimited)
  const isUnlimited = (limit: number) => limit === -1;

  // Check if user can create a new profile
  const canCreateProfile = async (): Promise<{ allowed: boolean; message?: string }> => {
    if (!user?.id) return { allowed: false, message: "Not authenticated" };

    // Admins have no limits
    if (isAdmin) return { allowed: true };

    // F6: await real entitlement data rather than deciding off `planLimits`,
    // which may still be the FREE_TIER_FALLBACK placeholder this early.
    const maxProfiles = (await getReadyPlanLimits()).max_profiles;

    // Unlimited profiles
    if (isUnlimited(maxProfiles)) return { allowed: true };

    const { count } = await supabase
      .from("social_profiles")
      .select("*", { count: "exact", head: true })
      .eq("user_id", user.id);

    if ((count || 0) >= maxProfiles) {
      return {
        allowed: false,
        message: `You've reached your limit of ${maxProfiles} profile(s). Upgrade your plan to add more.`,
      };
    }

    return { allowed: true };
  };

  // Check if user can connect a new social account to a profile
  const canConnectSocialAccount = async (profileId: string): Promise<{ allowed: boolean; message?: string }> => {
    if (!user?.id) return { allowed: false, message: "Not authenticated" };
    
    // Admins have no limits
    if (isAdmin) return { allowed: true };

    // F6: await real entitlement data rather than deciding off `planLimits`,
    // which may still be the FREE_TIER_FALLBACK placeholder this early.
    const maxSocialAccounts = (await getReadyPlanLimits()).max_social_accounts;

    // Unlimited accounts
    if (isUnlimited(maxSocialAccounts)) return { allowed: true };

    const { count } = await supabase
      .from("social_accounts")
      .select("*", { count: "exact", head: true })
      .eq("user_id", user.id)
      .eq("social_profile_id", profileId)
      .eq("is_active", true);

    if ((count || 0) >= maxSocialAccounts) {
      return {
        allowed: false,
        message: `You've reached your limit of ${maxSocialAccounts} social accounts per profile. Upgrade to connect more.`,
      };
    }

    return { allowed: true };
  };

  // The preflight of a post is GONE.
  //
  // The browser used to answer "may this post be created?" by counting the
  // rows of the posts table and comparing them with a limit it read from the
  // plan. That count was the count of the CREATION day in the zone of the
  // BROWSER, and the limit the server enforces is the count of the PUBLISH
  // day in the zone of the ACCOUNT. So the browser's answer was a different
  // question from the server's, and it answered it wrong at the edges of a
  // day.
  //
  // The server is the authority now: the write is refused by the database
  // with the reason of section 4.9, and the browser formats that reason. The
  // hint above (`postQuota`) is what the customer sees BEFORE they commit to
  // an upload, and it never refuses anything.
  //
  // The function stays, because the callers still call it and it still
  // answers the same question -- but it never refuses. A caller that used to
  // return on a refusal now never returns, and the refusal it used to show
  // comes from the write instead.
  const canCreatePost = async (): Promise<{ allowed: boolean; message?: string; remaining?: number }> => {
    if (!user?.id) return { allowed: false, message: "Not authenticated" };

    // Admins have no limits
    if (isAdmin) return { allowed: true, remaining: 999999 };

    // The browser does not decide. The server does, and it says why.
    return { allowed: true };
  };

  // Check if user can upload media
  const canUploadMedia = async (): Promise<{ allowed: boolean; message?: string; remaining?: number }> => {
    if (!user?.id) return { allowed: false, message: "Not authenticated" };
    
    // Admins have no limits
    if (isAdmin) return { allowed: true, remaining: 999999 };

    // F6: await real entitlement data rather than deciding off `planLimits`,
    // which may still be the FREE_TIER_FALLBACK placeholder this early.
    const maxMediaUploads = (await getReadyPlanLimits()).max_media_uploads_per_day;

    // Unlimited uploads for Pro/Business
    if (isUnlimited(maxMediaUploads)) {
      return { allowed: true, remaining: 999999 };
    }

    // Use the database function to check
    const { data, error } = await supabase.rpc("can_upload_media", { p_user_id: user.id });

    if (error) {
      console.error("Error checking media upload quota:", error);
      return { allowed: true }; // Default to allowed on error
    }

    if (!data) {
      return {
        allowed: false,
        message: mediaUploadLimitMessage(maxMediaUploads),
        remaining: 0,
      };
    }

    return { allowed: true };
  };

  // The post counters of the browser are NOT incremented.
  //
  // The database counts the posts of a day when the day is closed, against
  // the publish day of every row it admitted. A browser that incremented a
  // counter on its own would count a post that the server later refuses, and
  // it would count a post of yesterday on a day that is not over.
  const incrementPostCount = async () => {
    // Nothing to do: the server counts. The cache of the hint is refreshed
    // instead, so the customer sees the day they just used.
    if (!user?.id) return;
    queryClient.invalidateQueries({ queryKey: ["post-quota-status", user.id] });
  };

  // Get current usage counts
  const getUsageCounts = async (): Promise<{ profiles: number; socialAccounts: number; postsUsed: number }> => {
    if (!user?.id) return { profiles: 0, socialAccounts: 0, postsUsed: 0 };

    const [profilesResult, accountsResult] = await Promise.all([
      supabase.from("social_profiles").select("*", { count: "exact", head: true }).eq("user_id", user.id),
      supabase.from("social_accounts").select("*", { count: "exact", head: true }).eq("user_id", user.id).eq("is_active", true),
    ]);

    return {
      profiles: profilesResult.count || 0,
      socialAccounts: accountsResult.count || 0,
      // The count of the month comes from the DATABASE, through the hint: the
      // days of the post quota are counted on the publish day in the zone of
      // the account, and `user_quotas.posts_this_month` counted the day of
      // the CREATION in the zone of the BROWSER. The column is the fallback
      // for a hint that could not be read.
      postsUsed: postQuota?.monthly?.used ?? quota?.posts_this_month ?? 0,
    };
  };

  return {
    quota,
    isLoading: isLoading || isPostQuotaLoading,
    isQuotaError,
    quotaError: quotaError ?? null,
    // F6: whether planLimits above is still resolving (still possibly the
    // FREE_TIER_FALLBACK placeholder). The canX() enforcement helpers never
    // need this - they already await getReadyPlanLimits() internally - but
    // a display consumer can use it to show a loading state instead of a
    // number that may not reflect the user's real plan yet.
    isEntitlementsLoading,
    // The capacity of the target day, as a HINT. It is display only: it
    // never refuses a submit, and it is empty when the read failed.
    postQuota: postQuota ?? null,
    isPostQuotaLoading,
    realUsage: {
      // The counts of the posts come from the DATABASE, through the hint,
      // because the days of the post quota are counted on the publish day in
      // the zone of the account. A count the browser made itself from
      // `created_at` would be a different count.
      postsToday: postQuota?.daily?.used ?? 0,
      postsThisMonth: postQuota?.monthly?.used ?? 0,
      // The server's media_files trigger owns this counter and keeps it charged after a
      // delete; counting surviving rows showed a freed slot the server still refuses.
      mediaUploadsToday: quota?.media_uploads_today ?? 0,
    },
    canCreateProfile,
    canConnectSocialAccount,
    canCreatePost,
    canUploadMedia,
    incrementPostCount,
    getUsageCounts,
    planLimits,
    effectivePlanSlug,
  };
}

// The tables a browser-side delete reaches an account row through: the accounts
// themselves, and the profiles that cascade onto them.
const WHATSAPP_REACHABLE_TABLES = new Set(["social_accounts", "social_profiles"]);

// Hook for admin to manage user quotas
export function useAdminQuotas() {
  const { t } = useTranslation("accounts");
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const updateQuotaMutation = useMutation({
    mutationFn: async ({
      userId,
      maxProfiles,
      maxSocialAccounts,
      maxPostsPerMonth,
      maxPostsPerDay,
      maxMediaUploadsPerDay,
    }: {
      userId: string;
      // null is a real, deliberate value here: "clear this override, inherit
      // from the plan". Widened from `number` so an admin can actually send
      // it - Record<string, number> made NULL unrepresentable and the only
      // way to clear an override was a role change.
      maxProfiles: number | null;
      maxSocialAccounts: number | null;
      maxPostsPerMonth: number | null;
      maxPostsPerDay: number | null;
      maxMediaUploadsPerDay?: number | null;
    }) => {
      const updateData: Record<string, number | null> = {
        max_profiles: maxProfiles,
        max_social_accounts: maxSocialAccounts,
        max_posts_per_month: maxPostsPerMonth,
        max_posts_per_day: maxPostsPerDay,
      };

      if (maxMediaUploadsPerDay !== undefined) {
        updateData.max_media_uploads_per_day = maxMediaUploadsPerDay;
      }

      const { error } = await supabase
        .from("user_quotas")
        .upsert({
          user_id: userId,
          ...updateData,
          updated_at: new Date().toISOString(),
        }, { onConflict: "user_id" });

      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin-users"] });
      toast({
        title: "Quota updated",
        description: "User quota has been updated successfully.",
      });
    },
    onError: (error) => {
      toast({
        title: "Error",
        description: error instanceof Error ? error.message : "Failed to update quota",
        variant: "destructive",
      });
    },
  });

  const bulkUpdateQuotaMutation = useMutation({
    mutationFn: async ({
      userIds,
      maxProfiles,
      maxSocialAccounts,
      maxPostsPerMonth,
      maxPostsPerDay,
      maxMediaUploadsPerDay,
    }: {
      userIds: string[];
      maxProfiles: number | null;
      maxSocialAccounts: number | null;
      maxPostsPerMonth: number | null;
      maxPostsPerDay: number | null;
      maxMediaUploadsPerDay?: number | null;
    }) => {
      const updateData: Record<string, number | null> = {
        max_profiles: maxProfiles,
        max_social_accounts: maxSocialAccounts,
        max_posts_per_month: maxPostsPerMonth,
        max_posts_per_day: maxPostsPerDay,
      };

      if (maxMediaUploadsPerDay !== undefined) {
        updateData.max_media_uploads_per_day = maxMediaUploadsPerDay;
      }

      const promises = userIds.map(uid =>
        supabase.from("user_quotas").upsert({
          user_id: uid,
          ...updateData,
          updated_at: new Date().toISOString(),
        }, { onConflict: "user_id" })
      );
      const results = await Promise.all(promises);
      const firstError = results.find(r => r.error);
      if (firstError?.error) throw firstError.error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin-users"] });
      toast({
        title: "Quotas updated",
        description: "User quotas have been updated successfully.",
      });
    },
    onError: (error) => {
      toast({
        title: "Error",
        description: error instanceof Error ? error.message : "Failed to update quotas",
        variant: "destructive",
      });
    },
  });

  const bulkDeleteUsersMutation = useMutation({
    mutationFn: async (userIds: string[]) => {
      // Each step must succeed before the next: a refused step used to be ignored and the
      // toast still reported the users as deleted.
      const { data: posts, error: postsError } = await supabase.from("posts").select("id").in("user_id", userIds);
      if (postsError) throw postsError;
      const steps: Array<[string, () => PromiseLike<{ error: unknown } | null>]> = [
        ["platform_posts", () => supabase.from("platform_posts").delete().in("post_id", (posts ?? []).map((post) => post.id))],
        ["posts", () => supabase.from("posts").delete().in("user_id", userIds)],
        ["social_accounts", () => supabase.from("social_accounts").delete().in("user_id", userIds)],
        ["social_profiles", () => supabase.from("social_profiles").delete().in("user_id", userIds)],
        ["user_quotas", () => supabase.from("user_quotas").delete().in("user_id", userIds)],
        ["user_roles", () => supabase.from("user_roles").delete().in("user_id", userIds)],
        ["profiles", () => supabase.from("profiles").delete().in("id", userIds)],
      ];
      for (const [table, step] of steps) {
        const { error } = await step();
        // Only a reported error stops the run. A step that RLS quietly empties returns no
        // error and no rows, and that zero-row result is not detected here.
        if (!error) continue;
        // A delete the browser sends itself can reach an account row: the accounts
        // themselves, and the profiles that cascade onto them. While another change
        // holds one of those rows the database refuses the delete with SQLSTATE 55P03,
        // which PostgREST reports as a 500, so only the code in the body says the row
        // was locked. The lock is not a WhatsApp claim of its own, and it does not say
        // which record was locked, so the message names neither.
        if (WHATSAPP_REACHABLE_TABLES.has(table) && whatsappBrowserDeleteFailure(error)) {
          throw new Error(
            t(
              "errors.bulkDeleteBusy",
              "Deleting these users is blocked by another change. Try again in a moment.",
            ),
          );
        }
        throw error;
      }

      // Note: The actual auth.users deletion requires Supabase Admin API
      // which is not available from the client
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin-users"] });
      toast({
        title: "Users deleted",
        description: "Selected users and their data have been deleted.",
      });
    },
    onError: (error) => {
      // A step that failed half-way leaves the list in an unknown state, so it is refetched
      // instead of kept as it was.
      queryClient.invalidateQueries({ queryKey: ["admin-users"] });
      toast({
        title: "Error",
        description: error instanceof Error ? error.message : "Failed to delete users",
        variant: "destructive",
      });
    },
  });

  return {
    updateQuota: updateQuotaMutation.mutate,
    isUpdating: updateQuotaMutation.isPending,
    bulkUpdateQuota: bulkUpdateQuotaMutation.mutate,
    isBulkUpdating: bulkUpdateQuotaMutation.isPending,
    bulkDeleteUsers: bulkDeleteUsersMutation.mutate,
    isBulkDeleting: bulkDeleteUsersMutation.isPending,
  };
}
