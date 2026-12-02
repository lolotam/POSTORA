import { useCallback, useMemo, useRef, useState } from "react";
import { useAuth } from "@/hooks/useAuth";
import { useSocialAccounts, type SocialAccount } from "@/hooks/useSocialAccounts";
import { useEnsureDefaultProfile, useSocialProfiles, type SocialProfile } from "@/hooks/useSocialProfiles";
import { useBrandProfileStore } from "@/stores/brandProfileStore";

/**
 * Filter active social accounts to the currently selected brand (`social_profile_id`).
 *
 * - Before profiles resolve (`isResolved === false`), returns `[]` so accounts from other
 *   brands are never exposed or acted on during initial load or after a failed profile query.
 * - When resolved with no profiles yet (`activeProfileId === null`), returns `accounts`
 *   so single-account onboarding before profile creation keeps working.
 * - When a brand is selected, accounts whose `social_profile_id` is `null` remain visible
 *   with the selected brand (matching `useSocialAccounts`).
 */
export function scopeAccountsByBrand<T extends { social_profile_id: string | null }>(
  accounts: readonly T[],
  activeProfileId: string | null,
  isResolved = true,
): T[] {
  if (!isResolved) return [];
  if (!activeProfileId) return [...accounts];
  return accounts.filter(
    (account) => account.social_profile_id === activeProfileId || account.social_profile_id === null,
  );
}

export interface BrandProfileSelection {
  profiles: SocialProfile[];
  activeProfile: SocialProfile | null;
  activeProfileId: string | null;
  setSelectedProfileId: (profileId: string) => void;
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  isResolved: boolean;
  refetchProfiles: () => Promise<unknown>;
}

/** Resolves and updates the active brand (`social_profile_id`) for the current user. */
export function useBrandProfile(): BrandProfileSelection {
  const { user } = useAuth();
  const {
    data: profilesData,
    isLoading,
    isError = false,
    error = null,
    refetch,
  } = useSocialProfiles();
  const userId = user?.id ?? null;

  const hasError = Boolean(isError);
  const isResolved = !isLoading && !hasError && profilesData !== undefined;
  const profiles = useMemo(() => (isResolved ? profilesData : []), [isResolved, profilesData]);

  const storedProfileId = useBrandProfileStore((state) =>
    userId ? state.byUser[userId] ?? null : null,
  );
  const persistSelection = useBrandProfileStore((state) => state.setSelectedProfileId);

  const activeProfile = useMemo(() => {
    if (!isResolved || profiles.length === 0) return null;
    if (storedProfileId) {
      const matched = profiles.find((profile) => profile.id === storedProfileId);
      if (matched) return matched;
    }
    return profiles[0];
  }, [isResolved, profiles, storedProfileId]);

  const setSelectedProfileId = useCallback(
    (profileId: string) => {
      if (!userId) return;
      persistSelection(userId, profileId);
    },
    [userId, persistSelection],
  );

  const refetchProfiles = useCallback(async () => {
    if (typeof refetch !== "function") return undefined;
    return refetch();
  }, [refetch]);

  return {
    profiles,
    activeProfile,
    activeProfileId: activeProfile?.id ?? null,
    setSelectedProfileId,
    isLoading,
    isError: hasError,
    error,
    isResolved,
    refetchProfiles,
  };
}

export interface BrandScopedAccountsResult extends BrandProfileSelection {
  accounts: SocialAccount[];
  allAccounts: SocialAccount[];
  accountsLoading: boolean;
  refetchAccounts: () => Promise<unknown>;
}

/** Active social accounts scoped to the currently selected brand (`social_profile_id`). */
export function useBrandScopedAccounts(): BrandScopedAccountsResult {
  const brand = useBrandProfile();
  const {
    data: allAccounts = [],
    isLoading: accountsLoading,
    refetch: refetchAccounts,
  } = useSocialAccounts();

  const accounts = useMemo(
    () => scopeAccountsByBrand(allAccounts, brand.activeProfileId, brand.isResolved),
    [allAccounts, brand.activeProfileId, brand.isResolved],
  );

  return {
    ...brand,
    accounts,
    allAccounts,
    accountsLoading,
    refetchAccounts,
  };
}

/**
 * Returns a single-flight `resolveProfileId` helper and `isResolving` flag.
 * Refuses to resolve while brand profiles are still loading or failed, and shares
 * one in-flight mutation across concurrent clicks so duplicate default profiles are not created.
 */
export function useEnsureBrandProfileId(
  activeProfileId: string | null,
  isResolved = true,
  onError?: (error: unknown) => void,
): { resolveProfileId: () => Promise<string | null>; isResolving: boolean } {
  const ensureDefaultProfile = useEnsureDefaultProfile();
  const inFlightRef = useRef<Promise<string | null> | null>(null);
  const [isResolving, setIsResolving] = useState(false);

  const resolveProfileId = useCallback(async () => {
    if (!isResolved) return null;
    if (activeProfileId) return activeProfileId;
    if (inFlightRef.current) return inFlightRef.current;

    const task = (async () => {
      setIsResolving(true);
      try {
        const createdId = await ensureDefaultProfile.mutateAsync();
        return typeof createdId === "string" ? createdId : null;
      } catch (error) {
        onError?.(error);
        return null;
      } finally {
        inFlightRef.current = null;
        setIsResolving(false);
      }
    })();

    inFlightRef.current = task;
    return task;
  }, [activeProfileId, isResolved, ensureDefaultProfile, onError]);

  return { resolveProfileId, isResolving };
}
