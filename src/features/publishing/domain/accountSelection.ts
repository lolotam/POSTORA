import type { Platform } from "@/lib/types";

export interface ConnectedAccountRef {
  id: string;
  platform: Platform | string;
}

/**
 * Whether at least one connected account for `platform` is currently selected.
 *
 * Shared by `CreatePost` (cover-upload invalidation) and `PlatformSettingsSection`
 * (rendering platform tabs) so both agree in the same render before effect-synced
 * `selectedPlatforms` updates settle.
 */
export function hasSelectedConnectedAccount(
  connectedAccounts: readonly ConnectedAccountRef[],
  selectedAccountIds: readonly string[],
  platform: Platform,
): boolean {
  return connectedAccounts.some(
    (account) => account.platform === platform && selectedAccountIds.includes(account.id),
  );
}
