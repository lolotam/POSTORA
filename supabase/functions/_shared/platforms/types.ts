/**
 * Shared types for platform handlers
 * These types are used across all platform posting functions
 */

import { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";
import type { PlatformMetadata } from "./metadata.ts";

export type { PlatformCaptionKey, PlatformMetadata } from "./metadata.ts";

/**
 * Result returned by platform posting functions
 */
export interface PlatformPostResult {
  id: string;
  url?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Base post data structure passed to platform handlers
 */
export interface BasePostData {
  id: string;
  caption: string | null;
  platforms: string[];
  scheduled_at: string | null;
  metadata: PlatformMetadata | null;
  media_file_ids: string[] | null;
}

/**
 * Social account data for posting
 */
export interface SocialAccountData {
  id: string;
  platform: string;
  platform_user_id: string;
  platform_username: string | null;
  access_token: string;
  refresh_token: string | null;
  account_metadata: Record<string, unknown> | null;
}

/**
 * Media file data for posting
 */
export interface MediaFileData {
  id: string;
  file_path: string;
  file_type: string;
  mime_type: string | null;
  publicUrl: string;
}

/**
 * Context passed to platform handlers
 */
export interface PlatformPostContext {
  supabase: SupabaseClient;
  post: BasePostData;
  account: SocialAccountData;
  mediaUrls: string[];
  userId: string;
}
