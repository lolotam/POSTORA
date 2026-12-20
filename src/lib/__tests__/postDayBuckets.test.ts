import { describe, expect, it } from "vitest";
import { eachDayOfInterval, startOfDay, subDays } from "date-fns";
import { bucketPostsByDay } from "@/lib/postDayBuckets";

interface BucketedPost {
  id: string;
  created_at: string;
  platforms: string[];
  status: string;
}

function makePost(id: string, createdAt: string, platforms: string[] = ["instagram"]): BucketedPost {
  return { id, created_at: createdAt, platforms, status: "completed" };
}

describe("bucketPostsByDay", () => {
  const endDate = new Date("2026-06-05T18:00:00");
  const startDate = subDays(endDate, 6);
  const days = eachDayOfInterval({ start: startDate, end: endDate });

  it("creates one bucket per interval day, including empty ones", () => {
    const buckets = bucketPostsByDay([], days);
    expect(buckets.size).toBe(7);
    for (const day of days) {
      expect(buckets.get(startOfDay(day).getTime())).toEqual([]);
    }
  });

  it("buckets posts into the local day of created_at", () => {
    const posts = [
      makePost("late-night", "2026-06-02T23:59:00"),
      makePost("just-after-midnight", "2026-06-03T00:01:00"),
      makePost("midday", "2026-06-03T12:00:00"),
    ];
    const buckets = bucketPostsByDay(posts, days);

    expect(buckets.get(startOfDay(new Date("2026-06-02T23:59:00")).getTime())?.map((p) => p.id)).toEqual([
      "late-night",
    ]);
    const juneThird = buckets.get(startOfDay(new Date("2026-06-03T12:00:00")).getTime());
    expect(juneThird?.map((p) => p.id)).toEqual(["just-after-midnight", "midday"]);
  });

  it("ignores posts outside the interval days and posts without a valid timestamp", () => {
    const posts = [
      makePost("before-range", "2026-05-01T10:00:00"),
      makePost("after-range", "2026-07-01T10:00:00"),
      makePost("no-timestamp", ""),
      makePost("in-range", "2026-06-04T10:00:00"),
    ];
    const buckets = bucketPostsByDay(posts, days);

    const allBucketed = [...buckets.values()].flat().map((p) => p.id);
    expect(allBucketed).toEqual(["in-range"]);
  });

  it("keeps input order within a bucket", () => {
    const posts = [
      makePost("second", "2026-06-04T15:00:00"),
      makePost("first", "2026-06-04T09:00:00"),
      makePost("third", "2026-06-04T21:00:00"),
    ];
    const buckets = bucketPostsByDay(posts, days);
    expect(buckets.get(startOfDay(new Date("2026-06-04T09:00:00")).getTime())?.map((p) => p.id)).toEqual([
      "second",
      "first",
      "third",
    ]);
  });

  it("produces exactly the same per-day groups as the previous per-day filter scans", () => {
    // Synthetic dataset spanning several days, multiple posts per day, plus
    // out-of-range and boundary timestamps — the regression shape for the
    // Analytics page's two former duplicate scans.
    const posts: BucketedPost[] = [];
    for (let i = 0; i < 40; i++) {
      const day = 5 - (i % 6);
      const hour = (i * 7) % 24;
      posts.push(
        makePost(`post-${i}`, `2026-06-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:30:00`, [
          ["instagram", "tiktok", "facebook"][i % 3],
        ]),
      );
    }
    posts.push(makePost("out-of-range", "2026-01-15T08:00:00"));

    const buckets = bucketPostsByDay(posts, days);

    // The exact computation Analytics.tsx used before the shared buckets:
    for (const day of days) {
      const dayStart = startOfDay(day).getTime();
      const naive = posts.filter((post) => {
        const postDate = new Date(post.created_at || "");
        return startOfDay(postDate).getTime() === dayStart;
      });
      expect(buckets.get(dayStart)).toEqual(naive);
    }
  });
});
