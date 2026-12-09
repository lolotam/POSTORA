import { describe, expect, it } from "vitest";
import { adminPostUsage } from "./postQuotaUsage";

// The admin screen shows the posts of an account as the DATABASE counts them.
//
// `user_quotas.posts_this_month` and `posts_today` are not written in
// reservation mode (plan section 4.11), so they stay at their old value and
// are no longer the number the limit is measured against. The live count
// comes from `admin_post_quota_usage`; the legacy columns are the fallback
// for a read that is still loading or that could not be made.

describe("adminPostUsage", () => {
  it("shows the live count of the server, not the legacy counters", () => {
    expect(adminPostUsage(
      { userId: "user-1", dailyUsed: 4, monthlyUsed: 412 },
      { posts_today: 3, posts_this_month: 7 },
    )).toEqual({ postsToday: 4, postsThisMonth: 412 });
  });

  it("falls back to the legacy counters while the read is loading or failed", () => {
    expect(adminPostUsage(
      undefined,
      { posts_today: 3, posts_this_month: 7 },
    )).toEqual({ postsToday: 3, postsThisMonth: 7 });
  });

  it("shows zero when there is neither a live count nor a legacy counter", () => {
    expect(adminPostUsage(undefined, null)).toEqual({ postsToday: 0, postsThisMonth: 0 });
  });

  it("shows the zero of the server, not the legacy counter", () => {
    expect(adminPostUsage(
      { userId: "user-1", dailyUsed: 0, monthlyUsed: 0 },
      { posts_today: 3, posts_this_month: 7 },
    )).toEqual({ postsToday: 0, postsThisMonth: 0 });
  });
});
