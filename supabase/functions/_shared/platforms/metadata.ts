/**
 * Canonical platform publishing metadata contract stored in `posts.metadata`.
 *
 * Kept dependency-free (zero external imports) so both Edge Functions
 * (`n8n-api`, `process-post`) and unit suites can share one type contract
 * without pulling runtime SDK graphs into typechecked boundaries.
 */

export interface LinkedInDestinationRef {
  account_id: string;
  destination_id: string;
}

export type TikTokPrivacyLevel =
  | "SELF_ONLY"
  | "FOLLOWER_OF_CREATOR"
  | "MUTUAL_FOLLOW_FRIENDS"
  | "PUBLIC_TO_EVERYONE";

export type TikTokPostMode = "DIRECT_POST";

/**
 * The platforms that can carry their own caption in the post metadata.
 *
 * Every platform Postora publishes to has a caption, so every platform can
 * carry one of its own. The key is the platform, the value is the copy.
 */
export type PlatformCaptionKey =
  | "facebook"
  | "instagram"
  | "tiktok"
  | "twitter"
  | "linkedin"
  | "pinterest"
  | "youtube"
  | "threads"
  | "bluesky"
  | "reddit"
  | "whatsapp";

export interface PlatformMetadata {
  // Account selection & request-level delivery
  selected_account_ids?: string[] | null;
  webhook_url?: string;
  webhook_secret?: string;
  operation?: "upload_photos" | "upload_video" | "upload_text" | "upload_document";
  upload_async?: boolean;
  wait_for_completion?: boolean;
  poll_interval?: number;
  timeout?: number;
  timezone?: string;
  alt_text?: string | null;
  first_comment?: string | null;

  /**
   * The copy every platform publishes, when the creator wrote one for it.
   *
   * A platform without an entry here publishes the master copy. The keys are
   * the platforms, so the map stays readable in the database and in the API.
   */
  platform_captions?: Partial<Record<PlatformCaptionKey, string | null>> | null;

  // ─────────────────────────────────────────────────────────────────────────
  // BLUESKY
  // ─────────────────────────────────────────────────────────────────────────
  bluesky_alt_text?: string | null;
  bluesky_language?: string | null;
  bluesky_embed_link?: string | null;
  bluesky_content_warning?: "sexual" | "nudity" | "porn" | "graphic-media" | "gore" | null;
  bluesky_adult_content?: boolean;
  bluesky_reply_control?: "everyone" | "following" | "mentioned" | null;
  bluesky_reply_settings?: {
    selectedOption: "anyone" | "nobody" | "following" | "mentioned" | "list";
    selectedListUri: string | null;
  } | null;

  // ─────────────────────────────────────────────────────────────────────────
  // FACEBOOK
  // ─────────────────────────────────────────────────────────────────────────
  facebook_post_type?: ("feed" | "story" | "reel")[] | "feed" | "story" | "reel" | null;
  facebook_page_id?: string | null;
  facebook_media_type?: "REELS" | "STORIES" | ("REELS" | "STORIES")[] | null;
  facebook_location?: string | null;
  facebook_location_id?: string | null;
  facebook_first_comment?: string | null;
  facebook_link?: string | null;
  facebook_share_to_story?: boolean;
  facebook_reel_description?: string | null;
  facebook_tags?: string | null;
  facebook_reel_collaborator?: string | null;
  facebook?: {
    pageId?: string;
    mediaType?: "REELS" | "STORIES" | ("REELS" | "STORIES")[];
  };

  // ─────────────────────────────────────────────────────────────────────────
  // INSTAGRAM
  // ─────────────────────────────────────────────────────────────────────────
  instagram_post_type?: ("feed" | "story" | "reel")[] | "feed" | "story" | "reel" | null;
  instagram_media_type?: "feed" | "stories" | ("feed" | "stories")[] | null;
  instagram_location?: string | null;
  instagram_first_comment?: string | null;
  instagram_collaborator?: string | null;
  instagram_collaborators?: string[] | null;
  instagram_user_tags?: string[] | null;
  instagram_title?: string | null;
  instagram_share_to_feed?: boolean;
  instagram_share_to_story?: boolean;
  instagram_cover_thumbnail_offset?: number | null;
  /** The public URL of the Reel's cover image. The Reel container only. */
  instagram_cover_url?: string | null;
  instagram_audio_name?: string | null;
  instagram_alt_text?: string | null;
  instagram_location_id?: string | null;
  instagram_hide_like_counts?: boolean;
  instagram_disable_comments?: boolean;
  instagram?: {
    mediaType?: "feed" | "stories" | ("feed" | "stories")[];
    collaborators?: string[];
    userTags?: string[];
    locationId?: string;
    title?: string;
    altText?: string;
    firstComment?: string;
    audioName?: string;
    shareToFeed?: boolean;
  };

  // ─────────────────────────────────────────────────────────────────────────
  // LINKEDIN
  // ─────────────────────────────────────────────────────────────────────────
  linkedin_visibility?: "public" | "connections" | null;
  linkedin_first_comment?: string | null;
  /** The copy LinkedIn publishes when the creator wrote one for it. */
  linkedin_description?: string | null;
  linkedin_article_link?: string | null;
  linkedin_destination_ids?: string[] | null;
  linkedin_destinations?: LinkedInDestinationRef[] | null;
  /** @deprecated single-page legacy field; superseded by linkedin_destination_ids */
  linkedin_page_id?: string | null;
  linkedin?: {
    pageId?: string;
    articleUrl?: string;
  };

  // ─────────────────────────────────────────────────────────────────────────
  // PINTEREST
  // ─────────────────────────────────────────────────────────────────────────
  pinterest_board_id?: string | null;
  pinterest_title?: string | null;
  pinterest_link?: string | null;
  pinterest_alt_text?: string | null;
  pinterest_note?: string | null;
  pinterest?: {
    boardId?: string;
    title?: string;
    link?: string;
    altText?: string;
  };

  // ─────────────────────────────────────────────────────────────────────────
  // REDDIT
  // ─────────────────────────────────────────────────────────────────────────
  reddit_subreddit?: string | null;
  reddit_title?: string | null;
  reddit_post_type?: "self" | "link" | "image" | null;
  reddit_link_url?: string | null;
  reddit_spoiler?: boolean;
  reddit_nsfw?: boolean;
  reddit_send_replies?: boolean;
  reddit_flair?: string | null;

  // ─────────────────────────────────────────────────────────────────────────
  // THREADS
  // ─────────────────────────────────────────────────────────────────────────
  threads_reply_control?: "everyone" | "followers" | "following" | "mentioned" | null;
  threads_hide_from_feed?: boolean;
  threads_alt_text?: string | null;
  threads_location_id?: string | null;
  threads_cross_share_to_ig?: boolean;
  threads_cross_share_to_ig_dark_mode?: boolean;
  threads_first_comment?: string | null;
  /** Set by the browser when it dropped the location before sending (see usePlatformSettings). */
  threads_location_skipped_reason?: string | null;
  threads_topic_tag?: string | null;

  // ─────────────────────────────────────────────────────────────────────────
  // TIKTOK
  // ─────────────────────────────────────────────────────────────────────────
  tiktok_privacy_level?: TikTokPrivacyLevel | null;
  tiktok_creator_info_required?: boolean;
  tiktok_post_mode?: TikTokPostMode | null;
  tiktok_allow_comment?: boolean;
  tiktok_allow_duet?: boolean;
  tiktok_allow_stitch?: boolean;
  tiktok_disclose_content?: boolean;
  tiktok_your_brand?: boolean;
  tiktok_branded_content?: boolean;
  tiktok_ai_generated?: boolean;
  tiktok_title?: string | null;

  // ─────────────────────────────────────────────────────────────────────────
  // TWITTER/X
  // ─────────────────────────────────────────────────────────────────────────
  twitter_thread_mode?: boolean;
  twitter_post_as_long_tweet?: boolean;
  twitter_custom_title?: string | null;
  twitter_reply_settings?: "everyone" | "following" | "mentionedUsers" | "subscribers" | "verified" | null;
  twitter_for_super_followers_only?: boolean;
  twitter_share_with_followers?: boolean;
  twitter_reply_to_tweet_id?: string | null;
  twitter_quote_tweet_url?: string | null;
  twitter_tagged_user_ids?: string[] | null;
  twitter_exclude_reply_user_ids?: string[] | null;
  twitter_place_id?: string | null;
  twitter_community_id?: string | null;
  twitter_dm_deep_link?: string | null;
  twitter_nullcast?: boolean;
  twitter_thumbnail_url?: string | null;
  twitter_poll_enabled?: boolean;
  twitter_poll_options?: string[] | null;
  twitter_poll_duration?: number | null;

  // ─────────────────────────────────────────────────────────────────────────
  // YOUTUBE
  // ─────────────────────────────────────────────────────────────────────────
  youtube_video_type?: "video" | "short" | null;
  youtube_title?: string | null;
  youtube_description?: string | null;
  youtube_visibility?: "public" | "unlisted" | "private" | null;
  youtube_privacy?: "public" | "unlisted" | "private" | null;
  youtube_category?: string | null;
  youtube_tags?: string[] | null;
  youtube_made_for_kids?: boolean | null;
  youtube_self_declared_for_kids?: boolean | null;
  youtube_public_stats_viewable?: boolean;
  youtube_contains_synthetic_media?: boolean | null;
  youtube_has_paid_product_placement?: boolean | null;
  youtube_has_paid_promotion?: boolean | null;
  youtube_scheduled_start_time?: string | null;
  youtube_publish_at?: string | null;
  youtube_playlist_id?: string | null;
  youtube_caption?: {
    language: string;
    name: string;
    format: "srt" | "vtt";
    content?: string;
  } | null;
  youtube_notify_subscribers?: boolean;
  youtube_default_language?: string | null;
  youtube_video_language?: string | null;
  youtube_audio_language?: string | null;
  youtube_recording_date?: string | null;
  youtube_thumbnail_url?: string | null;
  youtube_license?: "youtube" | "creativeCommon" | null;
  youtube_allowed_countries?: string[] | null;
  youtube_blocked_countries?: string[] | null;
  youtube_first_comment?: string | null;
  youtube_allow_embedding?: boolean;
  youtube_shorts?: boolean;
  youtube_comments_moderation?: "none" | "moderate" | "hold_all" | null;
  youtube_sort_order?: "newest" | "top" | null;
  youtube_declaration_proof?: unknown;
}
