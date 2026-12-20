import { eachDayOfInterval, format, startOfDay, subDays } from "date-fns";
import { bucketPostsByDay } from "@/lib/postDayBuckets";

/**
 * Pure analytics aggregation for the /analytics page.
 *
 * One pass over the posts produces every series the charts need, so a render
 * costs a single scan instead of the seven separate passes the page used to
 * run. The module must stay free of React, UI and Supabase imports — it is a
 * domain-level calculation (ARCHITECTURE.md §4).
 *
 * Semantics are the ones /analytics has always had:
 * - posts outside `[now - timeRangeDays, now]` (by `created_at`) are ignored;
 *   a missing or invalid `created_at` also excludes the post;
 * - a day bucket is keyed by the post's **local** day, via bucketPostsByDay;
 * - `platformCounts` counts every entry of `platforms`;
 * - `platformSuccessRates` counts each platform once per post (a per-post Set
 *   dedupes repeated platforms), matching the previous
 *   `posts.filter(p => p.platforms.includes(platform))` behaviour;
 * - `pendingPosts` is the status-distribution bucket: posts that are neither
 *   published, scheduled nor failed (e.g. "processing").
 */
export interface AnalyticsPlatformResult {
  platform: string;
  status: string | null;
}

export interface AnalyticsPost {
  status?: string | null;
  platforms: readonly string[];
  scheduled_at?: string | null;
  posted_at?: string | null;
  created_at?: string | null;
  platformResults?: readonly AnalyticsPlatformResult[] | null;
}

export interface AnalyticsPostsOverTimePoint {
  date: string;
  posts: number;
  published: number;
  failed: number;
  successRate: number | null;
}

export interface AnalyticsPlatformSuccessRate {
  platform: string;
  successRate: number;
  total: number;
  successful: number;
}

export interface AnalyticsHourPoint {
  hour: string;
  posts: number;
}

export interface AnalyticsSummary {
  totalPosts: number;
  publishedPosts: number;
  scheduledPosts: number;
  failedPosts: number;
  pendingPosts: number;
  successRate: number;
  platformCounts: Record<string, number>;
  uniquePlatforms: string[];
  platformSuccessRates: AnalyticsPlatformSuccessRate[];
  postsOverTime: AnalyticsPostsOverTimePoint[];
  platformPerformanceOverTime: Array<Record<string, string | number>>;
  hourData: AnalyticsHourPoint[];
}

interface PlatformRateTally {
  total: number;
  successful: number;
}

function roundPercent(part: number, whole: number): number {
  return whole > 0 ? Math.round((part / whole) * 100) : 0;
}

function hourLabel(hour: number): string {
  return `${hour.toString().padStart(2, "0")}:00`;
}

function tallyStatusCounts(posts: readonly AnalyticsPost[]) {
  let publishedPosts = 0;
  let scheduledPosts = 0;
  let failedPosts = 0;
  const platformCounts: Record<string, number> = {};
  const rateTallies = new Map<string, PlatformRateTally>();
  const hourStats: Record<number, number> = {};

  for (const post of posts) {
    if (post.status === "completed") publishedPosts++;
    if (post.status === "failed") failedPosts++;
    if ((post.status === "pending" || post.status === "scheduled") && post.scheduled_at) {
      scheduledPosts++;
    }

    for (const platform of post.platforms) {
      platformCounts[platform] = (platformCounts[platform] || 0) + 1;
    }

    // A platform repeated inside one post is one attempt for the success
    // rate, not two — the per-post Set mirrors `.includes()` filtering.
    for (const platform of new Set(post.platforms)) {
      const tally = rateTallies.get(platform) ?? { total: 0, successful: 0 };
      const result = post.platformResults?.find((r) => r.platform === platform);
      if (result) {
        tally.total++;
        if (result.status === "success") tally.successful++;
      }
      rateTallies.set(platform, tally);
    }

    const activityAt = post.posted_at || post.scheduled_at;
    if (activityAt) {
      const hour = new Date(activityAt).getHours();
      if (Number.isFinite(hour)) {
        hourStats[hour] = (hourStats[hour] || 0) + 1;
      }
    }
  }

  return { publishedPosts, scheduledPosts, failedPosts, platformCounts, rateTallies, hourStats };
}

function buildPostsOverTime(
  dayBuckets: Map<number, AnalyticsPost[]>,
  dateInterval: readonly Date[],
): AnalyticsPostsOverTimePoint[] {
  return dateInterval.map((date) => {
    const dayPosts = dayBuckets.get(startOfDay(date).getTime()) ?? [];
    let published = 0;
    let failed = 0;
    for (const dayPost of dayPosts) {
      if (dayPost.status === "completed") published++;
      if (dayPost.status === "failed") failed++;
    }
    return {
      date: format(date, "MMM dd"),
      posts: dayPosts.length,
      published,
      failed,
      successRate: published + failed > 0 ? Math.round((published / (published + failed)) * 100) : null,
    };
  });
}

function buildPlatformPerformanceOverTime(
  dayBuckets: Map<number, AnalyticsPost[]>,
  dateInterval: readonly Date[],
): Array<Record<string, string | number>> {
  return dateInterval.map((date) => {
    const dayPosts = dayBuckets.get(startOfDay(date).getTime()) ?? [];
    const dayPlatformCounts: Record<string, number> = {};
    for (const dayPost of dayPosts) {
      for (const platform of dayPost.platforms) {
        dayPlatformCounts[platform] = (dayPlatformCounts[platform] || 0) + 1;
      }
    }
    return {
      date: format(date, "MMM dd"),
      ...dayPlatformCounts,
    };
  });
}

export function computeAnalyticsSummary(
  posts: readonly AnalyticsPost[],
  timeRangeDays: number,
  now: Date = new Date(),
): AnalyticsSummary {
  const endDate = now;
  const startDate = subDays(endDate, timeRangeDays);

  const filteredPosts = posts.filter((post) => {
    const postDate = new Date(post.created_at || "");
    return postDate >= startDate && postDate <= endDate;
  });

  const { publishedPosts, scheduledPosts, failedPosts, platformCounts, rateTallies, hourStats } =
    tallyStatusCounts(filteredPosts);

  const processedPosts = publishedPosts + failedPosts;
  const pendingPosts = filteredPosts.length - publishedPosts - scheduledPosts - failedPosts;

  const dateInterval = eachDayOfInterval({ start: startDate, end: endDate });
  const dayBuckets = bucketPostsByDay(filteredPosts, dateInterval);

  const platformSuccessRates = [...rateTallies.entries()].map(([platform, tally]) => ({
    platform,
    successRate: roundPercent(tally.successful, tally.total),
    total: tally.total,
    successful: tally.successful,
  }));

  return {
    totalPosts: filteredPosts.length,
    publishedPosts,
    scheduledPosts,
    failedPosts,
    pendingPosts,
    successRate: roundPercent(publishedPosts, processedPosts),
    platformCounts,
    uniquePlatforms: [...rateTallies.keys()],
    platformSuccessRates,
    postsOverTime: buildPostsOverTime(dayBuckets, dateInterval),
    platformPerformanceOverTime: buildPlatformPerformanceOverTime(dayBuckets, dateInterval),
    hourData: Array.from({ length: 24 }, (_, hour) => ({
      hour: hourLabel(hour),
      posts: hourStats[hour] || 0,
    })),
  };
}
