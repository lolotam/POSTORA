import { supabase } from '@/integrations/supabase/client';
import {
  parsePostQuotaPayload,
  type AdminPostQuotaUsage,
  type AdminPostQuotaUsageResult,
  type PostQuota,
} from '../domain/postQuota';

/**
 * The only place in the browser that reads the post quota of the database.
 *
 * ARCHITECTURE section 11: the gateway owns the RPC. Every other file in the
 * app asks this one, so there is exactly one place that knows the name of the
 * function, and a change of the schema is a change of one file.
 *
 * The read is DISPLAY ONLY. It never blocks a write and it never decides
 * whether a post may be created: the limits and the counting live in the
 * database, and the database refuses the write that crosses a limit. A hint
 * that said "you may not post" would be a second, worse copy of the rule.
 */

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * The capacity of the day and the month of a target time.
 *
 * The target time is the moment the post would publish at, because that is
 * the day its quota is counted against. A post with no target time asks about
 * today.
 *
 * A failed read answers `null`. The caller shows nothing: a hint that is
 * wrong is worse than no hint, and the server is the authority anyway.
 */
export async function fetchPostQuotaStatus(
  publishAt?: string | null,
  excludePostId?: string | null,
): Promise<PostQuota | null> {
  const { data, error } = await supabase.rpc('post_quota_status', {
    p_publish_at: publishAt ?? null,
    p_exclude_post_id: excludePostId ?? null,
  });
  if (error) {
    console.error('[post-quota] the quota status could not be read:', error.message);
    return null;
  }
  return parsePostQuotaPayload(data);
}

/**
 * The live quota usage of the listed accounts, for the admin screen.
 *
 * The admin screen shows what the DATABASE counts, so the number it shows is
 * the number the limit is checked against. A count the browser made itself
 * would disagree with the server the moment a post was published by somebody
 * else, and the screen would be wrong in a way nobody could explain.
 *
 * A read that FAILED answers `ok: false` and no rows: the screen says the
 * usage is unavailable. A failed read is never dressed up as a successful
 * read of no rows, because an empty list of rows is what "these accounts
 * posted nothing" looks like.
 */
export async function fetchAdminPostQuotaUsage(
  userIds: string[],
): Promise<AdminPostQuotaUsageResult> {
  if (userIds.length === 0) return { ok: true, rows: [] };
  const { data, error } = await supabase.rpc('admin_post_quota_usage', {
    p_user_ids: userIds,
  });
  if (error) {
    console.error('[post-quota] the quota usage could not be read:', error.message);
    return { ok: false, rows: [] };
  }
  if (!Array.isArray(data)) {
    console.error('[post-quota] the quota usage read did not answer with a list of rows.');
    return { ok: false, rows: [] };
  }
  const rows: AdminPostQuotaUsage[] = [];
  for (const entry of data) {
    const row = record(entry);
    if (!row) continue;
    const daily = record(row.daily);
    const monthly = record(row.monthly);
    rows.push({
      userId: typeof row.user_id === 'string' ? row.user_id : '',
      dailyUsed: numberOrNull(daily?.used),
      monthlyUsed: numberOrNull(monthly?.used),
    });
  }
  return { ok: true, rows };
}
