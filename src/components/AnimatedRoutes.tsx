import { Routes, Route, Navigate, useLocation } from "react-router-dom";
import { whatsappRetiredRoutes } from "@/components/whatsapp/waNav";
import { Suspense } from "react";
import { useTranslation } from "react-i18next";
import { ProtectedRoute } from "@/components/ProtectedRoute";
import { PageLoader } from "@/components/PageLoader";
import { PageTransition } from "@/components/PageTransition";
import { useFeatureFlags } from "@/hooks/useFeatureFlags";
import { resolveAgentSetupPath } from "@/components/layout/agentSetupPath";
import { routeImportLoaders } from "@/components/layout/routePrefetch";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { Sentry } from "@/lib/sentry";

const DashboardLayout = lazyWithRetry(
  () => import("@/components/layout/DashboardLayout").then((m) => ({ default: m.DashboardLayout })),
  "DashboardLayout",
);

// Lets Sentry read the route tree so pageload/navigation spans carry the route pattern.
const SentryRoutes = Sentry.withSentryReactRouterV7Routing(Routes);

// Lazy load all page components with chunk-retry resilience
const Landing = lazyWithRetry(() => import("@/pages/Landing"), "Landing");
const Auth = lazyWithRetry(() => import("@/pages/Auth"), "Auth");
const WorkspaceInvite = lazyWithRetry(() => import("@/pages/WorkspaceInvite"), "WorkspaceInvite");
const ResetPassword = lazyWithRetry(() => import("@/pages/ResetPassword"), "ResetPassword");
// Allowlisted sidebar pages share their loaders with the hover/focus prefetch, so a warmed
// chunk is the module this route renders.
const Dashboard = lazyWithRetry(routeImportLoaders["/dashboard"], "Dashboard");
const Profiles = lazyWithRetry(() => import("@/pages/Profiles"), "Profiles");
const CreatePost = lazyWithRetry(() => import("@/pages/CreatePost"), "CreatePost");
const History = lazyWithRetry(routeImportLoaders["/history"], "History");
const Settings = lazyWithRetry(() => import("@/pages/Settings"), "Settings");
const PinterestCallback = lazyWithRetry(() => import("@/pages/PinterestCallback"), "PinterestCallback");
const TikTokCallback = lazyWithRetry(() => import("@/pages/TikTokCallback"), "TikTokCallback");
const MediaLibrary = lazyWithRetry(() => import("@/pages/MediaLibrary"), "MediaLibrary");
const Analytics = lazyWithRetry(routeImportLoaders["/analytics"], "Analytics");
const Calendar = lazyWithRetry(routeImportLoaders["/calendar"], "Calendar");
const Templates = lazyWithRetry(() => import("@/pages/Templates"), "Templates");
const Documentation = lazyWithRetry(() => import("@/pages/Documentation"), "Documentation");
const ApiPlayground = lazyWithRetry(() => import("@/pages/ApiPlayground"), "ApiPlayground");
const CharacterLimits = lazyWithRetry(() => import("@/pages/CharacterLimits"), "CharacterLimits");
const UploadLimits = lazyWithRetry(() => import("@/pages/UploadLimits"), "UploadLimits");
const N8nIntegration = lazyWithRetry(() => import("@/pages/N8nIntegration"), "N8nIntegration");
const MakeIntegration = lazyWithRetry(() => import("@/pages/MakeIntegration"), "MakeIntegration");
const InstagramApi = lazyWithRetry(() => import("@/pages/docs/InstagramApi"), "InstagramApi");
const FacebookApi = lazyWithRetry(() => import("@/pages/docs/FacebookApi"), "FacebookApi");
const PinterestApi = lazyWithRetry(() => import("@/pages/docs/PinterestApi"), "PinterestApi");
const YoutubeApi = lazyWithRetry(() => import("@/pages/docs/YoutubeApi"), "YoutubeApi");
const LinkedInApi = lazyWithRetry(() => import("@/pages/docs/LinkedInApi"), "LinkedInApi");
const TwitterApi = lazyWithRetry(() => import("@/pages/docs/TwitterApi"), "TwitterApi");
const TikTokApi = lazyWithRetry(() => import("@/pages/docs/TikTokApi"), "TikTokApi");
const ThreadsApi = lazyWithRetry(() => import("@/pages/docs/ThreadsApi"), "ThreadsApi");
const BlueskyApi = lazyWithRetry(() => import("@/pages/docs/BlueskyApi"), "BlueskyApi");
const RedditApi = lazyWithRetry(() => import("@/pages/docs/RedditApi"), "RedditApi");
const RemoveBackgroundApi = lazyWithRetry(() => import("@/pages/docs/RemoveBackgroundApi"), "RemoveBackgroundApi");
const UpscaleApi = lazyWithRetry(() => import("@/pages/docs/UpscaleApi"), "UpscaleApi");
const MultiPlatformGuide = lazyWithRetry(() => import("@/pages/docs/MultiPlatformGuide"), "MultiPlatformGuide");
const WebhookGuide = lazyWithRetry(() => import("@/pages/docs/WebhookGuide"), "WebhookGuide");
const PlatformMediaMatrix = lazyWithRetry(() => import("@/pages/docs/PlatformMediaMatrix"), "PlatformMediaMatrix");
const McpServer = lazyWithRetry(() => import("@/pages/docs/McpServer"), "McpServer");
const McpIntegration = lazyWithRetry(() => import("@/pages/docs/McpIntegration"), "McpIntegration");
const Privacy = lazyWithRetry(() => import("@/pages/Privacy"), "Privacy");
const Terms = lazyWithRetry(() => import("@/pages/Terms"), "Terms");
const CookiePolicy = lazyWithRetry(() => import("@/pages/CookiePolicy"), "CookiePolicy");
const GoogleApiDisclosure = lazyWithRetry(() => import("@/pages/GoogleApiDisclosure"), "GoogleApiDisclosure");
const PublicProfile = lazyWithRetry(() => import("@/pages/PublicProfile"), "PublicProfile");
const ContentCalendarTemplate = lazyWithRetry(() => import("@/pages/templates/ContentCalendarTemplate"), "ContentCalendarTemplate");

const NotFound = lazyWithRetry(() => import("@/pages/NotFound"), "NotFound");
const ConnectionHealth = lazyWithRetry(() => import("@/pages/ConnectionHealth"), "ConnectionHealth");
const ApiKeys = lazyWithRetry(() => import("@/pages/ApiKeys"), "ApiKeys");
const Pricing = lazyWithRetry(() => import("@/pages/Pricing"), "Pricing");
const Contact = lazyWithRetry(() => import("@/pages/Contact"), "Contact");
const ScheduledPosts = lazyWithRetry(routeImportLoaders["/scheduled"], "ScheduledPosts");
const WhatsNew = lazyWithRetry(() => import("@/pages/WhatsNew"), "WhatsNew");
const BlogPostDetail = lazyWithRetry(() => import("@/pages/BlogPostDetail"), "BlogPostDetail");
const SubscriptionSuccess = lazyWithRetry(() => import("@/pages/SubscriptionSuccess"), "SubscriptionSuccess");
const SubscriptionCancel = lazyWithRetry(() => import("@/pages/SubscriptionCancel"), "SubscriptionCancel");
const Credits = lazyWithRetry(() => import("@/pages/Credits"), "Credits");
const PaymentSuccess = lazyWithRetry(() => import("@/pages/PaymentSuccess"), "PaymentSuccess");
const CanvasPage = lazyWithRetry(() => import("@/pages/CanvasPage"), "CanvasPage");
const PlatformOverviewPage = lazyWithRetry(() => import("@/pages/platforms/PlatformOverviewPage"), "PlatformOverviewPage");
const OtherChannels = lazyWithRetry(() => import("@/pages/platforms/OtherChannels"), "OtherChannels");
const FacebookAnalytics = lazyWithRetry(() => import("@/pages/analytics/FacebookAnalytics"), "FacebookAnalytics");
const InstagramAnalytics = lazyWithRetry(() => import("@/pages/analytics/InstagramAnalytics"), "InstagramAnalytics");
const ThreadsAnalytics = lazyWithRetry(() => import("@/pages/analytics/ThreadsAnalytics"), "ThreadsAnalytics");
const TikTokAnalytics = lazyWithRetry(() => import("@/pages/analytics/TikTokAnalytics"), "TikTokAnalytics");
const YouTubeAnalytics = lazyWithRetry(() => import("@/pages/analytics/YouTubeAnalytics"), "YouTubeAnalytics");
const UnifiedInboxesPage = lazyWithRetry(() => import("@/pages/messaging/UnifiedInboxesPage"), "UnifiedInboxesPage");
const FacebookMessaging = lazyWithRetry(() => import("@/pages/messaging/FacebookMessaging"), "FacebookMessaging");
const InstagramMessaging = lazyWithRetry(() => import("@/pages/messaging/InstagramMessaging"), "InstagramMessaging");
const WhatsAppLayout = lazyWithRetry(() => import("@/components/whatsapp/WhatsAppLayout"), "WhatsAppLayout");
const WhatsAppDashboard = lazyWithRetry(() => import("@/pages/whatsapp/WhatsAppDashboard"), "WhatsAppDashboard");
const WhatsAppPipelines = lazyWithRetry(() => import("@/pages/whatsapp/Pipelines"), "Pipelines");
const WhatsAppConversations = lazyWithRetry(() => import("@/pages/whatsapp/Conversations"), "WhatsAppConversations");
const WhatsAppContacts = lazyWithRetry(() => import("@/pages/whatsapp/Contacts"), "WhatsAppContacts");
const WhatsAppTemplates = lazyWithRetry(() => import("@/pages/whatsapp/Templates"), "WhatsAppTemplates");
const WhatsAppAnalytics = lazyWithRetry(() => import("@/pages/whatsapp/Analytics"), "WhatsAppAnalytics");
const WhatsAppQuickReplies = lazyWithRetry(() => import("@/pages/whatsapp/QuickReplies"), "WhatsAppQuickReplies");
const WhatsAppBroadcasts = lazyWithRetry(() => import("@/pages/whatsapp/Broadcasts"), "WhatsAppBroadcasts");
const WhatsAppAgents = lazyWithRetry(() => import("@/pages/whatsapp/Agents"), "WhatsAppAgents");
const WhatsAppAiAgent = lazyWithRetry(() => import("@/pages/whatsapp/AiAgent"), "WhatsAppAiAgent");
const WhatsAppBusinessProfile = lazyWithRetry(() => import("@/pages/whatsapp/BusinessProfile"), "WhatsAppBusinessProfile");
const WhatsAppScheduled = lazyWithRetry(() => import("@/pages/whatsapp/Scheduled"), "WhatsAppScheduled");
const WhatsAppResponseStats = lazyWithRetry(() => import("@/pages/whatsapp/ResponseStats"), "WhatsAppResponseStats");
const WhatsAppCatalog = lazyWithRetry(() => import("@/pages/whatsapp/Catalog"), "WhatsAppCatalog");
const WhatsAppSetup = lazyWithRetry(() => import("@/pages/whatsapp/Setup"), "WhatsAppSetup");
const WhatsAppDocs = lazyWithRetry(() => import("@/pages/whatsapp/Docs"), "WhatsAppDocs");
const ThreadsMentions = lazyWithRetry(() => import("@/pages/messaging/ThreadsMentions"), "ThreadsMentions");
const LeadsCRM = lazyWithRetry(() => import("@/pages/LeadsCRM"), "LeadsCRM");
const AdAnalytics = lazyWithRetry(() => import("@/pages/AdAnalytics"), "AdAnalytics");
const SmartScheduling = lazyWithRetry(() => import("@/pages/SmartScheduling"), "SmartScheduling");
const HumanAgentMode = lazyWithRetry(() => import("@/pages/HumanAgentMode"), "HumanAgentMode");
const WhatsAppShop = lazyWithRetry(() => import("@/pages/WhatsAppShop"), "WhatsAppShop");
const AdManager = lazyWithRetry(() => import("@/pages/AdManager"), "AdManager");
const ConnectAuthorize = lazyWithRetry(() => import("@/pages/ConnectAuthorize"), "ConnectAuthorize");
const McpAuthorize = lazyWithRetry(() => import("@/pages/McpAuthorize"), "McpAuthorize");
const BrandIntelligencePost = lazyWithRetry(() => import("@/pages/BrandIntelligencePost"), "BrandIntelligencePost");
const OAuthCallback = lazyWithRetry(() => import("@/pages/OAuthCallback"), "OAuthCallback");
const AdminHiggsfieldCallback = lazyWithRetry(() => import("@/pages/AdminHiggsfieldCallback"), "AdminHiggsfieldCallback");
const AdminAiOpenRouterCallback = lazyWithRetry(() => import("@/pages/admin/AiOpenRouterCallback"), "AdminAiOpenRouterCallback");
const UserAiOpenRouterCallback = lazyWithRetry(() => import("@/pages/UserAiOpenRouterCallback"), "UserAiOpenRouterCallback");
const ApiDocumentation = lazyWithRetry(() => import("@/pages/ApiDocumentation"), "ApiDocumentation");
const EcommerceWhatsAppApi = lazyWithRetry(() => import("@/pages/docs/EcommerceWhatsAppApi"), "EcommerceWhatsAppApi");
const AutomationHub = lazyWithRetry(() => import("@/pages/automation/AutomationHub"), "AutomationHub");
const UnifiedAgentSetupPage = lazyWithRetry(() => import("@/pages/automation/UnifiedAgentSetupPage"), "UnifiedAgentSetupPage");
const AudiencePage = lazyWithRetry(() => import("@/pages/automation/AudiencePage"), "AudiencePage");
const CommentManagerPage = lazyWithRetry(() => import("@/pages/comments/CommentManagerPage"), "CommentManagerPage");
const YouTubeManagementPage = lazyWithRetry(() => import("@/pages/youtube/YouTubeManagementPage"), "YouTubeManagementPage");
const YouTubeBenchmarkPage = lazyWithRetry(() => import("@/pages/youtube/YouTubeBenchmarkPage"), "YouTubeBenchmarkPage");
const CommentWorkflowPage = lazyWithRetry(() => import("@/pages/automation/CommentWorkflowPage"), "CommentWorkflowPage");

// Admin pages
const AdminDashboard = lazyWithRetry(() => import("@/pages/admin/AdminDashboard"), "AdminDashboard");
const AdminUsers = lazyWithRetry(() => import("@/pages/admin/AdminUsers"), "AdminUsers");
const AdminSubscriptions = lazyWithRetry(() => import("@/pages/admin/AdminSubscriptions"), "AdminSubscriptions");
const AdminPlans = lazyWithRetry(() => import("@/pages/admin/AdminPlans"), "AdminPlans");
const AdminCoupons = lazyWithRetry(() => import("@/pages/admin/AdminCoupons"), "AdminCoupons");
const AdminSettings = lazyWithRetry(() => import("@/pages/admin/AdminSettings"), "AdminSettings");
const AdminMessages = lazyWithRetry(() => import("@/pages/admin/AdminMessages"), "AdminMessages");
const AdminBlogPosts = lazyWithRetry(() => import("@/pages/admin/AdminBlogPosts"), "AdminBlogPosts");
const AdminNotifications = lazyWithRetry(() => import("@/pages/admin/AdminNotifications"), "AdminNotifications");
const AdminOAuthVerification = lazyWithRetry(() => import("@/pages/admin/AdminOAuthVerification"), "AdminOAuthVerification");
const AdminLogs = lazyWithRetry(() => import("@/pages/admin/AdminLogs"), "AdminLogs");
const AdminTokenHealth = lazyWithRetry(() => import("@/pages/admin/AdminTokenHealth"), "AdminTokenHealth");
const AdminAnalytics = lazyWithRetry(() => import("@/pages/admin/AdminAnalytics"), "AdminAnalytics");
const AdminLaunchChecklist = lazyWithRetry(() => import("@/pages/admin/AdminLaunchChecklist"), "AdminLaunchChecklist");
const AdminRateLimits = lazyWithRetry(() => import("@/pages/admin/AdminRateLimits"), "AdminRateLimits");
const AdminPartnerHub = lazyWithRetry(() => import("@/pages/admin/AdminPartnerHub"), "AdminPartnerHub");
const AdminMediaCleanup = lazyWithRetry(() => import("@/pages/admin/AdminMediaCleanup"), "AdminMediaCleanup");
const AdminPlanQuotas = lazyWithRetry(() => import("@/pages/admin/AdminPlanQuotas"), "AdminPlanQuotas");
const AdminInbox = lazyWithRetry(() => import("@/pages/admin/AdminInbox"), "AdminInbox");
const AdminObservability = lazyWithRetry(() => import("@/pages/admin/AdminObservability"), "AdminObservability");
const AdminFeatureFlags = lazyWithRetry(() => import("@/pages/admin/AdminFeatureFlags"), "AdminFeatureFlags");
const AdminScaling = lazyWithRetry(() => import("@/pages/admin/AdminScaling"), "AdminScaling");
const AdminOAuthApps = lazyWithRetry(() => import("@/pages/admin/AdminOAuthApps"), "AdminOAuthApps");
const TokenExpiryDocs = lazyWithRetry(() => import("@/pages/docs/TokenExpiryDocs"), "TokenExpiryDocs");
const AdminUserDetail = lazyWithRetry(() => import("@/pages/admin/AdminUserDetail"), "AdminUserDetail");
const TikTokAuthPage = lazyWithRetry(() => import("@/pages/TikTokAuth"), "TikTokAuth");
const TikTokPublishPage = lazyWithRetry(() => import("@/pages/TikTokPublish"), "TikTokPublish");

// Helper component to wrap pages with transitions
//
// `fill` is opt-in for viewport-locked screens. The wrapper div is normally height-less, which
// is right for a document-flow page but breaks a child that sizes itself with h-full: the child
// resolves against this div's content height instead of the layout's, so it grows past the
// viewport and anything pinned to its bottom (a chat composer) falls below the fold. Pages that
// scroll normally must NOT pass it -- flex-1 there would fight their own layout.
function AnimatedPage({ children, fill = false }: { children: React.ReactNode; fill?: boolean }) {
  return (
    <PageTransition className={fill ? "flex min-h-0 flex-1 flex-col" : ""}>
      {children}
    </PageTransition>
  );
}

/**
 * Waits for feature flags to settle before redirecting merged automation routes
 * to the first enabled agent platform, or falling back to `/automation` when none is enabled.
 */
function AutomationRouteRedirect({ whenDisabled }: { whenDisabled: "hub" | "redirect-to-hub" }) {
  const { t } = useTranslation("common");
  const { flags, isLoading } = useFeatureFlags();

  if (isLoading) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <p role="status" className="text-sm text-muted-foreground">
          {t("loading", "Loading...")}
        </p>
      </div>
    );
  }

  const agentTarget = resolveAgentSetupPath(flags);
  if (agentTarget) {
    return <Navigate to={agentTarget} replace />;
  }

  if (whenDisabled === "hub") {
    return (
      <AnimatedPage>
        <AutomationHub />
      </AnimatedPage>
    );
  }

  return <Navigate to="/automation" replace />;
}

/** Preserves query params and hash (e.g. `?tab=replies`) when redirecting `/messaging/threads`. */
function ThreadsAliasRedirect() {
  const { search, hash } = useLocation();
  return <Navigate to={{ pathname: "/messaging/thread", search, hash }} replace />;
}

export function AnimatedRoutes() {
  return (
    <Suspense fallback={<PageLoader />}>
      <SentryRoutes>
        <Route path="/" element={<AnimatedPage><Landing /></AnimatedPage>} />
        <Route path="/auth" element={<AnimatedPage><Auth /></AnimatedPage>} />
        <Route path="/workspace/invite" element={<AnimatedPage><WorkspaceInvite /></AnimatedPage>} />
        <Route path="/connect/authorize" element={<AnimatedPage><ConnectAuthorize /></AnimatedPage>} />
        <Route path="/mcp/authorize" element={<AnimatedPage><McpAuthorize /></AnimatedPage>} />
        <Route path="/auth/oauth/callback" element={<AnimatedPage><OAuthCallback /></AnimatedPage>} />
        <Route path="/admin/oauth/higgsfield/callback" element={<AnimatedPage><AdminHiggsfieldCallback /></AnimatedPage>} />
        {/* OpenRouter sends the admin back here after the consent page: the
            route is the callback the edge function stored with the login state. */}
        <Route path="/admin/settings/ai/oauth/openrouter/callback" element={<AnimatedPage><AdminAiOpenRouterCallback /></AnimatedPage>} />
        <Route path="/reset-password" element={<AnimatedPage><ResetPassword /></AnimatedPage>} />
        <Route
          path="/tiktok-callback"
          element={
            <ProtectedRoute>
              <AnimatedPage><TikTokCallback /></AnimatedPage>
            </ProtectedRoute>
          }
        />
        <Route
          path="/oauth/pinterest/callback"
          element={
            <ProtectedRoute>
              <AnimatedPage><PinterestCallback /></AnimatedPage>
            </ProtectedRoute>
          }
        />
        <Route
          path="/settings/ai/oauth/openrouter/callback"
          element={
            <ProtectedRoute>
              <AnimatedPage><UserAiOpenRouterCallback /></AnimatedPage>
            </ProtectedRoute>
          }
        />

        {/* Shared navigation shell mounted once across all spec §6 routes and their aliases */}
        <Route
          element={
            <ProtectedRoute>
              <DashboardLayout />
            </ProtectedRoute>
          }
        >
          <Route path="/dashboard" element={<AnimatedPage><Dashboard /></AnimatedPage>} />
          <Route path="/profiles" element={<AnimatedPage><Profiles /></AnimatedPage>} />
          <Route path="/post" element={<AnimatedPage><CreatePost /></AnimatedPage>} />
          <Route path="/history" element={<AnimatedPage><History /></AnimatedPage>} />
          <Route path="/settings" element={<AnimatedPage><Settings /></AnimatedPage>} />
          {/* Profile route aliases Settings */}
          <Route path="/profile" element={<AnimatedPage><Settings /></AnimatedPage>} />
          <Route path="/media" element={<AnimatedPage><MediaLibrary /></AnimatedPage>} />
          <Route path="/analytics" element={<AnimatedPage><Analytics /></AnimatedPage>} />
          <Route path="/brand-intelligence" element={<Navigate to="/analytics/instagram" replace />} />
          <Route path="/brand-intelligence/post/:postId" element={<AnimatedPage><BrandIntelligencePost /></AnimatedPage>} />
          <Route path="/analytics/facebook" element={<AnimatedPage><FacebookAnalytics /></AnimatedPage>} />
          <Route path="/analytics/instagram" element={<AnimatedPage><InstagramAnalytics /></AnimatedPage>} />
          <Route path="/analytics/instagram/performance" element={<AnimatedPage><InstagramAnalytics defaultTab="performance" /></AnimatedPage>} />
          <Route path="/analytics/threads" element={<AnimatedPage><ThreadsAnalytics /></AnimatedPage>} />
          <Route path="/threads" element={<Navigate to="/analytics/threads" replace />} />
          <Route path="/analytics/tiktok" element={<AnimatedPage><TikTokAnalytics /></AnimatedPage>} />
          <Route path="/analytics/youtube" element={<AnimatedPage><YouTubeAnalytics /></AnimatedPage>} />
          <Route path="/platforms/other" element={<AnimatedPage><OtherChannels /></AnimatedPage>} />
          <Route path="/platforms/facebook/comments" element={<AnimatedPage><CommentManagerPage key="facebook" lockedPlatform="facebook" /></AnimatedPage>} />
          <Route path="/platforms/facebook/agent" element={<AnimatedPage><UnifiedAgentSetupPage key="facebook" lockedPlatform="facebook" /></AnimatedPage>} />
          <Route path="/platforms/instagram/comments" element={<AnimatedPage><CommentManagerPage key="instagram" lockedPlatform="instagram" /></AnimatedPage>} />
          <Route path="/platforms/instagram/agent" element={<AnimatedPage><UnifiedAgentSetupPage key="instagram" lockedPlatform="instagram" /></AnimatedPage>} />
          <Route path="/platforms/threads/agent" element={<AnimatedPage><UnifiedAgentSetupPage key="threads" lockedPlatform="threads" /></AnimatedPage>} />
          <Route path="/platforms/youtube/comments" element={<AnimatedPage><CommentManagerPage key="youtube" lockedPlatform="youtube" /></AnimatedPage>} />
          <Route path="/platforms/youtube/agent" element={<AnimatedPage><UnifiedAgentSetupPage key="youtube" lockedPlatform="youtube" /></AnimatedPage>} />
          <Route path="/platforms/whatsapp/agent" element={<AnimatedPage><UnifiedAgentSetupPage key="whatsapp" lockedPlatform="whatsapp" /></AnimatedPage>} />
          <Route path="/platforms/:platform" element={<AnimatedPage><PlatformOverviewPage /></AnimatedPage>} />
          <Route path="/messaging" element={<AnimatedPage><UnifiedInboxesPage /></AnimatedPage>} />
          <Route path="/inbox" element={<Navigate to="/messaging" replace />} />
          <Route path="/inboxes" element={<Navigate to="/messaging" replace />} />
          <Route path="/messaging/facebook" element={<AnimatedPage><FacebookMessaging /></AnimatedPage>} />
          <Route path="/messaging/instagram" element={<AnimatedPage><InstagramMessaging /></AnimatedPage>} />
          <Route path="/messaging/whatsapp" element={<WhatsAppLayout />}>
            <Route index element={<AnimatedPage><WhatsAppDashboard /></AnimatedPage>} />
            <Route path="pipelines" element={<AnimatedPage><WhatsAppPipelines /></AnimatedPage>} />
            <Route path="conversations" element={<AnimatedPage fill><WhatsAppConversations /></AnimatedPage>} />
            <Route path="contacts" element={<AnimatedPage><WhatsAppContacts /></AnimatedPage>} />
            <Route path="templates" element={<AnimatedPage><WhatsAppTemplates /></AnimatedPage>} />
            <Route path="analytics" element={<AnimatedPage><WhatsAppAnalytics /></AnimatedPage>} />
            <Route path="quick-replies" element={<AnimatedPage><WhatsAppQuickReplies /></AnimatedPage>} />
            {/* Auto-replies are configured inside the unified agent's settings tab. */}
            <Route path="auto-replies" element={<Navigate to="/platforms/whatsapp/agent?surface=dms" replace />} />
            <Route path="broadcasts" element={<AnimatedPage><WhatsAppBroadcasts /></AnimatedPage>} />
            <Route path="agents" element={<AnimatedPage><WhatsAppAgents /></AnimatedPage>} />
            {/* Legacy WhatsApp AI agent settings redirect to the locked WhatsApp agent page, keeping the active tab. */}
            <Route path="ai-agent" element={<WhatsAppAiAgent />} />
            <Route path="ai-agent/:tab" element={<WhatsAppAiAgent />} />
            {/* The WhatsApp automation hub was replaced by the WhatsApp AI agent setup page. */}
            <Route path="automation" element={<Navigate to="/platforms/whatsapp/agent?surface=dms" replace />} />
            <Route path="profile" element={<AnimatedPage><WhatsAppBusinessProfile /></AnimatedPage>} />
            {/* Webhooks now live as a tab inside Setup; existing links and bookmarks land there. */}
            <Route path="webhooks" element={<Navigate to={whatsappRetiredRoutes.webhooks} replace />} />
            <Route path="scheduled" element={<AnimatedPage><WhatsAppScheduled /></AnimatedPage>} />
            <Route path="response-stats" element={<AnimatedPage><WhatsAppResponseStats /></AnimatedPage>} />
            <Route path="catalog" element={<AnimatedPage><WhatsAppCatalog /></AnimatedPage>} />
            <Route path="setup" element={<AnimatedPage><WhatsAppSetup /></AnimatedPage>} />
            <Route path="docs" element={<AnimatedPage><WhatsAppDocs /></AnimatedPage>} />
          </Route>
          <Route path="/messaging/thread" element={<AnimatedPage><ThreadsMentions /></AnimatedPage>} />
          <Route path="/messaging/threads" element={<ThreadsAliasRedirect />} />
          <Route path="/comments" element={<AnimatedPage><CommentManagerPage /></AnimatedPage>} />
          <Route path="/youtube" element={<AnimatedPage><YouTubeManagementPage /></AnimatedPage>} />
          <Route path="/youtube/benchmark" element={<AnimatedPage><YouTubeBenchmarkPage /></AnimatedPage>} />
          <Route path="/messaging/comments" element={<Navigate to="/comments" replace />} />

          {/* Automation Hub */}
          <Route path="/automation" element={<AutomationRouteRedirect whenDisabled="hub" />} />
          <Route path="/automation/messaging" element={<AutomationRouteRedirect whenDisabled="redirect-to-hub" />} />
          <Route path="/automation/comments" element={<AutomationRouteRedirect whenDisabled="redirect-to-hub" />} />
          <Route path="/automation/agents" element={<AnimatedPage><UnifiedAgentSetupPage /></AnimatedPage>} />
          <Route path="/automation/audience" element={<AnimatedPage><AudiencePage /></AnimatedPage>} />
          <Route path="/automation/comment-workflow" element={<AnimatedPage><CommentWorkflowPage /></AnimatedPage>} />
          <Route path="/automation-hub" element={<AutomationRouteRedirect whenDisabled="redirect-to-hub" />} />
          <Route path="/leads-crm" element={<AnimatedPage><LeadsCRM /></AnimatedPage>} />
          <Route path="/leads" element={<Navigate to="/leads-crm" replace />} />
          <Route path="/ad-analytics" element={<AnimatedPage><AdAnalytics /></AnimatedPage>} />
          <Route path="/smart-scheduling" element={<AnimatedPage><SmartScheduling /></AnimatedPage>} />
          <Route path="/human-agent" element={<AnimatedPage><HumanAgentMode /></AnimatedPage>} />
          <Route path="/whatsapp-shop" element={<AnimatedPage><WhatsAppShop /></AnimatedPage>} />
          <Route path="/ad-manager" element={<AnimatedPage><AdManager /></AnimatedPage>} />
          <Route path="/calendar" element={<AnimatedPage><Calendar /></AnimatedPage>} />
          <Route path="/templates" element={<AnimatedPage><Templates /></AnimatedPage>} />
          <Route path="/scheduled" element={<AnimatedPage><ScheduledPosts /></AnimatedPage>} />
          <Route path="/upload-limits" element={<AnimatedPage><UploadLimits /></AnimatedPage>} />
          <Route path="/connection-health" element={<AnimatedPage><ConnectionHealth /></AnimatedPage>} />
          <Route path="/api-keys" element={<AnimatedPage><ApiKeys /></AnimatedPage>} />
          <Route path="/whats-new" element={<AnimatedPage><WhatsNew /></AnimatedPage>} />
          <Route path="/whats-new/:id" element={<AnimatedPage><BlogPostDetail /></AnimatedPage>} />
          <Route path="/credits" element={<AnimatedPage><Credits /></AnimatedPage>} />
          <Route path="/canvas" element={<AnimatedPage fill><CanvasPage /></AnimatedPage>} />
        </Route>
        <Route path="/doc" element={<Navigate to="/docs" replace />} />
        <Route path="/docs" element={<AnimatedPage><Documentation /></AnimatedPage>} />
        <Route path="/docs/playground" element={<AnimatedPage><ApiPlayground /></AnimatedPage>} />
        <Route path="/api-playground" element={<AnimatedPage><ApiPlayground /></AnimatedPage>} />
        <Route path="/docs/character-limits" element={<AnimatedPage><CharacterLimits /></AnimatedPage>} />
        <Route path="/docs/n8n-integration" element={<AnimatedPage><N8nIntegration /></AnimatedPage>} />
        <Route path="/docs/mcp-server" element={<AnimatedPage><McpServer /></AnimatedPage>} />
        <Route path="/docs/mcp-integration" element={<AnimatedPage><McpIntegration /></AnimatedPage>} />
        <Route path="/docs/make-integration" element={<AnimatedPage><MakeIntegration /></AnimatedPage>} />
        <Route path="/docs/instagram-api" element={<AnimatedPage><InstagramApi /></AnimatedPage>} />
        <Route path="/docs/facebook-api" element={<AnimatedPage><FacebookApi /></AnimatedPage>} />
        <Route path="/docs/pinterest-api" element={<AnimatedPage><PinterestApi /></AnimatedPage>} />
        <Route path="/n8n" element={<AnimatedPage><N8nIntegration /></AnimatedPage>} />
        <Route path="/n8n/instagram" element={<AnimatedPage><InstagramApi /></AnimatedPage>} />
        <Route path="/n8n/facebook" element={<AnimatedPage><FacebookApi /></AnimatedPage>} />
        <Route path="/n8n/pinterest" element={<AnimatedPage><PinterestApi /></AnimatedPage>} />
        <Route path="/docs/youtube-api" element={<AnimatedPage><YoutubeApi /></AnimatedPage>} />
        <Route path="/docs/linkedin-api" element={<AnimatedPage><LinkedInApi /></AnimatedPage>} />
        <Route path="/docs/twitter-api" element={<AnimatedPage><TwitterApi /></AnimatedPage>} />
        <Route path="/docs/tiktok-api" element={<AnimatedPage><TikTokApi /></AnimatedPage>} />
        <Route path="/docs/multi-platform" element={<AnimatedPage><MultiPlatformGuide /></AnimatedPage>} />
        <Route path="/docs/webhooks" element={<AnimatedPage><WebhookGuide /></AnimatedPage>} />
        <Route path="/docs/threads-api" element={<AnimatedPage><ThreadsApi /></AnimatedPage>} />
        <Route path="/docs/bluesky-api" element={<AnimatedPage><BlueskyApi /></AnimatedPage>} />
        <Route path="/docs/reddit-api" element={<AnimatedPage><RedditApi /></AnimatedPage>} />
        <Route path="/docs/remove-background" element={<AnimatedPage><RemoveBackgroundApi /></AnimatedPage>} />
        <Route path="/docs/upscale" element={<AnimatedPage><UpscaleApi /></AnimatedPage>} />
        <Route path="/docs/token-expiry" element={<AnimatedPage><TokenExpiryDocs /></AnimatedPage>} />
        <Route path="/docs/media-matrix" element={<AnimatedPage><PlatformMediaMatrix /></AnimatedPage>} />
        <Route path="/docs/api" element={<AnimatedPage><ApiDocumentation /></AnimatedPage>} />
        <Route path="/docs/whatsapp-ecommerce-api" element={<AnimatedPage><EcommerceWhatsAppApi /></AnimatedPage>} />
        <Route path="/n8n/youtube" element={<AnimatedPage><YoutubeApi /></AnimatedPage>} />
        <Route path="/n8n/linkedin" element={<AnimatedPage><LinkedInApi /></AnimatedPage>} />
        <Route path="/n8n/twitter" element={<AnimatedPage><TwitterApi /></AnimatedPage>} />
        <Route path="/n8n/tiktok" element={<AnimatedPage><TikTokApi /></AnimatedPage>} />
        <Route path="/n8n/threads" element={<AnimatedPage><ThreadsApi /></AnimatedPage>} />
        <Route path="/n8n/bluesky" element={<AnimatedPage><BlueskyApi /></AnimatedPage>} />
        <Route path="/n8n/reddit" element={<AnimatedPage><RedditApi /></AnimatedPage>} />
        <Route path="/n8n/remove-background" element={<AnimatedPage><RemoveBackgroundApi /></AnimatedPage>} />
        <Route path="/n8n/upscale" element={<AnimatedPage><UpscaleApi /></AnimatedPage>} />
        <Route path="/pricing" element={<AnimatedPage><Pricing /></AnimatedPage>} />
        <Route path="/privacy" element={<AnimatedPage><Privacy /></AnimatedPage>} />
        
        <Route path="/terms" element={<AnimatedPage><Terms /></AnimatedPage>} />
        <Route path="/cookies" element={<AnimatedPage><CookiePolicy /></AnimatedPage>} />
        <Route path="/google-api-disclosure" element={<AnimatedPage><GoogleApiDisclosure /></AnimatedPage>} />
        <Route
          path="/contact"
          element={
            <AnimatedPage><Contact /></AnimatedPage>
          }
        />
        <Route path="/p/:shareToken" element={<AnimatedPage><PublicProfile /></AnimatedPage>} />
        <Route path="/templates/content-calendar-template" element={<AnimatedPage><ContentCalendarTemplate /></AnimatedPage>} />
        
        {/* Subscription Routes */}
        <Route
          path="/subscription/success"
          element={
            <ProtectedRoute>
              <AnimatedPage><SubscriptionSuccess /></AnimatedPage>
            </ProtectedRoute>
          }
        />
        <Route
          path="/subscription/cancel"
          element={
            <ProtectedRoute>
              <AnimatedPage><SubscriptionCancel /></AnimatedPage>
            </ProtectedRoute>
          }
        />
        
        {/* Credits & One-time Payments */}
        <Route
          path="/payment-success"
          element={
            <ProtectedRoute>
              <AnimatedPage><PaymentSuccess /></AnimatedPage>
            </ProtectedRoute>
          }
        />
        
        {/* TikTok Demo Pages */}
        <Route
          path="/tiktok-auth"
          element={
            <ProtectedRoute>
              <AnimatedPage><TikTokAuthPage /></AnimatedPage>
            </ProtectedRoute>
          }
        />
        <Route
          path="/tiktok-publish"
          element={
            <ProtectedRoute>
              <AnimatedPage><TikTokPublishPage /></AnimatedPage>
            </ProtectedRoute>
          }
        />
        
        {/* Admin Routes */}
        <Route path="/admin" element={<AnimatedPage><AdminDashboard /></AnimatedPage>} />
        <Route path="/admin/users/:userId" element={<AnimatedPage><AdminUserDetail /></AnimatedPage>} />
        <Route path="/admin/users" element={<AnimatedPage><AdminUsers /></AnimatedPage>} />
        <Route path="/admin/subscriptions" element={<AnimatedPage><AdminSubscriptions /></AnimatedPage>} />
        <Route path="/admin/plans" element={<AnimatedPage><AdminPlans /></AnimatedPage>} />
        <Route path="/admin/coupons" element={<AnimatedPage><AdminCoupons /></AnimatedPage>} />
        <Route path="/admin/settings" element={<AnimatedPage><AdminSettings /></AnimatedPage>} />
        <Route path="/admin/messages" element={<AnimatedPage><AdminMessages /></AnimatedPage>} />
        <Route path="/admin/blog" element={<AnimatedPage><AdminBlogPosts /></AnimatedPage>} />
        <Route path="/admin/notifications" element={<AnimatedPage><AdminNotifications /></AnimatedPage>} />
        <Route path="/admin/oauth-verification" element={<AnimatedPage><AdminOAuthVerification /></AnimatedPage>} />
        <Route path="/admin/oauth-apps" element={<AnimatedPage><AdminOAuthApps /></AnimatedPage>} />
        <Route path="/admin/logs" element={<AnimatedPage><AdminLogs /></AnimatedPage>} />
        <Route path="/admin/token-health" element={<AnimatedPage><AdminTokenHealth /></AnimatedPage>} />
        <Route path="/admin/analytics" element={<AnimatedPage><AdminAnalytics /></AnimatedPage>} />
        <Route path="/admin/launch-checklist" element={<AnimatedPage><AdminLaunchChecklist /></AnimatedPage>} />
        <Route path="/admin/rate-limits" element={<AnimatedPage><AdminRateLimits /></AnimatedPage>} />
        <Route path="/admin/media-cleanup" element={<AnimatedPage><AdminMediaCleanup /></AnimatedPage>} />
        <Route path="/admin/plan-quotas" element={<AnimatedPage><AdminPlanQuotas /></AnimatedPage>} />
        <Route path="/admin/inbox" element={<AnimatedPage><AdminInbox /></AnimatedPage>} />
        <Route path="/admin/observability" element={<AnimatedPage><AdminObservability /></AnimatedPage>} />
        <Route path="/admin/feature-flags" element={<AnimatedPage><AdminFeatureFlags /></AnimatedPage>} />
        <Route path="/admin/scaling" element={<AnimatedPage><AdminScaling /></AnimatedPage>} />
        <Route path="/admin/partner-hub" element={<AnimatedPage><AdminPartnerHub /></AnimatedPage>} />
        
        {/* Catch-all route */}
        <Route path="*" element={<AnimatedPage><NotFound /></AnimatedPage>} />
      </SentryRoutes>
    </Suspense>
  );
}
