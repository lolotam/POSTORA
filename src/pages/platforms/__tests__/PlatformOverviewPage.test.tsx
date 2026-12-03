import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import PlatformOverviewPage from "@/pages/platforms/PlatformOverviewPage";
import { scopeAccountsByBrand, useEnsureBrandProfileId } from "@/hooks/useBrandProfile";
import {
  computePlatformOverviewStats,
  getPlatformSharedLinks,
} from "@/pages/platforms/platformOverviewModel";
import { DEFAULT_FLAGS, type FeatureFlags } from "@/hooks/useFeatureFlags";
import { RAIL_PLATFORMS, type RailPlatform } from "@/components/layout/navTree";
import { allFlagsEnabled } from "@/components/layout/__tests__/featureFlagFixtures";
import { useBrandProfileStore } from "@/stores/brandProfileStore";
import type { SocialAccount } from "@/hooks/useSocialAccounts";

const mockState = vi.hoisted(() => ({
  userId: "user-1",
  flags: null as FeatureFlags | null,
  flagsLoading: false,
  profilesLoading: false,
  profilesError: false,
  accountsError: false,
  postsLoading: false,
  postsError: false,
  refetchProfiles: vi.fn(),
  refetchAccounts: vi.fn(),
  handleConnectPlatform: vi.fn(),
  handleReconnectPlatform: vi.fn(),
  ensureDefaultProfile: vi.fn().mockResolvedValue("prof-1"),
  profiles: [
    { id: "prof-1", user_id: "user-1", name: "Brand One", share_token: null, is_public: false, created_at: "", updated_at: "" },
    { id: "prof-2", user_id: "user-1", name: "Brand Two", share_token: null, is_public: false, created_at: "", updated_at: "" },
  ],
  accounts: [
    {
      id: "acc-fb-1",
      user_id: "user-1",
      platform: "facebook",
      platform_user_id: "fb-1",
      platform_username: "Brand One FB",
      avatar_url: null,
      is_active: true,
      connected_at: "2026-01-01T00:00:00Z",
      connection_mode: null,
      updated_at: "2026-01-01T00:00:00Z",
      social_profile_id: "prof-1",
      token_expires_at: "2099-01-01T00:00:00Z",
      needs_reauth: false,
      auth_provider: "native",
    },
    {
      id: "acc-fb-2",
      user_id: "user-1",
      platform: "facebook",
      platform_user_id: "fb-2",
      platform_username: "Brand Two FB",
      avatar_url: null,
      is_active: true,
      connected_at: "2026-01-01T00:00:00Z",
      connection_mode: null,
      updated_at: "2026-01-01T00:00:00Z",
      social_profile_id: "prof-2",
      token_expires_at: "2020-01-01T00:00:00Z",
      needs_reauth: true,
      auth_provider: "native",
    },
  ] as SocialAccount[],
  posts: [
    {
      id: "post-1",
      user_id: "user-1",
      caption: "Published on Brand One",
      platforms: ["facebook"],
      media_file_ids: null,
      status: "completed",
      scheduled_at: null,
      posted_at: "2026-02-01T00:00:00Z",
      created_at: "2026-02-01T00:00:00Z",
      metadata: { selected_account_ids: ["acc-fb-1"] },
      platformResults: [
        {
          id: "pp-1",
          post_id: "post-1",
          platform: "facebook",
          social_account_id: "acc-fb-1",
          platform_post_id: "ext-1",
          platform_post_url: null,
          status: "success",
          error_message: null,
          posted_at: "2026-02-01T00:00:00Z",
        },
      ],
    },
    {
      id: "post-2",
      user_id: "user-1",
      caption: "Scheduled on Brand Two",
      platforms: ["facebook"],
      media_file_ids: null,
      status: "scheduled",
      scheduled_at: "2099-06-01T00:00:00Z",
      posted_at: null,
      created_at: "2026-02-02T00:00:00Z",
      metadata: { selected_account_ids: ["acc-fb-2"] },
      platformResults: [],
    },
  ],
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string, vars?: Record<string, unknown>) => {
      if (typeof fallback !== "string") return _key;
      if (!vars) return fallback;
      return Object.entries(vars).reduce(
        (acc, [k, v]) => acc.replace(new RegExp(`\\{\\{${k}\\}\\}`, "g"), String(v)),
        fallback,
      );
    },
  }),
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: mockState.userId } }),
}));

vi.mock("@/hooks/useFeatureFlags", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useFeatureFlags")>();
  return {
    ...actual,
    useFeatureFlags: () => ({ flags: mockState.flags ?? actual.DEFAULT_FLAGS, isLoading: mockState.flagsLoading }),
  };
});

vi.mock("@/hooks/useSocialProfiles", () => ({
  useSocialProfiles: () => ({
    data: mockState.profiles,
    isLoading: mockState.profilesLoading,
    isError: mockState.profilesError,
    error: mockState.profilesError ? new Error("profiles failed") : null,
    refetch: mockState.refetchProfiles,
  }),
  useEnsureDefaultProfile: () => ({ mutateAsync: (...args: unknown[]) => mockState.ensureDefaultProfile(...args) }),
}));

vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({
    data: mockState.accounts,
    isLoading: false,
    isError: mockState.accountsError,
    refetch: mockState.refetchAccounts,
  }),
}));

vi.mock("@/hooks/usePosts", () => ({
  usePostsWithResults: () => ({
    data: mockState.posts,
    isLoading: mockState.postsLoading,
    isError: mockState.postsError,
  }),
}));

vi.mock("@/hooks/useProfileOAuth", () => ({
  useProfileOAuth: () => ({
    connectingPlatform: null,
    pageSelectionData: null,
    selectingPage: false,
    handleConnectPlatform: mockState.handleConnectPlatform,
    handleReconnectPlatform: mockState.handleReconnectPlatform,
    handleSelectPage: vi.fn(),
    handleSelectStandaloneInstagram: vi.fn(),
    instagramFlowRequest: null,
    selectInstagramFlow: vi.fn(),
    clearInstagramFlowRequest: vi.fn(),
    clearPageSelection: vi.fn(),
    igSelectionData: null,
    selectingIg: null,
    connectedIgIds: [],
    handleSelectIgAccount: vi.fn(),
    clearIgSelection: vi.fn(),
  }),
}));

vi.mock("@/features/connectors", () => ({
  useConnectorWorkspace: () => ({ workspaceId: null }),
}));

vi.mock("@/components/messaging/AutomationHandlerCard", () => ({
  AutomationHandlerCard: ({ platform, accountId, surface }: { platform: string; accountId?: string | null; surface?: string }) => (
    <div data-testid="automation-handler-card">{`${platform}:${accountId ?? "none"}:${surface ?? "both"}`}</div>
  ),
}));

vi.mock("@/components/profiles/YouTubeConnectMethodDialog", () => ({
  YouTubeConnectMethodDialog: () => null,
  requestYouTubeConnection: (_c: boolean, nativeFn: () => void) => nativeFn(),
}));
vi.mock("@/components/profiles/PageSelectionDialog", () => ({ PageSelectionDialog: () => null }));
vi.mock("@/components/profiles/InstagramConnectDialog", () => ({ InstagramConnectDialog: () => null }));
vi.mock("@/components/profiles/InstagramSelectionDialog", () => ({ InstagramSelectionDialog: () => null }));

function renderPlatform(platform: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/platforms/${platform}`]}>
        <Routes>
          <Route path="/platforms/:platform" element={children} />
          <Route path="*" element={<div>Fallback route</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return render(<PlatformOverviewPage />, { wrapper: Wrapper });
}

describe("platformOverviewModel capability matrix", () => {
  it("never emits a link that would fall back to another platform across all platforms and flag states", () => {
    const allOn = allFlagsEnabled();

    for (const platform of RAIL_PLATFORMS) {
      const links = getPlatformSharedLinks(platform, allOn);
      const hrefs = links.map((l) => l.to);

      // No platform link may ever emit a query that triggers a silent fallback to another platform
      expect(hrefs).not.toContain("/messaging?platform=threads");
      expect(hrefs).not.toContain("/messaging?platform=tiktok");
      expect(hrefs).not.toContain("/messaging?platform=youtube");
      expect(hrefs).not.toContain("/comments?platform=threads");
      expect(hrefs).not.toContain("/comments?platform=tiktok");
      expect(hrefs).not.toContain("/comments?platform=whatsapp");
      expect(hrefs).not.toContain("/automation/agents?platform=tiktok");
      expect(hrefs).not.toContain("/analytics");

      if (platform === "youtube") {
        expect(hrefs).toContain("/platforms/youtube/agent?surface=comments");
      }
      if (platform === "whatsapp") {
        expect(hrefs.some((h) => h.startsWith("/analytics"))).toBe(false);
      }

      // With all flags off, none of the flag-gated shared links are emitted
      expect(getPlatformSharedLinks(platform, DEFAULT_FLAGS)).toEqual([]);
    }

    // YouTube comments link requires BOTH commentManager AND youtubeComments
    expect(
      getPlatformSharedLinks("youtube", { ...DEFAULT_FLAGS, commentManager: true, youtubeComments: false }).map((l) => l.to),
    ).not.toContain("/platforms/youtube/comments");
    expect(
      getPlatformSharedLinks("youtube", { ...DEFAULT_FLAGS, commentManager: false, youtubeComments: true }).map((l) => l.to),
    ).not.toContain("/platforms/youtube/comments");
    expect(
      getPlatformSharedLinks("youtube", { ...DEFAULT_FLAGS, commentManager: true, youtubeComments: true }).map((l) => l.to),
    ).toContain("/platforms/youtube/comments");
  });

  it("computes counts strictly scoped to the selected brand accounts", () => {
    const brandOneStats = computePlatformOverviewStats(
      "facebook",
      [mockState.accounts[0]],
      mockState.posts as never,
      2,
    );
    expect(brandOneStats).toEqual({
      connectedCount: 1,
      attentionCount: 0,
      publishedCount: 1,
      scheduledCount: 0,
      failedCount: 0,
    });

    const brandTwoStats = computePlatformOverviewStats(
      "facebook",
      [mockState.accounts[1]],
      mockState.posts as never,
      2,
    );
    expect(brandTwoStats).toEqual({
      connectedCount: 1,
      attentionCount: 1,
      publishedCount: 0,
      scheduledCount: 1,
      failedCount: 0,
    });
  });

  it("counts published posts once per post, handles cross-brand scheduled posts, and omits ambiguous/disconnected unattributed results", () => {
    const brandOneAccA = { ...mockState.accounts[0], id: "acc-fb-1a" };
    const brandOneAccB = { ...mockState.accounts[0], id: "acc-fb-1b" };
    const posts = [
      {
        status: "completed",
        platforms: ["facebook"],
        metadata: { selected_account_ids: ["acc-fb-1a", "acc-fb-1b"] },
        platformResults: [
          { platform: "facebook", social_account_id: "acc-fb-1a", status: "success" },
          { platform: "facebook", social_account_id: "acc-fb-1b", status: "success" },
        ],
      },
      {
        status: "completed",
        platforms: ["facebook"],
        metadata: { selected_account_ids: ["acc-fb-1a", "acc-fb-2"] },
        platformResults: [
          { platform: "facebook", social_account_id: null, status: "success" },
        ],
      },
      {
        status: "completed",
        platforms: ["facebook"],
        metadata: { selected_account_ids: ["acc-fb-1a", "acc-fb-disconnected"] },
        platformResults: [
          { platform: "facebook", social_account_id: null, status: "success" },
        ],
      },
      {
        status: "scheduled",
        scheduled_at: "2099-07-01T00:00:00Z",
        platforms: ["facebook"],
        metadata: { selected_account_ids: ["acc-fb-1a", "acc-fb-2"] },
        platformResults: [],
      },
    ];

    const stats = computePlatformOverviewStats(
      "facebook",
      [brandOneAccA, brandOneAccB],
      posts as never,
      2,
      Date.now(),
      new Set(["acc-fb-2"]),
      new Set(["acc-fb-1a", "acc-fb-1b", "acc-fb-2"]),
    );
    expect(stats.publishedCount).toBe(1);
    expect(stats.scheduledCount).toBe(1);
  });

  it("attaches null-profile accounts ONLY to the default brand and returns empty while unresolved", () => {
    const nullAccount = { ...mockState.accounts[0], id: "acc-null", platform_username: "Unassigned FB", social_profile_id: null };
    const items = [...mockState.accounts, nullAccount];

    expect(scopeAccountsByBrand(items, "prof-1", false, "prof-1")).toEqual([]);
    // Attached to default brand (prof-1)
    expect(scopeAccountsByBrand(items, "prof-1", true, "prof-1").map((a) => a.id)).toEqual([
      "acc-fb-1",
      "acc-null",
    ]);
    // NOT attached to non-default brand (prof-2)
    expect(scopeAccountsByBrand(items, "prof-2", true, "prof-1").map((a) => a.id)).toEqual([
      "acc-fb-2",
    ]);
    // Empty profile list (activeProfileId === null) still allows onboarding unassigned accounts
    // WITHOUT leaking accounts already assigned to another brand.
    expect(scopeAccountsByBrand(items, null, true, null).map((a) => a.id)).toEqual(["acc-null"]);
  });
});

describe("PlatformOverviewPage", () => {
  beforeEach(() => {
    localStorage.clear();
    useBrandProfileStore.setState({ byUser: {} });
    mockState.flags = allFlagsEnabled();
    mockState.flagsLoading = false;
    mockState.profilesLoading = false;
    mockState.profilesError = false;
    mockState.accountsError = false;
    mockState.postsLoading = false;
    mockState.postsError = false;
    mockState.refetchProfiles.mockReset();
    mockState.refetchAccounts.mockReset();
    mockState.handleConnectPlatform.mockReset();
    mockState.handleReconnectPlatform.mockReset();
  });

  it("shows loading/error states cleanly for profile or account failures without exposing accounts", async () => {
    mockState.profilesLoading = true;
    const { rerender } = renderPlatform("facebook");

    expect(screen.getByRole("status")).toHaveTextContent("Loading brand accounts...");
    expect(screen.queryByText("Brand One FB")).not.toBeInTheDocument();
    expect(screen.queryByText("Brand Two FB")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();

    mockState.profilesLoading = false;
    mockState.profilesError = true;
    rerender(<PlatformOverviewPage />);

    expect(screen.getByRole("alert")).toHaveTextContent("Could not load brand accounts. Please retry.");
    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mockState.refetchProfiles).toHaveBeenCalledTimes(1);

    mockState.profilesError = false;
    mockState.accountsError = true;
    rerender(<PlatformOverviewPage />);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load brand accounts. Please retry.");
    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mockState.refetchAccounts).toHaveBeenCalledTimes(1);
  });

  it("shows loading/unavailable state on post stat cards and hides automation handler when its platform flag is off", () => {
    mockState.postsLoading = true;
    mockState.accounts = [
      ...mockState.accounts,
      { ...mockState.accounts[0], id: "acc-yt-1", platform: "youtube", platform_username: "YT Channel", social_profile_id: "prof-1" },
    ];
    mockState.flags = { ...allFlagsEnabled(), youtubeComments: false };

    const { rerender } = renderPlatform("youtube");
    expect(screen.getAllByText("Loading post stats...").length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByTestId("automation-handler-card")).not.toBeInTheDocument();

    mockState.postsLoading = false;
    mockState.postsError = true;
    rerender(<PlatformOverviewPage />);
    expect(screen.getAllByText("Post stats unavailable").length).toBeGreaterThanOrEqual(2);
    mockState.accounts = mockState.accounts.slice(0, 2);
  });

  it("attaches a null-profile account only to the default brand in overview list and handler picker", () => {
    const initialAccounts = mockState.accounts;
    const nullFb = {
      ...initialAccounts[0],
      id: "acc-null-fb",
      platform_username: "Legacy Unassigned FB",
      social_profile_id: null,
    };
    mockState.accounts = [...initialAccounts, nullFb];
    try {
      const { rerender } = renderPlatform("facebook");
      expect(screen.getAllByText("Brand One FB").length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText("Legacy Unassigned FB")).toBeInTheDocument();
      // Handler picker also exposes accounts for default brand (including the unassigned one)
      expect(screen.getByRole("combobox")).toBeInTheDocument();

      // Switch to non-default brand prof-2: unassigned account must NOT appear
      useBrandProfileStore.getState().setSelectedProfileId("user-1", "prof-2");
      rerender(<PlatformOverviewPage />);
      expect(screen.getByText("Brand Two FB")).toBeInTheDocument();
      expect(screen.queryByText("Legacy Unassigned FB")).not.toBeInTheDocument();
    } finally {
      mockState.accounts = initialAccounts;
    }
  });

  it("scopes rendered accounts, stats, handler card, and reconnect action to the selected brand", async () => {
    const { rerender } = renderPlatform("facebook");

    expect(screen.getByRole("heading", { name: "Facebook" })).toBeInTheDocument();
    expect(screen.getByText("Brand One FB")).toBeInTheDocument();
    expect(screen.queryByText("Brand Two FB")).not.toBeInTheDocument();
    expect(screen.getByTestId("automation-handler-card")).toHaveTextContent("facebook:acc-fb-1:both");

    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(mockState.handleConnectPlatform).toHaveBeenCalledWith("prof-1", "facebook");

    // Switch brand to Brand Two
    useBrandProfileStore.getState().setSelectedProfileId("user-1", "prof-2");
    rerender(<PlatformOverviewPage />);

    expect(screen.getByText("Brand Two FB")).toBeInTheDocument();
    expect(screen.queryByText("Brand One FB")).not.toBeInTheDocument();
    expect(screen.getByText("Reconnect required")).toBeInTheDocument();
    expect(screen.getByTestId("automation-handler-card")).toHaveTextContent("facebook:acc-fb-2:both");

    await userEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(mockState.handleReconnectPlatform).toHaveBeenCalledWith("prof-2", "facebook", "acc-fb-2");
  });

  it.each<{ platform: RailPlatform; expectedLinks: string[]; forbiddenPrefixes: string[] }>([
    {
      platform: "facebook",
      expectedLinks: ["/messaging/facebook", "/platforms/facebook/comments", "/platforms/facebook/agent", "/analytics/facebook"],
      forbiddenPrefixes: [],
    },
    {
      platform: "instagram",
      expectedLinks: ["/messaging/instagram", "/platforms/instagram/comments", "/platforms/instagram/agent", "/analytics/instagram"],
      forbiddenPrefixes: [],
    },
    {
      platform: "threads",
      expectedLinks: ["/messaging/thread", "/platforms/threads/agent", "/analytics/threads"],
      forbiddenPrefixes: ["/messaging?platform=threads", "/comments", "/platforms/threads/comments"],
    },
    {
      platform: "tiktok",
      expectedLinks: ["/analytics/tiktok"],
      forbiddenPrefixes: ["/messaging", "/comments", "/automation/agents", "/platforms/tiktok/comments", "/platforms/tiktok/agent"],
    },
    {
      platform: "youtube",
      expectedLinks: ["/platforms/youtube/comments", "/platforms/youtube/agent?surface=comments", "/analytics/youtube", "/youtube", "/youtube/benchmark"],
      forbiddenPrefixes: ["/messaging"],
    },
    {
      platform: "whatsapp",
      expectedLinks: ["/messaging/whatsapp/conversations", "/platforms/whatsapp/agent", "/messaging/whatsapp", "/whatsapp-shop"],
      forbiddenPrefixes: ["/comments", "/analytics", "/platforms/whatsapp/comments"],
    },
  ])("renders only supported shared links on /platforms/$platform", ({ platform, expectedLinks, forbiddenPrefixes }) => {
    renderPlatform(platform);
    const renderedHrefs = screen.getAllByRole("link").map((link) => link.getAttribute("href") ?? "");

    for (const expected of expectedLinks) {
      expect(renderedHrefs).toContain(expected);
    }
    for (const forbidden of forbiddenPrefixes) {
      expect(renderedHrefs.some((href) => href.startsWith(forbidden))).toBe(false);
    }
  });

  it("renders NotFound for an unknown platform slug", () => {
    renderPlatform("myspace");
    expect(screen.queryByRole("button", { name: "Connect" })).not.toBeInTheDocument();
  });

  it("disables WhatsApp Connect and Reconnect while feature flags are loading instead of linking to /profiles", () => {
    const initialAccounts = mockState.accounts;
    mockState.accounts = [
      ...initialAccounts,
      {
        ...initialAccounts[0],
        id: "acc-wa-1",
        platform: "whatsapp",
        platform_username: "Main WA",
        social_profile_id: "prof-1",
      },
    ];
    mockState.flags = { ...allFlagsEnabled(), msgWhatsapp: true };
    mockState.flagsLoading = true;
    try {
      const { rerender } = renderPlatform("whatsapp");
      for (const btn of screen.getAllByRole("button", { name: /Connect/i })) {
        expect(btn).toBeDisabled();
      }
      expect(screen.getByRole("button", { name: /Reconnect/i })).toBeDisabled();
      expect(screen.queryByRole("link", { name: /Reconnect/i })).not.toBeInTheDocument();

      mockState.flagsLoading = false;
      rerender(<PlatformOverviewPage />);

      expect(screen.getByRole("link", { name: /Reconnect/i })).toHaveAttribute(
        "href",
        "/messaging/whatsapp/setup?account=acc-wa-1",
      );
      expect(screen.getAllByRole("link", { name: /Connect/i }).some(
        (link) => link.getAttribute("href") === "/messaging/whatsapp/setup",
      )).toBe(true);
    } finally {
      mockState.accounts = initialAccounts;
    }
  });

  it("keeps Health and Settings overview shortcuts at or above the 44px touch target", () => {
    renderPlatform("facebook");
    const healthLink = screen.getByRole("link", { name: "Health" });
    const settingsLink = screen.getByRole("link", { name: "Settings" });
    expect(healthLink.className).toContain("min-h-[44px]");
    expect(settingsLink.className).toContain("min-h-[44px]");
  });

  it("stores brand selections per user key without overwriting another user's saved brand", () => {
    useBrandProfileStore.getState().setSelectedProfileId("user-1", "prof-1");
    useBrandProfileStore.getState().setSelectedProfileId("user-2", "prof-2");
    expect(localStorage.getItem("postora.selectedBrandProfile.user-1")).toBe("prof-1");
    expect(localStorage.getItem("postora.selectedBrandProfile.user-2")).toBe("prof-2");

    useBrandProfileStore.getState().setSelectedProfileId("user-1", "prof-1b");
    expect(localStorage.getItem("postora.selectedBrandProfile.user-1")).toBe("prof-1b");
    expect(localStorage.getItem("postora.selectedBrandProfile.user-2")).toBe("prof-2");
  });

  it("sets isResolving on joining callers and sibling hook instances while shared default profile creation is pending", async () => {
    let resolveMutation!: (id: string) => void;
    mockState.ensureDefaultProfile.mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolveMutation = resolve; }),
    );

    function TwoCallers() {
      const first = useEnsureBrandProfileId(null, true);
      const second = useEnsureBrandProfileId(null, true);
      return (
        <div>
          <button type="button" onClick={() => { void first.resolveProfileId(); }}>Start first</button>
          <button type="button" onClick={() => { void second.resolveProfileId(); }}>Join second</button>
          <span data-testid="first-state">{String(first.isResolving)}</span>
          <span data-testid="second-state">{String(second.isResolving)}</span>
        </div>
      );
    }

    render(<TwoCallers />);
    expect(screen.getByTestId("first-state")).toHaveTextContent("false");
    expect(screen.getByTestId("second-state")).toHaveTextContent("false");

    await act(async () => {
      screen.getByRole("button", { name: "Start first" }).click();
    });
    expect(screen.getByTestId("first-state")).toHaveTextContent("true");
    expect(screen.getByTestId("second-state")).toHaveTextContent("true");

    await act(async () => {
      screen.getByRole("button", { name: "Join second" }).click();
    });
    expect(mockState.ensureDefaultProfile).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("second-state")).toHaveTextContent("true");

    await act(async () => {
      resolveMutation("prof-created");
    });
    expect(screen.getByTestId("first-state")).toHaveTextContent("false");
    expect(screen.getByTestId("second-state")).toHaveTextContent("false");
    mockState.ensureDefaultProfile.mockResolvedValue("prof-1");
  });

  it("isolates in-flight profile creation and pending state when the authenticated user changes", async () => {
    let resolveUserOne!: (id: string) => void;
    let resolveUserTwo!: (id: string) => void;
    mockState.ensureDefaultProfile
      .mockImplementationOnce(() => new Promise<string>((resolve) => { resolveUserOne = resolve; }))
      .mockImplementationOnce(() => new Promise<string>((resolve) => { resolveUserTwo = resolve; }));

    let userOneResult: string | null | undefined;
    function ProfileCaller() {
      const { resolveProfileId, isResolving } = useEnsureBrandProfileId(null, true);
      return (
        <div>
          <button type="button" onClick={() => { void resolveProfileId().then((id) => { userOneResult = id; }); }}>
            Resolve
          </button>
          <span data-testid="resolving-state">{String(isResolving)}</span>
        </div>
      );
    }

    const { rerender } = render(<ProfileCaller />);
    await act(async () => {
      screen.getByRole("button", { name: "Resolve" }).click();
    });
    expect(screen.getByTestId("resolving-state")).toHaveTextContent("true");

    // Switch authenticated user while user-1's mutation is still pending
    mockState.userId = "user-2";
    rerender(<ProfileCaller />);
    expect(screen.getByTestId("resolving-state")).toHaveTextContent("false");

    await act(async () => {
      screen.getByRole("button", { name: "Resolve" }).click();
    });
    expect(screen.getByTestId("resolving-state")).toHaveTextContent("true");

    // Completing user-1's stale request must NOT clear user-2's pending state or return user-1's ID
    await act(async () => {
      resolveUserOne("prof-user-1");
    });
    expect(userOneResult).toBeNull();
    expect(screen.getByTestId("resolving-state")).toHaveTextContent("true");

    await act(async () => {
      resolveUserTwo("prof-user-2");
    });
    expect(screen.getByTestId("resolving-state")).toHaveTextContent("false");
    mockState.userId = "user-1";
    mockState.ensureDefaultProfile.mockResolvedValue("prof-1");
  });

  it("refreshes time-based scheduled post counts without data changes when the clock advances", () => {
    vi.useFakeTimers();
    const baseNow = new Date("2026-06-01T10:00:00Z");
    vi.setSystemTime(baseNow);
    const initialPosts = mockState.posts;
    mockState.posts = [
      {
        id: "post-soon",
        user_id: "user-1",
        caption: "About to pass",
        platforms: ["facebook"],
        media_file_ids: null,
        status: "scheduled",
        scheduled_at: "2026-06-01T10:00:30Z",
        posted_at: null,
        created_at: "2026-06-01T09:00:00Z",
        metadata: { selected_account_ids: ["acc-fb-1"] },
        platformResults: [],
      },
    ];
    try {
      renderPlatform("facebook");
      const scheduledHeader = screen.getByText("Scheduled Posts").parentElement!;
      expect(within(scheduledHeader).getByRole("heading")).toHaveTextContent("1");

      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(within(scheduledHeader).getByRole("heading")).toHaveTextContent("0");
    } finally {
      mockState.posts = initialPosts;
      vi.useRealTimers();
    }
  });
});
