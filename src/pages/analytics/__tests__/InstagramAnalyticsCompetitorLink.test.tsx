import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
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
 */

const handleFacebookConnect = vi.fn();
const handleInstagramConnect = vi.fn();

vi.mock("@/components/layout/DashboardLayout", () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    user: { id: "test-user-id" },
    session: { access_token: "test-token", user: { id: "test-user-id" } },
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
        social_profile_id: "profile-1",
        ig_auth_type: "business_login",
      },
    ],
    isLoading: false,
  }),
}));

vi.mock("@/hooks/useSocialProfiles", () => ({
  useSocialProfiles: () => ({
    data: [{ id: "profile-1", name: "default" }],
    isLoading: false,
  }),
}));

vi.mock("@/hooks/useProfileOAuth", () => ({
  useProfileOAuth: () => ({ handleFacebookConnect, handleInstagramConnect }),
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
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/analytics/instagram?tab=analyze"]}>
        <InstagramAnalytics />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("InstagramAnalytics competitor next step", () => {
  beforeEach(() => {
    handleFacebookConnect.mockReset();
    handleInstagramConnect.mockReset();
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
});
