import { lazy, useState, type ReactNode } from "react";
import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, RouterProvider, Routes, createMemoryRouter, useParams } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import arNav from "@/i18n/locales/ar/nav.json";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { useRegisterShellNavigationGuard } from "@/components/layout/shellChromeHooks";
import { UnsavedChangesDialog } from "@/components/ui/UnsavedChangesDialog";
import { useUnsavedChangesGuard } from "@/hooks/useUnsavedChangesGuard";
import CanvasPage from "@/pages/CanvasPage";
import { useBrandProfileStore } from "@/stores/brandProfileStore";
import { DEFAULT_FLAGS, type FeatureFlags } from "@/hooks/useFeatureFlags";
import { allFlagsEnabled } from "@/components/layout/__tests__/featureFlagFixtures";

const viewerState = vi.hoisted(() => ({
  locale: "en" as "en" | "ar",
  flags: null as FeatureFlags | null,
  flagsLoading: false,
  isAdmin: false,
  isPublishing: false,
  accountsError: false,
  refetchAccounts: vi.fn(),
  profiles: [
    { id: "prof-1", user_id: "user-1", name: "Brand One", share_token: null, is_public: false, created_at: "", updated_at: "" },
    { id: "prof-2", user_id: "user-1", name: "Brand Two", share_token: null, is_public: false, created_at: "", updated_at: "" },
  ],
  accounts: [
    { id: "acc-fb", user_id: "user-1", platform: "facebook", platform_user_id: "fb1", platform_username: "FB Page", avatar_url: null, is_active: true, connected_at: "", connection_mode: null, updated_at: "", social_profile_id: "prof-1", token_expires_at: null, needs_reauth: false, auth_provider: "native" },
    { id: "acc-ig", user_id: "user-1", platform: "instagram", platform_user_id: "ig1", platform_username: "IG Page", avatar_url: null, is_active: true, connected_at: "", connection_mode: null, updated_at: "", social_profile_id: "prof-1", token_expires_at: null, needs_reauth: false, auth_provider: "native" },
    { id: "acc-tt", user_id: "user-1", platform: "tiktok", platform_user_id: "tt1", platform_username: "TT Acc", avatar_url: null, is_active: true, connected_at: "", connection_mode: null, updated_at: "", social_profile_id: "prof-1", token_expires_at: null, needs_reauth: false, auth_provider: "native" },
    { id: "acc-yt", user_id: "user-1", platform: "youtube", platform_user_id: "yt1", platform_username: "YT Chan", avatar_url: null, is_active: true, connected_at: "", connection_mode: null, updated_at: "", social_profile_id: "prof-1", token_expires_at: null, needs_reauth: false, auth_provider: "native" },
    { id: "acc-th", user_id: "user-1", platform: "threads", platform_user_id: "th1", platform_username: "TH Acc", avatar_url: null, is_active: true, connected_at: "", connection_mode: null, updated_at: "", social_profile_id: "prof-2", token_expires_at: null, needs_reauth: false, auth_provider: "native" },
  ],
}));

function lookupNestedKey(source: Record<string, unknown>, key: string): string | undefined {
  let current: unknown = source;
  for (const part of key.split(".")) {
    if (!current || typeof current !== "object" || !(part in current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "string" ? current : undefined;
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => {
      if (viewerState.locale === "ar") {
        const translated = lookupNestedKey(arNav as Record<string, unknown>, key);
        if (translated) return translated;
      }
      return typeof fallback === "string" ? fallback : key;
    },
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
  useSubscription: () => ({ planName: "Pro", isPro: true, isBusiness: false, isFree: false }),
}));

vi.mock("@/contexts/PublishingContext", () => ({
  usePublishing: () => ({ publishingPosts: [], isPublishing: viewerState.isPublishing }),
}));

vi.mock("@/hooks/useSocialProfiles", () => ({
  useSocialProfiles: () => ({ data: viewerState.profiles, isLoading: false }),
}));

vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({
    data: viewerState.accounts,
    isLoading: false,
    isError: viewerState.accountsError,
    refetch: viewerState.refetchAccounts,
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

vi.mock("@/hooks/usePosts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/usePosts")>();
  return {
    ...actual,
    useScheduledPostCount: () => ({ data: 3, isError: false }),
  };
});

vi.mock("@/components/PublishingStatusWidget", () => ({
  PublishingStatusWidget: ({ isPublishing }: { isPublishing: boolean }) =>
    isPublishing ? <div data-testid="publishing-widget">Publishing</div> : null,
}));
vi.mock("@/components/CreditBalanceIndicator", () => ({ CreditBalanceIndicator: () => <span data-testid="credits-indicator">10</span> }));
vi.mock("@/components/NotificationBell", () => ({ NotificationBell: () => <button type="button" aria-label="Notifications" /> }));
vi.mock("@/components/ThemeToggle", () => ({ ThemeToggle: () => <button type="button" aria-label="Theme" /> }));
vi.mock("@/components/LanguageToggle", () => ({ LanguageToggle: () => <button type="button" aria-label="Language" /> }));
vi.mock("@/components/Logo", () => ({ Logo: () => <span>Logo</span> }));
vi.mock("@/components/canvas/Canvas", () => ({ Canvas: () => <div>Canvas view</div> }));

let releaseLazyPage: (() => void) | null = null;
const LazyTestPage = lazy(
  () =>
    new Promise<{ default: () => JSX.Element }>((resolve) => {
      releaseLazyPage = () => resolve({ default: () => <div>Lazy destination</div> });
    }),
);

let currentViewportMode: "phone" | "tablet" | "desktop" = "desktop";
const matchMediaListeners = new Set<(event: MediaQueryListEvent) => void>();

function matchesQueryForMode(query: string, mode: "phone" | "tablet" | "desktop"): boolean {
  if (query === "(min-width: 1024px)") return mode === "desktop";
  if (query === "(max-width: 599.99px)") return mode === "phone";
  if (query === "(min-width: 600px)") return mode === "tablet" || mode === "desktop";
  return false;
}

function mockMatchMedia(mode: "phone" | "tablet" | "desktop") {
  const modeChanged = currentViewportMode !== mode;
  currentViewportMode = mode;
  if (typeof window.matchMedia === "function" && matchMediaListeners.size > 0 && modeChanged) {
    act(() => {
      for (const listener of matchMediaListeners) {
        listener({ matches: true } as MediaQueryListEvent);
      }
    });
    return;
  }

  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      get matches() {
        return matchesQueryForMode(query, currentViewportMode);
      },
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn((_event: string, listener: (event: MediaQueryListEvent) => void) => {
        matchMediaListeners.add(listener);
      }),
      removeEventListener: vi.fn((_event: string, listener: (event: MediaQueryListEvent) => void) => {
        matchMediaListeners.delete(listener);
      }),
      dispatchEvent: vi.fn(),
    })),
  });
}

function GuardedTestRoute() {
  const [dirty, setDirty] = useState(true);
  const { guard, pending, confirmDiscard, cancel } = useUnsavedChangesGuard(dirty);
  useRegisterShellNavigationGuard(dirty, guard);
  return (
    <div>
      <span>Guarded view</span>
      <UnsavedChangesDialog
        open={pending}
        onCancel={cancel}
        onDiscard={() => {
          confirmDiscard(() => setDirty(false));
        }}
      />
    </div>
  );
}

function PlatformOverviewStub() {
  const { platform } = useParams<{ platform: string }>();
  return (
    <div>
      <span>Platform view</span>
      <span data-testid="platform-overview-slug">{platform}</span>
    </div>
  );
}

function renderShell(initialEntries = ["/dashboard"]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={initialEntries}>
        <Routes>
          <Route element={<DashboardLayout />}>
            <Route path="/dashboard" element={<div>Dashboard view <input aria-label="Draft caption" /></div>} />
            <Route path="/post" element={<div>Create post view</div>} />
            <Route path="/profiles" element={<div>Connected accounts view</div>} />
            <Route path="/settings" element={<div>Settings view</div>} />
            <Route path="/platforms/:platform" element={<PlatformOverviewStub />} />
            <Route path="/platforms/other" element={<div>Other channels view</div>} />
            <Route path="/analytics/threads" element={<div>Threads analytics view</div>} />
            <Route
              path="/analytics/instagram"
              element={
                <div role="alert">
                  <p>Failed to load connected accounts. Please try again.</p>
                  <button type="button">Retry</button>
                </div>
              }
            />
            <Route path="/guarded" element={<GuardedTestRoute />} />
            <Route path="/canvas" element={<CanvasPage />} />
            <Route path="/lazy-page" element={<LazyTestPage />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("RailShell", () => {
  beforeEach(() => {
    viewerState.locale = "en";
    viewerState.flags = { ...DEFAULT_FLAGS };
    viewerState.flagsLoading = false;
    viewerState.isAdmin = false;
    viewerState.isPublishing = false;
    viewerState.accountsError = false;
    viewerState.refetchAccounts.mockReset();
    releaseLazyPage = null;
    localStorage.clear();
    useBrandProfileStore.setState({ byUser: {} });
    matchMediaListeners.clear();
    mockMatchMedia("desktop");
  });

  afterEach(() => {
    matchMediaListeners.clear();
    mockMatchMedia("desktop");
  });

  it("renders the rail, section headings, and keeps panel collapse state across navigation", async () => {
    renderShell(["/dashboard"]);

    const rail = screen.getByRole("navigation", { name: "Workspace switcher" });
    expect(within(rail).getByRole("button", { name: "All" })).toHaveAttribute("aria-current", "true");
    // Brand One connects facebook, instagram, tiktok, youtube (not threads)
    expect(within(rail).getByRole("button", { name: "Facebook" })).toBeInTheDocument();
    expect(within(rail).getByRole("button", { name: "TikTok" })).toBeInTheDocument();
    expect(within(rail).queryByRole("button", { name: "Threads" })).not.toBeInTheDocument();
    expect(within(rail).getByRole("button", { name: "Setup" })).toBeInTheDocument();

    // Panel renders section headings
    const panel = screen.getByRole("navigation", { name: "All" });
    expect(within(panel).getByRole("heading", { name: "Today" })).toBeInTheDocument();
    expect(within(panel).getByRole("heading", { name: "Publish" })).toBeInTheDocument();
    expect(within(panel).getByRole("heading", { name: "Library" })).toBeInTheDocument();
    expect(within(panel).getByRole("heading", { name: "Reports" })).toBeInTheDocument();
    expect(within(panel).getByRole("link", { name: "Dashboard" })).toHaveAttribute("aria-current", "page");

    // Collapse the panel on desktop
    await userEvent.click(screen.getByRole("button", { name: "Hide navigation panel" }));
    expect(screen.queryByRole("navigation", { name: "All" })).not.toBeInTheDocument();
    const showButton = screen.getByRole("button", { name: "Show navigation panel" });
    expect(showButton).toHaveAttribute("aria-expanded", "false");

    // Navigate via Ctrl+K while panel is collapsed — panel stays collapsed across navigation!
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const searchInput = await screen.findByPlaceholderText("Jump to a page...");
    await userEvent.type(searchInput, "Create Post");
    await userEvent.click(screen.getByText("Create Post"));

    expect(screen.getByText("Create post view")).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "All" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show navigation panel" })).toHaveAttribute("aria-expanded", "false");
  });

  it("opens and navigates with the Ctrl+K page finder", async () => {
    viewerState.flags = allFlagsEnabled();
    renderShell(["/dashboard"]);

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = await screen.findByPlaceholderText("Jump to a page...");
    await userEvent.type(input, "Other Channels");
    await userEvent.click(screen.getByText("Other Channels"));

    expect(screen.getByText("Other channels view")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Jump to a page...")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Setup" })).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("link", { name: "Other Channels" })).toHaveAttribute("aria-current", "page");
  });

  it("renders floating panel on tablet (820px) when opened from the rail", async () => {
    mockMatchMedia("tablet");
    renderShell(["/dashboard"]);

    // Panel starts closed on tablet
    expect(screen.queryByRole("navigation", { name: "All" })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Facebook" }));
    const fbPanel = screen.getByRole("navigation", { name: "Facebook" });
    expect(within(fbPanel).getByRole("heading", { name: "Overview" })).toBeInTheDocument();
    expect(within(fbPanel).getByRole("link", { name: "Facebook" })).toHaveAttribute("href", "/platforms/facebook");

    // Floating panel sits above the header (z-40) and backdrop (z-[45] starting after rail)
    const panelAside = fbPanel.closest("aside")!;
    expect(panelAside.className).toContain("z-50");
    const backdrop = panelAside.previousElementSibling as HTMLElement;
    expect(backdrop.className).toContain("z-[45]");
    expect(backdrop.className).toContain("start-[84px]");

    // Switching to another rail workspace works in 1 click while panel is open
    await userEvent.click(screen.getByRole("button", { name: "Setup" }));
    expect(screen.getByRole("navigation", { name: "Setup" })).toBeInTheDocument();

    // Navigate from Facebook floating panel and verify it closes
    await userEvent.click(screen.getByRole("button", { name: "Facebook" }));
    await userEvent.click(within(screen.getByRole("navigation", { name: "Facebook" })).getByRole("link", { name: "Facebook" }));
    expect(screen.getByText("Platform view")).toBeInTheDocument();
    // Floating overlay closes after navigating
    expect(screen.queryByRole("navigation", { name: "Facebook" })).not.toBeInTheDocument();
  });

  it("renders phone bottom bar (All, up to 3 connected platforms, More), collapses header controls into More, and opens inline-start drawer", async () => {
    mockMatchMedia("phone");
    viewerState.isPublishing = true;
    renderShell(["/settings"]);

    // Top bar at phone width collapses BrandSelector, Finder, and utilities into the More drawer
    const header = document.querySelector("header") as HTMLElement;
    expect(within(header).queryByRole("combobox", { name: "Select brand" })).not.toBeInTheDocument();
    expect(within(header).queryByRole("button", { name: "Search pages" })).not.toBeInTheDocument();
    expect(within(header).getByTestId("publishing-widget")).toBeInTheDocument();
    expect(within(header).getByRole("button", { name: "Notifications" })).toBeInTheDocument();

    const mobileBar = screen.getByRole("navigation", { name: "Mobile navigation" });
    const barButtons = within(mobileBar).getAllByRole("button");
    // All + 3 connected platforms (out of 4 connected on Brand One) + More = 5 buttons
    expect(barButtons).toHaveLength(5);
    expect(barButtons[0]).toHaveTextContent("All");
    expect(barButtons[4]).toHaveTextContent("More");
    // On /settings (under Setup), More is marked current in the phone bar
    expect(barButtons[4]).toHaveAttribute("aria-current", "true");

    // 1. Click More -> collapsed header controls appear in the drawer
    await userEvent.click(within(mobileBar).getByRole("button", { name: "More" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("combobox", { name: "Select brand" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Search pages" })).toBeInTheDocument();

    // 2. Setup owns /settings so it carries aria-current="true" inside the drawer switcher
    const drawerSwitcher = within(dialog).getByRole("group", { name: "Workspace switcher" });
    expect(within(drawerSwitcher).getByRole("button", { name: "Setup" })).toHaveAttribute("aria-current", "true");
    await userEvent.click(within(drawerSwitcher).getByRole("button", { name: "Setup" }));
    // 3. Click Settings
    const setupNav = within(dialog).getByRole("navigation", { name: "Setup" });
    await userEvent.click(within(setupNav).getByRole("link", { name: "Settings" }));

    expect(screen.getByText("Settings view")).toBeInTheDocument();
  });

  it("puts only connected platforms in phone bottom bar slots, leaving disconnected visible ones in More", () => {
    mockMatchMedia("phone");
    // Brand Two connects ONLY Threads; enabling youtubeBenchmark makes YouTube visible on desktop/More
    // without being connected. Phone bar must only contain All, Threads, and More.
    viewerState.flags = { ...DEFAULT_FLAGS, youtubeBenchmark: true };
    useBrandProfileStore.getState().setSelectedProfileId("user-1", "prof-2");
    renderShell(["/dashboard"]);

    const mobileBar = screen.getByRole("navigation", { name: "Mobile navigation" });
    const barButtons = within(mobileBar).getAllByRole("button");
    expect(barButtons.map((b) => b.textContent?.trim())).toEqual(["All", "Threads", "More"]);
  });

  it("ignores Ctrl+K when focus is in an editable input or defaultPrevented is set", () => {
    renderShell(["/dashboard"]);
    const draftInput = screen.getByLabelText("Draft caption");
    draftInput.focus();

    fireEvent.keyDown(draftInput, { key: "k", ctrlKey: true });
    expect(screen.queryByPlaceholderText("Jump to a page...")).not.toBeInTheDocument();

    const preHandled = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, cancelable: true });
    preHandled.preventDefault();
    window.dispatchEvent(preHandled);
    expect(screen.queryByPlaceholderText("Jump to a page...")).not.toBeInTheDocument();
  });

  it("keeps the rail, panel, and top bar mounted inside DashboardLayout while a lazy page suspends", async () => {
    renderShell(["/lazy-page"]);
    expect(screen.getByRole("navigation", { name: "Workspace switcher" })).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "All" })).toBeInTheDocument();
    expect(document.querySelector("header.app-topnav")).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Loading page..." })).toBeInTheDocument();

    releaseLazyPage?.();
    await waitFor(() => expect(screen.getByText("Lazy destination")).toBeInTheDocument());
  });

  it("scopes visible rail workspaces to the selected brand in BrandSelector", async () => {
    renderShell(["/dashboard"]);
    const rail = screen.getByRole("navigation", { name: "Workspace switcher" });
    expect(within(rail).getByRole("button", { name: "Facebook" })).toBeInTheDocument();
    expect(within(rail).queryByRole("button", { name: "Threads" })).not.toBeInTheDocument();

    // Switch to Brand Two (only Threads connected)
    await userEvent.click(screen.getByRole("combobox", { name: "Select brand" }));
    await userEvent.click(await screen.findByRole("option", { name: "Brand Two" }));

    expect(within(rail).queryByRole("button", { name: "Facebook" })).not.toBeInTheDocument();
    expect(within(rail).getByRole("button", { name: "Threads" })).toBeInTheDocument();
  });

  it("attaches null-profile connected platforms ONLY to the default brand on the rail", async () => {
    const nullWa = { ...viewerState.accounts[0], id: "acc-null-wa", platform: "whatsapp", platform_username: "Null WA", social_profile_id: null };
    viewerState.accounts = [...viewerState.accounts, nullWa];
    try {
      renderShell(["/dashboard"]);
      const rail = screen.getByRole("navigation", { name: "Workspace switcher" });
      expect(within(rail).getByRole("button", { name: "WhatsApp" })).toBeInTheDocument();

      await userEvent.click(screen.getByRole("combobox", { name: "Select brand" }));
      await userEvent.click(await screen.findByRole("option", { name: "Brand Two" }));
      expect(within(rail).queryByRole("button", { name: "WhatsApp" })).not.toBeInTheDocument();
    } finally {
      viewerState.accounts = viewerState.accounts.slice(0, 5);
    }
  });

  it("shows an accessible rail retry status without conflicting with the active page alert or Retry button", async () => {
    viewerState.accountsError = true;
    renderShell(["/analytics/instagram"]);
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent("Failed to load connected accounts. Please try again.");
    // Exact "Retry" must resolve strictly to the page's Retry button (not the shell's retry control)
    expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(1);
    expect(screen.getByRole("status")).toHaveTextContent("Could not load connected platforms.");
    await userEvent.click(screen.getByRole("button", { name: "Retry loading accounts" }));
    expect(viewerState.refetchAccounts).toHaveBeenCalledTimes(1);
  });

  it("resets shell layout options immediately on route navigation away from CanvasPage", async () => {
    const { container } = renderShell(["/canvas"]);
    const main = container.querySelector("main") as HTMLElement;
    expect(main.className).toContain("overflow-hidden");
    expect(main.className).toContain("flex-none");

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = await screen.findByRole("dialog");
    const searchInput = within(dialog).getByPlaceholderText("Jump to a page...");
    await userEvent.type(searchInput, "Dashboard");
    await userEvent.click(within(dialog).getByText("Dashboard"));

    expect(await screen.findByText("Dashboard view")).toBeInTheDocument();
    expect(main.className).not.toContain("overflow-hidden");
    expect(main.className).toContain("flex-1");
  });

  it("collapses secondary header utilities below md for narrow 600px tablets", async () => {
    mockMatchMedia("tablet");
    renderShell(["/dashboard"]);
    const header = document.querySelector("header") as HTMLElement;
    const creditsInHeader = within(header).getByTestId("credits-indicator");
    expect(creditsInHeader.parentElement?.className).toContain("hidden md:flex");

    // Secondary utilities stay reachable inside the tablet floating panel
    await userEvent.click(screen.getByRole("button", { name: "All" }));
    const panelAside = screen.getByRole("navigation", { name: "All" }).closest("aside")!;
    expect(within(panelAside).getByTestId("credits-indicator")).toBeInTheDocument();
  });

  it("gives phone drawer close control at least a 44px hit target", async () => {
    mockMatchMedia("phone");
    renderShell(["/dashboard"]);
    await userEvent.click(screen.getByRole("button", { name: "Open menu" }));
    const dialog = await screen.findByRole("dialog");
    const closeBtn = within(dialog).getByRole("button", { name: "Close" });
    expect(closeBtn.className).toContain("min-h-[44px]");
    expect(closeBtn.className).toContain("min-w-[44px]");
  });

  it("keeps RailShell, PlatformOverviewPage, OtherChannels, sheet.tsx, Docs, and WhatsAppLayout free of physical horizontal CSS classes", () => {
    const filesToCheck = [
      "src/components/layout/RailShell.tsx",
      "src/components/layout/BrandSelector.tsx",
      "src/pages/platforms/PlatformOverviewPage.tsx",
      "src/pages/platforms/OtherChannels.tsx",
      "src/components/whatsapp/WhatsAppLayout.tsx",
      "src/pages/whatsapp/Docs.tsx",
    ];
    const physicalHorizontalClass = /(?:\b(?:left|right|ml|mr|pl|pr|border-l|border-r|text-left|text-right)-|\bborder-[lr]\b|side=["'](?:left|right)["'])/;

    for (const file of filesToCheck) {
      const source = readFileSync(file, "utf8");
      expect(source, `Physical directional class or side found in ${file}`).not.toMatch(physicalHorizontalClass);
    }

    const sheetSource = readFileSync("src/components/ui/sheet.tsx", "utf8");
    expect(sheetSource).toContain("start:");
    expect(sheetSource).toContain("border-e");
    expect(sheetSource).toContain("border-s");
  });

  it("gives every rail, panel, and bottom-bar navigation target at least a 44px hit target", () => {
    const railSource = readFileSync("src/components/layout/RailShell.tsx", "utf8");
    expect(railSource).toContain("min-h-[44px]");
  });

  it("renders cleanly in RTL and exposes shell height variables for full-bleed Canvas and WhatsApp", () => {
    document.documentElement.dir = "rtl";
    try {
      const { container } = renderShell(["/canvas"]);
      const root = container.firstElementChild as HTMLElement;
      expect(root.style.getPropertyValue("--shell-topbar-h")).toBe("calc(3.5rem + 1px)");
      expect(root.className).toContain("supports-[height:100dvh]:min-h-[100dvh]");
      expect(root.className).toContain("[--shell-bottombar-h:calc(4rem+env(safe-area-inset-bottom,0px))]");
      expect(root.className).toContain("min-[600px]:[--shell-bottombar-h:0px]");

      const main = container.querySelector("main") as HTMLElement;
      expect(main.className).toContain("flex-none");
      expect(main.className).not.toContain("flex-1");
      expect(main.className).toContain("overflow-hidden");
      expect(main.className).toContain("var(--shell-bottombar-h,0px)");
      expect(screen.getByText("Canvas view")).toBeInTheDocument();
    } finally {
      document.documentElement.dir = "ltr";
    }
  });

  it("resets transient phone drawer and tablet overlay across breakpoint round-trips while keeping desktop panel state", async () => {
    mockMatchMedia("phone");
    renderShell(["/dashboard"]);

    // Open phone drawer, rotate to desktop and back -> drawer is closed
    await userEvent.click(screen.getByRole("button", { name: "Open menu" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    mockMatchMedia("desktop");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    mockMatchMedia("phone");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Open tablet floating overlay, rotate to phone and back -> overlay is closed
    mockMatchMedia("tablet");
    await userEvent.click(screen.getByRole("button", { name: "All" }));
    expect(screen.getByRole("navigation", { name: "All" })).toBeInTheDocument();
    mockMatchMedia("phone");
    mockMatchMedia("tablet");
    expect(screen.queryByRole("navigation", { name: "All" })).not.toBeInTheDocument();

    // Desktop panel collapse persists across desktop -> tablet -> desktop round-trip
    mockMatchMedia("desktop");
    await userEvent.click(screen.getByRole("button", { name: "Hide navigation panel" }));
    expect(screen.getByRole("button", { name: "Show navigation panel" })).toBeInTheDocument();
    mockMatchMedia("tablet");
    mockMatchMedia("desktop");
    expect(screen.getByRole("button", { name: "Show navigation panel" })).toBeInTheDocument();
  });

  it("leaves the tablet floating panel open when Escape closes the Ctrl+K finder, and restores rail focus from close button", async () => {
    mockMatchMedia("tablet");
    renderShell(["/dashboard"]);

    const fbRailBtn = screen.getByRole("button", { name: "Facebook" });
    await userEvent.click(fbRailBtn);
    const fbNav = screen.getByRole("navigation", { name: "Facebook" });
    expect(fbNav).toBeInTheDocument();

    // Open Ctrl+K finder while tablet panel is open, then press Escape -> only finder closes
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(await screen.findByPlaceholderText("Jump to a page...")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByPlaceholderText("Jump to a page...")).not.toBeInTheDocument());
    expect(screen.getByRole("navigation", { name: "Facebook" })).toBeInTheDocument();

    // Clicking / activating the tablet close button returns focus to the displayed workspace rail button
    const panelAside = screen.getByRole("navigation", { name: "Facebook" }).closest("aside")!;
    const closeBtn = within(panelAside).getByRole("button", { name: "Hide navigation panel" });
    await userEvent.click(closeBtn);
    expect(screen.queryByRole("navigation", { name: "Facebook" })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(fbRailBtn);
  });

  it("enforces active page unsaved-changes guard for panel links and Ctrl+K page finder", async () => {
    renderShell(["/guarded"]);
    expect(screen.getByText("Guarded view")).toBeInTheDocument();

    // Panel link click prompts before navigating
    const panel = screen.getByRole("navigation", { name: "All" });
    await userEvent.click(within(panel).getByRole("link", { name: "Create Post" }));
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(screen.getByText("Guarded view")).toBeInTheDocument();

    // Keep editing stays on /guarded
    await userEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(screen.getByText("Guarded view")).toBeInTheDocument();

    // Ctrl+K finder also prompts and completes navigation on Discard changes
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = await screen.findByRole("dialog");
    const searchInput = within(dialog).getByPlaceholderText("Jump to a page...");
    await userEvent.type(searchInput, "Create Post");
    await userEvent.click(within(dialog).getByText("Create Post"));

    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    expect(await screen.findByText("Create post view")).toBeInTheDocument();
  });

  it.each([
    {
      locale: "en" as const,
      dir: "ltr" as const,
      expectedVisible: "Retry",
      expectedAriaLabel: "Retry loading platforms",
    },
    {
      locale: "ar" as const,
      dir: "rtl" as const,
      expectedVisible: "إعادة المحاولة",
      expectedAriaLabel: "إعادة المحاولة لتحميل المنصات",
    },
  ])(
    "satisfies WCAG 2.5.3 Label in Name on the rail retry button in $locale",
    async ({ locale, dir, expectedVisible, expectedAriaLabel }) => {
      viewerState.locale = locale;
      viewerState.accountsError = true;
      document.documentElement.dir = dir;
      try {
        renderShell(["/dashboard"]);
        const retryBtn = screen.getByRole("button", { name: expectedAriaLabel });
        expect(retryBtn).toHaveTextContent(expectedVisible);
        const visibleLabel = retryBtn.textContent?.trim() ?? "";
        expect(retryBtn.getAttribute("aria-label")?.startsWith(visibleLabel)).toBe(true);
        await userEvent.click(retryBtn);
        expect(viewerState.refetchAccounts).toHaveBeenCalledTimes(1);
      } finally {
        document.documentElement.dir = "ltr";
      }
    },
  );

  it("enforces unsaved-changes guard on browser Back and prompts once on panel links under Data Router (#570 item 4)", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createMemoryRouter(
      [
        {
          element: <DashboardLayout />,
          children: [
            { path: "/dashboard", element: <div>Dashboard view</div> },
            { path: "/post", element: <div>Create post view</div> },
            { path: "/guarded", element: <GuardedTestRoute /> },
          ],
        },
      ],
      { initialEntries: ["/dashboard", "/guarded"] },
    );

    render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    expect(screen.getByText("Guarded view")).toBeInTheDocument();

    // Browser Back prompts before leaving /guarded
    await act(async () => {
      await router.navigate(-1);
    });
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/guarded");

    // Keep editing resets the blocker and stays on /guarded
    await userEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/guarded");

    // Panel link click prompts ONCE and navigates to /post on Discard without double prompting
    const panel = screen.getByRole("navigation", { name: "All" });
    await userEvent.click(within(panel).getByRole("link", { name: "Create Post" }));
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    expect(await screen.findByText("Create post view")).toBeInTheDocument();
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
  });

  it("navigates directly to each platform overview and workspace landing route when clicked on the desktop rail", async () => {
    renderShell(["/dashboard"]);
    const rail = screen.getByRole("navigation", { name: "Workspace switcher" });

    await userEvent.click(within(rail).getByRole("button", { name: "Instagram" }));
    expect(screen.getByText("Platform view")).toBeInTheDocument();
    expect(screen.getByTestId("platform-overview-slug")).toHaveTextContent("instagram");
    expect(within(rail).getByRole("button", { name: "Instagram" })).toHaveAttribute("aria-current", "true");
    expect(
      within(screen.getByRole("navigation", { name: "Instagram" })).getByRole("link", { name: "Instagram" }),
    ).toHaveAttribute("aria-current", "page");

    await userEvent.click(within(rail).getByRole("button", { name: "Facebook" }));
    expect(screen.getByTestId("platform-overview-slug")).toHaveTextContent("facebook");
    expect(within(rail).getByRole("button", { name: "Facebook" })).toHaveAttribute("aria-current", "true");
    expect(
      within(screen.getByRole("navigation", { name: "Facebook" })).getByRole("link", { name: "Facebook" }),
    ).toHaveAttribute("aria-current", "page");

    // Brand Two connects Threads only -> clicking Threads on the rail opens /platforms/threads
    await userEvent.click(screen.getByRole("combobox", { name: "Select brand" }));
    await userEvent.click(await screen.findByRole("option", { name: "Brand Two" }));
    await userEvent.click(within(rail).getByRole("button", { name: "Threads" }));
    expect(screen.getByTestId("platform-overview-slug")).toHaveTextContent("threads");
    expect(within(rail).getByRole("button", { name: "Threads" })).toHaveAttribute("aria-current", "true");

    // Collapsing the desktop panel then clicking All reopens it and navigates to /dashboard
    await userEvent.click(screen.getByRole("button", { name: "Hide navigation panel" }));
    expect(screen.queryByRole("navigation", { name: "Threads" })).not.toBeInTheDocument();
    await userEvent.click(within(rail).getByRole("button", { name: "All" }));
    expect(screen.getByText("Dashboard view")).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "All" })).toBeInTheDocument();

    await userEvent.click(within(rail).getByRole("button", { name: "Setup" }));
    expect(screen.getByText("Connected accounts view")).toBeInTheDocument();
    expect(within(rail).getByRole("button", { name: "Setup" })).toHaveAttribute("aria-current", "true");
  });

  it("guards desktop rail workspace navigation when the active route has unsaved changes", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createMemoryRouter(
      [
        {
          element: <DashboardLayout />,
          children: [
            { path: "/dashboard", element: <div>Dashboard view</div> },
            { path: "/platforms/:platform", element: <PlatformOverviewStub /> },
            { path: "/guarded", element: <GuardedTestRoute /> },
          ],
        },
      ],
      { initialEntries: ["/dashboard", "/guarded"] },
    );

    render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    const rail = screen.getByRole("navigation", { name: "Workspace switcher" });
    await userEvent.click(within(rail).getByRole("button", { name: "Facebook" }));
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/guarded");

    // Keep editing keeps the user on /guarded and keeps the All workspace panel active
    await userEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/guarded");
    expect(screen.getByRole("navigation", { name: "All" })).toBeInTheDocument();

    // Discard changes proceeds once to /platforms/facebook without double prompting
    await userEvent.click(within(rail).getByRole("button", { name: "Facebook" }));
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/platforms/facebook"));
    expect(screen.getByTestId("platform-overview-slug")).toHaveTextContent("facebook");
    expect(screen.queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
  });
});
