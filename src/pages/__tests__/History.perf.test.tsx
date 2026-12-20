import { fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { supabase } from "@/integrations/supabase/client";
import type { PlatformPost, Post } from "@/hooks/usePosts";
import { useThreadsCapabilities } from "@/hooks/useThreadsCapabilities";
import History from "@/pages/History";
import { HistoryTable } from "@/components/history";
import { PostDetailsDialog } from "@/components/history/dialogs/PostDetailsDialog";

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

// The real hook opens a realtime channel and refetches app_settings; the page
// must keep it off the mount path entirely.
vi.mock("@/hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({ flags: {} }),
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

// TooltipProvider renders no DOM of its own; a wrapper div makes the number of
// provider trees observable while the real provider still supplies the Radix
// context the Tooltips inside require.
vi.mock("@/components/ui/tooltip", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/tooltip")>();
  const RealTooltipProvider = actual.TooltipProvider;
  return {
    ...actual,
    TooltipProvider: ({ children }: { children?: React.ReactNode }) => (
      <div data-testid="tooltip-provider">
        <RealTooltipProvider>{children}</RealTooltipProvider>
      </div>
    ),
  };
});

interface FakeBuilder {
  table: string;
  eqCalls: Array<[string, unknown]>;
  inCalls: Array<[string, unknown]>;
  then: (resolve: (value: unknown) => void, reject?: (error: unknown) => void) => Promise<unknown>;
  maybeSingle: () => Promise<SupabaseResult>;
}

type SupabaseResult = { data: unknown; error: unknown };

const POST_ROW: Post = {
  id: "p1",
  user_id: "user-1",
  caption: "hello world",
  platforms: ["instagram", "facebook"],
  media_file_ids: null,
  status: "completed",
  scheduled_at: null,
  posted_at: null,
  created_at: "2026-06-03T10:00:00Z",
};

const PLATFORM_POST_ROWS: PlatformPost[] = [
  {
    id: "pp-1",
    post_id: "p1",
    platform: "instagram",
    social_account_id: "acct-1",
    platform_post_id: "ext-1",
    platform_post_url: "https://example.com/p/1",
    status: "success",
    error_message: null,
    posted_at: null,
  },
  {
    id: "pp-2",
    post_id: "p1",
    platform: "facebook",
    social_account_id: "acct-2",
    platform_post_id: "ext-2",
    platform_post_url: null,
    status: "failed",
    error_message: "Token expired",
    posted_at: null,
  },
];

const ACCOUNT_ROWS = [
  { id: "acct-1", platform: "instagram", platform_username: "waleed.h", avatar_url: null },
  { id: "acct-2", platform: "facebook", platform_username: "fb.page", avatar_url: null },
];

const POSTS_RESULT: SupabaseResult = { data: [POST_ROW], error: null };

// A realistic connected-Threads row, so useThreadsCapabilities' capability
// mapping is exercised through the mocked supabase boundary, not a hook mock.
const THREADS_ACCOUNT_ROW = {
  platform_username: "waleed.threads",
  account_metadata: {
    capabilities: { canPublish: true, canViewInsights: false, canDeleteThreadsPosts: true },
    granted_scopes: ["threads_basic", "threads_delete"],
    capability_probed_at: "2026-12-20T00:00:00.000Z",
  },
};

let fromCalls: FakeBuilder[] = [];

/** Every `social_accounts` query that filters on platform = "threads". */
function threadsCapabilityQueries(): FakeBuilder[] {
  return fromCalls.filter(
    (builder) =>
      builder.table === "social_accounts" &&
      builder.eqCalls.some(([column, value]) => column === "platform" && value === "threads"),
  );
}

function installSupabaseMock(): void {
  fromCalls = [];
  (supabase.from as Mock).mockImplementation((table: string) => {
    const builder: FakeBuilder = {
      table,
      eqCalls: [],
      inCalls: [],
      then: (resolve, reject) => {
        if (table === "posts") {
          return Promise.resolve(POSTS_RESULT).then(resolve, reject);
        }
        if (table === "platform_posts") {
          const chunk = (builder.inCalls[0]?.[1] as string[]) ?? [];
          return Promise.resolve({
            data: PLATFORM_POST_ROWS.filter((row) => (chunk as string[]).includes(row.post_id)),
            error: null,
          }).then(resolve, reject);
        }
        if (table === "social_accounts") {
          return Promise.resolve({ data: ACCOUNT_ROWS, error: null }).then(resolve, reject);
        }
        return Promise.resolve({ data: [], error: null }).then(resolve, reject);
      },
      maybeSingle: () => {
        return Promise.resolve({
          data: table === "social_accounts" ? THREADS_ACCOUNT_ROW : null,
          error: null,
        });
      },
    };
    const returnThis = () => builder;
    (builder as unknown as { select: Mock }).select = vi.fn(returnThis);
    (builder as unknown as { eq: Mock }).eq = vi.fn((column: string, value: unknown) => {
      builder.eqCalls.push([column, value]);
      return builder;
    });
    (builder as unknown as { order: Mock }).order = vi.fn(returnThis);
    (builder as unknown as { limit: Mock }).limit = vi.fn(returnThis);
    (builder as unknown as { in: Mock }).in = vi.fn((column: string, value: unknown) => {
      builder.inCalls.push([column, value]);
      return builder;
    });
    fromCalls.push(builder);
    return builder;
  });
}

function renderPage(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <History />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function openPostMenu(): Promise<void> {
  const row = await screen.findByTestId("post-row");
  fireEvent.pointerDown(row.querySelector('[data-testid="post-menu"]')!, { button: 0, pointerType: "mouse" });
}

describe("History page runtime performance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState.userId = "user-1";
    installSupabaseMock();
  });

  it("does not mount any dialog or fire the threads capabilities query on a plain visit", async () => {
    renderPage();

    expect(await screen.findByTestId("post-row")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(threadsCapabilityQueries()).toHaveLength(0);
  });

  it("mounts the details dialog on demand and enables the threads capabilities query only then", async () => {
    renderPage();
    await screen.findByTestId("post-row");
    expect(threadsCapabilityQueries()).toHaveLength(0);

    await openPostMenu();
    fireEvent.click(screen.getByTestId("post-menu-view-details"));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeInTheDocument();
    await waitFor(() => expect(threadsCapabilityQueries()).toHaveLength(1));
    const [builder] = threadsCapabilityQueries();
    expect(builder.eqCalls).toEqual(expect.arrayContaining([["platform", "threads"]]));
  });

  it("lazy-loads MediaOperationsHistory only after switching to the media tab", async () => {
    renderPage();

    expect(await screen.findByTestId("post-row")).toBeInTheDocument();
    expect(screen.queryByText("No operations found")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("tab", { name: /media operations/i }));

    expect(await screen.findByText("No operations found")).toBeInTheDocument();
  });

  it("wraps the whole table in a single tooltip provider and keeps rows interactive", () => {
    const tablePost = {
      id: "p1",
      caption: "hello world",
      platforms: ["instagram", "facebook"],
      status: "completed",
      created_at: "2026-06-03T10:00:00Z",
      platformResults: PLATFORM_POST_ROWS,
    };

    render(
      <HistoryTable
        posts={[tablePost as unknown as Post & { platformResults: PlatformPost[] }]}
        selectedPosts={new Set<string>()}
        retryingPostId={null}
        accountsCache={{
          "acct-1": { username: "waleed.h", avatarUrl: null, profileName: null },
          "acct-2": { username: "fb.page", avatarUrl: null, profileName: null },
        }}
        onToggleSelection={noop}
        onSelectAll={noop}
        onDeselectAll={noop}
        onViewDetails={noop}
        onRetryFailed={noop}
        onRetryWithMedia={noop}
        onDelete={noop}
        isTikTokMediaError={() => false}
      />,
    );

    // One provider for the whole table — the old markup created one per
    // account avatar, per caption, and per failed result.
    expect(screen.getAllByTestId("tooltip-provider")).toHaveLength(1);
    expect(screen.getByTestId("post-row")).toBeInTheDocument();
    expect(screen.getByTestId("post-menu")).toBeInTheDocument();
    expect(screen.getByText("Token expired")).toBeInTheDocument();
  });

  it("keeps row selection working from the single-provider table", async () => {
    const onToggleSelection = vi.fn();
    const tablePost = {
      id: "p1",
      caption: "hello world",
      platforms: ["instagram"],
      status: "completed",
      created_at: "2026-06-03T10:00:00Z",
      platformResults: [],
    };

    render(
      <HistoryTable
        posts={[tablePost as unknown as Post & { platformResults: PlatformPost[] }]}
        selectedPosts={new Set<string>()}
        retryingPostId={null}
        accountsCache={{}}
        onToggleSelection={onToggleSelection}
        onSelectAll={noop}
        onDeselectAll={noop}
        onViewDetails={noop}
        onRetryFailed={noop}
        onRetryWithMedia={noop}
        onDelete={noop}
        isTikTokMediaError={() => false}
      />,
    );

    fireEvent.click(screen.getByTestId("post-row"));
    expect(onToggleSelection).toHaveBeenCalledWith("p1");
  });

  it("keeps the threads capabilities query off while the details dialog has no post", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <PostDetailsDialog post={null} onClose={noop} media={[]} mediaLoading={false} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(threadsCapabilityQueries()).toHaveLength(0);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("useThreadsCapabilities queries social_accounts for threads by default and maps the probe", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useThreadsCapabilities(), {
      wrapper: ({ children }: { children?: React.ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const [builder] = threadsCapabilityQueries();
    expect(builder).toBeDefined();
    expect(builder.table).toBe("social_accounts");
    expect(builder.eqCalls).toEqual(expect.arrayContaining([["platform", "threads"]]));
    expect(result.current.data).toMatchObject({
      connected: true,
      username: "waleed.threads",
      canPublish: true,
      canViewInsights: false,
      canDeleteThreadsPosts: true,
    });
  });
});
