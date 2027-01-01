import { useQueryClient } from "@tanstack/react-query";

export interface PlatformResult {
  id: string;
  platform: string;
  status: string | null;
  social_account_id?: string | null;
  error_message?: string | null;
  /** The provider's own record of the result, including the publish outcome marker. */
  response_data?: Record<string, unknown> | null;
}

export interface PostWithResults {
  id: string;
  media_file_ids?: string[] | null;
  metadata?: Record<string, unknown>;
  platformResults?: PlatformResult[];
}

export const invalidatePostQueries = (queryClient: ReturnType<typeof useQueryClient>) => {
  queryClient.invalidateQueries({ queryKey: ["posts_with_results"] });
  queryClient.invalidateQueries({ queryKey: ["posts"] });
  queryClient.invalidateQueries({ queryKey: ["post_stats"] });
  queryClient.invalidateQueries({ queryKey: ["media-files"] });
};
