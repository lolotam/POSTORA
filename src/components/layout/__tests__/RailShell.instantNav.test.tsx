import { lazy, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RouterProvider, createMemoryRouter, redirect } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { useRegisterShellNavigationGuard } from "@/components/layout/shellChromeHooks";
import { resetWarmedRoutesForTests, routeImportLoaders } from "@/components/layout/routePrefetch";
import { PageTransition } from "@/components/PageTransition";
import { Reveal } from "@/components/fx/Reveal";
import { UnsavedChangesDialog } from "@/components/ui/UnsavedChangesDialog";
import { useUnsavedChangesGuard } from "@/hooks/useUnsavedChangesGuard";
import { useBrandProfileStore } from "@/stores/brandProfileStore";
import { DEFAULT_FLAGS, type FeatureFlags } from "@/hooks/useFeatureFlags";

const viewerState = vi.hoisted(() => ({
  flags: null as FeatureFlags | null,
  flagsLoading: false,
  isAdmin: false,
  accountsError: false,
  refetchAccounts: vi.fn(),
  profiles: [
    { id: "prof-1", user_id: "user-1", name: "Brand One", share_token: null, is_public: false, created_at: "", updated_at: "" },
  ],
  accounts: [
    { id: "acc-fb", user_id: "user-1", platform: "facebook", platform_user_id: "fb1", platform_username: "FB Page", avatar_url: null, is_active: true, connected_at: "", connection_mode: null, updated_at: "", social_profile_id: "prof-1", token_expires_at: null, needs_reauth: false, auth_provider: "native" },
  ],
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

vi.mock("@/hooks/useUserRole", () => ({ useUserRole: () => ({ isAdmin: viewerState.isAdmin }) }));

vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => ({ planName: "Pro", isPro: true, isBusiness: false, isFree: false }),
}));

vi.mock("@/contexts/PublishingContext", () => ({
  usePublishing: () => ({ publishingPosts: [], isPublishing: false }),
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
  return { ...actual, useScheduledPostCount: () => ({ data: 3, isError: false }) };
});

vi.mock("@/components/PublishingStatusWidget", () => ({ PublishingStatusWidget: () => null }));
vi.mock("@/components/CreditBalanceIndicator", () => ({ CreditBalanceIndicator: () => null }));
vi.mock("@/components/NotificationBell", () => ({ NotificationBell: () => <button type="button" aria-label="Notifications" /> }));
vi.mock("@/components/ThemeToggle", () => ({ ThemeToggle: () => <button type="button" aria-label="Theme" /> }));
vi.mock("@/components/LanguageToggle", () => ({ LanguageToggle: () => <button type="button" aria-label="Language" /> }));
vi.mock("@/components/Logo", () => ({ Logo: () => <span>Logo</span> }));

// Keep the prefetch allowlist's chunks cheap: these are the real modules routePrefetch imports.
vi.mock("@/pages/Dashboard", () => ({ default: () => <div>Prefetched dashboard chunk</div> }));
vi.mock("@/pages/Calendar", () => ({ default: () => <div>Prefetched calendar chunk</div> }));
vi.mock("@/pages/ScheduledPosts", () => ({ default: () => <div>Prefetched scheduled chunk</div> }));
vi.mock("@/pages/History", () => ({ default: () => <div>Prefetched history chunk</div> }));
vi.mock("@/pages/Analytics", () => ({ default: () => <div>Prefetched analytics chunk</div> }));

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

function MotionTestRoute() {
  return (
    <PageTransition>
      <Reveal delay={240}>
        <span>Motion page body</span>
      </Reveal>
    </PageTransition>
  );
}

function renderShell(initialEntries = ["/dashboard"], dashboardElement = <div>Dashboard view</div>) {
  // A fresh lazy component per render: a module-level one leaked its resolver across
  // tests, so the pending-highlight handover only passed in file order.
  let releaseLazyPage: (() => void) | null = null;
  const LazyTestPage = lazy(
    () =>
      new Promise<{ default: () => JSX.Element }>((resolve) => {
        releaseLazyPage = () => resolve({ default: () => <div>Lazy calendar view</div> });
      }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(
    [
      {
        element: <DashboardLayout />,
        children: [
          { path: "/dashboard", element: dashboardElement },
          { path: "/calendar", element: <LazyTestPage /> },
          // A loader redirect bounces straight back to /dashboard before any /scheduled
          // location can commit: same pathname + search, fresh location.key.
          { path: "/scheduled", loader: () => redirect("/dashboard"), element: null },
          { path: "/motion", element: <MotionTestRoute /> },
        ],
      },
    ],
    { initialEntries },
  );
  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return {
    router,
    releaseLazyPage: () => {
      releaseLazyPage?.();
      releaseLazyPage = null;
    },
    ...view,
  };
}

/** Active panel entries carry the accent foreground; inactive ones carry the muted foreground. */
function isHighlighted(link: HTMLElement) {
  return link.className.includes("text-sidebar-accent-foreground");
}

function panelLink(name: string | RegExp) {
  return within(screen.getByRole("navigation", { name: "All" })).getByRole("link", { name });
}

describe("RailShell instant navigation", () => {
  beforeEach(() => {
    viewerState.flags = { ...DEFAULT_FLAGS };
    viewerState.flagsLoading = false;
    viewerState.isAdmin = false;
    viewerState.accountsError = false;
    viewerState.refetchAccounts.mockReset();
    resetWarmedRoutesForTests();
    localStorage.clear();
    useBrandProfileStore.setState({ byUser: {} });
  });

  it("warms an allowlisted route chunk on hover and on focus, and nothing else", () => {
    const loaderPaths = Object.keys(routeImportLoaders) as (keyof typeof routeImportLoaders)[];
    const loaderSpies = loaderPaths.map((path) => vi.spyOn(routeImportLoaders, path));
    try {
      renderShell(["/dashboard"]);

      // The Scheduled entry also renders its count badge, so match on the label prefix.
      fireEvent.mouseEnter(panelLink(/^Scheduled/));
      expect(loaderSpies[loaderPaths.indexOf("/scheduled")]).toHaveBeenCalledTimes(1);

      fireEvent.focus(panelLink("Analytics Overview"));
      expect(loaderSpies[loaderPaths.indexOf("/analytics")]).toHaveBeenCalledTimes(1);

      // A route outside the allowlist must not load anything.
      loaderSpies.forEach((spy) => spy.mockClear());
      fireEvent.mouseEnter(panelLink("Create Post"));
      fireEvent.focus(panelLink("Create Post"));
      loaderSpies.forEach((spy) => expect(spy).not.toHaveBeenCalled());
    } finally {
      loaderSpies.forEach((spy) => spy.mockRestore());
    }
  });

  it("highlights a clicked entry while its route chunk loads, then hands over to aria-current", async () => {
    const { router, releaseLazyPage } = renderShell(["/dashboard"]);
    expect(isHighlighted(panelLink("Calendar"))).toBe(false);
    expect(panelLink("Calendar")).not.toHaveAttribute("aria-current");

    await userEvent.click(panelLink("Calendar"));

    // The router has not committed: the shell still renders the old page and the old location.
    expect(screen.getByText("Dashboard view")).toBeInTheDocument();
    expect(isHighlighted(panelLink("Calendar"))).toBe(true);
    expect(isHighlighted(panelLink("Dashboard"))).toBe(false);
    expect(panelLink("Dashboard")).toHaveAttribute("aria-current", "page");
    expect(panelLink("Calendar")).not.toHaveAttribute("aria-current");

    releaseLazyPage();
    expect(await screen.findByText("Lazy calendar view")).toBeInTheDocument();
    await waitFor(() => expect(panelLink("Calendar")).toHaveAttribute("aria-current", "page"));
    expect(router.state.location.pathname).toBe("/calendar");

    // Navigating on drops the earlier pending highlight: only the committed route stays active.
    await userEvent.click(panelLink("Dashboard"));
    await waitFor(() => expect(panelLink("Dashboard")).toHaveAttribute("aria-current", "page"));
    expect(isHighlighted(panelLink("Calendar"))).toBe(false);
  });

  it("clears the pending highlight when a route redirects back to the same pathname and search", async () => {
    const { router } = renderShell(["/dashboard"]);
    const initialKey = router.state.location.key;

    // Record every committed pathname: the loader redirect never commits /scheduled, so the
    // only signal distinguishing the landing entry from the initial one is location.key.
    const observedPathnames: string[] = [];
    const unsubscribe = router.subscribe((state) => observedPathnames.push(state.location.pathname));

    try {
      await userEvent.click(panelLink(/^Scheduled/));

      // The /scheduled route bounced straight back to /dashboard: same pathname and search,
      // but a fresh location.key — which must still clear the optimistic highlight. The
      // rendered highlight is polled here too: router.state.location moves before the
      // router's React transition commits and RailShell's effect clears pendingEntryPath.
      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/dashboard");
        expect(router.state.location.key).not.toBe(initialKey);
        expect(isHighlighted(panelLink(/^Scheduled/))).toBe(false);
        expect(isHighlighted(panelLink("Dashboard"))).toBe(true);
      });
      expect(observedPathnames).not.toContain("/scheduled");
      expect(screen.getByText("Dashboard view")).toBeInTheDocument();
      expect(isHighlighted(panelLink(/^Scheduled/))).toBe(false);
      expect(isHighlighted(panelLink("Dashboard"))).toBe(true);
      expect(panelLink("Dashboard")).toHaveAttribute("aria-current", "page");
      expect(panelLink(/^Scheduled/)).not.toHaveAttribute("aria-current");
    } finally {
      unsubscribe();
    }
  });

  it.each([
    ["ctrl", { ctrlKey: true }],
    ["meta", { metaKey: true }],
    ["shift", { shiftKey: true }],
    ["alt", { altKey: true }],
    ["middle-button", { button: 1 }],
  ])("leaves a %s-modified click unhighlighted and unnavigated", (_label, init) => {
    renderShell(["/dashboard"]);

    fireEvent.click(panelLink("Calendar"), init);

    expect(isHighlighted(panelLink("Calendar"))).toBe(false);
    expect(screen.getByText("Dashboard view")).toBeInTheDocument();
  });

  it("leaves an already-cancelled click unhighlighted and unnavigated", () => {
    renderShell(["/dashboard"]);

    const cancelled = new MouseEvent("click", { bubbles: true, cancelable: true });
    cancelled.preventDefault();
    fireEvent(panelLink("Calendar"), cancelled);

    expect(isHighlighted(panelLink("Calendar"))).toBe(false);
    expect(screen.getByText("Dashboard view")).toBeInTheDocument();
  });

  it("leaves a guard-blocked click unhighlighted until the user keeps editing or discards", async () => {
    const { releaseLazyPage } = renderShell(["/dashboard"], <GuardedTestRoute />);
    expect(screen.getByText("Guarded view")).toBeInTheDocument();

    await userEvent.click(panelLink("Calendar"));
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    // The open dialog hides the shell from the accessibility tree, so read the link from the DOM.
    const blockedLink = document.querySelector('a[href="/calendar"]') as HTMLElement;
    expect(isHighlighted(blockedLink)).toBe(false);

    // Keeping the edits cancels the navigation: /dashboard stays active, /calendar stays unhighlighted.
    await userEvent.click(screen.getByRole("button", { name: /keep editing/i }));
    expect(screen.getByText("Guarded view")).toBeInTheDocument();
    expect(isHighlighted(panelLink("Calendar"))).toBe(false);
    expect(panelLink("Dashboard")).toHaveAttribute("aria-current", "page");
    expect(isHighlighted(panelLink("Dashboard"))).toBe(true);

    // A second click that the user confirms with Discard finally navigates.
    await userEvent.click(panelLink("Calendar"));
    expect(await screen.findByText(/you have unsaved changes/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /discard changes/i }));

    releaseLazyPage();
    expect(await screen.findByText("Lazy calendar view")).toBeInTheDocument();
    await waitFor(() => expect(panelLink("Calendar")).toHaveAttribute("aria-current", "page"));
    expect(isHighlighted(panelLink("Calendar"))).toBe(true);
    expect(panelLink("Dashboard")).not.toHaveAttribute("aria-current");
    expect(isHighlighted(panelLink("Dashboard"))).toBe(false);
  });

  it("renders a routed page inside the shell with no fade and no Reveal delay", async () => {
    renderShell(["/motion"]);

    const body = await screen.findByText("Motion page body");
    const reveal = body.parentElement as HTMLElement;
    const pageWrapper = reveal.parentElement as HTMLElement;

    expect(reveal.className).toContain("opacity-100");
    expect(reveal.className).not.toContain("opacity-0");
    expect(reveal.className).not.toContain("duration-700");
    expect(reveal).not.toHaveAttribute("style");
    expect(pageWrapper.className).not.toContain("animate-fade-in");
  });
});
