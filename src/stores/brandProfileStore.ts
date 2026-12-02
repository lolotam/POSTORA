import { create } from "zustand";
import { persist } from "zustand/middleware";

interface BrandProfileStoreState {
  byUser: Record<string, string>;
  setSelectedProfileId: (userId: string, profileId: string) => void;
  clearSelectedProfileId: (userId: string) => void;
}

/**
 * Persists the currently selected brand (`social_profile_id`) per authenticated user
 * so switching accounts on a shared browser never leaks another user's selection.
 */
export const useBrandProfileStore = create<BrandProfileStoreState>()(
  persist(
    (set) => ({
      byUser: {},
      setSelectedProfileId: (userId, profileId) =>
        set((state) => ({
          byUser: { ...state.byUser, [userId]: profileId },
        })),
      clearSelectedProfileId: (userId) =>
        set((state) => {
          const next = { ...state.byUser };
          delete next[userId];
          return { byUser: next };
        }),
    }),
    {
      name: "postora.selectedBrandProfile",
    },
  ),
);
