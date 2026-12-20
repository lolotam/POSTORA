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

  it("groups explicit UTC and offset ISO timestamps into one local-day bucket", () => {
    // utc-0030 and the +02:00 post are the same instant in two ISO spellings;
    // utc-0045 is 15 minutes later. A local midnight can only fall between
    // 00:30Z and 00:45Z for a UTC offset of −15 to −45 minutes, which no real
    // timezone has, so all three share one local day whether the runner sits
    // east or west of UTC — and equivalent instants can never split apart.
    const utcFirst = makePost("utc-0030", "2026-06-03T00:30:00Z");
    const sameInstantOffset = makePost("same-instant-plus2", "2026-06-03T02:30:00+02:00");
    const utcSecond = makePost("utc-0045", "2026-06-03T00:45:00Z");
    const buckets = bucketPostsByDay([utcFirst, sameInstantOffset, utcSecond], days);

    const sharedDay = startOfDay(new Date("2026-06-03T00:30:00Z")).getTime();
    expect(buckets.get(sharedDay)?.map((p) => p.id)).toEqual([
      "utc-0030",
      "same-instant-plus2",
      "utc-0045",
    ]);
  });

  it("splits same-wall timestamps with opposite offsets into their own local days", () => {
    // Identical wall clocks, different offsets: 09:30Z Jun 3 vs 11:30Z Jun 4 —
    // 26h apart, longer than any local day, so they land in distinct buckets
    // in every timezone.
    const plus14 = makePost("same-wall-plus14", "2026-06-03T23:30:00+14:00");
    const minus12 = makePost("same-wall-minus12", "2026-06-03T23:30:00-12:00");
    const buckets = bucketPostsByDay([plus14, minus12], days);

    const plus14Day = startOfDay(new Date("2026-06-03T23:30:00+14:00")).getTime();
    const minus12Day = startOfDay(new Date("2026-06-03T23:30:00-12:00")).getTime();
    expect(plus14Day).not.toBe(minus12Day);
    expect(buckets.get(plus14Day)?.map((p) => p.id)).toEqual(["same-wall-plus14"]);
    expect(buckets.get(minus12Day)?.map((p) => p.id)).toEqual(["same-wall-minus12"]);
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
