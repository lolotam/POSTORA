import type { AdminPostQuotaUsage } from '../infrastructure/postQuotaGateway';

/**
 * The post usage of an account, as the DATABASE counts it.
 *
 * The live count comes from `admin_post_quota_usage`: the days of the post
 * quota are counted on the publish day in the zone of the account, and that
 * is the count the limit is measured against. The counters of the
 * `user_quotas` row are the fallback only: they are not written in
 * reservation mode, so they are right while the read is loading and when it
 * could not be made.
 */
export function adminPostUsage(
  live: AdminPostQuotaUsage | undefined,
  legacy: { posts_today?: number | null; posts_this_month?: number | null } | null | undefined,
): { postsToday: number; postsThisMonth: number } {
  return {
    postsToday: live?.dailyUsed ?? legacy?.posts_today ?? 0,
    postsThisMonth: live?.monthlyUsed ?? legacy?.posts_this_month ?? 0,
  };
}
