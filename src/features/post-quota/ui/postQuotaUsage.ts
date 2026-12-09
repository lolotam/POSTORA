import type { AdminPostQuotaUsageResult } from '../domain/postQuota';

/**
 * The post usage of an account, as the DATABASE counts it.
 *
 * The live count comes from `admin_post_quota_usage`: the days of the post
 * quota are counted on the publish day in the zone of the account, and that
 * is the count the limit is measured against. The counters of the
 * `user_quotas` row are the fallback of a read that has not answered yet:
 * they are not written in reservation mode, so they are a placeholder while
 * the live count is on its way.
 *
 * A count that is `null` is a count NOBODY read: the screen says so instead
 * of showing a zero, because "this account posted nothing" and "the server
 * did not answer" are different facts.
 */
export function adminPostUsage(
  live: AdminPostQuotaUsageResult | undefined,
  legacy: { posts_today?: number | null; posts_this_month?: number | null } | null | undefined,
): { postsToday: number | null; postsThisMonth: number | null } {
  // A read that has not answered yet falls back to the legacy counters, which
  // are the server's own stored values.
  if (live === undefined) {
    return {
      postsToday: legacy?.posts_today ?? 0,
      postsThisMonth: legacy?.posts_this_month ?? 0,
    };
  }
  // A FAILED read is not an empty one: the count is unknown, and the caller
  // is told so instead of being handed a number nobody read.
  if (!live.ok) {
    return { postsToday: null, postsThisMonth: null };
  }
  // The database answers with one row per requested account, so an account
  // that is not in the answer has posted nothing.
  const row = live.rows[0];
  return {
    postsToday: row ? (row.dailyUsed ?? legacy?.posts_today ?? 0) : 0,
    postsThisMonth: row ? (row.monthlyUsed ?? legacy?.posts_this_month ?? 0) : 0,
  };
}
