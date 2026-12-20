/**
 * Pure filtering for the /history page. The page memoizes these calls, so the
 * list re-filters only when the posts or the filter state actually change.
 * The semantics are the ones /history has always had:
 * - `search` matches case-insensitively against `caption || ""`;
 * - a post without `source` counts as `"manual"`;
 * - `platform` matches when it appears anywhere in `platforms`;
 * - failed posts are those with at least one failed platform result.
 */
export interface FilterableHistoryPost {
  caption?: string | null;
  status?: string | null;
  source?: string | null;
  platforms: readonly string[];
  platformResults?: ReadonlyArray<{ status: string | null }> | null;
}

export interface HistoryFilterState {
  search: string;
  status: "all" | "completed" | "failed" | "pending";
  source: "all" | "manual" | "api";
  platform: string | "all";
}

export function filterHistoryPosts<T extends FilterableHistoryPost>(
  posts: readonly T[],
  { search, status, source, platform }: HistoryFilterState,
): T[] {
  const needle = search.toLowerCase();
  return posts.filter((post) => {
    const matchesSearch = (post.caption || "").toLowerCase().includes(needle);
    const matchesStatus = status === "all" || post.status === status;
    const postSource = post.source || "manual";
    const matchesSource = source === "all" || postSource === source;
    const matchesPlatform = platform === "all" || post.platforms.includes(platform);
    return matchesSearch && matchesStatus && matchesSource && matchesPlatform;
  });
}

export function getFailedHistoryPosts<T extends FilterableHistoryPost>(posts: readonly T[]): T[] {
  return posts.filter((post) => post.platformResults?.some((r) => r.status === "failed"));
}
