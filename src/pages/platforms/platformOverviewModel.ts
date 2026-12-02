import type { FeatureFlags } from "@/hooks/useFeatureFlags";
import type { SocialAccount } from "@/hooks/useSocialAccounts";
import type { PlatformPost } from "@/hooks/usePosts";
import { isTokenExpired } from "@/lib/tokenUtils";
import type { Platform } from "@/lib/types";
import { RAIL_PLATFORMS, type RailPlatform } from "@/components/layout/navTree";

export type PlatformSharedLinkKind =
  | "inbox"
  | "comments"
  | "mentions"
  | "agent"
  | "analytics"
  | "youtubeChannel"
  | "youtubeBenchmark"
  | "adManager"
  | "adAnalytics"
  | "leadsCrm"
  | "whatsappBusiness"
  | "whatsappShop";

export interface PlatformSharedLink {
  kind: PlatformSharedLinkKind;
  to: string;
}

export interface PostWithPlatformResults {
  status?: string | null;
  scheduled_at?: string | null;
  platforms?: readonly string[] | null;
  metadata?: unknown;
  platformResults?: readonly Pick<PlatformPost, "platform" | "social_account_id" | "status">[];
}

function readSelectedAccountIds(metadata: unknown): string[] | undefined {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const raw = (metadata as Record<string, unknown>).selected_account_ids;
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((id): id is string => typeof id === "string");
}

export interface PlatformOverviewStats {
  connectedCount: number;
  attentionCount: number;
  publishedCount: number;
  scheduledCount: number;
  failedCount: number;
}

export const OTHER_CHANNEL_PLATFORMS: readonly Platform[] = [
  "pinterest",
  "linkedin",
  "twitter",
  "bluesky",
  "reddit",
];

export function isRailPlatform(value: string | undefined): value is RailPlatform {
  return Boolean(value && (RAIL_PLATFORMS as readonly string[]).includes(value));
}

/**
 * Resolve the shared-page links a platform overview page may display,
 * strictly enforcing the spec §3 capability matrix AND each target page's
 * feature flag so no link can open a fallback platform.
 */
export function getPlatformSharedLinks(
  platform: RailPlatform,
  flags: FeatureFlags,
): PlatformSharedLink[] {
  const links: PlatformSharedLink[] = [];

  switch (platform) {
    case "facebook": {
      if (flags.msgFacebook) {
        links.push({ kind: "inbox", to: "/messaging?platform=facebook" });
      }
      if (flags.commentManager) {
        links.push({ kind: "comments", to: "/comments?platform=facebook" });
      }
      if (flags.msgFacebook) {
        links.push({ kind: "agent", to: "/automation/agents?platform=facebook" });
      }
      if (flags.analyticsFacebook) {
        links.push({ kind: "analytics", to: "/analytics/facebook" });
      }
      if (flags.adManager) {
        links.push({ kind: "adManager", to: "/ad-manager" });
      }
      if (flags.adAnalytics) {
        links.push({ kind: "adAnalytics", to: "/ad-analytics" });
      }
      if (flags.leadsCrm) {
        links.push({ kind: "leadsCrm", to: "/leads-crm" });
      }
      break;
    }

    case "instagram": {
      if (flags.msgInstagram) {
        links.push({ kind: "inbox", to: "/messaging?platform=instagram" });
      }
      if (flags.commentManager) {
        links.push({ kind: "comments", to: "/comments?platform=instagram" });
      }
      if (flags.msgInstagram) {
        links.push({ kind: "agent", to: "/automation/agents?platform=instagram" });
      }
      if (flags.analyticsInstagram) {
        links.push({ kind: "analytics", to: "/analytics/instagram" });
      }
      break;
    }

    case "threads": {
      if (flags.msgThreads) {
        links.push({ kind: "mentions", to: "/messaging/thread" });
        links.push({ kind: "agent", to: "/automation/agents?platform=threads" });
      }
      if (flags.analyticsThreads) {
        links.push({ kind: "analytics", to: "/analytics/threads" });
      }
      break;
    }

    case "tiktok": {
      if (flags.analyticsTiktok) {
        links.push({ kind: "analytics", to: "/analytics/tiktok" });
      }
      break;
    }

    case "youtube": {
      if (flags.commentManager && flags.youtubeComments) {
        links.push({ kind: "comments", to: "/comments?platform=youtube" });
      }
      if (flags.youtubeComments) {
        links.push({
          kind: "agent",
          to: "/automation/agents?platform=youtube&surface=comments",
        });
      }
      if (flags.youtubeManagement) {
        links.push({ kind: "youtubeChannel", to: "/youtube" });
      }
      if (flags.analyticsYoutube) {
        links.push({ kind: "analytics", to: "/analytics/youtube" });
      }
      if (flags.youtubeBenchmark) {
        links.push({ kind: "youtubeBenchmark", to: "/youtube/benchmark" });
      }
      break;
    }

    case "whatsapp": {
      if (flags.msgWhatsapp) {
        links.push({ kind: "inbox", to: "/messaging?platform=whatsapp" });
        links.push({ kind: "agent", to: "/automation/agents?platform=whatsapp" });
        links.push({ kind: "whatsappBusiness", to: "/messaging/whatsapp" });
      }
      if (flags.whatsappShop) {
        links.push({ kind: "whatsappShop", to: "/whatsapp-shop" });
      }
      break;
    }
  }

  return links;
}

function belongsUnambiguouslyToBrand(
  selectedAccountIds: string[] | undefined,
  brandAccountIds: ReadonlySet<string>,
  otherBrandPlatformAccountIds: ReadonlySet<string>,
  totalBrandCount: number,
  hasPlatformAccountInBrand: boolean,
): boolean {
  if (selectedAccountIds && selectedAccountIds.length > 0) {
    const matchesBrand = selectedAccountIds.some((id) => brandAccountIds.has(id));
    if (!matchesBrand) return false;
    // If an unattributed result came from a post also targeting another brand's account
    // on this platform, we cannot attribute it solely to the current brand.
    const matchesOtherBrand = selectedAccountIds.some((id) => otherBrandPlatformAccountIds.has(id));
    return !matchesOtherBrand;
  }
  return totalBrandCount <= 1 && hasPlatformAccountInBrand;
}

/**
 * Compute brand-scoped platform overview counts from the already-loaded
 * `useSocialAccounts` and `usePostsWithResults` datasets (no new queries).
 */
export function computePlatformOverviewStats(
  platform: RailPlatform,
  brandAccountsForPlatform: readonly SocialAccount[],
  postsWithResults: readonly PostWithPlatformResults[],
  totalBrandCount: number,
  nowMs: number = Date.now(),
  otherBrandPlatformAccountIds: ReadonlySet<string> = new Set(),
): PlatformOverviewStats {
  const brandAccountIds = new Set(brandAccountsForPlatform.map((a) => a.id));
  const hasPlatformAccountInBrand = brandAccountsForPlatform.length > 0;

  const attentionCount = brandAccountsForPlatform.filter(
    (account) => Boolean(account.needs_reauth) || isTokenExpired(account.token_expires_at),
  ).length;

  let publishedCount = 0;
  let scheduledCount = 0;
  let failedCount = 0;

  for (const post of postsWithResults) {
    const selectedIds = readSelectedAccountIds(post.metadata);
    const isScheduled =
      (post.status === "pending" || post.status === "scheduled") &&
      Boolean(post.scheduled_at) &&
      Date.parse(post.scheduled_at!) > nowMs &&
      Boolean(post.platforms?.includes(platform)) &&
      belongsUnambiguouslyToBrand(
        selectedIds,
        brandAccountIds,
        otherBrandPlatformAccountIds,
        totalBrandCount,
        hasPlatformAccountInBrand,
      );

    if (isScheduled) {
      scheduledCount += 1;
    }

    let postPublished = false;
    let postFailed = false;

    for (const result of post.platformResults ?? []) {
      if (result.platform !== platform) continue;

      const matchesBrand = result.social_account_id
        ? brandAccountIds.has(result.social_account_id)
        : belongsUnambiguouslyToBrand(
            selectedIds,
            brandAccountIds,
            otherBrandPlatformAccountIds,
            totalBrandCount,
            hasPlatformAccountInBrand,
          );

      if (!matchesBrand) continue;

      if (result.status === "success") postPublished = true;
      else if (result.status === "failed") postFailed = true;
    }

    if (postPublished) publishedCount += 1;
    if (postFailed) failedCount += 1;
  }

  return {
    connectedCount: brandAccountsForPlatform.length,
    attentionCount,
    publishedCount,
    scheduledCount,
    failedCount,
  };
}
