import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { supabase } from "@/integrations/supabase/client";
import { usePostsWithResults, type PlatformPost, type Post } from "@/hooks/usePosts";

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: "test-user-id" } }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: vi.fn(),
  },
}));

interface FakeBuilder {
  table: string;
  inCalls: Array<[string, unknown]>;
  orderCalls: Array<[string, unknown]>;
  then: (resolve: (value: unknown) => void, reject?: (error: unknown) => void) => Promise<unknown>;
}

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  };
}

function makePost(id: string, createdAt: string): Post {
  return {
    id,
    user_id: "test-user-id",
    caption: `caption ${id}`,
    platforms: ["instagram"],
    media_file_ids: null,
    status: "completed",
    scheduled_at: null,
    posted_at: null,
    created_at: createdAt,
  };
}

function makePlatformPost(id: string, postId: string): PlatformPost {
  return {
    id,
    post_id: postId,
    platform: "instagram",
    social_account_id: "acct-1",
    platform_post_id: "ext-1",
    platform_post_url: "https://example.com/p/1",
    status: "success",
    error_message: null,
    posted_at: null,
  };
}

describe("usePostsWithResults", () => {
  let platformBuilders: FakeBuilder[];
  let activeQueries: number;
  let maxActiveQueries: number;
  let postsResult: { data: unknown; error: unknown };
  let platformPostsForChunk: (chunk: string[]) => { data: unknown; error: unknown };

  beforeEach(() => {
    vi.clearAllMocks();
    platformBuilders = [];
    activeQueries = 0;
    maxActiveQueries = 0;
    postsResult = { data: [], error: null };
    platformPostsForChunk = () => ({ data: [], error: null });

    (supabase.from as Mock).mockImplementation((table: string) => {
      const builder: FakeBuilder = {
        table,
        inCalls: [],
        orderCalls: [],
        then: (resolve, reject) => {
          if (table === "posts") {
            return Promise.resolve(postsResult).then(resolve, reject);
          }
          // platform_posts: resolve on a later macrotask so concurrent chunk
          // queries genuinely overlap and the in-flight count is observable.
          const chunk = (builder.inCalls[0]?.[1] as string[]) ?? [];
          activeQueries++;
          maxActiveQueries = Math.max(maxActiveQueries, activeQueries);
          return new Promise<void>((done) => setTimeout(done, 0))
            .then(() => {
              activeQueries--;
              return platformPostsForChunk(chunk);
            })
            .then(resolve, reject);
        },
      };
      const returnThis = () => builder;
      (builder as unknown as { select: Mock }).select = vi.fn(returnThis);
      (builder as unknown as { eq: Mock }).eq = vi.fn(returnThis);
      (builder as unknown as { order: Mock }).order = vi.fn((column: string, opts: unknown) => {
        builder.orderCalls.push([column, opts]);
        return builder;
      });
      (builder as unknown as { limit: Mock }).limit = vi.fn(returnThis);
      (builder as unknown as { in: Mock }).in = vi.fn((column: string, value: unknown) => {
        builder.inCalls.push([column, value]);
        return builder;
      });
      if (table === "platform_posts") {
        platformBuilders.push(builder);
      }
      return builder;
    });
  });

  it("groups each post's platform results exactly once, in fetch order, sorted by activity", async () => {
    // Deliberately oldest-first as the DB would return them; the hook must
    // re-sort by most recent activity.
    postsResult = {
      data: [
        makePost("p-old", "2026-06-01T10:00:00Z"),
        makePost("p-mid", "2026-06-02T10:00:00Z"),
        makePost("p-new", "2026-06-03T10:00:00Z"),
      ],
      error: null,
    };
    platformPostsForChunk = () => ({
      data: [
        makePlatformPost("pp-new-1", "p-new"),
        makePlatformPost("pp-old-2", "p-old"),
        makePlatformPost("pp-old-1", "p-old"),
      ],
      error: null,
    });

    const { result } = renderHook(() => usePostsWithResults(), { wrapper: createWrapper() });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(result.current.data?.map((post) => post.id)).toEqual(["p-new", "p-mid", "p-old"]);
    expect(result.current.data?.[0].platformResults.map((r) => r.id)).toEqual(["pp-new-1"]);
    expect(result.current.data?.[1].platformResults).toEqual([]);
    expect(result.current.data?.[2].platformResults.map((r) => r.id)).toEqual(["pp-old-2", "pp-old-1"]);
  });

  it("splits more than 50 posts into 50-id chunks fetched with at most three in flight", async () => {
    const posts: Post[] = [];
    // 160 posts = exactly 4 chunks (50/50/50/10). Four chunks are deliberate:
    // with three the bounded and unbounded schedules are indistinguishable,
    // since both cap at three in flight.
    for (let i = 0; i < 160; i++) {
      // Distinct descending-created order via index so the sorted order is deterministic.
      const day = 30 - Math.floor(i / 6);
      posts.push(makePost(`post-${i}`, `2026-06-${String(day).padStart(2, "0")}T0${i % 10}:00:00Z`));
    }
    postsResult = { data: posts, error: null };
    platformPostsForChunk = (chunk) => ({
      data: chunk.map((postId, index) => makePlatformPost(`pp-${postId}-${index}`, postId)),
      error: null,
    });

    const { result } = renderHook(() => usePostsWithResults(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(platformBuilders).toHaveLength(4);
    const sortedIds = result.current.data?.map((post) => post.id) ?? [];
    expect(sortedIds).toHaveLength(160);
    const expectedChunks = [
      sortedIds.slice(0, 50),
      sortedIds.slice(50, 100),
      sortedIds.slice(100, 150),
      sortedIds.slice(150, 160),
    ];
    expect(platformBuilders.map((b) => b.inCalls[0]?.[1])).toEqual(expectedChunks);
    // Three workers overlapped on the first three chunks; the fourth only ran
    // once one finished, so the peak stays at exactly three, never four.
    expect(maxActiveQueries).toBe(3);
    // Every post got exactly its own result row.
    expect(result.current.data?.every((post, index) =>
      post.platformResults.length === 1 && post.platformResults[0].post_id === sortedIds[index],
    )).toBe(true);
  });

  it("surfaces a chunk query failure as the query error", async () => {
    const posts: Post[] = [];
    for (let i = 0; i < 51; i++) {
      posts.push(makePost(`post-${i}`, `2026-06-01T00:00:${String(i).padStart(2, "0")}Z`));
    }
    postsResult = { data: posts, error: null };
    platformPostsForChunk = (chunk) => {
      if (chunk.length === 50) {
        return { data: null, error: { message: "chunk boom" } };
      }
      return { data: [], error: null };
    };

    const { result } = renderHook(() => usePostsWithResults(), { wrapper: createWrapper() });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect((result.current.error as Error)?.message).toBe("chunk boom");
    expect(result.current.data).toBeUndefined();
  });

  it("returns an empty list for a user with no posts", async () => {
    postsResult = { data: [], error: null };

    const { result } = renderHook(() => usePostsWithResults(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(result.current.data).toEqual([]);
    expect(platformBuilders).toHaveLength(0);
  });
});
