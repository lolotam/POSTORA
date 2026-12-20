import { describe, expect, it } from "vitest";
import { format, subDays } from "date-fns";
import { computeAnalyticsSummary } from "@/lib/analyticsSummary";

interface FixturePost {
  id: string;
  status?: string | null;
  platforms: string[];
  created_at?: string | null;
  scheduled_at?: string | null;
  posted_at?: string | null;
  platformResults?: Array<{ platform: string; status: string | null }> | null;
}

function makePost(overrides: Partial<FixturePost> & { id: string }): FixturePost {
  return {
    status: "completed",
    platforms: ["instagram"],
    created_at: "2026-06-04T12:00:00Z",
    scheduled_at: null,
    posted_at: null,
    platformResults: null,
    ...overrides,
  };
}

describe("computeAnalyticsSummary", () => {
  it("returns all-zero series for an empty post list", () => {
    const now = new Date("2026-06-05T18:00:00");
    const summary = computeAnalyticsSummary([], 7, now);

    expect(summary.totalPosts).toBe(0);
    expect(summary.publishedPosts).toBe(0);
    expect(summary.scheduledPosts).toBe(0);
    expect(summary.failedPosts).toBe(0);
    expect(summary.pendingPosts).toBe(0);
    expect(summary.successRate).toBe(0);
    expect(summary.platformCounts).toEqual({});
    expect(summary.uniquePlatforms).toEqual([]);
    expect(summary.platformSuccessRates).toEqual([]);
    expect(summary.postsOverTime).toHaveLength(8);
    expect(summary.postsOverTime.every((p) => p.posts === 0 && p.successRate === null)).toBe(true);
    expect(summary.hourData).toHaveLength(24);
    expect(summary.hourData.every((h) => h.posts === 0)).toBe(true);
    expect(summary.hourData[0].hour).toBe("00:00");
    expect(summary.hourData[23].hour).toBe("23:00");
  });

  it("includes the range boundaries and excludes posts one tick outside them", () => {
    const now = new Date("2026-06-05T18:00:00");
    const posts = [
      makePost({ id: "at-now", created_at: now.toISOString() }),
      makePost({ id: "after-now", created_at: new Date(now.getTime() + 1).toISOString() }),
      makePost({ id: "at-start", created_at: subDays(now, 7).toISOString() }),
      makePost({ id: "before-start", created_at: new Date(subDays(now, 7).getTime() - 1).toISOString() }),
    ];
    const summary = computeAnalyticsSummary(posts, 7, now);

    expect(summary.totalPosts).toBe(2);
    const bucketedIds = summary.postsOverTime.filter((p) => p.posts > 0);
    expect(bucketedIds.map((p) => p.posts)).toEqual([1, 1]);
  });

  it("breaks down statuses and derives the pending distribution bucket", () => {
    const now = new Date("2026-06-05T18:00:00");
    const posts = [
      makePost({ id: "published", status: "completed", created_at: "2026-06-04T10:00:00Z" }),
      makePost({ id: "pending-with-slot", status: "pending", scheduled_at: "2026-06-06T10:00:00Z", created_at: "2026-06-04T11:00:00Z" }),
      makePost({ id: "scheduled-with-slot", status: "scheduled", scheduled_at: "2026-06-07T10:00:00Z", created_at: "2026-06-04T12:00:00Z" }),
      makePost({ id: "failed", status: "failed", created_at: "2026-06-04T13:00:00Z" }),
      makePost({ id: "processing", status: "processing", created_at: "2026-06-04T14:00:00Z" }),
    ];
    const summary = computeAnalyticsSummary(posts, 7, now);

    expect(summary.totalPosts).toBe(5);
    expect(summary.publishedPosts).toBe(1);
    expect(summary.scheduledPosts).toBe(2);
    expect(summary.failedPosts).toBe(1);
    // Neither published, scheduled nor failed: the status-distribution bucket.
    expect(summary.pendingPosts).toBe(1);
    expect(summary.successRate).toBe(50);
  });

  it("counts a duplicated platform entry for platformCounts but once for the success rate", () => {
    const now = new Date("2026-06-05T18:00:00");
    const posts = [
      makePost({
        id: "dupe",
        platforms: ["instagram", "instagram"],
        platformResults: [{ platform: "instagram", status: "success" }],
        created_at: "2026-06-04T10:00:00Z",
      }),
    ];
    const summary = computeAnalyticsSummary(posts, 7, now);

    // platformCounts keeps the historical per-entry counting.
    expect(summary.platformCounts["instagram"]).toBe(2);
    // The success rate must match the old `platforms.includes()` filtering:
    // one post is one attempt per platform.
    expect(summary.uniquePlatforms).toEqual(["instagram"]);
    expect(summary.platformSuccessRates).toEqual([
      { platform: "instagram", successRate: 100, total: 1, successful: 1 },
    ]);
  });

  it("only counts posts that carry a result for the platform, taking the first result per post", () => {
    const now = new Date("2026-06-05T18:00:00");
    const posts = [
      makePost({
        id: "succeeded",
        platforms: ["instagram"],
        platformResults: [{ platform: "instagram", status: "success" }],
        created_at: "2026-06-04T10:00:00Z",
      }),
      makePost({ id: "no-results", platforms: ["instagram"], platformResults: null, created_at: "2026-06-04T11:00:00Z" }),
      makePost({ id: "no-platform-results", platforms: ["facebook"], created_at: "2026-06-04T12:00:00Z" }),
      makePost({
        id: "two-results",
        platforms: ["tiktok"],
        platformResults: [
          { platform: "tiktok", status: "failed" },
          { platform: "tiktok", status: "success" },
        ],
        created_at: "2026-06-04T13:00:00Z",
      }),
    ];
    const summary = computeAnalyticsSummary(posts, 7, now);

    const rates = Object.fromEntries(summary.platformSuccessRates.map((r) => [r.platform, r]));
    expect(rates["instagram"]).toEqual({ platform: "instagram", successRate: 100, total: 1, successful: 1 });
    expect(rates["facebook"]).toEqual({ platform: "facebook", successRate: 0, total: 0, successful: 0 });
    // `find` picks the first result — the historical behaviour — so the
    // second (successful) result is not double-counted.
    expect(rates["tiktok"]).toEqual({ platform: "tiktok", successRate: 0, total: 1, successful: 0 });
  });

  it("keeps per-day platform counts identical to the previous per-day scans", () => {
    const now = new Date("2026-06-05T18:00:00");
    const posts: FixturePost[] = [];
    for (let i = 0; i < 30; i++) {
      const day = 5 - (i % 5);
      posts.push(
        makePost({
          id: `post-${i}`,
          platforms: [["instagram", "tiktok", "facebook"][i % 3], "threads"].slice(0, (i % 2) + 1),
          status: i % 4 === 0 ? "failed" : "completed",
          created_at: `2026-06-${String(day).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:15:00Z`,
        }),
      );
    }

    const summary = computeAnalyticsSummary(posts, 7, now);

    const filtered = posts.filter((p) => {
      const d = new Date(p.created_at || "");
      return d >= subDays(now, 7) && d <= now;
    });
    for (const point of summary.platformPerformanceOverTime) {
      for (const [key, value] of Object.entries(point)) {
        if (key === "date") continue;
        const naive = filtered
          .filter((p) => format(new Date(p.created_at || ""), "MMM dd") === point.date)
          .filter((p) => p.platforms.includes(key)).length;
        expect(value).toBe(naive);
      }
    }
  });

  it("buckets hour activity by local hour and never writes a key for invalid timestamps", () => {
    const now = new Date("2026-06-05T18:00:00");
    const validInstant = "2026-06-04T10:30:00Z";
    const posts = [
      makePost({ id: "posted", posted_at: validInstant, created_at: "2026-06-04T10:00:00Z" }),
      makePost({ id: "scheduled-fallback", scheduled_at: validInstant, created_at: "2026-06-04T11:00:00Z" }),
      makePost({ id: "garbage", posted_at: "not-a-date", created_at: "2026-06-04T12:00:00Z" }),
      makePost({ id: "empty", posted_at: "", scheduled_at: "", created_at: "2026-06-04T13:00:00Z" }),
    ];
    const summary = computeAnalyticsSummary(posts, 7, now);

    const localHour = new Date(validInstant).getHours();
    expect(summary.hourData[localHour].posts).toBe(2);
    expect(summary.hourData.filter((h) => h.posts > 0)).toHaveLength(1);
    expect(Object.keys(summary.hourData)).toHaveLength(24);
    // An invalid date must not contribute a NaN bucket anywhere.
    expect(JSON.stringify(summary.hourData)).not.toContain("NaN");
    expect(summary.hourData.reduce((sum, h) => sum + h.posts, 0)).toBe(2);
  });

  it("groups equivalent instants into one day and splits same-wall opposite offsets", () => {
    const now = new Date("2026-06-05T18:00:00");
    const posts = [
      makePost({ id: "utc-0030", created_at: "2026-06-03T00:30:00Z" }),
      makePost({ id: "same-instant-plus2", created_at: "2026-06-03T02:30:00+02:00" }),
      makePost({ id: "same-wall-plus14", created_at: "2026-06-03T23:30:00+14:00" }),
      makePost({ id: "same-wall-minus12", created_at: "2026-06-03T23:30:00-12:00" }),
    ];
    const summary = computeAnalyticsSummary(posts, 7, now);

    // Whatever the runner's timezone, the two spellings of one instant share a
    // bucket and the two same-wall extremes cannot share one.
    const buckets = summary.postsOverTime.filter((p) => p.posts > 0);
    expect(buckets.some((p) => p.posts >= 2)).toBe(true);
    expect(buckets.reduce((sum, p) => sum + p.posts, 0)).toBe(4);

    // Every landed bucket label equals the local day label of its posts.
    for (const post of posts) {
      const label = format(new Date(post.created_at || ""), "MMM dd");
      expect(summary.postsOverTime.some((p) => p.date === label)).toBe(true);
    }
  });

  it("computes the per-day published/failed series with null success rate on empty days", () => {
    const now = new Date("2026-06-05T18:00:00");
    const posts = [
      makePost({ id: "ok", status: "completed", created_at: "2026-06-04T10:00:00Z" }),
      makePost({ id: "bad", status: "failed", created_at: "2026-06-04T11:00:00Z" }),
      makePost({ id: "other-day", status: "completed", created_at: "2026-06-02T11:00:00Z" }),
    ];
    const summary = computeAnalyticsSummary(posts, 7, now);

    const withPosts = summary.postsOverTime.filter((p) => p.posts > 0);
    expect(withPosts).toHaveLength(2);
    const juneFourth = withPosts.find((p) => p.posts === 2);
    expect(juneFourth).toMatchObject({ published: 1, failed: 1, successRate: 50 });
    const juneSecond = withPosts.find((p) => p.posts === 1);
    expect(juneSecond).toMatchObject({ published: 1, failed: 0, successRate: 100 });
    expect(summary.postsOverTime.filter((p) => p.posts === 0).every((p) => p.successRate === null)).toBe(true);
  });
});
