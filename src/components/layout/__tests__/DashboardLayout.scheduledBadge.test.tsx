import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { supabase } from "@/integrations/supabase/client";
import { DEFAULT_FLAGS, type FeatureFlags } from "@/hooks/useFeatureFlags";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { allFlagsEnabled } from "@/components/layout/__tests__/featureFlagFixtures";

const queryMode = vi.hoisted(() => ({ error: false, count: 0 }));
const viewerState = vi.hoisted(() => ({
  flags: null as FeatureFlags | null,
  flagsLoading: false,
  isAdmin: false,
  accounts: [] as Array<{ id: string; user_id: string; platform: string; platform_user_id: string; social_profile_id: string; is_active: boolean }>,
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => (typeof fallback === "string" ? fallback : key),
  }),
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    user: { id: "user-1" },
    profile: { full_name: "Ada", email: "ada@example.com" },
    signOut: vi.fn(),
  }),
}));

vi.mock("@/hooks/useUserRole", () => ({
  useUserRole: () => ({ isAdmin: viewerState.isAdmin }),
}));

vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => ({ planName: "Free", isPro: false, isBusiness: false, isFree: true }),
}));

vi.mock("@/contexts/PublishingContext", () => ({
  usePublishing: () => ({ publishingPosts: [], isPublishing: false }),
}));

vi.mock("@/hooks/useSocialProfiles", () => ({
  useSocialProfiles: () => ({
    data: [{ id: "prof-1", user_id: "user-1", name: "Main Brand", share_token: null, is_public: false, created_at: "", updated_at: "" }],
    isLoading: false,
  }),
}));

vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({
    data: viewerState.accounts,
    isLoading: false,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/hooks/useFeatureFlags", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useFeatureFlags")>();
  return {
    ...actual,
    useFeatureFlags: () => ({
      flags: viewerState.flags ?? actual.DEFAULT_FLAGS,
      isLoading: viewerState.flagsLoading,
      broadcastRefresh: vi.fn(),
    }),
  };
});

vi.mock("@/components/PublishingStatusWidget", () => ({ PublishingStatusWidget: () => null }));
vi.mock("@/components/CreditBalanceIndicator", () => ({ CreditBalanceIndicator: () => null }));
vi.mock("@/components/NotificationBell", () => ({ NotificationBell: () => null }));
vi.mock("@/components/ThemeToggle", () => ({ ThemeToggle: () => null }));
vi.mock("@/components/LanguageToggle", () => ({ LanguageToggle: () => null }));
vi.mock("@/components/Logo", () => ({ Logo: () => null }));

vi.mock("@/integrations/supabase/client", () => ({ supabase: { from: vi.fn() } }));

const WARNING = "Couldn't load the scheduled count";

function countBuilder() {
  const builder = {
    select: () => builder,
    eq: () => builder,
    in: () => builder,
    gt: () => builder,
    then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => {
      const outcome = queryMode.error
        ? { count: null, error: { message: "timeout" } }
        : { count: queryMode.count, error: null };
      return Promise.resolve(outcome).then(resolve, reject);
    },
  };
  return builder;
}

function renderLayout(initialEntry = "/dashboard") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>{children}</MemoryRouter>
    </QueryClientProvider>
  );
  return { client, ...render(<DashboardLayout><div>page</div></DashboardLayout>, { wrapper }) };
}

function resetViewerDefaults() {
  queryMode.error = false;
  queryMode.count = 0;
  viewerState.flags = { ...DEFAULT_FLAGS };
  viewerState.flagsLoading = false;
  viewerState.isAdmin = false;
  viewerState.accounts = [];
  vi.mocked(supabase.from).mockImplementation(() => countBuilder() as never);
}

describe("scheduled nav count", () => {
  beforeEach(resetViewerDefaults);

  it("shows a warning when the first count load fails, then keeps the last number", async () => {
    queryMode.error = true;
    const { client } = renderLayout();
    expect(await screen.findByRole("img", { name: WARNING })).toBeInTheDocument();

    queryMode.error = false;
    queryMode.count = 2;
    await client.refetchQueries({ queryKey: ["posts"] });
    await waitFor(() => expect(screen.getByText("4")).toBeInTheDocument());
    expect(screen.queryByRole("img", { name: WARNING })).not.toBeInTheDocument();

    queryMode.error = true;
    await client.refetchQueries({ queryKey: ["posts"] });
    await waitFor(() => expect(screen.getByText("4")).toBeInTheDocument());
    expect(screen.queryByRole("img", { name: WARNING })).not.toBeInTheDocument();
  });
});

describe("rail and panel navigation", () => {
  beforeEach(() => {
    resetViewerDefaults();
    queryMode.count = 2;
  });

  it("lists the publishing pages directly under the Publish section heading, with the count beside Scheduled", async () => {
    renderLayout();
    const panelNav = screen.getByRole("navigation", { name: "All" });
    expect(within(panelNav).getByRole("heading", { name: "Publish" })).toBeInTheDocument();
    expect(within(panelNav).getByRole("link", { name: "Create Post" })).toHaveAttribute("href", "/post");
    const scheduled = within(panelNav).getByRole("link", { name: /Scheduled/ });
    await waitFor(() => expect(scheduled).toHaveTextContent("4"));
  });

  it("shows the entries a non-admin sees in All and Setup with default flags", async () => {
    renderLayout();
    const allNav = screen.getByRole("navigation", { name: "All" });

    expect(within(allNav).getByRole("link", { name: "Dashboard" })).toHaveAttribute("href", "/dashboard");
    expect(within(allNav).getByRole("link", { name: "Create Post" })).toHaveAttribute("href", "/post");
    expect(within(allNav).getByRole("link", { name: "Calendar" })).toHaveAttribute("href", "/calendar");
    expect(within(allNav).getByRole("link", { name: /Scheduled/ })).toHaveAttribute("href", "/scheduled");
    expect(within(allNav).getByRole("link", { name: "History" })).toHaveAttribute("href", "/history");
    expect(within(allNav).getByRole("link", { name: "Media Library" })).toHaveAttribute("href", "/media");
    expect(within(allNav).getByRole("link", { name: "Templates" })).toHaveAttribute("href", "/templates");
    expect(within(allNav).getByRole("link", { name: "Analytics Overview" })).toHaveAttribute("href", "/analytics");

    expect(within(allNav).queryByRole("link", { name: "Canvas" })).not.toBeInTheDocument();
    expect(within(allNav).queryByRole("link", { name: "Unified Inboxes" })).not.toBeInTheDocument();
    // Temporary Automation Hub entry stays visible until step 8 replaces it.
    expect(within(allNav).getByRole("link", { name: "Automation Hub" })).toHaveAttribute("href", "/automation");

    // Switch rail to Setup and check Accounts / Account / Developers headings
    await userEvent.click(screen.getByRole("button", { name: "Setup" }));
    const setupNav = screen.getByRole("navigation", { name: "Setup" });
    expect(within(setupNav).getByRole("heading", { name: "Accounts" })).toBeInTheDocument();
    expect(within(setupNav).getByRole("heading", { name: "Account" })).toBeInTheDocument();
    expect(within(setupNav).getByRole("heading", { name: "Developers" })).toBeInTheDocument();
    expect(within(setupNav).getByRole("link", { name: "Connected Accounts" })).toHaveAttribute("href", "/profiles");
    expect(within(setupNav).getByRole("link", { name: "Other Channels" })).toHaveAttribute("href", "/platforms/other");
    expect(within(setupNav).getByRole("link", { name: "Pricing" })).toHaveAttribute("href", "/pricing");

    const docs = within(setupNav).getByRole("link", { name: "Docs" });
    expect(docs).toHaveAttribute("href", "https://postora.cloud/docs");
    expect(docs).toHaveAttribute("target", "_blank");
  });

  // Folded in from issue #564 & round-1 review: seed a connected platform account so
  // platform workspaces always render cleanly, then assert positive controls and the
  // absence of the gated entry unconditionally (zero conditional skips).
  it.each<{
    flag: keyof FeatureFlags;
    label: string;
    path: string;
    workspace: string;
    platform?: string;
    siblingFlag?: keyof FeatureFlags;
    siblingLabel?: string;
    siblingPath?: string;
  }>([
    { flag: "smartScheduling", label: "Smart Schedule", path: "/smart-scheduling", workspace: "All" },
    { flag: "youtubeManagement", label: "YouTube Channel", path: "/youtube", workspace: "YouTube", platform: "youtube", siblingFlag: "analyticsYoutube", siblingLabel: "YouTube Analytics", siblingPath: "/analytics/youtube" },
    { flag: "youtubeBenchmark", label: "YouTube Benchmark", path: "/youtube/benchmark", workspace: "YouTube", platform: "youtube", siblingFlag: "analyticsYoutube", siblingLabel: "YouTube Analytics", siblingPath: "/analytics/youtube" },
    { flag: "analyticsFacebook", label: "Facebook Analytics", path: "/analytics/facebook", workspace: "Facebook", platform: "facebook", siblingFlag: "adManager", siblingLabel: "Ad Manager", siblingPath: "/ad-manager" },
    { flag: "analyticsInstagram", label: "Instagram Analytics", path: "/analytics/instagram", workspace: "Instagram", platform: "instagram" },
    { flag: "analyticsThreads", label: "Threads Analytics", path: "/analytics/threads", workspace: "Threads", platform: "threads", siblingFlag: "msgThreads", siblingLabel: "Threads Mentions", siblingPath: "/messaging/thread" },
    { flag: "analyticsTiktok", label: "TikTok Analytics", path: "/analytics/tiktok", workspace: "TikTok", platform: "tiktok" },
    { flag: "analyticsYoutube", label: "YouTube Analytics", path: "/analytics/youtube", workspace: "YouTube", platform: "youtube", siblingFlag: "youtubeBenchmark", siblingLabel: "YouTube Benchmark", siblingPath: "/youtube/benchmark" },
    { flag: "humanAgent", label: "Human Agent", path: "/human-agent", workspace: "All" },
    { flag: "msgWhatsapp", label: "Unified Inboxes", path: "/messaging", workspace: "All" },
    { flag: "msgFacebook", label: "Unified Inboxes", path: "/messaging", workspace: "All" },
    { flag: "msgInstagram", label: "Unified Inboxes", path: "/messaging", workspace: "All" },
    { flag: "msgThreads", label: "Unified Inboxes", path: "/messaging", workspace: "All" },
    { flag: "commentManager", label: "Comment Manager", path: "/comments", workspace: "All" },
    { flag: "audienceHub", label: "Audience & Contacts", path: "/automation/audience", workspace: "All" },
    { flag: "commentWorkflow", label: "Comment Workflow", path: "/automation/comment-workflow", workspace: "All", siblingFlag: "msgFacebook", siblingLabel: "Agent Setup", siblingPath: "/automation/agents?platform=facebook" },
    { flag: "adManager", label: "Ad Manager", path: "/ad-manager", workspace: "Facebook", platform: "facebook", siblingFlag: "adAnalytics", siblingLabel: "Ad Analytics", siblingPath: "/ad-analytics" },
    { flag: "adAnalytics", label: "Ad Analytics", path: "/ad-analytics", workspace: "Facebook", platform: "facebook", siblingFlag: "adManager", siblingLabel: "Ad Manager", siblingPath: "/ad-manager" },
    { flag: "leadsCrm", label: "Leads CRM", path: "/leads-crm", workspace: "Facebook", platform: "facebook", siblingFlag: "adManager", siblingLabel: "Ad Manager", siblingPath: "/ad-manager" },
    { flag: "whatsappShop", label: "WhatsApp Shop", path: "/whatsapp-shop", workspace: "WhatsApp", platform: "whatsapp", siblingFlag: "msgWhatsapp", siblingLabel: "WhatsApp Business", siblingPath: "/messaging/whatsapp" },
  ])("shows $label ($path) only when $flag is on", async ({ flag, label, path, workspace, platform, siblingFlag, siblingLabel, siblingPath }) => {
    const baseFlags = siblingFlag ? { ...DEFAULT_FLAGS, [siblingFlag]: true } : DEFAULT_FLAGS;
    viewerState.flags = { ...baseFlags, [flag]: false };
    viewerState.accounts = platform
      ? [{ id: `acc-${platform}`, user_id: "user-1", platform, platform_user_id: platform, social_profile_id: "prof-1", is_active: true }]
      : [];
    const { unmount } = renderLayout();

    if (workspace !== "All") {
      await userEvent.click(screen.getByRole("button", { name: workspace }));
      const wsNav = screen.getByRole("navigation", { name: workspace });
      // Positive control: the platform's own overview link renders even when the gated entry is off.
      expect(within(wsNav).getByRole("link", { name: workspace })).toHaveAttribute("href", `/platforms/${platform}`);
      if (siblingLabel && siblingPath) {
        expect(within(wsNav).getByRole("link", { name: siblingLabel })).toHaveAttribute("href", siblingPath);
      }
      expect(within(wsNav).queryByRole("link", { name: label })).not.toBeInTheDocument();
    } else {
      const allNav = screen.getByRole("navigation", { name: "All" });
      expect(within(allNav).getByRole("link", { name: "Dashboard" })).toHaveAttribute("href", "/dashboard");
      if (siblingLabel && siblingPath) {
        expect(within(allNav).getByRole("link", { name: siblingLabel })).toHaveAttribute("href", siblingPath);
      }
      expect(within(allNav).queryByRole("link", { name: label })).not.toBeInTheDocument();
    }
    unmount();

    viewerState.flags = { ...baseFlags, [flag]: true };
    renderLayout();
    if (workspace !== "All") {
      await userEvent.click(screen.getByRole("button", { name: workspace }));
    }
    const navOn = screen.getByRole("navigation", { name: workspace });
    expect(within(navOn).getByRole("link", { name: label })).toHaveAttribute("href", path);
  });

  it("handles Canvas loading, flag state, and admin visibility", () => {
    viewerState.flags = { ...DEFAULT_FLAGS, canvas: true };
    viewerState.flagsLoading = true;
    const { unmount } = renderLayout();
    const loadingNav = screen.getByRole("navigation", { name: "All" });
    expect(within(loadingNav).queryByRole("link", { name: /Canvas/ })).not.toBeInTheDocument();
    unmount();

    viewerState.flagsLoading = false;
    const { unmount: unmountEnabled } = renderLayout();
    const userCanvas = within(screen.getByRole("navigation", { name: "All" })).getByRole("link", { name: "Canvas" });
    expect(userCanvas).toHaveAttribute("href", "/canvas");
    expect(userCanvas).not.toHaveTextContent("Hidden");
    unmountEnabled();

    viewerState.isAdmin = true;
    viewerState.flags = {
      ...allFlagsEnabled(),
      commentWorkflow: false,
      analyticsYoutube: false,
      youtubeBenchmark: false,
    };
    renderLayout();
    const adminCanvas = within(screen.getByRole("navigation", { name: "All" })).getByRole("link", { name: /Canvas/ });
    expect(adminCanvas).toHaveAttribute("href", "/canvas");
    expect(adminCanvas).not.toHaveTextContent("Hidden");
  });

  it("keeps VISIBILITY_FLAG_KEYS hidden for admins when effective flags are off", async () => {
    viewerState.isAdmin = true;
    viewerState.flags = {
      ...allFlagsEnabled(),
      youtubeBenchmark: false,
      analyticsYoutube: false,
      commentWorkflow: false,
    };
    renderLayout();

    const allNav = screen.getByRole("navigation", { name: "All" });
    expect(within(allNav).queryByRole("link", { name: "Comment Workflow" })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "YouTube" }));
    const ytNav = screen.getByRole("navigation", { name: "YouTube" });
    expect(within(ytNav).queryByRole("link", { name: "YouTube Benchmark" })).not.toBeInTheDocument();
    expect(within(ytNav).queryByRole("link", { name: "YouTube Analytics" })).not.toBeInTheDocument();
  });

  it("preserves the avatar dropdown menu items for users and admins until step 10", async () => {
    const expectedUserMenu = [
      { label: "AI Credits", path: "/credits" },
      { label: "Post Analytics", path: "/analytics" },
      { label: "Templates", path: "/templates" },
      { label: "Media Library", path: "/media" },
      { label: "MCP & API", path: "/api-keys" },
      { label: "Health", path: "/connection-health" },
      { label: "Contact Us", path: "/contact" },
      { label: "Settings", path: "/settings" },
      { label: "Logout", path: null },
    ];
    const expectedAdminMenu = [
      { label: "Post Analytics", path: "/analytics" },
      { label: "Templates", path: "/templates" },
      { label: "Media Library", path: "/media" },
      { label: "MCP & API", path: "/api-keys" },
      { label: "Health", path: "/connection-health" },
      { label: "System Logs", path: "/admin/logs" },
      { label: "Contact Us", path: "/contact" },
      { label: "Settings", path: "/settings" },
      { label: "Admin Dashboard", path: "/admin" },
      { label: "Logout", path: null },
    ];

    const readMenu = (menu: HTMLElement) =>
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => ({
          label: item.textContent?.trim() ?? "",
          path: item.getAttribute("href"),
        }));

    viewerState.isAdmin = false;
    const { unmount } = renderLayout();
    await userEvent.click(screen.getByRole("button", { name: "A" }));
    const userMenu = await screen.findByRole("menu");
    expect(readMenu(userMenu)).toEqual(expectedUserMenu);
    unmount();

    viewerState.isAdmin = true;
    renderLayout();
    await userEvent.click(screen.getByRole("button", { name: "A" }));
    const adminMenu = await screen.findByRole("menu");
    expect(readMenu(adminMenu)).toEqual(expectedAdminMenu);
  });
});
