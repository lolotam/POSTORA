import { createElement, useMemo, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import {
  Activity,
  BarChart3,
  Bot,
  BookOpen,
  CalendarClock,
  CalendarDays,
  Clock,
  CreditCard,
  FileText,
  FolderOpen,
  Headphones,
  Inbox,
  Key,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  Link2,
  Mail,
  Megaphone,
  MessageCircle,
  MonitorPlay,
  PenTool,
  Scale,
  ScrollText,
  Send,
  Settings,
  ShoppingBag,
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

/** Viewer state evaluated by non-flag navigation visibility rules. */
export interface NavContext {
  isAdmin: boolean;
  flagsLoading: boolean;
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
  /** Absent means the entry is always visible. */
  visibleWhen?: NavVisibilityRule;
}

/** A collapsible group: a heading plus the entries it opens. */
export interface NavGroup {
  kind: "group";
  id: string;
  /** The i18n key of the group heading, in the "nav" namespace. */
  labelKey: string;
  label: string;
  /** Route prefix that marks the whole group as the current one. */
  basePath: string;
  entries: NavEntry[];
}

/** Flat list in DashboardLayout; plan step 4 (`RailShell`) renders `labelKey`/`label` as the section heading. */
export interface NavLinkSection {
  kind: "links";
  id: string;
  /** The i18n key of the section heading, in the "nav" namespace. */
  labelKey: string;
  label: string;
  entries: NavEntry[];
}

export type NavSection = NavGroup | NavLinkSection;

/** A top-level workspace in the navigation tree. */
export interface NavWorkspace {
  id: string;
  /** The i18n key of the workspace label, in the "nav" namespace. */
  labelKey: string;
  label: string;
  icon: NavIcon;
  sections: NavSection[];
}

/** The entry shows while its effective flag (from useFeatureFlags) is on. */
const flagOn = (key: keyof FeatureFlags): NavVisibilityRule => (flags) => flags[key];

/** The unified inbox exists as soon as one messaging platform is on. */
const anyMessagingFlagOn: NavVisibilityRule = (flags) =>
  flags.msgWhatsapp || flags.msgFacebook || flags.msgInstagram || flags.msgThreads;

/** Admins keep the Canvas entry even with the flag off; non-admins wait until flags load. */
const canvasVisible: NavVisibilityRule = (flags, ctx) =>
  ctx.isAdmin || (!ctx.flagsLoading && flags.canvas);

/** AI credits belong to regular users; admins have the admin dashboard instead. */
const nonAdminOnly: NavVisibilityRule = (_flags, ctx) => !ctx.isAdmin;

/** System logs are an admin tool. */
const adminOnly: NavVisibilityRule = (_flags, ctx) => ctx.isAdmin;

/**
 * The complete navigation tree as data (workspace -> section -> entry).
 *
 * Labels are translated here via literal translator calls rather than looked up
 * dynamically at render time, because the Arabic coverage gate scans source
 * files that call `useTranslation` for literal `t` calls.
 */
export function buildNavTree(t: NavTranslator): NavWorkspace[] {
  return [
    {
      id: "main",
      labelKey: "sidebar.main",
      label: t("sidebar.main", "Main"),
      icon: Layers,
      sections: [
        {
          kind: "links",
          id: "dashboard",
          // Section headings on "links" sections are rendered by RailShell in plan step 4.
          labelKey: "sidebar.today",
          label: t("sidebar.today", "Today"),
          entries: [
            { labelKey: "sidebar.dashboard", label: t("sidebar.dashboard", "Dashboard"), path: "/dashboard", icon: LayoutDashboard },
          ],
        },
        {
          kind: "group",
          id: "publishing",
          labelKey: "sidebar.publishing",
          label: t("sidebar.publishing", "Publishing"),
          basePath: "/post",
          entries: [
            { labelKey: "sidebar.createPost", label: t("sidebar.createPost", "Create Post"), path: "/post", icon: Send },
            { labelKey: "sidebar.history", label: t("sidebar.history", "History"), path: "/history", icon: Clock },
            { labelKey: "sidebar.scheduled", label: t("sidebar.scheduled", "Scheduled"), path: "/scheduled", icon: CalendarClock },
            { labelKey: "sidebar.calendar", label: t("sidebar.calendar", "Calendar"), path: "/calendar", icon: CalendarDays },
            { labelKey: "sidebar.smartSchedule", label: t("sidebar.smartSchedule", "Smart Schedule"), path: "/smart-scheduling", icon: Sparkles, visibleWhen: flagOn("smartScheduling") },
            { labelKey: "sidebar.canvas", label: t("sidebar.canvas", "Canvas"), path: "/canvas", icon: PenTool, visibleWhen: canvasVisible },
          ],
        },
        {
          kind: "links",
          id: "accounts",
          labelKey: "sidebar.channelsAndAccounts",
          label: t("sidebar.channelsAndAccounts", "Channels & Accounts"),
          entries: [
            { labelKey: "sidebar.connectedAccounts", label: t("sidebar.connectedAccounts", "Connected Accounts"), path: "/profiles", icon: Link2 },
            { labelKey: "sidebar.youtubeManagement", label: t("sidebar.youtubeManagement", "YouTube Channel"), path: "/youtube", icon: MonitorPlay, visibleWhen: flagOn("youtubeManagement") },
            { labelKey: "sidebar.youtubeBenchmark", label: t("sidebar.youtubeBenchmark", "YouTube Benchmark"), path: "/youtube/benchmark", icon: Scale, visibleWhen: flagOn("youtubeBenchmark") },
          ],
        },
        {
          kind: "group",
          id: "analytics",
          labelKey: "sidebar.analytics",
          label: t("sidebar.analytics", "Analytics"),
          basePath: "/analytics/",
          entries: [
            { labelKey: "sidebar.facebook", label: t("sidebar.facebook", "Facebook"), path: "/analytics/facebook", icon: getPlatformIcon("facebook"), visibleWhen: flagOn("analyticsFacebook") },
            { labelKey: "sidebar.instagram", label: t("sidebar.instagram", "Instagram"), path: "/analytics/instagram", icon: getPlatformIcon("instagram"), visibleWhen: flagOn("analyticsInstagram") },
            { labelKey: "sidebar.threads", label: t("sidebar.threads", "Threads"), path: "/analytics/threads", icon: getPlatformIcon("threads"), visibleWhen: flagOn("analyticsThreads") },
            { labelKey: "sidebar.tiktok", label: t("sidebar.tiktok", "TikTok"), path: "/analytics/tiktok", icon: getPlatformIcon("tiktok"), visibleWhen: flagOn("analyticsTiktok") },
            { labelKey: "sidebar.youtube", label: t("sidebar.youtube", "YouTube"), path: "/analytics/youtube", icon: getPlatformIcon("youtube"), visibleWhen: flagOn("analyticsYoutube") },
          ],
        },
        {
          kind: "group",
          id: "automation",
          labelKey: "sidebar.automation",
          label: t("sidebar.automation", "Automation"),
          basePath: "/automation",
          entries: [
            { labelKey: "sidebar.overview", label: t("sidebar.overview", "Overview"), path: "/automation", icon: LayoutGrid },
            { labelKey: "sidebar.agentSetup", label: t("sidebar.agentSetup", "Agent Setup"), path: "/automation/agents", icon: Bot },
            // Sits beside Agent Setup deliberately: this is the human half of the same
            // conversation pipeline the AI agent handles. It lived under Ad Manager until
            // 2026-09-08, which put a live support queue next to advertising tools.
            { labelKey: "sidebar.humanAgent", label: t("sidebar.humanAgent", "Human Agent"), path: "/human-agent", icon: Headphones, visibleWhen: flagOn("humanAgent") },
            { labelKey: "sidebar.unifiedInboxes", label: t("sidebar.unifiedInboxes", "Unified Inboxes"), path: "/messaging", icon: Inbox, visibleWhen: anyMessagingFlagOn },
            { labelKey: "sidebar.commentManager", label: t("sidebar.commentManager", "Comment Manager"), path: "/comments", icon: MessageCircle, visibleWhen: flagOn("commentManager") },
            { labelKey: "sidebar.audienceContacts", label: t("sidebar.audienceContacts", "Audience & Contacts"), path: "/automation/audience", icon: Users, visibleWhen: flagOn("audienceHub") },
            { labelKey: "sidebar.commentWorkflow", label: t("sidebar.commentWorkflow", "Comment Workflow"), path: "/automation/comment-workflow", icon: Workflow, visibleWhen: flagOn("commentWorkflow") },
          ],
        },
        {
          kind: "group",
          id: "ad",
          labelKey: "sidebar.adManager",
          label: t("sidebar.adManager", "Ad Manager"),
          basePath: "/ad-",
          entries: [
            { labelKey: "sidebar.adManager", label: t("sidebar.adManager", "Ad Manager"), path: "/ad-manager", icon: Megaphone, visibleWhen: flagOn("adManager") },
            { labelKey: "sidebar.adAnalytics", label: t("sidebar.adAnalytics", "Ad Analytics"), path: "/ad-analytics", icon: TrendingUp, visibleWhen: flagOn("adAnalytics") },
            { labelKey: "sidebar.leadsCrm", label: t("sidebar.leadsCrm", "Leads CRM"), path: "/leads-crm", icon: UserCheck, visibleWhen: flagOn("leadsCrm") },
            { labelKey: "sidebar.whatsappShop", label: t("sidebar.whatsappShop", "WhatsApp Shop"), path: "/whatsapp-shop", icon: ShoppingBag, visibleWhen: flagOn("whatsappShop") },
          ],
        },
        {
          kind: "links",
          id: "resources",
          labelKey: "sidebar.resources",
          label: t("sidebar.resources", "Resources"),
          entries: [
            { labelKey: "sidebar.docs", label: t("sidebar.docs", "Docs"), path: "https://postora.cloud/docs", icon: BookOpen, external: true },
            { labelKey: "sidebar.pricing", label: t("sidebar.pricing", "Pricing"), path: "/pricing", icon: CreditCard },
          ],
        },
      ],
    },
    {
      id: "account",
      labelKey: "sidebar.account",
      label: t("sidebar.account", "Account"),
      icon: UserCog,
      sections: [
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
      ],
    },
  ];
}

/** The navigation tree in the current language. */
export function useNavTree(): NavWorkspace[] {
  const { t } = useTranslation("nav");
  return useMemo(() => buildNavTree((key, fallback) => t(key, fallback)), [t]);
}

function visibleEntries(entries: NavEntry[], flags: FeatureFlags, ctx: NavContext): NavEntry[] {
  return entries.filter((entry) => !entry.visibleWhen || entry.visibleWhen(flags, ctx) === true);
}

/**
 * Filter the navigation tree for a viewer. Hidden entries drop out, and any
 * section or workspace left empty disappears so no empty container is rendered.
 */
export function visibleNav(tree: NavWorkspace[], flags: FeatureFlags, ctx: NavContext): NavWorkspace[] {
  return tree
    .map((workspace): NavWorkspace => ({
      ...workspace,
      sections: workspace.sections
        .map((section): NavSection => ({ ...section, entries: visibleEntries(section.entries, flags, ctx) }))
        .filter((section) => section.entries.length > 0),
    }))
    .filter((workspace) => workspace.sections.length > 0);
}
