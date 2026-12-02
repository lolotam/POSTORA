import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

function renderLayout() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>{children}</MemoryRouter>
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

describe("sidebar navigation", () => {
  beforeEach(() => {
    resetViewerDefaults();
    queryMode.count = 2;
  });

  it("lists the publishing pages directly, with the count beside Scheduled", async () => {
    renderLayout();
    expect(screen.getByRole("link", { name: "Create Post" })).toHaveAttribute("href", "/post");
    const scheduled = screen.getByRole("link", { name: /Scheduled/ });
    await waitFor(() => expect(scheduled).toHaveTextContent("4"));
  });

  it("collapsing Publishing hides its pages and keeps the count on the group header", async () => {
    renderLayout();
    const group = screen.getByRole("button", { name: /Publishing/ });
    expect(group).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(group);

    expect(group).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "Create Post" })).not.toBeInTheDocument();
    await waitFor(() => expect(group).toHaveTextContent("4"));
  });
});

// Expected sidebar and account menus captured verbatim from origin/main's DashboardLayout.tsx
// so parity tests catch omitted, extra, moved, or reordered entries independently of navTree.ts.
const EXPECTED_SIDEBAR_ENTRIES: Array<{ label: string; path: string; group: string | null }> = [
  { label: "Dashboard", path: "/dashboard", group: null },
  { label: "Create Post", path: "/post", group: "Publishing" },
  { label: "History", path: "/history", group: "Publishing" },
  { label: "Scheduled", path: "/scheduled", group: "Publishing" },
  { label: "Calendar", path: "/calendar", group: "Publishing" },
  { label: "Smart Schedule", path: "/smart-scheduling", group: "Publishing" },
  { label: "Canvas", path: "/canvas", group: "Publishing" },
  { label: "Connected Accounts", path: "/profiles", group: null },
  { label: "YouTube Channel", path: "/youtube", group: null },
  { label: "YouTube Benchmark", path: "/youtube/benchmark", group: null },
  { label: "Facebook", path: "/analytics/facebook", group: "Analytics" },
  { label: "Instagram", path: "/analytics/instagram", group: "Analytics" },
  { label: "Threads", path: "/analytics/threads", group: "Analytics" },
  { label: "TikTok", path: "/analytics/tiktok", group: "Analytics" },
  { label: "YouTube", path: "/analytics/youtube", group: "Analytics" },
  { label: "Overview", path: "/automation", group: "Automation" },
  { label: "Agent Setup", path: "/automation/agents", group: "Automation" },
  { label: "Human Agent", path: "/human-agent", group: "Automation" },
  { label: "Unified Inboxes", path: "/messaging", group: "Automation" },
  { label: "Comment Manager", path: "/comments", group: "Automation" },
  { label: "Audience & Contacts", path: "/automation/audience", group: "Automation" },
  { label: "Comment Workflow", path: "/automation/comment-workflow", group: "Automation" },
  { label: "Ad Manager", path: "/ad-manager", group: "Ad Manager" },
  { label: "Ad Analytics", path: "/ad-analytics", group: "Ad Manager" },
  { label: "Leads CRM", path: "/leads-crm", group: "Ad Manager" },
  { label: "WhatsApp Shop", path: "/whatsapp-shop", group: "Ad Manager" },
  { label: "Docs", path: "https://postora.cloud/docs", group: null },
  { label: "Pricing", path: "/pricing", group: null },
];

const EXPECTED_USER_MENU: Array<{ label: string; path: string | null }> = [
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

const EXPECTED_ADMIN_MENU: Array<{ label: string; path: string | null }> = [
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

function renderedSidebarEntries(nav: HTMLElement): Array<{ label: string; path: string; group: string | null }> {
  return within(nav)
    .getAllByRole("link")
    .map((link) => {
      const groupButton = link.parentElement?.querySelector(":scope > button");
      return {
        label: link.textContent?.trim() ?? "",
        path: link.getAttribute("href") ?? "",
        group: groupButton?.textContent?.trim() ?? null,
      };
    });
}

function renderedAccountMenuItems(menu: HTMLElement): Array<{ label: string; path: string | null }> {
  return within(menu)
    .getAllByRole("menuitem")
    .map((item) => ({
      label: item.textContent?.trim() ?? "",
      path: item.getAttribute("href"),
    }));
}

function renderedMobileAccountLinks(): Array<{ label: string; path: string | null }> {
  const mobileNav = screen.getAllByRole("navigation", { name: "Main" })[1];
  const accountHeading = within(mobileNav).getByText("Account");
  return within(accountHeading.parentElement!)
    .getAllByRole("link")
    .map((link) => ({
      label: link.textContent?.trim() ?? "",
      path: link.getAttribute("href"),
    }));
}

describe("sidebar and account tree rendering", () => {
  beforeEach(() => {
    resetViewerDefaults();
    queryMode.count = 2;
  });

  it("shows the entries a non-admin sees with the default flags", () => {
    renderLayout();
    const nav = screen.getByRole("navigation", { name: "Main" });

    expect(within(nav).getByRole("link", { name: "Dashboard" })).toHaveAttribute("href", "/dashboard");
    expect(within(nav).getByRole("link", { name: "Connected Accounts" })).toHaveAttribute("href", "/profiles");
    expect(within(nav).getByRole("link", { name: "Pricing" })).toHaveAttribute("href", "/pricing");

    expect(within(nav).getByRole("link", { name: "Create Post" })).toHaveAttribute("href", "/post");
    expect(within(nav).getByRole("link", { name: "History" })).toHaveAttribute("href", "/history");
    expect(within(nav).getByRole("link", { name: /Scheduled/ })).toHaveAttribute("href", "/scheduled");
    expect(within(nav).getByRole("link", { name: "Calendar" })).toHaveAttribute("href", "/calendar");

    const docs = within(nav).getByRole("link", { name: "Docs" });
    expect(docs).toHaveAttribute("href", "https://postora.cloud/docs");
    expect(docs).toHaveAttribute("target", "_blank");

    expect(within(nav).queryByRole("link", { name: "Canvas" })).not.toBeInTheDocument();
    expect(within(nav).queryByRole("link", { name: "Unified Inboxes" })).not.toBeInTheDocument();
    expect(within(nav).queryByRole("button", { name: /Analytics/ })).not.toBeInTheDocument();
    expect(within(nav).queryByRole("button", { name: /Ad Manager/ })).not.toBeInTheDocument();
  });

  it("matches the origin/main sidebar label, route, group, and order when all flags are enabled", () => {
    queryMode.count = 0;
    viewerState.flags = allFlagsEnabled();
    renderLayout();
    const nav = screen.getByRole("navigation", { name: "Main" });

    for (const groupName of ["Analytics", "Automation", "Ad Manager"]) {
      fireEvent.click(within(nav).getByRole("button", { name: new RegExp(groupName) }));
    }

    expect(renderedSidebarEntries(nav)).toEqual(EXPECTED_SIDEBAR_ENTRIES);
    expect(within(nav).getByRole("link", { name: "Docs" })).toHaveAttribute("target", "_blank");

    const svgsByGroup = new Map<string, string[]>();
    for (const link of within(nav).getAllByRole("link")) {
      const groupName = link.parentElement?.querySelector(":scope > button")?.textContent?.trim() ?? "ungrouped";
      const svgMarkup = link.querySelector("svg")?.innerHTML ?? "";
      expect(svgMarkup.length, `Missing SVG for ${link.textContent?.trim()}`).toBeGreaterThan(0);
      const groupSvgs = svgsByGroup.get(groupName) ?? [];
      groupSvgs.push(svgMarkup);
      svgsByGroup.set(groupName, groupSvgs);
    }

    for (const [groupName, svgs] of svgsByGroup) {
      expect(new Set(svgs).size, `Duplicate icon in ${groupName}`).toBe(svgs.length);
    }
  });

  it("shows optional groups when a child flag is on and hides them when all child flags are off", () => {
    viewerState.flags = { ...DEFAULT_FLAGS, analyticsFacebook: true, adManager: true };
    const { unmount } = renderLayout();
    const navWithOptionalGroups = screen.getByRole("navigation", { name: "Main" });
    expect(within(navWithOptionalGroups).getByRole("button", { name: /Analytics/ })).toBeInTheDocument();
    expect(within(navWithOptionalGroups).getByRole("button", { name: /Ad Manager/ })).toBeInTheDocument();
    expect(within(navWithOptionalGroups).getByRole("button", { name: /Automation/ })).toBeInTheDocument();
    unmount();

    viewerState.flags = { ...DEFAULT_FLAGS };
    renderLayout();
    const navWithoutOptionalGroups = screen.getByRole("navigation", { name: "Main" });
    expect(within(navWithoutOptionalGroups).queryByRole("button", { name: /Analytics/ })).not.toBeInTheDocument();
    expect(within(navWithoutOptionalGroups).queryByRole("button", { name: /Ad Manager/ })).not.toBeInTheDocument();
    expect(within(navWithoutOptionalGroups).getByRole("button", { name: /Automation/ })).toBeInTheDocument();
  });

  it.each<{
    flag: keyof FeatureFlags;
    label: string;
    path: string;
    group?: string;
    siblingFlag?: keyof FeatureFlags;
  }>([
    { flag: "smartScheduling", label: "Smart Schedule", path: "/smart-scheduling" },
    { flag: "youtubeManagement", label: "YouTube Channel", path: "/youtube" },
    { flag: "youtubeBenchmark", label: "YouTube Benchmark", path: "/youtube/benchmark" },
    { flag: "analyticsFacebook", label: "Facebook", path: "/analytics/facebook", group: "Analytics", siblingFlag: "analyticsInstagram" },
    { flag: "analyticsInstagram", label: "Instagram", path: "/analytics/instagram", group: "Analytics", siblingFlag: "analyticsFacebook" },
    { flag: "analyticsThreads", label: "Threads", path: "/analytics/threads", group: "Analytics", siblingFlag: "analyticsFacebook" },
    { flag: "analyticsTiktok", label: "TikTok", path: "/analytics/tiktok", group: "Analytics", siblingFlag: "analyticsFacebook" },
    { flag: "analyticsYoutube", label: "YouTube", path: "/analytics/youtube", group: "Analytics", siblingFlag: "analyticsFacebook" },
    { flag: "humanAgent", label: "Human Agent", path: "/human-agent", group: "Automation" },
    { flag: "msgWhatsapp", label: "Unified Inboxes", path: "/messaging", group: "Automation" },
    { flag: "msgFacebook", label: "Unified Inboxes", path: "/messaging", group: "Automation" },
    { flag: "msgInstagram", label: "Unified Inboxes", path: "/messaging", group: "Automation" },
    { flag: "msgThreads", label: "Unified Inboxes", path: "/messaging", group: "Automation" },
    { flag: "commentManager", label: "Comment Manager", path: "/comments", group: "Automation" },
    { flag: "audienceHub", label: "Audience & Contacts", path: "/automation/audience", group: "Automation" },
    { flag: "commentWorkflow", label: "Comment Workflow", path: "/automation/comment-workflow", group: "Automation" },
    { flag: "adManager", label: "Ad Manager", path: "/ad-manager", group: "Ad Manager", siblingFlag: "adAnalytics" },
    { flag: "adAnalytics", label: "Ad Analytics", path: "/ad-analytics", group: "Ad Manager", siblingFlag: "adManager" },
    { flag: "leadsCrm", label: "Leads CRM", path: "/leads-crm", group: "Ad Manager", siblingFlag: "adManager" },
    { flag: "whatsappShop", label: "WhatsApp Shop", path: "/whatsapp-shop", group: "Ad Manager", siblingFlag: "adManager" },
  ])("shows $label ($path) only when $flag is on", ({ flag, label, path, group, siblingFlag }) => {
    const baseFlags = siblingFlag ? { ...DEFAULT_FLAGS, [siblingFlag]: true } : DEFAULT_FLAGS;
    viewerState.flags = { ...baseFlags, [flag]: false };
    const { unmount } = renderLayout();
    const navOff = screen.getByRole("navigation", { name: "Main" });
    if (group) {
      fireEvent.click(within(navOff).getByRole("button", { name: new RegExp(group) }));
    }
    expect(within(navOff).queryByRole("link", { name: label })).not.toBeInTheDocument();
    if (group === "Automation") {
      expect(within(navOff).getByRole("link", { name: "Overview" })).toHaveAttribute("href", "/automation");
    }
    unmount();

    viewerState.flags = { ...baseFlags, [flag]: true };
    renderLayout();
    const navOn = screen.getByRole("navigation", { name: "Main" });
    if (group) {
      fireEvent.click(within(navOn).getByRole("button", { name: new RegExp(group) }));
    }
    expect(within(navOn).getByRole("link", { name: label })).toHaveAttribute("href", path);
  });

  it("handles Canvas loading, flag state, and admin visibility", () => {
    viewerState.flags = { ...DEFAULT_FLAGS, canvas: true };
    viewerState.flagsLoading = true;
    const { unmount } = renderLayout();
    const loadingNav = screen.getByRole("navigation", { name: "Main" });
    expect(within(loadingNav).queryByRole("link", { name: /Canvas/ })).not.toBeInTheDocument();
    unmount();

    viewerState.flagsLoading = false;
    const { unmount: unmountEnabled } = renderLayout();
    const userCanvas = within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "Canvas" });
    expect(userCanvas).toHaveAttribute("href", "/canvas");
    expect(userCanvas).not.toHaveTextContent("Hidden");
    unmountEnabled();

    // useFeatureFlags always gives admins canvas: true because ALL_FLAGS_ENABLED sets it and
    // VISIBILITY_FLAG_KEYS omits "canvas", so admins see Canvas without the "Hidden" badge.
    viewerState.isAdmin = true;
    viewerState.flags = {
      ...allFlagsEnabled(),
      commentWorkflow: false,
      analyticsYoutube: false,
      youtubeBenchmark: false,
    };
    renderLayout();
    const adminCanvas = within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: /Canvas/ });
    expect(adminCanvas).toHaveAttribute("href", "/canvas");
    expect(adminCanvas).not.toHaveTextContent("Hidden");
  });

  it("keeps VISIBILITY_FLAG_KEYS hidden for admins when effective flags are off", () => {
    viewerState.isAdmin = true;
    viewerState.flags = {
      ...allFlagsEnabled(),
      youtubeBenchmark: false,
      analyticsYoutube: false,
      commentWorkflow: false,
    };
    renderLayout();
    const nav = screen.getByRole("navigation", { name: "Main" });
    fireEvent.click(within(nav).getByRole("button", { name: /Analytics/ }));
    fireEvent.click(within(nav).getByRole("button", { name: /Automation/ }));

    expect(within(nav).queryByRole("link", { name: "YouTube Benchmark" })).not.toBeInTheDocument();
    expect(within(nav).queryByRole("link", { name: "YouTube" })).not.toBeInTheDocument();
    expect(within(nav).queryByRole("link", { name: "Comment Workflow" })).not.toBeInTheDocument();
  });

  it("matches the origin/main account menu and mobile account section in exact order for users and admins", async () => {
    viewerState.isAdmin = false;
    const { unmount } = renderLayout();
    await userEvent.click(screen.getByRole("button", { name: "A" }));

    const menu = await screen.findByRole("menu");
    expect(renderedAccountMenuItems(menu)).toEqual(EXPECTED_USER_MENU);
    expect(within(menu).getByRole("menuitem", { name: "Settings" }).previousElementSibling).toHaveAttribute(
      "role",
      "separator",
    );

    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Open menu" }));
    expect(renderedMobileAccountLinks()).toEqual(EXPECTED_USER_MENU.filter((item) => item.path !== null));
    unmount();

    viewerState.isAdmin = true;
    renderLayout();
    await userEvent.click(screen.getByRole("button", { name: "A" }));

    const adminMenu = await screen.findByRole("menu");
    expect(renderedAccountMenuItems(adminMenu)).toEqual(EXPECTED_ADMIN_MENU);
    expect(within(adminMenu).getByRole("menuitem", { name: "Settings" }).previousElementSibling).toHaveAttribute(
      "role",
      "separator",
    );

    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Open menu" }));
    expect(renderedMobileAccountLinks()).toEqual(
      EXPECTED_ADMIN_MENU.filter((item) => item.path !== null && item.path !== "/admin"),
    );
  });
});
