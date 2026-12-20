import { startOfDay } from "date-fns";

/**
 * Group posts into per-day buckets aligned with the given interval days,
 * using each post's **local** day (the same `startOfDay` semantics the
 * Analytics charts have always applied).
 *
 * - Returns one bucket per interval day, in interval order as a Map keyed by
 *   `startOfDay(day).getTime()`. Days with no posts hold an empty array.
 * - Posts fall into the bucket of the local day of `created_at`; posts
 *   outside the interval days, or with a missing/invalid timestamp, are
 *   ignored — matching the range filter that ran before bucketing.
 * - Within a bucket, posts keep the order they were given.
 */
export function bucketPostsByDay<T extends { created_at?: string | null }>(
  posts: readonly T[],
  days: readonly Date[],
): Map<number, T[]> {
  const buckets = new Map<number, T[]>();
  for (const day of days) {
    buckets.set(startOfDay(day).getTime(), []);
  }

  for (const post of posts) {
    const timestamp = new Date(post.created_at || "").getTime();
    if (!Number.isFinite(timestamp)) continue;
    const dayStart = startOfDay(new Date(timestamp)).getTime();
    const bucket = buckets.get(dayStart);
    if (bucket) {
      bucket.push(post);
    }
  }

  return buckets;
}
