import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import InstagramAnalytics from "../InstagramAnalytics";

/**
 * WHY THIS SUITE EXISTS
 *
 *   On `?tab=analyze` the owner who is connected with a DIRECT Instagram
 *   login was told to "Reconnect Instagram". A direct reconnect produces
 *   the same direct connection, so the page kept asking for the same thing
 *   and the owner was stuck in a loop.
 *
 *   The official Meta competitor data reads through `business_discovery`,
 *   which needs a Facebook Page link. The next step therefore starts the
 *   FACEBOOK PAGE flow and comes back to this tab, instead of routing the
 *   owner into another direct login.
 *
 *   Coming back is only half of it. The provider hands the choice over with
 *   a selection id, and this tab has to show the picker for that choice.
 *   A tab that does not render the picker leaves the owner waiting for a
 *   dialog that never appears.
 */

const handleFacebookConnect = vi.fn();
const handleInstagramConnect = vi.fn();
const handleSelectPage = vi.fn();
const handleSelectStandaloneInstagram = vi.fn();
const clearPageSelection = vi.fn();
const handleSelectIgAccount = vi.fn();
const clearIgSelection = vi.fn();

/**
 * The selection the provider handed over on the way back to this tab.
 *
 * The state is mutable so a test can say that the OAuth flow came back with
 * a choice to make.
 */
const oauthState = vi.hoisted(() => ({
  pageSelectionData: null as null | {
    pages: Array<{ id: string; name: string; selection_key?: string }>;
    standaloneInstagram: Array<{ id: string; username: string }>;
    committedSelectionKeys?: string[];
  },
  igSelectionData: null as null | {
    accounts: Array<{ id: string; username: string }>;
    committedSelectionKeys?: string[];
  },
  selectingPage: null as string | null,
  selectingIg: null as string | null,
  connectedIgIds: [] as string[],
}));

vi.mock("@/components/layout/DashboardLayout", () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

/**
 * The fixture session value.
 *
 * It is NOT a credential. The mocked hook never sends it anywhere and the
 * suite never asserts it. It is held in a named constant so that no
 * credential-shaped key is ever paired with a string literal.
 */
const { FIXTURE_VALUE } = vi.hoisted(() => ({
  FIXTURE_VALUE: "fixture",
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    user: { id: "test-user-id" },
    session: { access_token: FIXTURE_VALUE, user: { id: "test-user-id" } },
  }),
}));

vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({
    data: [
      {
        id: "acc-1",
        platform: "instagram",
        platform_username: "flexitolkw",
        is_active: true,
        needs_reauth: false,
        social_profile_id: "profile-1",
        ig_auth_type: "business_login",
      },
    ],
    isLoading: false,
  }),
}));

vi.mock("@/hooks/useBrandProfile", () => ({
  useBrandProfile: () => ({
    activeProfileId: "profile-1",
    profiles: [{ id: "profile-1", name: "default" }],
  }),
  useBrandScopedAccounts: () => ({ accounts: [], isLoading: false }),
  useEnsureBrandProfileId: () => "profile-1",
}));

vi.mock("@/hooks/useProfileOAuth", () => ({
  useProfileOAuth: () => ({
    handleFacebookConnect,
    handleInstagramConnect,
    handleSelectPage,
    handleSelectStandaloneInstagram,
    clearPageSelection,
    handleSelectIgAccount,
    clearIgSelection,
    pageSelectionData: oauthState.pageSelectionData,
    selectingPage: oauthState.selectingPage,
    igSelectionData: oauthState.igSelectionData,
    selectingIg: oauthState.selectingIg,
    connectedIgIds: oauthState.connectedIgIds,
  }),
}));

vi.mock("@/features/instagram-insights", () => ({
  InstagramPerformanceScreen: () => <div data-testid="instagram-performance-screen">Performance Screen Mock</div>,
}));

vi.mock("@/hooks/useBrandScrape", () => ({
  useBrandScrape: () => ({
    profile: null,
    profileSource: "unknown",
    posts: [],
    totalPosts: 0,
    hasMore: false,
    isLoading: false,
    isLoadingMore: false,
    error: null,
    loadMoreError: null,
    warning: "Connect your Instagram through a Facebook Page to enable official competitor data.",
    reconnectRequired: false,
    pageLinkRequired: true,
    refusalCode: "IG_PAGE_LINK_REQUIRED",
    search: vi.fn(),
    loadMore: vi.fn(),
    loadFromSession: vi.fn(),
  }),
}));

function renderAnalyzeTab() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries");
  const view = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/analytics/instagram?tab=analyze"]}>
        <InstagramAnalytics />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, queryClient, invalidateQueries };
}

describe("InstagramAnalytics competitor next step", () => {
  beforeEach(() => {
    handleFacebookConnect.mockReset();
    handleInstagramConnect.mockReset();
    handleSelectPage.mockReset();
    handleSelectStandaloneInstagram.mockReset();
    clearPageSelection.mockReset();
    handleSelectIgAccount.mockReset();
    clearIgSelection.mockReset();
    oauthState.pageSelectionData = null;
    oauthState.igSelectionData = null;
    oauthState.selectingPage = null;
    oauthState.selectingIg = null;
    oauthState.connectedIgIds = [];
  });

  it("offers the Facebook Page link and names the direct login state", () => {
    renderAnalyzeTab();

    expect(
      screen.getByText(/connected with Direct Login/i),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Connect via Facebook Page/i }),
    ).toBeInTheDocument();
  });

  it("starts the Facebook Page flow and comes back to the analyze tab", () => {
    renderAnalyzeTab();

    fireEvent.click(screen.getByRole("button", { name: /Connect via Facebook Page/i }));

    expect(handleFacebookConnect).toHaveBeenCalledTimes(1);
    expect(handleFacebookConnect).toHaveBeenCalledWith("instagram", "profile-1", {
      returnTo: expect.stringContaining("/analytics/instagram?tab=analyze"),
    });
    // The direct login flow is never started from this tab.
    expect(handleInstagramConnect).not.toHaveBeenCalled();
  });

  it("shows the Page picker the OAuth flow came back with", async () => {
    oauthState.pageSelectionData = {
      pages: [{ id: "page-1", name: "Flexitol Studio", selection_key: "key-1" }],
      standaloneInstagram: [],
      committedSelectionKeys: [],
    };

    renderAnalyzeTab();

    expect(
      await screen.findByText(/Configure Your Channel/i),
    ).toBeInTheDocument();
    expect(screen.getByText("Flexitol Studio")).toBeInTheDocument();
  });

  it("completes the Page selection and asks the search again", async () => {
    oauthState.pageSelectionData = {
      pages: [{ id: "page-1", name: "Flexitol Studio", selection_key: "key-1" }],
      standaloneInstagram: [],
      committedSelectionKeys: [],
    };

    const { invalidateQueries } = renderAnalyzeTab();

    const page = await screen.findByText("Flexitol Studio");
    fireEvent.click(page);

    await waitFor(() => {
      expect(handleSelectPage).toHaveBeenCalledTimes(1);
    });
    expect(handleSelectPage).toHaveBeenCalledWith("page-1", "key-1");
    // The refusal of the search was the state BEFORE the link. The search
    // has to be asked again instead of showing the cached refusal.
    await waitFor(() => {
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["brand-scrape"] });
    });
  });

  it("completes a standalone Instagram selection and asks the search again", async () => {
    oauthState.pageSelectionData = {
      pages: [],
      standaloneInstagram: [{ id: "ig-1", username: "flexitol" }],
      committedSelectionKeys: [],
    };

    const { invalidateQueries } = renderAnalyzeTab();

    const account = await screen.findByText("@flexitol");
    fireEvent.click(account);

    await waitFor(() => {
      expect(handleSelectStandaloneInstagram).toHaveBeenCalledTimes(1);
    });
    expect(handleSelectStandaloneInstagram).toHaveBeenCalledWith(
      expect.objectContaining({ id: "ig-1" }),
    );
    await waitFor(() => {
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["brand-scrape"] });
    });
  });
});
