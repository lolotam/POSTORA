import { describe, expect, it } from "vitest";
import { adminPostUsage } from "./postQuotaUsage";
import type { AdminPostQuotaUsage, AdminPostQuotaUsageResult } from "../domain/postQuota";

// The admin screen shows the posts of an account as the DATABASE counts them.
//
// `user_quotas.posts_this_month` and `posts_today` are not written in
// reservation mode (plan section 4.11), so they stay at their old value and
// are no longer the number the limit is measured against. The live count
// comes from `admin_post_quota_usage`; the legacy columns are the fallback
// for a read that is still loading.
//
// A read that FAILED is not a read that found nothing. The failed read
// answers `null` for the counts, so the screen says the usage is unknown
// instead of showing a zero that nobody read.

const ok = (rows: AdminPostQuotaUsage[]): AdminPostQuotaUsageResult => ({ ok: true, rows });

describe("adminPostUsage", () => {
  it("shows the live count of the server, not the legacy counters", () => {
    expect(adminPostUsage(
      ok([{ userId: "user-1", dailyUsed: 4, monthlyUsed: 412 }]),
      { posts_today: 3, posts_this_month: 7 },
    )).toEqual({ postsToday: 4, postsThisMonth: 412 });
  });

  it("falls back to the legacy counters while the read is loading", () => {
    expect(adminPostUsage(
      undefined,
      { posts_today: 3, posts_this_month: 7 },
    )).toEqual({ postsToday: 3, postsThisMonth: 7 });
  });

  it("shows zero when there is neither a live count nor a legacy counter", () => {
    expect(adminPostUsage(undefined, null)).toEqual({ postsToday: 0, postsThisMonth: 0 });
  });

  it("shows the zero of the server, not the legacy counter", () => {
    // A zero is falsy: a `||` in place of a `??` would answer the legacy
    // counter here, and the screen would show a count the server never gave.
    expect(adminPostUsage(
      ok([{ userId: "user-1", dailyUsed: 0, monthlyUsed: 0 }]),
      { posts_today: 3, posts_this_month: 7 },
    )).toEqual({ postsToday: 0, postsThisMonth: 0 });
  });

  it("shows zero for an account the successful read did not mention", () => {
    // The database answers with one row per requested account, so an account
    // that is not in the answer has posted nothing. That is a zero, and it is
    // not the same fact as a failed read.
    expect(adminPostUsage(ok([]), { posts_today: 3, posts_this_month: 7 })).toEqual({
      postsToday: 0,
      postsThisMonth: 0,
    });
  });

  it("says the count is unknown when the read failed", () => {
    // A FAILED read is not an empty one: the count is null, and the screen
    // shows that nobody read it.
    expect(adminPostUsage({ ok: false, rows: [] }, { posts_today: 3, posts_this_month: 7 })).toEqual({
      postsToday: null,
      postsThisMonth: null,
    });
  });

  it("falls back to the legacy counters for a bucket the live row left empty", () => {
    expect(adminPostUsage(
      ok([{ userId: "user-1", dailyUsed: null, monthlyUsed: null }]),
      { posts_today: 3, posts_this_month: 7 },
    )).toEqual({ postsToday: 3, postsThisMonth: 7 });
  });
});
