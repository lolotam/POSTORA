/**
 * Shared TikTok creator_info lookup used by both `tiktok-oauth` (browser UX)
 * and `n8n-api/platformLookups.ts` (`GET /api/v1/tiktok/creator-info`).
 */

import { fetchTextWithDeadline } from "./request-timeout.ts";
import { queryCreatorInfo, type CreatorLookup } from "./tiktokContentPostingApi.ts";

const TIKTOK_CREATOR_INFO_URL = "https://open.tiktokapis.com/v2/post/publish/creator_info/query/";
const TIKTOK_USER_INFO_URL =
  "https://open.tiktokapis.com/v2/user/info/?fields=open_id,union_id,avatar_url,display_name";
const TIKTOK_USER_INFO_TIMEOUT_MS = 10_000;

function isSpamOrBanBlock(errorCode: string | undefined, errorMessage: string): boolean {
  const lower = errorMessage.toLowerCase();
  return (
    errorCode === "spam_risk_too_many_posts" ||
    errorCode === "spam_risk_user_banned_from_posting" ||
    errorCode === "user_posting_banned" ||
    lower.includes("posting limit") ||
    lower.includes("too many posts") ||
    lower.includes("cannot post")
  );
}

async function fetchTikTokDisplayProfile(
  fetcher: typeof fetch,
  accessToken: string,
): Promise<{ displayName: string | null; avatarUrl: string | null }> {
  try {
    const { text } = await fetchTextWithDeadline(
      TIKTOK_USER_INFO_URL,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      TIKTOK_USER_INFO_TIMEOUT_MS,
      fetcher,
    );
    const data = JSON.parse(text) as {
      data?: { user?: { display_name?: unknown; avatar_url?: unknown } };
    } | null;
    const user = data?.data?.user;
    return {
      displayName: typeof user?.display_name === "string" && user.display_name.length > 0
        ? user.display_name
        : null,
      avatarUrl: typeof user?.avatar_url === "string" && user.avatar_url.length > 0
        ? user.avatar_url
        : null,
    };
  } catch (e) {
    console.warn("Failed to fetch user info for nickname:", e);
    return { displayName: null, avatarUrl: null };
  }
}

/**
 * Normalized, fail-closed TikTok creator_info lookup for API and MCP callers.
 * Never returns raw upstream error messages or third-party avatar URLs.
 */
export async function fetchNormalizedTikTokCreatorInfo(
  fetcher: typeof fetch,
  accessToken: string,
  fallbackUsername: string | null,
  fallbackAvatar: string | null,
): Promise<CreatorLookup> {
  return await queryCreatorInfo(fetcher, accessToken, fallbackUsername, fallbackAvatar);
}

/**
 * Preserves `tiktok-oauth`'s browser UX contract while sharing the creator_info
 * query and user-profile enrichment outside `tiktok-oauth/index.ts`.
 */
export async function fetchTikTokOAuthCreatorInfo(
  fetcher: typeof fetch,
  accessToken: string,
  fallbackUsername: string | null,
  fallbackAvatar: string | null,
): Promise<Record<string, unknown>> {
  const { text } = await fetchTextWithDeadline(
    TIKTOK_CREATOR_INFO_URL,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    },
    TIKTOK_USER_INFO_TIMEOUT_MS,
    fetcher,
  );
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid TikTok creator info response");
  }
  const creatorData = parsed as {
    data?: Record<string, unknown>;
    error?: { code?: string; message?: string };
  };

  let creatorPostingBlocked = false;
  let postingBlockedReason = "";
  if (creatorData.error && creatorData.error.code !== "ok") {
    const errorCode = creatorData.error.code;
    const errorMessage = creatorData.error.message || "Failed to get creator info";
    if (isSpamOrBanBlock(errorCode, errorMessage)) {
      creatorPostingBlocked = true;
      postingBlockedReason = "You've reached your TikTok daily posting limit. Please try again later.";
    } else {
      throw new Error(errorMessage);
    }
  }

  const profile = await fetchTikTokDisplayProfile(fetcher, accessToken);
  const creatorNickname = profile.displayName;
  const creatorAvatarUrl = profile.avatarUrl || fallbackAvatar;
  const creatorInfoData = creatorData.data || (creatorData as Record<string, unknown>);

  return {
    ...creatorInfoData,
    creator_nickname: creatorNickname,
    creator_avatar_url: creatorAvatarUrl,
    creator_username: fallbackUsername,
    creator_posting_blocked: creatorPostingBlocked,
    posting_blocked_reason: postingBlockedReason,
  };
}
