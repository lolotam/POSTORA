import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
  Activity,
  AtSign,
  BarChart3,
  Bot,
  BookOpen,
  CalendarDays,
  Camera,
  Clock,
  Facebook,
  FileText,
  FolderOpen,
  Headphones,
  Inbox,
  Key,
  LayoutDashboard,
  Mail,
  Megaphone,
  MessageCircle,
  PenTool,
  Send,
  Settings,
  ShoppingBag,
  Sparkles,
  Users,
  Video,
  Workflow,
  Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { FeatureFlags } from "@/hooks/useFeatureFlags";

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
  /** The label in the current language. */
  label: string;
  /** Internal route, or an absolute URL for an external link. */
  path: string;
  icon: LucideIcon;
  /** An absolute URL opens in a new tab instead of the router. */
  external?: boolean;
  /** Absent means the entry is always visible. */
  visibleWhen?: NavVisibilityRule;
}

/** A collapsible group: a heading plus the entries it opens. */
export interface NavGroup {
  kind: "group";
  id: string;
  label: string;
  /** Route prefix that marks the whole group as the current one. */
  basePath: string;
  entries: NavEntry[];
}

/** Entries rendered one after another, without a heading. */
export interface NavLinkSection {
  kind: "links";
  id: string;
  entries: NavEntry[];
}

export type NavSection = NavGroup | NavLinkSection;

/** A top-level workspace in the navigation tree. */
export interface NavWorkspace {
  id: string;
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
      sections: [
        {
          kind: "links",
          id: "dashboard",
          entries: [
            { label: t("sidebar.dashboard", "Dashboard"), path: "/dashboard", icon: LayoutDashboard },
          ],
        },
        {
          kind: "group",
          id: "publishing",
          label: t("sidebar.publishing", "Publishing"),
          basePath: "/post",
          entries: [
            { label: t("sidebar.createPost", "Create Post"), path: "/post", icon: Send },
            { label: t("sidebar.history", "History"), path: "/history", icon: Clock },
            { label: t("sidebar.scheduled", "Scheduled"), path: "/scheduled", icon: CalendarDays },
            { label: t("sidebar.calendar", "Calendar"), path: "/calendar", icon: CalendarDays },
            { label: t("sidebar.smartSchedule", "Smart Schedule"), path: "/smart-scheduling", icon: Sparkles, visibleWhen: flagOn("smartScheduling") },
            { label: t("sidebar.canvas", "Canvas"), path: "/canvas", icon: PenTool, visibleWhen: canvasVisible },
          ],
        },
        {
          kind: "links",
          id: "accounts",
          entries: [
            { label: t("sidebar.users", "Users"), path: "/profiles", icon: Users },
            { label: t("sidebar.youtubeManagement", "YouTube Channel"), path: "/youtube", icon: Video, visibleWhen: flagOn("youtubeManagement") },
            { label: t("sidebar.youtubeBenchmark", "YouTube Benchmark"), path: "/youtube/benchmark", icon: Video, visibleWhen: flagOn("youtubeBenchmark") },
          ],
        },
        {
          kind: "group",
          id: "analytics",
          label: t("sidebar.analytics", "Analytics"),
          basePath: "/analytics/",
          entries: [
            { label: t("sidebar.facebook", "Facebook"), path: "/analytics/facebook", icon: Facebook, visibleWhen: flagOn("analyticsFacebook") },
            { label: t("sidebar.instagram", "Instagram"), path: "/analytics/instagram", icon: Camera, visibleWhen: flagOn("analyticsInstagram") },
            { label: t("sidebar.threads", "Threads"), path: "/analytics/threads", icon: AtSign, visibleWhen: flagOn("analyticsThreads") },
            { label: t("sidebar.tiktok", "TikTok"), path: "/analytics/tiktok", icon: Video, visibleWhen: flagOn("analyticsTiktok") },
            { label: t("sidebar.youtube", "YouTube"), path: "/analytics/youtube", icon: Video, visibleWhen: flagOn("analyticsYoutube") },
          ],
        },
        {
          kind: "group",
          id: "automation",
          label: t("sidebar.automation", "Automation"),
          basePath: "/automation",
          entries: [
            { label: t("sidebar.overview", "Overview"), path: "/automation", icon: Sparkles },
            { label: t("sidebar.agentSetup", "Agent Setup"), path: "/automation/agents", icon: Bot },
            // Sits beside Agent Setup deliberately: this is the human half of the same
            // conversation pipeline the AI agent handles. It lived under Ad Manager until
            // 2026-09-08, which put a live support queue next to advertising tools.
            { label: t("sidebar.humanAgent", "Human Agent"), path: "/human-agent", icon: Headphones, visibleWhen: flagOn("humanAgent") },
            { label: t("sidebar.unifiedInboxes", "Unified Inboxes"), path: "/messaging", icon: Inbox, visibleWhen: anyMessagingFlagOn },
            { label: t("sidebar.commentManager", "Comment Manager"), path: "/comments", icon: MessageCircle, visibleWhen: flagOn("commentManager") },
            { label: t("sidebar.audienceContacts", "Audience & Contacts"), path: "/automation/audience", icon: Users, visibleWhen: flagOn("audienceHub") },
            { label: t("sidebar.commentWorkflow", "Comment Workflow"), path: "/automation/comment-workflow", icon: Workflow, visibleWhen: flagOn("commentWorkflow") },
          ],
        },
        {
          kind: "group",
          id: "ad",
          label: t("sidebar.adManager", "Ad Manager"),
          basePath: "/ad-",
          entries: [
            { label: t("sidebar.adManager", "Ad Manager"), path: "/ad-manager", icon: Megaphone, visibleWhen: flagOn("adManager") },
            { label: t("sidebar.adAnalytics", "Ad Analytics"), path: "/ad-analytics", icon: BarChart3, visibleWhen: flagOn("adAnalytics") },
            { label: t("sidebar.leadsCrm", "Leads CRM"), path: "/leads-crm", icon: Users, visibleWhen: flagOn("leadsCrm") },
            { label: t("sidebar.whatsappShop", "WhatsApp Shop"), path: "/whatsapp-shop", icon: ShoppingBag, visibleWhen: flagOn("whatsappShop") },
          ],
        },
        {
          kind: "links",
          id: "resources",
          entries: [
            { label: t("sidebar.docs", "Docs"), path: "https://postora.cloud/docs", icon: BookOpen, external: true },
            { label: t("sidebar.pricing", "Pricing"), path: "/pricing", icon: BarChart3 },
          ],
        },
      ],
    },
    {
      id: "account",
      sections: [
        {
          kind: "links",
          id: "account-menu",
          entries: [
            { label: t("userMenu.aiCredits", "AI Credits"), path: "/credits", icon: Zap, visibleWhen: nonAdminOnly },
            { label: t("userMenu.postAnalytics", "Post Analytics"), path: "/analytics", icon: BarChart3 },
            { label: t("userMenu.templates", "Templates"), path: "/templates", icon: FileText },
            { label: t("userMenu.mediaLibrary", "Media Library"), path: "/media", icon: FolderOpen },
            { label: t("userMenu.mcpApi", "MCP & API"), path: "/api-keys", icon: Key },
            { label: t("userMenu.health", "Health"), path: "/connection-health", icon: Activity },
            { label: t("userMenu.systemLogs", "System Logs"), path: "/admin/logs", icon: BookOpen, visibleWhen: adminOnly },
            { label: t("userMenu.contactUs", "Contact Us"), path: "/contact", icon: Mail },
          ],
        },
        {
          kind: "links",
          id: "account-settings",
          entries: [
            { label: t("userMenu.settings", "Settings"), path: "/settings", icon: Settings },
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
