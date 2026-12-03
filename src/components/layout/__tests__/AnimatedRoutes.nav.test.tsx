import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AnimatedRoutes } from "@/components/AnimatedRoutes";
import { DEFAULT_FLAGS, type FeatureFlags } from "@/hooks/useFeatureFlags";
import { allFlagsEnabled } from "@/components/layout/__tests__/featureFlagFixtures";

const viewerState = vi.hoisted(() => ({
  flags: null as FeatureFlags | null,
  flagsLoading: false,
  isAdmin: false,
  user: { id: "user-1" } as { id: string } | null,
}));

vi.mock("@/i18n", () => ({}));

vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (_key: string, fallback?: string) => (typeof fallback === "string" ? fallback : _key),
      i18n: { language: "en", dir: () => "ltr" },
    }),
    Trans: ({ defaults }: { defaults?: string }) => defaults ?? null,
  };
});

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    user: viewerState.user,
    session: viewerState.user ? { user: viewerState.user } : null,
    profile: { id: "user-1", full_name: "Ada", email: "ada@example.com" },
    isLoading: false,
    signOut: vi.fn(),
    refreshProfile: vi.fn(),
  }),
}));

vi.mock("@/hooks/useUserRole", () => ({
  useUserRole: () => ({ isAdmin: viewerState.isAdmin }),
}));

vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => ({ planName: "Free", planSlug: "free", isPro: false, isBusiness: false, isFree: true, isSubscribed: false }),
}));

vi.mock("@/contexts/PublishingContext", () => ({
  usePublishing: () => ({ publishingPosts: [], isPublishing: false }),
}));

vi.mock("@/hooks/useSocialProfiles", () => ({
  useSocialProfiles: () => ({
    data: [{ id: "prof-1", user_id: "user-1", name: "Main", share_token: null, is_public: false, created_at: "", updated_at: "" }],
    isLoading: false,
  }),
  useEnsureDefaultProfile: () => ({ mutateAsync: vi.fn().mockResolvedValue("prof-1") }),
}));

vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({ data: [], isLoading: false, refetch: vi.fn() }),
}));

vi.mock("@/hooks/usePosts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/usePosts")>();
  return {
    ...actual,
    useScheduledPostCount: () => ({ data: 0, isError: false }),
    usePostsWithResults: () => ({ data: [], isLoading: false }),
  };
});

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
vi.mock("@/components/Logo", () => ({ Logo: () => <span>Logo</span> }));

// Stub heavy page bundles so the real AnimatedRoutes, DashboardLayout, RailShell,
// WhatsAppLayout, WhatsAppDashboard ?tab= resolver, WhatsAppAiAgent, UnifiedInboxesPage
// ?platform=threads redirect, and BrandIntelligencePost state guard run deterministically.
vi.mock("@/pages/Dashboard", () => ({ default: () => <div data-testid="page-dashboard">Dashboard page</div> }));
vi.mock("@/pages/CreatePost", () => ({ default: () => <div data-testid="page-post">CreatePost page</div> }));
vi.mock("@/pages/Calendar", () => ({ default: () => <div data-testid="page-calendar">Calendar page</div> }));
vi.mock("@/pages/ScheduledPosts", () => ({ default: () => <div data-testid="page-scheduled">Scheduled page</div> }));
vi.mock("@/pages/History", () => ({ default: () => <div data-testid="page-history">History page</div> }));
vi.mock("@/pages/SmartScheduling", () => ({ default: () => <div data-testid="page-smart-scheduling">SmartScheduling page</div> }));
vi.mock("@/pages/MediaLibrary", () => ({ default: () => <div data-testid="page-media">Media page</div> }));
vi.mock("@/pages/Templates", () => ({ default: () => <div data-testid="page-templates">Templates page</div> }));
vi.mock("@/pages/CanvasPage", () => ({ default: () => <div data-testid="page-canvas">Canvas page</div> }));
vi.mock("@/pages/comments/CommentManagerPage", () => ({
  default: ({ lockedPlatform }: { lockedPlatform?: string }) => (
    <div data-testid="page-comments" data-locked-platform={lockedPlatform ?? ""}>
      Comments page
    </div>
  ),
}));
vi.mock("@/pages/HumanAgentMode", () => ({ default: () => <div data-testid="page-human-agent">HumanAgent page</div> }));
vi.mock("@/pages/automation/AudiencePage", () => ({ default: () => <div data-testid="page-audience">Audience page</div> }));
vi.mock("@/pages/automation/UnifiedAgentSetupPage", () => ({
  default: ({ lockedPlatform }: { lockedPlatform?: string }) => (
    <div data-testid="page-agents" data-locked-platform={lockedPlatform ?? ""}>
      UnifiedAgentSetup page
    </div>
  ),
}));
vi.mock("@/pages/automation/CommentWorkflowPage", () => ({ default: () => <div data-testid="page-comment-workflow">CommentWorkflow page</div> }));
vi.mock("@/pages/automation/AutomationHub", () => ({ default: () => <div data-testid="page-automation-hub">AutomationHub page</div> }));
vi.mock("@/pages/Analytics", () => ({ default: () => <div data-testid="page-analytics">Analytics page</div> }));
vi.mock("@/pages/analytics/FacebookAnalytics", () => ({ default: () => <div data-testid="page-fb-analytics">FB Analytics page</div> }));
vi.mock("@/pages/analytics/InstagramAnalytics", () => ({ default: ({ defaultTab }: { defaultTab?: string }) => <div data-testid="page-ig-analytics">IG Analytics {defaultTab ?? "overview"}</div> }));
vi.mock("@/pages/analytics/ThreadsAnalytics", () => ({ default: () => <div data-testid="page-threads-analytics">Threads Analytics page</div> }));
vi.mock("@/pages/analytics/TikTokAnalytics", () => ({ default: () => <div data-testid="page-tiktok-analytics">TikTok Analytics page</div> }));
vi.mock("@/pages/analytics/YouTubeAnalytics", () => ({ default: () => <div data-testid="page-youtube-analytics">YouTube Analytics page</div> }));
vi.mock("@/pages/AdManager", () => ({ default: () => <div data-testid="page-ad-manager">AdManager page</div> }));
vi.mock("@/pages/AdAnalytics", () => ({ default: () => <div data-testid="page-ad-analytics">AdAnalytics page</div> }));
vi.mock("@/pages/LeadsCRM", () => ({ default: () => <div data-testid="page-leads-crm">LeadsCRM page</div> }));
vi.mock("@/pages/messaging/ThreadsMentions", () => ({
  default: () => <div data-testid="page-threads-mentions">ThreadsMentions page</div>,
}));
vi.mock("@/pages/messaging/FacebookMessaging", () => ({ default: () => <div data-testid="page-fb-messaging">FacebookMessaging page</div> }));
vi.mock("@/pages/messaging/InstagramMessaging", () => ({ default: () => <div data-testid="page-ig-messaging">InstagramMessaging page</div> }));
vi.mock("@/pages/youtube/YouTubeManagementPage", () => ({ default: () => <div data-testid="page-youtube-channel">YouTubeManagement page</div> }));
vi.mock("@/pages/youtube/YouTubeBenchmarkPage", () => ({ default: () => <div data-testid="page-youtube-benchmark">YouTubeBenchmark page</div> }));
vi.mock("@/pages/WhatsAppShop", () => ({ default: () => <div data-testid="page-whatsapp-shop">WhatsAppShop page</div> }));
vi.mock("@/pages/Profiles", () => ({ default: () => <div data-testid="page-profiles">Profiles page</div> }));
vi.mock("@/pages/ConnectionHealth", () => ({ default: () => <div data-testid="page-health">ConnectionHealth page</div> }));
vi.mock("@/pages/Settings", () => ({ default: () => <div data-testid="page-settings">Settings page</div> }));
vi.mock("@/pages/Credits", () => ({ default: () => <div data-testid="page-credits">Credits page</div> }));
vi.mock("@/pages/WhatsNew", () => ({ default: () => <div data-testid="page-whats-new">WhatsNew page</div> }));
vi.mock("@/pages/BlogPostDetail", () => ({ default: () => <div data-testid="page-blog-detail">BlogPostDetail page</div> }));
vi.mock("@/pages/ApiKeys", () => ({ default: () => <div data-testid="page-api-keys">ApiKeys page</div> }));
vi.mock("@/pages/UploadLimits", () => ({ default: () => <div data-testid="page-upload-limits">UploadLimits page</div> }));
vi.mock("@/pages/Pricing", () => ({ default: () => <div data-testid="page-pricing">Pricing page</div> }));
vi.mock("@/pages/Contact", () => ({ default: () => <div data-testid="page-contact">Contact page</div> }));
vi.mock("@/pages/Privacy", () => ({ default: () => <div data-testid="page-privacy">Privacy page</div> }));
vi.mock("@/pages/admin/AdminDashboard", () => ({ default: () => <div data-testid="page-admin">Admin page</div> }));
vi.mock("@/pages/platforms/PlatformOverviewPage", () => ({ default: () => <div data-testid="page-platform-overview">PlatformOverview page</div> }));
vi.mock("@/pages/platforms/OtherChannels", () => ({ default: () => <div data-testid="page-other-channels">OtherChannels page</div> }));

// Keep real routing behaviour for UnifiedInboxesPage (?platform=threads), WhatsAppDashboard (?tab=),
// WhatsAppAiAgent, and BrandIntelligencePost (missing location.state -> /brand-intelligence).
vi.mock("@/pages/whatsapp/Setup", () => ({ default: () => <div data-testid="page-whatsapp-setup">WhatsAppSetup page</div> }));
vi.mock("@/pages/whatsapp/Conversations", () => ({ default: () => <div data-testid="page-wa-conversations">WhatsAppConversations page</div> }));
vi.mock("@/pages/whatsapp/Contacts", () => ({ default: () => <div data-testid="page-wa-contacts">WhatsAppContacts page</div> }));
vi.mock("@/pages/whatsapp/Pipelines", () => ({ default: () => <div data-testid="page-wa-pipelines">WhatsAppPipelines page</div> }));
vi.mock("@/pages/whatsapp/Templates", () => ({ default: () => <div data-testid="page-wa-templates">WhatsAppTemplates page</div> }));
vi.mock("@/pages/whatsapp/Broadcasts", () => ({ default: () => <div data-testid="page-wa-broadcasts">WhatsAppBroadcasts page</div> }));
vi.mock("@/pages/whatsapp/Analytics", () => ({ default: () => <div data-testid="page-wa-analytics">WhatsAppAnalytics page</div> }));
vi.mock("@/pages/whatsapp/QuickReplies", () => ({ default: () => <div data-testid="page-wa-quick-replies">WhatsAppQuickReplies page</div> }));
vi.mock("@/pages/whatsapp/Agents", () => ({ default: () => <div data-testid="page-wa-agents">WhatsAppAgents page</div> }));
vi.mock("@/pages/whatsapp/BusinessProfile", () => ({ default: () => <div data-testid="page-wa-profile">WhatsAppBusinessProfile page</div> }));
vi.mock("@/pages/whatsapp/Scheduled", () => ({ default: () => <div data-testid="page-wa-scheduled">WhatsAppScheduled page</div> }));
vi.mock("@/pages/whatsapp/ResponseStats", () => ({ default: () => <div data-testid="page-wa-response-stats">WhatsAppResponseStats page</div> }));
vi.mock("@/pages/whatsapp/Catalog", () => ({ default: () => <div data-testid="page-wa-catalog">WhatsAppCatalog page</div> }));
vi.mock("@/pages/whatsapp/Docs", () => ({ default: () => <div data-testid="page-wa-docs">WhatsAppDocs page</div> }));
vi.mock("@/hooks/useMessaging", () => ({ useMessagingAccounts: () => ({ accounts: [], isLoading: false }) }));
vi.mock("@/components/messaging/MessagingInbox", () => ({ MessagingInbox: () => <div>MessagingInbox</div> }));
vi.mock("@/components/messaging/AutomationHandlerCard", () => ({ AutomationHandlerCard: () => null }));
vi.mock("@/features/whatsapp-inbox", () => ({ WhatsAppInboxScreen: () => <div>WhatsAppInboxScreen</div> }));
vi.mock("@/components/whatsapp/WhatsAppWorkspaceProvider", () => ({ WhatsAppWorkspaceProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("@/components/whatsapp/WorkspaceSwitcher", () => ({ WorkspaceSwitcher: () => null }));
vi.mock("@/components/messaging/WhatsAppCoexistenceSetupBanner", () => ({ WhatsAppCoexistenceSetupBanner: () => null }));
vi.mock("@/hooks/useSubscriptionPlans", () => ({ useSubscriptionPlans: () => ({ data: [], isLoading: false }) }));
vi.mock("@/hooks/useTranscription", () => ({
  useTranscription: () => ({ transcript: "", language: null, duration: null, isTranscribing: false, error: null, transcribe: vi.fn(), reset: vi.fn() }),
}));
vi.mock("recharts", () => ({
  ResponsiveContainer: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  AreaChart: () => null,
  Area: () => null,
  BarChart: () => null,
  Bar: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
}));

vi.mock("@/integrations/supabase/client", () => {
  const chain = {
    select: () => chain,
    eq: () => chain,
    order: () => chain,
    maybeSingle: async () => ({ data: null, error: null }),
    then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve),
  };
  return {
    supabase: {
      from: () => chain,
    },
  };
});

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <div data-testid="current-location">{`${pathname}${search}`}</div>;
}

function renderAt(initialEntry: string | { pathname: string; search?: string; state?: unknown }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <LocationProbe />
        <AnimatedRoutes />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function expectCurrentShellState(expectedWorkspace: string, expectedEntryPath: string | null) {
  const railButtons = Array.from(document.querySelectorAll('nav[aria-label="Workspace switcher"] button'));
  const currentWorkspaces = railButtons.filter((btn) => btn.getAttribute("aria-current") === "true");
  expect(currentWorkspaces).toHaveLength(1);
  expect(currentWorkspaces[0]).toHaveTextContent(expectedWorkspace);

  const currentLinks = Array.from(document.querySelectorAll('a[aria-current="page"]'));
  if (expectedEntryPath === null) {
    expect(currentLinks).toHaveLength(0);
  } else {
    expect(currentLinks).toHaveLength(1);
    expect(currentLinks[0]).toHaveAttribute("href", expectedEntryPath);
  }
}

describe("AnimatedRoutes + single layout shell navigation", () => {
  beforeEach(() => {
    viewerState.flags = allFlagsEnabled();
    viewerState.flagsLoading = false;
    viewerState.isAdmin = false;
    viewerState.user = { id: "user-1" };
  });

  it.each([
    { url: "/dashboard", testId: "page-dashboard", workspace: "All", entry: "/dashboard" },
    { url: "/post", testId: "page-post", workspace: "All", entry: "/post" },
    { url: "/calendar", testId: "page-calendar", workspace: "All", entry: "/calendar" },
    { url: "/scheduled", testId: "page-scheduled", workspace: "All", entry: "/scheduled" },
    { url: "/history", testId: "page-history", workspace: "All", entry: "/history" },
    { url: "/smart-scheduling", testId: "page-smart-scheduling", workspace: "All", entry: "/smart-scheduling" },
    { url: "/media", testId: "page-media", workspace: "All", entry: "/media" },
    { url: "/templates", testId: "page-templates", workspace: "All", entry: "/templates" },
    { url: "/canvas", testId: "page-canvas", workspace: "All", entry: "/canvas" },
    { url: "/messaging", testId: "page-messaging", text: "WhatsAppInboxScreen", workspace: "All", entry: "/messaging" },
    { url: "/messaging/facebook", testId: "page-fb-messaging", workspace: "Facebook", entry: "/messaging/facebook" },
    { url: "/messaging/instagram", testId: "page-ig-messaging", workspace: "Instagram", entry: "/messaging/instagram" },
    { url: "/comments", testId: "page-comments", lockedPlatform: "", workspace: "All", entry: "/comments" },
    { url: "/human-agent", testId: "page-human-agent", workspace: "All", entry: "/human-agent" },
    { url: "/automation/audience", testId: "page-audience", workspace: "All", entry: "/automation/audience" },
    { url: "/automation/agents?platform=facebook", testId: "page-agents", lockedPlatform: "", workspace: "All", entry: "/automation/agents?platform=facebook" },
    { url: "/automation/comment-workflow", testId: "page-comment-workflow", workspace: "All", entry: "/automation/comment-workflow" },
    { url: "/analytics", testId: "page-analytics", workspace: "All", entry: "/analytics" },
    { url: "/platforms/facebook", testId: "page-platform-overview", workspace: "Facebook", entry: "/platforms/facebook" },
    { url: "/platforms/facebook/comments", testId: "page-comments", lockedPlatform: "facebook", workspace: "Facebook", entry: "/platforms/facebook/comments" },
    { url: "/platforms/facebook/agent", testId: "page-agents", lockedPlatform: "facebook", workspace: "Facebook", entry: "/platforms/facebook/agent" },
    { url: "/analytics/facebook", testId: "page-fb-analytics", workspace: "Facebook", entry: "/analytics/facebook" },
    { url: "/ad-manager", testId: "page-ad-manager", workspace: "Facebook", entry: "/ad-manager" },
    { url: "/ad-analytics", testId: "page-ad-analytics", workspace: "Facebook", entry: "/ad-analytics" },
    { url: "/leads-crm", testId: "page-leads-crm", workspace: "Facebook", entry: "/leads-crm" },
    { url: "/platforms/instagram", testId: "page-platform-overview", workspace: "Instagram", entry: "/platforms/instagram" },
    { url: "/platforms/instagram/comments", testId: "page-comments", lockedPlatform: "instagram", workspace: "Instagram", entry: "/platforms/instagram/comments" },
    { url: "/platforms/instagram/agent", testId: "page-agents", lockedPlatform: "instagram", workspace: "Instagram", entry: "/platforms/instagram/agent" },
    { url: "/analytics/instagram", testId: "page-ig-analytics", workspace: "Instagram", entry: "/analytics/instagram" },
    { url: "/analytics/instagram/performance", testId: "page-ig-analytics", workspace: "Instagram", entry: "/analytics/instagram" },
    { url: "/platforms/threads", testId: "page-platform-overview", workspace: "Threads", entry: "/platforms/threads" },
    { url: "/messaging/thread", testId: "page-threads-mentions", workspace: "Threads", entry: "/messaging/thread" },
    { url: "/platforms/threads/agent", testId: "page-agents", lockedPlatform: "threads", workspace: "Threads", entry: "/platforms/threads/agent" },
    { url: "/analytics/threads", testId: "page-threads-analytics", workspace: "Threads", entry: "/analytics/threads" },
    { url: "/platforms/tiktok", testId: "page-platform-overview", workspace: "TikTok", entry: "/platforms/tiktok" },
    { url: "/analytics/tiktok", testId: "page-tiktok-analytics", workspace: "TikTok", entry: "/analytics/tiktok" },
    { url: "/platforms/youtube", testId: "page-platform-overview", workspace: "YouTube", entry: "/platforms/youtube" },
    { url: "/youtube", testId: "page-youtube-channel", workspace: "YouTube", entry: "/youtube" },
    { url: "/platforms/youtube/comments", testId: "page-comments", lockedPlatform: "youtube", workspace: "YouTube", entry: "/platforms/youtube/comments" },
    { url: "/platforms/youtube/agent", testId: "page-agents", lockedPlatform: "youtube", workspace: "YouTube", entry: "/platforms/youtube/agent" },
    { url: "/analytics/youtube", testId: "page-youtube-analytics", workspace: "YouTube", entry: "/analytics/youtube" },
    { url: "/youtube/benchmark", testId: "page-youtube-benchmark", workspace: "YouTube", entry: "/youtube/benchmark" },
    { url: "/platforms/whatsapp", testId: "page-platform-overview", workspace: "WhatsApp", entry: "/platforms/whatsapp" },
    { url: "/platforms/whatsapp/agent", testId: "page-agents", lockedPlatform: "whatsapp", workspace: "WhatsApp", entry: "/platforms/whatsapp/agent" },
    { url: "/whatsapp-shop", testId: "page-whatsapp-shop", workspace: "WhatsApp", entry: "/whatsapp-shop" },
    { url: "/messaging/whatsapp", text: "WhatsApp Command Center", workspace: "WhatsApp", entry: "/messaging/whatsapp" },
    { url: "/messaging/whatsapp/conversations", testId: "page-wa-conversations", workspace: "WhatsApp", entry: "/messaging/whatsapp/conversations" },
    { url: "/messaging/whatsapp/contacts", testId: "page-wa-contacts", workspace: "WhatsApp", entry: "/messaging/whatsapp/contacts" },
    { url: "/messaging/whatsapp/pipelines", testId: "page-wa-pipelines", workspace: "WhatsApp", entry: "/messaging/whatsapp/pipelines" },
    { url: "/messaging/whatsapp/templates", testId: "page-wa-templates", workspace: "WhatsApp", entry: "/messaging/whatsapp/templates" },
    { url: "/messaging/whatsapp/broadcasts", testId: "page-wa-broadcasts", workspace: "WhatsApp", entry: "/messaging/whatsapp/broadcasts" },
    { url: "/messaging/whatsapp/analytics", testId: "page-wa-analytics", workspace: "WhatsApp", entry: "/messaging/whatsapp/analytics" },
    { url: "/messaging/whatsapp/quick-replies", testId: "page-wa-quick-replies", workspace: "WhatsApp", entry: "/messaging/whatsapp/quick-replies" },
    { url: "/messaging/whatsapp/agents", testId: "page-wa-agents", workspace: "WhatsApp", entry: "/messaging/whatsapp/agents" },
    { url: "/messaging/whatsapp/profile", testId: "page-wa-profile", workspace: "WhatsApp", entry: "/messaging/whatsapp/profile" },
    { url: "/messaging/whatsapp/scheduled", testId: "page-wa-scheduled", workspace: "WhatsApp", entry: "/messaging/whatsapp/scheduled" },
    { url: "/messaging/whatsapp/response-stats", testId: "page-wa-response-stats", workspace: "WhatsApp", entry: "/messaging/whatsapp/response-stats" },
    { url: "/messaging/whatsapp/catalog", testId: "page-wa-catalog", workspace: "WhatsApp", entry: "/messaging/whatsapp/catalog" },
    { url: "/messaging/whatsapp/setup", testId: "page-whatsapp-setup", workspace: "WhatsApp", entry: "/messaging/whatsapp/setup" },
    { url: "/messaging/whatsapp/docs", testId: "page-wa-docs", workspace: "WhatsApp", entry: "/messaging/whatsapp/docs" },
    { url: "/profiles", testId: "page-profiles", workspace: "Setup", entry: "/profiles" },
    { url: "/connection-health", testId: "page-health", workspace: "Setup", entry: "/connection-health" },
    { url: "/platforms/other", testId: "page-other-channels", workspace: "Setup", entry: "/platforms/other" },
    { url: "/settings", testId: "page-settings", workspace: "Setup", entry: "/settings" },
    { url: "/Settings/", testId: "page-settings", workspace: "Setup", entry: "/settings" },
    { url: "/profile", testId: "page-settings", workspace: "Setup", entry: "/settings" },
    { url: "/credits", testId: "page-credits", workspace: "Setup", entry: "/credits" },
    { url: "/whats-new", testId: "page-whats-new", workspace: "Setup", entry: "/whats-new" },
    { url: "/whats-new/post-1", testId: "page-blog-detail", workspace: "Setup", entry: "/whats-new" },
    { url: "/api-keys", testId: "page-api-keys", workspace: "Setup", entry: "/api-keys" },
    { url: "/upload-limits", testId: "page-upload-limits", workspace: "Setup", entry: "/upload-limits" },
  ])("marks $workspace › $entry as current on $url", async ({ url, testId, text, lockedPlatform, workspace, entry }) => {
    renderAt(url);
    if (text) {
      expect(await screen.findByText(text)).toBeInTheDocument();
    } else {
      const pageEl = await screen.findByTestId(testId);
      expect(pageEl).toBeInTheDocument();
      if (lockedPlatform !== undefined) {
        expect(pageEl).toHaveAttribute("data-locked-platform", lockedPlatform);
      }
    }
    expectCurrentShellState(workspace, entry);
  });

  it.each([
    { from: "/brand-intelligence", expectedUrl: "/analytics/instagram", expectedTestId: "page-ig-analytics", workspace: "Instagram", entry: "/analytics/instagram" },
    { from: "/threads", expectedUrl: "/analytics/threads", expectedTestId: "page-threads-analytics", workspace: "Threads", entry: "/analytics/threads" },
    { from: "/inbox", expectedUrl: "/messaging", expectedText: "WhatsAppInboxScreen", workspace: "All", entry: "/messaging" },
    { from: "/inboxes", expectedUrl: "/messaging", expectedText: "WhatsAppInboxScreen", workspace: "All", entry: "/messaging" },
    { from: "/messaging?platform=threads", expectedUrl: "/messaging/thread", expectedTestId: "page-threads-mentions", workspace: "Threads", entry: "/messaging/thread" },
    { from: "/messaging/threads", expectedUrl: "/messaging/thread", expectedTestId: "page-threads-mentions", workspace: "Threads", entry: "/messaging/thread" },
    { from: "/messaging/comments", expectedUrl: "/comments", expectedTestId: "page-comments", workspace: "All", entry: "/comments" },
    { from: "/leads", expectedUrl: "/leads-crm", expectedTestId: "page-leads-crm", workspace: "Facebook", entry: "/leads-crm" },
  ])("resolves existing redirect $from -> $expectedUrl and marks $workspace / $entry", async ({ from, expectedUrl, expectedTestId, expectedText, workspace, entry }) => {
    renderAt(from);
    if (expectedText) {
      expect(await screen.findByText(expectedText, {}, { timeout: 10000 })).toBeInTheDocument();
    } else {
      expect(await screen.findByTestId(expectedTestId!, {}, { timeout: 10000 })).toBeInTheDocument();
    }
    await waitFor(() => expect(screen.getByTestId("current-location").textContent).toBe(expectedUrl));
    expectCurrentShellState(workspace, entry);
  });

  describe("step 8 automation redirects", () => {
    const AUTOMATION_ROUTES = [
      "/automation",
      "/automation-hub",
      "/automation/messaging",
      "/automation/comments",
    ] as const;

    it.each(AUTOMATION_ROUTES)(
      "redirects %s to the first enabled agent platform and marks All / Agent Setup current",
      async (fromUrl) => {
        viewerState.flags = allFlagsEnabled();
        renderAt(fromUrl);
        expect(await screen.findByTestId("page-agents", {}, { timeout: 10000 })).toBeInTheDocument();
        await waitFor(() =>
          expect(screen.getByTestId("current-location").textContent).toBe("/automation/agents?platform=facebook"),
        );
        expectCurrentShellState("All", "/automation/agents?platform=facebook");
      },
    );

    it.each([
      { flag: "msgInstagram" as const, expectedUrl: "/automation/agents?platform=instagram" },
      { flag: "msgWhatsapp" as const, expectedUrl: "/automation/agents?platform=whatsapp" },
      { flag: "msgThreads" as const, expectedUrl: "/automation/agents?platform=threads" },
      { flag: "youtubeComments" as const, expectedUrl: "/automation/agents?platform=youtube" },
    ])("follows agent platform priority order when only $flag is enabled", async ({ flag, expectedUrl }) => {
      viewerState.flags = { ...DEFAULT_FLAGS, [flag]: true };
      renderAt("/automation/messaging");
      expect(await screen.findByTestId("page-agents", {}, { timeout: 10000 })).toBeInTheDocument();
      await waitFor(() => expect(screen.getByTestId("current-location").textContent).toBe(expectedUrl));
      expectCurrentShellState("All", expectedUrl);
    });

    it.each(AUTOMATION_ROUTES)(
      "lands %s on /automation hub (never /dashboard) with no current entry when all agent flags are off",
      async (fromUrl) => {
        viewerState.flags = { ...DEFAULT_FLAGS };
        renderAt(fromUrl);
        expect(await screen.findByTestId("page-automation-hub", {}, { timeout: 10000 })).toBeInTheDocument();
        await waitFor(() => expect(screen.getByTestId("current-location").textContent).toBe("/automation"));
        expectCurrentShellState("All", null);
      },
    );

    it.each(
      AUTOMATION_ROUTES.flatMap((fromUrl) => [
        {
          fromUrl,
          label: "enabled",
          resolvedFlags: { ...DEFAULT_FLAGS, msgInstagram: true },
          expectedUrl: "/automation/agents?platform=instagram",
          expectedTestId: "page-agents",
          expectedEntry: "/automation/agents?platform=instagram" as string | null,
        },
        {
          fromUrl,
          label: "disabled",
          resolvedFlags: { ...DEFAULT_FLAGS },
          expectedUrl: "/automation",
          expectedTestId: "page-automation-hub",
          expectedEntry: null as string | null,
        },
      ]),
    )(
      "waits while flags load on $fromUrl before resolving ($label -> $expectedUrl)",
      async ({ fromUrl, resolvedFlags, expectedUrl, expectedTestId, expectedEntry }) => {
        viewerState.flagsLoading = true;
        viewerState.flags = resolvedFlags;

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const { rerender } = render(
          <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={[fromUrl]}>
              <LocationProbe />
              <AnimatedRoutes />
            </MemoryRouter>
          </QueryClientProvider>,
        );

        expect(await screen.findByRole("status")).toBeInTheDocument();
        expect(screen.getByTestId("current-location").textContent).toBe(fromUrl);

        viewerState.flagsLoading = false;
        rerender(
          <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={[fromUrl]}>
              <LocationProbe />
              <AnimatedRoutes />
            </MemoryRouter>
          </QueryClientProvider>,
        );

        expect(await screen.findByTestId(expectedTestId, {}, { timeout: 10000 })).toBeInTheDocument();
        await waitFor(() => expect(screen.getByTestId("current-location").textContent).toBe(expectedUrl));
        expectCurrentShellState("All", expectedEntry);
      },
    );
  });

  it("keeps shell mount and collapsed panel state intact across navigation in one router", async () => {
    renderAt("/dashboard");
    expect(await screen.findByTestId("page-dashboard")).toBeInTheDocument();
    expectCurrentShellState("All", "/dashboard");

    // Collapse the desktop panel in the mounted shell
    await userEvent.click(screen.getByRole("button", { name: "Hide navigation panel" }));
    expect(screen.getByRole("button", { name: "Show navigation panel" })).toHaveAttribute("aria-expanded", "false");

    // Navigate via Ctrl+K inside the same router instance
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const searchInput = await screen.findByPlaceholderText("Jump to a page...");
    await userEvent.type(searchInput, "Settings");
    await userEvent.click(screen.getByText("Settings"));

    expect(await screen.findByTestId("page-settings")).toBeInTheDocument();
    expect(screen.getByTestId("current-location").textContent).toBe("/settings");
    // Panel stayed collapsed AND the rail selection moved from All to Setup without remounting
    expect(screen.getByRole("button", { name: "Show navigation panel" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: "Setup" })).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("button", { name: "All" })).not.toHaveAttribute("aria-current", "true");
  });

  it("handles /brand-intelligence/post/:id both with router state and cold without state", async () => {
    const { unmount } = renderAt({
      pathname: "/brand-intelligence/post/p-123",
      state: {
        platform: "instagram",
        post: {
          id: "p-123",
          caption: "Reel",
          mediaType: "REEL",
          timestamp: "2026-01-01T00:00:00Z",
          likesCount: 10,
          commentsCount: 2,
          engagementScore: 12,
        },
      },
    });
    expect(await screen.findByText("Reel")).toBeInTheDocument();
    expect(screen.getByTestId("current-location").textContent).toBe("/brand-intelligence/post/p-123");
    expectCurrentShellState("Instagram", "/analytics/instagram");
    unmount();

    // Cold URL without router state redirects to /brand-intelligence -> /analytics/instagram
    renderAt("/brand-intelligence/post/p-123");
    expect(await screen.findByTestId("page-ig-analytics")).toBeInTheDocument();
    expect(screen.getByTestId("current-location").textContent).toBe("/analytics/instagram");
    expectCurrentShellState("Instagram", "/analytics/instagram");
  });

  const WHATSAPP_CHILD_REDIRECTS = [
    { from: "/messaging/whatsapp/auto-replies", expectedUrl: "/platforms/whatsapp/agent?surface=dms", expectedTestId: "page-agents", workspace: "WhatsApp", entry: "/platforms/whatsapp/agent" },
    { from: "/messaging/whatsapp/automation", expectedUrl: "/platforms/whatsapp/agent?surface=dms", expectedTestId: "page-agents", workspace: "WhatsApp", entry: "/platforms/whatsapp/agent" },
    { from: "/messaging/whatsapp/ai-agent", expectedUrl: "/platforms/whatsapp/agent?surface=dms", expectedTestId: "page-agents", workspace: "WhatsApp", entry: "/platforms/whatsapp/agent" },
    { from: "/messaging/whatsapp/ai-agent/tools", expectedUrl: "/platforms/whatsapp/agent?surface=dms&tab=tools", expectedTestId: "page-agents", workspace: "WhatsApp", entry: "/platforms/whatsapp/agent" },
    { from: "/messaging/whatsapp/ai-agent/invalid-tab", expectedUrl: "/platforms/whatsapp/agent?surface=dms", expectedTestId: "page-agents", workspace: "WhatsApp", entry: "/platforms/whatsapp/agent" },
    { from: "/messaging/whatsapp/webhooks", expectedUrl: "/messaging/whatsapp/setup?tab=webhooks", expectedTestId: "page-whatsapp-setup", workspace: "WhatsApp", entry: "/messaging/whatsapp/setup" },
    { from: "/messaging/whatsapp?tab=webhooks", expectedUrl: "/messaging/whatsapp/setup?tab=webhooks", expectedTestId: "page-whatsapp-setup", workspace: "WhatsApp", entry: "/messaging/whatsapp/setup" },
    { from: "/messaging/whatsapp?tab=pipelines", expectedUrl: "/messaging/whatsapp/pipelines", expectedTestId: "page-wa-pipelines", workspace: "WhatsApp", entry: "/messaging/whatsapp/pipelines" },
    { from: "/messaging/whatsapp?tab=conversations", expectedUrl: "/messaging/whatsapp/conversations", expectedTestId: "page-wa-conversations", workspace: "WhatsApp", entry: "/messaging/whatsapp/conversations" },
    { from: "/messaging/whatsapp?tab=contacts", expectedUrl: "/messaging/whatsapp/contacts", expectedTestId: "page-wa-contacts", workspace: "WhatsApp", entry: "/messaging/whatsapp/contacts" },
    { from: "/messaging/whatsapp?tab=templates", expectedUrl: "/messaging/whatsapp/templates", expectedTestId: "page-wa-templates", workspace: "WhatsApp", entry: "/messaging/whatsapp/templates" },
    { from: "/messaging/whatsapp?tab=analytics", expectedUrl: "/messaging/whatsapp/analytics", expectedTestId: "page-wa-analytics", workspace: "WhatsApp", entry: "/messaging/whatsapp/analytics" },
    { from: "/messaging/whatsapp?tab=quick-replies", expectedUrl: "/messaging/whatsapp/quick-replies", expectedTestId: "page-wa-quick-replies", workspace: "WhatsApp", entry: "/messaging/whatsapp/quick-replies" },
    { from: "/messaging/whatsapp?tab=broadcasts", expectedUrl: "/messaging/whatsapp/broadcasts", expectedTestId: "page-wa-broadcasts", workspace: "WhatsApp", entry: "/messaging/whatsapp/broadcasts" },
    { from: "/messaging/whatsapp?tab=agents", expectedUrl: "/messaging/whatsapp/agents", expectedTestId: "page-wa-agents", workspace: "WhatsApp", entry: "/messaging/whatsapp/agents" },
    { from: "/messaging/whatsapp?tab=profile", expectedUrl: "/messaging/whatsapp/profile", expectedTestId: "page-wa-profile", workspace: "WhatsApp", entry: "/messaging/whatsapp/profile" },
    { from: "/messaging/whatsapp?tab=scheduled", expectedUrl: "/messaging/whatsapp/scheduled", expectedTestId: "page-wa-scheduled", workspace: "WhatsApp", entry: "/messaging/whatsapp/scheduled" },
    { from: "/messaging/whatsapp?tab=response-stats", expectedUrl: "/messaging/whatsapp/response-stats", expectedTestId: "page-wa-response-stats", workspace: "WhatsApp", entry: "/messaging/whatsapp/response-stats" },
    { from: "/messaging/whatsapp?tab=catalog", expectedUrl: "/messaging/whatsapp/catalog", expectedTestId: "page-wa-catalog", workspace: "WhatsApp", entry: "/messaging/whatsapp/catalog" },
    { from: "/messaging/whatsapp?tab=setup", expectedUrl: "/messaging/whatsapp/setup", expectedTestId: "page-whatsapp-setup", workspace: "WhatsApp", entry: "/messaging/whatsapp/setup" },
    { from: "/messaging/whatsapp?tab=docs", expectedUrl: "/messaging/whatsapp/docs", expectedTestId: "page-wa-docs", workspace: "WhatsApp", entry: "/messaging/whatsapp/docs" },
  ] as const;

  it.each(WHATSAPP_CHILD_REDIRECTS)(
    "resolves WhatsApp child redirect $from -> $expectedUrl when msgWhatsapp is on",
    async ({ from, expectedUrl, expectedTestId, workspace, entry }) => {
      renderAt(from);
      expect(await screen.findByTestId(expectedTestId, {}, { timeout: 10000 })).toBeInTheDocument();
      await waitFor(() => {
        expect(screen.getByTestId("current-location").textContent).toBe(expectedUrl);
        expect(document.querySelectorAll('nav[aria-label="Workspace switcher"] button').length).toBeGreaterThan(0);
      });
      expectCurrentShellState(workspace, entry);
    },
  );

  it.each(WHATSAPP_CHILD_REDIRECTS)(
    "redirects $from to /dashboard when msgWhatsapp is off",
    async ({ from }) => {
      viewerState.flags = { ...DEFAULT_FLAGS, msgWhatsapp: false };
      renderAt(from);
      expect(await screen.findByTestId("page-dashboard", {}, { timeout: 10000 })).toBeInTheDocument();
      expect(screen.getByTestId("current-location").textContent).toBe("/dashboard");
      expectCurrentShellState("All", "/dashboard");
    },
  );

  // Issue #561 item 3: unknown ?tab= stays on WhatsApp dashboard after resolver runs
  it("keeps unknown WhatsApp ?tab= values on /messaging/whatsapp without redirecting (#561)", async () => {
    renderAt("/messaging/whatsapp?tab=unknown");
    expect(await screen.findByText("WhatsApp Command Center", {}, { timeout: 10000 })).toBeInTheDocument();
    expect(screen.getByTestId("current-location").textContent).toBe("/messaging/whatsapp?tab=unknown");
    expect(document.querySelectorAll('a[aria-current="page"]').length).toBe(1);
    expectCurrentShellState("WhatsApp", "/messaging/whatsapp");
  });

  // Issue #561 item 1: WhatsAppLayout waits for flags to settle before child redirects run (loading -> off)
  it.each([
    "/messaging/whatsapp/webhooks",
    "/messaging/whatsapp?tab=webhooks",
    "/messaging/whatsapp?tab=contacts",
    "/messaging/whatsapp/auto-replies",
    "/messaging/whatsapp/automation",
    "/messaging/whatsapp/ai-agent",
    "/messaging/whatsapp/ai-agent/tools",
  ])("waits while flags load on %s and redirects to /dashboard when msgWhatsapp is off (#561)", async (fromUrl) => {
    viewerState.flagsLoading = true;
    viewerState.flags = { ...DEFAULT_FLAGS, msgWhatsapp: false };

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[fromUrl]}>
          <LocationProbe />
          <AnimatedRoutes />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("status")).toBeInTheDocument();
    expect(screen.getByTestId("current-location").textContent).toBe(fromUrl);

    viewerState.flagsLoading = false;
    rerender(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[fromUrl]}>
          <LocationProbe />
          <AnimatedRoutes />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("page-dashboard", {}, { timeout: 10000 })).toBeInTheDocument();
    expect(screen.getByTestId("current-location").textContent).toBe("/dashboard");
    expectCurrentShellState("All", "/dashboard");
  });

  // Round-2 coverage: loading -> enabled transition for WhatsApp child redirects
  it.each([
    { from: "/messaging/whatsapp/webhooks", expectedUrl: "/messaging/whatsapp/setup?tab=webhooks", expectedTestId: "page-whatsapp-setup", entry: "/messaging/whatsapp/setup" },
    { from: "/messaging/whatsapp?tab=contacts", expectedUrl: "/messaging/whatsapp/contacts", expectedTestId: "page-wa-contacts", entry: "/messaging/whatsapp/contacts" },
    { from: "/messaging/whatsapp/ai-agent/tools", expectedUrl: "/platforms/whatsapp/agent?surface=dms&tab=tools", expectedTestId: "page-agents", entry: "/platforms/whatsapp/agent" },
  ])("waits while flags load on $from and completes redirect to $expectedUrl when msgWhatsapp resolves on", async ({ from, expectedUrl, expectedTestId, entry }) => {
    viewerState.flagsLoading = true;
    viewerState.flags = { ...DEFAULT_FLAGS, msgWhatsapp: true };

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[from]}>
          <LocationProbe />
          <AnimatedRoutes />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("status")).toBeInTheDocument();
    expect(screen.getByTestId("current-location").textContent).toBe(from);

    viewerState.flagsLoading = false;
    rerender(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[from]}>
          <LocationProbe />
          <AnimatedRoutes />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId(expectedTestId, {}, { timeout: 10000 })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId("current-location").textContent).toBe(expectedUrl),
    );
    expectCurrentShellState("WhatsApp", entry);
  });

  it("renders a single navigation panel for WhatsApp without a duplicate inner sidebar", async () => {
    renderAt("/messaging/whatsapp/setup");
    expect(await screen.findByTestId("page-whatsapp-setup")).toBeInTheDocument();
    expect(document.querySelectorAll("aside.wa-app")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Open WhatsApp navigation" })).not.toBeInTheDocument();
    expectCurrentShellState("WhatsApp", "/messaging/whatsapp/setup");
  });

  it("shows All with no current entry for nav-only-gated routes when their flag is off, and keeps unconnected /platforms/tiktok open", async () => {
    viewerState.flags = { ...DEFAULT_FLAGS };
    const { unmount } = renderAt("/analytics/instagram");
    expect(await screen.findByTestId("page-ig-analytics")).toBeInTheDocument();
    expectCurrentShellState("All", null);
    unmount();

    const { unmount: unmountThreads } = renderAt("/messaging?platform=threads");
    expect(await screen.findByTestId("page-threads-mentions")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("current-location").textContent).toBe("/messaging/thread"));
    expectCurrentShellState("All", null);
    unmountThreads();

    renderAt("/platforms/tiktok");
    expect(await screen.findByTestId("page-platform-overview")).toBeInTheDocument();
    expectCurrentShellState("TikTok", "/platforms/tiktok");
  });

  it("lazy-loads DashboardLayout behind ProtectedRoute instead of importing it statically on public routes", async () => {
    const routesSource = (await import("node:fs")).readFileSync("src/components/AnimatedRoutes.tsx", "utf8");
    expect(routesSource).not.toMatch(/import\s+\{\s*DashboardLayout\s*\}\s+from/);
    expect(routesSource).toMatch(/lazyWithRetry\([\s\S]*@\/components\/layout\/DashboardLayout/);
  });

  it.each([
    { url: "/pricing", testId: "page-pricing" },
    { url: "/contact", testId: "page-contact" },
    { url: "/privacy", testId: "page-privacy" },
    { url: "/admin", testId: "page-admin" },
  ])("does not mount the navigation shell on out-of-scope route $url", async ({ url, testId }) => {
    renderAt(url);
    expect(await screen.findByTestId(testId)).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Workspace switcher" })).not.toBeInTheDocument();
  });
});
