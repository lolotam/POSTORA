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
  ShoppingBag,
  Sparkles,
  Users,
  Video,
  Workflow,
  Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { FeatureFlags } from "@/hooks/useFeatureFlags";

/** The only role signal the navigation rules read. */
export interface NavContext {
  isAdmin: boolean;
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
  labelKey: string;
  label: string;
  icon: LucideIcon;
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

/** The top level of the tree. The rail shows one workspace per platform group. */
export interface NavWorkspace {
  id: string;
  sections: NavSection[];
}

/** The entry shows while its flag is on. */
const flagOn = (key: keyof FeatureFlags): NavVisibilityRule => (flags) => flags[key];

/** The unified inbox exists as soon as one messaging platform is on. */
const anyMessagingFlagOn: NavVisibilityRule = (flags) =>
  flags.msgWhatsapp || flags.msgFacebook || flags.msgInstagram || flags.msgThreads;

/** Admins keep the Canvas entry even with the flag off, so they can still reach it. */
const canvasVisible: NavVisibilityRule = (flags, ctx) => ctx.isAdmin || flags.canvas;

/** AI credits belong to regular users; admins have the admin dashboard instead. */
const nonAdminOnly: NavVisibilityRule = (_flags, ctx) => !ctx.isAdmin;

/** System logs are an admin tool. */
const adminOnly: NavVisibilityRule = (_flags, ctx) => ctx.isAdmin;

/**
 * The sidebar as it stands today: the same items, in the same order, under the
 * same groups. The rules are the ones the layout used to spell out inline.
 *
 * The labels are translated here, not where the tree is rendered, because the
 * Arabic coverage gate finds translation keys by scanning the source for
 * literal translator calls, and the CI refuses to merge a change that hides
 * them from it.
 */
export function buildSidebarTree(t: NavTranslator): NavWorkspace {
  return {
    id: "main",
    sections: [
      {
        kind: "links",
        id: "dashboard",
        entries: [
          { labelKey: "sidebar.dashboard", label: t("sidebar.dashboard", "Dashboard"), path: "/dashboard", icon: LayoutDashboard },
        ],
      },
      {
        kind: "group",
        id: "publishing",
        labelKey: "sidebar.publishing",
        label: t("sidebar.publishing", "Publishing"),
        icon: Send,
        basePath: "/post",
        entries: [
          { labelKey: "sidebar.createPost", label: t("sidebar.createPost", "Create Post"), path: "/post", icon: Send },
          { labelKey: "sidebar.history", label: t("sidebar.history", "History"), path: "/history", icon: Clock },
          { labelKey: "sidebar.scheduled", label: t("sidebar.scheduled", "Scheduled"), path: "/scheduled", icon: CalendarDays },
          { labelKey: "sidebar.calendar", label: t("sidebar.calendar", "Calendar"), path: "/calendar", icon: CalendarDays },
          { labelKey: "sidebar.smartSchedule", label: t("sidebar.smartSchedule", "Smart Schedule"), path: "/smart-scheduling", icon: Sparkles, visibleWhen: flagOn("smartScheduling") },
          { labelKey: "sidebar.canvas", label: t("sidebar.canvas", "Canvas"), path: "/canvas", icon: PenTool, visibleWhen: canvasVisible },
        ],
      },
      {
        kind: "links",
        id: "accounts",
        entries: [
          { labelKey: "sidebar.users", label: t("sidebar.users", "Users"), path: "/profiles", icon: Users },
          { labelKey: "sidebar.youtubeManagement", label: t("sidebar.youtubeManagement", "YouTube Channel"), path: "/youtube", icon: Video, visibleWhen: flagOn("youtubeManagement") },
          { labelKey: "sidebar.youtubeBenchmark", label: t("sidebar.youtubeBenchmark", "YouTube Benchmark"), path: "/youtube/benchmark", icon: Video, visibleWhen: flagOn("youtubeBenchmark") },
        ],
      },
      {
        kind: "group",
        id: "analytics",
        labelKey: "sidebar.analytics",
        label: t("sidebar.analytics", "Analytics"),
        icon: BarChart3,
        basePath: "/analytics/",
        entries: [
          { labelKey: "sidebar.facebook", label: t("sidebar.facebook", "Facebook"), path: "/analytics/facebook", icon: Facebook, visibleWhen: flagOn("analyticsFacebook") },
          { labelKey: "sidebar.instagram", label: t("sidebar.instagram", "Instagram"), path: "/analytics/instagram", icon: Camera, visibleWhen: flagOn("analyticsInstagram") },
          { labelKey: "sidebar.threads", label: t("sidebar.threads", "Threads"), path: "/analytics/threads", icon: AtSign, visibleWhen: flagOn("analyticsThreads") },
          { labelKey: "sidebar.tiktok", label: t("sidebar.tiktok", "TikTok"), path: "/analytics/tiktok", icon: Video, visibleWhen: flagOn("analyticsTiktok") },
          { labelKey: "sidebar.youtube", label: t("sidebar.youtube", "YouTube"), path: "/analytics/youtube", icon: Video, visibleWhen: flagOn("analyticsYoutube") },
        ],
      },
      {
        kind: "group",
        id: "automation",
        labelKey: "sidebar.automation",
        label: t("sidebar.automation", "Automation"),
        icon: Sparkles,
        basePath: "/automation",
        entries: [
          { labelKey: "sidebar.overview", label: t("sidebar.overview", "Overview"), path: "/automation", icon: Sparkles },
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
        icon: Megaphone,
        basePath: "/ad-",
        entries: [
          { labelKey: "sidebar.adManager", label: t("sidebar.adManager", "Ad Manager"), path: "/ad-manager", icon: Megaphone, visibleWhen: flagOn("adManager") },
          { labelKey: "sidebar.adAnalytics", label: t("sidebar.adAnalytics", "Ad Analytics"), path: "/ad-analytics", icon: BarChart3, visibleWhen: flagOn("adAnalytics") },
          { labelKey: "sidebar.leadsCrm", label: t("sidebar.leadsCrm", "Leads CRM"), path: "/leads-crm", icon: Users, visibleWhen: flagOn("leadsCrm") },
          { labelKey: "sidebar.whatsappShop", label: t("sidebar.whatsappShop", "WhatsApp Shop"), path: "/whatsapp-shop", icon: ShoppingBag, visibleWhen: flagOn("whatsappShop") },
        ],
      },
      {
        kind: "links",
        id: "resources",
        entries: [
          { labelKey: "sidebar.docs", label: t("sidebar.docs", "Docs"), path: "https://postora.cloud/docs", icon: BookOpen, external: true },
          { labelKey: "sidebar.pricing", label: t("sidebar.pricing", "Pricing"), path: "/pricing", icon: BarChart3 },
        ],
      },
    ],
  };
}

/** The account menu behind the avatar, with the entries it opens. */
export function buildAccountMenuTree(t: NavTranslator): NavWorkspace {
  return {
    id: "account",
    sections: [
      {
        kind: "links",
        id: "account-menu",
        entries: [
          { labelKey: "userMenu.aiCredits", label: t("userMenu.aiCredits", "AI Credits"), path: "/credits", icon: Zap, visibleWhen: nonAdminOnly },
          { labelKey: "userMenu.postAnalytics", label: t("userMenu.postAnalytics", "Post Analytics"), path: "/analytics", icon: BarChart3 },
          { labelKey: "userMenu.templates", label: t("userMenu.templates", "Templates"), path: "/templates", icon: FileText },
          { labelKey: "userMenu.mediaLibrary", label: t("userMenu.mediaLibrary", "Media Library"), path: "/media", icon: FolderOpen },
          { labelKey: "userMenu.mcpApi", label: t("userMenu.mcpApi", "MCP & API"), path: "/api-keys", icon: Key },
          { labelKey: "userMenu.health", label: t("userMenu.health", "Health"), path: "/connection-health", icon: Activity },
          { labelKey: "userMenu.systemLogs", label: t("userMenu.systemLogs", "System Logs"), path: "/admin/logs", icon: BookOpen, visibleWhen: adminOnly },
          { labelKey: "userMenu.contactUs", label: t("userMenu.contactUs", "Contact Us"), path: "/contact", icon: Mail },
        ],
      },
    ],
  };
}

/** The sidebar tree in the current language. */
export function useSidebarTree(): NavWorkspace {
  const { t } = useTranslation("nav");
  return useMemo(() => buildSidebarTree((key, fallback) => t(key, fallback)), [t]);
}

/** The account menu in the current language. */
export function useAccountMenuTree(): NavWorkspace {
  const { t } = useTranslation("nav");
  return useMemo(() => buildAccountMenuTree((key, fallback) => t(key, fallback)), [t]);
}

/** The entries of a section this viewer can see, in tree order. */
function visibleEntries(entries: NavEntry[], flags: FeatureFlags, ctx: NavContext): NavEntry[] {
  return entries.filter((entry) => entry.visibleWhen?.(flags, ctx) ?? true);
}

/**
 * The tree as this viewer sees it. Hidden entries drop out, and a section with
 * nothing left in it disappears too, so the sidebar never shows an empty group.
 */
export function visibleNav(workspace: NavWorkspace, flags: FeatureFlags, ctx: NavContext): NavWorkspace {
  const sections = workspace.sections
    .map((section): NavSection => ({ ...section, entries: visibleEntries(section.entries, flags, ctx) }))
    .filter((section) => section.entries.length > 0);
  return { ...workspace, sections };
}
