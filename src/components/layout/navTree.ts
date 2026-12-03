import { createElement, useMemo, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { matchPath } from "react-router-dom";
import {
  Activity,
  AtSign,
  BarChart3,
  Bot,
  BookOpen,
  Building2,
  CalendarClock,
  CalendarDays,
  Clock,
  CreditCard,
  FileText,
  FolderOpen,
  Gauge,
  Globe,
  Headphones,
  Inbox,
  Kanban,
  Key,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  Link2,
  Mail,
  Megaphone,
  MessageCircle,
  MessageSquare,
  MonitorPlay,
  Newspaper,
  Package,
  PenTool,
  PieChart,
  Radio,
  Scale,
  ScrollText,
  Send,
  Settings,
  Settings2,
  ShoppingBag,
  SlidersHorizontal,
  Sparkles,
  TrendingUp,
  UserCheck,
  UserCog,
  Users,
  Workflow,
  Zap,
} from "lucide-react";
import { PlatformIcon, type ExtendedPlatform } from "@/components/PlatformIcon";
import type { FeatureFlags } from "@/hooks/useFeatureFlags";
import { resolveAgentSetupPath } from "@/components/layout/agentSetupPath";
import {
  WHATSAPP_BASE_PATH,
  whatsappLegacyTabTarget,
  whatsappSectionRoute,
  type WhatsAppSectionSlug,
} from "@/components/whatsapp/waNav";

export { resolveAgentSetupPath };

/** Icon component accepted by navigation workspaces and entries. */
export type NavIcon = ComponentType<{ className?: string }>;

const platformNavIcons = new Map<ExtendedPlatform, NavIcon>();

/**
 * Return a cached monochrome, decorative icon component backed by `PlatformIcon`
 * that accepts `className`, matching the `LucideIcon` signature used by nav entries.
 */
function getPlatformIcon(platform: ExtendedPlatform): NavIcon {
  const existing = platformNavIcons.get(platform);
  if (existing) return existing;

  const Icon: NavIcon = ({ className }) =>
    createElement(PlatformIcon, {
      platform,
      size: "sm",
      monochrome: true,
      "aria-hidden": true,
      className,
    });
  Icon.displayName = `PlatformIcon(${platform})`;
  platformNavIcons.set(platform, Icon);
  return Icon;
}

/** Platforms that own a dedicated workspace in the navigation rail. */
export const RAIL_PLATFORMS = [
  "facebook",
  "instagram",
  "threads",
  "tiktok",
  "youtube",
  "whatsapp",
] as const;

export type RailPlatform = (typeof RAIL_PLATFORMS)[number];

/** Viewer state evaluated by navigation visibility rules. */
export interface NavContext {
  isAdmin: boolean;
  flagsLoading: boolean;
  /** Platforms connected under the currently selected brand (`social_profile_id`). */
  connectedPlatforms?: ReadonlySet<string>;
  /** Set when viewing a platform overview route (`/platforms/:platform`) directly. */
  activeWorkspaceId?: string;
  /** Active location pathname so direct visits to visible platform routes keep their workspace in the rail. */
  activePathname?: string;
  /** Active location search query string paired with `activePathname`. */
  activeSearch?: string;
}

/** A visibility rule: given the effective flags and the viewer, does the entry show? */
export type NavVisibilityRule = (flags: FeatureFlags, ctx: NavContext) => boolean;

/**
 * The translator the tree needs: an i18n key and the English text to show when
 * the key has no translation.
 */
export type NavTranslator = (key: string, fallback: string) => string;

export interface NavEntry {
  /** The i18n key of the label, in the "nav" namespace. */
  labelKey: string;
  /** The label in the current language. */
  label: string;
  /** Internal route, or an absolute URL for an external link. */
  path: string;
  icon: NavIcon;
  /** An absolute URL opens in a new tab instead of the router. */
  external?: boolean;
  /** Platform overview entry: kept hidden if the whole platform workspace is hidden. */
  isOverview?: boolean;
  /** Exact pathnames (ignoring query string) that mark this entry current. */
  matchPaths?: readonly string[];
  /** Pathname prefixes (matched on segment boundaries) that mark this entry current. */
  matchPrefixes?: readonly string[];
  /** Pathname prefixes excluded from matching even if `matchPrefixes` matches. */
  excludePrefixes?: readonly string[];
  /** Optional dynamic path resolver; returning `null` hides the entry. */
  resolvePath?: (flags: FeatureFlags, ctx: NavContext) => string | null;
  /** Optional dynamic `matchPaths` resolver evaluated against flags and context. */
  resolveMatchPaths?: (flags: FeatureFlags, ctx: NavContext) => readonly string[];
  /** Absent means the entry is always visible. */
  visibleWhen?: NavVisibilityRule;
}

/** Flat section rendered with a section heading inside a workspace panel. */
export interface NavLinkSection {
  kind: "links";
  id: string;
  /** The i18n key of the section heading, in the "nav" namespace. */
  labelKey: string;
  label: string;
  /** Engagement sections only appear when the platform itself is already visible (connected, non-engage capability, or active route). */
  isEngage?: boolean;
  entries: NavEntry[];
}

export type NavSection = NavLinkSection;

/** A top-level workspace in the navigation rail. */
export interface NavWorkspace {
  id: string;
  /** The i18n key of the workspace label, in the "nav" namespace. */
  labelKey: string;
  label: string;
  icon: NavIcon;
  /** Present on the 6 platform workspaces; absent on "all" and "setup". */
  platform?: RailPlatform;
  sections: NavSection[];
}

/** The entry shows while its effective flag (from useFeatureFlags) is on. */
const flagOn = (key: keyof FeatureFlags): NavVisibilityRule => (flags) => Boolean(flags[key]);

/** The unified inbox exists as soon as one messaging platform is on. */
const anyMessagingFlagOn: NavVisibilityRule = (flags) =>
  Boolean(flags.msgWhatsapp || flags.msgFacebook || flags.msgInstagram || flags.msgThreads);

/** Admins keep the Canvas entry even with the flag off; non-admins wait until flags load. */
const canvasVisible: NavVisibilityRule = (flags, ctx) =>
  ctx.isAdmin || (!ctx.flagsLoading && Boolean(flags.canvas));

/** AI credits belong to regular users; admins have the admin dashboard instead. */
const nonAdminOnly: NavVisibilityRule = (_flags, ctx) => !ctx.isAdmin;

/** System logs are an admin tool. */
const adminOnly: NavVisibilityRule = (_flags, ctx) => ctx.isAdmin;

function isWhatsAppShellPath(pathname: string | undefined): boolean {
  if (!pathname) return false;
  return (
    matchesSegmentPrefix(pathname, WHATSAPP_BASE_PATH) ||
    matchesSegmentPrefix(pathname, "/platforms/whatsapp")
  );
}

/** Keeps WhatsApp entries visible while flags load when already inside a WhatsApp route. */
const whatsAppVisible: NavVisibilityRule = (flags, ctx) =>
  Boolean(flags.msgWhatsapp) ||
  (ctx.flagsLoading && isWhatsAppShellPath(ctx.activePathname));

function whatsappEntry(slug: WhatsAppSectionSlug, entry: Omit<NavEntry, "path">): NavEntry {
  return {
    ...entry,
    path: whatsappSectionRoute(slug),
  };
}

/**
 * The complete platform-first navigation tree as data (workspace -> section -> entry).
 *
 * Labels are translated here via literal translator calls rather than looked up
 * dynamically at render time, because the Arabic coverage gate scans source
 * files that call `useTranslation` for literal `t` calls.
 */
export function buildNavTree(t: NavTranslator): NavWorkspace[] {
  return [
    {
      id: "all",
      labelKey: "sidebar.all",
      label: t("sidebar.all", "All"),
      icon: Layers,
      sections: [
        {
          kind: "links",
          id: "today",
          labelKey: "sidebar.today",
          label: t("sidebar.today", "Today"),
          entries: [
            { labelKey: "sidebar.dashboard", label: t("sidebar.dashboard", "Dashboard"), path: "/dashboard", icon: LayoutDashboard },
          ],
        },
        {
          kind: "links",
          id: "publish",
          labelKey: "sidebar.publishing",
          label: t("sidebar.publishing", "Publish"),
          entries: [
            { labelKey: "sidebar.createPost", label: t("sidebar.createPost", "Create Post"), path: "/post", icon: Send },
            { labelKey: "sidebar.calendar", label: t("sidebar.calendar", "Calendar"), path: "/calendar", icon: CalendarDays },
            { labelKey: "sidebar.scheduled", label: t("sidebar.scheduled", "Scheduled"), path: "/scheduled", icon: CalendarClock },
            { labelKey: "sidebar.history", label: t("sidebar.history", "History"), path: "/history", icon: Clock },
            { labelKey: "sidebar.smartSchedule", label: t("sidebar.smartSchedule", "Smart Schedule"), path: "/smart-scheduling", icon: Sparkles, visibleWhen: flagOn("smartScheduling") },
          ],
        },
        {
          kind: "links",
          id: "library",
          labelKey: "sidebar.library",
          label: t("sidebar.library", "Library"),
          entries: [
            { labelKey: "userMenu.mediaLibrary", label: t("userMenu.mediaLibrary", "Media Library"), path: "/media", icon: FolderOpen },
            { labelKey: "userMenu.templates", label: t("userMenu.templates", "Templates"), path: "/templates", icon: FileText },
            { labelKey: "sidebar.canvas", label: t("sidebar.canvas", "Canvas"), path: "/canvas", icon: PenTool, visibleWhen: canvasVisible },
          ],
        },
        {
          kind: "links",
          id: "engage",
          labelKey: "sidebar.engage",
          label: t("sidebar.engage", "Engage"),
          entries: [
            {
              labelKey: "sidebar.unifiedInboxes",
              label: t("sidebar.unifiedInboxes", "Unified Inboxes"),
              path: "/messaging",
              icon: Inbox,
              visibleWhen: anyMessagingFlagOn,
              matchPaths: ["/messaging"],
            },
            { labelKey: "sidebar.commentManager", label: t("sidebar.commentManager", "Comment Manager"), path: "/comments", icon: MessageCircle, visibleWhen: flagOn("commentManager") },
            { labelKey: "sidebar.humanAgent", label: t("sidebar.humanAgent", "Human Agent"), path: "/human-agent", icon: Headphones, visibleWhen: flagOn("humanAgent") },
            { labelKey: "sidebar.audienceContacts", label: t("sidebar.audienceContacts", "Audience & Contacts"), path: "/automation/audience", icon: Users, visibleWhen: flagOn("audienceHub") },
          ],
        },
        {
          kind: "links",
          id: "automation",
          labelKey: "sidebar.automation",
          label: t("sidebar.automation", "Automation"),
          entries: [
            {
              labelKey: "sidebar.agentSetup",
              label: t("sidebar.agentSetup", "Agent Setup"),
              path: "/automation/agents",
              icon: Bot,
              resolvePath: (flags) => resolveAgentSetupPath(flags),
              matchPaths: ["/automation/agents"],
            },
            { labelKey: "sidebar.commentWorkflow", label: t("sidebar.commentWorkflow", "Comment Workflow"), path: "/automation/comment-workflow", icon: Workflow, visibleWhen: flagOn("commentWorkflow") },
          ],
        },
        {
          kind: "links",
          id: "reports",
          labelKey: "sidebar.reports",
          label: t("sidebar.reports", "Reports"),
          entries: [
            { labelKey: "sidebar.analyticsOverview", label: t("sidebar.analyticsOverview", "Analytics Overview"), path: "/analytics", icon: BarChart3 },
          ],
        },
      ],
    },
    {
      id: "facebook",
      labelKey: "sidebar.facebook",
      label: t("sidebar.facebook", "Facebook"),
      icon: getPlatformIcon("facebook"),
      platform: "facebook",
      sections: [
        {
          kind: "links",
          id: "facebook-overview",
          labelKey: "sidebar.overview",
          label: t("sidebar.overview", "Overview"),
          entries: [
            { labelKey: "sidebar.facebook", label: t("sidebar.facebook", "Facebook"), path: "/platforms/facebook", icon: LayoutGrid, isOverview: true },
          ],
        },
        {
          kind: "links",
          id: "facebook-engage",
          labelKey: "sidebar.engage",
          label: t("sidebar.engage", "Engage"),
          isEngage: true,
          entries: [
            { labelKey: "sidebar.inbox", label: t("sidebar.inbox", "Inbox"), path: "/messaging/facebook", icon: Inbox, visibleWhen: flagOn("msgFacebook") },
            { labelKey: "sidebar.comments", label: t("sidebar.comments", "Comments"), path: "/platforms/facebook/comments", icon: MessageCircle, visibleWhen: flagOn("commentManager") },
            { labelKey: "sidebar.agentSetup", label: t("sidebar.agentSetup", "Agent Setup"), path: "/platforms/facebook/agent", icon: Bot, visibleWhen: flagOn("msgFacebook") },
          ],
        },
        {
          kind: "links",
          id: "facebook-insights",
          labelKey: "sidebar.insights",
          label: t("sidebar.insights", "Insights"),
          entries: [
            { labelKey: "sidebar.facebookAnalytics", label: t("sidebar.facebookAnalytics", "Facebook Analytics"), path: "/analytics/facebook", icon: BarChart3, visibleWhen: flagOn("analyticsFacebook") },
          ],
        },
        {
          kind: "links",
          id: "facebook-ads",
          labelKey: "sidebar.adsAndLeads",
          label: t("sidebar.adsAndLeads", "Ads & Leads"),
          entries: [
            { labelKey: "sidebar.adManager", label: t("sidebar.adManager", "Ad Manager"), path: "/ad-manager", icon: Megaphone, visibleWhen: flagOn("adManager") },
            { labelKey: "sidebar.adAnalytics", label: t("sidebar.adAnalytics", "Ad Analytics"), path: "/ad-analytics", icon: TrendingUp, visibleWhen: flagOn("adAnalytics") },
            { labelKey: "sidebar.leadsCrm", label: t("sidebar.leadsCrm", "Leads CRM"), path: "/leads-crm", icon: UserCheck, visibleWhen: flagOn("leadsCrm") },
          ],
        },
      ],
    },
    {
      id: "instagram",
      labelKey: "sidebar.instagram",
      label: t("sidebar.instagram", "Instagram"),
      icon: getPlatformIcon("instagram"),
      platform: "instagram",
      sections: [
        {
          kind: "links",
          id: "instagram-overview",
          labelKey: "sidebar.overview",
          label: t("sidebar.overview", "Overview"),
          entries: [
            { labelKey: "sidebar.instagram", label: t("sidebar.instagram", "Instagram"), path: "/platforms/instagram", icon: LayoutGrid, isOverview: true },
          ],
        },
        {
          kind: "links",
          id: "instagram-engage",
          labelKey: "sidebar.engage",
          label: t("sidebar.engage", "Engage"),
          isEngage: true,
          entries: [
            { labelKey: "sidebar.inbox", label: t("sidebar.inbox", "Inbox"), path: "/messaging/instagram", icon: Inbox, visibleWhen: flagOn("msgInstagram") },
            { labelKey: "sidebar.comments", label: t("sidebar.comments", "Comments"), path: "/platforms/instagram/comments", icon: MessageCircle, visibleWhen: flagOn("commentManager") },
            { labelKey: "sidebar.agentSetup", label: t("sidebar.agentSetup", "Agent Setup"), path: "/platforms/instagram/agent", icon: Bot, visibleWhen: flagOn("msgInstagram") },
          ],
        },
        {
          kind: "links",
          id: "instagram-insights",
          labelKey: "sidebar.insights",
          label: t("sidebar.insights", "Insights"),
          entries: [
            {
              labelKey: "sidebar.instagramAnalytics",
              label: t("sidebar.instagramAnalytics", "Instagram Analytics"),
              path: "/analytics/instagram",
              icon: BarChart3,
              visibleWhen: flagOn("analyticsInstagram"),
              matchPrefixes: ["/analytics/instagram", "/brand-intelligence/post"],
            },
          ],
        },
      ],
    },
    {
      id: "threads",
      labelKey: "sidebar.threads",
      label: t("sidebar.threads", "Threads"),
      icon: getPlatformIcon("threads"),
      platform: "threads",
      sections: [
        {
          kind: "links",
          id: "threads-overview",
          labelKey: "sidebar.overview",
          label: t("sidebar.overview", "Overview"),
          entries: [
            { labelKey: "sidebar.threads", label: t("sidebar.threads", "Threads"), path: "/platforms/threads", icon: LayoutGrid, isOverview: true },
          ],
        },
        {
          kind: "links",
          id: "threads-engage",
          labelKey: "sidebar.engage",
          label: t("sidebar.engage", "Engage"),
          isEngage: true,
          entries: [
            { labelKey: "sidebar.threadsMentions", label: t("sidebar.threadsMentions", "Threads Mentions"), path: "/messaging/thread", icon: AtSign, visibleWhen: flagOn("msgThreads") },
            { labelKey: "sidebar.agentSetup", label: t("sidebar.agentSetup", "Agent Setup"), path: "/platforms/threads/agent", icon: Bot, visibleWhen: flagOn("msgThreads") },
          ],
        },
        {
          kind: "links",
          id: "threads-insights",
          labelKey: "sidebar.insights",
          label: t("sidebar.insights", "Insights"),
          entries: [
            { labelKey: "sidebar.threadsAnalytics", label: t("sidebar.threadsAnalytics", "Threads Analytics"), path: "/analytics/threads", icon: BarChart3, visibleWhen: flagOn("analyticsThreads") },
          ],
        },
      ],
    },
    {
      id: "tiktok",
      labelKey: "sidebar.tiktok",
      label: t("sidebar.tiktok", "TikTok"),
      icon: getPlatformIcon("tiktok"),
      platform: "tiktok",
      sections: [
        {
          kind: "links",
          id: "tiktok-overview",
          labelKey: "sidebar.overview",
          label: t("sidebar.overview", "Overview"),
          entries: [
            { labelKey: "sidebar.tiktok", label: t("sidebar.tiktok", "TikTok"), path: "/platforms/tiktok", icon: LayoutGrid, isOverview: true },
          ],
        },
        {
          kind: "links",
          id: "tiktok-insights",
          labelKey: "sidebar.insights",
          label: t("sidebar.insights", "Insights"),
          entries: [
            { labelKey: "sidebar.tiktokAnalytics", label: t("sidebar.tiktokAnalytics", "TikTok Analytics"), path: "/analytics/tiktok", icon: BarChart3, visibleWhen: flagOn("analyticsTiktok") },
          ],
        },
      ],
    },
    {
      id: "youtube",
      labelKey: "sidebar.youtube",
      label: t("sidebar.youtube", "YouTube"),
      icon: getPlatformIcon("youtube"),
      platform: "youtube",
      sections: [
        {
          kind: "links",
          id: "youtube-overview",
          labelKey: "sidebar.overview",
          label: t("sidebar.overview", "Overview"),
          entries: [
            { labelKey: "sidebar.youtube", label: t("sidebar.youtube", "YouTube"), path: "/platforms/youtube", icon: LayoutGrid, isOverview: true },
          ],
        },
        {
          kind: "links",
          id: "youtube-channel",
          labelKey: "sidebar.channel",
          label: t("sidebar.channel", "Channel"),
          entries: [
            { labelKey: "sidebar.youtubeManagement", label: t("sidebar.youtubeManagement", "YouTube Channel"), path: "/youtube", icon: MonitorPlay, visibleWhen: flagOn("youtubeManagement") },
          ],
        },
        {
          kind: "links",
          id: "youtube-engage",
          labelKey: "sidebar.engage",
          label: t("sidebar.engage", "Engage"),
          isEngage: true,
          entries: [
            {
              labelKey: "sidebar.comments",
              label: t("sidebar.comments", "Comments"),
              path: "/platforms/youtube/comments",
              icon: MessageCircle,
              visibleWhen: (flags) => Boolean(flags.commentManager && flags.youtubeComments),
            },
            { labelKey: "sidebar.agentSetup", label: t("sidebar.agentSetup", "Agent Setup"), path: "/platforms/youtube/agent", icon: Bot, visibleWhen: flagOn("youtubeComments") },
          ],
        },
        {
          kind: "links",
          id: "youtube-insights",
          labelKey: "sidebar.insights",
          label: t("sidebar.insights", "Insights"),
          entries: [
            { labelKey: "sidebar.youtubeAnalytics", label: t("sidebar.youtubeAnalytics", "YouTube Analytics"), path: "/analytics/youtube", icon: BarChart3, visibleWhen: flagOn("analyticsYoutube") },
            { labelKey: "sidebar.youtubeBenchmark", label: t("sidebar.youtubeBenchmark", "YouTube Benchmark"), path: "/youtube/benchmark", icon: Scale, visibleWhen: flagOn("youtubeBenchmark") },
          ],
        },
      ],
    },
    {
      id: "whatsapp",
      labelKey: "sidebar.whatsapp",
      label: t("sidebar.whatsapp", "WhatsApp"),
      icon: getPlatformIcon("whatsapp"),
      platform: "whatsapp",
      sections: [
        {
          kind: "links",
          id: "whatsapp-overview",
          labelKey: "sidebar.overview",
          label: t("sidebar.overview", "Overview"),
          entries: [
            { labelKey: "sidebar.whatsapp", label: t("sidebar.whatsapp", "WhatsApp"), path: "/platforms/whatsapp", icon: LayoutGrid, isOverview: true },
          ],
        },
        {
          kind: "links",
          id: "whatsapp-engage",
          labelKey: "sidebar.engage",
          label: t("sidebar.engage", "Engage"),
          isEngage: true,
          entries: [
            whatsappEntry("conversations", {
              labelKey: "sidebar.inbox",
              label: t("sidebar.inbox", "Inbox"),
              icon: Inbox,
              visibleWhen: whatsAppVisible,
            }),
            {
              labelKey: "sidebar.agentSetup",
              label: t("sidebar.agentSetup", "Agent Setup"),
              path: "/platforms/whatsapp/agent",
              icon: Bot,
              visibleWhen: whatsAppVisible,
              matchPaths: [
                "/platforms/whatsapp/agent",
                whatsappSectionRoute("auto-replies"),
                whatsappSectionRoute("automation"),
              ],
              matchPrefixes: [whatsappSectionRoute("ai-agent")],
            },
          ],
        },
        {
          kind: "links",
          id: "whatsapp-chats",
          labelKey: "sidebar.chats",
          label: t("sidebar.chats", "Chats"),
          entries: [
            whatsappEntry("", { labelKey: "sidebar.whatsappBusiness", label: t("sidebar.whatsappBusiness", "WhatsApp Business"), icon: MessageSquare, visibleWhen: whatsAppVisible }),
            whatsappEntry("pipelines", { labelKey: "sidebar.whatsappPipelines", label: t("sidebar.whatsappPipelines", "Pipelines"), icon: Kanban, visibleWhen: whatsAppVisible }),
            whatsappEntry("agents", { labelKey: "sidebar.whatsappAgents", label: t("sidebar.whatsappAgents", "Agents"), icon: UserCog, visibleWhen: whatsAppVisible }),
            whatsappEntry("analytics", { labelKey: "sidebar.whatsappAnalytics", label: t("sidebar.whatsappAnalytics", "Analytics"), icon: BarChart3, visibleWhen: whatsAppVisible }),
            whatsappEntry("response-stats", { labelKey: "sidebar.whatsappResponseStats", label: t("sidebar.whatsappResponseStats", "Response Stats"), icon: PieChart, visibleWhen: whatsAppVisible }),
          ],
        },
        {
          kind: "links",
          id: "whatsapp-contacts",
          labelKey: "sidebar.contacts",
          label: t("sidebar.contacts", "Contacts"),
          entries: [
            whatsappEntry("contacts", { labelKey: "sidebar.whatsappContacts", label: t("sidebar.whatsappContacts", "Contact List"), icon: Users, visibleWhen: whatsAppVisible }),
          ],
        },
        {
          kind: "links",
          id: "whatsapp-messaging",
          labelKey: "sidebar.messaging",
          label: t("sidebar.messaging", "Messaging"),
          entries: [
            whatsappEntry("templates", { labelKey: "sidebar.whatsappTemplates", label: t("sidebar.whatsappTemplates", "Templates"), icon: FileText, visibleWhen: whatsAppVisible }),
            whatsappEntry("quick-replies", { labelKey: "sidebar.whatsappQuickReplies", label: t("sidebar.whatsappQuickReplies", "Quick Replies"), icon: Zap, visibleWhen: whatsAppVisible }),
            whatsappEntry("broadcasts", { labelKey: "sidebar.whatsappBroadcasts", label: t("sidebar.whatsappBroadcasts", "Broadcasting"), icon: Radio, visibleWhen: whatsAppVisible }),
            whatsappEntry("scheduled", { labelKey: "sidebar.whatsappScheduled", label: t("sidebar.whatsappScheduled", "Scheduled"), icon: Clock, visibleWhen: whatsAppVisible }),
            whatsappEntry("catalog", { labelKey: "sidebar.whatsappCatalog", label: t("sidebar.whatsappCatalog", "Catalog"), icon: Package, visibleWhen: whatsAppVisible }),
            { labelKey: "sidebar.whatsappShop", label: t("sidebar.whatsappShop", "WhatsApp Shop"), path: "/whatsapp-shop", icon: ShoppingBag, visibleWhen: flagOn("whatsappShop") },
          ],
        },
        {
          kind: "links",
          id: "whatsapp-setup",
          labelKey: "sidebar.setup",
          label: t("sidebar.setup", "Setup"),
          entries: [
            whatsappEntry("setup", {
              labelKey: "sidebar.whatsappSetup",
              label: t("sidebar.whatsappSetup", "Connection & Setup"),
              icon: Settings2,
              visibleWhen: whatsAppVisible,
              matchPaths: [whatsappSectionRoute("setup"), whatsappSectionRoute("webhooks")],
            }),
            whatsappEntry("profile", { labelKey: "sidebar.whatsappProfile", label: t("sidebar.whatsappProfile", "Profile"), icon: Building2, visibleWhen: whatsAppVisible }),
            whatsappEntry("docs", { labelKey: "sidebar.whatsappDocs", label: t("sidebar.whatsappDocs", "Docs"), icon: BookOpen, visibleWhen: whatsAppVisible }),
          ],
        },
      ],
    },
    {
      id: "setup",
      labelKey: "sidebar.setup",
      label: t("sidebar.setup", "Setup"),
      icon: SlidersHorizontal,
      sections: [
        {
          kind: "links",
          id: "setup-accounts",
          labelKey: "sidebar.accounts",
          label: t("sidebar.accounts", "Accounts"),
          entries: [
            { labelKey: "sidebar.connectedAccounts", label: t("sidebar.connectedAccounts", "Connected Accounts"), path: "/profiles", icon: Link2 },
            { labelKey: "userMenu.health", label: t("userMenu.health", "Health"), path: "/connection-health", icon: Activity },
            { labelKey: "sidebar.otherChannels", label: t("sidebar.otherChannels", "Other Channels"), path: "/platforms/other", icon: Globe },
          ],
        },
        {
          kind: "links",
          id: "setup-account",
          labelKey: "sidebar.account",
          label: t("sidebar.account", "Account"),
          entries: [
            { labelKey: "userMenu.settings", label: t("userMenu.settings", "Settings"), path: "/settings", icon: Settings, matchPaths: ["/settings", "/profile"] },
            { labelKey: "userMenu.aiCredits", label: t("userMenu.aiCredits", "AI Credits"), path: "/credits", icon: Zap, visibleWhen: nonAdminOnly },
            { labelKey: "sidebar.whatsNew", label: t("sidebar.whatsNew", "What's New"), path: "/whats-new", icon: Newspaper, matchPrefixes: ["/whats-new"] },
            { labelKey: "sidebar.docs", label: t("sidebar.docs", "Docs"), path: "https://postora.cloud/docs", icon: BookOpen, external: true },
            { labelKey: "sidebar.pricing", label: t("sidebar.pricing", "Pricing"), path: "/pricing", icon: CreditCard },
          ],
        },
        {
          kind: "links",
          id: "setup-developers",
          labelKey: "sidebar.developers",
          label: t("sidebar.developers", "Developers"),
          entries: [
            { labelKey: "userMenu.mcpApi", label: t("userMenu.mcpApi", "MCP & API"), path: "/api-keys", icon: Key },
            { labelKey: "sidebar.uploadLimits", label: t("sidebar.uploadLimits", "Upload Limits"), path: "/upload-limits", icon: Gauge },
          ],
        },
      ],
    },
  ];
}

/**
 * Legacy account menu sections for the header avatar dropdown, retained until plan step 10.
 */
export function buildAccountMenuSections(t: NavTranslator): NavLinkSection[] {
  return [
    {
      kind: "links",
      id: "account-menu",
      labelKey: "userMenu.tools",
      label: t("userMenu.tools", "Tools & Support"),
      entries: [
        { labelKey: "userMenu.aiCredits", label: t("userMenu.aiCredits", "AI Credits"), path: "/credits", icon: Zap, visibleWhen: nonAdminOnly },
        { labelKey: "userMenu.postAnalytics", label: t("userMenu.postAnalytics", "Post Analytics"), path: "/analytics", icon: BarChart3 },
        { labelKey: "userMenu.templates", label: t("userMenu.templates", "Templates"), path: "/templates", icon: FileText },
        { labelKey: "userMenu.mediaLibrary", label: t("userMenu.mediaLibrary", "Media Library"), path: "/media", icon: FolderOpen },
        { labelKey: "userMenu.mcpApi", label: t("userMenu.mcpApi", "MCP & API"), path: "/api-keys", icon: Key },
        { labelKey: "userMenu.health", label: t("userMenu.health", "Health"), path: "/connection-health", icon: Activity },
        { labelKey: "userMenu.systemLogs", label: t("userMenu.systemLogs", "System Logs"), path: "/admin/logs", icon: ScrollText, visibleWhen: adminOnly },
        { labelKey: "userMenu.contactUs", label: t("userMenu.contactUs", "Contact Us"), path: "/contact", icon: Mail },
      ],
    },
    {
      kind: "links",
      id: "account-settings",
      labelKey: "userMenu.preferences",
      label: t("userMenu.preferences", "Preferences"),
      entries: [
        { labelKey: "userMenu.settings", label: t("userMenu.settings", "Settings"), path: "/settings", icon: Settings },
      ],
    },
  ];
}

/** The navigation tree in the current language. */
export function useNavTree(): NavWorkspace[] {
  const { t } = useTranslation("nav");
  return useMemo(() => buildNavTree((key, fallback) => t(key, fallback)), [t]);
}

/** Avatar dropdown account sections in the current language (until step 10). */
export function useAccountMenuSections(): NavLinkSection[] {
  const { t } = useTranslation("nav");
  return useMemo(() => buildAccountMenuSections((key, fallback) => t(key, fallback)), [t]);
}

function resolveEntries(entries: NavEntry[], flags: FeatureFlags, ctx: NavContext): NavEntry[] {
  const out: NavEntry[] = [];
  for (const entry of entries) {
    if (entry.visibleWhen && entry.visibleWhen(flags, ctx) !== true) continue;
    const matchPaths = entry.resolveMatchPaths ? entry.resolveMatchPaths(flags, ctx) : entry.matchPaths;
    if (entry.resolvePath) {
      const resolved = entry.resolvePath(flags, ctx);
      if (!resolved) continue;
      out.push({ ...entry, matchPaths, path: resolved });
      continue;
    }
    out.push(matchPaths === entry.matchPaths ? entry : { ...entry, matchPaths });
  }
  return out;
}

export function visibleSectionEntries(
  sections: NavLinkSection[],
  flags: FeatureFlags,
  ctx: NavContext,
): NavLinkSection[] {
  return sections
    .map((section): NavLinkSection => ({
      ...section,
      entries: resolveEntries(section.entries, flags, ctx),
    }))
    .filter((section) => section.entries.length > 0);
}

/**
 * Filter the navigation tree for a viewer. Hidden entries drop out, and any
 * section or workspace left empty disappears. A platform workspace is also hidden
 * when it has no visible entries beyond its overview page, its platform is not
 * connected on the current brand, and it is not the currently open platform route.
 */
export function visibleNav(tree: NavWorkspace[], flags: FeatureFlags, ctx: NavContext): NavWorkspace[] {
  return tree
    .map((workspace): NavWorkspace => ({
      ...workspace,
      sections: visibleSectionEntries(workspace.sections, flags, ctx),
    }))
    .filter((workspace) => {
      if (workspace.sections.length === 0) return false;
      if (!workspace.platform) return true;

      const hasExtraEntries = workspace.sections.some((section) =>
        !section.isEngage && section.entries.some((entry) => !entry.isOverview),
      );
      const isConnected = ctx.connectedPlatforms?.has(workspace.platform) ?? false;
      const activeTarget = ctx.activePathname !== undefined
        ? resolveNavLocation(ctx.activePathname, ctx.activeSearch ?? "")
        : null;
      const isCurrentPlatformRoute =
        ctx.activeWorkspaceId === workspace.id ||
        (activeTarget !== null &&
          workspace.sections.some((section) =>
            section.entries.some((entry) =>
              entryMatchesLocation(entry, activeTarget.pathname, activeTarget.search),
            ),
          ));

      return hasExtraEntries || isConnected || isCurrentPlatformRoute;
    });
}

/**
 * Returns the platform workspace id when `pathname` targets a platform overview page
 * (`/platforms/<platform>`), so a disconnected platform keeps its rail icon while open.
 */
export function activePlatformOverviewWorkspaceId(pathname: string): RailPlatform | undefined {
  const match = matchPath({ path: "/platforms/:platform", end: true }, pathname);
  const slug = match?.params.platform?.toLowerCase();
  return slug && (RAIL_PLATFORMS as readonly string[]).includes(slug) ? (slug as RailPlatform) : undefined;
}

function matchesRouterPath(pattern: string, pathname: string): boolean {
  return Boolean(matchPath({ path: pattern, end: true }, pathname));
}

function matchesSegmentPrefix(pathname: string, prefix: string): boolean {
  return (
    matchesRouterPath(prefix, pathname) ||
    Boolean(matchPath({ path: `${prefix}/*`, end: false }, pathname))
  );
}

function entryMatchesLocation(entry: NavEntry, pathname: string, search: string): boolean {
  if (entry.external) return false;

  if (entry.excludePrefixes?.some((prefix) => matchesSegmentPrefix(pathname, prefix))) {
    return false;
  }

  if (entry.matchPaths?.some((candidate) => matchesRouterPath(candidate, pathname))) {
    return true;
  }

  if (entry.matchPrefixes?.some((prefix) => matchesSegmentPrefix(pathname, prefix))) {
    return true;
  }

  if (entry.path.includes("?")) {
    const [entryPathname, entryQuery] = entry.path.split("?");
    if (matchesRouterPath(entryPathname, pathname) && search === `?${entryQuery}`) {
      return true;
    }
    return matchesRouterPath(entryPathname, pathname) && !entry.matchPaths;
  }

  return matchesRouterPath(entry.path, pathname);
}

function resolveNavLocation(pathname: string, search: string): { pathname: string; search: string } {
  if (matchesRouterPath(WHATSAPP_BASE_PATH, pathname) && search) {
    const legacyTarget = whatsappLegacyTabTarget(new URLSearchParams(search).get("tab"));
    if (legacyTarget) {
      const [targetPathname, targetQuery] = legacyTarget.split("?");
      return {
        pathname: targetPathname,
        search: targetQuery ? `?${targetQuery}` : "",
      };
    }
  }
  return { pathname, search };
}

export interface ActiveNavMatch {
  workspaceId: string;
  activeEntryPath: string | null;
}

/**
 * Resolve the single current workspace and entry from `visibleTree` for the active URL.
 * Per spec §9.2, routes that are not visible in `visibleTree` (e.g. nav-only-gated
 * routes with their flag off) fall back to the `"all"` workspace with no current entry.
 */
export function resolveActiveNav(
  pathname: string,
  search: string,
  visibleTree: NavWorkspace[],
): ActiveNavMatch {
  const target = resolveNavLocation(pathname, search);

  for (const workspace of visibleTree) {
    for (const section of workspace.sections) {
      for (const entry of section.entries) {
        if (entryMatchesLocation(entry, target.pathname, target.search)) {
          return {
            workspaceId: workspace.id,
            activeEntryPath: entry.path,
          };
        }
      }
    }
  }

  return {
    workspaceId: visibleTree.some((ws) => ws.id === "all")
      ? "all"
      : visibleTree[0]?.id ?? "all",
    activeEntryPath: null,
  };
}
