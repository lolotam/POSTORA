import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { supabase } from "@/integrations/supabase/client";
import type { PlatformPost, Post } from "@/hooks/usePosts";
import History from "@/pages/History";

const authState = vi.hoisted(() => ({ userId: "user-1" as string | undefined }));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: authState.userId ? { id: authState.userId } : null }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: vi.fn(),
  },
}));

vi.mock("@/contexts/PublishingContext", () => ({
  usePublishing: () => ({ publishingPosts: [] }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock("@/components/history/PublishingStatusIndicator", () => ({
  PublishingStatusIndicator: () => null,
}));

const noop = () => {};
const stableActions = {
  selectedPosts: new Set<string>(),
  bulkRetrying: false,
  bulkRetryProgress: 0,
  retryingPostId: null as string | null,
  deletePost: null,
  bulkDeleteDialogOpen: false,
  isDeleting: false,
  isBulkDeleting: false,
  retryDialogPost: null,
  retrySelectedAccountIds: [] as string[],
  retryLoading: false,
  retryMediaDialogPost: null,
  retryMediaFiles: [] as unknown[],
  retryMediaUploading: false,
  selectAllPosts: noop,
  deselectAllPosts: noop,
  togglePostSelection: noop,
  setBulkDeleteDialogOpen: noop,
  handleBulkRetry: noop,
  handleBulkDelete: noop,
  handleDeletePost: noop,
  setDeletePost: noop,
  handleRetryFailed: noop,
  openRetryMediaDialog: noop,
  isTikTokMediaError: () => false,
  handleRetrySinglePlatform: noop,
  handleDeletePlatformPost: noop,
  setRetryDialogPost: noop,
  toggleRetryAccountSelection: noop,
  handleRetryWithAccounts: noop,
  setRetryMediaFiles: noop,
  handleRetryWithNewMedia: noop,
};

vi.mock("@/hooks/useHistoryActions", () => ({
  useHistoryActions: () => stableActions,
}));

// The page shell stays real; only the heavy result views are stubbed. The
// HistoryTable stub renders exactly what the regression needs to observe:
// whether the post rows survive an accounts failure and what account info
// the cache supplies for each platform result.
vi.mock("@/components/history", () => ({
  HistoryHeader: ({ onRefresh, isRefreshing }: { onRefresh: () => void; isRefreshing: boolean }) => (
    <button type="button" onClick={onRefresh} disabled={isRefreshing}>
      Refresh
    </button>
  ),
  PostFilters: () => null,
  HistoryTable: ({
    posts,
    accountsCache,
  }: {
    posts: Array<Post & { platformResults?: PlatformPost[] }>;
    accountsCache: Record<string, { username: string | null }>;
  }) => (
    <div>
      {posts.map((post) => (
        <div key={post.id} data-testid={`history-post-${post.id}`}>
          {(post.platformResults ?? []).map((result) => (
            <span key={result.id} data-testid={`result-${result.id}`}>
              {accountsCache[result.social_account_id ?? ""]?.username ?? "unknown-account"}
            </span>
          ))}
        </div>
      ))}
    </div>
  ),
  PostDetailsDialog: () => null,
  DeletePostDialog: () => null,
  BulkDeleteDialog: () => null,
  RetryAccountDialog: () => null,
  RetryMediaDialog: () => null,
  MediaOperationsHistory: () => null,
}));

interface FakeBuilder {
  table: string;
  inCalls: Array<[string, unknown]>;
  then: (resolve: (value: unknown) => void, reject?: (error: unknown) => void) => Promise<unknown>;
}

type SupabaseResult = { data: unknown; error: unknown };

const POST_ROW: Post = {
  id: "p1",
  user_id: "user-1",
  caption: "hello world",
  platforms: ["instagram"],
  media_file_ids: null,
  status: "completed",
  scheduled_at: null,
  posted_at: null,
  created_at: "2026-06-03T10:00:00Z",
};

const PLATFORM_POST_ROW: PlatformPost = {
  id: "pp-1",
  post_id: "p1",
  platform: "instagram",
  social_account_id: "acct-1",
  platform_post_id: "ext-1",
  platform_post_url: "https://example.com/p/1",
  status: "success",
  error_message: null,
  posted_at: null,
};

const ACCOUNT_ROW = {
  id: "acct-1",
  platform: "instagram",
  platform_username: "waleed.h",
  avatar_url: null,
  account_metadata: null,
  social_profile_id: null,
  social_profiles: null,
};

describe("History page refresh (account cache regression)", () => {
  let accountsBuilders: FakeBuilder[];
  let platformBuilders: FakeBuilder[];
  let postsResult: SupabaseResult;
  // Accounts responses are read at call time, so a flipped responder is what
  // a retry after Refresh actually sees.
  let accountsResponder: () => SupabaseResult | Promise<SupabaseResult>;

  beforeEach(() => {
    vi.clearAllMocks();
    authState.userId = "user-1";
    accountsBuilders = [];
    platformBuilders = [];
    postsResult = { data: [POST_ROW], error: null };
    accountsResponder = () => ({ data: [ACCOUNT_ROW], error: null });

    (supabase.from as Mock).mockImplementation((table: string) => {
      const builder: FakeBuilder = {
        table,
        inCalls: [],
        then: (resolve, reject) => {
          if (table === "posts") {
            return Promise.resolve(postsResult).then(resolve, reject);
          }
          if (table === "platform_posts") {
            const chunk = (builder.inCalls[0]?.[1] as string[]) ?? [];
            return Promise.resolve({
              data: (chunk as string[]).includes(POST_ROW.id) ? [PLATFORM_POST_ROW] : [],
              error: null,
            }).then(resolve, reject);
          }
          if (table === "social_accounts") {
            accountsBuilders.push(builder);
            return Promise.resolve(accountsResponder()).then(resolve, reject);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve, reject);
        },
      };
      const returnThis = () => builder;
      (builder as unknown as { select: Mock }).select = vi.fn(returnThis);
      (builder as unknown as { eq: Mock }).eq = vi.fn(returnThis);
      (builder as unknown as { order: Mock }).order = vi.fn(returnThis);
      (builder as unknown as { limit: Mock }).limit = vi.fn(returnThis);
      (builder as unknown as { in: Mock }).in = vi.fn((column: string, value: unknown) => {
        builder.inCalls.push([column, value]);
        return builder;
      });
      if (table === "platform_posts") platformBuilders.push(builder);
      return builder;
    });
  });

  function renderPage() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={client}>
        <History />
      </QueryClientProvider>,
    );
  }

  it("refresh retries a failed accounts fetch: posts stay visible, recovery clears the alert", async () => {
    let releaseAccounts: ((result: SupabaseResult) => void) | null = null;
    let firstCall = true;
    accountsResponder = () => {
      if (firstCall) {
        firstCall = false;
        return { data: null, error: { message: "accounts unavailable" } };
      }
      // Hold the retried fetch so the busy state is observable while only the
      // accounts query is in flight.
      return new Promise<SupabaseResult>((resolve) => {
        releaseAccounts = resolve;
      });
    };

    renderPage();

    // Posts render even though account info failed; the alert explains it.
    // The accounts query settles a tick after the posts one, so the alert is
    // awaited rather than read at first paint.
    expect(await screen.findByTestId("history-post-p1")).toBeInTheDocument();
    expect(await screen.findByText(/couldn't load account names/i)).toBeInTheDocument();
    expect(screen.getByTestId("result-pp-1")).toHaveTextContent("unknown-account");

    // Second attempt succeeds, but is held in flight.
    const refresh = screen.getByRole("button", { name: "Refresh" });
    expect(refresh).toBeEnabled();
    fireEvent.click(refresh);

    // The held accounts fetch keeps the refresh busy even though the posts
    // query already settled, and the post rows never disappear meanwhile.
    // React Query drops the previous error as soon as the retry starts, so
    // the alert yields to the busy spinner while the retry is in flight.
    await waitFor(() => expect(refresh).toBeDisabled());
    expect(screen.getByTestId("history-post-p1")).toBeInTheDocument();
    expect(screen.queryByText(/couldn't load account names/i)).not.toBeInTheDocument();

    releaseAccounts?.({ data: [ACCOUNT_ROW], error: null });

    // Recovery: alert gone, account data shown, posts still there, not busy.
    await waitFor(() =>
      expect(screen.getByTestId("result-pp-1")).toHaveTextContent("waleed.h"),
    );
    expect(screen.queryByText(/couldn't load account names/i)).not.toBeInTheDocument();
    expect(screen.getByTestId("history-post-p1")).toBeInTheDocument();
    await waitFor(() => expect(refresh).toBeEnabled());
    expect(accountsBuilders).toHaveLength(2);
  });

  it("refresh leaves a succeeded accounts cache alone instead of refetching it", async () => {
    renderPage();

    expect(await screen.findByTestId("history-post-p1")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId("result-pp-1")).toHaveTextContent("waleed.h"),
    );
    expect(screen.queryByText(/couldn't load account names/i)).not.toBeInTheDocument();
    expect(accountsBuilders).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    // Posts refetch, accounts do not: the staleTime cache keeps serving the
    // names across refreshes.
    await waitFor(() => expect(platformBuilders).toHaveLength(2));
    expect(accountsBuilders).toHaveLength(1);
    expect(screen.getByTestId("result-pp-1")).toHaveTextContent("waleed.h");
  });
});
