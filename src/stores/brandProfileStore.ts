import { create } from "zustand";

const USER_BRAND_KEY_PREFIX = "postora.selectedBrandProfile.";

function userBrandStorageKey(userId: string): string {
  return `${USER_BRAND_KEY_PREFIX}${userId}`;
}

export function readStoredBrandProfileId(userId: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(userBrandStorageKey(userId));
  } catch {
    return null;
  }
}

function writeStoredBrandProfileId(userId: string, profileId: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (profileId === null) {
      window.localStorage.removeItem(userBrandStorageKey(userId));
    } else {
      window.localStorage.setItem(userBrandStorageKey(userId), profileId);
    }
  } catch {
    // Ignore storage quota or private-mode access errors.
  }
}

interface BrandProfileStoreState {
  byUser: Record<string, string>;
  setSelectedProfileId: (userId: string, profileId: string) => void;
  clearSelectedProfileId: (userId: string) => void;
}

/**
 * Persists the currently selected brand (`social_profile_id`) per authenticated user
 * under a user-specific storage key so concurrent tabs signed into different accounts
 * never overwrite each other's saved brand selection.
 */
export const useBrandProfileStore = create<BrandProfileStoreState>()((set) => ({
  byUser: {},
  setSelectedProfileId: (userId, profileId) => {
    writeStoredBrandProfileId(userId, profileId);
    set((state) => ({
      byUser: { ...state.byUser, [userId]: profileId },
    }));
  },
  clearSelectedProfileId: (userId) => {
    writeStoredBrandProfileId(userId, null);
    set((state) => {
      const next = { ...state.byUser };
      delete next[userId];
      return { byUser: next };
    });
  },
}));
