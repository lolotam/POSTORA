import { useAuth } from "./useAuth";
import type { HistoryAccountsCache } from "./history/useHistoryAccounts";
import type { HistoryPost } from "./history/historyDeletion";
import { usePostRetry } from "./history/usePostRetry";
import { usePostDelete } from "./history/usePostDelete";

// Re-export types for backward compatibility
export type { PostWithResults, PlatformResult } from "./history/historyUtils";

export function useHistoryActions(posts: HistoryPost[], accounts: HistoryAccountsCache) {
  const retry = usePostRetry();
  const { user } = useAuth();
  const del = usePostDelete(user?.id, posts, accounts);

  return {
    // Retry state
    retryingPostId: retry.retryingPostId,
    bulkRetrying: retry.bulkRetrying,
    bulkRetryProgress: retry.bulkRetryProgress,

    ...del,

    // Retry dialog
    retryDialogPost: retry.retryDialogPost,
    setRetryDialogPost: retry.setRetryDialogPost,
    retrySelectedAccountIds: retry.retrySelectedAccountIds,
    retryLoading: retry.retryLoading,

    // Retry media
    retryMediaDialogPost: retry.retryMediaDialogPost,
    setRetryMediaDialogPost: retry.setRetryMediaDialogPost,
    retryMediaFiles: retry.retryMediaFiles,
    setRetryMediaFiles: retry.setRetryMediaFiles,
    retryMediaUploading: retry.retryMediaUploading,
    retryMediaInputRef: retry.retryMediaInputRef,

    // Actions
    handleRetryFailed: retry.handleRetryFailed,
    handleRetrySinglePlatform: retry.handleRetrySinglePlatform,
    handleRetryWithAccounts: retry.handleRetryWithAccounts,
    handleRetryWithNewMedia: retry.handleRetryWithNewMedia,
    handleBulkRetry: retry.handleBulkRetry,
    openRetryMediaDialog: retry.openRetryMediaDialog,
    isTikTokMediaError: retry.isTikTokMediaError,
    toggleRetryAccountSelection: retry.toggleRetryAccountSelection,
  };
}
