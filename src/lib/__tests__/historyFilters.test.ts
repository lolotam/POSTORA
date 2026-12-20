import { describe, expect, it } from "vitest";
import { filterHistoryPosts, getFailedHistoryPosts, type FilterableHistoryPost } from "@/lib/historyFilters";

interface TestPost extends FilterableHistoryPost {
  id: string;
}

function post(overrides: Partial<TestPost> & { id: string }): TestPost {
  return {
    caption: null,
    status: "completed",
    source: null,
    platforms: ["instagram"],
    platformResults: null,
    ...overrides,
  };
}

const ALL_FILTERS = { search: "", status: "all" as const, source: "all" as const, platform: "all" as const };

describe("filterHistoryPosts", () => {
  const posts = [
    post({ id: "text", caption: "Summer Sale Launch" }),
    post({ id: "no-caption", caption: null }),
    post({ id: "failed", status: "failed", caption: "Backend Post" }),
    post({ id: "pending", status: "pending", caption: "Queue Post" }),
    post({ id: "api", source: "api", caption: "API Post" }),
    post({ id: "multi", platforms: ["instagram", "facebook"], caption: "Cross Post" }),
  ];
  it("matches search case-insensitively on caption, treating a missing caption as empty", () => {
    expect(filterHistoryPosts(posts, { ...ALL_FILTERS, search: "summer sale" }).map((p) => p.id)).toEqual(["text"]);
    expect(filterHistoryPosts(posts, { ...ALL_FILTERS, search: "SUMMER" }).map((p) => p.id)).toEqual(["text"]);
    // Posts without a caption match only when the search is empty.
    expect(filterHistoryPosts(posts, { ...ALL_FILTERS, search: "" })).toHaveLength(posts.length);
    expect(filterHistoryPosts(posts, { ...ALL_FILTERS, search: "sale" }).map((p) => p.id)).toEqual(["text"]);
  });

  it.each([
    ["all", ["text", "no-caption", "failed", "pending", "api", "multi"]],
    ["completed", ["text", "no-caption", "api", "multi"]],
    ["failed", ["failed"]],
    ["pending", ["pending"]],
  ] as const)("filters by status %s", (status, expected) => {
    expect(filterHistoryPosts(posts, { ...ALL_FILTERS, status }).map((p) => p.id)).toEqual(expected);
  });

  it("defaults a missing or empty source to manual and filters by source", () => {
    expect(filterHistoryPosts(posts, { ...ALL_FILTERS, source: "manual" }).map((p) => p.id)).toEqual([
      "text",
      "no-caption",
      "failed",
      "pending",
      "multi",
    ]);
    expect(filterHistoryPosts(posts, { ...ALL_FILTERS, source: "api" }).map((p) => p.id)).toEqual(["api"]);
    expect(filterHistoryPosts(posts, { ...ALL_FILTERS, source: "all" })).toHaveLength(posts.length);
  });

  it.each([
    ["all" as const, 6],
    ["instagram" as const, 6],
    ["facebook" as const, 1],
    ["tiktok" as const, 0],
  ])("filters by platform %s", (platform, expected) => {
    expect(filterHistoryPosts(posts, { ...ALL_FILTERS, platform })).toHaveLength(expected);
  });

  it("combines all filters conjunctively", () => {
    const filters = { search: "backend", status: "failed" as const, source: "manual" as const, platform: "instagram" as const };
    expect(filterHistoryPosts(posts, filters).map((p) => p.id)).toEqual(["failed"]);
    const mismatchedStatus = { search: "backend", status: "completed" as const, source: "manual" as const, platform: "instagram" as const };
    expect(filterHistoryPosts(posts, mismatchedStatus)).toEqual([]);
  });
});

describe("getFailedHistoryPosts", () => {
  it("keeps only posts with at least one failed platform result", () => {
    const posts = [
      post({ id: "clean", platformResults: [{ status: "success" }, { status: "pending" }] }),
      post({ id: "partial", platformResults: [{ status: "success" }, { status: "failed" }] }),
      post({ id: "no-results", platformResults: null }),
      post({ id: "all-failed", platformResults: [{ status: "failed" }] }),
    ];
    expect(getFailedHistoryPosts(posts).map((p) => p.id)).toEqual(["partial", "all-failed"]);
  });

  it("returns an empty list when nothing failed", () => {
    expect(getFailedHistoryPosts([post({ id: "ok" })])).toEqual([]);
  });
});
