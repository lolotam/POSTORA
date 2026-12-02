import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import OtherChannels from "@/pages/platforms/OtherChannels";
import { useBrandProfileStore } from "@/stores/brandProfileStore";
import type { SocialAccount } from "@/hooks/useSocialAccounts";

const mockState = vi.hoisted(() => ({
  profilesLoading: false,
  profilesError: false,
  accountsError: false,
  refetchProfiles: vi.fn(),
  refetchAccounts: vi.fn(),
  handleConnectPlatform: vi.fn(),
  handleReconnectPlatform: vi.fn(),
  profiles: [
    { id: "prof-1", user_id: "user-1", name: "Brand One", share_token: null, is_public: false, created_at: "", updated_at: "" },
    { id: "prof-2", user_id: "user-1", name: "Brand Two", share_token: null, is_public: false, created_at: "", updated_at: "" },
  ],
  accounts: [
    {
      id: "acc-pin",
      user_id: "user-1",
      platform: "pinterest",
      platform_user_id: "pin-1",
      platform_username: "Brand One Pins",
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
      id: "acc-bsky",
      user_id: "user-1",
      platform: "bluesky",
      platform_user_id: "bsky-2",
      platform_username: "brand2.bsky.social",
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
  useSocialAccounts: () => ({
    data: mockState.accounts,
    isLoading: false,
    isError: mockState.accountsError,
    refetch: mockState.refetchAccounts,
  }),
}));

vi.mock("@/hooks/useProfileOAuth", () => ({
  useProfileOAuth: () => ({
    connectingPlatform: null,
    blueskyDialogData: null,
    handleConnectPlatform: mockState.handleConnectPlatform,
    handleReconnectPlatform: mockState.handleReconnectPlatform,
    handleBlueskyConnect: vi.fn(),
    handleBlueskyOAuthConnect: vi.fn(),
    clearBlueskyDialog: vi.fn(),
  }),
}));

vi.mock("@/components/profiles/BlueskyConnectDialog", () => ({
  BlueskyConnectDialog: () => null,
}));

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  );
  return render(<OtherChannels />, { wrapper: Wrapper });
}

describe("OtherChannels", () => {
  beforeEach(() => {
    localStorage.clear();
    useBrandProfileStore.setState({ byUser: {} });
    mockState.profilesLoading = false;
    mockState.profilesError = false;
    mockState.accountsError = false;
    mockState.refetchProfiles.mockReset();
    mockState.refetchAccounts.mockReset();
    mockState.handleConnectPlatform.mockReset();
    mockState.handleReconnectPlatform.mockReset();
  });

  it("disables channel connect actions and hides accounts until profiles and accounts resolve", async () => {
    mockState.profilesLoading = true;
    const { rerender } = renderPage();

    expect(screen.getByRole("status")).toHaveTextContent("Loading brand accounts...");
    expect(screen.queryByText("Brand One Pins")).not.toBeInTheDocument();
    expect(screen.queryByText("brand2.bsky.social")).not.toBeInTheDocument();
    for (const btn of screen.getAllByRole("button", { name: "Connect" })) {
      expect(btn).toBeDisabled();
    }

    mockState.profilesLoading = false;
    mockState.profilesError = true;
    rerender(<OtherChannels />);

    expect(screen.getByRole("alert")).toHaveTextContent("Could not load brand accounts. Please retry.");
    for (const btn of screen.getAllByRole("button", { name: "Connect" })) {
      expect(btn).toBeDisabled();
    }
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mockState.refetchProfiles).toHaveBeenCalledTimes(1);

    mockState.profilesError = false;
    mockState.accountsError = true;
    rerender(<OtherChannels />);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load brand accounts. Please retry.");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mockState.refetchAccounts).toHaveBeenCalledTimes(1);
  });

  it("attaches null-profile accounts only to the user default brand on OtherChannels", () => {
    const nullReddit = {
      ...mockState.accounts[0],
      id: "acc-null-reddit",
      platform: "reddit" as const,
      platform_username: "u/unassigned",
      social_profile_id: null,
    };
    mockState.accounts = [...mockState.accounts, nullReddit];

    const { rerender } = renderPage();
    expect(screen.getByText("u/unassigned")).toBeInTheDocument();

    useBrandProfileStore.getState().setSelectedProfileId("user-1", "prof-2");
    rerender(<OtherChannels />);
    expect(screen.queryByText("u/unassigned")).not.toBeInTheDocument();
    mockState.accounts = mockState.accounts.slice(0, 2);
  });

  it("lists Pinterest, LinkedIn, X, Bluesky, and Reddit with connect and create actions scoped to the brand", async () => {
    const { rerender } = renderPage();

    expect(screen.getByRole("heading", { name: "Other Channels" })).toBeInTheDocument();
    for (const label of ["Pinterest", "LinkedIn", "X-Twitter", "Bluesky", "Reddit"]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }

    expect(screen.getByText("Brand One Pins")).toBeInTheDocument();
    expect(screen.queryByText("brand2.bsky.social")).not.toBeInTheDocument();

    const createLinks = screen.getAllByRole("link", { name: /Create/ });
    expect(createLinks.length).toBeGreaterThanOrEqual(6);
    for (const link of createLinks) {
      expect(link).toHaveAttribute("href", "/post");
    }

    const connectButtons = screen.getAllByRole("button", { name: "Connect" });
    expect(connectButtons).toHaveLength(5);
    await userEvent.click(connectButtons[0]);
    expect(mockState.handleConnectPlatform).toHaveBeenCalledWith("prof-1", "pinterest");

    // Switch brand to Brand Two
    useBrandProfileStore.getState().setSelectedProfileId("user-1", "prof-2");
    rerender(<OtherChannels />);

    expect(screen.getByText("brand2.bsky.social")).toBeInTheDocument();
    expect(screen.queryByText("Brand One Pins")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(mockState.handleReconnectPlatform).toHaveBeenCalledWith("prof-2", "bluesky", "acc-bsky");
  });
});
