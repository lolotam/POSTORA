import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import PlatformOverviewPage from "@/pages/platforms/PlatformOverviewPage";
import { scopeAccountsByBrand } from "@/hooks/useBrandProfile";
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
  flags: null as FeatureFlags | null,
  profilesLoading: false,
  profilesError: false,
  refetchProfiles: vi.fn(),
  handleConnectPlatform: vi.fn(),
  handleReconnectPlatform: vi.fn(),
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
  useAuth: () => ({ user: { id: "user-1" } }),
}));

vi.mock("@/hooks/useFeatureFlags", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useFeatureFlags")>();
  return {
    ...actual,
    useFeatureFlags: () => ({ flags: mockState.flags ?? actual.DEFAULT_FLAGS, isLoading: false }),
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
  useEnsureDefaultProfile: () => ({ mutateAsync: vi.fn().mockResolvedValue("prof-1") }),
}));

vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({ data: mockState.accounts, isLoading: false, refetch: vi.fn() }),
}));

vi.mock("@/hooks/usePosts", () => ({
  usePostsWithResults: () => ({ data: mockState.posts, isLoading: false }),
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
        expect(hrefs).toContain("/automation/agents?platform=youtube&surface=comments");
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
    ).not.toContain("/comments?platform=youtube");
    expect(
      getPlatformSharedLinks("youtube", { ...DEFAULT_FLAGS, commentManager: false, youtubeComments: true }).map((l) => l.to),
    ).not.toContain("/comments?platform=youtube");
    expect(
      getPlatformSharedLinks("youtube", { ...DEFAULT_FLAGS, commentManager: true, youtubeComments: true }).map((l) => l.to),
    ).toContain("/comments?platform=youtube");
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

  it("counts published posts once per post and omits ambiguous cross-brand unattributed results", () => {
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
    ];

    const stats = computePlatformOverviewStats(
      "facebook",
      [brandOneAccA, brandOneAccB],
      posts as never,
      2,
      Date.now(),
      new Set(["acc-fb-2"]),
    );
    expect(stats.publishedCount).toBe(1);
  });

  it("keeps null-profile accounts with the selected brand and returns empty while unresolved", () => {
    const nullAccount = { ...mockState.accounts[0], id: "acc-null", social_profile_id: null };
    const items = [...mockState.accounts, nullAccount];

    expect(scopeAccountsByBrand(items, "prof-1", false)).toEqual([]);
    expect(scopeAccountsByBrand(items, "prof-1", true).map((a) => a.id)).toEqual([
      "acc-fb-1",
      "acc-null",
    ]);
  });
});

describe("PlatformOverviewPage", () => {
  beforeEach(() => {
    localStorage.clear();
    useBrandProfileStore.setState({ byUser: {} });
    mockState.flags = allFlagsEnabled();
    mockState.profilesLoading = false;
    mockState.profilesError = false;
    mockState.refetchProfiles.mockReset();
    mockState.handleConnectPlatform.mockReset();
    mockState.handleReconnectPlatform.mockReset();
  });

  it("shows loading/error states cleanly without exposing accounts before profiles resolve", async () => {
    mockState.profilesLoading = true;
    const { rerender } = renderPlatform("facebook");

    expect(screen.getByRole("status")).toHaveTextContent("Loading brand accounts...");
    expect(screen.queryByText("Brand One FB")).not.toBeInTheDocument();
    expect(screen.queryByText("Brand Two FB")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();

    mockState.profilesLoading = false;
    mockState.profilesError = true;
    rerender(<PlatformOverviewPage />);

    expect(screen.getByRole("alert")).toHaveTextContent("Could not load brand profiles. Please retry.");
    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mockState.refetchProfiles).toHaveBeenCalledTimes(1);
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
      expectedLinks: ["/messaging?platform=facebook", "/comments?platform=facebook", "/automation/agents?platform=facebook", "/analytics/facebook"],
      forbiddenPrefixes: [],
    },
    {
      platform: "instagram",
      expectedLinks: ["/messaging?platform=instagram", "/comments?platform=instagram", "/automation/agents?platform=instagram", "/analytics/instagram"],
      forbiddenPrefixes: [],
    },
    {
      platform: "threads",
      expectedLinks: ["/messaging/thread", "/automation/agents?platform=threads", "/analytics/threads"],
      forbiddenPrefixes: ["/messaging?platform=threads", "/comments"],
    },
    {
      platform: "tiktok",
      expectedLinks: ["/analytics/tiktok"],
      forbiddenPrefixes: ["/messaging", "/comments", "/automation/agents"],
    },
    {
      platform: "youtube",
      expectedLinks: ["/comments?platform=youtube", "/automation/agents?platform=youtube&surface=comments", "/analytics/youtube", "/youtube", "/youtube/benchmark"],
      forbiddenPrefixes: ["/messaging"],
    },
    {
      platform: "whatsapp",
      expectedLinks: ["/messaging?platform=whatsapp", "/automation/agents?platform=whatsapp", "/messaging/whatsapp", "/whatsapp-shop"],
      forbiddenPrefixes: ["/comments", "/analytics"],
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
});
