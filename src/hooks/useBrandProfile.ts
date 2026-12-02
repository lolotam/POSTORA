import { useCallback, useMemo } from "react";
import { useAuth } from "@/hooks/useAuth";
import { useSocialAccounts, type SocialAccount } from "@/hooks/useSocialAccounts";
import { useEnsureDefaultProfile, useSocialProfiles, type SocialProfile } from "@/hooks/useSocialProfiles";
import { useBrandProfileStore } from "@/stores/brandProfileStore";

/**
 * Filter active social accounts to the currently selected brand (`social_profile_id`).
 * When no brand profile exists yet (`activeProfileId === null`), returns `accounts` unchanged
 * so single-account setups before profile creation keep working.
 */
export function scopeAccountsByBrand<T extends { social_profile_id: string | null }>(
  accounts: readonly T[],
  activeProfileId: string | null,
): T[] {
  if (!activeProfileId) return [...accounts];
  return accounts.filter((account) => account.social_profile_id === activeProfileId);
}

export interface BrandProfileSelection {
  profiles: SocialProfile[];
  activeProfile: SocialProfile | null;
  activeProfileId: string | null;
  setSelectedProfileId: (profileId: string) => void;
  isLoading: boolean;
}

/** Resolves and updates the active brand (`social_profile_id`) for the current user. */
export function useBrandProfile(): BrandProfileSelection {
  const { user } = useAuth();
  const { data: profiles = [], isLoading } = useSocialProfiles();
  const userId = user?.id ?? null;

  const storedProfileId = useBrandProfileStore((state) =>
    userId ? state.byUser[userId] ?? null : null,
  );
  const persistSelection = useBrandProfileStore((state) => state.setSelectedProfileId);

  const activeProfile = useMemo(() => {
    if (profiles.length === 0) return null;
    if (storedProfileId) {
      const matched = profiles.find((profile) => profile.id === storedProfileId);
      if (matched) return matched;
    }
    return profiles[0];
  }, [profiles, storedProfileId]);

  const setSelectedProfileId = useCallback(
    (profileId: string) => {
      if (!userId) return;
      persistSelection(userId, profileId);
    },
    [userId, persistSelection],
  );

  return {
    profiles,
    activeProfile,
    activeProfileId: activeProfile?.id ?? null,
    setSelectedProfileId,
    isLoading,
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
    () => scopeAccountsByBrand(allAccounts, brand.activeProfileId),
    [allAccounts, brand.activeProfileId],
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
 * Returns the active brand profile ID, lazily creating the user's default profile
 * when none exists yet so connect/reconnect actions always target a real brand.
 */
export function useEnsureBrandProfileId(
  activeProfileId: string | null,
  onError?: (error: unknown) => void,
): () => Promise<string | null> {
  const ensureDefaultProfile = useEnsureDefaultProfile();

  return useCallback(async () => {
    if (activeProfileId) return activeProfileId;
    try {
      const createdId = await ensureDefaultProfile.mutateAsync();
      return typeof createdId === "string" ? createdId : null;
    } catch (error) {
      onError?.(error);
      return null;
    }
  }, [activeProfileId, ensureDefaultProfile, onError]);
}
