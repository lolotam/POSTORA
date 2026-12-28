import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { sanitizeErrorMessage, sanitizeErrorDetails, getSafeErrorResponse, containsSensitiveInfo } from "../_shared/errorSanitizer.ts";
import {
  WEBHOOK_DNS_UNAVAILABLE,
  WEBHOOK_REDIRECT_BLOCKED,
  WEBHOOK_REDIRECT_LIMIT,
  defaultResolveDns,
  postWebhook,
  validateWebhookTarget,
} from "../_shared/webhookSecurity.ts";
import type { PlatformMetadata } from "../_shared/platforms/metadata.ts";
import {
  resolveTikTokPublishOptions,
  validateTikTokCreatorCapabilities,
} from "../_shared/tiktokPublishOptions.ts";
import { queryCreatorInfo } from "../_shared/tiktokContentPostingApi.ts";
import { fetchPinterestBoards, type PinterestBoardItem } from "../_shared/pinterestBoards.ts";
import { classifyPlatformPostError, classifyPlatformPostWarningCodes } from "../_shared/platformPostError.ts";
import { EVOLUTION_MEDIA_TYPES, sendMessage, type MessageSendAccount } from "../_shared/messageSend.ts";
import { n8nWhatsAppSendRefusal } from "./optOutGate.ts";
import { describeMessagingAccount } from "../_shared/n8nMessagingDispatch.ts";
import { type CommentActionResult, deleteComment, hideComment, replyToComment } from "../_shared/commentActions.ts";
import { parseSubscriptionFilters } from "./webhookFilters.ts";
import { clientIpFromHeaders, isValidUuid } from "./requestGuards.ts";
import { INVALID_JSON_MESSAGE, InvalidRequestBodyError, looksLikeJson, parseFormArray, parseJsonText, readJsonBody } from "./requestBody.ts";
import { recordApiRefusal, recordRateLimitRefusal } from "./refusalLog.ts";
import { relayUploadTarget } from "./mediaRelay.ts";
import {
  MEDIA_URL_NOT_ALLOWED,
  redactMediaUrlForDiagnostics,
  redactUrlsInMessage,
} from "../_shared/mediaUrlSecurity.ts";
import {
  assertPublicMediaUrlsBatch,
  FACEBOOK_REELS_MEDIA_REQUIRED,
  isConfirmedBase64Video,
  isUploadedMediaVideo,
  parseStrictMediaBase64,
  parseStrictMediaUrls,
  pickHigherPriorityFailureCode,
  preflightFacebookReelMedia,
  validateBase64MediaBatch,
} from "./mediaIntake.ts";
import { handleCancelScheduledPost, handleCheckAccountHealth, handleCheckAllAccountsHealth, handleDeletePost, handleReschedulePost, handleRetryFailedPost, handleSuggestBestTimes } from "./postActions.ts";
import { handleListPinterestBoards, handleGetTikTokCreatorInfo } from "./platformLookups.ts";
import { handleListMedia } from "./mediaRoutes.ts";
import { handleListBrandProfiles, handleListPostTemplates } from "./profileRoutes.ts";
import {
  handleGetAgentConfig,
  handleGetAutomationHandlers,
  handleListAgentTools,
  handleListAutoReplyRules,
  handleListConversationModes,
  handleListKnowledgeSources,
} from "./automationReadRoutes.ts";
import {
  handleGetWhatsAppAnalytics,
  handleGetWhatsAppCatalog,
  handleListWhatsAppTemplates,
} from "./whatsappReadRoutes.ts";
import { asReadSupabase } from "./readRouteHelpers.ts";
import { MEDIA_QUOTA_CODE, invokeErrorPayload, isMediaQuotaMessage, mediaQuotaHumanMessage, mediaQuotaPreflight, type QuotaRpc } from "../_shared/mediaQuotaError.ts";
import {
  fetchGlobalSetting,
  fetchPlanSlug,
  fetchTierLimit,
  fetchUserOverride,
  rateLimitKeyForPath,
  resolveRateLimit,
  type ResolvedRateLimit,
} from "./rateLimitConfig.ts";
import {
  listLinkedInDestinations,
  normalizeLinkedInDestinationSelections,
} from "../_shared/linkedinDestinations.ts";
import {
  buildYoutubeDeclarationProof,
  missingYoutubeDeclarations,
} from "../_shared/youtubePublishSafety.ts";
import {
  resolveYoutubePublishOptions,
  youtubePrivacyOrDefault,
  YOUTUBE_DEFAULT_CATEGORY_ID,
} from "../_shared/youtubePublishOptions.ts";
import { recordConnectorCall, resolveWorkspaceForCall } from "../_shared/connectorTelemetry.ts";
import { parseExplicitDeclaration, YOUTUBE_DECLARATION_FORM_KEYS } from "./formDeclarations.ts";
import {
  hasDisallowedYoutubeCaptionInput,
  sanitizePostForPublicRead,
  stripYoutubeCaptionFromMetadata,
  youtubeEvidenceOf,
} from "./youtubeEvidenceView.ts";

import { restrictedCorsHeaders } from "../_shared/cors.ts";
import { sha256Hex } from "../_shared/crypto.ts";
import { toScheduleInstant } from "../_shared/scheduleInstant.ts";
import {
  parsePostQuotaDbError,
  postQuotaResponseFields,
} from "../_shared/postQuotaContract.ts";
import {
  quotaRefusalCode,
  quotaRefusalStatus,
} from "../_shared/quotaRefusal.ts";
import {
  publishTiming,
  startsPublishInCreateCall,
} from "../_shared/publishSchedule.ts";
import {
  type AccountQueryClient,
  createFunctionInvoker,
  handleGenerateCaption,
  handleGenerateHashtags,
  handleGenerateImage,
  handleGetPostAnalytics,
  handleGetAccountAnalytics,
  handleTriggerAnalyticsSync,
  handleListCompetitors,
  handleTrackCompetitor,
  handleUntrackCompetitor,
  handleGetCompetitorReport,
  handleAnalyzeBrand,

  handleListComments,
  handleListMessages,
  type ServiceProxyDeps,
  supabaseAccountLoader,
  toProxyResponse,
} from "./serviceProxy.ts";

// Rate limiting configuration lives in ./rateLimitConfig.ts: limits resolve
// per request from user_rate_limits -> tier_rate_limits (per plan) ->
// rate_limit_settings -> the in-memory fallback map, so an admin can change
// any number without redeploying this function.

const ALLOWED_WEBHOOK_EVENTS = new Set([
  'post.completed', 'post.failed', 'post.published',
  'message.received', 'message.whatsapp', 'message.instagram', 'message.facebook',
  'comment.received', 'comment.facebook', 'comment.instagram', 'comment.threads', 'comment.youtube',
  'threads.mention.created', 'threads.mention.replied',
  '*',
]);

// Check rate limit using api_logs table. Takes the already-resolved config (see
// ./rateLimitConfig.ts) instead of looking one up, so the counter and the
// X-RateLimit-* headers always describe the same limit.
export async function checkRateLimit(
  supabase: any,
  userId: string,
  endpoint: string,
  method: string,
  ipAddress: string | null,
  config: ResolvedRateLimit
): Promise<{ allowed: boolean; failClosed?: boolean; remaining: number; resetAt: Date }> {
  // Conservative upper bound on the true reset: the window is rolling, so
  // quota can reopen earlier as individual api_logs rows age out, but
  // now + windowMs is never earlier than the real reset. The previous
  // windowStart + windowMs always evaluated to exactly "now", which was
  // strictly wrong.
  const resetAt = new Date(Date.now() + config.windowMs);

  // Unmetered endpoint (an admin disabled the global limit): no count query,
  // but the api_logs row is still the audit trail. It carries a
  // `rate_limit: 'unmetered'` marker and the metered count below filters on
  // `request_data IS NULL`, so traffic that accrued while the limit was off
  // never throttles anyone the moment an admin re-enables it.
  if (!config.enforced) {
    const { error: logError } = await supabase.from('api_logs').insert({
      user_id: userId,
      endpoint: endpoint,
      method: method,
      ip_address: ipAddress,
      status_code: 200,
      request_data: { rate_limit: 'unmetered' },
    });
    if (logError) {
      console.error(
        `[n8n-api] api_logs insert failed for ${method} ${endpoint} (unmetered audit row missing):`,
        logError.message,
      );
    }
    return { allowed: true, remaining: config.requests, resetAt };
  }

  const windowStart = new Date(Date.now() - config.windowMs);

  // Count recent requests for this user and endpoint. `.is('request_data', null)`
  // excludes the unmetered marker rows written above.
  const { count, error } = await supabase
    .from('api_logs')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('endpoint', endpoint)
    .is('request_data', null)
    .gte('created_at', windowStart.toISOString());

  if (error) {
    console.error('Error checking rate limit:', error);
    // Fail closed: a rate limiter that silently allows on error turns a database
    // outage into unlimited API usage. The refusing return writes its audit row
    // (project rule) and the caller answers 503 instead of the usual 429.
    //
    // The whole reason this row is being written is that a database read just
    // failed, so the write most likely to fail is this one. Its error is checked
    // rather than discarded, and the fallback is the edge log, which is the only
    // sink still reachable when Postgres is the thing that is down. Without it a
    // refusal during an outage leaves no trace in either place.
    const { error: auditError } = await supabase.from('system_logs').insert({
      source: 'n8n-api',
      category: 'system',
      level: 'error',
      message: 'Rate limit check failed; refusing request (fail-closed)',
      user_id: userId,
      metadata: {
        endpoint,
        method,
        pg_code: (error as { code?: string | null }).code ?? null,
      },
    });
    if (auditError) {
      console.error(
        `[n8n-api] system_logs insert failed while refusing ${method} ${endpoint} (fail-closed 503 has no durable audit row):`,
        auditError.message,
      );
    }
    return { allowed: false, failClosed: true, remaining: 0, resetAt };
  }

  const currentCount = count || 0;
  const remaining = Math.max(0, config.requests - currentCount);
  const allowed = currentCount < config.requests;

  // Log this request. The insert error is checked rather than discarded: this row is
  // both the audit trail and the counter the block above reads, so a silent failure
  // leaves `currentCount` at 0 forever and the limit above never binds. That is
  // exactly what a raw multi-hop `x-forwarded-for` did to the `inet` column here.
  // Metered rows leave request_data null so the count filter above stays exact.
  const { error: logError } = await supabase.from('api_logs').insert({
    user_id: userId,
    endpoint: endpoint,
    method: method,
    ip_address: ipAddress,
    status_code: allowed ? 200 : 429,
  });
  if (logError) {
    console.error(
      `[n8n-api] api_logs insert failed for ${method} ${endpoint} (rate limiting is not counting this request):`,
      logError.message,
    );
  }

  return {
    allowed,
    remaining,
    resetAt
  };
}

// Authenticate user via API key from profiles table
async function authenticateApiKey(supabase: any, apiKey: string | null): Promise<{ userId: string; preferredTimezone: string | null } | null> {
  if (!apiKey) {
    console.log('No API key provided');
    return null;
  }

  const apiKeyHash = await sha256Hex(apiKey);
  const { data: profile, error } = await supabase
    .from('profiles')
    .select('id, preferred_timezone')
    .eq('api_key_hash', apiKeyHash)
    .maybeSingle();

  if (error) {
    console.error('Error validating API key:', error);
    return null;
  }

  if (!profile) {
    console.log('Invalid API key');
    return null;
  }

  console.log('API key authenticated for user:', profile.id, 'preferred_timezone:', profile.preferred_timezone);
  return { userId: profile.id, preferredTimezone: profile.preferred_timezone || null };
}

// PlatformMetadata is defined canonically in ../_shared/platforms/metadata.ts (ARCHITECTURE.md §42).

// Operation types matching n8n node
type OperationType = 'upload_photos' | 'upload_video' | 'upload_text' | 'upload_document';

function classifyRowErrorCode(errorMessage: unknown): string | null {
  return errorMessage
    ? (classifyPlatformPostError(errorMessage)?.error_code ?? null)
    : null;
}

function createPostError(
  corsHeaders: Record<string, string>,
  status: number,
  errorCode: string,
  error: string,
  extra: Record<string, unknown> = {},
): Response {
  const { error_details, ...legacyExtras } = extra;
  return new Response(
    JSON.stringify({
      error,
      error_code: errorCode,
      ...(error_details !== undefined ? { error_details } : {}),
      ...legacyExtras,
    }),
    { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
  );
}

interface MediaErrorEntry {
  error?: unknown;
  code?: unknown;
  error_code?: unknown;
}

class MediaUploadError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string, readonly committedId?: string) {
    super(message);
    this.name = "MediaUploadError";
    this.code = code;
  }
}

function mediaQuotaFailureResponse(
  corsHeaders: Record<string, string>,
  errors: unknown[],
  extra: Record<string, unknown> = {},
): Response | null {
  if (errors.length === 0) return null;
  let firstText = "";
  for (const entry of errors) {
    const text = typeof entry === "string"
      ? entry
      : (entry && typeof entry === "object" && typeof (entry as MediaErrorEntry).error === "string")
        ? String((entry as MediaErrorEntry).error)
        : "";
    const code = entry && typeof entry === "object"
      ? ((entry as MediaErrorEntry).code ?? (entry as MediaErrorEntry).error_code)
      : undefined;
    if (code !== MEDIA_QUOTA_CODE && !isMediaQuotaMessage(text)) {
      return null;
    }
    if (!firstText && text) firstText = text;
  }
  const message = mediaQuotaHumanMessage(firstText);
  return createPostError(corsHeaders, 429, MEDIA_QUOTA_CODE, message, {
    success: false,
    code: MEDIA_QUOTA_CODE,
    details: errors,
    error_details: { errors },
    ...extra,
  });
}

// Helper function to upload media via keys through cloudinary-upload function
async function uploadToCloudinary(supabase: any, userId: string, payload: any): Promise<any> {
  console.log('Delegating upload to cloudinary-upload function...');

  const { data: result, error } = await supabase.functions.invoke('cloudinary-upload', {
    body: {
      ...payload,
      userId, // Pass userId so cloudinary-upload can use it when called with service role key
    }
  });

  if (error || !result?.success) {
    const fromBody = typeof result?.error === "string" ? result.error : null;
    const fromResultCode = typeof result?.code === "string"
      ? result.code
      : typeof result?.error_code === "string"
        ? result.error_code
        : null;
    const invokePayload = error ? await invokeErrorPayload(error) : { error: null, code: null };
    const raw = fromBody || invokePayload.error || "";
    const errorCode = fromResultCode || invokePayload.code || null;
    if (errorCode === MEDIA_QUOTA_CODE || isMediaQuotaMessage(raw)) {
      throw new MediaUploadError(mediaQuotaHumanMessage(raw), MEDIA_QUOTA_CODE);
    }
    if (errorCode) {
      throw new MediaUploadError(
        raw || (error instanceof Error ? error.message : null) || "Media upload failed",
        errorCode,
      );
    }
    if (error) {
      const detail = raw || (error instanceof Error ? error.message : "") || "Unknown upload error";
      throw new MediaUploadError(`Media upload failed: ${detail}`);
    }
    throw new MediaUploadError(result?.error || "Media upload failed");
  }

  // Fetch the full media file record that was created by cloudinary-upload
  const { data: mediaFile, error: dbError } = await supabase
    .from('media_files')
    .select('*')
    .eq('id', result.mediaFileId)
    .eq('user_id', userId)
    .single();

  if (dbError || !mediaFile) {
    throw new MediaUploadError('Failed to verify uploaded media', 'MEDIA_UPLOAD_FAILED', result.mediaFileId);
  }

  return { ...mediaFile, public_url: result.url };
}

type MediaDownloadResult = {
  id: string;
  mediaFile?: Record<string, unknown>;
  committedId?: string;
  error?: string;
  errorCode?: string;
  fileType?: string;
};

// Helper function to download and upload media from URL (lets cloudinary-upload perform the sole guarded GET)
async function downloadAndUploadMedia(
  supabase: Parameters<typeof uploadToCloudinary>[0],
  userId: string,
  mediaUrl: string,
): Promise<MediaDownloadResult> {
  console.log('Processing media from URL:', redactMediaUrlForDiagnostics(mediaUrl));

  try {
    const idempotencyKey = await sha256Hex(`post:url:${userId}:${mediaUrl}`);
    const fallbackId = idempotencyKey.slice(0, 16);
    const target = relayUploadTarget(mediaUrl, undefined, fallbackId, { synthesizeExtension: false });

    const mediaFile = await uploadToCloudinary(supabase, userId, {
      externalUrl: mediaUrl,
      idempotencyKey,
      fileName: target.fileName,
      fileType: target.fileType,
      platforms: [], // Will be updated by the main flow if needed
      socialAccountIds: []
    });

    console.log('Media uploaded successfully via Cloudinary:', mediaFile.id);
    return {
      id: mediaFile.id,
      mediaFile,
      fileType: mediaFile.file_type || target.fileType,
    };
  } catch (error: unknown) {
    console.error(
      'Error in downloadAndUploadMedia:',
      error instanceof Error ? redactUrlsInMessage(error.message) : error,
    );
    // Preserve the actual error message instead of sanitizing it away
    const errorMsg = error instanceof Error && error.message ? redactUrlsInMessage(error.message) : 'Unknown upload error';
    const errorCode = error instanceof MediaUploadError && error.code ? error.code : 'MEDIA_UPLOAD_FAILED';
    return { id: '', error: errorMsg, errorCode, committedId: error instanceof MediaUploadError ? error.committedId : undefined };
  }
}

// Helper function to upload a single file from URL without pre-probing
async function uploadFileFromUrl(
  supabase: Parameters<typeof uploadToCloudinary>[0],
  userId: string,
  mediaUrl: string,
): Promise<Record<string, unknown>> {
  console.log('Uploading file from URL via Cloudinary:', redactMediaUrlForDiagnostics(mediaUrl));

  const fallbackId = (await sha256Hex(mediaUrl)).slice(0, 16);
  const target = relayUploadTarget(mediaUrl, undefined, fallbackId, { synthesizeExtension: false });
  return await uploadToCloudinary(supabase, userId, {
    externalUrl: mediaUrl,
    fileName: target.fileName,
    fileType: target.fileType,
  });
}

// Helper function to upload a single file from base64 data
async function uploadFileFromBase64(supabase: Parameters<typeof uploadToCloudinary>[0], userId: string, fileData: string, fileName?: string, idempotencyKey?: string) {
  console.log('Uploading file from base64 data via Cloudinary');

  // Parse data URL to get type
  const matches = fileData.match(/^data:([^;]+);base64,(.+)$/);
  if (!matches) {
    throw new Error('Invalid base64 data format. Expected: data:mime/type;base64,DATA');
  }

  const contentType = matches[1];
  const target = relayUploadTarget(fileName || "", contentType, idempotencyKey?.slice(0, 16) ?? crypto.randomUUID());
  return await uploadToCloudinary(supabase, userId, {
    fileData,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    fileName: target.fileName,
    fileType: target.fileType,
  });
}

// Keep malformed form values available for the typed option check to reject.
async function refusePost(
  supabase: unknown,
  userId: string,
  corsHeaders: Record<string, string>,
  status: number,
  errorCode: string,
  error: string,
  extra: Record<string, unknown> = {},
  logCode: string = errorCode,
): Promise<Response> {
  await recordApiRefusal(supabase, { userId, route: '/api/v1/post', code: logCode, status });
  return createPostError(corsHeaders, status, errorCode, error, extra);
}

interface SelectedAccountRow {
  id: string;
  platform: string;
  platform_user_id: string;
  platform_username?: string | null;
  avatar_url?: string | null;
  access_token?: string | null;
  account_metadata?: { linkedin_pages?: { id?: unknown; name?: unknown }[] } | null;
  auth_provider: string | null;
  connection_id?: string | null;
  workspace_id?: string | null;
}

const STRICT_FORM_BOOLEAN_KEYS = new Set([
  'instagram_share_to_story',
  'reddit_spoiler',
  'reddit_nsfw',
  'reddit_send_replies',
]);

function parseFormBoolean(value: string, key = ''): boolean | string {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'off' || normalized === 'no') {
    return false;
  }
  if (STRICT_FORM_BOOLEAN_KEYS.has(key) || key.startsWith('tiktok_')) {
    return value;
  }
  return false;
}

// Helper function to parse array fields from various formats (JSON string, comma-separated, actual array)
function parseArrayField(value: any, fieldName: string): string[] {
  if (!value) return [];

  // Already an array
  if (Array.isArray(value)) {
    console.log(`${fieldName}: Already an array with ${value.length} items`);
    return value.map(v => String(v).trim()).filter(v => v);
  }

  // String value - could be JSON array, comma-separated, or single value
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];

    // Try to parse as JSON array (e.g., '["instagram", "facebook"]')
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          console.log(`${fieldName}: Parsed JSON array string into ${parsed.length} items`);
          return parsed.map((v: any) => String(v).trim()).filter((v: string) => v);
        }
      } catch (e) {
        console.log(`${fieldName}: Failed to parse as JSON array, trying other formats`);
      }
    }

    // Check for comma-separated values (e.g., "instagram,facebook" or "instagram, facebook")
    // Only split on comma if it's not a single value containing a comma (like a URL with query params)
    if (trimmed.includes(',') && !trimmed.includes('http://') && !trimmed.includes('https://')) {
      const parts = trimmed.split(',').map(v => v.trim()).filter(v => v);
      if (parts.length > 1) {
        console.log(`${fieldName}: Split comma-separated into ${parts.length} items`);
        return parts;
      }
    }

    // Single value
    console.log(`${fieldName}: Single value`);
    return [trimmed];
  }

  // Fallback for other types
  console.log(`${fieldName}: Converting from type ${typeof value}`);
  return [String(value)];
}

// Handle POST /api/v1/post - Create a new post with platform-specific metadata
async function handleCreatePost(req: Request, supabase: any, userId: string, body: any, userPreferredTimezone?: string | null) {
  const corsHeaders = restrictedCorsHeaders(req);
  console.log('Creating post for user:', userId, 'with fields:', Object.keys(body || {}));

  const {
    // Core fields
    caption,
    title, // Title/Main Content - acts as caption fallback for video platforms
    platforms: rawPlatforms,
    media_file_ids,
    media_url, // Single media URL (alternative to media_urls)
    media_urls, // Direct media URLs (single URL string or array of URLs)
    media_base64, // Base64 encoded media data

    // Scheduling
    scheduled_at,
    scheduled_date, // Alternative field name for scheduled_at
    timezone,

    // Async options
    upload_async,
    wait_for_completion,
    poll_interval,
    timeout,

    // Operation type (upload_photos, upload_video, upload_text, upload_document)
    operation,

    // Account selection - ONLY two accepted field names
    account_ids: providedAccountIds,
    ACCOUNT_IDS: capitalAccountIds,
    user_identifier, // Alternative field for account selection by username

    // YouTube metadata
    // YouTube privacy, category and embedding are read by the option resolver.
    youtube_title,
    youtube_description,
    youtube_tags,
    youtube_made_for_kids,
    youtube_public_stats_viewable,
    youtube_contains_synthetic_media,
    youtube_has_paid_product_placement,
    youtube_notify_subscribers,
    youtube_default_language,
    youtube_default_audio_language,
    youtube_license,
    youtube_allowed_countries,
    youtube_blocked_countries,
    youtube_first_comment,
    youtube_thumbnail,
    youtube_recording_date,
    youtube_playlist_id,

    // Instagram metadata - ENHANCED
    instagram_post_type, // 'feed', 'story', or 'reel'
    instagram_media_type, // 'feed' or 'stories'
    instagram_collaborators,
    instagram_user_tags,
    instagram_location_id,
    instagram_title, // Override title for Instagram
    instagram_alt_text, // Extended alt text
    instagram_first_comment, // Auto-post first comment
    instagram_audio_name,
    instagram_share_to_feed,
    instagram_share_to_story,

    // Facebook metadata
    facebook_page_id,
    facebook_media_type,

    // Pinterest metadata
    pinterest_board_id,
    pinterest_title,
    pinterest_link,
    pinterest_alt_text,
    pinterest_note,

    // Reddit metadata
    reddit_subreddit,
    reddit_title,
    reddit_post_type,
    reddit_link_url,
    reddit_spoiler,
    reddit_nsfw,
    reddit_send_replies,
    reddit_flair,

    // LinkedIn metadata
    linkedin_page_id,
    linkedin_article_url,
    linkedin_destinations,

    // Twitter metadata - Complete settings
    twitter_reply_to_tweet_id,
    twitter_quote_tweet_id,
    twitter_reply_settings,
    twitter_for_super_followers_only,
    twitter_share_with_followers,
    twitter_tagged_user_ids,
    twitter_exclude_reply_user_ids,
    twitter_place_id,
    twitter_community_id,
    twitter_dm_deep_link,
    twitter_nullcast,
    twitter_thumbnail_url,
    twitter_custom_title,
    twitter_thread_mode,
    twitter_post_as_long_tweet,
    twitter_poll_enabled,
    twitter_poll_options,
    twitter_poll_duration,

    // Generic fields
    alt_text, // Global alt text for all platforms
    first_comment, // Global first comment

    // Webhook configuration for this specific post
    webhook_url, // URL to send status callbacks
  } = body;

  if (hasDisallowedYoutubeCaptionInput(body)) {
    await recordApiRefusal(supabase, { userId, route: '/api/v1/post', code: 'YOUTUBE_CAPTION_NOT_SUPPORTED', status: 400 });
    return createPostError(corsHeaders, 400, 'youtube_caption_not_supported', 'youtube_caption is not supported via the public API', {
      code: 'youtube_caption_not_supported',
    });
  }

  if (instagram_share_to_story !== undefined && typeof instagram_share_to_story !== 'boolean') {
    await recordApiRefusal(supabase, { userId, route: '/api/v1/post', code: 'INVALID_INSTAGRAM_STORY_OPTION', status: 400 });
    return createPostError(corsHeaders, 400, 'INVALID_INSTAGRAM_STORY_OPTION', 'instagram_share_to_story must be a boolean');
  }

  // Parse platforms array from various formats (JSON string, comma-separated, actual array)
  const platforms = parseArrayField(rawPlatforms, 'platforms');
  console.log('Parsed platforms:', platforms);

  // Reject common invalid field name variants with a 400 error
  const invalidFieldNames = ['account_id', 'id', 'social_account_id', 'account_IDs', 'accountIds', 'accountID', 'account_ID', 'Account_ids', 'Account_IDs'];
  const foundInvalid = invalidFieldNames.filter(f => body[f] !== undefined);
  if (foundInvalid.length > 0) {
    return await refusePost(
      supabase,
      userId,
      corsHeaders,
      400,
      'INVALID_FIELD_NAME',
      `Invalid field name(s): ${foundInvalid.join(', ')}. Use "account_ids" (lowercase) or "ACCOUNT_IDS" (uppercase) only.`,
      {
        error_details: { invalid_fields: foundInvalid },
        accepted_field_names: ['account_ids', 'ACCOUNT_IDS'],
        accepted_formats: {
          'JSON array of strings (recommended)': '["uuid-1", "uuid-2"]',
          'Comma-separated string': '"uuid-1, uuid-2"',
          'Single string': '"uuid-1"',
          'JSON array of numbers (not recommended for large IDs)': '[123, 456]',
        },
        warning: 'Always send IDs as strings. Large numeric IDs (e.g. 34767551309502570) exceed JavaScript safe integer limit and will lose precision.',
      },
    );
  }

  // Normalize account_ids from the two accepted field names only
  const rawAccountIds = providedAccountIds || capitalAccountIds;
  
  // Warn about numeric IDs that may lose precision
  if (typeof rawAccountIds === 'number') {
    console.warn(`⚠️ account ID sent as number (${rawAccountIds}). Large IDs may lose precision. Always send IDs as strings.`);
  }
  if (Array.isArray(rawAccountIds)) {
    rawAccountIds.forEach((v: unknown) => {
      if (typeof v === 'number') {
        console.warn(`⚠️ account ID element sent as number (${v}). Always send IDs as strings.`);
      }
    });
  }
  
  const account_ids = parseArrayField(rawAccountIds, 'account_ids');
  console.log('Parsed account_ids:', account_ids);
  
  // If no account_ids resolved and no user_identifier, log info
  if (account_ids.length === 0 && !user_identifier) {
    console.log('ℹ️ No account filtering applied. Accepted field names: account_ids, ACCOUNT_IDS');
  }

  if (!platforms || platforms.length === 0) {
    return await refusePost(supabase, userId, corsHeaders, 400, 'PLATFORMS_REQUIRED', 'platforms array is required', {
      hint: 'Provide platforms as: JSON array (["instagram", "facebook"]), comma-separated (instagram,facebook), or actual array',
    });
  }

  // Validate that every media_file_id is a proper UUID — the posts.media_file_ids
  // column is UUID[] and a non-UUID value (e.g. a Cloudinary URL from a wrong n8n
  // expression) would cause a 22P02 "invalid input syntax for type uuid" at insert.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const rawMediaFileIds: string[] = Array.isArray(media_file_ids) ? [...media_file_ids] :
    (media_file_ids ? [media_file_ids] : []);

  if (rawMediaFileIds.length > 0) {
    const invalid = rawMediaFileIds.filter((id: string) => typeof id !== 'string' || !UUID_RE.test(id.trim()));
    if (invalid.length > 0) {
      const sample = invalid[0];
      const hint = /^https?:\/\//i.test(String(sample).trim())
        ? ' It looks like you passed a URL. Use the "media_urls" field (Media Source = URL) instead of "media_file_ids" (Media Source = Media File ID), or use the Media → Upload node first and reference the returned id (UUID), not file_path (URL).'
        : '';
      return await refusePost(
        supabase,
        userId,
        corsHeaders,
        400,
        'INVALID_MEDIA_FILE_ID',
        `Invalid media_file_ids: every ID must be a UUID. Got "${String(sample).slice(0, 120)}".${hint}`,
        { error_details: { invalid_ids: invalid } },
      );
    }
  }
  const finalMediaFileIds: string[] = rawMediaFileIds.map((id: string) => id.trim().toLowerCase());

  // Validate account_ids if provided BEFORE downloading/uploading any remote or base64 media.
  // Supports internal UUID 'id', 'platform_user_id', and 'user_identifier'.
  let validatedAccountIds: string[] | undefined;
  let selectedAccounts: SelectedAccountRow[] = [];
  let accountIdsArray = account_ids; // Already parsed as string[] above

  // Also check for user_identifier (username-based selection like "mturpo (instagram)")
  if (accountIdsArray.length === 0 && user_identifier) {
    console.log('Looking up account by user_identifier:', user_identifier);

    // Parse user_identifier format: "username (platform)" or just "username"
    const identifierMatch = user_identifier.match(/^(.+?)\s*\((\w+)\)$/);
    let username = user_identifier;
    let platformFilter = null;

    if (identifierMatch) {
      username = identifierMatch[1].trim();
      platformFilter = identifierMatch[2].toLowerCase();
    }

    const query = supabase
      .from('social_accounts')
      .select('id, platform, platform_user_id, platform_username, auth_provider')
      .eq('user_id', userId)
      .eq('is_active', true)
      .ilike('platform_username', username);

    if (platformFilter) {
      query.eq('platform', platformFilter);
    }

    const { data: accountsByUsername, error: usernameError } = await query;

    if (usernameError) {
      console.error('Error looking up by username:', usernameError);
    } else if (accountsByUsername && accountsByUsername.length > 0) {
      accountIdsArray = accountsByUsername.map((a: any) => a.id);
      console.log('Found accounts by username:', accountIdsArray);
    }
  }

  if (accountIdsArray.length > 0) {
    console.log('Looking up accounts with IDs:', accountIdsArray);

    // First try to find by internal UUID id
    const { data: accountsById, error: byIdError } = await supabase
      .from('social_accounts')
      .select('id, platform, platform_user_id, platform_username, avatar_url, access_token, account_metadata, auth_provider, connection_id, workspace_id')
      .eq('user_id', userId)
      .eq('is_active', true)
      .in('id', accountIdsArray);

    if (byIdError) {
      console.error('Error looking up by id:', byIdError);
    }

    // Also try to find by platform_user_id (Instagram/Facebook uses numeric IDs)
    const { data: accountsByPlatformId, error: byPlatformIdError } = await supabase
      .from('social_accounts')
      .select('id, platform, platform_user_id, platform_username, avatar_url, access_token, account_metadata, auth_provider, connection_id, workspace_id')
      .eq('user_id', userId)
      .eq('is_active', true)
      .in('platform_user_id', accountIdsArray);

    if (byPlatformIdError) {
      console.error('Error looking up by platform_user_id:', byPlatformIdError);
    }

    // Merge results (dedupe by id)
    const allAccounts = [...(accountsById || []), ...(accountsByPlatformId || [])] as SelectedAccountRow[];
    const uniqueAccounts = allAccounts.filter((account, index, self) =>
      index === self.findIndex((a) => a.id === account.id)
    );
    selectedAccounts = uniqueAccounts;

    console.log('Found accounts by id:', accountsById?.length || 0);
    console.log('Found accounts by platform_user_id:', accountsByPlatformId?.length || 0);
    console.log('Total unique accounts:', uniqueAccounts.length);

    if (uniqueAccounts.length === 0) {
      return await refusePost(
        supabase,
        userId,
        corsHeaders,
        400,
        'ACCOUNT_NOT_FOUND',
        'No valid account IDs found. You can use: internal UUID, platform_user_id (e.g., Instagram numeric ID), or user_identifier (e.g., "username (instagram)"). Use GET /api/v1/accounts to see your available accounts.',
        {
          provided_ids: accountIdsArray,
          error_details: { provided_ids: accountIdsArray },
        },
      );
    }

    // Check that platforms match the account platforms
    const accountPlatforms = uniqueAccounts.map((a) => a.platform);
    const missingPlatforms = platforms.filter((p: string) => !accountPlatforms.includes(p));
    if (missingPlatforms.length > 0) {
      return await refusePost(
        supabase,
        userId,
        corsHeaders,
        400,
        'PLATFORM_ACCOUNT_MISMATCH',
        `No account provided for platforms: ${missingPlatforms.join(', ')}. Either add account_ids for these platforms or remove them from platforms array.`,
        {
          error_details: { missing_platforms: missingPlatforms },
          available_accounts: uniqueAccounts.map((a) => ({
            id: a.id,
            platform: a.platform,
            platform_user_id: a.platform_user_id,
          })),
        },
      );
    }

    validatedAccountIds = uniqueAccounts.map((a) => a.id);
    console.log('Using specific account_ids (internal UUIDs):', validatedAccountIds);
  }

  // Build platform-specific metadata object (canonical PlatformMetadata + legacy compat containers)
  const metadata: PlatformMetadata & Record<string, unknown> = {};
  // Request-level warnings surfaced in the response, for options that were
  // ambiguous rather than silently dropped.
  const youtubeWarnings: string[] = [];

  // Store account_ids in metadata if provided (use 'selected_account_ids' to match process-post expectation)
  if (validatedAccountIds) {
    metadata.selected_account_ids = validatedAccountIds;
  }

  if (linkedin_destinations !== undefined) {
    try {
      metadata.linkedin_destinations = normalizeLinkedInDestinationSelections(
        linkedin_destinations,
        selectedAccounts,
      );
    } catch (error) {
      return await refusePost(
        supabase,
        userId,
        corsHeaders,
        400,
        'INVALID_LINKEDIN_DESTINATION',
        error instanceof Error ? error.message : 'Invalid LinkedIn destinations',
      );
    }
  }

  // YouTube metadata - map to process-post expected format (including Shorts support)
  if (platforms.includes('youtube')) {
    const youtubeResolution = resolveYoutubePublishOptions(body);
    const youtubeOptions = youtubeResolution.options;
    for (const alias of youtubeResolution.conflictingAliases) {
      youtubeWarnings.push(
        `Both the canonical YouTube option and its legacy alias "${alias}" were sent with different values. The canonical option was used.`,
      );
    }

    for (const field of youtubeResolution.ignoredPrivacyFields) {
      youtubeWarnings.push(`"${field}" does not set YouTube privacy. Use "youtube_privacy" to choose a status. Without it, the video is private.`);
    }
    metadata.youtube_visibility = youtubePrivacyOrDefault(youtubeOptions.youtube_privacy);
    metadata.youtube_title = youtube_title;
    metadata.youtube_description = youtube_description;
    metadata.youtube_tags = Array.isArray(youtube_tags) ? youtube_tags :
      (typeof youtube_tags === 'string' ? youtube_tags.split(',').map((t: string) => t.trim()).filter(Boolean) : []);
    metadata.youtube_category = (youtubeOptions.youtube_category as string | undefined) || YOUTUBE_DEFAULT_CATEGORY_ID;
    // D3 provenance: only an explicit boolean is a declaration. A missing
    // input must stay absent so the worker cannot treat an old default as one.
    if (typeof youtube_made_for_kids === 'boolean') {
      metadata.youtube_made_for_kids = youtube_made_for_kids;
    }
    metadata.youtube_allow_embedding = (youtubeOptions.youtube_allow_embedding as boolean | undefined) ?? true;
    metadata.youtube_public_stats_viewable = youtube_public_stats_viewable ?? true;
    if (typeof youtube_contains_synthetic_media === 'boolean') {
      metadata.youtube_contains_synthetic_media = youtube_contains_synthetic_media;
    }
    // A caller cannot satisfy D3 by merely sending two booleans: the proof is
    // written here from those explicit values and is checked again at dispatch.
    const declarationProof = buildYoutubeDeclarationProof(metadata, 'rest');
    if (declarationProof) metadata.youtube_declaration_proof = declarationProof;
    // Left unset when the caller did not state it, so Postora never declares a
    // video free of paid product placement on the caller's behalf.
    if (typeof youtube_has_paid_product_placement === 'boolean') {
      metadata.youtube_has_paid_product_placement = youtube_has_paid_product_placement;
    }
    metadata.youtube_notify_subscribers = youtube_notify_subscribers ?? true;
    metadata.youtube_video_language = youtube_default_language || null;
    metadata.youtube_audio_language = youtube_default_audio_language || null;
    metadata.youtube_license = youtube_license || 'youtube';
    metadata.youtube_allowed_countries = Array.isArray(youtube_allowed_countries) ? youtube_allowed_countries :
      (typeof youtube_allowed_countries === 'string' ? youtube_allowed_countries.split(',').map((c: string) => c.trim()).filter(Boolean) : null);
    metadata.youtube_blocked_countries = Array.isArray(youtube_blocked_countries) ? youtube_blocked_countries :
      (typeof youtube_blocked_countries === 'string' ? youtube_blocked_countries.split(',').map((c: string) => c.trim()).filter(Boolean) : null);
    metadata.youtube_first_comment = youtube_first_comment || first_comment || null;
    metadata.youtube_thumbnail_url = youtube_thumbnail || null;
    metadata.youtube_recording_date = youtube_recording_date || null;
    if (body.youtube_publish_at !== undefined) {
      metadata.youtube_publish_at = body.youtube_publish_at || null;
    }
    // YouTube Shorts support - video_type can be 'video' or 'short'
    metadata.youtube_video_type = body.youtube_video_type || 'video';
    if (youtube_playlist_id !== undefined && youtube_playlist_id !== null) {
      if (typeof youtube_playlist_id !== 'string') {
        return await refusePost(
          supabase,
          userId,
          corsHeaders,
          400,
          'INVALID_REQUEST',
          'youtube_playlist_id must be a string matching /^[A-Za-z0-9_-]{10,64}$/.',
        );
      }
      const trimmedPlaylistId = youtube_playlist_id.trim();
      if (trimmedPlaylistId.length > 0) {
        if (!/^[A-Za-z0-9_-]{10,64}$/.test(trimmedPlaylistId)) {
          return await refusePost(
            supabase,
            userId,
            corsHeaders,
            400,
            'INVALID_REQUEST',
            'youtube_playlist_id must match /^[A-Za-z0-9_-]{10,64}$/.',
          );
        }
        metadata.youtube_playlist_id = trimmedPlaylistId;
      }
    }

    const missingDeclarations = missingYoutubeDeclarations(metadata);
    if (missingDeclarations.length > 0) {
      return await refusePost(supabase, userId, corsHeaders, 400, 'youtube_declaration_required', 'youtube_declaration_required', {
        code: 'youtube_declaration_required',
        missing_declarations: missingDeclarations,
        error_details: { missing_declarations: missingDeclarations },
      });
    }

    let youtubeTargets: {
      id: string;
      auth_provider: string | null;
      connection_id?: string | null;
      workspace_id?: string | null;
    }[] = selectedAccounts.filter((account: { platform: string }) => account.platform === 'youtube');
    if (youtubeTargets.length === 0) {
      const { data, error } = await supabase.from('social_accounts')
        .select('id, auth_provider, connection_id, workspace_id')
        .eq('user_id', userId)
        .eq('platform', 'youtube')
        .eq('is_active', true);
      if (error) {
        return new Response(
          JSON.stringify({ error: 'Failed to validate YouTube accounts.' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }
      youtubeTargets = data || [];
    }
    if (youtubeTargets.some((account) => account.auth_provider === 'composio')) {
      // social_accounts.workspace_id is nullable but the ledger's is a NOT
      // NULL uuid: resolve a missing one to the owner's personal workspace
      // (spec §4.3). Resolved once and guarded: telemetry must never break
      // the call it records, so an unresolvable owner logs the skipped row
      // instead of failing the validation response with an invalid id.
      let fallbackWorkspaceId: string | null = null;
      try {
        fallbackWorkspaceId = await resolveWorkspaceForCall(supabase, { userId });
      } catch (error) {
        console.error(
          `[n8n-api] youtube managed refusal unledgered for user ${userId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      await Promise.all(youtubeTargets
        .filter((account) => account.auth_provider === 'composio')
        .map(async (account) => {
          const workspaceId = account.workspace_id ?? fallbackWorkspaceId;
          if (!workspaceId) return;
          await recordConnectorCall(supabase, {
            workspaceId,
            connectionId: account.connection_id,
            socialAccountId: account.id,
            connectorType: 'youtube',
            authStrategy: 'composio_oauth',
            actionName: 'validate_options',
            source: 'publish',
          }, { status: 'refused', errorCode: 'youtube_composio_dispatch_unavailable' });
        }));
      return createPostError(
        corsHeaders,
        400,
        'youtube_composio_dispatch_unavailable',
        'youtube_composio_dispatch_unavailable',
        { code: 'youtube_composio_dispatch_unavailable' },
      );
    }
  }

  // TikTok metadata (C1: applies to all API & n8n callers with no version gate)
  if (platforms.includes('tiktok')) {
    const ttResolution = resolveTikTokPublishOptions(body);
    if (!ttResolution.ok) {
      return await refusePost(supabase, userId, corsHeaders, 400, ttResolution.errorCode, ttResolution.message);
    }

    Object.assign(metadata, ttResolution.value.metadata);

    if (ttResolution.value.requiresCreatorInfoCheck) {
      let tiktokAccounts: Array<{
        id: string;
        access_token?: string | null;
        platform_username?: string | null;
        avatar_url?: string | null;
      }> = selectedAccounts.filter((account) => account.platform === 'tiktok');

      if (tiktokAccounts.length === 0) {
        const { data: queriedTikTok, error: tiktokQueryError } = await supabase
          .from('social_accounts')
          .select('id, platform_username, avatar_url, access_token')
          .eq('user_id', userId)
          .eq('platform', 'tiktok')
          .eq('is_active', true);

        if (tiktokQueryError) {
          return await refusePost(
            supabase,
            userId,
            corsHeaders,
            400,
            'TIKTOK_CREATOR_INFO_UNAVAILABLE',
            'Unable to load TikTok account credentials to verify creator_info.',
          );
        }
        tiktokAccounts = queriedTikTok || [];
      }

      if (tiktokAccounts.length === 0 || tiktokAccounts.some((acc) => !acc.access_token)) {
        return await refusePost(
          supabase,
          userId,
          corsHeaders,
          400,
          'TIKTOK_CREATOR_INFO_UNAVAILABLE',
          'TikTok creator_info could not be verified because no active TikTok account token is available.',
        );
      }

      for (const account of tiktokAccounts) {
        const creatorLookup = await queryCreatorInfo(
          fetch,
          account.access_token!,
          account.platform_username ?? null,
          account.avatar_url ?? null,
        );
        if (creatorLookup.kind === 'token_invalid' || creatorLookup.kind === 'unavailable') {
          return await refusePost(
            supabase,
            userId,
            corsHeaders,
            400,
            'TIKTOK_CREATOR_INFO_UNAVAILABLE',
            'Unable to verify TikTok creator_info for the selected account.',
            { error_details: { account_id: account.id } },
          );
        }
        if (creatorLookup.kind === 'blocked') {
          return await refusePost(
            supabase,
            userId,
            corsHeaders,
            400,
            'TIKTOK_POSTING_BLOCKED',
            creatorLookup.creator.postingBlockedReason || 'TikTok is blocking new posts from this account.',
            { error_details: { account_id: account.id } },
          );
        }

        const capCheck = validateTikTokCreatorCapabilities(
          {
            privacyLevel: ttResolution.value.privacyLevel,
            allowComment: ttResolution.value.allowComment,
            allowDuet: ttResolution.value.allowDuet,
            allowStitch: ttResolution.value.allowStitch,
          },
          creatorLookup.capabilities,
          creatorLookup.interactionFlagsKnown,
        );
        if (!capCheck.ok) {
          return await refusePost(
            supabase,
            userId,
            corsHeaders,
            400,
            capCheck.errorCode,
            capCheck.message,
            { error_details: { account_id: account.id, ...(capCheck.details ?? {}) } },
          );
        }
      }
    }
  }

  // Instagram metadata - write both nested compat shape and flat keys read by process-post (D3)
  if (platforms.includes('instagram')) {
    const normalizedInstagramPostType = instagram_post_type
      || (instagram_media_type === 'stories' ? 'story' : 'feed');
    const resolvedInstagramUserTags = instagram_user_tags !== undefined
      ? parseArrayField(instagram_user_tags, 'instagram_user_tags')
      : [];

    metadata.instagram = {
      mediaType: instagram_media_type || 'feed', // 'feed' or 'stories'
      collaborators: instagram_collaborators || [],
      userTags: resolvedInstagramUserTags,
      locationId: instagram_location_id,
      title: instagram_title || title, // Override title for Instagram
      altText: instagram_alt_text || alt_text,
      firstComment: instagram_first_comment || first_comment,
      audioName: instagram_audio_name,
      shareToFeed: instagram_share_to_feed ?? true,
    };
    metadata.instagram_post_type = normalizedInstagramPostType;
    if (instagram_share_to_story !== undefined) metadata.instagram_share_to_story = instagram_share_to_story;
    metadata.instagram_first_comment = instagram_first_comment || first_comment || null;
    if (instagram_location_id !== undefined) metadata.instagram_location_id = instagram_location_id || null;
    if (instagram_alt_text !== undefined || alt_text !== undefined) {
      metadata.instagram_alt_text = instagram_alt_text || alt_text || null;
    }
    if (instagram_audio_name !== undefined) metadata.instagram_audio_name = instagram_audio_name || null;
    if (instagram_title !== undefined || title !== undefined) {
      metadata.instagram_title = instagram_title || title || null;
    }
    if (instagram_user_tags !== undefined) metadata.instagram_user_tags = resolvedInstagramUserTags;
    if (instagram_share_to_feed !== undefined) metadata.instagram_share_to_feed = instagram_share_to_feed;
    if (body.instagram_cover_url !== undefined) metadata.instagram_cover_url = body.instagram_cover_url || null;
    if (body.instagram_cover_thumbnail_offset !== undefined) {
      metadata.instagram_cover_thumbnail_offset = body.instagram_cover_thumbnail_offset;
    }
    if (body.instagram_disable_comments !== undefined) {
      metadata.instagram_disable_comments = body.instagram_disable_comments;
    }
    if (body.instagram_hide_like_counts !== undefined) {
      metadata.instagram_hide_like_counts = body.instagram_hide_like_counts;
    }

    // The publisher (process-post) reads only the singular top-level key
    // `instagram_collaborator` and strips "@" itself, so mirror the first
    // invited username there. Left unset when nothing usable was requested,
    // which keeps the stored metadata backward compatible.
    const primaryCollaborator = Array.isArray(instagram_collaborators)
      ? instagram_collaborators[0]
      : undefined;
    if (typeof primaryCollaborator === 'string' && primaryCollaborator.trim() !== '') {
      metadata.instagram_collaborator = primaryCollaborator;
    }
  }

  const parsedMediaUrls = parseStrictMediaUrls(media_urls, media_url);
  if (!parsedMediaUrls.ok) {
    return await refusePost(supabase, userId, corsHeaders, 400, parsedMediaUrls.errorCode, parsedMediaUrls.error);
  }
  const mediaUrlsArray = parsedMediaUrls.urls;
  const mediaBase64Array = parseStrictMediaBase64(media_base64);
  const hasRequestedMedia =
    finalMediaFileIds.length > 0 ||
    mediaUrlsArray.length > 0 ||
    mediaBase64Array.length > 0;
  let isReelRequest = false;
  let reelHasVideoFromIds = false;

  // Facebook metadata (including Reels support + D4 flat keys + D1 single-surface enforcement)
  if (platforms.includes('facebook')) {
    let normalizedFbMediaType: unknown = facebook_media_type;
    if (typeof facebook_media_type === 'string') {
      const trimmedFb = facebook_media_type.trim();
      if (trimmedFb.startsWith('[') && trimmedFb.endsWith(']')) {
        try {
          normalizedFbMediaType = JSON.parse(trimmedFb);
        } catch {
          return await refusePost(supabase, userId, corsHeaders, 400, 'INVALID_REQUEST', 'facebook_media_type must be valid JSON or one of REELS, STORIES, FEED.');
        }
      }
    }
    const fbMediaMap = new Map<string, 'feed' | 'story' | 'reel'>([
      ['REELS', 'reel'],
      ['STORIES', 'story'],
      ['FEED', 'feed'],
    ]);
    let mediaSurfaces: Array<'feed' | 'story' | 'reel'> | null = null;
    if (normalizedFbMediaType !== undefined && normalizedFbMediaType !== null) {
      const checkEntries = Array.isArray(normalizedFbMediaType) ? normalizedFbMediaType : [normalizedFbMediaType];
      if (checkEntries.length === 0 || checkEntries.some((entry) => typeof entry !== 'string' || !fbMediaMap.has(entry))) {
        return await refusePost(supabase, userId, corsHeaders, 400, 'INVALID_REQUEST', 'facebook_media_type values must be one of: REELS, STORIES, FEED.');
      }
      mediaSurfaces = (checkEntries as string[]).map((entry) => fbMediaMap.get(entry)!);
      if (new Set(mediaSurfaces).size > 1) {
        return await refusePost(
          supabase,
          userId,
          corsHeaders,
          400,
          'FACEBOOK_MULTI_SURFACE_UNSUPPORTED',
          'Multi-surface Facebook posts are not supported; publish each surface (feed, story, or reel) as a separate post.',
        );
      }
    }

    let rawExplicitFbPostType: unknown = body.facebook_post_type;
    if (typeof rawExplicitFbPostType === 'string') {
      const trimmedType = rawExplicitFbPostType.trim();
      if (trimmedType.startsWith('[') && trimmedType.endsWith(']')) {
        try {
          rawExplicitFbPostType = JSON.parse(trimmedType);
        } catch {
          return await refusePost(supabase, userId, corsHeaders, 400, 'INVALID_REQUEST', 'facebook_post_type must be one of: feed, story, reel.');
        }
      }
    }
    const validFbPostTypes = new Set(['feed', 'story', 'reel']);
    let explicitPostSurfaces: Array<'feed' | 'story' | 'reel'> | null = null;
    if (rawExplicitFbPostType !== undefined && rawExplicitFbPostType !== null) {
      const explicitEntries = Array.isArray(rawExplicitFbPostType) ? rawExplicitFbPostType : [rawExplicitFbPostType];
      if (
        explicitEntries.length === 0 ||
        explicitEntries.some((entry) => typeof entry !== 'string' || !validFbPostTypes.has(entry.trim().toLowerCase()))
      ) {
        return await refusePost(supabase, userId, corsHeaders, 400, 'INVALID_REQUEST', 'facebook_post_type must be one of: feed, story, reel.');
      }
      explicitPostSurfaces = (explicitEntries as string[]).map((entry) => entry.trim().toLowerCase() as 'feed' | 'story' | 'reel');
      if (new Set(explicitPostSurfaces).size > 1) {
        return await refusePost(
          supabase,
          userId,
          corsHeaders,
          400,
          'FACEBOOK_MULTI_SURFACE_UNSUPPORTED',
          'Multi-surface Facebook posts are not supported; publish each surface (feed, story, or reel) as a separate post.',
        );
      }
    }

    if (explicitPostSurfaces && mediaSurfaces && explicitPostSurfaces[0] !== mediaSurfaces[0]) {
      return await refusePost(
        supabase,
        userId,
        corsHeaders,
        400,
        'FACEBOOK_MULTI_SURFACE_UNSUPPORTED',
        'Conflicting Facebook surfaces specified in facebook_post_type and facebook_media_type; create separate posts for each surface.',
      );
    }

    const inferredPostType = explicitPostSurfaces
      ? (Array.isArray(rawExplicitFbPostType) ? explicitPostSurfaces : explicitPostSurfaces[0])
      : mediaSurfaces
        ? (Array.isArray(normalizedFbMediaType) ? mediaSurfaces : mediaSurfaces[0])
        : 'feed';

    const fbPostTypes = Array.isArray(inferredPostType) ? inferredPostType : [inferredPostType];
    if (fbPostTypes.some((entry) => entry === 'reel')) {
      isReelRequest = true;
      const reelPreflight = await preflightFacebookReelMedia(supabase, userId, {
        mediaFileIds: finalMediaFileIds,
        hasPendingUrls: mediaUrlsArray.length > 0,
        hasPendingBase64: mediaBase64Array.length > 0,
      });
      if (!reelPreflight.ok) {
        return await refusePost(
          supabase,
          userId,
          corsHeaders,
          reelPreflight.status,
          reelPreflight.errorCode,
          reelPreflight.error,
          reelPreflight.details ? { error_details: reelPreflight.details } : {},
        );
      }
      reelHasVideoFromIds = reelPreflight.hasVideoFromIds;
    }
    if (
      fbPostTypes.some((entry) => entry === 'story') &&
      !hasRequestedMedia
    ) {
      return await refusePost(
        supabase,
        userId,
        corsHeaders,
        400,
        'FACEBOOK_STORY_MEDIA_REQUIRED',
        'Facebook Stories require at least one attached media file, URL, or base64 item.',
      );
    }

    metadata.facebook = {
      pageId: facebook_page_id,
      mediaType: (Array.isArray(normalizedFbMediaType)
        ? normalizedFbMediaType
        : normalizedFbMediaType ?? undefined) as "REELS" | "STORIES" | ("REELS" | "STORIES")[] | undefined,
    };
    if (facebook_page_id !== undefined) metadata.facebook_page_id = facebook_page_id || null;
    metadata.facebook_post_type = inferredPostType;
    metadata.facebook_reel_description = body.facebook_reel_description || null;

    const resolvedFbLocationId = body.facebook_location_id || body.facebook_location || null;
    metadata.facebook_location = resolvedFbLocationId;
    if (resolvedFbLocationId !== null) {
      metadata.facebook_location_id = resolvedFbLocationId;
    }
    metadata.facebook_first_comment = body.facebook_first_comment || first_comment || null;
    metadata.facebook_link = body.facebook_link || null;
    metadata.facebook_share_to_story = body.facebook_share_to_story ?? false;
    if (body.facebook_tags !== undefined) metadata.facebook_tags = body.facebook_tags || null;
    if (body.facebook_reel_collaborator !== undefined) {
      metadata.facebook_reel_collaborator = body.facebook_reel_collaborator || null;
    }
  }

  // Pinterest metadata - fail closed on unknown explicit pinterest_board_id across ALL targeted accounts (D5)
  let pinterestBoardIdUsed: string | null = null;
  if (platforms.includes('pinterest')) {
    const explicitBoardId = typeof pinterest_board_id === 'string' && pinterest_board_id.trim() !== ''
      ? pinterest_board_id.trim()
      : null;
    if (pinterest_board_id !== undefined && pinterest_board_id !== null && typeof pinterest_board_id !== 'string') {
      return await refusePost(supabase, userId, corsHeaders, 400, 'PINTEREST_BOARD_NOT_FOUND', 'pinterest_board_id must be a string.');
    }

    let validatedBoardId: string | undefined = explicitBoardId ?? undefined;

    let pinterestAccounts: Array<{ id: string; access_token?: string | null; platform_user_id?: string | null }> =
      selectedAccounts.filter((acc) => acc.platform === 'pinterest');

    if (pinterestAccounts.length === 0 && !validatedAccountIds) {
      const { data: queriedPinterest, error: pinterestAccountError } = await supabase
        .from('social_accounts')
        .select('id, access_token, platform_user_id')
        .eq('user_id', userId)
        .eq('platform', 'pinterest')
        .eq('is_active', true);

      if (pinterestAccountError) {
        console.error('Error fetching Pinterest account:', pinterestAccountError);
      }
      pinterestAccounts = queriedPinterest || [];
    }

    if (explicitBoardId && (pinterestAccounts.length === 0 || pinterestAccounts.some((acc) => !acc.access_token))) {
      return await refusePost(
        supabase,
        userId,
        corsHeaders,
        400,
        'PINTEREST_BOARD_NOT_FOUND',
        `Unable to verify Pinterest board "${explicitBoardId}" because no connected Pinterest token is available.`,
      );
    }

    if (explicitBoardId) {
      const pinterestDeadlineMs = Date.now() + 15_000;
      for (const account of pinterestAccounts) {
        try {
          const boardsResult = await fetchPinterestBoards(account.access_token!, {
            stopOnBoardId: explicitBoardId,
            deadlineMs: pinterestDeadlineMs,
          });
          if (!boardsResult.ok) {
            console.error('Failed to fetch Pinterest boards for validation:', boardsResult.status);
            return await refusePost(
              supabase,
              userId,
              corsHeaders,
              400,
              'PINTEREST_BOARD_NOT_FOUND',
              `Unable to verify Pinterest board "${explicitBoardId}" because Pinterest boards could not be retrieved.`,
              { error_details: { account_id: account.id, requested_board_id: explicitBoardId } },
            );
          }
          const boardExists = boardsResult.boards.some((b) => b.id === explicitBoardId);
          if (!boardExists) {
            return await refusePost(
              supabase,
              userId,
              corsHeaders,
              400,
              'PINTEREST_BOARD_NOT_FOUND',
              `Pinterest board "${explicitBoardId}" was not found on connected account ${account.id}.`,
              {
                error_details: {
                  account_id: account.id,
                  requested_board_id: explicitBoardId,
                  available_board_ids: boardsResult.boards.map((b) => b.id),
                },
              },
            );
          }
        } catch (boardFetchError) {
          console.error('Error fetching Pinterest boards:', boardFetchError);
          return await refusePost(
            supabase,
            userId,
            corsHeaders,
            400,
            'PINTEREST_BOARD_NOT_FOUND',
            `Unable to verify Pinterest board "${explicitBoardId}".`,
            { error_details: { account_id: account.id, requested_board_id: explicitBoardId } },
          );
        }
      }
      validatedBoardId = explicitBoardId;
    } else if (pinterestAccounts.length === 1 && pinterestAccounts[0]?.access_token) {
      // Single-account auto-selection: inspect page 1 only and refuse empty board inventory.
      // For multi-account posts with omitted board, leave per-destination selection to process-post.
      let boardsResult: { ok: true; boards: PinterestBoardItem[] } | { ok: false; status?: number } | null = null;
      try {
        boardsResult = await fetchPinterestBoards(pinterestAccounts[0].access_token, {
          maxPages: 1,
          deadlineMs: Date.now() + 10_000,
        });
      } catch (boardFetchError) {
        console.error('Error fetching Pinterest boards for auto-selection:', boardFetchError);
      }
      if (boardsResult?.ok) {
        if (boardsResult.boards.length === 0) {
          return await refusePost(
            supabase,
            userId,
            corsHeaders,
            400,
            'PINTEREST_BOARD_NOT_FOUND',
            'No Pinterest boards found on connected account. Please create a board first.',
            { error_details: { account_id: pinterestAccounts[0].id } },
          );
        }
        validatedBoardId = boardsResult.boards[0].id;
        console.log(`No board ID provided, auto-selected first board: ${validatedBoardId} (${boardsResult.boards[0].name})`);
      }
    }

    pinterestBoardIdUsed = validatedBoardId ?? null;
    metadata.pinterest = {
      boardId: validatedBoardId,
      title: pinterest_title || title,
      link: pinterest_link,
      altText: pinterest_alt_text || alt_text,
    };
    metadata.pinterest_board_id = pinterestBoardIdUsed;
    if (pinterest_title !== undefined || title !== undefined) {
      metadata.pinterest_title = pinterest_title || title || null;
    }
    if (pinterest_link !== undefined) metadata.pinterest_link = pinterest_link || null;
    if (pinterest_alt_text !== undefined || alt_text !== undefined) {
      metadata.pinterest_alt_text = pinterest_alt_text || alt_text || null;
    }
    if (pinterest_note !== undefined) metadata.pinterest_note = pinterest_note || null;
  }

  // LinkedIn metadata (D4: flat keys + nested compat)
  if (platforms.includes('linkedin')) {
    const resolvedArticleLink = linkedin_article_url || body.linkedin_article_link || null;
    metadata.linkedin = {
      pageId: linkedin_page_id,
      articleUrl: resolvedArticleLink ?? undefined,
    };
    if (linkedin_page_id !== undefined) metadata.linkedin_page_id = linkedin_page_id || null;
    if (resolvedArticleLink !== null) metadata.linkedin_article_link = resolvedArticleLink;
    if (body.linkedin_visibility !== undefined) metadata.linkedin_visibility = body.linkedin_visibility || null;
    if (body.linkedin_first_comment !== undefined || first_comment !== undefined) {
      metadata.linkedin_first_comment = body.linkedin_first_comment || first_comment || null;
    }
  }

  // Reddit metadata (D2: require subreddit when posting to reddit)
  if (platforms.includes('reddit')) {
    const normalizedSubreddit = typeof reddit_subreddit === 'string'
      ? reddit_subreddit.trim().replace(/^\/?r\//i, '').trim()
      : '';
    if (!normalizedSubreddit) {
      return await refusePost(
        supabase,
        userId,
        corsHeaders,
        400,
        'REDDIT_SUBREDDIT_REQUIRED',
        'reddit_subreddit is required when posting to reddit.',
      );
    }
    if (
      reddit_post_type !== undefined &&
      reddit_post_type !== null &&
      (typeof reddit_post_type !== 'string' || !['self', 'link', 'image'].includes(reddit_post_type))
    ) {
      return await refusePost(
        supabase,
        userId,
        corsHeaders,
        400,
        'INVALID_REDDIT_OPTION',
        'reddit_post_type must be one of: self, link, image.',
      );
    }
    let normalizedRedditLinkUrl: string | null | undefined = undefined;
    if (reddit_link_url !== undefined && reddit_link_url !== null) {
      if (typeof reddit_link_url !== 'string') {
        return await refusePost(
          supabase,
          userId,
          corsHeaders,
          400,
          'INVALID_REDDIT_OPTION',
          'reddit_link_url must be a valid http or https URL string.',
        );
      }
      const trimmedLinkUrl = reddit_link_url.trim();
      if (trimmedLinkUrl.length > 0) {
        let parsedRedditLink: URL;
        try {
          parsedRedditLink = new URL(trimmedLinkUrl);
        } catch {
          return await refusePost(
            supabase,
            userId,
            corsHeaders,
            400,
            'INVALID_REDDIT_OPTION',
            'reddit_link_url must be a valid http or https URL.',
          );
        }
        if (parsedRedditLink.protocol !== 'http:' && parsedRedditLink.protocol !== 'https:') {
          return await refusePost(
            supabase,
            userId,
            corsHeaders,
            400,
            'INVALID_REDDIT_OPTION',
            'reddit_link_url must use http or https.',
          );
        }
        normalizedRedditLinkUrl = trimmedLinkUrl;
      } else {
        normalizedRedditLinkUrl = null;
      }
    }
    if (reddit_post_type === 'link' && !normalizedRedditLinkUrl) {
      return await refusePost(
        supabase,
        userId,
        corsHeaders,
        400,
        'INVALID_REDDIT_OPTION',
        'reddit_link_url is required when reddit_post_type is "link".',
      );
    }
    if (reddit_post_type === 'image' && !hasRequestedMedia) {
      return await refusePost(
        supabase,
        userId,
        corsHeaders,
        400,
        'INVALID_REDDIT_OPTION',
        'At least one image media file, URL, or base64 item is required when reddit_post_type is "image".',
      );
    }
    for (
      const [flagName, flagVal] of [
        ['reddit_spoiler', reddit_spoiler],
        ['reddit_nsfw', reddit_nsfw],
        ['reddit_send_replies', reddit_send_replies],
      ] as const
    ) {
      if (flagVal !== undefined && typeof flagVal !== 'boolean') {
        return await refusePost(
          supabase,
          userId,
          corsHeaders,
          400,
          'INVALID_REDDIT_OPTION',
          `${flagName} must be a boolean.`,
        );
      }
    }

    metadata.reddit_subreddit = normalizedSubreddit;
    metadata.reddit_title = reddit_title || title || null;
    if (reddit_post_type !== undefined) metadata.reddit_post_type = reddit_post_type || null;
    if (normalizedRedditLinkUrl !== undefined) metadata.reddit_link_url = normalizedRedditLinkUrl;
    if (reddit_spoiler !== undefined) metadata.reddit_spoiler = reddit_spoiler;
    if (reddit_nsfw !== undefined) metadata.reddit_nsfw = reddit_nsfw;
    if (reddit_send_replies !== undefined) metadata.reddit_send_replies = reddit_send_replies;
    if (reddit_flair !== undefined) metadata.reddit_flair = reddit_flair || null;
  }

  // Twitter metadata - Complete settings with process-post expected format
  if (platforms.includes('twitter')) {
    metadata.twitter_reply_to_tweet_id = twitter_reply_to_tweet_id || null;
    metadata.twitter_quote_tweet_url = twitter_quote_tweet_id || null; // Map ID to URL format
    metadata.twitter_reply_settings = twitter_reply_settings || 'everyone';
    metadata.twitter_for_super_followers_only = twitter_for_super_followers_only ?? false;
    metadata.twitter_share_with_followers = twitter_share_with_followers ?? true;
    metadata.twitter_tagged_user_ids = parseArrayField(twitter_tagged_user_ids, 'twitter_tagged_user_ids');
    metadata.twitter_exclude_reply_user_ids = parseArrayField(twitter_exclude_reply_user_ids, 'twitter_exclude_reply_user_ids');
    metadata.twitter_place_id = twitter_place_id || null;
    metadata.twitter_community_id = twitter_community_id || null;
    metadata.twitter_dm_deep_link = twitter_dm_deep_link || null;
    metadata.twitter_nullcast = twitter_nullcast ?? false;
    metadata.twitter_thumbnail_url = twitter_thumbnail_url || null;
    metadata.twitter_custom_title = twitter_custom_title || null;
    metadata.twitter_thread_mode = twitter_thread_mode ?? false;
    metadata.twitter_post_as_long_tweet = twitter_post_as_long_tweet ?? false;
    metadata.twitter_poll_enabled = twitter_poll_enabled ?? false;
    metadata.twitter_poll_options = twitter_poll_enabled ? parseArrayField(twitter_poll_options, 'twitter_poll_options') : null;
    metadata.twitter_poll_duration = twitter_poll_enabled ? (parseInt(String(twitter_poll_duration)) || 1440) : null;
  }

  // Threads metadata
  if (platforms.includes('threads')) {
    if (body.threads_reply_control !== undefined) metadata.threads_reply_control = body.threads_reply_control || null;
    if (body.threads_location_id !== undefined) metadata.threads_location_id = body.threads_location_id || null;
    if (body.threads_first_comment !== undefined) metadata.threads_first_comment = body.threads_first_comment || null;
    if (body.threads_cross_share_to_ig !== undefined) metadata.threads_cross_share_to_ig = body.threads_cross_share_to_ig;
    if (body.threads_cross_share_to_ig_dark_mode !== undefined) {
      metadata.threads_cross_share_to_ig_dark_mode = body.threads_cross_share_to_ig_dark_mode;
    }
  }

  // Bluesky metadata
  if (platforms.includes('bluesky')) {
    if (body.bluesky_alt_text !== undefined || alt_text !== undefined) {
      metadata.bluesky_alt_text = body.bluesky_alt_text || alt_text || null;
    }
    if (body.bluesky_language !== undefined) metadata.bluesky_language = body.bluesky_language || null;
    if (body.bluesky_embed_link !== undefined) metadata.bluesky_embed_link = body.bluesky_embed_link || null;
    if (body.bluesky_content_warning !== undefined) metadata.bluesky_content_warning = body.bluesky_content_warning || null;
    if (body.bluesky_adult_content !== undefined) metadata.bluesky_adult_content = body.bluesky_adult_content;
    if (body.bluesky_reply_control !== undefined) metadata.bluesky_reply_control = body.bluesky_reply_control || null;
  }

  // Store operation type and async settings
  metadata.operation = operation || 'upload_photos';
  metadata.upload_async = upload_async ?? true;
  metadata.wait_for_completion = wait_for_completion ?? true;
  metadata.poll_interval = poll_interval || 10;
  metadata.timeout = timeout || 600;
  // Use request timezone, then user's preferred timezone from settings, then UTC
  const effectiveTimezone = timezone || userPreferredTimezone || 'UTC';
  metadata.timezone = effectiveTimezone;
  console.log(`Timezone resolution: request=${timezone || 'none'}, userPref=${userPreferredTimezone || 'none'}, effective=${effectiveTimezone}`);

  // Store global alt_text and first_comment if provided
  if (alt_text) metadata.alt_text = alt_text;
  if (first_comment) metadata.first_comment = first_comment;

  // Store webhook configuration for per-request callbacks. The secret is
  // generated here so callers cannot choose or reuse signing material.
  if (webhook_url) {
    if (typeof webhook_url !== 'string') {
      return await refusePost(supabase, userId, corsHeaders, 400, 'INVALID_WEBHOOK_URL', 'webhook_url must be a public HTTPS URL');
    }
    const webhookValidationError = validateWebhookTarget(webhook_url);
    if (webhookValidationError) {
      return await refusePost(supabase, userId, corsHeaders, 400, 'INVALID_WEBHOOK_URL', webhookValidationError);
    }
    const webhookSecret = crypto.randomUUID();
    metadata.webhook_url = webhook_url;
    metadata.webhook_secret = webhookSecret;
  }

  console.log('Built metadata fields:', Object.keys(metadata));

  // Now that all request options, accounts, and platform preflight checks succeeded,
  // validate all base64/URL media inputs up front before spending upload quota or persisting any item.
  console.log('Media URLs to process:', mediaUrlsArray.map(redactMediaUrlForDiagnostics));
  const base64Validation = validateBase64MediaBatch(mediaBase64Array);
  if (!base64Validation.ok) {
    const detailErrors = base64Validation.errors.map((e) => `base64[${e.index}]: ${e.error}`);
    return await refusePost(
      supabase,
      userId,
      corsHeaders,
      400,
      'INVALID_MEDIA_BASE64',
      'Invalid base64 media payload.',
      { details: detailErrors, error_details: { errors: detailErrors } },
    );
  }

  let validatedUrls: string[] = [];
  if (mediaUrlsArray.length > 0) {
    console.log('Validating', mediaUrlsArray.length, 'media URL destinations...');
    const destinationCheck = await assertPublicMediaUrlsBatch(mediaUrlsArray);
    if (!destinationCheck.ok) {
      const detailErrors = destinationCheck.errors.map((e) => `${e.url}: ${e.error}`);
      return await refusePost(
        supabase,
        userId,
        corsHeaders,
        400,
        destinationCheck.errorCode,
        destinationCheck.errorCode === MEDIA_URL_NOT_ALLOWED
          ? 'One or more media URLs are not allowed'
          : 'Failed to validate media URLs',
        {
          details: detailErrors,
          error_details: { errors: detailErrors },
          hint: 'Ensure all media URLs are publicly accessible direct links to image/video files',
        },
      );
    }
    validatedUrls = destinationCheck.urls;
  }

  if (
    isReelRequest &&
    !reelHasVideoFromIds &&
    validatedUrls.length === 0 &&
    base64Validation.items.length > 0 &&
    !base64Validation.items.some((item) => isConfirmedBase64Video(item.dataUrl, item.mimeType))
  ) {
    return await refusePost(
      supabase,
      userId,
      corsHeaders,
      400,
      FACEBOOK_REELS_MEDIA_REQUIRED,
      'Facebook Reels require at least one video file; image-only media is not supported.',
    );
  }

  const uploadedMediaFiles: Record<string, unknown>[] = [];
  const uploadedMediaIds: string[] = [];
  const uploadErrors: string[] = [];
  const rawUploaderErrors: Array<{ error: string; code?: string }> = [];
  let urlFailureCode: string | null = null;
  let uploadedHasVideo = false;

  if (validatedUrls.length > 0) {
    console.log('Processing', validatedUrls.length, 'media URLs...');
    for (const url of validatedUrls) {
      const result = await downloadAndUploadMedia(supabase, userId, url);
      if (result.id) {
        finalMediaFileIds.push(result.id);
        uploadedMediaIds.push(result.id);
        if (result.mediaFile) uploadedMediaFiles.push(result.mediaFile);
        if (result.mediaFile && isUploadedMediaVideo(result.mediaFile)) uploadedHasVideo = true;
      } else if (result.error) {
        if (result.committedId) uploadedMediaIds.push(result.committedId);
        const cleanErr = redactUrlsInMessage(result.error);
        uploadErrors.push(`${redactMediaUrlForDiagnostics(url)}: ${cleanErr}`);
        rawUploaderErrors.push({ error: cleanErr, code: result.errorCode });
        if (result.errorCode !== MEDIA_QUOTA_CODE) {
          urlFailureCode = pickHigherPriorityFailureCode(
            urlFailureCode,
            result.errorCode ?? 'MEDIA_UPLOAD_FAILED',
          );
        }
        break;
      }
    }
  }

  if (uploadErrors.length === 0 && base64Validation.items.length > 0) {
    console.log('Processing', base64Validation.items.length, 'base64 media items...');
    for (let i = 0; i < base64Validation.items.length; i++) {
      const item = base64Validation.items[i];
      try {
        const key = await sha256Hex(`post:base64:${userId}:${item.dataUrl}`);
        const mediaFile = await uploadFileFromBase64(supabase, userId, item.dataUrl, undefined, key);
        if (mediaFile?.id) {
          finalMediaFileIds.push(mediaFile.id);
          uploadedMediaIds.push(mediaFile.id);
          uploadedMediaFiles.push(mediaFile);
          if (isReelRequest && isUploadedMediaVideo(mediaFile, item.mimeType, { dataUrl: item.dataUrl })) {
            uploadedHasVideo = true;
          }
        }
      } catch (err: unknown) {
        const cleanErr = redactUrlsInMessage(err instanceof Error ? err.message : String(err));
        if (err instanceof MediaUploadError && err.committedId) uploadedMediaIds.push(err.committedId);
        uploadErrors.push(`base64[${i}]: ${cleanErr}`);
        rawUploaderErrors.push({
          error: cleanErr,
          code: err instanceof MediaUploadError ? err.code : undefined,
        });
        break;
      }
    }
  }

  if (uploadErrors.length > 0) {
    const committedExtra = uploadedMediaIds.length > 0
      ? { uploaded_media_file_ids: uploadedMediaIds, media_files: uploadedMediaFiles }
      : {};
    const quota = mediaQuotaFailureResponse(corsHeaders, rawUploaderErrors, committedExtra);
    if (quota) {
      await recordApiRefusal(supabase, { userId, route: '/api/v1/post', code: MEDIA_QUOTA_CODE, status: 429 });
      return quota;
    }
    let code = urlFailureCode;
    for (const entry of rawUploaderErrors) {
      if (typeof entry.code === 'string' && entry.code !== MEDIA_QUOTA_CODE) {
        code = pickHigherPriorityFailureCode(code, entry.code);
      }
    }
    const resolvedCode = code ?? 'MEDIA_UPLOAD_FAILED';
    return await refusePost(
      supabase,
      userId,
      corsHeaders,
      400,
      resolvedCode,
      resolvedCode === MEDIA_URL_NOT_ALLOWED
        ? 'One or more media URLs are not allowed'
        : 'Failed to upload media',
      {
        details: uploadErrors,
        error_details: { errors: uploadErrors, ...committedExtra },
        ...committedExtra,
        hint: 'Ensure all media inputs are valid and publicly accessible',
      },
    );
  }

  if (isReelRequest && !reelHasVideoFromIds && !uploadedHasVideo) {
    const committedExtra = uploadedMediaIds.length > 0
      ? { uploaded_media_file_ids: uploadedMediaIds, media_files: uploadedMediaFiles }
      : {};
    return await refusePost(
      supabase,
      userId,
      corsHeaders,
      400,
      FACEBOOK_REELS_MEDIA_REQUIRED,
      'Facebook Reels require at least one video file; image-only media is not supported.',
      committedExtra,
    );
  }

  // Use title as caption fallback if caption not provided
  const finalCaption = caption || title || '';

  // Handle scheduled_at with scheduled_date fallback
  const rawScheduledAt = scheduled_at || scheduled_date || null;
  const finalScheduledAt = typeof rawScheduledAt === 'string'
    ? toScheduleInstant(rawScheduledAt, typeof effectiveTimezone === 'string' ? effectiveTimezone : 'UTC')
    : rawScheduledAt;

  if (finalScheduledAt && finalScheduledAt !== rawScheduledAt) {
    console.log(`Converted scheduled_at from ${effectiveTimezone} to UTC: ${finalScheduledAt}`);
  }

  // The quota is NOT checked here.
  //
  // The insert is the single authority: the database decides whether the post
  // may exist, and it refuses with the reason of section 4.9. A preflight
  // answer is a second opinion taken a moment earlier, and two opinions can
  // disagree -- which is how a customer is told "quota exceeded" for a post
  // that would have been accepted, or how a post is accepted whose quota the
  // preflight said was full. The old preflight also answered with hard-coded
  // plan text ("Free plans are limited to 2 posts per day"), which was wrong
  // for every plan but that one and wrong again once the limits are read from
  // the database.

  // Create the post with metadata.
  //
  // An immediate post is stamped with the instant the request was accepted.
  // The stamp is the identity of the attempt: process-post publishes only if
  // the row STILL carries it, and the scheduler sweep picks the post up if
  // the asynchronous invocation below is dropped.
  //
  // The timing is decided by the shared rule of `_shared/publishSchedule.ts`:
  // only a post that is DUE NOW is published from this call. A create with a
  // time keeps its schedule, even when the time has already come: the
  // database reserves the admission day and the sweep publishes it (test 55).
  const timing = publishTiming(finalScheduledAt, new Date());
  const publishRequestedAt = timing.kind === "due_now" ? timing.requestedAt : null;
  const { data: post, error: postError } = await supabase
    .from('posts')
    .insert({
      user_id: userId,
      caption: finalCaption,
      platforms,
      media_file_ids: finalMediaFileIds,
      scheduled_at: finalScheduledAt,
      publish_requested_at: publishRequestedAt,
      status: timing.kind === "due_now" ? 'pending' : 'scheduled',
      metadata,
      source: 'api'
    })
    .select()
    .single();

  if (postError) {
    console.error('Error creating post:', postError);
    const refusal = parsePostQuotaDbError(postError);
    if (refusal) {
      // The database refused the post and said why. The answer carries the
      // same quota object every other route answers a refusal with, and the
      // route-level code that names the refusal to the caller. The code and
      // the status come from the one shared mapping, so this route cannot
      // drift from the routes that answer the same refusal.
      const status = quotaRefusalStatus(refusal.code);
      const errorCode = quotaRefusalCode(refusal.code);
      const fields = postQuotaResponseFields(refusal.quota, {
        code: refusal.code,
        message: refusal.message,
      });
      // A refusal is a decision, not a fault, and the transaction that raised
      // it rolled back: without one row of its own, this refusal would leave
      // no trace at all.
      return await refusePost(
        supabase,
        userId,
        corsHeaders,
        status,
        errorCode,
        refusal.message ?? 'The post was refused.',
        fields,
      );
    }
    return new Response(
      JSON.stringify({ error: 'Failed to create post. Please try again.' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  // Note: We do NOT create platform_posts here - process-post will create them
  // with the correct social_account_id assignment. Creating them here without
  // social_account_id causes duplicate records.

  // Per-platform results (e.g. a dropped Instagram collaborator) only exist once
  // process-post has written its platform_posts rows, so they are read back
  // after the publish attempt rather than assumed.
  let platformResults: ReturnType<typeof toPlatformResult>[] | undefined;

  // Only invoke process-post for a post that is due now. A post with a time
  // is published by the worker, and the sweep is its safety net.
  if (startsPublishInCreateCall(timing)) {
    try {
      const processResponse = await fetch(
        `${Deno.env.get('SUPABASE_URL')}/functions/v1/process-post`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`
          },
          // The expectation is the stamp the insert wrote. process-post
          // publishes only if the row STILL carries it, so a post that was
          // changed between the insert and this call is not published under a
          // decision the customer never made. The stamp is read back from the
          // row rather than reused from memory: the database may have written
          // its own value, and a stamp that differs from the row's would
          // refuse a publish the customer asked for.
          body: JSON.stringify({
            post_id: post.id,
            expected_publish_requested_at: post.publish_requested_at ?? publishRequestedAt,
          })
        }
      );

      const processResult = await processResponse.json();
      console.log('Process post result:', processResult);
    } catch (error) {
      console.error('Error invoking process-post:', error);
    }

    const { data: platformRows, error: platformRowsError } = await supabase
      .from('platform_posts')
      .select('id, platform, status, platform_post_id, platform_post_url, error_message, posted_at, social_account_id, response_data')
      .eq('post_id', post.id);

    if (platformRowsError) {
      // A failed read must not look like an empty result set, so the error is
      // logged and `platform_results` is left out of the response entirely
      // instead of being reported as an empty list.
      console.error('Error reading platform results after publish:', platformRowsError);
    } else {
      platformResults = (platformRows || []).map(toPlatformResult);
    }
  } else {
    console.log(`Post ${post.id} scheduled for ${finalScheduledAt} — skipping immediate processing`);
  }

  return new Response(
    JSON.stringify({
      success: true,
      post: sanitizePostForPublicRead(post),
      scheduled: !!finalScheduledAt,
      ...(platformResults ? { platform_results: platformResults } : {}),
      ...(youtubeWarnings.length > 0 ? { warnings: youtubeWarnings } : {}),
      ...(pinterestBoardIdUsed ? { pinterest_board_id_used: pinterestBoardIdUsed } : {}),
      message: finalScheduledAt ? 'Post scheduled successfully' : 'Post created and processing started',
      metadata_applied: stripYoutubeCaptionFromMetadata(metadata),
      account_ids_used: validatedAccountIds || 'auto-selected first account per platform'
    }),
    { status: 201, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  );
}

// Handle POST /api/v1/upload-media - Upload single or multiple media files
async function handleUploadMedia(supabase: any, userId: string, request: Request) {
  const corsHeaders = restrictedCorsHeaders(request);
  console.log('Uploading media for user:', userId);

  const contentType = request.headers.get('content-type') || '';

  // Handle JSON body (URLs or base64 data)
  if (contentType.includes('application/json')) {
    const body = await readJsonBody(request);
    // `media_base64` / `filename` are what POST /api/v1/post and the MCP `upload_media`
    // tool have always sent. Only `file_data` / `file_name` were read here, so every
    // base64 upload through those clients fell through to the "no media" branch below and
    // came back as a 400 that looked like the caller had sent nothing at all.
    const {
      media_url, media_urls,
      file_data, files_data, file_name, file_names,
      media_base64, filename, mime_type,
    } = body;

    const uploadedFiles: any[] = [];
    const errors: any[] = [];

    // Handle single or multiple URLs with strict input + SSRF destination checks
    const parsedUrls = parseStrictMediaUrls(media_urls, media_url);
    if (!parsedUrls.ok) {
      await recordApiRefusal(supabase, { userId, route: '/api/v1/upload-media', code: parsedUrls.errorCode, status: 400 });
      return new Response(
        JSON.stringify({ error: parsedUrls.error, error_code: parsedUrls.errorCode }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }
    const urls = parsedUrls.urls;

    const asList = (value: unknown): unknown[] =>
      Array.isArray(value) ? value : (value === undefined || value === null ? [] : [value]);
    const dataItems = [...asList(files_data), ...asList(file_data), ...parseStrictMediaBase64(media_base64)];
    const names = [...asList(file_names), ...asList(file_name), ...asList(filename)];

    if (urls.length === 0 && dataItems.length === 0) {
      await recordApiRefusal(supabase, { userId, route: '/api/v1/upload-media', code: 'INVALID_REQUEST', status: 400 });
      return new Response(
        JSON.stringify({ error: 'No media provided. Use media_url, media_urls, file_data, or files_data', error_code: 'INVALID_REQUEST' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    // Pre-validate all base64 items and probe all URLs before uploading any item.
    const base64Validation = validateBase64MediaBatch(
      dataItems,
      names,
      typeof mime_type === 'string' ? mime_type : undefined,
    );
    if (!base64Validation.ok) {
      await recordApiRefusal(supabase, { userId, route: '/api/v1/upload-media', code: 'INVALID_MEDIA_BASE64', status: 400 });
      return new Response(
        JSON.stringify({
          success: false,
          error: 'Invalid base64 media payload.',
          error_code: 'INVALID_MEDIA_BASE64',
          errors: base64Validation.errors,
        }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    const destinationCheck = urls.length > 0 ? await assertPublicMediaUrlsBatch(urls) : { ok: true as const, urls: [] as string[] };
    if (!destinationCheck.ok) {
      await recordApiRefusal(supabase, { userId, route: '/api/v1/upload-media', code: destinationCheck.errorCode, status: 400 });
      return new Response(
        JSON.stringify({
          success: false,
          error: destinationCheck.errorCode === MEDIA_URL_NOT_ALLOWED
            ? 'One or more media URLs are not allowed'
            : 'Failed to validate media URLs',
          error_code: destinationCheck.errorCode,
          errors: destinationCheck.errors,
        }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    for (let i = 0; i < destinationCheck.urls.length; i++) {
      const url = destinationCheck.urls[i];
      try {
        const mediaFile = await uploadFileFromUrl(supabase, userId, url);
        uploadedFiles.push(mediaFile);
      } catch (error: unknown) {
        const cleanErr = error instanceof Error ? redactUrlsInMessage(error.message) : String(error);
        const errorCode = error instanceof MediaUploadError && error.code ? error.code : undefined;
        errors.push({
          index: i,
          url: redactMediaUrlForDiagnostics(url),
          error: cleanErr,
          ...(errorCode ? { code: errorCode, error_code: errorCode } : {}),
        });
      }
    }

    for (let i = 0; i < base64Validation.items.length; i++) {
      const item = base64Validation.items[i];
      try {
        const mediaFile = await uploadFileFromBase64(supabase, userId, item.dataUrl, item.fileName);
        uploadedFiles.push(mediaFile);
      } catch (error: unknown) {
        const cleanErr = error instanceof Error ? redactUrlsInMessage(error.message) : String(error);
        const errorCode = error instanceof MediaUploadError && error.code ? error.code : undefined;
        errors.push({
          index: i,
          error: cleanErr,
          ...(errorCode ? { code: errorCode, error_code: errorCode } : {}),
        });
      }
    }

    if (uploadedFiles.length === 0) {
      const quota = mediaQuotaFailureResponse(corsHeaders, errors);
      if (quota) return quota;
    }

    let uploadFailureCode: string | undefined;
    if (errors.length > 0 && uploadedFiles.length === 0) {
      let prioritized: string | null = null;
      for (const entry of errors) {
        if (typeof entry?.error_code === 'string' && entry.error_code !== MEDIA_QUOTA_CODE) {
          prioritized = pickHigherPriorityFailureCode(prioritized, entry.error_code);
        }
      }
      uploadFailureCode = prioritized ?? 'MEDIA_UPLOAD_FAILED';
    }
    if (uploadedFiles.length && errors.some(entry => entry.error_code === MEDIA_URL_NOT_ALLOWED)) {
      await recordApiRefusal(supabase, { userId, route: '/api/v1/upload-media', code: MEDIA_URL_NOT_ALLOWED, status: 400 });
    }
    if (uploadFailureCode) {
      await recordApiRefusal(supabase, { userId, route: '/api/v1/upload-media', code: uploadFailureCode, status: 400 });
    }

    return new Response(
      JSON.stringify({
        success: uploadedFiles.length > 0,
        ...(uploadFailureCode ? { error: 'Failed to upload media', error_code: uploadFailureCode } : {}),
        media_files: uploadedFiles,
        media_file_ids: uploadedFiles.map(f => f.id),
        errors: errors.length > 0 ? errors : undefined,
        total_uploaded: uploadedFiles.length,
        total_failed: errors.length
      }),
      { status: uploadedFiles.length > 0 ? 201 : 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  // Handle multipart form data (file uploads)
  const formData = await request.formData();
  const files: File[] = [];

  // Collect all files from 'file', 'files', 'file[]', or 'files[]' fields
  for (const [key, value] of formData.entries()) {
    if ((key === 'file' || key === 'files' || key === 'file[]' || key === 'files[]') && value instanceof File) {
      files.push(value);
    }
  }

  if (files.length === 0) {
    return new Response(
      JSON.stringify({ error: 'No files provided. Use field name: file, files, file[], or files[]' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const uploadedFiles: any[] = [];
  const errors: any[] = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    try {
      // Convert to base64 for Cloudinary upload
      const arrayBuffer = await file.arrayBuffer();
      // Use chunked base64 conversion for performance (avoids byte-by-byte loop timeout on large files)
      const bytes = new Uint8Array(arrayBuffer);
      const CHUNK_SIZE = 8192;
      let binary = '';
      for (let j = 0; j < bytes.length; j += CHUNK_SIZE) {
        binary += String.fromCharCode(...bytes.subarray(j, Math.min(j + CHUNK_SIZE, bytes.length)));
      }
      const base64 = btoa(binary);
      const fileData = `data:${file.type};base64,${base64}`;

      const target = relayUploadTarget(file.name, file.type, crypto.randomUUID());
      const mediaFile = await uploadToCloudinary(supabase, userId, {
        fileData,
        fileName: target.fileName,
        fileType: target.fileType,
      });

      uploadedFiles.push(mediaFile);
    } catch (error: any) {
      errors.push({ index: i, file_name: file.name, error: error.message });
    }
  }

  if (uploadedFiles.length === 0) {
    const quota = mediaQuotaFailureResponse(corsHeaders, errors);
    if (quota) return quota;
  }

  return new Response(
    JSON.stringify({
      success: uploadedFiles.length > 0,
      media_files: uploadedFiles,
      media_file_ids: uploadedFiles.map(f => f.id),
      errors: errors.length > 0 ? errors : undefined,
      total_uploaded: uploadedFiles.length,
      total_failed: errors.length
    }),
    { status: uploadedFiles.length > 0 ? 201 : 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  );
}

// Handle GET /api/v1/accounts - List connected accounts with profile info
async function handleGetAccounts(req: Request, supabase: any, userId: string, url?: URL) {
  const corsHeaders = restrictedCorsHeaders(req);
  console.log('Fetching accounts for user:', userId);

  const platformFilter = url?.searchParams.get('platform') || null;
  if (platformFilter) {
    console.log('Filtering accounts by platform:', platformFilter);
  }

  // Fetch accounts with their associated social profile name
  let query = supabase
    .from('social_accounts')
    .select(`
      id, 
      platform, 
      platform_username, 
      platform_user_id, 
      avatar_url, 
      is_active, 
      connected_at,
      social_profile_id,
      account_metadata,
      social_profiles!social_accounts_social_profile_id_fkey (
        id,
        name
      )
    `)
    .eq('user_id', userId)
    .eq('is_active', true);

  if (platformFilter) {
    query = query.eq('platform', platformFilter);
  }

  const { data: accounts, error } = await query;

  if (error) {
    console.error('Error fetching accounts:', error);
    return new Response(
      JSON.stringify({ error: 'Failed to fetch accounts. Please try again.' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  // Transform the response to include profile_name at the top level
  const transformedAccounts = (accounts || []).map((account: any) => ({
    id: account.id,
    platform: account.platform,
    platform_username: account.platform_username,
    platform_user_id: account.platform_user_id,
    avatar_url: account.avatar_url,
    is_active: account.is_active,
    connected_at: account.connected_at,
    social_profile_id: account.social_profile_id,
    profile_name: account.social_profiles?.name || null,
    ...(account.platform === 'linkedin' ? {
      linkedin_destinations: listLinkedInDestinations(
        account.platform_username || 'LinkedIn User',
        account.account_metadata,
      ),
    } : {}),
  }));

  return new Response(
    JSON.stringify({
      success: true,
      accounts: transformedAccounts,
      usage_hint: 'Use the "id" field in the "account_ids" parameter when creating posts to target specific accounts'
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  );
}

// Handle GET /api/v1/posts - Get post history
async function handleGetPosts(req: Request, supabase: any, userId: string, url: URL) {
  const corsHeaders = restrictedCorsHeaders(req);
  console.log('Fetching posts for user:', userId);

  const rawLimit = Number.parseInt(url.searchParams.get('limit') || '50', 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 50;
  const rawOffset = Number.parseInt(url.searchParams.get('offset') || '0', 10);
  const offset = Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : 0;
  const status = url.searchParams.get('status');
  const platform = url.searchParams.get('platform');
  const accountId = url.searchParams.get('account_id');
  const dateFrom = url.searchParams.get('date_from');
  const dateTo = url.searchParams.get('date_to');

  // Verify account ownership before reading platform_posts for that account (D12)
  let postIdFilter: string[] | null = null;
  if (accountId) {
    if (!isValidUuid(accountId)) {
      return apiError(req, 'account_id must be a valid UUID.', 400, 'INVALID_ACCOUNT_ID');
    }
    const { data: ownedAccount, error: accountCheckError } = await supabase
      .from('social_accounts')
      .select('id')
      .eq('id', accountId)
      .eq('user_id', userId)
      .maybeSingle();

    if (accountCheckError) {
      console.error('Error verifying account ownership:', accountCheckError);
      return apiError(req, 'Failed to verify account ownership.', 500, 'INTERNAL_ERROR');
    }
    if (!ownedAccount) {
      return apiError(req, 'Social account not found or not owned by the authenticated user.', 404, 'ACCOUNT_NOT_FOUND');
    }

    const { data: ppRows, error: ppError } = await supabase
      .from('platform_posts')
      .select('post_id')
      .eq('social_account_id', accountId);
    if (ppError) {
      console.error('Error fetching platform_posts for account filter:', ppError);
      return apiError(req, 'Failed to filter posts by account.', 500, 'INTERNAL_ERROR');
    }
    const matchedIds: string[] = (ppRows as Array<{ post_id: string }> | null)?.map((r) => r.post_id) || [];
    postIdFilter = matchedIds;
    if (matchedIds.length === 0) {
      return new Response(
        JSON.stringify({ success: true, posts: [], limit, offset, filters: { platform, account_id: accountId, date_from: dateFrom, date_to: dateTo } }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
  }

  let query = supabase
    .from('posts')
    .select(`
      id, caption, platforms, status, scheduled_at, posted_at, created_at,
      platform_posts (id, platform, status, platform_post_url, error_message, posted_at)
    `)
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (status) {
    query = query.eq('status', status);
  }
  if (platform) {
    query = query.contains('platforms', [platform]);
  }
  if (postIdFilter) {
    query = query.in('id', postIdFilter);
  }
  if (dateFrom) {
    query = query.gte('created_at', dateFrom);
  }
  if (dateTo) {
    // If date_to is at midnight (start of day), adjust to end of day so posts on that date are included
    let adjustedDateTo = dateTo;
    if (dateTo.endsWith('T00:00:00') || dateTo.endsWith('T00:00:00.000') || dateTo.endsWith('T00:00:00Z')) {
      adjustedDateTo = dateTo.replace(/T00:00:00.*$/, 'T23:59:59.999Z');
    }
    console.log('Date to filter (adjusted):', adjustedDateTo);
    query = query.lte('created_at', adjustedDateTo);
  }

  const { data: posts, error } = await query;

  if (error) {
    console.error('Error fetching posts:', error);
    return new Response(
      JSON.stringify({ error: 'Failed to fetch posts. Please try again.' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const sanitizedPosts = Array.isArray(posts)
    ? posts.map((row: Record<string, unknown>) => {
        const cleaned = sanitizePostForPublicRead(row) as Record<string, unknown>;
        const rawPlatformPosts = cleaned?.platform_posts;
        if (cleaned && typeof cleaned === 'object' && Array.isArray(rawPlatformPosts)) {
          return {
            ...cleaned,
            platform_posts: rawPlatformPosts.map((entry) => {
              const pp = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
              return {
                ...pp,
                error_code: classifyRowErrorCode(pp.error_message),
              };
            }),
          };
        }
        return cleaned;
      })
    : posts;

  return new Response(
    JSON.stringify({ success: true, posts: sanitizedPosts, limit, offset, filters: { platform, account_id: accountId, date_from: dateFrom, date_to: dateTo } }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  );
}

// Handle POST /api/v1/webhooks - Register a webhook for post status updates
async function handleRegisterWebhook(req: Request, supabase: any, userId: string, body: any) {
  const corsHeaders = restrictedCorsHeaders(req);
  console.log('Registering webhook for user:', userId, 'with fields:', Object.keys(body || {}));

  const { webhook_url, events } = body;

  if (!webhook_url) {
    return new Response(
      JSON.stringify({ error: 'webhook_url is required' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const validationError = validateWebhookTarget(webhook_url);
  if (validationError) {
    return new Response(
      JSON.stringify({ error: validationError }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const subscribedEvents = events === undefined ? ['post.completed', 'post.failed', 'post.published'] : events;
  if (
    !Array.isArray(subscribedEvents) ||
    subscribedEvents.length === 0 ||
    subscribedEvents.some((event) => typeof event !== 'string' || !ALLOWED_WEBHOOK_EVENTS.has(event))
  ) {
    return new Response(
      JSON.stringify({ error: 'events contains an unsupported or empty webhook event list' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  }

  const parsedFilters = parseSubscriptionFilters(body);
  if (!parsedFilters.ok) return apiError(req, parsedFilters.error, 400, 'INVALID_FILTER');
  const { filters } = parsedFilters;
  if (filters.social_account_id) {
    const { data: account } = await supabase
      .from('social_accounts')
      .select('id, user_id, platform')
      .eq('id', filters.social_account_id)
      .maybeSingle();
    if (!account || account.user_id !== userId) {
      return apiError(req, 'Social account not found or not owned by the authenticated user.', 404, 'ACCOUNT_NOT_FOUND');
    }
    if (filters.platform && filters.platform !== account.platform) {
      return apiError(req, 'platform does not match the selected social account', 400, 'INVALID_PLATFORM');
    }
  }

  // Create webhook entry in app_settings with user-specific key
  const webhookId = crypto.randomUUID();
  const webhookKey = `n8n_webhook_${userId}_${webhookId}`;
  const webhookSecret = crypto.randomUUID();
  const createdAt = new Date().toISOString();

  const { error: settingsError } = await supabase
    .from('app_settings')
    .upsert({
      key: webhookKey,
      value: {
        webhook_id: webhookId,
        user_id: userId,
        webhook_url,
        events: subscribedEvents,
        ...filters,
        webhook_secret: webhookSecret,
        created_at: createdAt,
        is_active: true
      },
      description: `n8n webhook for user ${userId}`
    });

  if (settingsError) {
    console.error('Error saving webhook:', settingsError);
    return new Response(
      JSON.stringify({ error: 'Failed to register webhook. Please try again.' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  console.log('Webhook registered successfully:', webhookId);

  return new Response(
    JSON.stringify({
      success: true,
      webhook: {
        id: webhookId,
        webhook_url,
        events: subscribedEvents,
        ...filters,
        webhook_secret: webhookSecret,
        status: 'active',
        created_at: createdAt,
      }
    }),
    { status: 201, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  );
}

// Handle GET /api/v1/webhooks - List user's webhooks
async function handleGetWebhooks(req: Request, supabase: any, userId: string) {
  const corsHeaders = restrictedCorsHeaders(req);
  console.log('Fetching webhooks for user:', userId);

  const { data: settings, error } = await supabase
    .from('app_settings')
    .select('key, value')
    .like('key', `n8n_webhook_${userId}_%`);

  if (error) {
    console.error('Error fetching webhooks:', error);
    return new Response(
      JSON.stringify({ error: 'Failed to fetch webhooks. Please try again.' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const webhooks = (settings || []).map((s: any) => ({
    id: s.value.webhook_id,
    webhook_url: s.value.webhook_url,
    events: s.value.events,
    platform: s.value.platform ?? null,
    social_account_id: s.value.social_account_id ?? null,
    is_active: s.value.is_active,
    created_at: s.value.created_at
  }));

  return new Response(
    JSON.stringify({ success: true, webhooks }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  );
}

// Handle DELETE /api/v1/webhooks/:id - Delete a webhook
async function handleDeleteWebhook(req: Request, supabase: any, userId: string, webhookId: string) {
  const corsHeaders = restrictedCorsHeaders(req);
  console.log('Deleting webhook:', webhookId, 'for user:', userId);

  const webhookKey = `n8n_webhook_${userId}_${webhookId}`;

  const { error } = await supabase
    .from('app_settings')
    .delete()
    .eq('key', webhookKey);

  if (error) {
    console.error('Error deleting webhook:', error);
    return new Response(
      JSON.stringify({ error: 'Failed to delete webhook. Please try again.' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  return new Response(
    JSON.stringify({ success: true, message: 'Webhook deleted' }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  );
}

const WEBHOOK_TEST_MAX_RESPONSE_BYTES = 4096;
const WEBHOOK_TEST_TIMEOUT_MS = 10_000;

async function readCappedText(response: Response, maxBytes: number, deadline: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new DOMException("Webhook response timed out", "TimeoutError");
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const readPromise = reader.read();
      readPromise.catch(() => {});
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new DOMException("Webhook response timed out", "TimeoutError")),
          Math.max(1, remainingMs),
        );
      });
      const { value, done } = await (async () => {
        try {
          return await Promise.race([readPromise, timeoutPromise]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      })();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (total >= maxBytes) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

// Handle POST /api/v1/webhooks/test - Test a webhook by sending a sample payload
async function handleTestWebhook(req: Request, _supabase: unknown, userId: string, body: Record<string, unknown>) {
  const corsHeaders = restrictedCorsHeaders(req);
  console.log('Testing webhook for user:', userId);

  const { webhook_url } = body;

  if (!webhook_url || typeof webhook_url !== 'string') {
    return createPostError(corsHeaders, 400, 'INVALID_WEBHOOK_URL', 'webhook_url is required');
  }

  const validationError = validateWebhookTarget(webhook_url);
  if (validationError) {
    return createPostError(corsHeaders, 400, 'INVALID_WEBHOOK_URL', validationError);
  }

  // Synthetic test payload with zero real account or owner IDs
  const testPayload = {
    event: 'test',
    timestamp: new Date().toISOString(),
    data: {
      message: 'This is a test webhook from Postora',
      post: {
        id: 'test-post-id',
        caption: 'Test post caption',
        platforms: ['facebook', 'instagram'],
        status: 'completed'
      }
    }
  };

  try {
    const deadline = Date.now() + WEBHOOK_TEST_TIMEOUT_MS;
    const response = await postWebhook(
      webhook_url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Postora-Event': 'test',
          'X-Postora-Signature': 'test-signature'
        },
        body: JSON.stringify(testPayload)
      },
      fetch,
      {
        timeoutMs: WEBHOOK_TEST_TIMEOUT_MS,
        resolveDns: defaultResolveDns,
      },
    );

    const responseText = await readCappedText(response, WEBHOOK_TEST_MAX_RESPONSE_BYTES, deadline);
    const delivered = response.ok;

    return new Response(
      JSON.stringify({
        success: true,
        delivered,
        status: response.status,
        error_code: delivered ? null : 'WEBHOOK_HTTP_ERROR',
        webhook_response: {
          status: response.status,
          status_text: response.statusText,
          body: responseText.substring(0, 500)
        },
        payload_sent: testPayload
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('Error testing webhook:', error);
    const message = error instanceof Error ? error.message : String(error);
    const errorCode = message === WEBHOOK_REDIRECT_BLOCKED
      ? 'WEBHOOK_REDIRECT_BLOCKED'
      : message === WEBHOOK_REDIRECT_LIMIT
      ? 'WEBHOOK_REDIRECT_LIMIT'
      : message === WEBHOOK_DNS_UNAVAILABLE
      ? 'WEBHOOK_DNS_UNAVAILABLE'
      : error instanceof DOMException && error.name === 'TimeoutError'
      ? 'WEBHOOK_TIMEOUT'
      : message.includes('public HTTPS URL')
      ? 'INVALID_WEBHOOK_URL'
      : 'WEBHOOK_DELIVERY_FAILED';

    return new Response(
      JSON.stringify({
        success: false,
        delivered: false,
        status: null,
        error_code: errorCode,
        error: 'Failed to reach webhook URL. Please verify the URL is correct and accessible.'
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
}

// Maps a `platform_posts` row to the public per-platform result shape. Shared by
// GET /api/v1/post/:id and the create_post response so both report the same
// fields for the same row.
function toPlatformResult(pp: any) {
  return {
    platform: pp.platform,
    status: pp.status,
    post_id: pp.platform_post_id,
    post_url: pp.platform_post_url,
    error_message: pp.error_message,
    error_code: classifyRowErrorCode(pp.error_message),
    posted_at: pp.posted_at,
    social_account_id: pp.social_account_id,
    ...(pp.platform === "instagram" && pp.response_data?.ig_post_subtype === "story" && pp.response_data?.story_job_id ? {
      story_result_id: pp.id,
      publication_type: "story",
      story_state: ["queued", "creating", "processing", "publishing", "published", "failed", "uncertain"].includes(pp.response_data.story_state) ? pp.response_data.story_state : "unknown",
      story_retryable: pp.response_data.story_retryable === true,
    } : {}),
    // Only the warnings and the sanitized YouTube evidence are exposed — the
    // rest of response_data (tokens, URLs with credentials, provider bodies)
    // stays internal. The allowlist below is the only path to those fields.
    warnings: Array.isArray(pp.response_data?.warnings) ? pp.response_data.warnings : [],
    warning_codes: classifyPlatformPostWarningCodes(pp.response_data?.warnings),
    ...(youtubeEvidenceOf(pp.response_data, pp.platform)
      ? { youtube_publish_evidence: youtubeEvidenceOf(pp.response_data, pp.platform) }
      : {}),
  };
}

// Handle GET /api/v1/post/:id - Get single post status with platform results
async function handleGetPostById(req: Request, supabase: any, userId: string, postId: string) {
  const corsHeaders = restrictedCorsHeaders(req);
  console.log('Fetching post by ID:', postId, 'for user:', userId);

  const { data: post, error } = await supabase
    .from('posts')
    .select(`
      id, caption, platforms, status, scheduled_at, posted_at, created_at, metadata, source,
      platform_posts (id, platform, status, platform_post_id, platform_post_url, error_message, posted_at, social_account_id, response_data)
    `)
    .eq('id', postId)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    console.error('Error fetching post:', error);
    return apiError(req, 'Failed to fetch post. Please try again.', 500, 'INTERNAL_ERROR');
  }

  if (!post) {
    return apiError(req, 'Post not found', 404, 'NOT_FOUND');
  }

  const sanitizedPost = sanitizePostForPublicRead(post);

  return new Response(
    JSON.stringify({
      success: true,
      post: {
        id: sanitizedPost.id,
        caption: sanitizedPost.caption,
        platforms: sanitizedPost.platforms,
        status: sanitizedPost.status,
        scheduled_at: sanitizedPost.scheduled_at,
        posted_at: sanitizedPost.posted_at,
        created_at: sanitizedPost.created_at,
        source: sanitizedPost.source,
        platform_results: (sanitizedPost.platform_posts || []).map(toPlatformResult)
      }
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  );
}

// Handle GET /api/v1/media/:id — Look up a media file by UUID (scoped to the
// authenticated API key's user). Used by the n8n node's "Media File ID" upload
// source to resolve and re-attach previously-uploaded media without re-uploading.
async function handleGetMediaById(req: Request, supabase: any, userId: string, mediaId: string) {
  const corsHeaders = restrictedCorsHeaders(req);

  // Malformed UUID → 400 (do this before any DB query)
  if (!isValidUuid(mediaId)) {
    return apiError(req, `'${mediaId}' is not a valid UUID.`, 400, 'INVALID_UUID');
  }

  const { data: media, error } = await supabase
    .from('media_files')
    .select('id, user_id, file_path, file_type, file_size, mime_type, storage_bucket, metadata, created_at')
    .eq('id', mediaId)
    .maybeSingle();

  if (error) {
    console.error('Error fetching media:', error);
    return apiError(req, 'Failed to fetch media. Please try again.', 500, 'INTERNAL_ERROR');
  }

  // No row OR row owned by a different user → single 404.
  // (We never reveal whether an ID exists vs. is just not-owned, to avoid enumeration.)
  if (!media || media.user_id !== userId) {
    return apiError(req, 'Media file not found or not owned by the authenticated user.', 404, 'MEDIA_NOT_FOUND');
  }

  return new Response(
    JSON.stringify({
      success: true,
      media: {
        id: media.id,
        file_path: media.file_path,
        file_type: media.file_type,
        file_size: media.file_size,
        mime_type: media.mime_type,
        storage_bucket: media.storage_bucket,
        metadata: media.metadata,
        created_at: media.created_at,
      },
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
  );
}

/**
 * Records why an account lookup was refused. The client keeps a single
 * non-enumerable 404 either way — a caller must not learn whether an id it does not
 * own exists — but the operator needs the two cases apart, because a cross-tenant
 * n8n credential and a stale id are different fixes and the response cannot say which.
 * Ids only: no tokens, no request body.
 */
/**
 * `social_accounts.id` is a uuid column, so a page id or a username makes Postgres
 * raise 22P02, which surfaces as a 500 and reads as a server fault. Reject it up
 * front as the client error it is, and name what the field actually wants.
 */
function invalidAccountIdError(req: Request, accountId: string) {
  return apiError(
    req,
    `social_account_id must be a Postora account UUID (from the trigger payload or GET /api/v1/accounts), not '${accountId}'.`,
    400,
    'INVALID_ACCOUNT_ID',
  );
}

function logAccountAccessDenied(scope: string, accountId: string, callerId: string, ownerId: string | null) {
  if (ownerId === null) {
    console.warn(`[n8n-api] ${scope}: no social account ${accountId} exists (caller ${callerId})`);
    return;
  }
  console.warn(`[n8n-api] ${scope}: Tenancy mismatch: account owner ${ownerId} !== caller ${callerId} (account ${accountId})`);
}

async function handleMessageReply(req: Request, supabase: any, userId: string, body: any) {
  const accountId = typeof body?.social_account_id === 'string' ? body.social_account_id : '';
  // A blank recipient is a client error, not a failed send; the phone is used when the id is blank.
  const rawRecipientId = typeof body?.recipient_id === 'string' ? body.recipient_id.trim() : '';
  const rawRecipientPhone = typeof body?.recipient_phone === 'string' ? body.recipient_phone.trim() : '';
  const recipientId = rawRecipientId || rawRecipientPhone;
  const message = typeof body?.message === 'string' ? body.message : '';
  const messageType = body?.message_type || 'text';

  // A blank message is a client error, not something to deliver: the text is checked after trimming, so whitespace-only text is refused like a missing one.
  if (!accountId || !recipientId || !message.trim()) {
    await recordApiRefusal(supabase, { userId, route: 'messages/reply', code: 'INVALID_MESSAGE', status: 400, accountId });
    return apiError(req, 'social_account_id, recipient_id, and message are required', 400, 'INVALID_MESSAGE');
  }
  if (!['text', 'media'].includes(messageType)) {
    await recordApiRefusal(supabase, { userId, route: 'messages/reply', code: 'INVALID_MESSAGE_TYPE', status: 400, accountId });
    return apiError(req, 'Only text and media messages are supported', 400, 'INVALID_MESSAGE_TYPE');
  }
  // A blank media_url is a client error, not a failed send: refusing it here
  // answers 400 INVALID_MEDIA and leaves a refusal row, instead of letting
  // sendMessage throw and the caller see a retryable 502 MESSAGE_SEND_FAILED.
  if (messageType === 'media' && (typeof body?.media_url !== 'string' || body.media_url.trim() === '')) {
    await recordApiRefusal(supabase, { userId, route: 'messages/reply', code: 'INVALID_MEDIA', status: 400, accountId });
    return apiError(req, 'media_url is required for media messages', 400, 'INVALID_MEDIA');
  }
  if (messageType === 'media' && body?.media_type !== undefined && !EVOLUTION_MEDIA_TYPES.includes(body.media_type)) {
    await recordApiRefusal(supabase, { userId, route: 'messages/reply', code: 'INVALID_MEDIA_TYPE', status: 400, accountId });
    return apiError(req, `media_type must be one of ${EVOLUTION_MEDIA_TYPES.join(', ')}`, 400, 'INVALID_MEDIA_TYPE');
  }

  if (!isValidUuid(accountId)) {
    // The id the caller sent is not a uuid, so it is not written down: only a
    // real account uuid is written down.
    await recordApiRefusal(supabase, { userId, route: 'messages/reply', code: 'INVALID_ACCOUNT_ID', status: 400 });
    return invalidAccountIdError(req, accountId);
  }

  const { data: account, error } = await supabase
    .from('social_accounts')
    .select('id, user_id, workspace_id, platform, platform_user_id, platform_username, ig_auth_type, account_metadata, access_token, connection_mode')
    .eq('id', accountId)
    .maybeSingle();
  if (error) return apiError(req, 'Failed to fetch social account', 500, 'INTERNAL_ERROR');
  if (!account || account.user_id !== userId) {
    logAccountAccessDenied('messages/reply', accountId, userId, account?.user_id ?? null);
    await recordApiRefusal(supabase, { userId, route: 'messages/reply', code: 'ACCOUNT_NOT_FOUND', status: 404, accountId });
    return apiError(req, 'Social account not found or not owned by the authenticated user.', 404, 'ACCOUNT_NOT_FOUND');
  }

  const platform = body?.platform || account.platform;
  if (!['whatsapp', 'instagram', 'facebook'].includes(platform) || platform !== account.platform) {
    await recordApiRefusal(supabase, { userId, route: 'messages/reply', code: 'INVALID_PLATFORM', status: 400, accountId });
    return apiError(req, 'platform does not match the selected social account', 400, 'INVALID_PLATFORM');
  }

  if (account.platform === 'whatsapp') {
    const refusal = await n8nWhatsAppSendRefusal(supabase, {
      ownerId: account.user_id,
      accountId: account.id,
      recipientId,
      route: 'messages/reply',
      now: new Date(),
    });
    if (refusal) {
      // The gate records this refusal itself (logSendRefused), so no second row is written here.
      return apiError(req, refusal.message, refusal.status, refusal.code);
    }
  }

  try {
    const result = await sendMessage(supabase, {
      account: account as MessageSendAccount,
      recipientId,
      conversationId: typeof body?.conversation_id === 'string' ? body.conversation_id : undefined,
      message,
      messageType,
      mediaUrl: body.media_url,
      mediaType: body.media_type,
    });
    return new Response(
      JSON.stringify({ success: true, message_id: result.messageId, account: describeMessagingAccount(account) }),
      { status: 200, headers: { ...restrictedCorsHeaders(req), 'Content-Type': 'application/json' } },
    );
  } catch (sendError) {
    console.error('Message reply failed:', sendError);
    // The upstream reason (token revoked, instance offline, bad recipient) is what the
    // workflow author needs to act on; a bare 502 hid it in the function log.
    const upstream = sendError instanceof Error ? sendError.message : String(sendError);
    const detail = containsSensitiveInfo(upstream) ? 'the messaging provider rejected the request' : upstream;
    return apiError(req, `Failed to send message: ${detail}`, 502, 'MESSAGE_SEND_FAILED');
  }
}

async function loadOwnedCommentAccount(req: Request, supabase: any, userId: string, body: any) {
  const accountId = typeof body?.social_account_id === 'string' ? body.social_account_id : '';
  const commentId = typeof body?.comment_id === 'string' ? body.comment_id.trim() : '';
  if (!accountId || !commentId) {
    return { error: apiError(req, 'social_account_id and comment_id are required', 400, 'INVALID_COMMENT_REQUEST') };
  }
  if (!isValidUuid(accountId)) return { error: invalidAccountIdError(req, accountId) };
  const { data: account, error } = await supabase
    .from('social_accounts')
    .select('id, user_id, platform, platform_user_id, platform_username, ig_auth_type, account_metadata, access_token')
    .eq('id', accountId)
    .maybeSingle();
  if (error) return { error: apiError(req, 'Failed to fetch social account', 500, 'INTERNAL_ERROR') };
  if (!account || account.user_id !== userId) {
    logAccountAccessDenied('comments', accountId, userId, account?.user_id ?? null);
    return { error: apiError(req, 'Social account not found or not owned by the authenticated user.', 404, 'ACCOUNT_NOT_FOUND') };
  }
  if (!['facebook', 'instagram', 'threads'].includes(account.platform)) {
    return { error: apiError(req, 'Comments are supported for Facebook, Instagram and Threads accounts', 400, 'INVALID_PLATFORM') };
  }
  if (typeof body?.platform === 'string' && body.platform && body.platform !== account.platform) {
    return { error: apiError(req, 'platform does not match the selected social account', 400, 'INVALID_PLATFORM') };
  }
  return { account, commentId };
}

function commentActionResponse(req: Request, result: CommentActionResult): Response {
  if (!result.success) {
    const detail = result.error && containsSensitiveInfo(result.error) ? 'the platform rejected the request' : result.error;
    // A platform rejection is 422, not 502. It is not a gateway failure -- the request reached
    // the platform and came back with a reason the caller can act on (a deleted comment, a
    // missing permission). Sending 502 also meant Cloudflare replaced the body with its own
    // "origin_bad_gateway" page, so that reason never reached the caller and the failure was
    // indistinguishable from the origin being down. 504 stays for a genuinely unreachable
    // upstream, where there is no platform message to lose.
    const status = result.upstreamUnavailable ? 504 : 422;
    const code = result.upstreamUnavailable ? 'PLATFORM_UNREACHABLE' : 'COMMENT_ACTION_FAILED';
    return apiError(req, `Comment action failed: ${detail}`, status, code);
  }
  return new Response(
    JSON.stringify({ success: true, platform_comment_id: result.platform_comment_id }),
    { status: 200, headers: { ...restrictedCorsHeaders(req), 'Content-Type': 'application/json' } },
  );
}

async function handleCommentReply(req: Request, supabase: any, userId: string, body: any) {
  const loaded = await loadOwnedCommentAccount(req, supabase, userId, body);
  if (loaded.error) return loaded.error;
  const message = typeof body?.message === 'string' ? body.message.trim() : '';
  if (!message) return apiError(req, 'message is required', 400, 'INVALID_COMMENT_REQUEST');
  return commentActionResponse(req, await replyToComment(loaded.account, loaded.commentId, message));
}

async function handleCommentHide(req: Request, supabase: any, userId: string, body: any) {
  const loaded = await loadOwnedCommentAccount(req, supabase, userId, body);
  if (loaded.error) return loaded.error;
  const hide = body?.hide === undefined ? true : body.hide === true || body.hide === 'true';
  return commentActionResponse(req, await hideComment(loaded.account, loaded.commentId, hide));
}

async function handleCommentDelete(req: Request, supabase: any, userId: string, body: any) {
  const loaded = await loadOwnedCommentAccount(req, supabase, userId, body);
  if (loaded.error) return loaded.error;
  if (loaded.account.platform === 'threads') {
    return apiError(req, 'Threads replies cannot be deleted through the API; use hide instead.', 400, 'UNSUPPORTED_PLATFORM');
  }
  return commentActionResponse(req, await deleteComment(loaded.account, loaded.commentId));
}

// Standardized API error helper
function apiError(req: Request, message: string, status: number, code?: string, details?: any): Response {
  const corsHeaders = restrictedCorsHeaders(req);
  return new Response(
    JSON.stringify({
      success: false,
      error: {
        code: code || 'ERROR',
        message,
        ...(details ? { details } : {})
      }
    }),
    { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  );
}

// Add rate limit headers to any response. Takes the already-resolved config and
// performs no lookup of its own: if it looked the endpoint up again it would
// advertise the fallback number while checkRateLimit enforces the resolved one,
// and a smoke test could not catch it because the seeds equal the fallbacks.
// Unmetered endpoints report the resolved value as both limit and remaining
// (checkRateLimit sets remaining = config.requests on that path), so clients
// see a well-formed, non-throttling response rather than missing headers.
export function withRateLimitHeaders(response: Response, rateLimit: { remaining: number; resetAt: Date }, config: ResolvedRateLimit): Response {
  const headers = new Headers(response.headers);
  headers.set('X-RateLimit-Limit', config.requests.toString());
  headers.set('X-RateLimit-Remaining', rateLimit.remaining.toString());
  headers.set('X-RateLimit-Reset', rateLimit.resetAt.toISOString());
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// A body that is not valid JSON is the caller's mistake, so it answers with the
// same typed code every other client error uses — but the request was metered
// like any other, so the response still carries the rate-limit headers.
export function invalidRequestBodyResponse(req: Request, rateLimit: { remaining: number; resetAt: Date }, config: ResolvedRateLimit): Response {
  return withRateLimitHeaders(
    apiError(req, INVALID_JSON_MESSAGE, 400, 'INVALID_REQUEST'),
    rateLimit,
    config,
  );
}

// The router is a named, exported function so the Deno test suite
// (rateLimitEnforcement.test.ts) can import this module without binding a
// port and assert on the live handler source. `import.meta.main` is true
// whenever this file is executed as the entrypoint — which is how the edge
// runtime runs it — so the server still binds in every deployed environment.
export async function handleRequest(req: Request): Promise<Response> {
  const corsHeaders = restrictedCorsHeaders(req);
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  // The rate-limit result is hoisted above the try because the catch below
  // needs it: a body that fails to parse is still a metered request, so its
  // 400 carries the same headers every other response does. The refusal row
  // is written from the catch too, through a recorder hoisted the same way.
  let rateLimit: Awaited<ReturnType<typeof checkRateLimit>> | undefined;
  let rateLimitConfig: ResolvedRateLimit | undefined;
  let recordInvalidBody: (() => Promise<boolean>) | undefined;

  try {
    const url = new URL(req.url);
    // Remove /n8n-api prefix from the path
    let path = url.pathname.replace('/n8n-api', '');

    // Normalize path: support both /api/v1/post and /v1/post patterns
    // If path starts with /v1/ but not /api/v1/, add the /api prefix
    if (path.startsWith('/v1/') && !path.startsWith('/api/v1/')) {
      path = '/api' + path;
      console.log(`Path normalized: /v1/* -> ${path}`);
    }

    console.log(`n8n API request: ${req.method} ${path}`);

    // Create Supabase client with service role for API key validation
    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    );

    // Get API key from header - support both x-api-key and Authorization header
    let apiKey = req.headers.get('x-api-key');

    // If x-api-key not found, try Authorization header
    if (!apiKey) {
      const authHeader = req.headers.get('authorization');
      if (authHeader) {
        // Support formats: "Apikey xxx", "Bearer xxx", or just "xxx"
        if (authHeader.toLowerCase().startsWith('apikey ')) {
          apiKey = authHeader.substring(7).trim();
        } else if (authHeader.toLowerCase().startsWith('bearer ')) {
          apiKey = authHeader.substring(7).trim();
        } else {
          // Assume it's just the raw API key
          apiKey = authHeader.trim();
        }
      }
    }

    console.log('API key source:', apiKey ? 'found' : 'not found');

    // Authenticate
    const authResult = await authenticateApiKey(supabaseAdmin, apiKey);

    if (!authResult) {
      return apiError(req, 'Invalid or missing API key', 401, 'UNAUTHORIZED');
    }

    const userId = authResult.userId;
    const userPreferredTimezone = authResult.preferredTimezone;

    // Check rate limit. One canonical key per budget: aliases and
    // parameterized routes (/api/v1/webhooks/<id>, GET /api/v1/post/<id>, ...)
    // share their family's budget rather than falling to `default`. The
    // resolved config is computed once and drives both the counter and the
    // X-RateLimit-* headers.
    const ipAddress = clientIpFromHeaders(req.headers);
    const rateLimitKey = rateLimitKeyForPath(path, req.method);
    rateLimitConfig = await resolveRateLimit(rateLimitKey, {
      fetchUserOverride: (endpointKey) => fetchUserOverride(supabaseAdmin, userId, endpointKey),
      fetchPlanSlug: () => fetchPlanSlug(supabaseAdmin, userId),
      fetchTierLimit: (planSlug, endpointKey) => fetchTierLimit(supabaseAdmin, planSlug, endpointKey),
      fetchGlobalSetting: (endpointKey) => fetchGlobalSetting(supabaseAdmin, endpointKey),
    });
    rateLimit = await checkRateLimit(supabaseAdmin, userId, rateLimitKey, req.method, ipAddress, rateLimitConfig);
    recordInvalidBody = () => recordApiRefusal(supabaseAdmin, { userId, route: rateLimitKey, code: 'INVALID_REQUEST', status: 400 });

    if (rateLimit.failClosed) {
      return apiError(req,
        'Rate limit check is temporarily unavailable. Please retry shortly.',
        503,
        'RATE_LIMIT_UNAVAILABLE',
        { retry_after: 10 });
    }

    if (!rateLimit.allowed) {
      console.log('Rate limit exceeded for user:', userId, 'on endpoint:', path);
      // The limiter answers before any route can record the refusal, so it is recorded here, throttled.
      await recordRateLimitRefusal(supabaseAdmin, { userId, route: rateLimitKey });
      // The throttled client is the one that most needs these headers — it has to
      // know when to retry — so the 429 carries them too, not just the responses
      // that reach a route handler.
      return withRateLimitHeaders(
        apiError(req,
          `Too many requests. Please try again after ${rateLimit.resetAt.toISOString()}`,
          429,
          'RATE_LIMIT_EXCEEDED',
          { retry_after: Math.ceil((rateLimit.resetAt.getTime() - Date.now()) / 1000) }
        ),
        rateLimit,
        rateLimitConfig,
      );
    }

    const FORM_COMMA_ARRAY_KEYS = new Set([
      'platforms',
      'media_file_ids',
      'account_ids',
      'youtube_tags',
      'youtube_allowed_countries',
      'youtube_blocked_countries',
      'twitter_tagged_user_ids',
      'twitter_exclude_reply_user_ids',
      'twitter_poll_options',
      'linkedin_destination_ids',
      'facebook_media_type',
    ]);
    const FORM_BOOLEAN_KEYS = new Set([
      'instagram_share_to_story',
      'instagram_share_to_feed',
      'instagram_disable_comments',
      'instagram_hide_like_counts',
      'facebook_share_to_story',
      'reddit_spoiler',
      'reddit_nsfw',
      'reddit_send_replies',
      'tiktok_allow_comments',
      'tiktok_allow_comment',
      'tiktok_disable_comment',
      'tiktok_allow_duet',
      'tiktok_disable_duet',
      'tiktok_allow_stitch',
      'tiktok_disable_stitch',
      'tiktok_disclose_content',
      'tiktok_disclosure_content',
      'tiktok_your_brand',
      'tiktok_brand_organic_toggle',
      'tiktok_brand_content',
      'tiktok_branded_content',
      'tiktok_brand_content_toggle',
      'tiktok_ai_generated',
      'youtube_allow_embedding',
      'youtube_embeddable',
      'youtube_public_stats_viewable',
      'youtube_has_paid_product_placement',
      'youtube_notify_subscribers',
      'bluesky_adult_content',
      'threads_cross_share_to_ig',
      'threads_cross_share_to_ig_dark_mode',
      'twitter_for_super_followers_only',
      'twitter_share_with_followers',
      'twitter_nullcast',
      'twitter_thread_mode',
      'twitter_post_as_long_tweet',
      'twitter_poll_enabled',
    ]);
    const FORM_NUMBER_KEYS = new Set([
      'instagram_cover_thumbnail_offset',
      'twitter_poll_duration',
    ]);

    function assignFormField(body: Record<string, unknown>, key: string, value: string): void {
      if (key === 'instagram_collaborators' || key === 'instagram_user_tags') {
        body[key] = parseFormArray(value);
      } else if (FORM_COMMA_ARRAY_KEYS.has(key)) {
        try {
          body[key] = JSON.parse(value);
        } catch {
          body[key] = value.split(',').map((s) => s.trim()).filter(Boolean);
        }
      } else if (YOUTUBE_DECLARATION_FORM_KEYS.has(key)) {
        body[key] = parseExplicitDeclaration(value);
      } else if (FORM_BOOLEAN_KEYS.has(key)) {
        body[key] = parseFormBoolean(value, key);
      } else if (FORM_NUMBER_KEYS.has(key)) {
        const trimmed = value.trim();
        const parsed = Number(trimmed);
        body[key] = trimmed !== '' && Number.isFinite(parsed) ? parsed : value;
      } else {
        body[key] = value;
      }
    }

    // Helper to parse body as JSON, form-urlencoded, or multipart form-data
    async function parseRequestBody(request: Request): Promise<any> {
      const contentType = request.headers.get('content-type') || '';

      if (contentType.includes('application/json')) {
        return await readJsonBody(request);
      } else if (contentType.includes('application/x-www-form-urlencoded')) {
        const text = await request.text();
        const params = new URLSearchParams(text);
        const body: Record<string, unknown> = {};
        for (const [key, value] of params.entries()) {
          assignFormField(body, key, value);
        }
        return body;
      } else if (contentType.includes('multipart/form-data')) {
        const formData = await request.formData();
        const body: Record<string, unknown> = {};
        for (const [key, value] of formData.entries()) {
          if (typeof value === 'string') {
            assignFormField(body, key, value);
          } else {
            body[key] = value;
          }
        }
        return body;
      } else {
        // No recognised content-type: read the body once and decide from the
        // text. A failed JSON read consumes the body, so trying JSON first and
        // then form-urlencoded threw "body already used" for every form body.
        const text = await request.text();
        if (looksLikeJson(text)) {
          return parseJsonText(text);
        }

        const params = new URLSearchParams(text);
        const body: Record<string, unknown> = {};
        for (const [key, value] of params.entries()) {
          assignFormField(body, key, value);
        }
        return body;
      }
    }

    // Route handling — wrap all responses with rate limit headers
    let response: Response;

    // Only the service-proxy routes below build these.
    const serviceProxyDeps = (): ServiceProxyDeps => ({
      // Narrow structural type: the full generated client makes tsc recurse past its depth limit (TS2589).
      loadAccount: supabaseAccountLoader(supabaseAdmin as unknown as AccountQueryClient),
      invoke: createFunctionInvoker(
        `${Deno.env.get('SUPABASE_URL') ?? ''}/functions/v1`,
        Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      ),
      rpc: async (name, args) => {
        const { data, error } = await supabaseAdmin.rpc(name, args).abortSignal(AbortSignal.timeout(15_000));
        return { data, error };
      },
      storeImage: (ownerId, dataUrl) => uploadFileFromBase64(supabaseAdmin, ownerId, dataUrl, 'ai-image'),
      mediaQuotaBlocked: (ownerId) => mediaQuotaPreflight(supabaseAdmin as unknown as QuotaRpc, ownerId),
    });

    if (path === '/api/v1/post' && req.method === 'POST') {
      const body = await parseRequestBody(req);
      console.log('Parsed request body fields:', Object.keys(body || {}));
      response = await handleCreatePost(req, supabaseAdmin, userId, body, userPreferredTimezone);
    } else if ((path === '/api/v1/upload-media' || path === '/api/v1/media/upload') && req.method === 'POST') {
      response = await handleUploadMedia(supabaseAdmin, userId, req);
    } else if (path === '/api/v1/accounts' && req.method === 'GET') {
      response = await handleGetAccounts(req, supabaseAdmin, userId, url);
    } else if (path === '/api/v1/posts' && req.method === 'GET') {
      response = await handleGetPosts(req, supabaseAdmin, userId, url);
    } else if (path.match(/^\/api\/v1\/post\/[^/]+$/) && req.method === 'GET') {
      const postId = path.replace('/api/v1/post/', '');
      response = await handleGetPostById(req, supabaseAdmin, userId, postId);
    } else if (path === '/api/v1/webhooks' && req.method === 'POST') {
      const body = await readJsonBody(req);
      response = await handleRegisterWebhook(req, supabaseAdmin, userId, body);
    } else if (path === '/api/v1/webhooks' && req.method === 'GET') {
      response = await handleGetWebhooks(req, supabaseAdmin, userId);
    } else if (path === '/api/v1/webhooks/test' && req.method === 'POST') {
      const body = await readJsonBody(req);
      response = await handleTestWebhook(req, supabaseAdmin, userId, body);
    } else if (path.startsWith('/api/v1/webhooks/') && req.method === 'DELETE') {
      const webhookId = path.replace('/api/v1/webhooks/', '');
      response = await handleDeleteWebhook(req, supabaseAdmin, userId, webhookId);
    } else if (path === '/api/v1/media' && req.method === 'GET') {
      response = await handleListMedia(req, asReadSupabase(supabaseAdmin), userId, url);
    } else if (path.match(/^\/api\/v1\/media\/[^/]+$/) && req.method === 'GET') {
      const mediaId = path.replace('/api/v1/media/', '');
      response = await handleGetMediaById(req, supabaseAdmin, userId, mediaId);
    } else if (path === '/api/v1/pinterest/boards' && req.method === 'GET') {
      response = await handleListPinterestBoards(req, asReadSupabase(supabaseAdmin), userId, url);
    } else if (path === '/api/v1/tiktok/creator-info' && req.method === 'GET') {
      response = await handleGetTikTokCreatorInfo(req, asReadSupabase(supabaseAdmin), userId, url);
    } else if (path === '/api/v1/profiles' && req.method === 'GET') {
      response = await handleListBrandProfiles(req, asReadSupabase(supabaseAdmin), userId, url);
    } else if (path === '/api/v1/templates' && req.method === 'GET') {
      response = await handleListPostTemplates(req, asReadSupabase(supabaseAdmin), userId, url);
    } else if (path === '/api/v1/automation/agent' && req.method === 'GET') {
      response = await handleGetAgentConfig(req, asReadSupabase(supabaseAdmin), userId, url);
    } else if (path === '/api/v1/automation/tools' && req.method === 'GET') {
      response = await handleListAgentTools(req, asReadSupabase(supabaseAdmin), userId, url);
    } else if (path === '/api/v1/automation/conversation-modes' && req.method === 'GET') {
      response = await handleListConversationModes(req, asReadSupabase(supabaseAdmin), userId, url);
    } else if (path === '/api/v1/automation/auto-replies' && req.method === 'GET') {
      response = await handleListAutoReplyRules(req, asReadSupabase(supabaseAdmin), userId, url);
    } else if (path === '/api/v1/automation/handlers' && req.method === 'GET') {
      response = await handleGetAutomationHandlers(req, asReadSupabase(supabaseAdmin), userId, url);
    } else if (path === '/api/v1/automation/knowledge-sources' && req.method === 'GET') {
      response = await handleListKnowledgeSources(req, asReadSupabase(supabaseAdmin), userId, url);
    } else if (path === '/api/v1/whatsapp/templates' && req.method === 'GET') {
      response = await handleListWhatsAppTemplates(req, asReadSupabase(supabaseAdmin), userId, url);
    } else if (path === '/api/v1/whatsapp/analytics' && req.method === 'GET') {
      response = await handleGetWhatsAppAnalytics(req, asReadSupabase(supabaseAdmin), userId, url);
    } else if (path === '/api/v1/whatsapp/catalog' && req.method === 'GET') {
      response = await handleGetWhatsAppCatalog(req, asReadSupabase(supabaseAdmin), userId, url);
    } else if (path === '/api/v1/messages/reply' && req.method === 'POST') {
      const body = await parseRequestBody(req);
      response = await handleMessageReply(req, supabaseAdmin, userId, body);
    } else if (path === '/api/v1/comments/reply' && req.method === 'POST') {
      response = await handleCommentReply(req, supabaseAdmin, userId, await parseRequestBody(req));
    } else if (path === '/api/v1/comments/hide' && req.method === 'POST') {
      response = await handleCommentHide(req, supabaseAdmin, userId, await parseRequestBody(req));
    } else if (path === '/api/v1/comments/delete' && req.method === 'POST') {
      response = await handleCommentDelete(req, supabaseAdmin, userId, await parseRequestBody(req));
    } else if (path === '/api/v1/posts/cancel' && req.method === 'POST') {
      response = await handleCancelScheduledPost(req, supabaseAdmin, userId, () => parseRequestBody(req));
    } else if (path === '/api/v1/posts/reschedule' && req.method === 'POST') {
      response = await handleReschedulePost(req, supabaseAdmin, userId, () => parseRequestBody(req));
    } else if (path === '/api/v1/posts/retry' && req.method === 'POST') {
      response = await handleRetryFailedPost(req, supabaseAdmin, userId, () => parseRequestBody(req));
    } else if (path === '/api/v1/posts/delete' && req.method === 'POST') {
      response = await handleDeletePost(req, supabaseAdmin, userId, () => parseRequestBody(req));
    } else if (path === '/api/v1/accounts/health/all' && req.method === 'GET') {
      response = await handleCheckAllAccountsHealth(req, asReadSupabase(supabaseAdmin), userId, url);
    } else if (path === '/api/v1/accounts/health' && req.method === 'GET') {
      response = await handleCheckAccountHealth(req, supabaseAdmin, userId, url);
    } else if (path === '/api/v1/best-times' && req.method === 'POST') {
      response = await handleSuggestBestTimes(req, supabaseAdmin, userId, () => parseRequestBody(req), userPreferredTimezone);
    } else if (path === '/api/v1/comments' && req.method === 'GET') {
      response = toProxyResponse(await handleListComments(serviceProxyDeps(), userId, url.searchParams), corsHeaders);
    } else if (path === '/api/v1/messages' && req.method === 'GET') {
      response = toProxyResponse(await handleListMessages(serviceProxyDeps(), userId, url.searchParams), corsHeaders);
    } else if (path === '/api/v1/analytics' && req.method === 'GET') {
      response = toProxyResponse(await handleGetPostAnalytics(serviceProxyDeps(), userId, url.searchParams), corsHeaders);
    } else if (path === '/api/v1/analytics/account' && req.method === 'GET') {
      response = toProxyResponse(await handleGetAccountAnalytics(serviceProxyDeps(), userId, url.searchParams), corsHeaders);
    } else if (path === '/api/v1/analytics/sync' && req.method === 'POST') {
      response = toProxyResponse(await handleTriggerAnalyticsSync(serviceProxyDeps(), userId, await parseRequestBody(req)), corsHeaders);
    } else if (path === '/api/v1/analytics/competitors' && req.method === 'GET') {
      response = toProxyResponse(await handleListCompetitors(serviceProxyDeps(), userId, Object.fromEntries([...url.searchParams].map(([key, value]) => [key, ["limit", "period_days"].includes(key) ? Number(value) : value]))), corsHeaders);
    } else if (path === '/api/v1/analytics/competitors' && req.method === 'POST') {
      response = toProxyResponse(await handleTrackCompetitor(serviceProxyDeps(), userId, await parseRequestBody(req)), corsHeaders);
    } else if (path === '/api/v1/analytics/competitors/untrack' && req.method === 'POST') {
      response = toProxyResponse(await handleUntrackCompetitor(serviceProxyDeps(), userId, await parseRequestBody(req)), corsHeaders);
    } else if (path === '/api/v1/analytics/competitors/report' && req.method === 'GET') {
      response = toProxyResponse(await handleGetCompetitorReport(serviceProxyDeps(), userId, Object.fromEntries([...url.searchParams].map(([key, value]) => [key, ["limit", "period_days"].includes(key) ? Number(value) : value]))), corsHeaders);
    } else if (path === '/api/v1/analytics/brand' && req.method === 'POST') {
      response = toProxyResponse(await handleAnalyzeBrand(serviceProxyDeps(), userId, await parseRequestBody(req)), corsHeaders);
    } else if (path === '/api/v1/ai/caption' && req.method === 'POST') {
      response = toProxyResponse(await handleGenerateCaption(serviceProxyDeps(), userId, await parseRequestBody(req)), corsHeaders);
    } else if (path === '/api/v1/ai/hashtags' && req.method === 'POST') {
      response = toProxyResponse(await handleGenerateHashtags(serviceProxyDeps(), userId, await parseRequestBody(req)), corsHeaders);
    } else if (path === '/api/v1/ai/image' && req.method === 'POST') {
      response = toProxyResponse(await handleGenerateImage(serviceProxyDeps(), userId, await parseRequestBody(req)), corsHeaders);
    } else {
      // 404 for unknown routes
      response = apiError(req, 'Not Found', 404, 'NOT_FOUND', {
        available_endpoints: [
          'POST /api/v1/post',
          'GET /api/v1/post/:id',
          'POST /api/v1/upload-media',
          'GET /api/v1/media',
          'GET /api/v1/media/:id',
          'GET /api/v1/accounts',
          'GET /api/v1/pinterest/boards',
          'GET /api/v1/tiktok/creator-info',
          'GET /api/v1/profiles',
          'GET /api/v1/templates',
          'GET /api/v1/automation/agent',
          'GET /api/v1/automation/tools',
          'GET /api/v1/automation/conversation-modes',
          'GET /api/v1/automation/auto-replies',
          'GET /api/v1/automation/handlers',
          'GET /api/v1/automation/knowledge-sources',
          'GET /api/v1/whatsapp/templates',
          'GET /api/v1/whatsapp/analytics',
          'GET /api/v1/whatsapp/catalog',
          'GET /api/v1/posts',
          'POST /api/v1/webhooks',
          'GET /api/v1/webhooks',
          'DELETE /api/v1/webhooks/:id',
          'POST /api/v1/webhooks/test',
          'POST /api/v1/messages/reply',
          'POST /api/v1/comments/reply',
          'POST /api/v1/comments/hide',
          'POST /api/v1/comments/delete',
          'POST /api/v1/posts/cancel',
          'POST /api/v1/posts/reschedule',
          'POST /api/v1/posts/retry',
          'POST /api/v1/posts/delete',
          'GET /api/v1/accounts/health',
          'GET /api/v1/accounts/health/all',
          'POST /api/v1/best-times',
          'GET /api/v1/comments',
          'GET /api/v1/messages',
          'GET /api/v1/analytics',
          'GET /api/v1/analytics/account',
          'POST /api/v1/analytics/sync',
          'GET /api/v1/analytics/competitors',
          'POST /api/v1/analytics/competitors',
          'POST /api/v1/analytics/competitors/untrack',
          'GET /api/v1/analytics/competitors/report',
          'POST /api/v1/analytics/brand',

          'POST /api/v1/ai/caption',
          'POST /api/v1/ai/hashtags',
          'POST /api/v1/ai/image'
        ]
      });
    }

    if (['/api/v1/analytics/account', '/api/v1/analytics/sync', '/api/v1/analytics/competitors',
      '/api/v1/analytics/competitors/untrack', '/api/v1/analytics/competitors/report', '/api/v1/analytics/brand'].includes(path) && response.status >= 400) {
      await recordApiRefusal(supabaseAdmin, { userId, route: path, code: 'ANALYTICS_REQUEST_REFUSED', status: response.status });
    }
    return withRateLimitHeaders(response, rateLimit, rateLimitConfig);

  } catch (error: unknown) {
    // A body that is not valid JSON is the caller's mistake, not a server
    // fault, so it answers 400 INVALID_REQUEST with the rate-limit headers
    // instead of the generic 500 below.
    if (error instanceof InvalidRequestBodyError && rateLimit && rateLimitConfig && recordInvalidBody) {
      await recordInvalidBody();
      return invalidRequestBodyResponse(req, rateLimit, rateLimitConfig);
    }
    console.error('n8n API error:', error);
    return getSafeErrorResponse(error, 'Internal server error. Please try again.');
  }
}

export { handleCreatePost, handleGetPostById, handleGetPosts, handleUploadMedia };

if (import.meta.main) {
  Deno.serve(handleRequest);
}
