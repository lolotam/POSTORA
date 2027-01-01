/**
 * Pure mapping of a `social_accounts` row (with its profile-name join) to the
 * display info the History page shows next to each platform result.
 *
 * Kept free of React and Supabase so the mapping rules — TikTok handle
 * extraction, profile-name fallback, id canonicalisation — are testable
 * without rendering or a backend (ARCHITECTURE.md §34).
 */

export interface AccountInfo {
  threadsDeleteBlocked?: boolean;
  username: string | null;
  avatarUrl: string | null;
  profileName: string | null;
  tiktokUsername?: string | null; // The actual TikTok handle from account_metadata
}

/** Shape of the row the History accounts query returns, before mapping. */
export interface HistoryAccountRow {
  id: string;
  platform: string;
  is_active?: boolean;
  platform_username: string | null;
  avatar_url: string | null;
  account_metadata: Record<string, unknown> | null;
  social_profile_id: string | null;
  social_profiles: { name: unknown } | null;
}

export function toHistoryAccountInfo(row: HistoryAccountRow): AccountInfo {
  // For TikTok, extract the actual username from account_metadata
  let tiktokUsername: string | null = null;
  if (row.platform === "tiktok" && row.account_metadata) {
    const candidates = [row.account_metadata.tiktok_username, row.account_metadata.creator_username];
    const firstString = candidates.find(
      (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
    );
    tiktokUsername = firstString ?? null;
  }

  const profileName = row.social_profiles?.name;

  const capabilities = row.account_metadata?.capabilities as { canDeleteThreadsPosts?: boolean } | undefined;
  const blocked = row.platform === "threads" && (row.is_active === false || capabilities?.canDeleteThreadsPosts === false);
  return {
    ...(blocked ? { threadsDeleteBlocked: true } : {}),
    username: row.platform_username ?? null,
    avatarUrl: row.avatar_url ?? null,
    profileName: typeof profileName === "string" ? profileName : null,
    tiktokUsername,
  };
}

/**
 * Canonical form of the account ids behind a set of history results:
 * distinct, sorted, and free of blank ids. The sort makes the derived
 * React Query key independent of the order results happened to arrive in.
 */
export function canonicalHistoryAccountIds(ids: ReadonlyArray<string | null | undefined>): string[] {
  return [...new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0))].sort();
}
