import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "../useAuth";
import {
  canonicalHistoryAccountIds,
  toHistoryAccountInfo,
  type AccountInfo,
  type HistoryAccountRow,
} from "./accountDisplay";

export type HistoryAccountsCache = Record<string, AccountInfo>;

/**
 * How long a fetched history-account map stays fresh across remounts.
 *
 * The History page loses all local state on every unmount, and before this
 * hook each visit refetched every account behind the visible results. A short
 * bounded freshness keeps rapid back-and-forth navigation on one fetch while
 * still revalidating when the user comes back later.
 */
const HISTORY_ACCOUNTS_STALE_TIME_MS = 30_000;

/**
 * Server state for the account info (handle, avatar, profile name, TikTok
 * handle) shown next to History results.
 *
 * Keyed by the authenticated user and the canonical sorted distinct account
 * ids, so a change in either fetches fresh data instead of serving another
 * user's or an older result set. Fetching is skipped entirely for empty or
 * unauthenticated states. Inactive historical accounts stay included: the
 * query filters by id only, never by `is_active`, because old posts can
 * reference accounts that were disconnected later.
 *
 * The key sits under the existing `social_accounts` prefix, so the realtime
 * subscription and disconnect flows that already invalidate that prefix keep
 * this cache current without a new subscription.
 */
export function useHistoryAccounts(accountIds: ReadonlyArray<string | null | undefined>) {
  const { user } = useAuth();

  const canonicalIdsKey = useMemo(
    () => canonicalHistoryAccountIds(accountIds).join(","),
    [accountIds],
  );
  const canonicalIds = useMemo(
    () => (canonicalIdsKey ? canonicalIdsKey.split(",") : []),
    [canonicalIdsKey],
  );

  return useQuery({
    queryKey: ["social_accounts", user?.id, "history_display", canonicalIdsKey],
    queryFn: async (): Promise<HistoryAccountsCache> => {
      // refetch() bypasses `enabled`, so the fn itself must refuse the
      // unauthenticated and empty-id states instead of issuing a request
      // with an empty `in("id", [])` filter.
      if (!user || canonicalIds.length === 0) return {};

      const { data, error } = await supabase
        .from("social_accounts")
        .select(
          `
          id,
          platform,
          is_active,
          platform_username,
          avatar_url,
          account_metadata,
          social_profile_id,
          social_profiles!social_accounts_social_profile_id_fkey (
            name
          )
        `,
        )
        .eq("user_id", user.id)
        .in("id", canonicalIds);

      if (error) throw error;

      const cache: HistoryAccountsCache = {};
      for (const row of (data ?? []) as HistoryAccountRow[]) {
        cache[row.id] = toHistoryAccountInfo(row);
      }
      return cache;
    },
    enabled: !!user && canonicalIds.length > 0,
    staleTime: HISTORY_ACCOUNTS_STALE_TIME_MS,
    retry: false,
  });
}
