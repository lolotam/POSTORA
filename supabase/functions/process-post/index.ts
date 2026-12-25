import { checkpointThreadsImage, publishThreadsContainer, threadsParentContainer, ThreadsCheckpointUnavailable, ThreadsCheckpointCanceled, type ThreadsImageCheckpoint } from "./threadsPublish.ts";
import { buildYoutubeUploadRequest, buildYoutubeUploadUrl } from "./youtubePublisher.ts";
import { hashRequest } from "../_shared/partnerApiIdempotency.ts";
import { sanitizeErrorMessage } from "../_shared/errorSanitizer.ts";
/**
 * ============================================================================
 * PROCESS-POST EDGE FUNCTION
 * ============================================================================
 * 
 * This function processes posts and publishes content to multiple social media
 * platforms. Provider-specific additions belong in imported adapters so this
 * legacy coordinator can continue shrinking.
 * 
 * TABLE OF CONTENTS
 * ═════════════════
 * 
 * SECTION 1: IMPORTS & CONFIGURATION .......................... Line ~45
 *   - Supabase client import
 *   - EdgeRuntime declaration
 *   - CORS headers
 *   - Environment variables
 * 
 * SECTION 2: TYPE DEFINITIONS ................................. Line ~75
 *   - PostData interface (with all platform metadata)
 *   - SocialAccount interface
 *   - MediaFile interface
 *   - PlatformResult type
 * 
 * SECTION 3: SHARED HELPER FUNCTIONS .......................... Line ~220
 *   3.1 Response Helpers
 *       - createJsonResponse()
 *       - createErrorResponse()
 *   3.2 Media Helpers
 *       - downloadMediaAsBlob()
 *       - downloadMediaAsArrayBuffer()
 *   3.3 Polling Helpers
 *       - pollWithRetry()
 *   3.4 Webhook Helpers
 *       - sendWebhookNotifications()
 *   3.5 Background Task Helpers
 *       - (the in-memory TikTok poller is gone: the durable attempt row,
 *         the recovery pass and the webhook settle it now)
 *
 * SECTION 4: MAIN REQUEST HANDLER ............................. Line ~450
 *   - CORS preflight handling
 *   - Post retrieval and validation
 *   - Media URL generation
 *   - Platform dispatch loop
 *   - Result aggregation and response
 * 
 * SECTION 5: PLATFORM HANDLERS (Alphabetical) ................. Line ~750
 *   5.1  Bluesky ............................................ Line ~760
 *        - postToBluesky()
 *        - parseBlueskyFacets()
 *   5.2  Facebook ........................................... Line ~950
 *        - postToFacebook()
 *        - postFacebookReel()
 *        - extractFacebookPostId()
 *   5.3  Instagram .......................................... Line ~1200
 *        - postToInstagram()
 *        - pollContainerStatus()
 *        - publishInstagramMedia()
 *   5.4  LinkedIn ........................................... Line ~1550
 *        - postToLinkedIn()
 *   5.5  Pinterest .......................................... Line ~1750
 *        - postToPinterest()
 *   5.6  Reddit ............................................. Line ~1950
 *        - postToReddit()
 *   5.7  Threads ............................................ Line ~2100
 *        - postToThreads()
 *   5.8  TikTok ............................................. Line ~2300
 *        - postToTikTok()
 *   5.9  Twitter/X .......................................... Line ~2750
 *        - postToTwitter()
 *        - splitIntoTweets()
 *        - addThreadNumbers()
 *   5.10 YouTube ............................................ Line ~3250
 *        - postToYouTube()
 * 
 * ============================================================================
 */

// ═══════════════════════════════════════════════════════════════════════════
// SECTION 1: IMPORTS & CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════

import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";

// Import shared utilities from _shared folder
// NOTE: These modules are now extracted to reduce file size and improve maintainability
// See: supabase/functions/_shared/platforms/ for reusable platform utilities
import type { PlatformMetadata as CanonicalPlatformMetadata } from "../_shared/platforms/metadata.ts";
import { resolvePlatformCaption } from "../_shared/platforms/caption.ts";
import { classifyMetaFailure } from "../_shared/metaErrors.ts";
import {
  CANDIDATE_LESS_RETRY_KEY,
  hasManagedNotificationRecovery,
  nextCandidateLessNotificationRetry,
  readCandidateLessNotificationRetry,
} from "../_shared/candidateLessNotification.ts";
import { graphId, type GraphResponse } from "./graphResponse.ts";
import {
  ALREADY_LIVE_MESSAGE,
  alreadyLiveCopiesMessage,
  candidateMedia,
  expectedMediaType,
  parseMediaList,
  isRetryRun,
  NOT_A_RETRY,
  type RecordedRow,
  recordedOnRetryRows,
  type RetryGuardDecision,
  type RetryState,
  retryGuardDecision,
  retryWindowStart,
} from "./instagramRetryGuard.ts";
import {
  matchPublishedMedia,
  type MediaSummary,
  publishContainer,
  resolveInstagramShareToFeed,
  PUBLISHED_LOOKBACK_MS,
  PUBLISHED_SEARCH_LIMIT,
} from "./instagramPublish.ts";
import { validateRequestBody, validationErrorResponse } from "../_shared/validate.ts";
import { defaultResolveDns, postWebhook, validateWebhookTarget } from "../_shared/webhookSecurity.ts";
import { getMissingMediaFileIds, orderPostMediaFiles } from "../_shared/post-media.ts";
import { mediaKind, publishesAsReel, resolveReelCoverUrl } from "../_shared/instagramReelCover.ts";
import {
  actionProcessingRefusalMessage,
  claimPostForActionProcessing,
  claimPostForProcessing,
  CLAIM_INVALID_EXPECTATION_MESSAGE,
  CLAIM_INVALID_SCHEDULE_MESSAGE,
  CLAIM_UNAVAILABLE_MESSAGE,
  isValidExpectationInstant,
  snapshotMatchesExpectation,
  type PostProcessingClaim,
  type PostProcessingClaimSnapshot,
} from "../_shared/postProcessingClaim.ts";
import { activeRetryRequest, snapshotRetryRequest } from "../_shared/publishRequest.ts";
import { resolvePublishTargets } from "../_shared/publishTargets.ts";
import {
  parsePostQuotaPayload,
  TIKTOK_DAILY_CAP_EXCEEDED,
} from "../_shared/postQuotaContract.ts";
import { mediaSendability } from "../_shared/partnerMediaStore.ts";
import { prepareIndependentStory } from "./independentStory.ts";
import { selectedLinkedInDestinationIds } from "../_shared/linkedinDestinations.ts";
import { fetchJsonWithDeadline, fetchTextWithDeadline, fetchWithTimeout } from "../_shared/request-timeout.ts";
import { composioClientFromEnv } from "../_shared/composioClient.ts";
import { publishYouTubeViaComposio } from "./youtubeComposio.ts";
import { assertNativeYoutubeDeclarations } from "../_shared/youtubePublishSafety.ts";
import {
  effectiveYoutubePrivacy,
  hasYoutubeScheduleRequest,
  YOUTUBE_STALE_SCHEDULE_WARNING_MESSAGE,
} from "../_shared/youtubePublishOptions.ts";
import {
  withYoutubePublishEvidence,
  youtubeEvidenceFromMetadata,
  type YoutubeEvidenceInput,
  type YoutubePublishEvidence,
} from "./youtubePublishEvidence.ts";
import {
  debitYouTubeWriteBudget,
  YOUTUBE_PLAYLIST_INSERT_UNIT_COST,
} from "../_shared/youtubeWriteBudget.ts";
import { checkCaptionUploadCounter } from "../_shared/youtubeWriteCounters.ts";
import { scrubSettledPostCaptionInDb } from "./youtubeCaptionSettlement.ts";
import { resolveYouTubeVideoTitle } from "../_shared/youtubeVideoTitle.ts";
import { resolveYoutubeThumbnail } from "./youtubeThumbnailIntake.ts";
import { prepareTikTokReviewPublish, requiredReviewSubmissionId } from "./tiktokReview.ts";
import {
  decideExistingAttempt,
  createAttemptReporter,
  publishAttemptOutcome,
  readExistingAttempts,
  recordPublishAttempt,
  resolveUnacknowledgedRegistration,
  recloseFanoutAfterRestore,
  reserveStatusQuery,
  settleAttemptOutcome,
  TikTokAttemptRefused,
  uploadTikTokChunks,
} from "./tiktokPublishAttempt.ts";
import { fetchPublishStatus, queryCreatorInfo } from "../_shared/tiktokContentPostingApi.ts";
import { validateTikTokCreatorCapabilities } from "../_shared/tiktokPublishOptions.ts";
import { CHECK_ONCE_DEADLINE, classifyContainerStatus, CONTAINER_STATUS_FIELDS, type ContainerState, containerFailureMessage, isTerminalContainerFailure, pollContainer, TerminalContainerFailureError, terminalContainerFailureReason } from "../_shared/metaContainerStatus.ts";
import {
  abandonReason,
  accountTiming,
  applyDeferredRowCasFilters,
  bufferAfterFinishedMs,
  casUpdatePendingResponseData,
  type CarouselCheckpointResult,
  checkpointDeferredContainer,
  type ContainerWait,
  ContainerStillProcessing,
  claimFollowUps,
  claimDeferredExecution,
  type Deferral,
  deferrableDeadline,
  type DeferredKind,
  deferralGiveUpMessage,
  ensureCarouselPublishLease,
  GIVE_UP_LEASE_MS,
  giveUpMessage,
  hasDeferredSettlementOwnership,
  hasUnresolvedThreadsPublish,
  interactiveWorkerStartMs,
  isPastGiveUp,
  mergeDeferredFields,
  newDeferral,
  threadsMediaType,
  withFollowUpsStarted,
  withTerminalErrorMessage,
  withUnresolvedThreadsPublish,
  workerPublishDeadline,
  NO_DEFERRAL,
  followUpTimeoutMs,
  ownContainerDeadline,
  rawUnrecordedStoryId,
  refuseOnSpentWorker,
  storyRecoveryExhausted,
  pollDeadline,
  readDeferral,
  readJsonObject,
  readOwnedDeferredRow,
  RECORD_RESERVE_MS,
  recordStillProcessing,
  settleResumedDeferredFailure,
  stripConfirmedStoryCarry,
  type PublishTiming,
  type ResumeContext,
  unfinishedError,
  WORKER_LIFETIME_MS,
} from "./deferredPublish.ts";
import { createCarouselChildren, threadsChildWait, waitForCarouselChildren } from "./carouselChildren.ts";
import {
  createMetaPublishReauthObserver,
  META_PUBLISH_REAUTH_REASON,
  type MetaPublishReauthWriter,
  type ObserveMetaReply,
} from "./metaPublishReauth.ts";
import { claimFinalNotification, claimThreadsImageNotification, confirmThreadsImageNotification } from "./finalNotification.ts";
import {
  probeResumableUploadStatus,
  runResumableVideoUpload,
  type ResumableUploadOutcome,
} from "./youtubeResumableUpload.ts";
import {
  createVideoByteSource,
  fetchApprovedMedia,
  readBoundedBytes,
} from "./youtubeVideoSource.ts";
import { publicSupabaseUrl } from "../_shared/publicSupabaseUrl.ts";
import { createOwnedVideoSource } from "./youtubeUploadSource.ts";
import {
  createSupabaseYoutubeUploadSessionStore,
  type YoutubeUploadRefusal,
} from "./youtubeUploadSession.ts";
import {
  approvedMediaHosts,
  isApprovedMediaUrl,
  redactProviderText,
  YOUTUBE_UPLOAD_REASON,
  youtubeCredentialRefusalReason,
  youtubeUploadPublicMessage,
  youtubeStorageReadUrl,
} from "./youtubeUploadPolicy.ts";
import {
  pendingDestinationResult,
  settleYoutubeUpload,
  youtubeUploadHandoff,
} from "./youtubeUploadHandoff.ts";
import {
  continueYoutubeUpload,
  type ContinuationResult,
  type YoutubeContinuationPorts,
} from "./youtubeUploadContinuation.ts";
import {
  uploadOwnedFailure,
  uploadRefusalFailure,
  youtubeUploadFailureResponseData,
  youtubeUploadOutcomeMessage,
  youtubeUploadOutcomeReason,
} from "./youtubeUploadOutcome.ts";
import {
  runYoutubeFollowUps,
  type YoutubeCaptionFollowUpInput,
  type YoutubeFollowUpDeps,
  type YoutubeFollowUpResults,
} from "./youtubeUploadFollowUps.ts";
import {
  refreshYoutubeAccessToken,
  youtubeJitRefusalLogEntry,
  youtubeJitRefusalStopsPublish,
} from "./youtubeTokenRefresh.ts";
import {
  dropRecordedStory,
  readUnrecordedStory,
  recordCarriedStory,
  newStoryLedger,
  recordedStoryResults,
  recordLiveStory,
  storyOnReelRowData,
  type StoryRef,
  UNRECORDED_STORY_KEY,
} from "./instagramStory.ts";
import {
  buildWebhookResults,
  deferredRowSettleFailedLog,
  deferredSettlementOwnershipLostLog,
  type PlatformResultSummary,
  type PostReader,
  type ResultsSummary,
  parentStatusForDestinations,
  readPostOutcome,
  summarizeRows,
  detachedOnlyOutcome,
  parseDetachedResults,
  sameDetachedResults,
  withDetachedResults,
  unreadableOutcomeLog,
  storyRecordedOnReelRowLog,
  liveReelUnrecordedStoryLog,
  unrecordedStoryLog,
  writeLogRow,
} from "./postSettlement.ts";
import {
  assertMediaRowAdmissible,
  cdnReadPreferenceOrder,
  loadMediaProviderRows,
  resolveMediaUrl,
  type MediaFile as MediaFileRow,
} from "./mediaDelivery.ts";
import { z } from "npm:zod@3.23.8";

/** When this worker started: the runtime reuses it for several requests inside one lifetime. */
const WORKER_STARTED_AT_MS = Date.now();

const ProcessPostSchema = z.object({
  post_id: z.string().min(1).max(100),
  platforms: z.array(z.string().max(50)).optional(),
  account_ids: z.array(z.string().max(100)).optional(),
  // Sent by process-scheduled-posts: the scheduled_at it selected. The
  // processing claim honours it (see _shared/postProcessingClaim.ts), so a
  // post unscheduled after selection is declined rather than published.
  expected_scheduled_at: z.string().max(64).nullable().optional(),
  expected_publish_requested_at: z.string().max(64).optional(),
  // Sent by the agent route (n8n / MCP): the lease it holds on the post. The
  // processing claim honours it (see _shared/postProcessingClaim.ts), so a
  // retry that lost its lease, or one whose destinations became unsafe after
  // the route read its results, is declined before any provider is touched.
  action_claim_id: z.string().uuid().optional(),
  // Sent by reconcile-deferred-publishes (service role only): finish the pending row
  // a Meta container was deferred on, instead of publishing the post afresh.
  resume_platform_post_id: z.string().uuid().optional(),
  // Sent by reconcile-deferred-publishes (service role only): the lease its claim
  // holds on the pending row. A resume whose lease changed is refused before any
  // polling or provider work, so two dispatches on one lease cannot both publish.
  expected_claimed_until: z.string().max(64).optional(),
  // Sent by reconcile-deferred-publishes (service role only): notification recovery only mode
  notification_only: z.boolean().optional(),
  attempt_started_at: z.string().max(64).optional(),
  candidate_id: z.string().uuid().optional(),
  notification_claim_id: z.string().uuid().optional(),
  // Sent by reconcile-deferred-publishes (service role only): carry on a YouTube
  // upload that a worker left half written.
  //
  // The session URI is NOT part of the dispatch. It stays in the private
  // session table and is read with the claim token, so the credential never
  // travels in a request body and never appears in a response.
  resume_youtube_upload_session_id: z.string().uuid().optional(),
  resume_youtube_upload_lease_token: z.string().uuid().optional(),
}).passthrough();

/**
 * EdgeRuntime provides background task capabilities via waitUntil()
 * This allows us to start long-running tasks (like TikTok polling)
 * without blocking the HTTP response.
 */
declare const EdgeRuntime: {
  waitUntil: (promise: Promise<unknown>) => void;
} | undefined;

/**
 * CORS headers - required for browser-based API calls
 */
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

/**
 * Supabase configuration from environment
 */
/**
 * Settle one platform_posts row through the Phase 7.4 seam, with a
 * TRANSITIONAL fallback for the deploy-before-migrate window.
 *
 * Merging auto-deploys this function while migrations are applied by hand, so
 * there is a window in which the code calls partner_settle_platform_post and
 * the function does not exist yet. Without a fallback that window is not
 * "logs an error": at the per-account result site a successful provider
 * publish throws, lands in the catch, whose own settle also fails, and the
 * post is marked failed with NO platform_posts row at all -- a published post
 * recorded as a failure, which is the exact inversion the send path's
 * bookkeeping rules forbid.
 *
 * So a missing function degrades to the legacy write instead. It loses the
 * enqueue, which costs nothing in this phase: post.published and post.failed
 * are uncertified (Phase 8.4), so no subscription can exist to receive one.
 *
 * REMOVE THIS once 20260902140000 is applied everywhere -- it is the second
 * writer 7.4 exists to eliminate, kept only for the window.
 */
// deno-lint-ignore no-explicit-any
async function settlePlatformPost(supabase: any, args: {
  platformPostId: string | null;
  postId: string;
  socialAccountId: string | null;
  platform: string | null;
  status: "success" | "failed";
  providerPostId?: string | null;
  providerPostUrl?: string | null;
  errorMessage?: string | null;
  responseData?: Record<string, unknown> | null;
}): Promise<{ id: string | null; error: string | null; alreadyTerminal?: boolean }> {
  const { data, error } = await supabase.rpc("partner_settle_platform_post", {
    p_platform_post_id: args.platformPostId,
    p_post_id: args.postId,
    p_social_account_id: args.socialAccountId,
    p_platform: args.platform,
    p_status: args.status,
    p_provider_post_id: args.providerPostId ?? null,
    p_provider_post_url: args.providerPostUrl ?? null,
    p_error_message: args.errorMessage ?? null,
    p_response_data: args.responseData ?? null,
  });

  if (!error) {
    const payload = data as { platform_post_id?: unknown; settled?: unknown } | null;
    const id = typeof payload?.platform_post_id === "string" && payload.platform_post_id.length > 0
      ? payload.platform_post_id
      : null;
    return {
      id,
      error: null,
      ...(payload?.settled === false && id !== null ? { alreadyTerminal: true } : {}),
    };
  }

  // PGRST202 is PostgREST's "no function matches"; the message form covers a
  // stale schema cache, which is the same window wearing a different hat.
  const missing = error.code === "PGRST202" ||
    String(error.message ?? "").includes("Could not find the function");
  if (!missing) return { id: null, error: error.message };

  console.error(
    "[publish-seam] partner_settle_platform_post is missing -- falling back to the legacy write. " +
      "Apply migration 20260902140000 and run NOTIFY pgrst, 'reload schema'.",
  );

  if (args.platformPostId) {
    const { error: updateError } = await supabase.from("platform_posts").update({
      status: args.status,
      platform_post_id: args.providerPostId ?? undefined,
      platform_post_url: args.providerPostUrl ?? undefined,
      error_message: args.errorMessage ?? undefined,
      // As the RPC does: data given replaces the row's, none keeps it.
      response_data: args.responseData ?? undefined,
      posted_at: args.status === "success" ? new Date().toISOString() : undefined,
    }).eq("id", args.platformPostId);
    return { id: args.platformPostId, error: updateError?.message ?? null };
  }

  const { data: row, error: insertError } = await supabase.from("platform_posts").insert({
    post_id: args.postId,
    social_account_id: args.socialAccountId,
    platform: args.platform,
    platform_post_id: args.providerPostId ?? null,
    platform_post_url: args.providerPostUrl ?? null,
    status: args.status,
    error_message: args.errorMessage ?? null,
    response_data: args.responseData ?? null,
    posted_at: args.status === "success" ? new Date().toISOString() : null,
  }).select("id").single();
  return { id: row?.id ?? null, error: insertError?.message ?? null };
}

/**
 * Best-effort persistence of a confirmed terminal error on a pending row before a 503 retry.
 * Re-reads the live row right before patching so concurrent reconciler/story updates to
 * `response_data` are never clobbered by the start-of-run snapshot, and stops if lease
 * ownership or the attempt counter changed.
 */
async function persistTerminalErrorOnPendingRow(
  supabase: SupabaseClient,
  args: {
    platformPostId: string;
    expectedDeferral: Deferral;
    errorMessage: string;
  },
): Promise<void> {
  try {
    const MAX_ATTEMPTS = 3;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const { data: latestRow, error: readError } = await supabase
        .from("platform_posts")
        .select("status, response_data")
        .eq("id", args.platformPostId)
        .maybeSingle();
      if (readError) {
        console.warn(`[process-post] could not re-read pending row ${args.platformPostId} before persisting terminal error: ${readError.message}`);
        return;
      }
      const owned = readOwnedDeferredRow(latestRow, args.expectedDeferral);
      if (!owned) return;
      const { freshResponseData, freshDeferral } = owned;
      if (freshDeferral.terminal_error_message === args.errorMessage) return;

      const rawDeferred = readJsonObject(freshResponseData.deferred) ??
        (freshDeferral as unknown as Record<string, unknown>);
      const updateQuery = applyDeferredRowCasFilters(
        supabase
          .from("platform_posts")
          .update({ response_data: withTerminalErrorMessage(freshResponseData, args.errorMessage) })
          .eq("id", args.platformPostId)
          .eq("status", "pending"),
        freshResponseData,
        rawDeferred,
      );

      const { data: updatedRows, error: persistError } = await updateQuery.select("id");
      if (persistError) {
        console.warn(`[process-post] could not persist terminal error on pending row ${args.platformPostId}: ${persistError.message}`);
        return;
      }
      if ((updatedRows ?? []).length > 0) return;
    }
    console.warn(`[process-post] skipped persisting terminal error on pending row ${args.platformPostId} due to concurrent row updates`);
  } catch (persistThrown) {
    console.warn(`[process-post] could not persist terminal error on pending row ${args.platformPostId}:`, persistThrown);
  }
}

const TERMINAL_READ_MAX_ATTEMPTS = 3;
const TERMINAL_READ_RETRY_DELAY_MS = 100;

/**
 * Reads the stored terminal outcome of a `platform_posts` row when `partner_settle_platform_post`
 * reports `settled: false` (`already terminal`), retrying transient read errors so callers never
 * fail unnecessarily or assume their own message won.
 */
async function readStoredTerminalPlatformPost(
  supabase: SupabaseClient,
  platformPostId: string,
): Promise<{
  status: "success" | "failed";
  platform_post_url: string | null;
  error_message: string | null;
  story_on_reel: boolean;
} | null> {
  for (let attempt = 1; attempt <= TERMINAL_READ_MAX_ATTEMPTS; attempt++) {
    let readFailed = false;
    let data: {
      status?: unknown;
      platform_post_url?: unknown;
      error_message?: unknown;
      response_data?: unknown;
    } | null = null;
    try {
      const res = await supabase
        .from("platform_posts")
        .select("status, platform_post_url, error_message, response_data")
        .eq("id", platformPostId)
        .maybeSingle();
      if (res.error) readFailed = true;
      else data = res.data;
    } catch {
      // Treat transient network throws like read errors so retries can recover.
      readFailed = true;
    }
    if (!readFailed && data && (data.status === "success" || data.status === "failed")) {
      const responseData = data.response_data && typeof data.response_data === "object"
        ? data.response_data as Record<string, unknown>
        : null;
      return {
        status: data.status,
        platform_post_url: typeof data.platform_post_url === "string" ? data.platform_post_url : null,
        error_message: typeof data.error_message === "string" ? data.error_message : null,
        story_on_reel: responseData?.story_recorded_on_reel_row === true,
      };
    }
    if (attempt < TERMINAL_READ_MAX_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, TERMINAL_READ_RETRY_DELAY_MS));
    }
  }
  return null;
}

async function readAlreadyTerminalSummary(
  supabase: SupabaseClient,
  args: { userId: string; postId: string; platformPostId: string; platform: string },
): Promise<
  | { stored: NonNullable<Awaited<ReturnType<typeof readStoredTerminalPlatformPost>>>; summary: ResultsSummary }
  | { errorResponse: Response }
> {
  const stored = await readStoredTerminalPlatformPost(supabase, args.platformPostId);
  if (!stored) {
    const logError = await writeLogRow(
      supabase,
      deferredRowSettleFailedLog(
        args.userId,
        args.postId,
        args.platformPostId,
        "settlement reported already terminal but stored row could not be read",
      ),
    );
    if (logError) console.error("[process-post] could not log the settle refusal:", logError);
    return { errorResponse: createErrorResponse("Could not confirm stored terminal outcome for deferred row", 503) };
  }
  return { stored, summary: summarizeRows([{ platform: args.platform, ...stored }]) };
}

type StoredTerminalPost = NonNullable<Awaited<ReturnType<typeof readStoredTerminalPlatformPost>>>;

async function buildOwnershipLostResponse(
  supabase: SupabaseClient,
  args: { userId: string; postId: string; platformPostId: string; platform: string; phase: string },
): Promise<Response> {
  console.log(`[${args.platform}] deferred row ${args.platformPostId} ownership changed (${args.phase}); leaving for the owning worker`);
  const logError = await writeLogRow(
    supabase,
    deferredSettlementOwnershipLostLog(args.userId, args.postId, args.platformPostId, {
      platform: args.platform,
      phase: args.phase,
    }),
  );
  if (logError) console.error("[process-post] could not log ownership loss:", logError);
  return createErrorResponse(
    `${args.platform === "threads" ? "Threads" : "Instagram"} deferred row ownership changed; retry reconciliation shortly.`,
    503,
  );
}

async function logDeferredSettleFailureResponse(
  supabase: SupabaseClient,
  args: {
    userId: string;
    postId: string;
    platformPostId: string;
    error: string;
    persistTerminalError?: boolean;
    expectedDeferral?: Deferral;
    terminalErrorMessage?: string;
  },
): Promise<Response> {
  if (args.persistTerminalError && args.expectedDeferral && args.expectedDeferral.media_type !== "IMAGE" && args.terminalErrorMessage) {
    await persistTerminalErrorOnPendingRow(supabase, {
      platformPostId: args.platformPostId,
      expectedDeferral: args.expectedDeferral,
      errorMessage: args.terminalErrorMessage,
    });
  }
  const logError = await writeLogRow(
    supabase,
    deferredRowSettleFailedLog(args.userId, args.postId, args.platformPostId, args.error),
  );
  if (logError) console.error("[process-post] could not log the settle refusal:", logError);
  return createErrorResponse(`Could not settle the deferred row: ${args.error}`, 503);
}

async function renewDeferredLeaseViaCas(
  supabase: SupabaseClient,
  args: {
    platformPostId: string;
    freshResponseData: Record<string, unknown>;
    freshDeferral: Deferral;
    nextResponseBase: Record<string, unknown>;
    includeUnresolvedOutcome: boolean;
    getNow: () => Date;
  },
): Promise<
  | { status: "ok"; renewedDeferral: Deferral; renewedSnapshot: Record<string, unknown> }
  | { status: "cas_miss" }
  | { status: "cas_error"; error: string }
  | { status: "lease_expired" }
> {
  const renewedClaimedUntil = new Date(args.getNow().getTime() + GIVE_UP_LEASE_MS).toISOString();
  const baseRenewed: Deferral = { ...args.freshDeferral, claimed_until: renewedClaimedUntil };
  const renewedDeferral = args.includeUnresolvedOutcome ? withUnresolvedThreadsPublish(baseRenewed) : baseRenewed;
  const nextDeferred = mergeDeferredFields(args.freshResponseData, {
    claimed_until: renewedClaimedUntil,
    ...(renewedDeferral.publish_outcome ? { publish_outcome: renewedDeferral.publish_outcome } : {}),
  });
  const nextResponseData = { ...args.nextResponseBase, deferred: nextDeferred };
  const cas = await casUpdatePendingResponseData(
    supabase,
    args.platformPostId,
    args.freshResponseData,
    args.freshDeferral,
    nextResponseData,
  );
  if (cas.error) return { status: "cas_error", error: cas.error };
  if (!cas.updated) return { status: "cas_miss" };
  if (args.getNow().getTime() >= Date.parse(renewedClaimedUntil)) {
    return { status: "lease_expired" };
  }
  return { status: "ok", renewedDeferral, renewedSnapshot: cas.responseData };
}

type RecoverCarriedStoryResult =
  | { kind: "settled_failed"; settledId: string; errorMessage: string }
  | { kind: "story_on_reel"; settledId: string; story: StoryRef; errorMessage: string }
  | { kind: "already_terminal"; settledId?: string; stored: StoredTerminalPost; storedSummary: ResultsSummary }
  | { kind: "unconfirmed_terminal"; settledId?: string; errorResponse: Response }
  | { kind: "error_response"; response: Response };

async function resolveAlreadyTerminalRecovery(
  supabase: SupabaseClient,
  args: { userId: string; postId: string; platformPostId: string; platform: string; settledId?: string },
): Promise<RecoverCarriedStoryResult> {
  const resolved = await readAlreadyTerminalSummary(supabase, {
    userId: args.userId,
    postId: args.postId,
    platformPostId: args.platformPostId,
    platform: args.platform,
  });
  if ("errorResponse" in resolved) {
    return {
      kind: "unconfirmed_terminal",
      ...(args.settledId ? { settledId: args.settledId } : {}),
      errorResponse: resolved.errorResponse,
    };
  }
  return {
    kind: "already_terminal",
    ...(args.settledId ? { settledId: args.settledId } : {}),
    stored: resolved.stored,
    storedSummary: resolved.summary,
  };
}

async function renewLeaseAndSettleRecovery(
  supabase: SupabaseClient,
  args: {
    postId: string;
    userId: string;
    account: { id: string; platform: string };
    platformPostId: string;
    freshResponseData: Record<string, unknown>;
    freshDeferral: Deferral;
    nextResponseBase: Record<string, unknown>;
    includeUnresolvedOutcome: boolean;
    resolveErrorMessage: (freshDeferral: Deferral) => string;
    persistTerminalError?: boolean;
    phase: string;
    story?: StoryRef;
    storyErrorText?: string;
    getNow: () => Date;
  },
): Promise<{ casMiss: true } | { casMiss: false; outcome: RecoverCarriedStoryResult }> {
  const renewal = await renewDeferredLeaseViaCas(supabase, {
    platformPostId: args.platformPostId,
    freshResponseData: args.freshResponseData,
    freshDeferral: args.freshDeferral,
    nextResponseBase: args.nextResponseBase,
    includeUnresolvedOutcome: args.includeUnresolvedOutcome,
    getNow: args.getNow,
  });
  if (renewal.status === "cas_miss") return { casMiss: true };
  if (renewal.status === "cas_error") {
    return {
      casMiss: false,
      outcome: {
        kind: "error_response",
        response: await logDeferredSettleFailureResponse(supabase, {
          userId: args.userId,
          postId: args.postId,
          platformPostId: args.platformPostId,
          error: renewal.error,
          persistTerminalError: args.persistTerminalError,
          expectedDeferral: args.freshDeferral,
          terminalErrorMessage: args.resolveErrorMessage(args.freshDeferral),
        }),
      },
    };
  }
  if (renewal.status === "lease_expired") {
    return {
      casMiss: false,
      outcome: {
        kind: "error_response",
        response: await buildOwnershipLostResponse(supabase, {
          userId: args.userId,
          postId: args.postId,
          platformPostId: args.platformPostId,
          platform: args.account.platform,
          phase: args.phase,
        }),
      },
    };
  }

  const settledErrorMessage = args.resolveErrorMessage(renewal.renewedDeferral);
  const settled = await settlePlatformPost(
    supabase,
    args.story
      ? {
        platformPostId: args.platformPostId,
        postId: args.postId,
        socialAccountId: args.account.id,
        platform: args.account.platform,
        status: "success",
        providerPostId: args.story.id,
        providerPostUrl: args.story.url,
        errorMessage: `${settledErrorMessage} The Instagram Story from this post is live and is recorded on this row.`,
        responseData: storyOnReelRowData(renewal.renewedSnapshot),
      }
      : {
        platformPostId: args.platformPostId,
        postId: args.postId,
        socialAccountId: args.account.id,
        platform: args.account.platform,
        status: "failed",
        errorMessage: settledErrorMessage,
      },
  );
  if (settled.error || !settled.id) {
    return {
      casMiss: false,
      outcome: {
        kind: "error_response",
        response: await logDeferredSettleFailureResponse(supabase, {
          userId: args.userId,
          postId: args.postId,
          platformPostId: args.platformPostId,
          error: settled.error ?? "settlement returned no row id",
          persistTerminalError: args.persistTerminalError,
          expectedDeferral: renewal.renewedDeferral,
          terminalErrorMessage: settledErrorMessage,
        }),
      },
    };
  }
  if (settled.alreadyTerminal) {
    return {
      casMiss: false,
      outcome: await resolveAlreadyTerminalRecovery(supabase, {
        userId: args.userId,
        postId: args.postId,
        platformPostId: args.platformPostId,
        platform: args.account.platform,
        settledId: settled.id,
      }),
    };
  }
  if (args.story) {
    const logError = await writeLogRow(
      supabase,
      storyRecordedOnReelRowLog(args.userId, args.postId, args.platformPostId, args.storyErrorText ?? ""),
    );
    if (logError) console.error("[process-post] could not log the story recorded on the reel's row:", logError);
    return {
      casMiss: false,
      outcome: { kind: "story_on_reel", settledId: settled.id, story: args.story, errorMessage: settledErrorMessage },
    };
  }
  return {
    casMiss: false,
    outcome: { kind: "settled_failed", settledId: settled.id, errorMessage: settledErrorMessage },
  };
}

/**
 * Shared fenced CAS recovery and settlement for a resumed legacy deferred row
 * (pre-loop abandon, past-give-up ContainerStillProcessing, and resumed failures):
 * verifies row ownership against start-of-run `executionDeferral` and `followups_started_at`,
 * strips only a confirmed-recorded Story carry, renews `claimed_until` under full-JSONB CAS
 * before any settlement RPC, and handles within-grace vs past-grace Story fallback.
 */
async function recoverUnrecordedCarriedStory(
  supabase: SupabaseClient,
  args: {
    postId: string;
    userId: string;
    account: { id: string; platform: string };
    platformPostId: string;
    executionDeferral: Deferral;
    recordedStoryIds: string[];
    resolveErrorMessage: (freshDeferral: Deferral) => string;
    storyErrorText: string;
    persistTerminalError?: boolean;
    phase: "pre_loop_abandon" | "container_still_processing" | "resumed_failure_recovery";
    now?: () => Date;
  },
): Promise<RecoverCarriedStoryResult> {
  const getNow = args.now ?? (() => new Date());
  const MAX_ATTEMPTS = 3;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { data: latestRow, error: readError } = await supabase
      .from("platform_posts")
      .select("status, response_data")
      .eq("id", args.platformPostId)
      .maybeSingle();
    if (readError) {
      return {
        kind: "error_response",
        response: await logDeferredSettleFailureResponse(supabase, {
          userId: args.userId,
          postId: args.postId,
          platformPostId: args.platformPostId,
          error: readError.message,
        }),
      };
    }
    if (latestRow?.status === "success" || latestRow?.status === "failed") {
      return await resolveAlreadyTerminalRecovery(supabase, {
        userId: args.userId,
        postId: args.postId,
        platformPostId: args.platformPostId,
        platform: args.account.platform,
      });
    }
    const owned = hasDeferredSettlementOwnership(latestRow, args.executionDeferral);
    if (!owned) {
      return {
        kind: "error_response",
        response: await buildOwnershipLostResponse(supabase, {
          userId: args.userId,
          postId: args.postId,
          platformPostId: args.platformPostId,
          platform: args.account.platform,
          phase: args.phase,
        }),
      };
    }

    const { freshResponseData, freshDeferral } = owned;
    const freshCarried = readUnrecordedStory(freshResponseData);
    const confirmedStoryId = freshCarried &&
        args.recordedStoryIds.includes(freshCarried.id) &&
        rawUnrecordedStoryId(freshResponseData) === freshCarried.id
      ? freshCarried.id
      : null;

    if (!freshCarried || confirmedStoryId !== null) {
      const attemptOutcome = await renewLeaseAndSettleRecovery(supabase, {
        postId: args.postId,
        userId: args.userId,
        account: args.account,
        platformPostId: args.platformPostId,
        freshResponseData,
        freshDeferral,
        nextResponseBase: stripConfirmedStoryCarry(freshResponseData, confirmedStoryId),
        includeUnresolvedOutcome: true,
        resolveErrorMessage: args.resolveErrorMessage,
        persistTerminalError: args.persistTerminalError,
        phase: `${args.phase}_lease_expired`,
        getNow,
      });
      if (attemptOutcome.casMiss) continue;
      return attemptOutcome.outcome;
    }

    if (!storyRecoveryExhausted(freshDeferral, getNow())) {
      if (args.persistTerminalError && freshDeferral.media_type !== "IMAGE") {
        await persistTerminalErrorOnPendingRow(supabase, {
          platformPostId: args.platformPostId,
          expectedDeferral: freshDeferral,
          errorMessage: args.resolveErrorMessage(freshDeferral),
        });
      }
      const logError = await writeLogRow(
        supabase,
        unrecordedStoryLog(args.userId, args.postId, args.platformPostId, args.storyErrorText),
      );
      if (logError) console.error("[process-post] could not log the refusal either:", logError);
      return {
        kind: "error_response",
        response: createErrorResponse(
          `Could not record the live Instagram story, so the reel was not settled failed: ${args.storyErrorText}`,
          503,
        ),
      };
    }

    const attemptOutcome = await renewLeaseAndSettleRecovery(supabase, {
      postId: args.postId,
      userId: args.userId,
      account: args.account,
      platformPostId: args.platformPostId,
      freshResponseData,
      freshDeferral,
      nextResponseBase: freshResponseData,
      includeUnresolvedOutcome: false,
      resolveErrorMessage: args.resolveErrorMessage,
      persistTerminalError: args.persistTerminalError,
      phase: `${args.phase}_story_lease_expired`,
      story: freshCarried,
      storyErrorText: args.storyErrorText,
      getNow,
    });
    if (attemptOutcome.casMiss) continue;
    return attemptOutcome.outcome;
  }

  return {
    kind: "error_response",
    response: await logDeferredSettleFailureResponse(supabase, {
      userId: args.userId,
      postId: args.postId,
      platformPostId: args.platformPostId,
      error: "Deferred settlement ownership changed or conflicted",
    }),
  };
}

function step4RecoveryUpdate(
  recovery: RecoverCarriedStoryResult,
  platform: string,
  liveStories: StoryRef[],
): {
  errorResponse?: Response;
  settledId?: string;
  unconfirmedTerminalResponse?: Response;
  results: PlatformResultSummary[];
  hasSuccess: boolean;
  hasFailed: boolean;
} {
  if (recovery.kind === "error_response") {
    return { errorResponse: recovery.response, results: [], hasSuccess: false, hasFailed: false };
  }
  if (recovery.kind === "unconfirmed_terminal") {
    return {
      settledId: recovery.settledId,
      unconfirmedTerminalResponse: recovery.errorResponse,
      results: [],
      hasSuccess: false,
      hasFailed: false,
    };
  }
  if (recovery.kind === "already_terminal") {
    return {
      settledId: recovery.settledId,
      results: recovery.storedSummary.results,
      hasSuccess: recovery.storedSummary.hasSuccess,
      hasFailed: recovery.storedSummary.hasFailed,
    };
  }
  if (recovery.kind === "story_on_reel") {
    // The finally block pushes all `stories.live`; avoid duplicating a story already recorded there.
    const alreadyInLiveLedger = liveStories.some((story) => story.id === recovery.story.id);
    return {
      settledId: recovery.settledId,
      results: alreadyInLiveLedger
        ? [{ platform, status: "failed", error_message: recovery.errorMessage }]
        : [
          { platform, status: "success", platform_post_url: recovery.story.url },
          { platform, status: "failed", error_message: recovery.errorMessage },
        ],
      hasSuccess: true,
      hasFailed: true,
    };
  }
  return {
    settledId: recovery.settledId,
    results: [{ platform, status: "failed", error_message: recovery.errorMessage }],
    hasSuccess: false,
    hasFailed: true,
  };
}

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// ═══════════════════════════════════════════════════════════════════════════
// SECTION 2: TYPE DEFINITIONS
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Platform-specific metadata stored in posts.metadata.
 * Defined canonically in _shared/platforms/metadata.ts (ARCHITECTURE.md §42).
 */
type PlatformMetadata = CanonicalPlatformMetadata;

/**
 * Post data from the posts table
 */
interface PostData {
  id: string;
  user_id: string;
  caption: string | null;
  platforms: string[];
  media_file_ids: string[] | null;
  scheduled_at?: string | null;
  publish_requested_at?: string | null;
  metadata?: PlatformMetadata | null;
  source?: string | null;
  /** As read when this run began, before it claimed the post. */
  status?: string | null;
  processing_started_at?: string | null;
  created_at?: string | null;
}

export function normalizeThreadsInternalMetadata(metadata: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const normalized = { ...(metadata ?? {}) };
  delete normalized.pinterest_post_type;
  delete normalized.final_notified_at;
  delete normalized.settlement_rollup_at;
  delete normalized.settlement_rollup_status;
  delete normalized.settlement_rollup_processing_started_at;
  delete normalized.attempt_target_account_ids;
  delete normalized.attempt_retained_account_ids;
  delete normalized.attempt_retained_platform_post_ids;
  delete normalized.attempt_started_at;
  delete normalized.attempt_scope;
  delete normalized.final_notification_intent;
  delete normalized.legacy_notification_candidate;
  return normalized;
}

/**
 * Social account data from social_accounts table
 */
export function threadsImageContentFence(post: PostData): Record<string, unknown> {
  // Sibling publishers may add History-only output metadata after admission.
  return {
    user_id: post.user_id,
    caption: post.caption,
    media_file_ids: post.media_file_ids,
    metadata: normalizeThreadsInternalMetadata(post.metadata as Record<string, unknown> | null | undefined),
    platforms: post.platforms,
    scheduled_at: post.scheduled_at ?? null,
    publish_requested_at: post.publish_requested_at ?? null,
    source: post.source ?? null,
  };
}

/**
 * The evidence a YouTube settlement records.
 *
 * Both settlement paths use it, so the row says the same thing whichever path
 * wrote it: the privacy that was asked for, the schedule that was honoured,
 * and the follow-ups that were observed.
 *
 * The privacy that is recorded is the privacy that was really asked for: a
 * scheduled upload is private, whatever the post's privacy field says.
 */
export function youtubeSettlementEvidence(
  metadata: object | null | undefined,
  overrides: Partial<YoutubeEvidenceInput> = {},
): YoutubePublishEvidence {
  return youtubeEvidenceFromMetadata(metadata, overrides);
}

interface SocialAccount {
  id: string;
  platform: string;
  platform_user_id: string;
  platform_username: string | null;
  access_token: string;
  refresh_token: string | null;
  token_expires_at?: string | null;
  account_metadata: Record<string, unknown> | null;
  ig_auth_type?: string | null;
  auth_provider?: "native" | "composio";
  connection_id?: string | null;
  workspace_id?: string | null;
  /** The row version as Postgres returned it. It fences the reconnect write. */
  updated_at?: string | null;
}

function threadsImageExecutionCallbacks(
  supabase: SupabaseClient,
  post: PostData,
  execution: ResumeContext,
  initialResponseData: Record<string, unknown>,
  onResponseData: (responseData: Record<string, unknown>) => void,
): Pick<ResumeContext, "markPublishStarted" | "releasePublishUnsent"> {
  let responseData = initialResponseData;
  const update = (deferral: ResumeContext["deferral"]) => {
    execution.deferral = deferral;
    const mergedDeferred = mergeDeferredFields(responseData, deferral as unknown as Record<string, unknown>);
    if (!("publish_attempt_id" in deferral)) delete mergedDeferred.publish_attempt_id;
    responseData = { ...responseData, deferred: mergedDeferred };
    onResponseData(responseData);
  };
  return {
    markPublishStarted: async () => {
      const current = execution.deferral;
      if (!current.execution_id || !current.execution_claimed_until) {
        return { error: "missing Threads image execution owner" };
      }
      if (current.publish_attempt_id) return { claimed: false };
      const { data: marked, error: markError } = await supabase.rpc("mark_threads_image_publish_started", {
        p_platform_post_id: execution.platformPostId,
        p_expected_claimed_until: current.execution_claimed_until,
        p_execution_id: current.execution_id,
        p_expected_content: threadsImageContentFence(post),
      });
      if (markError) return { error: markError.message };
      if (marked !== true) return { claimed: false };
      update({ ...current, publish_attempt_id: current.execution_id });
      return { claimed: true };
    },
    releasePublishUnsent: async () => {
      const current = execution.deferral;
      if (!current.execution_id || !current.execution_claimed_until || !current.attempt_started_at ||
        !current.publish_attempt_id) {
        throw new ThreadsCheckpointUnavailable("Threads image unsent-marker identity is incomplete");
      }
      const { data: released, error: releaseError } = await supabase.rpc("release_threads_image_publish_unsent", {
        p_platform_post_id: execution.platformPostId,
        p_expected_container_id: current.container_id,
        p_expected_processing_started_at: current.attempt_started_at,
        p_expected_claimed_until: current.execution_claimed_until,
        p_execution_id: current.execution_id,
        p_publish_attempt_id: current.publish_attempt_id,
        p_expected_content: threadsImageContentFence(post),
      });
      if (releaseError) {
        throw new ThreadsCheckpointUnavailable("Threads image unsent-marker release acknowledgement was lost");
      }
      if (released !== true) return false;
      const next = { ...current };
      delete next.publish_attempt_id;
      update(next);
      return true;
    },
  };
}

/**
 * Media file data from media_files table.
 *
 * It lives in mediaDelivery.ts because the publishing path and the YouTube
 * continuation have to resolve a file the same way.
 */
type MediaFile = MediaFileRow;

/**
 * Result from posting to a platform
 */
interface PlatformPostResult {
  id?: string;
  url?: string;
  /** A newly created image already has its stable pending row; the outer loop must not settle or insert it. */
  deferredHandoff?: { platformPostId: string; responseData: Record<string, unknown> };
  /** Exhausted terminal-read response recorded inside selfWroteRows so Step 5 finalizes before returning 503. */
  unconfirmedTerminalResponse?: Response;
  /**
   * The pending row the handler wrote for this account.
   *
   * The outer loop settles THAT row instead of writing a new one, so a
   * YouTube upload that started before its row was settled does not end up
   * with two rows.
   */
  pendingPlatformPostId?: string;
  /**
   * The handler settled its own public row.
   *
   * The YouTube upload settles its row through the fenced settlement, because
   * only the worker that still owns the upload may record the outcome. The
   * outer loop must not settle it a second time.
   */
  settledByUpload?: boolean;
  /**
   * The work continues in a later worker.
   *
   * The row stays pending and the post stays processing, so the sweeper
   * leaves it alone and the continuation finishes it.
   */
  pendingContinuation?: boolean;
  /** The platform's public post id when it differs from `id`. TikTok's `id` is the publish_id
   *  that webhooks are matched on, so the post id it reports on completion travels here. */
  providerPostId?: string;
  /**
   * The outcome the handler settled its own row with.
   *
   * TikTok records its attempt row before the first upload byte and settles
   * that row itself, so the outer loop must not settle it a second time and
   * must not invent an outcome of its own.
   */
  settledStatus?: "success" | "failed";
  /** The message a failed destination reports. */
  failureMessage?: string;
  publicationSubtype?: "reel";
  /** When true, the platform handler has already written its own platform_posts rows
   *  (one or more) and the outer loop must skip the default insert. */
  selfWroteRows?: boolean;
  /** Per-subtype results when a single platform fans out to multiple rows (e.g. IG story+reel) */
  subResults?: Array<{
    subtype: string;
    status: "success" | "failed";
    id?: string;
    url?: string;
    error?: string;
  }>;
  /** Optional warnings to surface in response_data.warnings[] */
  warnings?: string[];
  /** Optional sanitized debug object surfaced in response_data.location_debug */
  location_debug?: Record<string, unknown>;
  /** Optional Threads-only topic tag debug surfaced in response_data.topic_tag_debug */
  topic_tag_debug?: Record<string, unknown>;
  /** Optional structured payload merged into platform_posts.response_data (e.g. LinkedIn destination fan-out) */
  response_data?: Record<string, unknown>;
  /** Threads only: what happened to the requested cross-share to Instagram. */
  cross_share?: {
    requested: boolean;
    attempted: boolean;
    capability_at_publish: unknown;
    dark_mode: boolean;
    status: unknown;
  };
}

/**
 * The claim this TikTok publish belongs to.
 *
 * The admission compares the processing attempt of the claim under the parent
 * lock, so a worker that cannot name its own attempt may not upload.
 */
export interface TikTokAttemptContext {
  /** Shared by every chunk and status poll, fixed for this invocation. */
  deadlineMs: number;
  /** The `posts.processing_started_at` of this claim. */
  processingStartedAt: string;
  /** The review submission, when this post is a review post. */
  reviewSubmissionId: string | null;
  /**
   * The pause between two status checks.
   *
   * The default is the production cadence. It is a port for the same reason
   * the Meta container poll has one: the suite must not spend wall time
   * waiting for a provider that answers immediately.
   */
  sleep?: (ms: number) => Promise<void>;
}

// ═══════════════════════════════════════════════════════════════════════════
// SECTION 3: SHARED HELPER FUNCTIONS
// ═══════════════════════════════════════════════════════════════════════════

// ───────────────────────────────────────────────────────────────────────────
// 3.1 Response Helpers
// ───────────────────────────────────────────────────────────────────────────

/**
 * Create a JSON response with CORS headers
 */
function createJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/**
 * Create an error response with CORS headers
 */
function createErrorResponse(message: string, status = 500): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// ───────────────────────────────────────────────────────────────────────────
// 3.1.0.1 Location Tagging Helpers (FB pre-check, post-publish verify, logs)
// ───────────────────────────────────────────────────────────────────────────

/**
 * Fire-and-forget structured log for location tagging events.
 * Never logs tokens, full URLs containing tokens, or auth headers.
 * All errors are swallowed — logging must never break publishing.
 */
async function logLocationEvent(args: {
  userId?: string | null;
  errorCode: string;
  level?: "info" | "warn" | "error";
  message: string;
  details?: Record<string, unknown>;
}): Promise<void> {
  try {
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    // Direct insert, matching the other two system_logs writes in this file.
    // This called the log_system_event RPC, which named four columns
    // system_logs has never had; every call raised, and the catch below hid it
    // for months. That is why the insert error is now surfaced.
    const { error } = await supabase.from("system_logs").insert({
      level: args.level || "warn",
      category: "post",
      source: "process-post",
      message: args.message,
      user_id: args.userId ?? null,
      metadata: { error_code: args.errorCode, ...(args.details ?? {}) },
    });
    if (error) console.error("logLocationEvent insert failed:", error.message);
  } catch (_e) {
    // swallow — logging must never break publishing
  }
}

/**
 * Truncate a Meta error message to 300 chars and strip token-like substrings.
 */
function safeMetaErrorMessage(msg: unknown): string | null {
  if (typeof msg !== "string") return null;
  return msg.replace(/access_token=[^&\s"']+/gi, "access_token=***").slice(0, 300);
}

/**
 * Decide whether a Meta error is location-related → eligible for retry-without-location.
 */
function isFbLocationError(metaError: { message?: string; code?: number; error_subcode?: number } | undefined): boolean {
  if (!metaError) return false;
  const msg = (metaError.message || "").toLowerCase();
  const subcode = metaError.error_subcode;
  if (subcode === 1366046 || subcode === 1487205 || subcode === 460) return true;
  return msg.includes("place") || msg.includes("location") || msg.includes("not a valid place");
}

function isIgLocationError(metaError: { message?: string; code?: number; error_subcode?: number } | undefined): boolean {
  if (!metaError) return false;
  const msg = (metaError.message || "").toLowerCase();
  return msg.includes("location_id") || msg.includes("location") || msg.includes("not a valid location");
}

/**
 * Sanitize a Meta error object for safe debug exposure. Strips tokens, headers,
 * and any nested sensitive fields. Keeps only { code, subcode, type, message }.
 */
function redactMetaError(
  err: unknown,
  accessToken?: string,
): { code: number | null; subcode: number | null; type: string | null; message: string | null } | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { code?: number; error_subcode?: number; type?: string; message?: string };
  return {
    code: typeof e.code === "number" ? e.code : null,
    subcode: typeof e.error_subcode === "number" ? e.error_subcode : null,
    type: accessToken ? (e.type === "OAuthException" ? e.type : null) : typeof e.type === "string" ? e.type : null,
    message: accessToken ? safeNativeMetaMessage(e.message, accessToken) : safeMetaErrorMessage(e.message),
  };
}

/**
 * The fields of a Meta failure that may be shown: the provider's text can echo
 * the credential that was revoked, so only the structured fields are kept.
 */
function metaFailureFields(error: unknown): string {
  const fields = redactMetaError(error);
  if (!fields) return "unknown";
  return [
    fields.type === "OAuthException" ? fields.type : null,
    fields.code !== null ? `code ${fields.code}` : null,
    fields.subcode !== null ? `subcode ${fields.subcode}` : null,
  ].filter((part): part is string => Boolean(part)).join(", ") || "unknown";
}

/**
 * Keep actionable provider messages after removing the request credential,
 * authorization headers and URLs that can carry signed query strings.
 */
function safeNativeMetaMessage(message: unknown, accessToken: string): string | null {
  if (typeof message !== "string" || !message.trim()) return null;
  const withoutToken = accessToken
    ? message.replaceAll(accessToken, "[redacted]").replaceAll(encodeURIComponent(accessToken), "[redacted]")
    : message;
  return safeMetaErrorMessage(withoutToken
    .replace(/\b(?:Bearer|OAuth)\s+[^\s"',;]+/gi, "[redacted]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted URL]"));
}

function metaFailureSummary(error: unknown, accessToken: string): string {
  const message = (error as { message?: unknown } | null)?.message;
  return safeNativeMetaMessage(message, accessToken) ?? `Meta rejected the request (${metaFailureFields(error)})`;
}

/** What a Meta reply may say in a log: its structured fields, or that it was fine. */
function metaReplyDiagnostic(reply: unknown): string {
  const data = reply as { error?: unknown; id?: unknown; video_id?: unknown } | null;
  if (data?.error) return metaFailureFields(data.error);
  const id = data?.id ?? data?.video_id;
  return typeof id === "string" && /^\d{1,30}$/.test(id) ? `id ${id}` : "ok";
}

/**
 * A carousel child error can be thrown verbatim by the shared helper.
 * Redact the message before handing it over and keep the error fields.
 */
function safeMetaReply(reply: Record<string, unknown>, accessToken: string): Record<string, unknown> {
  const error = reply.error;
  if (!error || typeof error !== "object") return reply;
  const failure = error as { message?: unknown };
  if (typeof failure.message !== "string") return reply;
  return { ...reply, error: { ...failure, message: metaFailureSummary(failure, accessToken) } };
}

/**
 * The one conditional write that records a revoked publishing grant.
 *
 * The row is written only when it still is the row the publish attempt read:
 * same account, same owner, same platform, still active, same row version and
 * no reconnect flag yet. A row that was refreshed, reconnected or written by
 * anybody else in the meantime is left to the writer that owns it. The
 * credential is never part of the request.
 */
function nativeReauthWriter(supabase: SupabaseClient): MetaPublishReauthWriter {
  return async ({ accountId, postOwnerId, platform, updatedAt, signal }) => {
    const { data, error } = await supabase
      .from("social_accounts")
      .update({ needs_reauth: true, last_refresh_error: META_PUBLISH_REAUTH_REASON })
      .eq("id", accountId)
      .eq("user_id", postOwnerId)
      .eq("platform", platform)
      .eq("is_active", true)
      .eq("updated_at", updatedAt)
      .or("needs_reauth.is.null,needs_reauth.eq.false")
      .abortSignal(signal)
      .select("id");
    return { matched: data?.length ?? 0, error: error?.message ?? null };
  };
}

/**
 * The observer for one account's native publish attempt. It is bound to the
 * account row this attempt read. The observed Facebook and Instagram requests
 * take their credential from that same account without substituting it.
 */
function nativeReauthObserver(
  account: SocialAccount,
  postOwnerId: string,
  supabase: SupabaseClient,
  writes: Set<Promise<void>>,
): ObserveMetaReply {
  const observe = createMetaPublishReauthObserver({
    snapshot: {
      accountId: account.id,
      postOwnerId,
      platform: account.platform,
      updatedAt: account.updated_at ?? "",
      accessToken: account.access_token ?? "",
    },
    requestToken: account.access_token ?? "",
    write: nativeReauthWriter(supabase),
    deadlineMs: workerPublishDeadline(WORKER_STARTED_AT_MS),
  });
  return (status, reply, deadlineMs) => {
    const write = observe(status, reply, deadlineMs);
    if (write) writes.add(write);
  };
}

/**
 * Best-effort GET with a short hard timeout. Returns parsed JSON or `null` on any failure.
 * Used for non-critical post-publish location verification — must NEVER throw.
 */
async function fetchJsonWithTimeout(url: string, timeoutMs = 4000): Promise<any | null> {
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal });
      const data = await res.json().catch(() => null);
      return data;
    } finally {
      clearTimeout(t);
    }
  } catch (_e) {
    return null;
  }
}

/**
 * Pre-publish eligibility check for a Facebook `place` Page ID.
 * Returns `eligible: true` on transient errors so the post still attempts to publish —
 * the post-publish verify step will surface silent drops as a warning.
 */
async function checkFacebookPlaceEligibility(
  placeId: string,
  pageAccessToken: string,
): Promise<{ eligible: boolean; name?: string; reason?: string }> {
  if (!placeId || placeId.startsWith("osm_")) {
    return { eligible: false, reason: "osm_or_missing" };
  }
  try {
    const url = `https://graph.facebook.com/v18.0/${encodeURIComponent(placeId)}?fields=id,name,location,category,category_list,verification_status,is_eligible_for_location_tag&access_token=${encodeURIComponent(pageAccessToken)}`;
    const res = await fetch(url);
    const data = await res.json().catch(() => ({}));
    if (data?.error) {
      // Treat API errors as inconclusive — don't block, let publish + verify decide.
      return { eligible: true, reason: "check_failed" };
    }
    const name: string | undefined = data?.name;
    const loc = data?.location;
    const hasCoords = !!(loc && (loc.latitude !== undefined || loc.longitude !== undefined));
    const eligibleFlag = data?.is_eligible_for_location_tag === true;
    const cats: string[] = [
      ...(Array.isArray(data?.category_list) ? data.category_list.map((c: { name?: string }) => c?.name || "") : []),
      typeof data?.category === "string" ? data.category : "",
    ].filter(Boolean).map((s) => s.toLowerCase());
    const placeLikeCategoryHit = cats.some((c) =>
      /(restaurant|hotel|cafe|store|shop|landmark|park|airport|stadium|museum|venue|attraction|tourist|local business|food|bar|gym|school|hospital|church|mosque)/i.test(c)
    );
    const eligible = eligibleFlag || hasCoords || placeLikeCategoryHit;
    return {
      eligible,
      name,
      reason: eligible ? undefined : (eligibleFlag === false ? "not_eligible_flag" : (hasCoords ? undefined : "no_coordinates_no_place_category")),
    };
  } catch (_e) {
    return { eligible: true, reason: "check_failed" };
  }
}

/**
 * Post-publish verification: did Meta actually attach the `place` to the published FB post?
 * Returns true when `place` is present, false when missing, null on lookup errors.
 */
async function verifyFacebookPlaceAttached(
  postId: string,
  pageAccessToken: string,
): Promise<boolean | null> {
  try {
    const url = `https://graph.facebook.com/v18.0/${encodeURIComponent(postId)}?fields=id,permalink_url,place&access_token=${encodeURIComponent(pageAccessToken)}`;
    // Short timeout (2.5s) so post-publish verification never delays publishing meaningfully.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 2500);
    let res: Response;
    try {
      res = await fetch(url, { signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
    }
    const data = await res.json().catch(() => ({}));
    if (data?.error) return null;
    const place = data?.place;
    return !!(place && (place.id || place.name));
  } catch (_e) {
    return null;
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 3.1.1 Bluesky DPoP Helpers (for OAuth accounts)
// ───────────────────────────────────────────────────────────────────────────

/**
 * Base64 URL encode a buffer (for DPoP JWT encoding)
 */
function base64UrlEncode(buffer: Uint8Array): string {
  const base64 = btoa(String.fromCharCode(...buffer));
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

/**
 * Import a private key from JWK for DPoP signing
 */
async function importBlueskyPrivateKey(jwk: JsonWebKey): Promise<CryptoKey> {
  return await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
}

/**
 * Generate a DPoP proof JWT for Bluesky OAuth
 */
async function generateBlueskyDPoPProof(
  privateKey: CryptoKey,
  publicKeyJWK: JsonWebKey,
  method: string,
  url: string,
  accessToken?: string,
  nonce?: string
): Promise<string> {
  const header = {
    typ: "dpop+jwt",
    alg: "ES256",
    jwk: {
      kty: publicKeyJWK.kty,
      crv: publicKeyJWK.crv,
      x: publicKeyJWK.x,
      y: publicKeyJWK.y,
    },
  };

  const payload: Record<string, unknown> = {
    jti: crypto.randomUUID(),
    htm: method,
    htu: url,
    iat: Math.floor(Date.now() / 1000),
  };

  // Include server-provided nonce for DPoP nonce binding (RFC 9449)
  if (nonce) {
    payload.nonce = nonce;
  }

  // Add access token hash if provided (for API calls)
  if (accessToken) {
    const tokenBytes = new TextEncoder().encode(accessToken);
    const hashBuffer = await crypto.subtle.digest("SHA-256", tokenBytes);
    const hashArray = new Uint8Array(hashBuffer);
    payload.ath = base64UrlEncode(hashArray);
  }

  const encoder = new TextEncoder();
  const headerB64 = base64UrlEncode(encoder.encode(JSON.stringify(header)));
  const payloadB64 = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const signingInput = `${headerB64}.${payloadB64}`;

  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    encoder.encode(signingInput)
  );

  const signatureB64 = base64UrlEncode(new Uint8Array(signature));
  return `${signingInput}.${signatureB64}`;
}

// ───────────────────────────────────────────────────────────────────────────
// 3.2 Media Helpers
// ───────────────────────────────────────────────────────────────────────────

/**
 * Download media from URL and return as Blob with metadata
 *
 * The timeout bounds the WHOLE read: the headers AND the body. A media host
 * that accepts the connection and then stops sending would otherwise hold the
 * worker for as long as the provider is willing to wait, and the worker is the
 * only thing that may settle the outcome.
 */
async function downloadMediaAsBlob(url: string, timeoutMs?: number): Promise<{
  blob: Blob;
  mimeType: string;
  size: number;
}> {
  const response = await fetch(url, timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : undefined);
  if (!response.ok) {
    throw new Error(`Failed to download media (${response.status})`);
  }
  const blob = await response.blob();
  const mimeType = response.headers.get("content-type") || "application/octet-stream";
  return { blob, mimeType, size: blob.size };
}

/**
 * Download media from URL and return as ArrayBuffer with metadata
 */
async function downloadMediaAsArrayBuffer(url: string): Promise<{
  buffer: ArrayBuffer;
  bytes: Uint8Array;
  mimeType: string;
  size: number;
}> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to download media (${response.status})`);
  }
  const mimeType = (response.headers.get("content-type") || "application/octet-stream").split(";")[0];
  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  return { buffer, bytes, mimeType, size: buffer.byteLength };
}

/**
 * Check if a URL points to a video file
 */
function isVideoUrl(url: string): boolean {
  const cleanUrl = url.split("?")[0].toLowerCase();
  if (/\.(mp4|mov|avi|wmv|webm|m4v|mkv|flv|3gp|ogv)$/.test(cleanUrl)) return true;
  if (cleanUrl.includes("/video/upload/")) return true; // Cloudinary video URLs
  return false;
}

/**
 * Compress a Cloudinary image URL on-the-fly so it stays under strict
 * platform limits (Threads 8MB, Instagram 8MB, etc.).
 *
 * Cloudinary accepts transformation segments in the URL path:
 *   https://res.cloudinary.com/<cloud>/image/upload/<transform>/<version>/<path>
 *
 * We inject `q_80,f_jpg` which:
 *   - converts PNG/WEBP → JPEG (much smaller for photographic content)
 *   - applies 80% quality (visually lossless, ~90-95% size reduction for large PNGs)
 *
 * For URLs that already have a transformation segment, we leave them alone.
 * Non-Cloudinary URLs are returned unchanged.
 *
 * Example: 8.27MB PNG → 0.31MB JPEG (96% reduction).
 */
function compressCloudinaryImageUrl(url: string): string {
  if (!url || typeof url !== "string") return url;
  if (!url.includes("res.cloudinary.com")) return url;
  if (!url.includes("/image/upload/")) return url;

  // Already has a transformation segment (anything other than a version
  // immediately after /image/upload/). Detect by checking if the segment
  // right after /image/upload/ starts with "v" followed by digits.
  const afterUpload = url.split("/image/upload/")[1] || "";
  // If the first path segment looks like "v1234567890" (pure version), there
  // is no transformation yet — safe to inject one.
  const firstSegment = afterUpload.split("/")[0] || "";
  const hasExistingTransform = !/^v\d+$/.test(firstSegment) && firstSegment !== "";
  if (hasExistingTransform) return url;

  // Inject `q_80,f_jpg` between /image/upload/ and the version path.
  // Using f_jpg forces JPEG output; q_80 is quality 80 (good balance).
  return url.replace(
    "/image/upload/",
    "/image/upload/q_80,f_jpg/"
  );
}

/**
 * Apply platform-safe image compression to a list of media URLs.
 * Videos are left untouched. Images get Cloudinary compression when available.
 */
function compressMediaUrlsForPlatform(urls: string[]): string[] {
  if (!Array.isArray(urls)) return urls;
  return urls.map((url) => (isVideoUrl(url) ? url : compressCloudinaryImageUrl(url)));
}

/**
 * Check if a URL points to an image file
 */
function isImageUrl(url: string): boolean {
  const cleanUrl = url.split("?")[0].toLowerCase();
  return /\.(jpg|jpeg|png|gif|webp|bmp)$/.test(cleanUrl);
}

// ───────────────────────────────────────────────────────────────────────────
// 3.3 Polling Helpers
// ───────────────────────────────────────────────────────────────────────────

/**
 * Generic polling function with configurable retry logic
 */
async function pollWithRetry<T>(
  checkFn: () => Promise<{ done: boolean; result?: T; error?: string }>,
  options: {
    maxAttempts?: number;
    delayMs?: number;
    backoff?: boolean;
  } = {}
): Promise<T> {
  const { maxAttempts = 30, delayMs = 2000, backoff = false } = options;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const { done, result, error } = await checkFn();

    if (error) {
      throw new Error(error);
    }

    if (done && result !== undefined) {
      return result;
    }

    const delay = backoff ? delayMs * Math.pow(1.5, attempt) : delayMs;
    await new Promise(resolve => setTimeout(resolve, delay));
  }

  throw new Error("Polling timed out");
}

// ───────────────────────────────────────────────────────────────────────────
// 3.4 Webhook Helpers
// ───────────────────────────────────────────────────────────────────────────

/**
 * Send webhook notifications to registered endpoints and per-request webhooks
 */
type AcknowledgedDelivery = {
  requireAcknowledgement: true;
  acknowledgedKeys?: ReadonlySet<string>;
  recordAcknowledgement?: (key: string) => Promise<void>;
};

async function postNotificationWebhook(url: string, request: RequestInit, delivery?: AcknowledgedDelivery): Promise<void> {
  const payload = delivery ? JSON.parse(String(request.body)) as { event: string; data: unknown } : null;
  const deliveryKey = payload ? await hashRequest({ channel: "webhook", url, event: payload.event, postId: (payload.data as Record<string, unknown>).post_id, platform: (payload.data as Record<string, unknown>).platform ?? null, postUrl: (payload.data as Record<string, unknown>).post_url ?? null }) : null;
  if (deliveryKey && delivery?.acknowledgedKeys?.has(deliveryKey)) return;
  const fetcher: typeof fetch = (target, init) => {
    if (!delivery) return fetch(target, init);
    const timeoutMs = followUpTimeoutMs(WORKER_STARTED_AT_MS, Date.now());
    if (timeoutMs <= 0) throw new Error("Final notification delivery budget exhausted");
    const signals = init?.signal ? [init.signal, AbortSignal.timeout(timeoutMs)] : [AbortSignal.timeout(timeoutMs)];
    return fetch(target, { ...init, signal: AbortSignal.any(signals) });
  };
  const response = await postWebhook(url, request, fetcher, { resolveDns: defaultResolveDns });
  if (delivery && !response.ok) throw new Error(`Final notification endpoint returned HTTP ${response.status}`);
  if (deliveryKey) await delivery?.recordAcknowledgement?.(deliveryKey);
}

async function sendWebhookNotifications(
  supabase: SupabaseClient,
  userId: string,
  event: string,
  data: Record<string, unknown>,
  perRequestWebhook?: { url: string; secret?: string },
  delivery?: AcknowledgedDelivery,
): Promise<void> {
  console.log(`Sending webhook notification: ${event} for user ${userId}`);
  const deliveryFailures: unknown[] = [];

  const payload = {
    event,
    timestamp: new Date().toISOString(),
    data
  };

  // Send to per-request webhook if provided
  if (perRequestWebhook?.url) {
    try {
      console.log(`Sending to per-request webhook: ${perRequestWebhook.url}`);
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-Postora-Event": event,
        "X-Postora-Timestamp": payload.timestamp,
        "X-Postora-Delivery-ID": crypto.randomUUID()
      };

      // Add HMAC signature if secret provided
      if (perRequestWebhook.secret) {
        const encoder = new TextEncoder();
        const key = await crypto.subtle.importKey(
          "raw",
          encoder.encode(perRequestWebhook.secret),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"]
        );
        const signature = await crypto.subtle.sign(
          "HMAC",
          key,
          encoder.encode(JSON.stringify(payload))
        );
        const signatureHex = Array.from(new Uint8Array(signature))
          .map(b => b.toString(16).padStart(2, "0"))
          .join("");
        headers["X-Postora-Signature"] = `sha256=${signatureHex}`;
      }

      const validationError = validateWebhookTarget(perRequestWebhook.url);
      if (validationError) {
        if (delivery) throw new Error("Final notification webhook target is unsafe");
        console.warn(`Skipping unsafe per-request webhook: ${perRequestWebhook.url}`);
      } else {
        await postNotificationWebhook(perRequestWebhook.url, {
          method: "POST",
          headers,
          body: JSON.stringify(payload)
        }, delivery);
        console.log("Per-request webhook sent successfully");
      }
    } catch (webhookError) {
      if (delivery) deliveryFailures.push(webhookError);
      else console.error("Failed to send per-request webhook:", webhookError);
    }
  }

  try {
    // Fetch user's registered webhooks
    const { data: settings, error } = await supabase
      .from("app_settings")
      .select("value")
      .like("key", `n8n_webhook_${userId}_%`);

    if (error && delivery) throw new Error(`Could not read final notification subscriptions: ${error.message}`);
    if (error || !settings?.length) {
      console.log("No registered webhooks found for user:", userId);
      if (!delivery) return;
    }

    // Send to all active webhooks that subscribe to this event
    for (const setting of settings ?? []) {
      const webhook = setting.value as {
        webhook_url: string;
        events: string[];
        is_active: boolean;
      };

      if (!webhook.is_active) continue;
      if (!webhook.events.includes(event) && !webhook.events.includes("*")) continue;

      try {
        const validationError = validateWebhookTarget(webhook.webhook_url);
        if (validationError) {
          if (delivery) throw new Error("Registered final notification webhook target is unsafe");
          console.warn(`Skipping unsafe registered webhook: ${webhook.webhook_url}`);
          continue;
        }
        console.log(`Sending to registered webhook: ${webhook.webhook_url}`);
        await postNotificationWebhook(webhook.webhook_url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Postora-Event": event,
            "X-Postora-Timestamp": payload.timestamp
          },
          body: JSON.stringify(payload)
        }, delivery);
      } catch (webhookError) {
        if (delivery) deliveryFailures.push(webhookError);
        else console.error("Failed to send webhook:", webhookError);
      }
    }
  } catch (error) {
    if (delivery) deliveryFailures.push(error);
    else console.error("Error sending webhook notifications:", error);
  }
  if (deliveryFailures.length > 0) throw deliveryFailures[0];
}

// ───────────────────────────────────────────────────────────────────────────
// 3.5 Background Task Helpers
//
// The in-memory TikTok status poller is gone. It stopped at the first error
// code and died with the worker, so a lost webhook left the post in
// `processing` for ever, and a status error after a completed upload was
// stored as a failed result with no publish id - the false failure this path
// exists to remove. The durable attempt row, the recovery pass and the
// webhook settle it now
// (docs/superpowers/plans/2026-12-16-tiktok-false-failure-durable-publish-id.md).
// ───────────────────────────────────────────────────────────────────────────

// ───────────────────────────────────────────────────────────────────────────
// 3.6 Email Notification Helper
// ───────────────────────────────────────────────────────────────────────────

interface PlatformResult {
  platform: string;
  status: string;
  platform_post_url?: string;
  error_message?: string;
}

/**
 * Send failure email notification to user (if enabled)
 */
async function sendFailureEmailNotification(
  supabase: SupabaseClient,
  userId: string,
  caption: string,
  platformResults: PlatformResult[],
  delivery?: AcknowledgedDelivery,
): Promise<void> {
  const deliveryKey = delivery ? await hashRequest({ channel: "failure_email", userId }) : null;
  if (deliveryKey && delivery?.acknowledgedKeys?.has(deliveryKey)) return;
  const acknowledge = async () => {
    if (deliveryKey) await delivery?.recordAcknowledgement?.(deliveryKey);
  };
  try {
    console.log(`[Email] Checking if failure email should be sent for user ${userId}`);

    // Check admin-level global toggle for user post failure emails
    const { data: settingRow, error: settingError } = await supabase
      .from("app_settings")
      .select("value")
      .eq("key", "user_email_post_failure")
      .maybeSingle();

    if (settingError && delivery) throw new Error(`Could not read final notification email policy: ${settingError.message}`);
    if (settingRow) {
      const parsed = typeof settingRow.value === "string" ? JSON.parse(settingRow.value) : settingRow.value;
      if (parsed === false) {
        console.log("[Email] Post failure emails globally disabled by admin, skipping");
        await acknowledge();
        return;
      }
    }

    // Check if user has email notifications enabled
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("email_notifications_enabled")
      .eq("id", userId)
      .single();

    if (profileError) {
      if (delivery) throw new Error(`Could not read final notification email preferences: ${profileError.message}`);
      console.error("[Email] Could not fetch user profile:", profileError);
      return;
    }

    // Only send if user explicitly opted in (null and false both mean disabled)
    const emailEnabled = profile?.email_notifications_enabled === true;

    if (!emailEnabled) {
      console.log("[Email] Email notifications disabled for user, skipping");
      await acknowledge();
      return;
    }

    // Separate failed and successful platforms
    const failedPlatforms = platformResults
      .filter(r => r.status === "failed")
      .map(r => ({ platform: r.platform, error: r.error_message || "Unknown error" }));

    const successPlatforms = platformResults
      .filter(r => r.status === "success")
      .map(r => r.platform);

    if (failedPlatforms.length === 0) {
      console.log("[Email] No failed platforms, skipping email");
      return;
    }

    console.log(`[Email] Sending failure email: ${failedPlatforms.length} failed, ${successPlatforms.length} succeeded`);

    // Call the send-subscription-email function
    const { data: emailData, error: invokeError } = await supabase.functions.invoke("send-subscription-email", {
      body: {
        type: "post_failed",
        user_id: userId,
        data: {
          caption,
          failed_platforms: failedPlatforms,
          success_platforms: successPlatforms,
        },
      },
    });

    if (invokeError) {
      if (delivery) throw invokeError;
      console.error("[Email] Failed to invoke email function:", invokeError);
    } else if (delivery && (!emailData || typeof emailData !== "object" || (emailData as Record<string, unknown>).success !== true)) {
      throw new Error("Email function did not acknowledge delivery or an authorized opt-out");
    } else if (emailData && typeof emailData === "object" && (emailData as Record<string, unknown>).success === false) {
      const message = (emailData as Record<string, unknown>).message || "Email delivery failed";
      if (delivery) throw new Error(`Email function reported failure: ${message}`);
      console.error("[Email] Email function reported failure:", emailData);
    } else {
      await acknowledge();
      console.log("[Email] Failure notification email sent successfully");
    }
  } catch (error) {
    if (delivery) throw error;
    console.error("[Email] Error sending failure notification:", error);
  }
}

/**
 * Step 6: tell the user and their webhooks that the post is final (non-blocking). Used by the
 * run that finishes the post, whether that is the first run, a resumed run, or one that gave a
 * deferred account up: whoever makes the post terminal reports all of it.
 */
function sendFinalNotifications(
  supabase: SupabaseClient,
  post: PostData,
  finalStatus: string,
  platformResults: PlatformResultSummary[],
  hasFailed: boolean,
): void {
  const webhookEvent = finalStatus === "completed" ? "post.completed" : "post.failed";
  const webhookData = {
    post_id: post.id,
    caption: post.caption,
    platforms: post.platforms,
    status: finalStatus,
    // The legacy per-platform map, plus platform_results_list with one entry per row.
    ...buildWebhookResults(platformResults),
  };

  // Extract per-request webhook configuration from post metadata
  const perRequestWebhook = post.metadata?.webhook_url ? {
    url: post.metadata.webhook_url as string,
    secret: post.metadata.webhook_secret as string | undefined
  } : undefined;

  // Use EdgeRuntime.waitUntil for non-blocking webhook delivery
  if (typeof EdgeRuntime !== "undefined" && EdgeRuntime.waitUntil) {
    EdgeRuntime.waitUntil(sendWebhookNotifications(supabase, post.user_id, webhookEvent, webhookData, perRequestWebhook));

    // Also send individual post.published events for each successful platform
    for (const result of platformResults) {
      if (result.status === "success" && result.platform_post_url) {
        EdgeRuntime.waitUntil(sendWebhookNotifications(supabase, post.user_id, "post.published", {
          post_id: post.id,
          platform: result.platform,
          post_url: result.platform_post_url,
          caption: post.caption
        }, perRequestWebhook));
      }
    }
    // Send email notification for failed posts (non-blocking)
    if (hasFailed) {
      EdgeRuntime.waitUntil(sendFailureEmailNotification(supabase, post.user_id, post.caption || "", platformResults));
    }
  } else {
    // Fallback: send synchronously but don't block response
    sendWebhookNotifications(supabase, post.user_id, webhookEvent, webhookData, perRequestWebhook).catch(console.error);

    // Send email notification for failed posts
    if (hasFailed) {
      sendFailureEmailNotification(supabase, post.user_id, post.caption || "", platformResults).catch(console.error);
    }
  }
}

async function dispatchFinalNotifications(
  supabase: SupabaseClient,
  post: PostData,
  finalStatus: string,
  platformResults: PlatformResultSummary[],
  hasFailed: boolean,
  delivery: AcknowledgedDelivery,
): Promise<void> {
  const webhookEvent = finalStatus === "completed" ? "post.completed" : "post.failed";
  const webhookData = {
    post_id: post.id,
    caption: post.caption,
    platforms: post.platforms,
    status: finalStatus,
    ...buildWebhookResults(platformResults),
  };

  const perRequestWebhook = post.metadata?.webhook_url ? {
    url: post.metadata.webhook_url as string,
    secret: post.metadata.webhook_secret as string | undefined,
  } : undefined;

  const tasks: Promise<unknown>[] = [
    sendWebhookNotifications(supabase, post.user_id, webhookEvent, webhookData, perRequestWebhook, delivery),
  ];

  if (typeof (globalThis as Record<string, unknown>).EdgeRuntime !== "undefined" && typeof (globalThis as { EdgeRuntime?: { waitUntil?: unknown } }).EdgeRuntime?.waitUntil === "function") {
    for (const result of platformResults) {
      if (result.status === "success" && result.platform_post_url) {
        tasks.push(
          sendWebhookNotifications(supabase, post.user_id, "post.published", {
            post_id: post.id,
            platform: result.platform,
            post_url: result.platform_post_url,
            caption: post.caption,
          }, perRequestWebhook, delivery)
        );
      }
    }
  }

  if (hasFailed) {
    tasks.push(sendFailureEmailNotification(supabase, post.user_id, post.caption || "", platformResults, delivery));
  }

  const delivered = await Promise.allSettled(tasks);
  const failed = delivered.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failed) throw failed.reason;
}

/**
 * Announce a final post once. Every path that makes a post final (the first run, a resumed run,
 * a given-up account) goes through here: the claim is atomic, so two runs that settle the last
 * rows at the same moment cannot both send. Returns whether this run sent.
 */
async function scrubSettledPostCaptionForPost(
  supabase: SupabaseClient,
  postId: string,
): Promise<boolean> {
  return await scrubSettledPostCaptionInDb(
    {
      readPostRow: async (id) =>
        await supabase
          .from("posts")
          .select("status, metadata")
          .eq("id", id)
          .maybeSingle(),
      updatePostMetadata: async (id, metadata, expectedStatus) => {
        let query = supabase
          .from("posts")
          .update({ metadata })
          .eq("id", id);
        query = expectedStatus
          ? query.eq("status", expectedStatus)
          : query.in("status", ["completed", "partial", "failed"]);
        return await query;
      },
    },
    postId,
  );
}

/**
 * Announce a final post once. Every path that makes a post final (the first run, a resumed run,
 * a given-up account) goes through here: the claim is atomic, so two runs that settle the last
 * rows at the same moment cannot both send.
 *
 * `settled` says the notification is delivered, was already delivered, or is owned by a managed
 * or legacy path, so nobody has to deliver it again. It is false when the notification was
 * neither sent nor owned: that notification still has to be delivered later.
 */
async function announceFinalPost(
  supabase: SupabaseClient,
  post: PostData,
  finalStatus: string,
  platformResults: PlatformResultSummary[],
  hasFailed: boolean,
  imageFence?: { processingStartedAt: string; content: Record<string, unknown> },
): Promise<{ notified: boolean; settled: boolean }> {
  if (imageFence) {
    const claim = await claimThreadsImageNotification(
      supabase,
      post.id,
      imageFence.processingStartedAt,
      finalStatus,
      imageFence.content,
    );
    if (!claim.claimed || !claim.claimId) {
      await writeLogRow(supabase, {
        level: claim.error ? "warn" : "info", category: "post", source: "process-post", user_id: post.user_id,
        message: "Threads image final notification claim was refused; no notice was sent",
        metadata: { event: "threads_image_notification_claim_refused", post_id: post.id, reason: claim.error ?? "already claimed" },
      });
      return { notified: false, settled: false };
    }
    try {
      if (!claim.authorizedPlatformPostIds?.length || !claim.authorizedPlatformPostStatuses) {
        await writeLogRow(supabase, {
          level: "error", category: "post", source: "process-post", user_id: post.user_id,
          message: "Threads image notification withheld because its leased result scope is missing",
          metadata: { event: "threads_image_notification_invalid_scope", post_id: post.id },
        });
        return { notified: false, settled: false };
      }
      {
        const outcome = await readPostOutcome(
          postReaderFor(supabase, claim.authorizedPlatformPostIds, claim.authorizedPlatformPostStatuses, imageFence),
          post.id,
          { results: platformResults, hasSuccess: finalStatus === "completed", hasFailed },
        );
        if (outcome.kind !== "terminal" || outcome.degraded || outcome.status !== finalStatus) {
          await writeLogRow(supabase, {
            level: "error", category: "post", source: "process-post", user_id: post.user_id,
            message: "Threads image notification withheld because its leased result rows changed or could not be completely read",
            metadata: { event: "threads_image_notification_read_degraded", post_id: post.id },
          });
          return { notified: false, settled: false };
        }
        platformResults = outcome.results;
        hasFailed = outcome.hasFailed;
      }
      const acknowledgedKeys = new Set(claim.acknowledgedDeliveryKeys ?? []);
      const delivery: AcknowledgedDelivery = {
        requireAcknowledgement: true,
        acknowledgedKeys,
        recordAcknowledgement: async (key) => {
          const { data: recorded, error } = await supabase.rpc("ack_threads_image_notification_delivery", {
            p_post_id: post.id, p_expected_processing_started_at: imageFence.processingStartedAt,
            p_claim_id: claim.claimId!, p_delivery_key: key,
          });
          if (error || recorded !== true) throw new Error("Notification destination acknowledgement could not be persisted");
          acknowledgedKeys.add(key);
        },
      };
      await dispatchFinalNotifications(supabase, post, finalStatus, platformResults, hasFailed, delivery);
      const confirmed = await confirmThreadsImageNotification(
        supabase,
        post.id,
        imageFence.processingStartedAt,
        finalStatus,
        imageFence.content,
        claim.claimId,
      );
      if (!confirmed.confirmed) {
        await writeLogRow(supabase, {
          level: "error", category: "post", source: "process-post", user_id: post.user_id,
          message: "Threads image notification delivery could not be confirmed; intent retained",
          metadata: { event: "threads_image_notification_confirmation_refused", post_id: post.id, reason: confirmed.error },
        });
        return { notified: false, settled: false };
      }
      await scrubSettledPostCaptionForPost(supabase, post.id);
      return { notified: true, settled: true };
    } catch (err) {
      const deliveryError = (err instanceof Error ? err.message : "Unknown notification delivery failure")
        .replace(/https?:\/\/\S+/gi, "[redacted URL]")
        .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
        .slice(0, 500);
      const logError = await writeLogRow(supabase, {
        level: "error", category: "post", source: "process-post", user_id: post.user_id,
        message: "Threads image final notification delivery failed; intent retained for recovery",
        metadata: {
          event: "threads_image_notification_delivery_failed", post_id: post.id,
          notification_claim_id: claim.claimId, attempt_started_at: imageFence.processingStartedAt,
          delivery_error: deliveryError,
        },
      });
      if (logError) console.error("Threads image notification diagnostic could not be persisted:", logError);
      return { notified: false, settled: false };
    }
  }

  const claim = await claimFinalNotification(supabase, post.id);
  if (claim.reason === "legacy_candidate") {
    const response = await handleNotificationOnly(supabase, post.id);
    const receipt = await response.json();
    return { notified: response.ok && receipt.notification_scheduled === true, settled: true };
  }
  if (claim.reason) {
    await writeLogRow(supabase, {
      level: claim.error ? "warn" : "info", category: "post", source: "process-post", user_id: post.user_id,
      message: claim.reason === "managed_intent" ? "Managed image notification remains owned by its fenced reconciler" : "Final notification withheld because its current ownership could not be established",
      metadata: { event: "final_notification_claim_refused", post_id: post.id, reason: claim.reason, error: claim.error },
    });
    // A managed intent owns the notification; an unreadable or missing post does not.
    const settled = claim.reason === "managed_intent";
    return { notified: false, settled };
  }
  if (claim.error) {
    // Only marker UPDATE errors follow a successful legacy ownership read.
    // Unknown/missing ownership and managed refusals returned above.
    await writeLogRow(supabase, {
      level: "warn", category: "post", source: "process-post", user_id: post.user_id,
      message: "Legacy notification marker unavailable; attempting best-effort delivery",
      metadata: { event: "legacy_notification_claim_error", post_id: post.id, reason: claim.error },
    });
  } else if (!claim.claimed) {
    console.log(`[process-post] post ${post.id} was already announced; not sending again`);
    await scrubSettledPostCaptionForPost(supabase, post.id);
    return { notified: false, settled: true };
  }
  await scrubSettledPostCaptionForPost(supabase, post.id);
  sendFinalNotifications(supabase, post, finalStatus, platformResults, hasFailed);
  return { notified: true, settled: true };
}

/** The reads readPostOutcome needs, against the service-role client. */
function postReaderFor(
  supabase: SupabaseClient,
  authorizedPlatformPostIds?: string[] | null,
  expectedStatuses?: Record<string, string>,
  imageFence?: { processingStartedAt: string; content: Record<string, unknown> },
  requiredTerminalPlatformPostIds?: string[],
  requireExactRowCount = false,
): PostReader {
  return {
    postStatus: async (postId) => {
      const result = await supabase.from("posts").select(imageFence ? "*" : "status").eq("id", postId).maybeSingle();
      if (!result.error && result.data && imageFence) {
        const current = result.data as PostData;
        const expectedContent = {
          ...imageFence.content,
          metadata: normalizeThreadsInternalMetadata(imageFence.content.metadata as Record<string, unknown> | null | undefined),
        };
        if (Date.parse(current.processing_started_at ?? "") !== Date.parse(imageFence.processingStartedAt) ||
          await hashRequest(threadsImageContentFence(current)) !== await hashRequest(expectedContent)) {
          return { data: null, error: { message: "Managed notification attempt or content changed before dispatch" } };
        }
      }
      return result;
    },
    platformRows: async (postId) => {
      let query = supabase
        .from("platform_posts")
        .select(
          "id, platform, status, platform_post_url, error_message, story_on_reel:response_data->story_recorded_on_reel_row",
          requireExactRowCount ? { count: "exact" } : undefined,
        )
        .eq("post_id", postId);
      if (Array.isArray(authorizedPlatformPostIds)) {
        if (authorizedPlatformPostIds.length === 0) {
          return { data: [], error: null };
        }
        query = query.in("id", authorizedPlatformPostIds);
      }
      const res = await query.order("created_at");
      if (res.error) return res;
      if (Array.isArray(authorizedPlatformPostIds)) {
        const returnedIds = new Set((res.data ?? []).map((r: { id: string }) => r.id));
        const expectedIds = new Set(authorizedPlatformPostIds);
        if (expectedIds.size !== authorizedPlatformPostIds.length || returnedIds.size !== expectedIds.size || (res.data ?? []).length !== expectedIds.size ||
          !authorizedPlatformPostIds.every((id) => returnedIds.has(id)) ||
          (res.data ?? []).some((row: { id: string; status: string }) =>
            !["success", "failed"].includes(row.status) || (expectedStatuses && expectedStatuses[row.id] !== row.status))) {
          return {
            data: null,
            error: {
              message: `Authorized platform post rows could not be completely read (expected ${authorizedPlatformPostIds.length}, got ${returnedIds.size})`,
              details: "",
              hint: "",
              code: "PGRST_DEGRADED_ROW_SET",
            },
          };
        }
      }
      if (requireExactRowCount) {
        const rows = (res.data ?? []) as Array<{ status?: unknown }>;
        if (
          typeof res.count !== "number" ||
          rows.length !== res.count ||
          rows.some((r) => r.status !== "success" && r.status !== "failed")
        ) {
          return {
            data: null,
            error: {
              message: `Platform post row list count mismatch or non-terminal sibling (count=${res.count}, got=${rows.length})`,
              details: "",
              hint: "",
              code: "PGRST_INCOMPLETE_TERMINAL_ROW_SET",
            },
          };
        }
      }
      if (requiredTerminalPlatformPostIds && requiredTerminalPlatformPostIds.length > 0) {
        const rowsById = new Map<string, string>();
        for (const row of (res.data ?? []) as Array<{ id?: unknown; status?: unknown }>) {
          if (typeof row.id === "string" && typeof row.status === "string") {
            rowsById.set(row.id, row.status);
          }
        }
        const missingOrNonTerminal = requiredTerminalPlatformPostIds.some((id) => {
          const status = rowsById.get(id);
          return status !== "success" && status !== "failed";
        });
        if (missingOrNonTerminal) {
          return {
            data: null,
            error: {
              message: `Required terminal platform post rows missing from result set (required ${requiredTerminalPlatformPostIds.length}, got ${rowsById.size})`,
              details: "",
              hint: "",
              code: "PGRST_INCOMPLETE_TERMINAL_ROW_SET",
            },
          };
        }
      }
      return res;
    },
  };
}

function imageAttemptFence(
  deferral: ResumeContext["deferral"],
  responseData: Record<string, unknown> | null,
): { processingStartedAt: string; content: Record<string, unknown> } | undefined {
  const content = responseData?.content_fence;
  if (deferral.media_type !== "IMAGE" || !deferral.attempt_started_at ||
    !content || typeof content !== "object" || Array.isArray(content)) return undefined;
  return { processingStartedAt: deferral.attempt_started_at, content: content as Record<string, unknown> };
}

/**
 * Whether two lease strings name the same instant.
 *
 * PostgreSQL renders a timestamp with an offset and the worker renders one in
 * UTC, so the same lease can arrive in two spellings. The comparison accepts
 * either the exact string or the same moment in time.
 */
function sameDeferredLease(expected: string, actual: string | null | undefined): boolean {
  if (typeof actual !== "string" || !actual) return false;
  if (expected === actual) return true;
  const expectedMs = Date.parse(expected);
  const actualMs = Date.parse(actual);
  return Number.isFinite(expectedMs) && Number.isFinite(actualMs) && expectedMs === actualMs;
}

/**
 * Takes the exclusive execution owner of a Threads carousel resume.
 *
 * Two resumes that share one reconciliation lease would both publish the
 * container, so the row is claimed before any container is created or polled.
 * A lease that is gone, a row another run owns, and an unreadable row all end
 * the run before it reaches the provider.
 */
async function claimThreadsCarouselExecution(
  supabase: SupabaseClient,
  args: {
    userId: string;
    postId: string;
    platformPostId: string;
    deferral: Deferral;
    now: () => Date;
  },
): Promise<
  | { ok: true; deferral: Deferral; responseData: Record<string, unknown> }
  | { ok: false; response: Response }
> {
  const leaseEndMs = Date.parse(args.deferral.claimed_until ?? "");
  if (!args.deferral.claimed_until || !Number.isFinite(leaseEndMs) || leaseEndMs <= args.now().getTime()) {
    await logThreadsCarouselRefusal(supabase, {
      userId: args.userId,
      postId: args.postId,
      platformPostId: args.platformPostId,
      event: "threads_carousel_lease_missing",
      message: "Threads carousel resume refused without an active reconciliation lease",
      phase: "carousel_execution_claim",
    });
    return {
      ok: false,
      response: createErrorResponse("Threads carousel checkpoint has no active reconciliation lease; retry shortly.", 503),
    };
  }
  const claim = await claimDeferredExecution(supabase, args.platformPostId, args.deferral, args.now);
  if (claim.ok) return { ok: true, deferral: claim.deferral, responseData: claim.responseData };
  if (claim.reason === "already_owned") {
    // Another run owns this lease. It keeps going, so this one waits.
    const logError = await writeLogRow(supabase, {
      level: "info", category: "post", source: "process-post", user_id: args.userId,
      message: "Threads carousel resume refused because the execution lease is already owned",
      metadata: { event: "threads_carousel_execution_refused", post_id: args.postId, platform_post_id: args.platformPostId },
    });
    if (logError) console.error("Threads carousel execution refusal log failed:", logError);
    return {
      ok: false,
      response: createJsonResponse({ success: true, status: "processing", reason: "another execution owns this lease" }),
    };
  }
  await logThreadsCarouselRefusal(supabase, {
    userId: args.userId,
    postId: args.postId,
    platformPostId: args.platformPostId,
    event: claim.reason === "ownership_lost" ? "threads_carousel_lease_missing" : "threads_carousel_execution_unavailable",
    message: claim.reason === "ownership_lost"
      ? "Threads carousel resume refused because the reconciliation lease is no longer its own"
      : "Threads carousel execution claim unavailable; no provider call was made",
    phase: "carousel_execution_claim",
  });
  return {
    ok: false,
    response: createErrorResponse("Threads carousel execution could not be claimed. Retry shortly.", 503),
  };
}

/**
 * The log rows of a refused Threads carousel resume.
 *
 * The specific event says why the run stopped, the ownership row says the row
 * is now another worker's to finish, and the checkpoint row is the audit trail
 * that no publish was started and the pending state was retained.
 */
async function logThreadsCarouselRefusal(
  supabase: SupabaseClient,
  args: {
    userId: string;
    postId: string;
    platformPostId: string;
    event: string;
    message: string;
    phase: string;
  },
): Promise<void> {
  const refusal = await writeLogRow(supabase, {
    level: "warn", category: "post", source: "process-post", user_id: args.userId,
    message: args.message,
    metadata: { event: args.event, post_id: args.postId, platform_post_id: args.platformPostId },
  });
  if (refusal) console.error(`${args.event} log failed:`, refusal);
  const ownership = await writeLogRow(
    supabase,
    deferredSettlementOwnershipLostLog(args.userId, args.postId, args.platformPostId, { phase: args.phase }),
  );
  if (ownership) console.error("Threads carousel ownership refusal log failed:", ownership);
  const checkpoint = await writeLogRow(supabase, {
    level: "error", category: "post", source: "process-post", user_id: args.userId,
    message: "Threads container checkpoint unavailable; no new publish was started and pending state was retained",
    metadata: { event: "threads_checkpoint_refused", post_id: args.postId, platform_post_id: args.platformPostId },
  });
  if (checkpoint) console.error("Threads checkpoint refusal log failed:", checkpoint);
}

function applyCandidateLessRetryCasFilters<
  T extends { eq(column: string, value: string): T; is(column: string, value: null): T },
>(query: T, responseData: Record<string, unknown>): T {
  let current = query.eq("response_data", JSON.stringify(responseData));
  const rawRetry = responseData[CANDIDATE_LESS_RETRY_KEY];
  if (rawRetry === undefined || rawRetry === null) {
    return current.is(`response_data->${CANDIDATE_LESS_RETRY_KEY}`, null);
  }
  if (typeof rawRetry === "object" && !Array.isArray(rawRetry)) {
    const record = rawRetry as Record<string, unknown>;
    current = typeof record.attempts === "number" && Number.isFinite(record.attempts)
      ? current.eq(`response_data->${CANDIDATE_LESS_RETRY_KEY}->>attempts`, String(record.attempts))
      : current.is(`response_data->${CANDIDATE_LESS_RETRY_KEY}->>attempts`, null);
    current = typeof record.claimed_until === "string" && record.claimed_until.length > 0
      ? current.eq(`response_data->${CANDIDATE_LESS_RETRY_KEY}->>claimed_until`, record.claimed_until)
      : current.is(`response_data->${CANDIDATE_LESS_RETRY_KEY}->>claimed_until`, null);
  }
  return current;
}

/**
 * Records a withheld terminal notification so a later pass can deliver it.
 *
 * The state lives on the platform_posts row: posts.metadata is normalized by a
 * fixed key list, so a key of its own would be dropped on the next write.
 * Transient read/write failures retry briefly and fail closed (return withheld:
 * true) so callers answer 503 instead of silently dropping an undelivered
 * terminal notification; when no schedule could be confirmed stored, `unpersisted`
 * tells a reconciler resume caller to re-POST immediately within the run.
 */
async function persistCandidateLessNotificationRetry(
  supabase: SupabaseClient,
  post: PostData,
  platformPostId: string,
  nowMs: number,
  knownResponseData?: Record<string, unknown> | null,
): Promise<{ withheld: boolean; unpersisted?: boolean }> {
  if (hasManagedNotificationRecovery(post)) return { withheld: false };
  const MAX_ATTEMPTS = 3;
  let loggedGiveUp = false;
  let observedExistingSchedule = Boolean(
    knownResponseData && readCandidateLessNotificationRetry(knownResponseData) !== null,
  );
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { data: row, error: readError } = await supabase
      .from("platform_posts")
      .select("id, status, response_data")
      .eq("id", platformPostId)
      .maybeSingle();
    if (readError) {
      console.error("Candidate-less notification retry state could not be read:", readError.message);
      if (attempt < MAX_ATTEMPTS - 1) {
        await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
        continue;
      }
      if (knownResponseData && typeof knownResponseData === "object" && !Array.isArray(knownResponseData)) {
        const fallbackPrevious = readCandidateLessNotificationRetry(knownResponseData);
        const fallbackNext = nextCandidateLessNotificationRetry(fallbackPrevious, nowMs);
        if (Date.parse(fallbackNext.give_up_at) > nowMs) {
          const { data: fallbackUpdated, error: fallbackWriteError } = await applyCandidateLessRetryCasFilters(
            supabase
              .from("platform_posts")
              .update({ response_data: { ...knownResponseData, [CANDIDATE_LESS_RETRY_KEY]: fallbackNext } })
              .eq("id", platformPostId)
              .in("status", ["success", "failed"]),
            knownResponseData,
          ).select("id");
          if (!fallbackWriteError && (fallbackUpdated ?? []).length === 1) {
            return { withheld: true };
          }
        }
      }
      break;
    }
    if (!row) return { withheld: false };
    if (row.status !== "success" && row.status !== "failed") return { withheld: false };
    const responseData = (row.response_data ?? {}) as Record<string, unknown>;
    const previous = readCandidateLessNotificationRetry(responseData);
    if (previous !== null) observedExistingSchedule = true;
    const next = nextCandidateLessNotificationRetry(previous, nowMs);
    if (Date.parse(next.give_up_at) <= nowMs) {
      // Bounded: the notification is given up on and the schedule is cleared, so
      // the row cannot spin forever.
      if (!loggedGiveUp) {
        const logError = await writeLogRow(supabase, {
          level: "error", category: "post", source: "process-post", user_id: post.user_id,
          message: "Terminal notification was withheld for too long and is given up on",
          metadata: {
            event: "candidate_less_notification_given_up",
            post_id: post.id,
            platform_post_id: platformPostId,
            attempts: next.attempts,
          },
        });
        if (logError) console.error("Candidate-less notification give-up log failed:", logError);
        loggedGiveUp = true;
      }
      const cleared = await clearCandidateLessNotificationRetry(supabase, platformPostId, responseData);
      return { withheld: !cleared };
    }
    const { data: updatedRows, error: writeError } = await applyCandidateLessRetryCasFilters(
      supabase
        .from("platform_posts")
        .update({ response_data: { ...responseData, [CANDIDATE_LESS_RETRY_KEY]: next } })
        .eq("id", platformPostId)
        .eq("status", row.status),
      responseData,
    ).select("id");
    if (writeError) {
      console.error("Candidate-less notification retry state could not be stored:", writeError.message);
      if (attempt < MAX_ATTEMPTS - 1) {
        await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
        continue;
      }
      break;
    }
    if ((updatedRows ?? []).length === 1) return { withheld: true };
  }
  console.error("Candidate-less notification retry state could not be stored after retries");
  if (!observedExistingSchedule) {
    const logError = await writeLogRow(supabase, {
      level: "error",
      category: "post",
      source: "process-post",
      user_id: post.user_id,
      message: "Withheld terminal notification retry marker could not be persisted",
      metadata: {
        event: "candidate_less_notification_retry_unpersisted",
        post_id: post.id,
        platform_post_id: platformPostId,
      },
    });
    if (logError) console.error("Candidate-less notification unpersisted log failed:", logError);
    return { withheld: true, unpersisted: true };
  }
  return { withheld: true };
}

/**
 * Clears the retry state of a notification that no longer has to be delivered.
 *
 * The row is only read when it is known to carry the state, so a delivered
 * notification costs no extra read.
 */
async function clearCandidateLessNotificationRetry(
  supabase: SupabaseClient,
  platformPostId: string,
  knownResponseData: Record<string, unknown> | null | undefined,
): Promise<boolean> {
  if (!knownResponseData || readCandidateLessNotificationRetry(knownResponseData) === null) return true;
  const MAX_ATTEMPTS = 3;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { data: row, error: readError } = await supabase
      .from("platform_posts")
      .select("id, status, response_data")
      .eq("id", platformPostId)
      .maybeSingle();
    if (readError) {
      console.error("Candidate-less notification retry state could not be read for clear:", readError.message);
      return false;
    }
    if (!row) return true;
    const responseData = (row.response_data ?? {}) as Record<string, unknown>;
    if (readCandidateLessNotificationRetry(responseData) === null && !(CANDIDATE_LESS_RETRY_KEY in responseData)) {
      return true;
    }
    const nextResponseData = { ...responseData };
    delete nextResponseData[CANDIDATE_LESS_RETRY_KEY];
    const { data: updatedRows, error: writeError } = await applyCandidateLessRetryCasFilters(
      supabase
        .from("platform_posts")
        .update({ response_data: nextResponseData })
        .eq("id", platformPostId)
        .eq("status", String(row.status)),
      responseData,
    ).select("id");
    if (writeError) {
      console.error("Candidate-less notification retry state could not be cleared:", writeError.message);
      return false;
    }
    if ((updatedRows ?? []).length === 1) return true;
  }
  console.error("Candidate-less notification retry state could not be cleared after concurrent updates");
  return false;
}

function withheldNotificationResponse(
  finished: { notified: boolean; notificationWithheld?: boolean; notificationRetryUnpersisted?: boolean },
): Response | null {
  if (!finished.notified && finished.notificationWithheld) {
    return createJsonResponse(
      {
        error: "Terminal notification is still withheld; the result set could not be read completely.",
        ...(finished.notificationRetryUnpersisted ? { retryable_notification_unpersisted: true } : {}),
      },
      503,
    );
  }
  return null;
}

/**
 * After a resumed run settled a deferred account (or gave it up): where the post stands, and,
 * when this settle made it final, its notifications. A post that cannot be read is logged as an
 * error, never treated as unfinished, so a lost notification leaves a trace.
 */
async function finishDeferredPost(
  supabase: SupabaseClient,
  post: PostData,
  platformPostId: string,
  thisRun: { results: PlatformResultSummary[]; hasSuccess: boolean; hasFailed: boolean },
  options?: {
    imageFence?: { processingStartedAt: string; content: Record<string, unknown> };
    requireReadableResults?: boolean;
    knownTerminalPlatformPostIds?: string[];
    /** The row as it was read, so a retry state can be cleared without another read. */
    platformPostResponseData?: Record<string, unknown> | null;
    nowMs?: number;
  },
): Promise<{
  finalStatus: string;
  notified: boolean;
  notificationWithheld?: boolean;
  notificationRetryUnpersisted?: boolean;
}> {
  const currentNowMs = options?.nowMs ?? Date.now();
  const imageFence = options?.imageFence;
  let imageFinalization: {
    status: string;
    stale: boolean;
    notify: boolean;
    authorizedPlatformPostIds?: string[];
  } | null = null;
  if (imageFence) {
    const { data: finalized, error: finalizationError } = await supabase.rpc("finalize_threads_image_attempt", {
      p_post_id: post.id,
      p_expected_processing_started_at: imageFence.processingStartedAt,
      p_expected_content: imageFence.content,
    });
    const finalization = finalized as {
      status?: unknown;
      stale?: unknown;
      notify?: unknown;
      authorized_platform_post_ids?: unknown;
      reason?: unknown;
    } | null;
    if (finalizationError || typeof finalization?.status !== "string" ||
      typeof finalization.stale !== "boolean" || typeof finalization.notify !== "boolean") {
      const logError = await writeLogRow(supabase, {
        level: "error", category: "post", source: "process-post", user_id: post.user_id,
        message: "Threads image final notification fence could not be confirmed; no notice was sent",
        metadata: { event: "threads_image_finalization_unavailable", post_id: post.id, platform_post_id: platformPostId },
      });
      if (logError) console.error("Threads image finalization refusal log failed:", logError);
      return { finalStatus: "processing", notified: false };
    }
    if (finalization.reason === "fanout_not_closed") {
      await writeLogRow(supabase, { level: "warn", category: "post", source: "process-post", user_id: post.user_id,
        message: "Threads image completion withheld until the original multi-result fanout is proven",
        metadata: { event: "threads_image_fanout_unconfirmed", post_id: post.id, platform_post_id: platformPostId } });
      return { finalStatus: finalization.status, notified: false };
    }
    let authorizedIds: string[] | undefined = undefined;
    if (Array.isArray(finalization.authorized_platform_post_ids)) {
      authorizedIds = finalization.authorized_platform_post_ids.filter((id): id is string => typeof id === "string");
    } else {
      const metadata = (post.metadata ?? {}) as Record<string, unknown>;
      const intent = metadata.final_notification_intent as Record<string, unknown> | undefined;
      if (intent && Array.isArray(intent.authorized_platform_post_ids)) {
        authorizedIds = intent.authorized_platform_post_ids.filter((id): id is string => typeof id === "string");
      }
    }
    imageFinalization = {
      status: finalization.status,
      stale: finalization.stale,
      notify: finalization.notify,
      authorizedPlatformPostIds: authorizedIds,
    };
    const metadata = (post.metadata ?? {}) as Record<string, unknown>;
    const unconfirmedNotification =
      metadata.final_notification_intent &&
      typeof metadata.final_notification_intent === "object" &&
      (metadata.final_notification_intent as Record<string, unknown>).notified === false;

    if (imageFinalization.stale || imageFinalization.status === "processing" ||
        (!imageFinalization.notify && !unconfirmedNotification)) {
      return { finalStatus: imageFinalization.status, notified: false };
    }
  }

  let requiredIds: string[] | undefined = undefined;
  let requireExactRowCount = false;
  if (!imageFinalization && options?.requireReadableResults) {
    const idSet = new Set<string>([platformPostId]);
    for (const id of options.knownTerminalPlatformPostIds ?? []) {
      if (typeof id === "string" && id.length > 0) idSet.add(id);
    }
    let hasClosedCandidateScope = false;
    const candidate = (post.metadata as Record<string, unknown> | null | undefined)?.legacy_notification_candidate;
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      const candObj = candidate as Record<string, unknown>;
      if (candObj.fanout_closed === true) {
        hasClosedCandidateScope = true;
        for (const field of ["exact_platform_post_ids", "retained_platform_post_ids"] as const) {
          const list = candObj[field];
          if (Array.isArray(list)) {
            for (const id of list) {
              if (typeof id === "string" && id.length > 0) idSet.add(id);
            }
          }
        }
      }
    }
    requiredIds = Array.from(idSet);
    requireExactRowCount = !hasClosedCandidateScope;
  }

  const outcome = await readPostOutcome(
    postReaderFor(
      supabase,
      imageFinalization ? (imageFinalization.authorizedPlatformPostIds ?? []) : undefined,
      undefined,
      undefined,
      requiredIds,
      requireExactRowCount,
    ),
    post.id,
    thisRun,
  );
  if (outcome.kind === "in_progress") return { finalStatus: "processing", notified: false };
  if (outcome.kind === "unknown") {
    console.error(`[process-post] ${outcome.error}`);
    const logError = await writeLogRow(supabase, unreadableOutcomeLog(post.user_id, post.id, platformPostId, outcome.error));
    if (logError) console.error("[process-post] could not log the unreadable post either:", logError);
    const retryOutcome = imageFinalization
      ? { withheld: false }
      : await persistCandidateLessNotificationRetry(
        supabase,
        post,
        platformPostId,
        currentNowMs,
        options?.platformPostResponseData,
      );
    return {
      finalStatus: "processing",
      notified: false,
      notificationWithheld: retryOutcome.withheld,
      ...(retryOutcome.unpersisted ? { notificationRetryUnpersisted: true } : {}),
    };
  }
  if (outcome.degraded) {
    console.warn(`[process-post] notifying with a partial read: ${outcome.degraded}`);
  }
  // Retry contract for withheld legacy notifications (requireReadableResults):
  // 1. enroll_post_notification_recovery is mandatory before provider execution (503 if unconfirmed).
  // 2. settle_deferred_publish atomically invokes close_post_fanout when the last deferred row settles,
  //    setting legacy_notification_candidate.ready = true.
  // 3. claim_post_completion_work Step 3 claims kind = 'notification_only' whenever ready = true,
  //    consumed = false, and final_notified_at is unclaimed, and reconcile-deferred-publishes/run.ts
  //    dispatches { post_id, notification_only: true, ... } to handleNotificationOnly.
  if ((imageFinalization && outcome.degraded) || (options?.requireReadableResults && outcome.usedFallbackResults)) {
    const logError = await writeLogRow(supabase, {
      level: "error", category: "post", source: "process-post", user_id: post.user_id,
      message: imageFinalization
        ? "Threads image final notification withheld because authorized platform post rows could not be completely read"
        : "Unconfirmed terminal notification withheld because platform post rows could not be completely read",
      metadata: {
        event: imageFinalization ? "threads_image_notification_read_degraded" : "unconfirmed_terminal_notification_read_degraded",
        post_id: post.id,
        platform_post_id: platformPostId,
        degraded: outcome.degraded,
      },
    });
    if (logError) console.error("[process-post] could not log degraded notification refusal:", logError);
    const retryOutcome = imageFinalization
      ? { withheld: false }
      : await persistCandidateLessNotificationRetry(
        supabase,
        post,
        platformPostId,
        currentNowMs,
        options?.platformPostResponseData,
      );
    return {
      finalStatus: imageFinalization ? imageFinalization.status : outcome.status,
      notified: false,
      notificationWithheld: retryOutcome.withheld,
      ...(retryOutcome.unpersisted ? { notificationRetryUnpersisted: true } : {}),
    };
  }
  if (imageFinalization) {
    const announced = await announceFinalPost(
      supabase,
      post,
      imageFinalization.status,
      outcome.results,
      outcome.hasFailed || imageFinalization.status === "failed",
      imageFence,
    );
    if (announced.settled) {
      await clearCandidateLessNotificationRetry(supabase, platformPostId, options?.platformPostResponseData);
    }
    return { finalStatus: imageFinalization.status, notified: announced.notified };
  }
  const announced = await announceFinalPost(
    supabase,
    post,
    outcome.status,
    outcome.results,
    outcome.hasFailed || outcome.status === "failed",
  );
  if (announced.settled) {
    await clearCandidateLessNotificationRetry(supabase, platformPostId, options?.platformPostResponseData);
    return { finalStatus: outcome.status, notified: announced.notified };
  }
  const retryOutcome = await persistCandidateLessNotificationRetry(
    supabase,
    post,
    platformPostId,
    currentNowMs,
    options?.platformPostResponseData,
  );
  return {
    finalStatus: outcome.status,
    notified: announced.notified,
    notificationWithheld: retryOutcome.withheld,
    ...(retryOutcome.unpersisted ? { notificationRetryUnpersisted: true } : {}),
  };
}

/**
 * The destination of a post whose result row went with a disconnected TikTok
 * account, as the database's receipt snapshot states it. `null` means the
 * snapshot could not be read: the caller must not claim and retries later,
 * including when the PostgREST schema cache has not refreshed yet.
 */
async function readDetachedResults(
  supabase: SupabaseClient,
  post: { id: string; user_id: string },
): Promise<PlatformResultSummary[] | null> {
  const { data, error } = await supabase.rpc("tiktok_detached_results", { p_post_id: post.id });
  const parsed = error ? null : parseDetachedResults(data);
  if (parsed === null) {
    await writeLogRow(supabase, { level: "warn", category: "post", source: "process-post", user_id: post.user_id, message: "Notification recovery could not read its detached TikTok result", metadata: { event: "legacy_notification_detached_unavailable", post_id: post.id, reason: error ? "read_failed" : "malformed" } });
  }
  return parsed;
}

/**
 * Runs the claim's own revalidation on the candidate before it is read, so a
 * result row that vanished with a disconnected account is dropped from its
 * scope. `true`: the candidate was refreshed (its id changed) and the queue
 * hands out the new one. `null`: the refresh could not run; retry later.
 */
async function refreshStaleCandidate(
  supabase: SupabaseClient,
  post: { id: string },
  attemptStartedAt: string,
  content: unknown,
): Promise<boolean | null> {
  const { data, error } = await supabase.rpc("refresh_legacy_notification_candidate", {
    p_post_id: post.id,
    p_expected_processing_started_at: attemptStartedAt,
    p_expected_content: content,
  });
  const refreshed = (data as { refreshed?: unknown } | null)?.refreshed;
  return error || typeof refreshed !== "boolean" ? null : refreshed;
}

/**
 * Handle notification_only requests: strictly validate claim and enrollment,
 * atomically claim legacy notification candidate, read exact authorized results,
 * dispatch notifications, and return immediately.
 * Never executes any provider calls, media downloads, or processing claims.
 */
async function handleNotificationOnly(
  supabase: SupabaseClient,
  postId: string,
  expectedProcessingStartedAt?: string,
  expectedCandidateId?: string,
  expectedClaimId?: string,
): Promise<Response> {
  const { data: post, error: postError } = await supabase
    .from("posts")
    .select("*")
    .eq("id", postId)
    .maybeSingle();

  if (postError || !post) {
    await writeLogRow(supabase, { level: "warn", category: "post", source: "process-post", message: "Notification recovery could not read its parent", metadata: { event: "legacy_notification_parent_unavailable", post_id: postId } });
    return createErrorResponse("Notification parent unavailable", 503);
  }

  const attemptStartedAt = expectedProcessingStartedAt ?? post.processing_started_at;
  if (!attemptStartedAt) {
    return createErrorResponse("Attempt started timestamp unavailable", 400);
  }

  const expectedContent = threadsImageContentFence(post as PostData);
  const candidate = post.metadata?.legacy_notification_candidate;
  const authorizedIds = candidate?.authorized_platform_post_ids;
  const idsReadable = Array.isArray(authorizedIds) && authorizedIds.every((id: unknown) => typeof id === "string");

  // Every post with a readable scope asks, whatever posts.platforms lists: a
  // request-level override can add a TikTok target, and a claim that reports a
  // destination this read missed would spend the send-once marker on a notice
  // that cannot be sent.
  const detached = idsReadable ? await readDetachedResults(supabase, post) : [];
  if (detached === null) {
    return createErrorResponse("Notification detached results unavailable", 503);
  }
  // A listed row can have vanished with its account after the fan-out closed
  // ready. The claim would drop it, but this handler reads the listed rows
  // first, so the candidate is refreshed before it is read.
  if (detached.length > 0 && Array.isArray(authorizedIds) && authorizedIds.length > 0) {
    const refreshed = await refreshStaleCandidate(supabase, post, attemptStartedAt, expectedContent);
    if (refreshed === null) {
      await writeLogRow(supabase, { level: "warn", category: "post", source: "process-post", user_id: post.user_id, message: "Notification recovery could not refresh its candidate", metadata: { event: "legacy_notification_refresh_unavailable", post_id: postId } });
      return createErrorResponse("Notification candidate refresh unavailable", 503);
    }
    if (refreshed) {
      return createJsonResponse({ success: true, notification_only: true, claimed: false, reason: "candidate_refreshed" });
    }
  }

  if (!candidate || typeof candidate.candidate_id !== "string" || !candidate.candidate_id ||
      !idsReadable || (authorizedIds.length === 0 && detached.length === 0)) {
    await writeLogRow(supabase, { level: "warn", category: "post", source: "process-post", user_id: post.user_id, message: "Notification recovery has no proven complete result scope", metadata: { event: "legacy_notification_scope_unavailable", post_id: postId } });
    return createErrorResponse("Notification scope unavailable", 503);
  }
  // Read before consuming the send-once marker. Database outages remain pre-claim work.
  // The locked claim refreshes stale status snapshots and refuses their old candidate ID.
  // A scope with no result row at all is answered by the receipt snapshot alone.
  const outcome = authorizedIds.length === 0
    ? detachedOnlyOutcome(post.status, detached)
    : withDetachedResults(await readPostOutcome(postReaderFor(supabase, authorizedIds, undefined, {
      processingStartedAt: attemptStartedAt, content: expectedContent,
    }), postId, { results: [], hasSuccess: false, hasFailed: false }), detached);
  if (outcome.kind !== "terminal" || outcome.degraded) {
    await writeLogRow(supabase, { level: "warn", category: "post", source: "process-post", user_id: post.user_id, message: "Notification recovery withheld an incomplete result read", metadata: { event: "legacy_notification_results_unavailable", post_id: postId } });
    return createErrorResponse("Notification results unavailable", 503);
  }
  const { data: claimData, error: claimError } = await supabase.rpc("claim_legacy_notification_snapshot", {
    p_expected_snapshot: {
      status: outcome.status,
      authorized_platform_post_ids: authorizedIds,
      detached_results: detached,
    },
    p_post_id: post.id,
    p_expected_processing_started_at: attemptStartedAt,
    p_expected_content: expectedContent,
    p_candidate_id: expectedCandidateId ?? candidate.candidate_id,
    p_claim_id: expectedClaimId ?? null,
  });

  const claimRes = claimData as {
    claimed?: boolean;
    claim_id?: string;
    status?: string;
    authorized_platform_post_ids?: string[];
    detached_results?: unknown;
    reason?: string;
  } | null;

  if (claimError || !claimRes?.claimed) {
    const reason = claimRes?.reason ?? claimError?.message ?? "claim_refused";
    await writeLogRow(supabase, { level: "warn", category: "post", source: "process-post", user_id: post.user_id, message: "Notification recovery claim refused", metadata: { event: "legacy_notification_candidate_refused", post_id: postId, reason: claimError ? "claim_unavailable" : reason } });
    if (claimError || !claimRes || reason === "snapshot_changed") {
      return createErrorResponse("Notification claim unavailable", 503);
    }
    await scrubSettledPostCaptionForPost(supabase, post.id);
    return createJsonResponse({
      success: true,
      notification_only: true,
      claimed: false,
      reason,
    });
  }

  const claimedDetached = parseDetachedResults(claimRes.detached_results);
  if (claimRes.status !== outcome.status || !Array.isArray(claimRes.authorized_platform_post_ids) ||
      claimRes.authorized_platform_post_ids.length !== authorizedIds.length ||
      !authorizedIds.every((id: string) => claimRes.authorized_platform_post_ids!.includes(id)) ||
      claimedDetached === null || !sameDetachedResults(claimedDetached, detached)) {
    await writeLogRow(supabase, { level: "error", category: "post", source: "process-post", user_id: post.user_id, message: "Notification claim returned an inconsistent snapshot", metadata: { event: "legacy_notification_claim_snapshot_invalid", post_id: postId } });
    return createErrorResponse("Notification claim snapshot invalid", 503);
  }
  const finalStatus = outcome.status;
  await scrubSettledPostCaptionForPost(supabase, post.id);
  sendFinalNotifications(supabase, post as PostData, finalStatus, outcome.results, outcome.hasFailed);

  return createJsonResponse({
    success: true,
    notification_only: true,
    claimed: true,
    notification_scheduled: true,
    status: finalStatus,
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// SECTION 4: MAIN REQUEST HANDLER
// ═══════════════════════════════════════════════════════════════════════════

export async function handleProcessPostRequest(
  req: Request,
  deps: { now?: () => number } = {},
): Promise<Response> {
  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const nowMs = deps.now ?? Date.now;
  const nowDate = () => new Date(nowMs());
  // Pollers that can defer a container stop waiting a fixed time after this.
  const requestStartedAt = nowMs();
  const metaReauthWrites = new Set<Promise<void>>();

  try {
    // Parse request body first (can only be consumed once)
    // Supports optional `platforms` and `account_ids` for single-platform retry
    const rawBody = await req.json();
    const validation = validateRequestBody(ProcessPostSchema, rawBody);
    if (!validation.success) {
      return new Response(JSON.stringify({ error: validation.error, details: validation.details }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const {
      post_id,
      expected_scheduled_at: expectedScheduledAt,
      expected_publish_requested_at: expectedPublishRequestedAt,
      action_claim_id: actionClaimId,
      resume_platform_post_id: resumePlatformPostId,
      expected_claimed_until: expectedClaimedUntil,
      notification_only: notificationOnly,
      attempt_started_at: attemptStartedAt,
      candidate_id: candidateId,
      notification_claim_id: notificationClaimId,
      resume_youtube_upload_session_id: resumeYoutubeUploadSessionId,
      resume_youtube_upload_lease_token: resumeYoutubeUploadLeaseToken,
    } = validation.data;
    // A resumed run narrows both to the deferred row's account (below).
    let { platforms: overridePlatforms, account_ids: overrideAccountIds } = validation.data;

    if (!post_id) {
      return createErrorResponse("Missing post_id", 400);
    }

    console.log("Processing post:", post_id, {
      overridePlatforms: overridePlatforms || null,
      overrideAccountIds: overrideAccountIds || null
    });

    // ─────────────────────────────────────────────────────────────────────
    // Step 0: Authenticate user or service role
    // ─────────────────────────────────────────────────────────────────────
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      console.log("Missing or invalid Authorization header");
      return createErrorResponse("Unauthorized: missing Authorization header", 401);
    }

    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) {
      console.log("Missing bearer token");
      return createErrorResponse("Unauthorized: missing bearer token", 401);
    }

    // Use service role for database operations
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    let authenticatedUserId: string | null = null;
    let isServiceRoleAuth = false;

    // Check if this is a service role key (used by scheduled posts, n8n-api, etc.)
    if (token === SUPABASE_SERVICE_ROLE_KEY) {
      console.log("Service role authentication - server-to-server call");
      isServiceRoleAuth = true;
    } else {
      // Validate JWT using anon key client with auth header
      const supabaseAuth = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        global: { headers: { Authorization: authHeader } },
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      });

      const { data: claimsData, error: claimsError } = await supabaseAuth.auth.getClaims(token);

      if (claimsError || !claimsData?.claims) {
        console.log("JWT validation failed", { error: claimsError?.message });
        return createErrorResponse("Unauthorized: invalid token", 401);
      }

      authenticatedUserId = claimsData.claims.sub as string;
      console.log("User authenticated", { userId: authenticatedUserId });
    }

    const refuseNotificationRoute = async (reason: string, message: string, status: number) => {
      await writeLogRow(supabase, {
        level: "warn", category: "post", source: "process-post", user_id: authenticatedUserId,
        message: "Notification-only routing refused",
        metadata: { event: "notification_route_refused", post_id, reason },
      });
      return createErrorResponse(message, status);
    };
    const refuseDispatchMode = async (reason: string, message: string, status: number) => {
      await writeLogRow(supabase, {
        level: "warn", category: "post", source: "process-post", user_id: authenticatedUserId,
        message: "Dispatch mode refused",
        metadata: { event: "dispatch_mode_refused", post_id, reason },
      });
      console.warn(`[process-post] dispatch refused for post ${post_id}: ${reason}`);
      return createErrorResponse(message, status);
    };

    // ─────────────────────────────────────────────────────────────────────
    // The dispatch modes are exclusive.
    //
    // A request carries ONE of them:
    //
    //   * the NOTIFICATION mode. The reconciler hands over a candidate that
    //     still needs its final notification, with a claim identity.
    //   * the YOUTUBE CONTINUATION mode. The reconciler hands over an upload
    //     session that has to be carried on, with a claim token.
    //   * the PUBLICATION mode. Everything else, which publishes the post.
    //
    // The modes are told apart by their OWN identity, and the attempt is read
    // as part of the identity of the mode that carries it. The attempt is
    // therefore never refused on its own: it belongs to the notification mode
    // and to the continuation mode, and only the publication mode has no
    // identity at all.
    //
    // A request that carries two identities is refused before anything is
    // read, written or sent to a provider.
    // ─────────────────────────────────────────────────────────────────────
    const carriesNotificationIdentity = Boolean(attemptStartedAt || candidateId || notificationClaimId);
    const carriesYoutubeIdentity = Boolean(resumeYoutubeUploadSessionId || resumeYoutubeUploadLeaseToken);

    if (notificationOnly) {
      // The notification mode owns the attempt and the claim identity.
      if (!attemptStartedAt || !candidateId || !notificationClaimId) {
        return await refuseNotificationRoute("invalid_identity", "Combined mode rejected: notification_only requires a lease identity", 400);
      }
      if (carriesYoutubeIdentity || resumePlatformPostId || overridePlatforms?.length || overrideAccountIds?.length ||
          expectedScheduledAt || expectedPublishRequestedAt) {
        return await refuseNotificationRoute("invalid_identity_or_combined_mode", "Combined mode rejected: notification_only requires a lease identity and cannot be combined with publish or resume parameters", 400);
      }
      if (!isServiceRoleAuth) {
        return await refuseNotificationRoute("service_role_required", "Forbidden: notification_only is internal", 403);
      }
      return await handleNotificationOnly(supabase, post_id, attemptStartedAt, candidateId, notificationClaimId);
    }

    // ─────────────────────────────────────────────────────────────────────
    // YouTube upload continuation.
    //
    // A worker that did not finish a YouTube upload leaves the session
    // behind. The reconciler claims it and asks this function to carry it on.
    //
    // The dispatch carries the session id and the claim token. It does NOT
    // carry the session URI: the URI stays in the private session table and
    // is read here with the token, so the credential never travels in a
    // request body and never appears in a response.
    // ─────────────────────────────────────────────────────────────────────
    if (carriesYoutubeIdentity) {
      if (!resumeYoutubeUploadSessionId || !resumeYoutubeUploadLeaseToken) {
        return await refuseDispatchMode("youtube_identity_incomplete", "The upload continuation needs both the session and the claim token.", 400);
      }
      // The attempt is part of the identity of a continuation.
      //
      // The continuation is fenced to one attempt of the post, and the fence is
      // the attempt itself. A dispatch without one cannot be compared with the
      // post, so it is refused here rather than accepted and carried on: the
      // attempt-level routing fence has to hold, and it cannot hold what it
      // cannot compare.
      if (!attemptStartedAt) {
        return await refuseDispatchMode("youtube_attempt_missing", "The upload continuation needs the attempt it belongs to.", 400);
      }
      if (carriesNotificationIdentity && (candidateId || notificationClaimId)) {
        return await refuseDispatchMode("youtube_combined_mode", "The upload continuation cannot be combined with another mode.", 400);
      }
      if (resumePlatformPostId || overridePlatforms?.length || overrideAccountIds?.length ||
          expectedScheduledAt || expectedPublishRequestedAt) {
        return await refuseDispatchMode("youtube_combined_mode", "The upload continuation cannot be combined with another mode.", 400);
      }
      if (!isServiceRoleAuth) {
        return await refuseDispatchMode("service_role_required", "Forbidden: the upload continuation is internal", 403);
      }
      return await handleYoutubeUploadContinuation(
        supabase,
        post_id,
        resumeYoutubeUploadSessionId,
        resumeYoutubeUploadLeaseToken,
        attemptStartedAt,
      );
    }

    // The publication mode has no identity of its own.
    if (carriesNotificationIdentity) {
      // An attempt or a claim identity only means something in the mode that
      // owns it. Carrying one in the publication mode is a routing mistake,
      // and it is refused before anything is read, claimed or sent.
      //
      // The refusal keeps the notification routing diagnostic, because that
      // is the shape that was refused: an identity whose mode is missing.
      return await refuseNotificationRoute(
        "identity_without_mode",
        "Notification identity requires notification_only mode",
        400,
      );
    }

    // A run its caller retries on its own is not started on a worker near its end: it would be
    // stopped between creating a container and recording it. Refused before any read or claim.
    if (refuseOnSpentWorker({ resume: !!resumePlatformPostId, scheduled: typeof expectedScheduledAt === "string" || typeof expectedPublishRequestedAt === "string" }, WORKER_STARTED_AT_MS, nowMs())) {
      console.warn(`[process-post] worker too old to start post ${post_id}; the caller retries on a fresh one`);
      const logError = await writeLogRow(supabase, {
        level: "info", category: "post", source: "process-post", message: "worker_admission_refused",
        user_id: authenticatedUserId, metadata: { post_id },
      });
      if (logError) console.error("worker_admission_refused log failed:", logError);
      return createErrorResponse("This worker is about to stop, so the run was not started. Retrying shortly is safe.", 503);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Step 1: Get post details and verify ownership
    // ─────────────────────────────────────────────────────────────────────
    const { data: post, error: postError } = await supabase
      .from("posts")
      .select("*")
      .eq("id", post_id)
      .single();

    if (postError || !post) {
      return createErrorResponse("Post not found", 404);
    }

    // Verify the authenticated user owns this post (skip for service role)
    if (!isServiceRoleAuth && post.user_id !== authenticatedUserId) {
      console.log("Unauthorized: user does not own this post", {
        postUserId: post.user_id,
        authenticatedUserId
      });
      // The refusal is written to the log before the answer (AGENTS.md rule 4).
      // It is filed under the CALLER: the caller is the one who was refused,
      // and filing it under the owner of the post would blame them for it.
      const logError = await writeLogRow(supabase, {
        level: "warn",
        category: "post",
        source: "process-post",
        user_id: authenticatedUserId,
        message: "A publish of a post of another account was refused",
        metadata: { event: "post_not_owned", post_id },
      });
      if (logError) console.error("Ownership refusal log failed:", logError);
      return createErrorResponse("Forbidden: you do not own this post", 403);
    }

    console.log("Post data:", { platforms: post.platforms, caption: post.caption?.substring(0, 50) });

    // ─────────────────────────────────────────────────────────────────────────
    // The direct entry (§4.4 f).
    //
    // A caller that is not the service role may only do what
    // enqueue-post-publish already does for it: start a publish that the
    // database accepted as a request. So a direct caller:
    //
    //   * may NOT name platforms or accounts. Those are the destinations of a
    //     publish, and a direct caller chooses them.
    //   * MUST carry the publish request the database accepted. Without it
    //     there is no accepted request to publish, and the publish would be
    //     an unreserved one.
    //
    // The refusals are written to the log before the answer, because a refusal
    // that nobody can explain is how hours of no publishing turn into an
    // afternoon of blind debugging (AGENTS.md rule 4).
    // ─────────────────────────────────────────────────────────────────────────
    if (!isServiceRoleAuth) {
      const refuseDirectEntry = async (reason: string, message: string, status: number) => {
        const logError = await writeLogRow(supabase, {
          level: "warn", category: "post", source: "process-post", user_id: post.user_id,
          message: "Direct publish entry refused",
          metadata: { event: "direct_entry_refused", post_id, reason },
        });
        if (logError) console.error("Direct entry refusal log failed:", logError);
        return createErrorResponse(message, status);
      };

      if (overridePlatforms?.length || overrideAccountIds?.length) {
        return await refuseDirectEntry(
          "destination_override",
          "Forbidden: a direct publish may not name the platforms or the accounts it publishes to.",
          403,
        );
      }
      if (!expectedPublishRequestedAt) {
        return await refuseDirectEntry(
          "missing_expectation",
          "Forbidden: a direct publish needs the publish request the database accepted.",
          403,
        );
      }
    }

    // Resume mode: finish one deferred Meta container. Only the reconciler calls it.
    let resume: ResumeContext | null = null;
    let resumeResponseData: Record<string, unknown> | null = null;
    if (resumePlatformPostId) {
      if (!isServiceRoleAuth) {
        // The refusal is written to the log before the answer (AGENTS.md rule 4).
        const logError = await writeLogRow(supabase, {
          level: "warn",
          category: "post",
          source: "process-post",
          user_id: authenticatedUserId,
          message: "A resume of a deferred publish was refused",
          metadata: { event: "resume_not_internal", post_id, platform_post_id: resumePlatformPostId },
        });
        if (logError) console.error("Resume refusal log failed:", logError);
        return createErrorResponse("Forbidden: resume is internal", 403);
      }
      const { data: row, error: rowError } = await supabase
        .from("platform_posts")
        .select("id, social_account_id, platform, status, platform_post_url, error_message, response_data")
        .eq("id", resumePlatformPostId)
        .eq("post_id", post_id)
        .maybeSingle();
      // A failed read is not "nothing deferred": answer retryable and touch nothing.
      if (rowError) return createErrorResponse(`Could not read the deferred row: ${rowError.message}`, 503);
      const initialDeferral = row?.status === "pending" ? readDeferral(row.response_data) : null;
      if (row && (row.status === "success" || row.status === "failed")) {
        const rowResponseData = (row.response_data && typeof row.response_data === "object"
          ? row.response_data
          : null) as Record<string, unknown> | null;
        const terminalDeferral = readDeferral(rowResponseData);
        const fence = terminalDeferral
          ? imageAttemptFence(terminalDeferral, rowResponseData ?? {})
          : undefined;
        const fallbackSummary = fence
          ? { results: [], hasSuccess: false, hasFailed: false }
          : summarizeRows([{
            platform: typeof row.platform === "string" && row.platform ? row.platform : "unknown",
            status: row.status,
            platform_post_url: typeof row.platform_post_url === "string" ? row.platform_post_url : null,
            error_message: typeof row.error_message === "string" ? row.error_message : null,
            story_on_reel: rowResponseData?.story_recorded_on_reel_row === true,
          }]);
        const finished = await finishDeferredPost(supabase, post, row.id, fallbackSummary, {
          imageFence: fence,
          requireReadableResults: !fence,
          knownTerminalPlatformPostIds: [row.id],
          platformPostResponseData: rowResponseData,
          nowMs: nowMs(),
        });
        const withheldResponse = withheldNotificationResponse(finished);
        if (withheldResponse) return withheldResponse;
        return createJsonResponse({
          success: true,
          status: "skipped",
          reason: fence ? "Threads image row is already terminal" : "Deferred row is already terminal",
          post_status: finished.finalStatus,
          notified: finished.notified,
        });
      }
      if (!row || !initialDeferral || !row.social_account_id) {
        return createJsonResponse({ success: true, status: "skipped", reason: "nothing deferred on this row" });
      }
      // The reconciler carries the lease its claim holds. A lease that changed
      // before this run started belongs to another dispatch, so this one stops
      // before it polls or publishes anything.
      if (expectedClaimedUntil && !sameDeferredLease(expectedClaimedUntil, initialDeferral.claimed_until)) {
        const logError = await writeLogRow(supabase, {
          level: "warn", category: "post", source: "process-post", user_id: post.user_id,
          message: "Deferred resume refused because the reconciliation lease changed before the resume",
          metadata: {
            event: "deferred_resume_lease_mismatch",
            post_id,
            platform_post_id: row.id,
          },
        });
        if (logError) console.error("Deferred resume lease mismatch log failed:", logError);
        return createJsonResponse({
          success: true,
          status: "processing",
          reason: "reconciliation lease changed before resume",
        });
      }
      let deferral: Deferral = initialDeferral;
      // Image expiry/edit/cancel abandonment needs the same execution owner as a
      // normal resume; terminal settlement never bypasses lease ownership.
      if (deferral.media_type === "IMAGE") {
        if (!deferral.claimed_until) {
          const logError = await writeLogRow(supabase, {
            level: "warn", category: "post", source: "process-post", user_id: post.user_id,
            message: "Threads image resume refused without a reconciliation lease",
            metadata: { event: "threads_image_lease_missing", post_id, platform_post_id: row.id },
          });
          if (logError) console.error("Threads image lease refusal log failed:", logError);
          return createErrorResponse("Threads image checkpoint has no active reconciliation lease; retry shortly.", 503);
        }
        const executionId = crypto.randomUUID();
        const { data: executionClaimed, error: executionError } = await supabase.rpc("claim_threads_image_execution", {
          p_platform_post_id: row.id,
          p_expected_claimed_until: deferral.claimed_until,
          p_execution_id: executionId,
        });
        if (executionError) {
          const logError = await writeLogRow(supabase, {
            level: "error", category: "post", source: "process-post", user_id: post.user_id,
            message: "Threads image execution claim unavailable; no provider call was made",
            metadata: { post_id, platform_post_id: row.id },
          });
          if (logError) console.error("Threads image execution refusal log failed:", logError);
          return createErrorResponse("Threads image execution could not be claimed. Retry shortly.", 503);
        }
        if (executionClaimed !== true) {
          const logError = await writeLogRow(supabase, {
            level: "info", category: "post", source: "process-post", user_id: post.user_id,
            message: "Threads image resume refused because the execution lease is already owned or stale",
            metadata: { event: "threads_image_execution_refused", post_id, platform_post_id: row.id },
          });
          if (logError) console.error("Threads image execution refusal log failed:", logError);
          return createJsonResponse({ success: true, status: "processing", reason: "another execution owns this lease" });
        }
        deferral = { ...deferral, execution_id: executionId, execution_claimed_until: deferral.claimed_until };
        resumeResponseData = {
          ...((row.response_data as Record<string, unknown> | null) ?? {}),
          deferred: mergeDeferredFields(row.response_data, {
            execution_id: executionId,
            execution_claimed_until: deferral.claimed_until,
          }),
        };
      }
      // A Threads carousel publishes one container. Two resumes that share one
      // lease would both publish it, so the run takes an exclusive execution
      // owner on the pending row before it creates or polls any container.
      if (deferral.kind === "threads_carousel") {
        const claim = await claimThreadsCarouselExecution(supabase, {
          userId: post.user_id,
          postId: post_id,
          platformPostId: row.id,
          deferral,
          now: nowDate,
        });
        if (!claim.ok) return claim.response;
        deferral = claim.deferral;
        resumeResponseData = claim.responseData;
      }
      // Bounded whatever happens later in this request: a row past its deadline, or on
      // a post someone has since changed, is settled now rather than checked forever.
      const rowData = (row.response_data as Record<string, unknown> | null) ?? {};
      const rowFence = rowData.content_fence && typeof rowData.content_fence === "object"
        ? {
            ...(rowData.content_fence as Record<string, unknown>),
            metadata: normalizeThreadsInternalMetadata((rowData.content_fence as Record<string, unknown>).metadata as Record<string, unknown> | null | undefined),
          }
        : rowData.content_fence;
      const contentChanged = deferral.media_type === "IMAGE" && rowFence !== undefined &&
        await hashRequest(rowFence) !== await hashRequest(threadsImageContentFence(post));
      const attemptChanged = deferral.media_type === "IMAGE" &&
        post.processing_started_at !== deferral.attempt_started_at;
      const abandon = abandonReason(deferral, contentChanged || attemptChanged ? "changed" : post.status, nowDate());
      if (abandon) {
        // A live story the first run could not record is recorded before the reel is given up,
        // so the post rolls up with it and it is not lost with the abandoned row.
        const preLoopRecordedStoryRowIds: string[] = [];
        const carried = await recordCarriedStory(supabase, {
          postId: post_id,
          socialAccountId: row.social_account_id,
          rowData: (row.response_data as Record<string, unknown> | null) ?? null,
          onRecorded: (id) => preLoopRecordedStoryRowIds.push(id),
        });
        if (deferral.media_type !== "IMAGE") {
          const recovery = await recoverUnrecordedCarriedStory(supabase, {
            postId: post_id,
            userId: post.user_id,
            account: { id: row.social_account_id, platform: row.platform },
            platformPostId: row.id,
            executionDeferral: deferral,
            recordedStoryIds: carried.recorded.map((story) => story.id),
            resolveErrorMessage: (freshDeferral) => abandonReason(freshDeferral, post.status, nowDate()) ?? abandon,
            storyErrorText: carried.error ?? "carried live story could not be recorded",
            phase: "pre_loop_abandon",
            now: nowDate,
          });
          if (recovery.kind === "error_response") return recovery.response;
          if (recovery.kind === "unconfirmed_terminal") {
            await finishDeferredPost(supabase, post, row.id, {
              results: recordedStoryResults(carried.recorded),
              hasSuccess: carried.recorded.length > 0,
              hasFailed: false,
            }, {
              requireReadableResults: true,
              knownTerminalPlatformPostIds: [row.id, ...preLoopRecordedStoryRowIds],
              platformPostResponseData: row.response_data as Record<string, unknown> | null,
              nowMs: nowMs(),
            });
            return recovery.errorResponse;
          }
          if (recovery.kind === "already_terminal") {
            const { stored, storedSummary } = recovery;
            const finished = await finishDeferredPost(supabase, post, row.id, {
              results: [...storedSummary.results, ...recordedStoryResults(carried.recorded)],
              hasSuccess: storedSummary.hasSuccess || carried.recorded.length > 0,
              hasFailed: storedSummary.hasFailed,
            }, { platformPostResponseData: row.response_data as Record<string, unknown> | null, nowMs: nowMs() });
            const withheldResponse = withheldNotificationResponse(finished);
            if (withheldResponse) return withheldResponse;
            return createJsonResponse({
              success: true,
              status: stored.status,
              reason: stored.error_message ?? (stored.status === "success" ? "already settled" : abandon),
              post_status: finished.finalStatus,
              notified: finished.notified,
            });
          }
          const isStoryOnReel = recovery.kind === "story_on_reel";
          const extraStories = isStoryOnReel
            ? carried.recorded.filter((story) => story.id !== recovery.story.id)
            : carried.recorded;
          const finishResults: PlatformResultSummary[] = isStoryOnReel
            ? [
              { platform: row.platform, status: "success", platform_post_url: recovery.story.url },
              { platform: row.platform, status: "failed", error_message: recovery.errorMessage },
              ...recordedStoryResults(extraStories),
            ]
            : [
              { platform: row.platform, status: "failed", error_message: recovery.errorMessage },
              ...recordedStoryResults(extraStories),
            ];
          const finished = post.status === "processing"
            ? await finishDeferredPost(supabase, post, row.id, {
              results: finishResults,
              hasSuccess: isStoryOnReel || extraStories.length > 0,
              hasFailed: true,
            }, { platformPostResponseData: row.response_data as Record<string, unknown> | null, nowMs: nowMs() })
            : { finalStatus: post.status as string, notified: false };
          const withheldResponse = withheldNotificationResponse(finished);
          if (withheldResponse) return withheldResponse;
          return createJsonResponse({
            success: true,
            status: "failed",
            reason: recovery.errorMessage,
            post_status: finished.finalStatus,
            notified: finished.notified,
          });
        }
        const unresolvedImageDeferral = withUnresolvedThreadsPublish(deferral);
        const imageDeferredPayload = mergeDeferredFields(
          row.response_data,
          unresolvedImageDeferral.publish_outcome
            ? {
              execution_id: deferral.execution_id,
              execution_claimed_until: deferral.execution_claimed_until,
              publish_outcome: unresolvedImageDeferral.publish_outcome,
            }
            : {
              execution_id: deferral.execution_id,
              execution_claimed_until: deferral.execution_claimed_until,
            },
        );
        const settled = await settlePlatformPost(supabase, {
          platformPostId: row.id,
          postId: post_id,
          socialAccountId: row.social_account_id,
          platform: row.platform,
          status: "failed",
          errorMessage: abandon,
          responseData: { ...((row.response_data as Record<string, unknown> | null) ?? {}), deferred: imageDeferredPayload },
        });
        if (settled.error || !settled.id) {
          const settleErr = settled.error ?? "settlement returned no row id";
          const logError = await writeLogRow(supabase, deferredRowSettleFailedLog(post.user_id, post_id, row.id, settleErr));
          if (logError) console.error("[process-post] could not log the settle refusal:", logError);
          return createErrorResponse(`Could not settle the deferred row: ${settleErr}`, 503);
        }
        if (settled.alreadyTerminal) {
          const resolved = await readAlreadyTerminalSummary(supabase, {
            userId: post.user_id,
            postId: post_id,
            platformPostId: row.id,
            platform: row.platform,
          });
          if ("errorResponse" in resolved) {
            await finishDeferredPost(supabase, post, row.id, {
              results: recordedStoryResults(carried.recorded),
              hasSuccess: carried.recorded.length > 0,
              hasFailed: false,
            }, {
              imageFence: imageAttemptFence(deferral, row.response_data),
              requireReadableResults: true,
              knownTerminalPlatformPostIds: [row.id, ...preLoopRecordedStoryRowIds],
              platformPostResponseData: row.response_data as Record<string, unknown> | null,
              nowMs: nowMs(),
            });
            return resolved.errorResponse;
          }
          const { stored, summary: storedSummary } = resolved;
          const finished = await finishDeferredPost(supabase, post, row.id, {
            results: [...storedSummary.results, ...recordedStoryResults(carried.recorded)],
            hasSuccess: storedSummary.hasSuccess || carried.recorded.length > 0,
            hasFailed: storedSummary.hasFailed,
          }, {
            imageFence: imageAttemptFence(deferral, row.response_data),
            platformPostResponseData: row.response_data as Record<string, unknown> | null,
            nowMs: nowMs(),
          });
          const withheldResponse = withheldNotificationResponse(finished);
          if (withheldResponse) return withheldResponse;
          return createJsonResponse({
            success: true,
            status: stored.status,
            reason: stored.error_message ?? (stored.status === "success" ? "already settled" : abandon),
            post_status: finished.finalStatus,
            notified: finished.notified,
          });
        }
        const finished = post.status === "processing"
          ? await finishDeferredPost(supabase, post, row.id, {
            results: [{ platform: row.platform, status: "failed", error_message: abandon }, ...recordedStoryResults(carried.recorded)],
            hasSuccess: carried.recorded.length > 0,
            hasFailed: true,
          }, {
            imageFence: imageAttemptFence(deferral, row.response_data),
            platformPostResponseData: row.response_data as Record<string, unknown> | null,
            nowMs: nowMs(),
          })
          : { finalStatus: post.status as string, notified: false };
        const withheldResponse = withheldNotificationResponse(finished);
        if (withheldResponse) return withheldResponse;
        return createJsonResponse({ success: true, status: "failed", reason: abandon, post_status: finished.finalStatus, notified: finished.notified });
      }
      const applyCarouselLeaseResult = async (
        result: CarouselCheckpointResult,
        phase: "carousel_checkpoint" | "carousel_publish_guard",
      ) => {
        if (!result.ok) {
          if (result.reason === "ownership_lost") {
            const logError = await writeLogRow(
              supabase,
              deferredSettlementOwnershipLostLog(post.user_id, post_id, row.id, {
                platform: row.platform,
                phase,
              }),
            );
            if (logError) console.error(`[process-post] could not log ${phase} ownership loss:`, logError);
          }
          throw new ThreadsCheckpointUnavailable(result.error);
        }
        resumeResponseData = result.responseData;
        if (resume) resume.deferral = result.deferral;
        deferral = result.deferral;
      };
      resumeResponseData ??= readJsonObject(row.response_data) ?? { deferred: deferral };
      resume = {
        platformPostId: row.id,
        deferral,
        unrecordedStory: readUnrecordedStory(row.response_data),
        accountUpdatedAt: typeof resumeResponseData?.account_updated_at === "string" ? resumeResponseData.account_updated_at : null,
        checkpointContainer: async (next) => {
          const expectedDeferral = resume?.deferral ?? deferral;
          const result = await checkpointDeferredContainer(supabase, row.id, expectedDeferral, next, nowDate);
          await applyCarouselLeaseResult(result, "carousel_checkpoint");
        },
        ensureCarouselPublishLease: async (containerId) => {
          const expectedDeferral = resume?.deferral ?? deferral;
          const result = await ensureCarouselPublishLease(supabase, row.id, expectedDeferral, containerId, nowDate);
          await applyCarouselLeaseResult(result, "carousel_publish_guard");
        },
        // Releases only the marker this run took, so a send that never reached
        // the provider does not fence the container against every later attempt.
        releasePublishUnsent: async () => {
          const expectedDeferral = resume?.deferral ?? deferral;
          const publishAttemptId = expectedDeferral.publish_attempt_id;
          if (!publishAttemptId) return true;
          const MAX_ATTEMPTS = 3;
          for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            const { data: latestRow, error: readError } = await supabase
              .from("platform_posts")
              .select("status, response_data")
              .eq("id", row.id)
              .maybeSingle();
            if (readError) {
              throw new ThreadsCheckpointUnavailable("Threads carousel unsent-marker release could not be read");
            }
            const owned = readOwnedDeferredRow(latestRow, expectedDeferral);
            if (!owned || owned.freshDeferral.publish_attempt_id !== publishAttemptId) return false;
            const cas = await casUpdatePendingResponseData(
              supabase,
              row.id,
              owned.freshResponseData,
              owned.freshDeferral,
              {
                ...owned.freshResponseData,
                deferred: mergeDeferredFields(owned.freshResponseData, { publish_attempt_id: undefined }),
              },
            );
            if (cas.error) {
              throw new ThreadsCheckpointUnavailable("Threads carousel unsent-marker release was not acknowledged");
            }
            if (!cas.updated) continue;
            resumeResponseData = cas.responseData;
            const updatedDeferral = readDeferral(cas.responseData);
            if (resume && updatedDeferral) resume.deferral = updatedDeferral;
            if (updatedDeferral) deferral = updatedDeferral;
            return true;
          }
          return false;
        },
        // Compare-and-set: only a pending row owned by this execution and not yet marked.
        markFollowUpsStarted: async () => {
          const expectedDeferral = resume?.deferral ?? deferral;
          const MAX_ATTEMPTS = 3;
          for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            const { data: latestRow, error: readError } = await supabase
              .from("platform_posts")
              .select("status, response_data")
              .eq("id", row.id)
              .maybeSingle();
            if (readError) return { error: readError.message };
            const owned = readOwnedDeferredRow(latestRow, expectedDeferral);
            if (!owned || owned.freshDeferral.followups_started_at) {
              return { claimed: false };
            }
            const nextResponseData = withFollowUpsStarted(owned.freshResponseData, new Date());
            const updateQuery = applyDeferredRowCasFilters(
              supabase
                .from("platform_posts")
                .update({ response_data: nextResponseData })
                .eq("id", row.id)
                .eq("status", "pending"),
              owned.freshResponseData,
              owned.freshDeferral as unknown as Record<string, unknown>,
            );
            const { data: marked, error: markError } = await updateQuery.select("id");
            if (markError) return { error: markError.message };
            if ((marked ?? []).length > 0) {
              resumeResponseData = nextResponseData;
              const updatedDeferral = readDeferral(nextResponseData);
              if (resume && updatedDeferral) resume.deferral = updatedDeferral;
              if (updatedDeferral) deferral = updatedDeferral;
              return { claimed: true };
            }
          }
          return { claimed: false };
        },
      };
      if (resume.deferral.media_type === "IMAGE") {
        Object.assign(resume, threadsImageExecutionCallbacks(
          supabase,
          post,
          resume,
          resumeResponseData ?? row.response_data ?? {},
          (next) => { resumeResponseData = next; },
        ));
      }
      overrideAccountIds = [row.social_account_id];
      overridePlatforms = [row.platform];
      console.log("Resuming deferred publish", { post_id, platform_post_id: row.id, kind: deferral.kind, attempts: deferral.attempts });
    }
    const timing: PublishTiming = { resume, deadlineMs: pollDeadline(requestStartedAt, !!resume), startedAtMs: requestStartedAt };
    // The retry targets are resolved AFTER the claim, from the snapshot the
    // claim answered with (§4.4 e): the marker beside the stamp of the attempt
    // is the payload of that attempt, and a marker without the stamp belongs
    // to another one.

    // The transition to `processing` is a CLAIM: when the scheduler says
    // which scheduled_at it selected, a row that no longer carries it -- the
    // partner or the UI unscheduled or moved it after the cron's SELECT --
    // matches nothing, and this publish is declined before any provider is
    // touched. Callers with no expectation keep the unconditional transition.
    // A resumed run continues the original run's claim; claiming again would also
    // restart the stale-post clock.
    //
    // The agent route publishes under a lease instead. Its decision to publish
    // was made from a snapshot of the results, and a destination may have
    // become unsafe since. The lease claim asks the database, under the lock
    // of the post, whether the destinations are still safe: a refusal happens
    // here, before any provider is touched and before any row is written.
    let claim: PostProcessingClaim;
    if (resume) {
      claim = { claimed: true, error: null, invalidExpectation: null, reason: null, processingStartedAt: null, snapshot: null };
    } else if (actionClaimId) {
      const actionClaim = await claimPostForActionProcessing(supabase, {
        postId: post_id,
        userId: post.user_id,
        actionClaimId,
        accountIds: overrideAccountIds ?? [],
      });
      if (actionClaim.lockRefusal) {
        // The admission of this retry could not lock its quota row: the
        // claim's transaction aborted whole, so nothing of this attempt
        // committed. That is a temporary conflict, not a fault and not a
        // full quota: one refusal log at this boundary, then the typed
        // conflict, and the run stops here -- no claim restoration, no
        // dispatch, no provider call.
        const logError = await writeLogRow(supabase, {
          level: "warn", category: "post", source: "process-post", user_id: post.user_id,
          message: "Agent publish declined: the quota row of the retry was locked by another admission; no provider call was made",
          metadata: {
            event: "action_processing_claim_refused",
            post_id,
            reason: "post_quota_lock_unavailable",
            code: actionClaim.lockRefusal.code,
          },
        });
        if (logError) console.error("Agent publish lock refusal log failed:", sanitizeErrorMessage(logError));
        return createJsonResponse(actionClaim.lockRefusal, 409);
      }
      if (actionClaim.error) {
        const logError = await writeLogRow(supabase, {
          level: "error", category: "post", source: "process-post", user_id: post.user_id,
          message: "Agent processing claim was unavailable; no provider call was made",
          metadata: { event: "action_processing_claim_unavailable", post_id },
        });
        if (logError) console.error("Agent processing claim log failed:", logError);
        return createErrorResponse(CLAIM_UNAVAILABLE_MESSAGE, 500);
      }
      if (!actionClaim.claimed) {
        // A refusal of the ADMISSION of a retry destination is a quota
        // refusal: the TikTok day of one of the accounts is full. It is
        // answered as a typed refusal, so the caller does not have to read a
        // generic 409 and guess (Appendix A r4805463545).
        if (actionClaim.quotaRefusal) {
          const quota = parsePostQuotaPayload(actionClaim.quotaRefusal.quota);
          const logError = await writeLogRow(supabase, {
            level: "warn", category: "post", source: "process-post", user_id: post.user_id,
            message: "Agent publish declined: a destination of the retry is over its daily limit; no provider call was made",
            metadata: {
              event: "action_processing_claim_quota_refused",
              post_id,
              reason: actionClaim.quotaRefusal.reason,
            },
          });
          if (logError) console.error("Agent publish quota refusal log failed:", logError);
          return createJsonResponse({
            error: "The post was not published: the TikTok daily limit of one of the accounts is full for that day.",
            code: TIKTOK_DAILY_CAP_EXCEEDED,
            ...(quota ? { quota } : {}),
          }, 429);
        }
        const logError = await writeLogRow(supabase, {
          level: "warn", category: "post", source: "process-post", user_id: post.user_id,
          message: "Agent publish declined: the action lease or a destination refused it; no provider call was made",
          metadata: {
            event: "action_processing_claim_refused",
            post_id,
            reason: actionClaim.reason,
            blocked: actionClaim.blocked,
          },
        });
        if (logError) console.error("Agent publish refusal log failed:", logError);
        return createErrorResponse(actionProcessingRefusalMessage(actionClaim), 409);
      }
      claim = {
        claimed: true,
        error: null,
        invalidExpectation: null,
        reason: null,
        processingStartedAt: actionClaim.processingStartedAt,
        snapshot: actionClaim.snapshot,
      };
    } else {
      const hasInvalidExpectation =
        (expectedPublishRequestedAt !== undefined && !isValidExpectationInstant(expectedPublishRequestedAt)) ||
        (typeof expectedScheduledAt === "string" && !isValidExpectationInstant(expectedScheduledAt));
      const preClaimMatch = hasInvalidExpectation
        ? { ok: true as const }
        : snapshotMatchesExpectation(
          {
            scheduledAt: post.scheduled_at ?? null,
            publishRequestedAt: post.publish_requested_at ?? null,
          },
          expectedScheduledAt,
          expectedPublishRequestedAt,
        );
      if (!preClaimMatch.ok) {
        claim = {
          claimed: false,
          error: null,
          invalidExpectation: null,
          reason: preClaimMatch.reason,
          processingStartedAt: null,
          snapshot: null,
        };
      } else {
        claim = await claimPostForProcessing(
          supabase,
          post_id,
          expectedScheduledAt,
          expectedPublishRequestedAt,
          { previousStatus: post.status, previousScheduledAt: post.scheduled_at ?? null },
        );
      }
    }
    if (claim.error) {
      const logError = await writeLogRow(supabase, {
        level: "error", category: "post", source: "process-post", user_id: post.user_id,
        message: "Post processing claim was refused or unavailable; no provider call was made",
        metadata: { event: "post_processing_claim_refused", post_id },
      });
      if (logError) console.error("Post processing claim refusal log failed:", logError);
      // The reason of the failure is in the server-side log. The body of the
      // answer is a fixed sentence, so the text of the database never reaches
      // the caller.
      return createErrorResponse(
        claim.invalidExpectation === "scheduled_at"
          ? CLAIM_INVALID_SCHEDULE_MESSAGE
          : claim.invalidExpectation === "publish_requested_at"
          ? CLAIM_INVALID_EXPECTATION_MESSAGE
          : CLAIM_UNAVAILABLE_MESSAGE,
        claim.invalidExpectation ? 400 : 500,
      );
    }
    if (!claim.claimed) {
      console.log("Declining publish: the post was rescheduled, or another scheduler run already claimed it", {
        post_id,
        expected_scheduled_at: expectedScheduledAt,
        expected_publish_requested_at: expectedPublishRequestedAt,
        reason: claim.reason,
      });
      // Best effort: a failed log write must never replace the 409 the scheduler skips on.
      try {
        const { error: logError } = await supabase.from("system_logs").insert({
          level: "info",
          category: "post",
          source: "process-post",
          message: "Publish declined: the claim of the post was refused",
          user_id: post.user_id,
          metadata: {
            event: "claim_declined",
            post_id,
            expected_scheduled_at: expectedScheduledAt ?? null,
            expected_publish_requested_at: expectedPublishRequestedAt ?? null,
            // The reason the database gave. A review post whose consent no
            // longer matches is refused here, and without the reason that
            // refusal is indistinguishable from a row another run claimed
            // (Appendix A r4805463424).
            reason: claim.reason,
          },
        });
        if (logError) console.error("claim_declined log insert failed:", logError.message);
      } catch (e) {
        console.error("claim_declined log insert threw:", e instanceof Error ? e.message : String(e));
      }
      return createErrorResponse("Post was rescheduled or is already being processed; not published", 409);
    }

    // The claim is taken; the publish may still be refused before any provider
    // is touched. The refusal has to put the row back where it was, or the
    // post would sit in `processing` forever with nothing published.
    const restoreUnpublishedClaim = async (): Promise<boolean> => {
      if (!claim.processingStartedAt) return true;
      const { data: restored, error: restoreError } = await supabase.from("posts")
        .update({ status: post.status }).eq("id", post_id).eq("status", "processing")
        .eq("processing_started_at", claim.processingStartedAt).select("id");
      if (!restoreError && (restored ?? []).length === 1) return true;
      await writeLogRow(supabase, {
        level: "error", category: "post", source: "process-post", user_id: post.user_id,
        message: "Unpublished processing claim could not be restored; current state retained",
        metadata: { event: "unpublished_claim_restore_failed", post_id, processing_started_at: claim.processingStartedAt },
      });
      return false;
    };

    // ─────────────────────────────────────────────────────────────────────
    // Step 2: Get social accounts for selected platforms
    // Use override values if provided (for single-platform retry), else use
    // the SNAPSHOT the claim answered with.
    //
    // The snapshot is the row as the database saw it under the lock of the
    // post, so it is the same row the admission reserved. Reading the
    // platforms and the selection from the earlier read instead would
    // dispatch from a state the database never admitted (§4.4 e).
    const snapshot = claim.snapshot;

    // A resumed run makes no claim: it continues the run that already holds
    // the post, and the row it continues is the one it read. It has no
    // snapshot of its own, so it keeps the row it has.
    const effectivePlatforms = snapshot ? snapshot.platforms : post.platforms;
    const effectiveMetadata = snapshot ? snapshot.metadata : (post.metadata ?? null);

    // The retry targets come from the snapshot alone (§4.4 e): the marker
    // beside the stamp of the attempt is the payload of that attempt.
    const retryOutcome = snapshot
      ? snapshotRetryRequest({
        retry_request_at: snapshot.retryRequestAt,
        publish_requested_at: snapshot.publishRequestedAt,
        metadata: snapshot.metadata,
      })
      : { kind: "not_a_retry" as const };
    if (retryOutcome.kind === "corrupt") {
      // A queued retry that lost its targets has no destinations to publish
      // to, and the publisher may not widen the publish to "every account of
      // the platform": that is more than the customer asked for and more than
      // the database admitted (Appendix A r4805463416).
      const logError = await writeLogRow(supabase, {
        level: "error", category: "post", source: "process-post", user_id: post.user_id,
        message: "Queued retry lost its targets; the publish was refused before any provider call",
        metadata: { event: "retry_targets_unusable", post_id, reason: retryOutcome.reason },
      });
      if (logError) console.error("Retry targets refusal log failed:", logError);
      await restoreUnpublishedClaim();
      return createErrorResponse(
        "The retry could not be published because its destinations are no longer readable. Retry it again.",
        409,
      );
    }
    const retryRequest = retryOutcome.kind === "targets" ? retryOutcome.request : null;
    if (retryRequest) {
      overridePlatforms ??= retryRequest.platforms;
      overrideAccountIds ??= retryRequest.accountIds;
    }
    const retryRun = isRetryRun(post.status, !!resume) || retryRequest !== null;

    // Determine which platforms to post to
    const platformsToPost: string[] = (overridePlatforms && Array.isArray(overridePlatforms) && overridePlatforms.length > 0)
      ? overridePlatforms
      : effectivePlatforms;

    console.log("Platforms to post:", platformsToPost);

    // Guard: if no platforms, fail fast (prevents "completed" posts with no results)
    if (!Array.isArray(platformsToPost) || platformsToPost.length === 0) {
      const msg = "No platforms selected for this post";
      console.error(msg, { postId: post_id, overridePlatforms });
      await supabase.from("posts").update({ status: "failed" }).eq("id", post_id);
      await scrubSettledPostCaptionForPost(supabase, post_id);
      return createErrorResponse(msg, 400);
    }

    // Determine which account IDs to use
    let selectedAccountIds: string[] = [];

    if (overrideAccountIds && Array.isArray(overrideAccountIds) && overrideAccountIds.length > 0) {
      // Use override account IDs (for single-platform retry)
      selectedAccountIds = overrideAccountIds.filter(
        (id: unknown): id is string => typeof id === "string" && id.length > 0
      );
      console.log("Using override account IDs:", selectedAccountIds);
    } else if (Array.isArray(effectiveMetadata?.selected_account_ids)) {
      // Use the selection of the snapshot, which is the selection the
      // admission saw.
      selectedAccountIds = effectiveMetadata!.selected_account_ids.filter(
        (id: unknown): id is string => typeof id === "string" && id.length > 0
      );
      console.log("Using post metadata account IDs:", selectedAccountIds);
    }

    let accountsQuery = supabase
      .from("social_accounts")
      .select("*")
      .eq("user_id", post.user_id)
      .in("platform", platformsToPost)
      .eq("is_active", true);

    if (selectedAccountIds.length > 0) {
      console.log("Filtering social accounts by selected IDs:", selectedAccountIds);
      accountsQuery = accountsQuery.in("id", selectedAccountIds);
    }

    const { data: accountsData, error: accountsError } = await accountsQuery;

    if (accountsError) {
      throw accountsError;
    }

    let accounts = accountsData;
    console.log("Found accounts:", accounts?.length || 0);

    // ─────────────────────────────────────────────────────────────────────
    // The TikTok allowlist (§4.8).
    //
    // When the cap is in force, the accounts the admission reserved are the
    // ONLY TikTok accounts this post may reach. A TikTok account the customer
    // connects after the post was admitted must not receive it, and a row
    // whose allowlist is empty has no TikTok target at all.
    //
    // The same rule applies to every dispatch: the scheduler sweeps, the
    // TikTok review dispatch, the web and agent retries, the platform and
    // account overrides, and the resume of an interrupted publish.
    // ─────────────────────────────────────────────────────────────────────
    let droppedTikTokTargets: Array<{ accountId: string; platform: string }> = [];
    let resolvedAccounts = accounts ?? [];
    // The message the customer reads for a TikTok destination the allowlist
    // dropped. It says what happened and what to do, and it names no limit and
    // no handle: the limit lives in the database and the handle belongs to
    // the account, not to the report.
    const droppedTikTokAllowlistMessage =
      "This post was not published to TikTok because that account was not part of the destinations this post reserved. Edit the post to publish to it.";
    if (snapshot && snapshot.tiktokAllowlistEnforced) {
      const resolved = resolvePublishTargets(
        {
          platforms: platformsToPost,
          metadata: effectiveMetadata,
          // The EFFECTIVE selection is the one the accounts above were read
          // with. A platform override or a retry names its own accounts, and
          // the metadata of the row still carries the selection the owner
          // made when the post was written: filtering the accounts against
          // THAT one would drop every account the override had just named.
          selectedAccountIds,
          tiktok_reserved_account_ids: snapshot.tiktokReservedAccountIds,
          tiktok_allowlist_enforced: true,
        },
        (accounts ?? []).map((account) => ({
          id: account.id,
          platform: account.platform,
          is_active: account.is_active,
        })),
      );
      const allowed = new Set(resolved.targets.map((target) => target.accountId));
      droppedTikTokTargets = resolved.droppedTikTokTargets;
      resolvedAccounts = (accounts ?? []).filter((account) => allowed.has(account.id));
      if (droppedTikTokTargets.length > 0) {
        const logError = await writeLogRow(supabase, {
          level: "warn", category: "post", source: "process-post", user_id: post.user_id,
          message: "TikTok destinations outside the reserved set were not published to",
          metadata: {
            event: "tiktok_allowlist_narrowed",
            post_id,
            dropped_count: droppedTikTokTargets.length,
            empty_allowlist: resolved.tiktokAllowlistEmpty,
          },
        });
        if (logError) console.error("TikTok allowlist log failed:", logError);
      }
    }
    accounts = resolvedAccounts;

    const settleDroppedTikTokDestinations = async () => {
      const settledIds: string[] = [];
      let firstError: string | null = null;
      let allIdentified = true;
      for (const dropped of droppedTikTokTargets) {
        const settled = await settlePlatformPost(supabase, {
          platformPostId: null,
          postId: post_id,
          socialAccountId: dropped.accountId,
          platform: dropped.platform,
          status: "failed",
          errorMessage: droppedTikTokAllowlistMessage,
        });
        if (settled.error) {
          firstError ??= settled.error;
          console.error("Could not record the dropped TikTok destination:", settled.error);
        }
        if (settled.id) {
          settledIds.push(settled.id);
        } else {
          allIdentified = false;
          if (!settled.error) {
            console.error("Could not record the dropped TikTok destination: missing result id");
          }
          firstError ??= "Failed dropped TikTok result identity unavailable";
        }
      }
      return { settledIds, firstError, allIdentified };
    };

    // ─────────────────────────────────────────────────────────────────────
    // Guard: if no active accounts remain, settle any allowlist-dropped TikTok
    // destinations and finalize immediately (prevents blank History entries).
    // When other destinations WILL publish, defer settling droppedTikTokTargets
    // until after fan-out enrollment and provider dispatch so
    // partner_settle_platform_post_legacy cannot finalize `posts` prematurely.
    // ─────────────────────────────────────────────────────────────────────
    if (!accounts || accounts.length === 0) {
      if (droppedTikTokTargets.length > 0) {
        await settleDroppedTikTokDestinations();
        await supabase.from("posts").update({ status: "failed" }).eq("id", post_id);
        await scrubSettledPostCaptionForPost(supabase, post_id);
        return createErrorResponse(droppedTikTokAllowlistMessage, 400);
      }
      const msg = selectedAccountIds.length > 0
        ? "No active social accounts found for the selected account IDs"
        : "No active social accounts found for the selected platforms";
      console.error(msg, { postId: post_id, platformsToPost, selectedAccountIds });
      if (resume) {
        const logError = await writeLogRow(supabase, {
          level: "error", category: "post", source: "process-post", user_id: post.user_id,
          message: "Deferred account scope was unavailable; pending state retained",
          metadata: { event: "deferred_account_refused", post_id, platform_post_id: resume.platformPostId },
        });
        if (logError) console.error("Deferred account refusal log failed:", logError);
        return createErrorResponse("The deferred account is no longer active or owned by this post owner. Retry reconciliation after restoring access.", 503);
      }
      await supabase.from("posts").update({ status: "failed" }).eq("id", post_id);
      await scrubSettledPostCaptionForPost(supabase, post_id);
      return createErrorResponse(msg, 400);
    }

    // A direct override must not bypass the uncertain-image retry exclusion used
    // by SQL and n8n/MCP. Proven failures on other accounts remain eligible.
    if (!resume && accounts.some((account) => account.platform === "threads")) {
      const threadAccountIds = accounts.filter((account) => account.platform === "threads").map((account) => account.id);
      const { data: failedThreads, error: failedThreadsError } = await supabase
        .from("platform_posts")
        .select("social_account_id, response_data")
        .eq("post_id", post_id)
        .eq("platform", "threads")
        .eq("status", "failed")
        .in("social_account_id", threadAccountIds);
      const blocked = new Set<string>();
      if (!failedThreadsError) {
        for (const row of failedThreads ?? []) {
          const deferred = (row.response_data as { deferred?: Record<string, unknown> } | null)?.deferred;
          const isUnresolvedSend = deferred?.media_type === "IMAGE" || deferred?.kind === "threads_carousel";
          if (isUnresolvedSend && deferred.publish_outcome === "uncertain" && row.social_account_id) {
            blocked.add(row.social_account_id);
          }
        }
      }
      const refuseRetry = async (message: string, statusCode: number) => {
        const logError = await writeLogRow(supabase, {
          level: "error", category: "post", source: "process-post", user_id: post.user_id,
          message: "Threads image retry refused without provider work or result deletion",
          metadata: { event: "threads_uncertain_retry_refused", post_id, account_ids: [...blocked], detail: message },
        });
        if (logError) console.error("Threads uncertain-retry refusal log failed:", logError);
        if (!await restoreUnpublishedClaim()) {
          return createErrorResponse("Threads image retry was refused and the prior parent state could not be restored. Current state was not replaced intentionally.", 503);
        }
        return createErrorResponse(message, statusCode);
      };
      if (failedThreadsError) {
        return await refuseRetry("Could not verify whether this Threads result is safe to retry. No publish was started.", 503);
      }
      if (blocked.size > 0 && accounts.every((account) => blocked.has(account.id))) {
        return await refuseRetry("Threads publish outcome is uncertain. Manual reconciliation is required before any retry.", 409);
      }
      if (blocked.size > 0) {
        accounts.splice(0, accounts.length, ...accounts.filter((account) => !blocked.has(account.id)));
      }
    }

    const fanoutTargetAccountIds: string[] = Array.from(new Set([
      ...accounts.map((a) => a.id),
      ...(!resume ? droppedTikTokTargets.map((d) => d.accountId) : []),
    ]));
    const fanoutTargetAccountIdSet = new Set(fanoutTargetAccountIds);

    let retainedPlatformPostIds: string[] = [];
    if (!resume) {
      const { data: priorSuccesses, error: priorSuccessesError } = await supabase
        .from("platform_posts")
        .select("id, social_account_id, platform")
        .eq("post_id", post_id)
        .eq("status", "success");
      if (priorSuccessesError) {
        await writeLogRow(supabase, {
          level: "error", category: "post", source: "process-post", user_id: post.user_id,
          message: "Prior successful publications could not be read; no provider work started",
          metadata: { event: "prior_publication_read_failed", post_id },
        });
        const restored = await restoreUnpublishedClaim();
        return createErrorResponse(restored
          ? "Could not verify prior successful platform posts for retry safety. Prior state restored."
          : "Could not verify prior successful platform posts or restore the processing claim. Current state retained.", 503);
      }
      retainedPlatformPostIds = (priorSuccesses ?? [])
        .filter((r: { id?: string | null; social_account_id?: string | null; platform?: string | null }) =>
          typeof r.id === "string" &&
          typeof r.social_account_id === "string" &&
          (!fanoutTargetAccountIdSet.has(r.social_account_id) || (retryRun && r.platform === "instagram"))
        )
        .map((r: { id: string }) => r.id);
    }

    let enrolledCandidateId: string | null = null;
    let requiresImageFanoutClosure = false;
    if (!resume && claim.processingStartedAt) {
      try {
        const { data: enrollData, error: enrollError } = await supabase.rpc("enroll_post_notification_recovery", {
          p_post_id: post_id,
          p_expected_processing_started_at: claim.processingStartedAt,
          p_expected_content: threadsImageContentFence(post),
          p_target_account_ids: fanoutTargetAccountIds,
          p_retained_platform_post_ids: retainedPlatformPostIds,
        });
        if (enrollError) {
          console.warn("[process-post] enroll_post_notification_recovery RPC error:", enrollError);
        } else {
          const res = enrollData as { enrolled?: boolean; candidate_id?: string; requires_image_fanout_closure?: boolean } | null;
          if (res?.enrolled && typeof res.requires_image_fanout_closure === "boolean") {
            enrolledCandidateId = typeof res.candidate_id === "string" ? res.candidate_id : null;
            requiresImageFanoutClosure = res.requires_image_fanout_closure;
          }
        }
      } catch (enrollErr) {
        console.warn("[process-post] enroll_post_notification_recovery failed:", enrollErr);
      }
      if (!enrolledCandidateId) {
        await writeLogRow(supabase, { level: "error", category: "post", source: "process-post", user_id: post.user_id, message: "Publication stopped before provider execution because notification enrollment was unconfirmed", metadata: { event: "notification_enrollment_unconfirmed", post_id } });
        const restored = await restoreUnpublishedClaim();
        return createErrorResponse(restored
          ? "Publication admission could not be confirmed; prior state restored without provider work"
          : "Publication admission and prior state restoration could not be confirmed; no provider operation was started", 503);
      }
    }

    const failMediaPreparation = async (message: string, statusCode = 503) => {
      let resultWriteError: string | null = null;
      const failedRowIds: string[] = [];
      if (!resume) {
        for (const account of accounts) {
          const settled = await settlePlatformPost(supabase, {
            platformPostId: null, postId: post_id,
            socialAccountId: account.id, platform: account.platform,
            status: "failed", errorMessage: message,
          });
          if (settled.error) {
            resultWriteError = settled.error;
            console.error("Could not record media preparation retry target:", settled.error);
          }
          if (settled.id) failedRowIds.push(settled.id);
          else resultWriteError = resultWriteError ?? "Failed result identity unavailable";
        }
        if (droppedTikTokTargets.length > 0) {
          const droppedOutcome = await settleDroppedTikTokDestinations();
          if (droppedOutcome.firstError || !droppedOutcome.allIdentified) {
            resultWriteError ??= droppedOutcome.firstError ?? "Failed dropped TikTok result identity unavailable";
          }
          failedRowIds.push(...droppedOutcome.settledIds);
        }
        if (!resultWriteError && enrolledCandidateId && claim.processingStartedAt) {
          const { data: closed, error: closeError } = await supabase.rpc("close_post_fanout", {
            p_post_id: post_id, p_expected_processing_started_at: claim.processingStartedAt,
            p_expected_content: threadsImageContentFence(post), p_exact_platform_post_ids: failedRowIds,
            p_retained_platform_post_ids: retainedPlatformPostIds,
          });
          if (closeError || closed?.closed !== true) resultWriteError = "Media failure completion could not be confirmed";
          else {
            if (closed.ready === true) await announceFinalPost(supabase, post, closed.status, [], true);
            await scrubSettledPostCaptionForPost(supabase, post_id);
          }
        }
      }
      // The settlement seam owns final rollup; incomplete target recording must remain sweepable.
      const { error: statusError } = resultWriteError
        ? await supabase.from("posts").update({ status: "processing" }).eq("id", post_id)
          .eq("status", "processing").eq("processing_started_at", claim.processingStartedAt)
        : { error: null };
      if (statusError) console.error("Could not preserve incomplete retry-target recording:", statusError.message);
      const { error: logError } = await supabase.from("system_logs").insert({
        level: "error",
        category: "post",
        source: "process-post",
        message,
        user_id: post.user_id,
        metadata: {
          event: "media_preparation_failed", post_id,
          status_update_failed: Boolean(statusError),
          result_write_failed: Boolean(resultWriteError),
          resume_platform_post_id: resume?.platformPostId ?? null,
        },
      });
      if (logError) console.error("Could not log media preparation failure:", logError.message);
      return createErrorResponse(message, statusError || resultWriteError ? 500 : resume ? 503 : statusCode);
    };

    // ─────────────────────────────────────────────────────────────────────
    // Step 3: Get media files and generate URLs
    // ─────────────────────────────────────────────────────────────────────
    let mediaFiles: MediaFile[] = [];
    const allowedWorkspaceIds: string[] = Array.from(new Set(
      (accounts ?? [])
        .map((account: { workspace_id?: string | null }) => account.workspace_id ?? null)
        .filter((workspaceId): workspaceId is string => typeof workspaceId === "string" && workspaceId.length > 0),
    ));
    if (post.media_file_ids && post.media_file_ids.length > 0) {
      // Two structurally-scoped reads, never a post-wide fetch. Personal media
      // must belong to the post owner. Partner media belongs to a WORKSPACE,
      // not to that owner, and is admitted only through a workspace the post's
      // target accounts actually selected. Both paths still go through the
      // bucket/path assertions in resolveMediaUrl before any signing.
      const ownedRead = await supabase
        .from("media_files")
        .select("*")
        .in("id", post.media_file_ids)
        .eq("user_id", post.user_id);
      if (ownedRead.error) {
        console.error("Could not read post media:", ownedRead.error.message);
        return await failMediaPreparation("Could not read post media. Retry the publish.");
      }
      let files = ownedRead.data ?? [];
      if (allowedWorkspaceIds.length > 0) {
        const partnerRead = await supabase
          .from("media_files")
          .select("*")
          .in("id", post.media_file_ids)
          .eq("storage_bucket", "partner-media")
          .in("workspace_id", allowedWorkspaceIds);
        if (partnerRead.error) {
          console.error("Could not read partner post media:", partnerRead.error.message);
          return await failMediaPreparation("Could not read post media. Retry the publish.");
        }
        const seen = new Set(files.map((file) => file.id));
        files = [...files, ...(partnerRead.data ?? []).filter((file) => !seen.has(file.id))];
      }

      mediaFiles = orderPostMediaFiles(post.media_file_ids, files);
      console.log("Media files:", mediaFiles.length);

      const missingMediaFileIds = getMissingMediaFileIds(post.media_file_ids, mediaFiles);
      if (missingMediaFileIds.length > 0) {
        const message = `Post media is unavailable. Re-upload all ${post.media_file_ids.length} media item(s) before retrying.`;
        console.error(message, { postId: post_id, missingMediaFileIds });
        return await failMediaPreparation(message, 422);
      }

      // The scan-state rule is enforced HERE, at the publish, not only when
      // the post was created: a file marked `rejected` after creation must
      // not reach a provider. Same shared rule as POST /v1/messages and
      // POST /v1/posts (partnerMediaStore.mediaSendability); every row is
      // `available` today because nothing sets another state yet.
      const unsendable = mediaFiles.filter((file) =>
        !mediaSendability({ scanState: (file as { scan_state?: string | null }).scan_state ?? "available" }).ok
      );
      if (unsendable.length > 0) {
        const message = `Post media cannot be published: ${unsendable.length} file(s) are pending or rejected by scanning.`;
        console.error(message, { postId: post_id, mediaFileIds: unsendable.map((file) => file.id) });
        return await failMediaPreparation(message, 422);
      }
    }

    // Generate URLs for media files (provider-aware: prefer the delivery URL of the
    // read-preference provider, fall back to the other provider, then legacy paths).
    const mediaUrls: string[] = [];
    const providerPreferenceOrder = await cdnReadPreferenceOrder(supabase);
    // The hosts a delivery URL may point at, and the owner the media belongs
    // to: a media row is a row the customer may write, so the resolver is told
    // what may be read rather than what is stored.
    const mediaHosts = await approvedMediaHostSet(supabase);
    // The workspaces this post publishes into. The partner API writes its media
    // under the workspace's own prefix, so the media of one of these
    // workspaces may be read and the media of another one may not.
    const allowedWorkspaceSet: ReadonlySet<string> = new Set<string>(allowedWorkspaceIds);

    // Provider state per media file (single query for the whole post). Rows are
    // matched against each file's current_object_version afterwards — renames bump
    // the version, and the stale version-1 rows stay 'ready' with dead URLs.
    const providerRowsByMedia = await loadMediaProviderRows(supabase, mediaFiles);

    for (const file of mediaFiles) {
      let resolvedUrl: string | null = null;
      try {
        resolvedUrl = await resolveMediaUrl(supabase, file, providerRowsByMedia, {
          preferenceOrder: providerPreferenceOrder,
          ownerUserId: post.user_id,
          allowedWorkspaceIds: allowedWorkspaceSet,
          approvedHosts: mediaHosts,
        });
      } catch (signingError) {
        console.error(`Failed to create a delivery URL for media ${file.id}:`, redactProviderText(signingError));
        return await failMediaPreparation("Could not create a delivery URL for post media. Retry the publish.");
      }
      if (!resolvedUrl) {
        console.error(`No delivery URL could be resolved for media ${file.id}`);
        return await failMediaPreparation("Could not create a delivery URL for post media. Retry the publish.");
      }
      mediaUrls.push(resolvedUrl);
    }

    // ─────────────────────────────────────────────────────────────────────



    // ─────────────────────────────────────────────────────────────────────
    // Step 3.5: JIT Token Refresh for YouTube
    // YouTube tokens expire every hour. Refresh inline before posting.
    // ─────────────────────────────────────────────────────────────────────
    const postSource = (post as any).source || 'frontend';
    console.log(`[JIT] Checking YouTube tokens for post ${post_id} (source: ${postSource}, platforms: ${post.platforms?.join(',')})`);

    for (const account of (accounts || [])) {
      if (account.platform !== 'youtube' || account.auth_provider === 'composio') continue;

      // The refresh is ONE rule, shared with the continuation: a token that
      // expires within half an hour is refreshed before the provider is
      // contacted.
      const token = await refreshYoutubeAccessToken({
        supabase,
        account: {
          id: account.id,
          accessToken: account.access_token ?? null,
          refreshToken: account.refresh_token ?? null,
          tokenExpiresAt: account.token_expires_at ?? null,
          needsReauth: account.needs_reauth === true,
        },
      }).catch((error) => {
        console.warn("[JIT] YouTube token refresh failed:", redactProviderText(error));
        return null;
      });
      if (!token) continue;

      // The refresh can lose its conditional update to a concurrent reconnect.
      // Use the current stored credential if the helper read it back.
      if (token.accessToken) {
        account.access_token = token.accessToken;
        account.token_expires_at = token.expiresAt;
      }
      if (token.refreshed) {
        console.log(`[JIT] YouTube token refreshed for account ${account.id}, expires: ${token.expiresAt} (source: ${postSource}, post: ${post_id})`);

        // Write to system_logs for observability
        await supabase.from('system_logs').insert({
          level: 'info',
          category: 'token',
          source: 'process-post-jit',
          message: `YouTube token refreshed via JIT (source: ${postSource})`,
          user_id: post.user_id,
          metadata: {
            event: 'jit_refresh_success',
            platform: 'youtube',
            account_id: account.id,
            post_id: post_id,
            post_source: postSource,
            new_expires_at: token.expiresAt,
          },
        });
        continue;
      }

      if (!token.reason) continue;

      // A reauthentication refusal stops the publish for this account even
      // when the cached access token still looks usable: the refresh just
      // proved the grant is dead. Clearing the in-memory credential makes the
      // shared admission check refuse the account before the provider is
      // contacted — the same rule the continuation path applies.
      if (youtubeJitRefusalStopsPublish(token)) {
        account.access_token = null;
      }

      const errorLog = youtubeJitRefusalLogEntry(token, {
        accountId: account.id,
        postId: post_id,
        postSource,
        userId: post.user_id,
      });
      if (!errorLog) {
        console.log(`[JIT] YouTube token refresh deferred for account ${account.id} (${token.reason}) (source: ${postSource}, post: ${post_id})`);
        continue;
      }

      console.warn(`[JIT] The YouTube token of account ${account.id} was not refreshed (${token.reason}) (source: ${postSource}, post: ${post_id})`);

      await supabase.from('system_logs').insert(errorLog);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Step 4: Post to each platform
    // ─────────────────────────────────────────────────────────────────────
    let hasSuccess = false;
    let hasFailed = false;
    // An account whose Meta container is left for reconcile-deferred-publishes.
    let hasDeferred = false;
    // The open YouTube row a pending handoff names; the restore asks the database whether it is still open.
    let youtubePendingRowId: string | null = null;
    // The attempt rows of this run's TikTok destinations, pending and settled.
    // The restore asks the database whether they are still open, and the
    // fan-out is closed again when a webhook settled one in the meantime.
    const tiktokAttempts: Array<{ platformPostId: string; socialAccountId: string }> = [];
    const managedImageFence = claim.processingStartedAt
      ? { processingStartedAt: claim.processingStartedAt, content: threadsImageContentFence(post) }
      : null;
    let imageHandoff: { processingStartedAt: string; content: Record<string, unknown> } | null = null;
    const platformResults: PlatformResultSummary[] = [];
    const exactPlatformPostIds: string[] = [];
    let fanoutWriteFailed = false;
    let unconfirmedTerminalReadResponse: Response | null = null;

    for (const account of (accounts || [])) {
      console.log(`Posting to ${account.platform}...`);
      // Stories this account published. They are live whatever the reel after them does and
      // whether or not their row was written, so they count in the roll-up and the notifications
      // (below); only the ones whose row was written may be dropped from a pending row's carry.
      const stories = newStoryLedger();
      let lastStoryRecordError: string | null = null;
      const timingForAccount = accountTiming(timing, nowMs(), WORKER_STARTED_AT_MS);
      let imageExecution: ResumeContext | null = resume?.deferral.media_type === "IMAGE" ? resume : null;
      let imageResponseData: Record<string, unknown> | null = imageExecution ? resumeResponseData : null;
      let imageOutcomeAcknowledged = false;
      const observeMetaReply = account.platform === "facebook" || account.platform === "instagram"
        ? nativeReauthObserver(account, post.user_id, supabase, metaReauthWrites)
        : undefined;

      try {
        let result: PlatformPostResult;
        let independentStory = false;

        // Dispatch to platform-specific handler (alphabetical order)
        switch (account.platform) {
          case "bluesky":
            result = await postToBluesky(account, post, mediaUrls, supabase);
            break;
          case "facebook":
            result = await postToFacebook(account, post, mediaUrls, mediaFiles, observeMetaReply);
            break;
          case "instagram": {
            const primaryIsVideo = mediaFiles.length > 0
              ? publishesAsReel(mediaKind(mediaFiles[0]))
              : isVideoUrl(mediaUrls[0]);
            const primaryPost = await prepareIndependentStory(post, account.id, primaryIsVideo, async (postId, accountId, userId) => {
              const { data, error } = await supabase.rpc("prepare_instagram_story", {
                p_post_id: postId, p_account_id: accountId, p_user_id: userId,
              });
              if (error) throw new Error("story_intent_unavailable");
              return data === true;
            });
            independentStory = primaryPost !== post;
            const igAuthType = (account as any).ig_auth_type || (account.account_metadata as Record<string, unknown>)?.account_type;
            const recorded = retryRun ? await recordedOnRetry(supabase, post_id, account.id) : null;
            const retry: RetryState = recorded
              ? {
                storyRecorded: recorded.story,
                feedRecorded: recorded.feed,
                recordedMediaIds: (ids) => recordedMediaIdsFor(supabase, post_id, account.id, ids),
              }
              : NOT_A_RETRY;
            if (igAuthType === 'business_login') {
              let blTiming = timingForAccount;
              const carriedStory = timingForAccount.resume?.unrecordedStory ?? null;
              if (carriedStory) {
                // Login mode switched from Page Login to Business Login while carrying an unrecorded
                // live Story: record it against `stories` and exactPlatformPostIds before resuming,
                // and pass a copy without the carry so original `resume` retains the carried ID.
                const recordError = await recordLiveStory(
                  supabase,
                  { postId: post_id, account, story: carriedStory, onRecorded: (id) => exactPlatformPostIds.push(id) },
                  stories,
                );
                if (recordError) {
                  lastStoryRecordError = recordError;
                } else if (timingForAccount.resume) {
                  blTiming = {
                    ...timingForAccount,
                    resume: { ...timingForAccount.resume, unrecordedStory: null },
                  };
                }
              }
              result = await postToInstagramBusinessLogin(account, primaryPost, mediaUrls, mediaFiles, supabase, post_id, blTiming, retry, (id) => {
                if (id) exactPlatformPostIds.push(id);
                else fanoutWriteFailed = true;
              }, observeMetaReply);
            } else {
              result = await postToInstagram(account, primaryPost, mediaUrls, mediaFiles, supabase, timingForAccount, async (story) => {
                const recordError = await recordLiveStory(supabase, { postId: post_id, account, story, onRecorded: (id) => exactPlatformPostIds.push(id) }, stories);
                if (recordError) lastStoryRecordError = recordError;
                return recordError;
              }, retry, async (error) => {
                const settled = await settlePlatformPost(supabase, {
                  platformPostId: null,
                  postId: post_id,
                  socialAccountId: account.id,
                  platform: "instagram",
                  status: "failed",
                  errorMessage: error,
                  responseData: { ig_post_subtype: "story", account_username: account.platform_username },
                });
                if (settled.id) exactPlatformPostIds.push(settled.id);
                if (settled.error || !settled.id) fanoutWriteFailed = true;
                return settled.error;
              }, observeMetaReply);
            }
            break;
          }
          case "linkedin":
            result = await postToLinkedIn(account, post, mediaUrls);
            break;
          case "pinterest":
            result = await postToPinterest(account, post, mediaUrls, supabase, claim.processingStartedAt);
            break;
          case "reddit":
            result = await postToReddit(account, post, mediaUrls);
            break;
          case "threads": {
            const imageCheckpoint: ThreadsImageCheckpoint = async (deferral) => {
              if (!claim.processingStartedAt) throw new ThreadsCheckpointUnavailable("Threads image claim fence unavailable");
              if (managedImageFence) imageHandoff = managedImageFence;
              const expectedContent = threadsImageContentFence(post);
              const responseData = {
                deferred: deferral,
                account_username: account.platform_username,
                account_metadata: account.account_metadata,
                account_updated_at: (account as SocialAccount & { updated_at?: string | null }).updated_at ?? null,
                content_fence: expectedContent,
              };
              const { data, error } = await supabase.rpc("record_threads_image_checkpoint", {
                p_post_id: post_id,
                p_social_account_id: account.id,
                p_response_data: responseData,
                p_expected_processing_started_at: claim.processingStartedAt,
                p_expected_content: expectedContent,
                p_target_account_ids: fanoutTargetAccountIds,
                p_retained_platform_post_ids: retainedPlatformPostIds,
              });
              if (error || typeof data !== "string" || !data) {
                if (error && (
                  error.message?.includes("is in status failed") ||
                  error.message?.includes("is in status canceled") ||
                  error.message?.includes("cancelled or retried attempt")
                )) {
                  throw new ThreadsCheckpointCanceled(error.message || "Threads image checkpoint refused: parent state changed or canceled");
                }
                throw new ThreadsCheckpointUnavailable("Threads image checkpoint could not be confirmed");
              }
              exactPlatformPostIds.push(data);
              const executionId = crypto.randomUUID();
              const { data: claimed, error: inlineClaimError } = await supabase.rpc("claim_threads_image_inline_execution", {
                p_platform_post_id: data,
                p_post_id: post_id,
                p_social_account_id: account.id,
                p_expected_container_id: deferral.container_id,
                p_expected_processing_started_at: claim.processingStartedAt,
                p_expected_content: expectedContent,
                p_execution_id: executionId,
              });
              if (inlineClaimError) {
                const logError = await writeLogRow(supabase, {
                  level: "error", category: "post", source: "process-post", user_id: post.user_id,
                  message: "Threads image inline claim was not acknowledged; no status or publish call was made",
                  metadata: { event: "threads_image_inline_claim_unavailable", post_id, platform_post_id: data },
                });
                if (logError) console.error("Threads image inline claim refusal log failed:", logError);
                throw new ThreadsCheckpointUnavailable("Threads image inline execution claim could not be confirmed");
              }
              if (claimed === null) {
                const logError = await writeLogRow(supabase, {
                  level: "info", category: "post", source: "process-post", user_id: post.user_id,
                  message: "Threads image inline execution was refused; the durable checkpoint remains for reconciliation",
                  metadata: { event: "threads_image_inline_claim_refused", post_id, platform_post_id: data },
                });
                if (logError) console.error("Threads image inline claim refusal log failed:", logError);
                return { platformPostId: data, responseData, execution: null };
              }
              const claimedData = claimed as { platform_post_id?: unknown; response_data?: unknown } | null;
              const authoritativeData = claimedData?.response_data &&
                  typeof claimedData.response_data === "object" && !Array.isArray(claimedData.response_data)
                ? claimedData.response_data as Record<string, unknown>
                : null;
              const authoritativeDeferral = readDeferral(authoritativeData);
              if (claimedData?.platform_post_id !== data || !authoritativeData || !authoritativeDeferral ||
                authoritativeDeferral.container_id !== deferral.container_id ||
                authoritativeDeferral.attempt_started_at !== claim.processingStartedAt ||
                authoritativeDeferral.execution_id !== executionId ||
                !authoritativeDeferral.execution_claimed_until ||
                authoritativeDeferral.claimed_until !== authoritativeDeferral.execution_claimed_until ||
                authoritativeDeferral.publish_attempt_id) {
                throw new ThreadsCheckpointUnavailable("Threads image inline claim returned no authoritative executable state");
              }
              const execution: ResumeContext = {
                platformPostId: data,
                deferral: authoritativeDeferral,
                inline: true,
                accountUpdatedAt: typeof authoritativeData.account_updated_at === "string" ? authoritativeData.account_updated_at : null,
              };
              Object.assign(execution, threadsImageExecutionCallbacks(
                supabase,
                post,
                execution,
                authoritativeData,
                (next) => { imageResponseData = next; },
              ));
              imageExecution = execution;
              imageResponseData = authoritativeData;
              imageHandoff = { processingStartedAt: claim.processingStartedAt, content: expectedContent };
              return { platformPostId: data, responseData: authoritativeData, execution };
            };
            result = await postToThreads(account, post, mediaUrls, timingForAccount, imageCheckpoint, claim.processingStartedAt);
            break;
          }
          case "tiktok": {
            // The attempt is recorded before the first upload byte, and the
            // attempt stamp of this claim is what the admission compares
            // under the parent lock. A worker that cannot name its own claim
            // may not upload.
            const reviewSubmissionId = requiredReviewSubmissionId(post);
            const attemptStartedAt = claim.processingStartedAt ?? post.processing_started_at ?? null;
            if (!attemptStartedAt) {
              throw new TikTokAttemptRefused("attempt_fence_unavailable");
            }
            result = await postToTikTok(account, post, mediaUrls, supabase, {
              processingStartedAt: attemptStartedAt,
              reviewSubmissionId,
              deadlineMs: workerPublishDeadline(
                interactiveWorkerStartMs(WORKER_STARTED_AT_MS, nowMs(), requestStartedAt),
              ),
            });
            break;
          }
          case "twitter":
            result = await postToTwitter(account, post, mediaUrls, supabase);
            break;
          case "youtube": {
            if (account.auth_provider === "composio") {
              result = await publishYouTubeViaComposio(account, post, mediaFiles, {
                admin: supabase,
                client: composioClientFromEnv(),
                signedUrlFor: async (file) => {
                  // The service role can sign ANY bucket. Validate the row's
                  // owner, bucket and object prefix before minting a URL;
                  // partner-media needs a workspace this worker has admitted,
                  // which this path never does.
                  assertMediaRowAdmissible(file as MediaFileRow, {
                    ownerUserId: post.user_id,
                    allowedWorkspaceIds: new Set<string>(),
                  });
                  const { data, error } = await supabase.storage
                    .from(file.storage_bucket)
                    .createSignedUrl(file.file_path, 3600);
                  if (error || !data?.signedUrl) throw new Error("youtube_media_sign_failed");
                  return data.signedUrl;
                },
              });
              break;
            }
            // The native YouTube path admits the upload BEFORE the provider is
            // contacted.
            //
            // The admission creates the private session AND the public pending
            // platform_posts row in one transaction. That is what closes the
            // window where a post had a pending row that no continuation
            // could claim, and it is what the sweeper respects while the
            // upload is in flight: the post is never declared "safe to
            // retry" while the provider may already hold a video.
            //
            // The resolved targets of this run are handed over, so the
            // continuation knows the account was really targeted and not
            // merely owned by the customer.
            const resolvedTargetAccountIds = (accounts ?? []).map((entry) => entry.id);
            result = await postToYouTube(
              account,
              post,
              mediaUrls,
              mediaFiles,
              supabase,
              claim.processingStartedAt ?? null,
              resolvedTargetAccountIds,
            );
            break;
          }
          default:
            throw new Error(`Unsupported platform: ${account.platform}`);
        }

        imageOutcomeAcknowledged = imageExecution?.deferral.media_type === "IMAGE";
        if (result.deferredHandoff) {
          platformResults.push(pendingDestinationResult(account.platform));
          hasDeferred = true;
          if (!claim.processingStartedAt) throw new ThreadsCheckpointUnavailable("Threads image handoff claim fence unavailable");
          imageHandoff = { processingStartedAt: claim.processingStartedAt, content: threadsImageContentFence(post) };
          console.log(`[threads] image checkpoint ${result.deferredHandoff.platformPostId} left for the reconciler`);
          continue;
        }

        if (result.pendingContinuation) {
          // The upload continues in a later worker. The row stays pending and
          // the post stays processing, so the sweeper leaves it alone and the
          // continuation settles it when the video is there.
          platformResults.push(pendingDestinationResult(account.platform));
          hasDeferred = true;
          if (result.pendingPlatformPostId) exactPlatformPostIds.push(result.pendingPlatformPostId);
          if (account.platform === "youtube" && result.pendingPlatformPostId) youtubePendingRowId ??= result.pendingPlatformPostId;
          // A PENDING attempt row of this run is remembered too: a webhook may
          // settle it while the parent is being restored, and the fan-out is
          // closed again from that row.
          if (account.platform === "tiktok" && result.pendingPlatformPostId) {
            tiktokAttempts.push({ platformPostId: result.pendingPlatformPostId, socialAccountId: account.id });
          }
          console.log(`[${account.platform}] upload left for the continuation`);
          continue;
        }

        // If the platform handler already wrote its own platform_posts rows
        // (e.g. Instagram fan-out into story/reel/feed), skip the default insert.
        if (result.selfWroteRows) {
          const subResults = result.subResults || [];
          for (const sub of subResults) {
            // Provider IDs are not platform_posts primary keys.
            platformResults.push({
              platform: account.platform,
              status: sub.status,
              platform_post_url: sub.url,
              error_message: sub.error,
            });
            if (sub.status === "success") hasSuccess = true;
            else hasFailed = true;
          }
          if (result.unconfirmedTerminalResponse) {
            unconfirmedTerminalReadResponse ??= result.unconfirmedTerminalResponse;
          }
          console.log(`[${account.platform}] handler wrote ${subResults.length} rows itself (selfWroteRows)`);
          continue;
        }

        // TikTok owns its row. The attempt was recorded BEFORE the first upload
        // byte, so the handler either settled that row itself or left it
        // pending for the recovery pass. A second insert here would give one
        // publish id two rows, and a failed row without a publish id is
        // exactly the false failure this path exists to remove.
        const isTikTok = account.platform === "tiktok";
        const resultStatus = isTikTok
          ? (result.settledStatus ?? "success")
          : "success";

        // Save result to platform_posts
        const warnings = (result as any).warnings || [];
        const locationDebug = (result as any).location_debug;
        const topicTagDebug = (result as any).topic_tag_debug;
        const unrecordedStoryRef = (result as { unrecorded_story?: StoryRef }).unrecorded_story;
        if (unrecordedStoryRef) {
          const logError = await writeLogRow(supabase, liveReelUnrecordedStoryLog(post.user_id, post_id, resume?.platformPostId ?? null, unrecordedStoryRef));
          if (logError) console.error("[process-post] could not log the unrecorded story either:", logError);
        }
        const baseResponseData: Record<string, unknown> = {
          ...(imageExecution?.deferral.media_type === "IMAGE"
            ? {
              ...imageResponseData,
              deferred: mergeDeferredFields(imageResponseData, imageExecution.deferral as unknown as Record<string, unknown>),
            }
            : {}),
          ...(independentStory && result.publicationSubtype === "reel" ? { ig_post_subtype: "reel" } : {}),
          tiktok_publish_id: result.id,
          account_username: account.platform_username,
          account_metadata: account.account_metadata,
          ...(warnings.length > 0 ? { warnings } : {}),
          ...(locationDebug ? { location_debug: locationDebug } : {}),
          ...(topicTagDebug ? { topic_tag_debug: topicTagDebug } : {}),
          ...(unrecordedStoryRef ? { [UNRECORDED_STORY_KEY]: unrecordedStoryRef } : {}),
        };
        const responseData = account.platform === "youtube"
          ? withYoutubePublishEvidence(baseResponseData, youtubeSettlementEvidence(post.metadata))
          : baseResponseData;

        let platformPostRecord: { id: string } | null = null;
        if (isTikTok) {
          // The attempt row IS the result row of this destination. The worker
          // named it when it recorded the attempt, and the worker settled it
          // when the evidence was authoritative.
          if (!result.pendingPlatformPostId || result.settledStatus === undefined) {
            // The handler did not name its row or its outcome. The
            // destination is UNCONFIRMED: the post stays pending and no
            // failure is written, because a row that may exist must never be
            // reported as a failed publication.
            console.error("tiktok_attempt_row_missing");
            platformResults.push(pendingDestinationResult(account.platform));
            hasDeferred = true;
            continue;
          }
          platformPostRecord = { id: result.pendingPlatformPostId };
          tiktokAttempts.push({ platformPostId: result.pendingPlatformPostId, socialAccountId: account.id });
        } else if (result.settledByUpload && result.pendingPlatformPostId) {
          // The YouTube upload settled its own public row, fenced to the
          // worker that owned the upload. The row is already terminal, so the
          // loop records it instead of settling it a second time.
          platformPostRecord = { id: result.pendingPlatformPostId };
        } else {
          const settled = await settlePlatformPost(supabase, {
            // A resumed run settles the pending row the first run left.
            platformPostId: imageExecution?.platformPostId ?? resume?.platformPostId ?? result.pendingPlatformPostId ?? null,
            postId: post_id,
            socialAccountId: account.id,
            platform: account.platform,
            status: resultStatus,
            providerPostId: result.providerPostId ?? result.id ?? null,
            providerPostUrl: result.url ?? null,
            responseData,
          });
          if (settled.error) {
            console.error(`Error settling platform_posts record for ${account.platform}:`, settled.error);
            throw new Error(`Failed to save platform post: ${settled.error}`);
          }
          platformPostRecord = settled.id ? { id: settled.id } : null;
        }

        if (platformPostRecord?.id) {
          exactPlatformPostIds.push(platformPostRecord.id);
        }

        console.log(`Saved platform_posts record for ${account.platform}: ${platformPostRecord?.id}`);

        platformResults.push({
          platform: account.platform,
          status: resultStatus,
          platform_post_url: result.url,
          ...(resultStatus === "failed" && result.failureMessage
            ? { error_message: result.failureMessage }
            : {}),
        });

        if (resultStatus === "success") hasSuccess = true;
        else if (resultStatus === "failed") hasFailed = true;
        console.log(`Successfully posted to ${account.platform}`);

      } catch (caught) {
        if (caught instanceof TikTokAttemptRefused) {
          // Registration refused this dispatch. We have no authority to write
          // a terminal result for a different binding or a superseded attempt.
          const logError = await writeLogRow(supabase, {
            level: "warn", category: "post", source: "process-post", user_id: post.user_id,
            message: "TikTok upload withheld because the attempt could not be admitted",
            metadata: { event: "tiktok_attempt_refused", post_id, social_account_id: account.id },
          });
          if (logError) console.error("tiktok_attempt_refusal_log_failed");
          platformResults.push(pendingDestinationResult(account.platform));
          hasDeferred = true;
          continue;
        }
        if (imageOutcomeAcknowledged && imageExecution) {
          // Meta acknowledged publication (or reported PUBLISHED). A failed
          // success write cannot become a retryable publishing failure.
          const logError = await writeLogRow(supabase, {
            level: "error", category: "post", source: "process-post", user_id: post.user_id,
            message: "Threads image publication acknowledged but result recording was not confirmed; checkpoint retained",
            metadata: { event: "threads_image_success_unrecorded", post_id, platform_post_id: imageExecution.platformPostId },
          });
          if (logError) console.error("Threads image success-recording refusal log failed:", logError);
          if (accounts.length > 1 && !resumePlatformPostId) {
            const { data: currentPost, error: checkError } = await supabase
              .from("posts")
              .select("status, processing_started_at, user_id, caption, media_file_ids, metadata, platforms, scheduled_at, publish_requested_at, source")
              .eq("id", post_id)
              .maybeSingle();
            const contentOk = currentPost && await hashRequest(threadsImageContentFence(currentPost as PostData)) === await hashRequest(threadsImageContentFence(post));
            if (checkError || !currentPost || currentPost.status !== "processing" ||
                (claim.processingStartedAt && currentPost.processing_started_at !== claim.processingStartedAt) || !contentOk) {
              console.log("Parent post canceled, superseded, or content changed; stopping remaining fan-out");
              return createErrorResponse("Post processing was canceled or superseded. No further accounts published.", 409);
            }
            platformResults.push(pendingDestinationResult(account.platform));
            hasDeferred = true;
            continue;
          }
          return createErrorResponse("Threads image publication was acknowledged but recording could not be confirmed. The existing checkpoint will be reconciled; do not retry publication.", 503);
        }
        if (caught instanceof ThreadsCheckpointUnavailable) {
          if (caught instanceof ThreadsCheckpointCanceled) {
            const logError = await writeLogRow(supabase, {
              level: "info", category: "post", source: "process-post", user_id: post.user_id,
              message: "Threads checkpoint refused because parent state was canceled or changed; remaining fan-out halted",
              metadata: { event: "threads_checkpoint_canceled", post_id },
            });
            if (logError) console.error("Threads checkpoint cancellation log failed:", logError);
            return createErrorResponse("Post processing was canceled or superseded. No further accounts published.", 409);
          }
          try {
            const { error: logError } = await supabase.from("system_logs").insert({
              level: "error", category: "post", source: "process-post", user_id: post.user_id,
              message: "Threads container checkpoint unavailable; no new publish was started and pending state was retained",
              metadata: { event: "threads_checkpoint_refused", post_id, platform_post_id: imageExecution?.platformPostId ?? resume?.platformPostId ?? null },
            });
            if (logError) console.error("Threads checkpoint refusal log failed");
          } catch {
            console.error("Threads checkpoint refusal log unavailable");
          }
          if (accounts.length > 1 && !resumePlatformPostId) {
            const { data: currentPost, error: checkError } = await supabase
              .from("posts")
              .select("status, processing_started_at, user_id, caption, media_file_ids, metadata, platforms, scheduled_at, publish_requested_at, source")
              .eq("id", post_id)
              .maybeSingle();
            const contentOk = currentPost && await hashRequest(threadsImageContentFence(currentPost as PostData)) === await hashRequest(threadsImageContentFence(post));
            if (checkError || !currentPost || currentPost.status !== "processing" ||
                (claim.processingStartedAt && currentPost.processing_started_at !== claim.processingStartedAt) || !contentOk) {
              console.log("Parent post canceled, superseded, or content changed; stopping remaining fan-out");
              return createErrorResponse("Post processing was canceled or superseded. No further accounts published.", 409);
            }
            platformResults.push(pendingDestinationResult(account.platform));
            hasDeferred = true;
            continue;
          }
          return createErrorResponse("Threads container checkpoint could not be confirmed. No new publish was started; retry reconciliation shortly.", 503);
        }
        let error = caught;
        if (error instanceof ContainerStillProcessing) {
          const stillProcessingNow = nowDate();
          const effectiveResume = imageExecution ?? resume;
          const activeImageResponseData = imageExecution === resume ? resumeResponseData : imageResponseData;
          const cleanedResumeData = dropRecordedStory(imageExecution ? activeImageResponseData : resumeResponseData, stories.recorded);
          const unrecordedCarriedStory = effectiveResume ? readUnrecordedStory(cleanedResumeData ?? null) : null;
          if (effectiveResume && effectiveResume.deferral.media_type !== "IMAGE" &&
              unrecordedCarriedStory && isPastGiveUp(effectiveResume.deferral, stillProcessingNow)) {
            const recovery = await recoverUnrecordedCarriedStory(supabase, {
              postId: post_id,
              userId: post.user_id,
              account,
              platformPostId: effectiveResume.platformPostId,
              executionDeferral: effectiveResume.deferral,
              recordedStoryIds: stories.recorded.map((story) => story.id),
              resolveErrorMessage: (freshDeferral) => deferralGiveUpMessage(freshDeferral),
              storyErrorText: lastStoryRecordError ?? "carried live story could not be recorded on resume",
              phase: "container_still_processing",
              now: nowDate,
            });
            const step4Update = step4RecoveryUpdate(recovery, account.platform, stories.live);
            if (step4Update.errorResponse) return step4Update.errorResponse;
            if (step4Update.settledId) exactPlatformPostIds.push(step4Update.settledId);
            if (step4Update.unconfirmedTerminalResponse) {
              unconfirmedTerminalReadResponse ??= step4Update.unconfirmedTerminalResponse;
            }
            platformResults.push(...step4Update.results);
            if (step4Update.hasSuccess) hasSuccess = true;
            if (step4Update.hasFailed) hasFailed = true;
            continue;
          }
          const recorded = await recordStillProcessing(supabase, settlePlatformPost, {
            postId: post_id,
            account,
            signal: error,
            resume: effectiveResume,
            // A story whose row this very run wrote must not be carried (and recorded) again.
            resumeResponseData: cleanedResumeData,
            recordedStoryIds: stories.recorded.map((story) => story.id),
          }, nowDate);
          if (recorded.platformPostId) exactPlatformPostIds.push(recorded.platformPostId);
          if (!recorded.error && !recorded.gaveUp) {
            console.log(`[${account.platform}] container ${error.containerId} still processing; left for the reconciler`);
            platformResults.push(pendingDestinationResult(account.platform));
            hasDeferred = true;
            continue;
          }
          if (!recorded.error) {
            if (recorded.alreadyTerminal && effectiveResume) {
              const resolved = await readAlreadyTerminalSummary(supabase, {
                userId: post.user_id,
                postId: post_id,
                platformPostId: effectiveResume.platformPostId,
                platform: account.platform,
              });
              if ("errorResponse" in resolved) {
                unconfirmedTerminalReadResponse ??= resolved.errorResponse;
                continue;
              }
              platformResults.push(...resolved.summary.results);
              if (resolved.summary.hasSuccess) hasSuccess = true;
              if (resolved.summary.hasFailed) hasFailed = true;
              continue;
            }
            const giveUpOutcomeMessage = recorded.settledErrorMessage ??
              (effectiveResume ? deferralGiveUpMessage(effectiveResume.deferral) : giveUpMessage(error.kind));
            platformResults.push({ platform: account.platform, status: "failed", error_message: giveUpOutcomeMessage });
            hasFailed = true;
            continue;
          }
          console.error(`[${account.platform}] could not record the deferred container:`, recorded.error);
          if (imageExecution?.deferral.media_type === "IMAGE") {
            const logError = await writeLogRow(supabase, {
              level: "error", category: "post", source: "process-post", user_id: post.user_id,
              message: "Threads image execution update was not confirmed; pending state was not settled",
              metadata: { event: "threads_image_stale_execution", post_id, platform_post_id: imageExecution.platformPostId },
            });
            if (logError) console.error("Threads image stale-execution log failed:", logError);
            if (accounts.length > 1 && !resumePlatformPostId) {
              const { data: currentPost, error: checkError } = await supabase
                .from("posts")
                .select("status, processing_started_at, user_id, caption, media_file_ids, metadata, platforms, scheduled_at, publish_requested_at, source")
                .eq("id", post_id)
                .maybeSingle();
              const contentOk = currentPost && await hashRequest(threadsImageContentFence(currentPost as PostData)) === await hashRequest(threadsImageContentFence(post));
              if (checkError || !currentPost || currentPost.status !== "processing" ||
                  (claim.processingStartedAt && currentPost.processing_started_at !== claim.processingStartedAt) || !contentOk) {
                console.log("Parent post canceled, superseded, or content changed; stopping remaining fan-out");
                return createErrorResponse("Post processing was canceled or superseded. No further accounts published.", 409);
              }
              platformResults.push(pendingDestinationResult(account.platform));
              hasDeferred = true;
              continue;
            }
            return createErrorResponse("Threads image reconciliation ownership changed or could not be confirmed. Retry shortly.", 503);
          }
          if (resume) {
            return createErrorResponse(
              `${account.platform === "threads" ? "Threads" : "Instagram"} deferred container state could not be confirmed; retry reconciliation shortly.`,
              503,
            );
          }
          error = new Error(`${account.platform === "threads" ? "Threads" : "Instagram"} was still processing the media and it could not be finished later. Safe to retry.`);
        }
        console.error(`Error posting to ${account.platform}:`, error);

        // If the handler already wrote its own rows (selfWroteRows flag on the error),
        // do not insert a duplicate failed row.
        const selfWrote = (error as { selfWroteRows?: boolean })?.selfWroteRows === true;
        const rawErrorMessage = error instanceof Error ? error.message : "Unknown error";
        // Prefer a previously confirmed terminal failure over an unconfirmed transient/auth error
        // even when carried Story recovery succeeded earlier in this resume.
        const errorMessage = !selfWrote && resume && !isTerminalContainerFailure(error)
          ? (resume.deferral.terminal_error_message ?? rawErrorMessage)
          : rawErrorMessage;
        if (!selfWrote) {
          const ownedResponseData = (error as { responseData?: Record<string, unknown> })?.responseData ?? null;
          if (resume && !imageExecution && !ownedResponseData) {
            const isTerminalFailure = isTerminalContainerFailure(error);
            const settlement = await settleResumedDeferredFailure(supabase, settlePlatformPost, {
              postId: post_id,
              account,
              resume,
              rawErrorMessage,
              isTerminalFailure,
              recordedStoryIds: stories.recorded.map((story) => story.id),
            }, nowDate);
            if (settlement.kind === "ownership_lost") {
              return await buildOwnershipLostResponse(supabase, {
                userId: post.user_id,
                postId: post_id,
                platformPostId: resume.platformPostId,
                platform: account.platform,
                phase: "resumed_failure_settlement",
              });
            }
            if (settlement.kind === "already_terminal") {
              if (settlement.settledId) exactPlatformPostIds.push(settlement.settledId);
              const resolved = await readAlreadyTerminalSummary(supabase, {
                userId: post.user_id,
                postId: post_id,
                platformPostId: resume.platformPostId,
                platform: account.platform,
              });
              if ("errorResponse" in resolved) {
                unconfirmedTerminalReadResponse ??= resolved.errorResponse;
                continue;
              }
              platformResults.push(...resolved.summary.results);
              if (resolved.summary.hasSuccess) hasSuccess = true;
              if (resolved.summary.hasFailed) hasFailed = true;
              continue;
            }
            if (settlement.kind === "unrecorded_story") {
              const recovery = await recoverUnrecordedCarriedStory(supabase, {
                postId: post_id,
                userId: post.user_id,
                account,
                platformPostId: resume.platformPostId,
                executionDeferral: resume.deferral,
                recordedStoryIds: stories.recorded.map((story) => story.id),
                resolveErrorMessage: (freshDeferral) =>
                  isTerminalFailure ? rawErrorMessage : (freshDeferral.terminal_error_message ?? rawErrorMessage),
                storyErrorText: lastStoryRecordError ?? "carried live story could not be recorded on resume",
                persistTerminalError: isTerminalFailure,
                phase: "resumed_failure_recovery",
                now: nowDate,
              });
              const step4Update = step4RecoveryUpdate(recovery, account.platform, stories.live);
              if (step4Update.errorResponse) return step4Update.errorResponse;
              if (step4Update.settledId) exactPlatformPostIds.push(step4Update.settledId);
              if (step4Update.unconfirmedTerminalResponse) {
                unconfirmedTerminalReadResponse ??= step4Update.unconfirmedTerminalResponse;
              }
              platformResults.push(...step4Update.results);
              if (step4Update.hasSuccess) hasSuccess = true;
              if (step4Update.hasFailed) hasFailed = true;
              continue;
            }
            if (settlement.kind === "retryable_error") {
              if (isTerminalFailure) {
                await persistTerminalErrorOnPendingRow(supabase, {
                  platformPostId: resume.platformPostId,
                  expectedDeferral: settlement.activeDeferral,
                  errorMessage: settlement.errorMessage,
                });
              }
              const logError = await writeLogRow(
                supabase,
                deferredRowSettleFailedLog(post.user_id, post_id, resume.platformPostId, settlement.error),
              );
              if (logError) console.error("[process-post] could not log the settle refusal:", logError);
              return createErrorResponse(`Could not settle the deferred row: ${settlement.error}`, 503);
            }
            exactPlatformPostIds.push(settlement.settledId);
            platformResults.push({
              platform: account.platform,
              status: "failed",
              error_message: settlement.errorMessage,
            });
            hasFailed = true;
            continue;
          }
          // An error that carries its own response data says what the row has
          // to hold: the uncertain marker of an upload that may already have
          // published. It wins over the deferred image data, which belongs to
          // another platform's rule and never travels with a YouTube failure.
          const activeImageResponseData = imageExecution === resume ? resumeResponseData : imageResponseData;
          // The row the handler owns is settled, never a second row: a TikTok
          // attempt that failed before its upload has no row of its own, and
          // one that has one must not be doubled.
          const ownedRowId = (error as { platformPostId?: string | null })?.platformPostId ?? null;
          const settled = await settlePlatformPost(supabase, {
            platformPostId: imageExecution?.platformPostId ?? resume?.platformPostId ?? ownedRowId ?? null,
            postId: post_id,
            socialAccountId: account.id,
            platform: account.platform,
            status: "failed",
            errorMessage,
            ...(ownedResponseData
              ? { responseData: ownedResponseData }
              : imageExecution?.deferral.media_type === "IMAGE"
                ? {
                  responseData: {
                    ...activeImageResponseData,
                    deferred: mergeDeferredFields(
                      activeImageResponseData,
                      imageExecution.deferral as unknown as Record<string, unknown>,
                    ),
                  },
                }
                : {}),
          });
          if (settled.id) {
            exactPlatformPostIds.push(settled.id);
          }
          if (settled.error || !settled.id) fanoutWriteFailed = true;
          if (settled.error) {
            console.error(`Failed to settle the failure row for ${account.platform}:`, settled.error);
          }
          if (resume && (settled.error || !settled.id)) {
            const settleErr = settled.error ?? "settlement returned no row id";
            const logError = await writeLogRow(
              supabase,
              deferredRowSettleFailedLog(post.user_id, post_id, resume.platformPostId, settleErr),
            );
            if (logError) console.error("[process-post] could not log the settle refusal:", logError);
            return createErrorResponse(`Could not settle the deferred row: ${settleErr}`, 503);
          }
          if (resume && settled.alreadyTerminal) {
            const resolved = await readAlreadyTerminalSummary(supabase, {
              userId: post.user_id,
              postId: post_id,
              platformPostId: resume.platformPostId,
              platform: account.platform,
            });
            if ("errorResponse" in resolved) {
              unconfirmedTerminalReadResponse ??= resolved.errorResponse;
              continue;
            }
            platformResults.push(...resolved.summary.results);
            if (resolved.summary.hasSuccess) hasSuccess = true;
            if (resolved.summary.hasFailed) hasFailed = true;
            continue;
          }
        } else {
          // The row the handler owns is part of the scope of this attempt, even
          // when the handler did not write the outcome itself: the closure
          // reads the scope, and a scope that names a destination without a
          // result row is refused. The fanout could then never close, and the
          // post would wait for ever.
          const ownedRowId = (error as { platformPostId?: string | null })?.platformPostId ?? null;
          if (ownedRowId) {
            exactPlatformPostIds.push(ownedRowId);
          }
        }

        platformResults.push({
          platform: account.platform,
          status: "failed",
          error_message: errorMessage,
        });

        hasFailed = true;
      } finally {
        // Runs for every outcome, `continue` included: a live story is a success.
        if (stories.live.length > 0) {
          platformResults.push(...recordedStoryResults(stories.live));
          hasSuccess = true;
        }
      }
    }

    // Now that fan-out is enrolled and allowed destinations have run, record
    // allowlist-dropped TikTok destinations as failed inside this attempt's
    // exact result scope (never prematurely rolling up `posts` before dispatch).
    if (!resume && droppedTikTokTargets.length > 0) {
      const droppedOutcome = await settleDroppedTikTokDestinations();
      if (droppedOutcome.firstError || !droppedOutcome.allIdentified) {
        fanoutWriteFailed = true;
      }
      exactPlatformPostIds.push(...droppedOutcome.settledIds);
      for (const dropped of droppedTikTokTargets) {
        platformResults.push({
          platform: dropped.platform,
          status: "failed",
          error_message: droppedTikTokAllowlistMessage,
        });
      }
      hasFailed = true;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Step 5: Update post status and quotas
    // ─────────────────────────────────────────────────────────────────────
    let finalStatus = hasSuccess && !hasFailed ? "completed" : hasFailed && !hasSuccess ? "failed" : "completed";
    // Notifications go out once the post is final: here, or from the resumed run that settles it.
    let notify = true;

    // Track exact result IDs and close fanout if candidate enrolled
    const uniqueExactRowIds = Array.from(new Set(exactPlatformPostIds));
    type FanoutClosedOutcome = {
      closed?: boolean;
      ready?: boolean;
      status?: string;
      authorized_platform_post_ids?: string[];
    };
    let fanoutClosedResult: FanoutClosedOutcome | null = null;

    if (!resume && claim.processingStartedAt && enrolledCandidateId &&
        (!imageHandoff || requiresImageFanoutClosure || fanoutWriteFailed)) {
      if (fanoutWriteFailed) {
        await writeLogRow(supabase, { level: "error", category: "post", source: "process-post", user_id: post.user_id, message: "Complete notification scope unavailable after a result write failed", metadata: { event: "notification_fanout_write_failed", post_id } });
        return createErrorResponse("Existing provider results retained; result recording needs reconciliation", 503);
      }
      try {
        const { data: closeData, error: closeError } = await supabase.rpc("close_post_fanout", {
          p_post_id: post_id,
          p_expected_processing_started_at: claim.processingStartedAt,
          p_expected_content: threadsImageContentFence(post),
          p_exact_platform_post_ids: uniqueExactRowIds,
          p_retained_platform_post_ids: retainedPlatformPostIds,
        });
        if (closeError) {
          console.warn("[process-post] close_post_fanout RPC error:", closeError);
        } else {
          fanoutClosedResult = closeData as FanoutClosedOutcome;
          console.log("[process-post] close_post_fanout result:", fanoutClosedResult);
        }
      } catch (closeErr) {
        console.warn("[process-post] close_post_fanout failed:", closeErr);
      }
      if (!fanoutClosedResult?.closed) {
        await writeLogRow(supabase, { level: "error", category: "post", source: "process-post", user_id: post.user_id, message: "Publication results retained but the complete fanout could not be proven", metadata: { event: "notification_fanout_unconfirmed", post_id } });
        return createErrorResponse("Existing publication results retained; completion requires reconciliation", 503);
      }
    }

    if (resume) {
      // Legacy settlement rolled the post up; a managed image finalizes its fenced
      // attempt first. finishDeferredPost then reads the final state (retrying once;
      // an unreadable post is logged, not taken for unfinished) and, if it is final,
      // notifies for all of its accounts, not only this one.
      const finished = await finishDeferredPost(
        supabase,
        post,
        resume.platformPostId,
        { results: platformResults, hasSuccess, hasFailed },
        {
          imageFence: imageAttemptFence(resume.deferral, resumeResponseData),
          requireReadableResults: Boolean(unconfirmedTerminalReadResponse),
          knownTerminalPlatformPostIds: [resume.platformPostId, ...exactPlatformPostIds],
          platformPostResponseData: resumeResponseData,
          nowMs: nowMs(),
        },
      );
      if (unconfirmedTerminalReadResponse) {
        return unconfirmedTerminalReadResponse;
      }
      const withheldResponse = withheldNotificationResponse(finished);
      if (withheldResponse) {
        return withheldResponse;
      }
      finalStatus = finished.finalStatus;
      notify = false;
    } else if (imageHandoff) {
      // The original claim and content alone may roll up this first-run fan-out.
      // The same parent lock claims the one final notification after all siblings settle.
      notify = false;
      const { data: finalized, error: finalizationError } = await supabase.rpc("finalize_threads_image_attempt", {
        p_post_id: post_id,
        p_expected_processing_started_at: imageHandoff.processingStartedAt,
        p_expected_content: imageHandoff.content,
        p_expected_account_ids: fanoutTargetAccountIds,
      });
      const finalization = finalized as {
        status?: unknown;
        stale?: unknown;
        notify?: unknown;
        authorized_platform_post_ids?: unknown;
      } | null;
      if (finalizationError || typeof finalization?.status !== "string" ||
        typeof finalization.stale !== "boolean" || typeof finalization.notify !== "boolean") {
        const logError = await writeLogRow(supabase, {
          level: "error", category: "post", source: "process-post", user_id: post.user_id,
          message: "Threads image handoff could not confirm the current parent state; checkpoint retained",
          metadata: { event: "threads_image_handoff_state_unreadable", post_id },
        });
        if (logError) console.error("Threads image handoff state-read log failed:", logError);
        return createErrorResponse("Threads image handoff could not confirm the current parent state. Checkpoint retained.", 503);
      }
      finalStatus = finalization.status;
      if (finalization.stale) {
        const logError = await writeLogRow(supabase, {
          level: "info", category: "post", source: "process-post", user_id: post.user_id,
          message: "Threads image handoff preserved a newer parent state",
          metadata: { event: "threads_image_handoff_stale", post_id, current_status: finalStatus },
        });
        if (logError) console.error("Threads image handoff stale-state log failed:", logError);
      } else if (finalization.notify) {
        let authorizedPlatformPostIds: string[] | null = null;
        if (Array.isArray(finalization.authorized_platform_post_ids)) {
          authorizedPlatformPostIds = finalization.authorized_platform_post_ids.filter((id): id is string => typeof id === "string");
        }
        const outcome = await readPostOutcome(postReaderFor(supabase, authorizedPlatformPostIds ?? []), post_id, {
          results: platformResults,
          hasSuccess,
          hasFailed,
        });
        if (outcome.kind === "terminal" && !outcome.degraded) {
          await announceFinalPost(supabase, post, finalStatus, outcome.results, outcome.hasFailed, imageHandoff);
        } else {
          const degradedReason = outcome.kind === "terminal" ? outcome.degraded : outcome.kind === "unknown" ? outcome.error : "post still in progress";
          console.warn(`[process-post] withholding Threads image managed notification: ${degradedReason}`);
          await writeLogRow(supabase, {
            level: "error", category: "post", source: "process-post", user_id: post.user_id,
            message: "Threads image final notification withheld because authorized platform post rows could not be completely read",
            metadata: { event: "threads_image_notification_read_degraded", post_id, reason: degradedReason },
          });
        }
      }
    } else if (hasDeferred) {
      // Legacy video/carousel pending behavior is unchanged.
      //
      // A destination that left its row open keeps the post PROCESSING: the
      // row is still open, so the publication is not over. The post rolls up
      // when the destination that owns the row settles it.
      finalStatus = parentStatusForDestinations(platformResults);
      notify = false;
      if (claim.processingStartedAt) {
        // A lost settlement answer lands here as pending while the destination is already
        // closed; the YouTube guard reads that under the parent lock instead of trusting the caller.
        const { data: restoreResult, error: restoreError } = youtubePendingRowId
          ? await supabase.rpc("restore_youtube_pending_post", {
            p_post_id: post_id,
            p_expected_processing_started_at: claim.processingStartedAt,
            p_expected_content: threadsImageContentFence(post),
            p_expected_platform_post_id: youtubePendingRowId,
          })
          : await supabase.rpc("restore_legacy_pending_post", {
            p_post_id: post_id,
            p_expected_processing_started_at: claim.processingStartedAt,
            p_expected_content: threadsImageContentFence(post),
            p_has_success: hasSuccess,
          });
        const res = restoreResult as {
          restored?: boolean;
          status?: string;
          prior_status?: string;
          reason?: string;
          current_status?: string;
          already_processing?: boolean;
        } | null;

        if (restoreError || !res || typeof res.restored !== "boolean" ||
          (!res.restored && typeof res.current_status !== "string")) {
          await writeLogRow(supabase, {
            level: "error", category: "post", source: "process-post", user_id: post.user_id,
            message: "Could not execute atomic restoration of processing status for sibling rollup",
            metadata: { event: "legacy_pending_rollup_read_failed", post_id, error: restoreError?.message ?? "RPC failed" },
          });
          return createErrorResponse("Deferred publication could not confirm its current parent state. Existing work is retained.", 503);
        } else if (res.restored) {
          finalStatus = "processing";
          if (!res.already_processing) {
            console.log(`Parent post status restored to processing from same-attempt sibling rollup (${res.prior_status})`);
          }
          // A webhook that landed between the worker's last read and the
          // restore may have settled the attempt row. The restore put the
          // parent back into `processing`, so the fan-out is closed again
          // from the scope of THIS attempt: a notice that is pending is
          // neither lost nor duplicated, and the parent does not wait for the
          // sweep.
          const reclosed = await recloseFanoutAfterRestore(supabase, {
            postId: post_id,
            processingStartedAt: claim.processingStartedAt,
            content: threadsImageContentFence(post),
            userId: post.user_id,
            attempts: tiktokAttempts,
            exactPlatformPostIds: uniqueExactRowIds,
            retainedPlatformPostIds,
          });
          if (reclosed) {
            finalStatus = reclosed.status;
            if (finalStatus === "completed" || finalStatus === "failed") {
              const refreshed = await readPostOutcome(postReaderFor(supabase, reclosed.authorizedIds), post_id, {
                results: [], hasSuccess: false, hasFailed: false,
              });
              if (refreshed.kind !== "terminal" || refreshed.degraded || refreshed.status !== finalStatus) {
                await writeLogRow(supabase, {
                  level: "error", category: "post", source: "process-post", user_id: post.user_id,
                  message: "TikTok completion could not be confirmed from the authorized results",
                  metadata: { event: "tiktok_reclosed_summary_unavailable", post_id },
                });
                return createErrorResponse("Publication results retained; completion requires reconciliation", 503);
              }
              platformResults.splice(0, platformResults.length, ...refreshed.results);
              hasSuccess = refreshed.hasSuccess;
              hasFailed = refreshed.hasFailed;
              hasDeferred = false;
            }
          }
        } else {
          await writeLogRow(supabase, {
            level: "info", category: "post", source: "process-post", user_id: post.user_id,
            message: "Parent post status not restored to processing because parent state was canceled, superseded, or modified",
            metadata: {
              event: "legacy_pending_restore_skipped",
              post_id,
              current_status: res.current_status,
              reason: res.reason,
            },
          });
          finalStatus = res.current_status!;
          console.log("Parent status was canceled or modified; processing status not restored");
        }
      } else {
        await supabase
          .from("posts")
          .update({ status: "processing", posted_at: hasSuccess ? new Date().toISOString() : null })
          .eq("id", post_id);
      }
    } else {
      const closedRes = fanoutClosedResult as FanoutClosedOutcome | null;
      if (closedRes?.closed && closedRes.status) {
        finalStatus = closedRes.status;
      } else {
        await supabase
          .from("posts")
          .update({
            status: finalStatus,
            posted_at: hasSuccess ? new Date().toISOString() : null,
          })
          .eq("id", post_id);
      }
    }

    console.log("Post processing complete:", finalStatus);

    // Quota is reserved on posts INSERT (enforce_post_quota_on_insert trigger).
    // Do not increment again here — that double-counted successful publishes.

    // ─────────────────────────────────────────────────────────────────────
    // Step 6: Send webhook notifications (non-blocking)
    // ─────────────────────────────────────────────────────────────────────
    if (notify) {
      await announceFinalPost(supabase, post, finalStatus, platformResults, hasFailed);
    }
    await scrubSettledPostCaptionForPost(supabase, post_id);
    if (unconfirmedTerminalReadResponse) {
      return unconfirmedTerminalReadResponse;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Step 7: Log to system_logs and return response
    // ─────────────────────────────────────────────────────────────────────
    // Log post processing result
    try {
      const platformList = platformResults.map(r => r.platform);
      const successPlatforms = platformResults.filter(r => r.status === 'success').map(r => r.platform);
      const failedPlatforms = platformResults.filter(r => r.status === 'failed').map(r => r.platform);

      await supabase.from('system_logs').insert({
        level: hasFailed && !hasSuccess ? 'error' : hasFailed ? 'warn' : 'info',
        category: 'post',
        source: 'process-post',
        message: (hasSuccess && !hasFailed
          ? `Post published successfully to ${successPlatforms.join(', ')}`
          : hasFailed && !hasSuccess
            ? `Post failed on all platforms: ${failedPlatforms.join(', ')}`
            : `Post partially succeeded: ${successPlatforms.join(', ')} succeeded, ${failedPlatforms.join(', ')} failed`)
          + (hasDeferred ? " (media is still processing and will be finished in the background)" : ""),
        user_id: post.user_id,
        metadata: {
          post_id: post_id,
          platforms: platformList,
          success_platforms: successPlatforms,
          failed_platforms: failedPlatforms,
          final_status: finalStatus,
          failed_details: platformResults
            .filter(r => r.status === 'failed')
            .map(r => ({ platform: r.platform, error: r.error_message })),
        },
      });
    } catch (logError) {
      console.error('Failed to log post event:', logError);
    }

    return createJsonResponse({
      success: true,
      status: finalStatus,
      hasSuccess,
      hasFailed,
      platform_results: platformResults,
    });

  } catch (error: unknown) {
    console.error("Process post error:", error);
    const message = error instanceof Error ? error.message : "Unknown error";
    return createErrorResponse(message);
  } finally {
    // Join after all destinations finish, without reducing any provider's time budget.
    await Promise.allSettled(metaReauthWrites);
  }
}

Deno.serve((req) => handleProcessPostRequest(req));

// ═══════════════════════════════════════════════════════════════════════════
// SECTION 5: PLATFORM HANDLERS (Alphabetical Order)
// ═══════════════════════════════════════════════════════════════════════════

// ┌─────────────────────────────────────────────────────────────────────────┐
// │ 5.1 BLUESKY                                                             │
// └─────────────────────────────────────────────────────────────────────────┘

/**
 * Parse Bluesky facets (links, mentions, hashtags) from text
 */
async function parseBlueskyFacets(
  text: string,
  _accessToken: string
): Promise<Array<{
  index: { byteStart: number; byteEnd: number };
  features: Array<{ $type: string; uri?: string; did?: string; tag?: string }>;
}>> {
  const facets: Array<{
    index: { byteStart: number; byteEnd: number };
    features: Array<{ $type: string; uri?: string; did?: string; tag?: string }>;
  }> = [];
  const encoder = new TextEncoder();

  // Find URLs
  const urlRegex = /https?:\/\/[^\s\u00A0\u1680\u180E\u2000-\u200A\u202F\u205F\u3000]+/g;
  let match;
  while ((match = urlRegex.exec(text)) !== null) {
    const byteStart = encoder.encode(text.substring(0, match.index)).length;
    const byteEnd = byteStart + encoder.encode(match[0]).length;
    facets.push({
      index: { byteStart, byteEnd },
      features: [{ $type: "app.bsky.richtext.facet#link", uri: match[0] }],
    });
  }

  // Find hashtags
  const hashtagRegex = /#[a-zA-Z0-9_]+/g;
  while ((match = hashtagRegex.exec(text)) !== null) {
    const byteStart = encoder.encode(text.substring(0, match.index)).length;
    const byteEnd = byteStart + encoder.encode(match[0]).length;
    facets.push({
      index: { byteStart, byteEnd },
      features: [{ $type: "app.bsky.richtext.facet#tag", tag: match[0].substring(1) }],
    });
  }

  return facets;
}

/**
 * Post to Bluesky using AT Protocol
 * Supports both OAuth (with DPoP) and legacy app password authentication
 */
export async function postToBluesky(
  account: SocialAccount,
  post: PostData,
  mediaUrls: string[],
  supabase: SupabaseClient
): Promise<PlatformPostResult> {
  let accessToken = account.access_token;
  const refreshToken = account.refresh_token;
  const did = account.platform_user_id;
  const username = account.platform_username;
  const metadata = post.metadata;
  const accountMeta = account.account_metadata as Record<string, unknown> | null;

  console.log(`Bluesky: Starting post for user ${username}...`);

  // Determine if this is an OAuth account (has DPoP keys)
  const isOAuthAccount = accountMeta?.auth_method === "oauth" &&
    accountMeta?.dpop_private_key &&
    accountMeta?.dpop_public_key;

  // Resolve the PDS URL — OAuth tokens must be sent to the user's PDS, not bsky.social
  const pdsUrl = (isOAuthAccount && accountMeta?.pds_url)
    ? accountMeta.pds_url as string
    : "https://bsky.social";

  // Resolve the auth server token endpoint for OAuth token refresh
  const authServerUrl = (isOAuthAccount && accountMeta?.auth_server)
    ? accountMeta.auth_server as string
    : "https://bsky.social";

  console.log(`Bluesky: PDS URL: ${pdsUrl}, Auth Server: ${authServerUrl}`);

  // Variables to hold DPoP keys if OAuth account
  let dpopPrivateKey: CryptoKey | null = null;
  let dpopPublicKeyJWK: JsonWebKey | null = null;

  if (isOAuthAccount) {
    console.log("Bluesky: OAuth account detected, will use DPoP token binding");
    try {
      dpopPrivateKey = await importBlueskyPrivateKey(accountMeta!.dpop_private_key as JsonWebKey);
      dpopPublicKeyJWK = accountMeta!.dpop_public_key as JsonWebKey;
    } catch (e) {
      console.error("Bluesky: Failed to import DPoP keys:", e);
      // Fall back to treating as app password account
    }
  }

  // Bluesky tokens expire quickly, try to refresh if we have a refresh token
  if (refreshToken) {
    try {
      if (isOAuthAccount && dpopPrivateKey && dpopPublicKeyJWK) {
        // OAuth account: Use DPoP-bound token refresh
        console.log("Bluesky: Refreshing OAuth token with DPoP...");

        const tokenEndpoint = `${authServerUrl}/oauth/token`;

        // Generate DPoP proof for token refresh (no ath claim for token endpoint)
        let dpopProof = await generateBlueskyDPoPProof(
          dpopPrivateKey,
          dpopPublicKeyJWK,
          "POST",
          tokenEndpoint
        );

        let refreshResponse = await fetch(tokenEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "DPoP": dpopProof,
          },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: refreshToken,
            client_id: "https://postora.cloud/client-metadata.json",
          }),
        });

        // DPoP Nonce Retry for token refresh
        if (refreshResponse.status === 400) {
          const refreshErrorData = await refreshResponse.json().catch(() => ({}));
          if (refreshErrorData.error === "use_dpop_nonce") {
            const serverNonce = refreshResponse.headers.get("DPoP-Nonce");
            if (serverNonce) {
              console.log("Bluesky: Token refresh requires DPoP nonce, retrying...");
              dpopProof = await generateBlueskyDPoPProof(
                dpopPrivateKey, dpopPublicKeyJWK, "POST", tokenEndpoint, undefined, serverNonce
              );
              refreshResponse = await fetch(tokenEndpoint, {
                method: "POST",
                headers: {
                  "Content-Type": "application/x-www-form-urlencoded",
                  "DPoP": dpopProof,
                },
                body: new URLSearchParams({
                  grant_type: "refresh_token",
                  refresh_token: refreshToken,
                  client_id: "https://postora.cloud/client-metadata.json",
                }),
              });
            }
          }
        }

        if (refreshResponse.ok) {
          const refreshData = await refreshResponse.json();
          accessToken = refreshData.access_token;

          // Update stored tokens
          await supabase.from("social_accounts").update({
            access_token: refreshData.access_token,
            refresh_token: refreshData.refresh_token,
            updated_at: new Date().toISOString(),
          }).eq("id", account.id);

          console.log("Bluesky: OAuth token refreshed successfully with DPoP");
        } else {
          const errorText = await refreshResponse.text();
          console.warn("Bluesky: OAuth token refresh failed:", refreshResponse.status, errorText);
        }
      } else {
        // Legacy app password: Use Bearer token refresh
        console.log("Bluesky: Refreshing app password token...");

        const refreshResponse = await fetch(
          `${pdsUrl}/xrpc/com.atproto.server.refreshSession`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${refreshToken}` },
          }
        );

        if (refreshResponse.ok) {
          const refreshData = await refreshResponse.json();
          accessToken = refreshData.accessJwt;

          await supabase.from("social_accounts").update({
            access_token: refreshData.accessJwt,
            refresh_token: refreshData.refreshJwt,
            updated_at: new Date().toISOString(),
          }).eq("id", account.id);

          console.log("Bluesky: App password token refreshed successfully");
        }
      }
    } catch (e) {
      console.warn("Bluesky: Token refresh failed, using existing token:", e);
    }
  }

  // Helper to build authorization headers based on account type
  // Supports optional nonce for DPoP nonce binding (RFC 9449)
  async function getBlueskyAuthHeaders(method: string, url: string, dpopNonce?: string): Promise<Record<string, string>> {
    if (isOAuthAccount && dpopPrivateKey && dpopPublicKeyJWK) {
      // OAuth: Use DPoP authorization scheme with ath claim
      const dpopProof = await generateBlueskyDPoPProof(
        dpopPrivateKey,
        dpopPublicKeyJWK,
        method,
        url,
        accessToken, // Include ath claim for API calls
        dpopNonce
      );
      return {
        "Authorization": `DPoP ${accessToken}`,
        "DPoP": dpopProof,
      };
    } else {
      // App password: Use Bearer authorization
      return {
        "Authorization": `Bearer ${accessToken}`,
      };
    }
  }

  // Helper to make a DPoP-bound fetch with automatic nonce retry
  async function blueskyFetch(url: string, options: RequestInit): Promise<Response> {
    let response = await fetch(url, options);

    // DPoP Nonce Retry: if server requires nonce, retry with it
    if (isOAuthAccount && dpopPrivateKey && dpopPublicKeyJWK &&
        (response.status === 400 || response.status === 401)) {
      const body = await response.clone().json().catch(() => ({}));
      if (body.error === "use_dpop_nonce") {
        const serverNonce = response.headers.get("DPoP-Nonce");
        if (serverNonce) {
          console.log(`Bluesky: DPoP nonce required for ${url}, retrying...`);
          const method = (options.method || "GET").toUpperCase();
          const retryHeaders = await getBlueskyAuthHeaders(method, url, serverNonce);
          response = await fetch(url, {
            ...options,
            headers: {
              ...options.headers,
              ...retryHeaders,
            },
          });
        }
      }
    }

    return response;
  }

  // The copy Bluesky publishes: the creator's own copy for Bluesky, or the
  // master copy of the post.
  const blueskyText = resolvePlatformCaption("bluesky", post.caption, metadata);

  // Build the post record
  const now = new Date().toISOString();
  const postRecord: Record<string, unknown> = {
    $type: "app.bsky.feed.post",
    text: blueskyText,
    createdAt: now,
  };

  // Add language if specified
  if (metadata?.bluesky_language) {
    postRecord.langs = [metadata.bluesky_language];
  }

  // Add reply control (threadgate) - stored in separate record after post creation
  const replyControl = metadata?.bluesky_reply_control;
  const replySettings = metadata?.bluesky_reply_settings;

  // Parse facets (links, mentions, hashtags) from text
  const facets = await parseBlueskyFacets(blueskyText, accessToken);
  if (facets.length > 0) {
    postRecord.facets = facets;
  }

  // Add content warning labels if specified
  if (metadata?.bluesky_content_warning || metadata?.bluesky_adult_content) {
    const labels: Array<{ val: string }> = [];
    if (metadata.bluesky_content_warning) {
      labels.push({ val: metadata.bluesky_content_warning });
    }
    if (metadata.bluesky_adult_content) {
      labels.push({ val: "porn" });
    }
    if (labels.length > 0) {
      postRecord.labels = {
        $type: "com.atproto.label.defs#selfLabels",
        values: labels,
      };
    }
  }

  // Determine media types
  const imageUrls: string[] = [];
  let videoUrl: string | null = null;

  for (const url of mediaUrls) {
    const lowerUrl = url.toLowerCase();
    if (lowerUrl.includes(".mp4") || lowerUrl.includes(".mov") || lowerUrl.includes(".webm") ||
      lowerUrl.includes("video/") || lowerUrl.includes("/video")) {
      if (!videoUrl) {
        videoUrl = url;
      }
    } else {
      imageUrls.push(url);
    }
  }

  // Handle video upload (Bluesky supports single video)
  if (videoUrl) {
    try {
      console.log("Bluesky: Uploading video...");
      const { blob: videoBlob, mimeType: videoMimeType } = await downloadMediaAsBlob(videoUrl);
      const videoBuffer = new Uint8Array(await videoBlob.arrayBuffer());

      // Check video size (Bluesky limit is ~100MB)
      const MAX_VIDEO_SIZE = 100 * 1024 * 1024;
      if (videoBuffer.length > MAX_VIDEO_SIZE) {
        throw new Error(`Video too large: ${(videoBuffer.length / 1024 / 1024).toFixed(1)}MB (max 100MB)`);
      }

      console.log(`Bluesky: Video size ${(videoBuffer.length / 1024 / 1024).toFixed(2)}MB, type: ${videoMimeType}`);

      // Upload video blob
      const uploadUrl = `${pdsUrl}/xrpc/com.atproto.repo.uploadBlob`;
      const authHeaders = await getBlueskyAuthHeaders("POST", uploadUrl);

      const uploadResponse = await blueskyFetch(uploadUrl, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": videoMimeType || "video/mp4",
        },
        body: videoBuffer,
      });

      const uploadData = await uploadResponse.json();

      if (uploadData.error) {
        console.error("Bluesky: Video upload failed:", uploadData);
        throw new Error(`Video upload failed: ${uploadData.message || uploadData.error}`);
      }

      console.log("Bluesky: Video uploaded successfully");

      // Create video embed
      postRecord.embed = {
        $type: "app.bsky.embed.video",
        video: uploadData.blob,
        alt: metadata?.bluesky_alt_text || "",
      };
    } catch (e) {
      console.error("Bluesky: Failed to process video:", e);
      throw e; // Re-throw video errors as they're critical
    }
  }
  // Handle images (max 4)
  else if (imageUrls.length > 0) {
    const images: Array<{
      alt: string;
      image: { $type: string; ref: { $link: string }; mimeType: string; size: number };
    }> = [];

    for (const imageUrl of imageUrls.slice(0, 4)) { // Max 4 images
      try {
        // Bluesky has a strict 1MB (1,000,000 bytes) limit per image blob
        const BLUESKY_MAX_IMAGE_SIZE = 1_000_000;
        let finalUrl = imageUrl;
        let blob: Blob;
        let mimeType: string;
        let imageBuffer: Uint8Array<ArrayBuffer>;

        // Try Cloudinary compression if the image is from Cloudinary
        const cloudinaryPattern = /^(https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)(.*)/;
        const cloudinaryMatch = imageUrl.match(cloudinaryPattern);
        const qualityLevels = cloudinaryMatch ? [80, 60, 40, 25] : [null];

        for (const quality of qualityLevels) {
          if (quality !== null && cloudinaryMatch) {
            const [, uploadBase, rest] = cloudinaryMatch;
            // Strip any existing transformations before the version/public_id
            const pathWithoutTransforms = rest.replace(/^([a-z_,0-9.]+\/)+(?=v\d)/, "");
            finalUrl = `${uploadBase}q_${quality},f_jpg,w_2000,c_limit/${pathWithoutTransforms}`;
            console.log(`[Bluesky] Cloudinary transform: q_${quality} → ${finalUrl}`);
          }

          const downloaded = await downloadMediaAsBlob(finalUrl);
          blob = downloaded.blob;
          mimeType = quality !== null ? "image/jpeg" : downloaded.mimeType;
          imageBuffer = new Uint8Array(await blob.arrayBuffer());

          const sizeMB = (imageBuffer.length / 1_000_000).toFixed(2);
          if (imageBuffer.length <= BLUESKY_MAX_IMAGE_SIZE) {
            console.log(`[Bluesky] Image size OK: ${sizeMB}MB (${imageBuffer.length} bytes)`);
            break;
          }
          console.log(`[Bluesky] Image too large: ${sizeMB}MB (limit 1.00MB) — trying next quality level`);
        }

        // Final size check
        if (imageBuffer!.length > BLUESKY_MAX_IMAGE_SIZE) {
          console.error(`[Bluesky] SKIPPING image — still ${(imageBuffer!.length / 1_000_000).toFixed(2)}MB after max compression (limit 1.00MB). URL: ${imageUrl}`);
          continue;
        }

        // Get auth headers for blob upload
        const uploadUrl = `${pdsUrl}/xrpc/com.atproto.repo.uploadBlob`;
        const authHeaders = await getBlueskyAuthHeaders("POST", uploadUrl);

        // Upload to Bluesky
        const uploadResponse = await blueskyFetch(uploadUrl, {
          method: "POST",
          headers: {
            ...authHeaders,
            "Content-Type": mimeType!,
          },
          body: imageBuffer!,
        });

        const uploadData = await uploadResponse.json();

        if (uploadData.error) {
          console.error("Bluesky: Image upload failed:", uploadData);
          continue;
        }

        images.push({
          alt: metadata?.bluesky_alt_text || "",
          image: uploadData.blob,
        });
      } catch (e) {
        console.error("Bluesky: Failed to process image:", e);
      }
    }

    if (images.length > 0) {
      postRecord.embed = {
        $type: "app.bsky.embed.images",
        images,
      };
    }
  }

  // Add external embed if specified (and no media)
  if (metadata?.bluesky_embed_link && !postRecord.embed) {
    postRecord.embed = {
      $type: "app.bsky.embed.external",
      external: {
        uri: metadata.bluesky_embed_link,
        title: "Shared link",
        description: "",
      },
    };
  }

  console.log("Bluesky: Creating post record...");

  // Get auth headers for post creation
  const createUrl = `${pdsUrl}/xrpc/com.atproto.repo.createRecord`;
  const createAuthHeaders = await getBlueskyAuthHeaders("POST", createUrl);

  // Create the post
  const createResponse = await blueskyFetch(createUrl, {
    method: "POST",
    headers: {
      ...createAuthHeaders,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      repo: did,
      collection: "app.bsky.feed.post",
      record: postRecord,
    }),
  });

  const createData = await createResponse.json();

  console.log("Bluesky: Create response:", JSON.stringify(createData).slice(0, 200));

  if (createData.error) {
    throw new Error(`Bluesky API error: ${createData.message || createData.error}`);
  }

  // Extract post ID from URI (at://did:plc:xxx/app.bsky.feed.post/xxx)
  const uri = createData.uri;
  const postId = uri?.split("/").pop();

  // Create threadgate for reply control if specified
  // Use new single-select replySettings if available, otherwise fall back to legacy replyControl
  const shouldCreateThreadgate = replySettings
    ? (replySettings.selectedOption !== "anyone")
    : (replyControl && replyControl !== "everyone");

  if (shouldCreateThreadgate && uri) {
    try {
      console.log(`Bluesky: Creating threadgate for reply control (option: ${replySettings?.selectedOption || replyControl})`);

      const threadgateRecord: Record<string, unknown> = {
        $type: "app.bsky.feed.threadgate",
        post: uri,
        createdAt: now,
        allow: [],
      };

      // Set allowed reply rules based on selected option
      const allowRules: Array<{ $type: string; list?: string }> = [];

      if (replySettings) {
        // Use new single-select reply settings
        switch (replySettings.selectedOption) {
          case "nobody":
            // Nobody can reply - empty allow array
            console.log("Bluesky: Setting threadgate to block all replies");
            break;
          case "following":
            allowRules.push({ $type: "app.bsky.feed.threadgate#followingRule" });
            break;
          case "mentioned":
            allowRules.push({ $type: "app.bsky.feed.threadgate#mentionRule" });
            break;
          case "list":
            if (replySettings.selectedListUri) {
              allowRules.push({
                $type: "app.bsky.feed.threadgate#listRule",
                list: replySettings.selectedListUri
              });
            }
            break;
        }
        console.log(`Bluesky: Threadgate rules: ${JSON.stringify(allowRules)}`);
      } else if (replyControl) {
        // Legacy fallback
        if (replyControl === "following") {
          allowRules.push({ $type: "app.bsky.feed.threadgate#followingRule" });
        } else if (replyControl === "mentioned") {
          allowRules.push({ $type: "app.bsky.feed.threadgate#mentionRule" });
        }
      }

      threadgateRecord.allow = allowRules;

      const threadgateUrl = `${pdsUrl}/xrpc/com.atproto.repo.createRecord`;
      const threadgateAuthHeaders = await getBlueskyAuthHeaders("POST", threadgateUrl);

      await blueskyFetch(threadgateUrl, {
        method: "POST",
        headers: {
          ...threadgateAuthHeaders,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          repo: did,
          collection: "app.bsky.feed.threadgate",
          rkey: postId, // Same rkey as the post
          record: threadgateRecord,
        }),
      });

      console.log("Bluesky: Threadgate created for reply control");
    } catch (e) {
      console.warn("Bluesky: Failed to create threadgate (non-fatal):", e);
    }
  }

  // Build profile URL
  const handle = username?.replace(/^@/, "");
  const postUrl = handle && postId ? `https://bsky.app/profile/${handle}/post/${postId}` : undefined;

  console.log(`Bluesky: Post created successfully! URL: ${postUrl}`);

  return {
    id: postId,
    url: postUrl,
  };
}

// ┌─────────────────────────────────────────────────────────────────────────┐
// │ 5.2 FACEBOOK                                                            │
// └─────────────────────────────────────────────────────────────────────────┘

/**
 * Extract the actual post ID from Facebook's compound ID (pageId_postId)
 */
function extractFacebookPostId(compoundId: string): string {
  // Facebook returns IDs like "123456789_987654321" where first part is page ID
  const parts = compoundId.split("_");
  return parts.length > 1 ? parts[1] : compoundId;
}

/**
 * Post a Facebook Reel (video)
 *
 * `observeReply` watches the three native phases for a revoked publishing grant.
 * It is appended to the signature instead of being grouped into a new argument
 * bag: the legacy callers of this publisher must not be reordered.
 */
async function postFacebookReel(
  pageId: string,
  accessToken: string,
  username: string,
  caption: string,
  videoUrl: string,
  post?: PostData | null,
  observeReply?: ObserveMetaReply,
): Promise<PlatformPostResult> {
  console.log("Posting Facebook Reel...");

  // Step 1: Initialize the Reel upload
  const initResponse = await fetch(
    `https://graph.facebook.com/v18.0/${pageId}/video_reels`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        upload_phase: "start",
        access_token: accessToken,
      }),
    }
  );

  const initData = await initResponse.json();
  await observeReply?.(initResponse.status, initData);
  console.log("Facebook Reel init response:", metaReplyDiagnostic(initData));

  if (initData.error) {
    throw new Error(`Facebook Reel init error: ${metaFailureSummary(initData.error, accessToken)}`);
  }

  const videoId = initData.video_id;
  const uploadUrl = initData.upload_url;

  if (!videoId || !uploadUrl) {
    throw new Error("Facebook Reel init failed: missing video_id or upload_url");
  }

  // Step 2: Download and upload the video
  console.log("Downloading video for Facebook Reel...");
  const { buffer, size } = await downloadMediaAsArrayBuffer(videoUrl);

  console.log(`Uploading Reel video (${size} bytes)...`);

  const uploadResponse = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "Authorization": `OAuth ${accessToken}`,
      "offset": "0",
      "file_size": String(size),
    },
    body: buffer,
  });

  const uploadData = await uploadResponse.json();
  await observeReply?.(uploadResponse.status, uploadData);
  console.log("Facebook Reel upload response:", metaReplyDiagnostic(uploadData));

  if (uploadData.error) {
    throw new Error(`Facebook Reel upload error: ${metaFailureSummary(uploadData.error, accessToken)}`);
  }

  // Step 3: Finish the Reel upload and publish
  console.log("Finalizing Facebook Reel...");
  const finishResponse = await fetch(
    `https://graph.facebook.com/v18.0/${pageId}/video_reels`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        upload_phase: "finish",
        video_id: videoId,
        video_state: "PUBLISHED",
        description: caption,
        access_token: accessToken,
      }),
    }
  );

  const finishData = await finishResponse.json();
  await observeReply?.(finishResponse.status, finishData);
  console.log("Facebook Reel finish response:", metaReplyDiagnostic(finishData));

  if (finishData.error) {
    throw new Error(`Facebook Reel publish error: ${metaFailureSummary(finishData.error, accessToken)}`);
  }

  // Construct Reel URL
  const reelId = finishData.video_id || videoId;
  const reelUrl = `https://www.facebook.com/reel/${reelId}`;

  console.log(`Facebook Reel published successfully! URL: ${reelUrl}`);

  // Reel collaborator invitation (page-to-page)
  const reelWarnings: string[] = [];
  const collaboratorPageId = post?.metadata?.facebook_reel_collaborator;
  if (collaboratorPageId && reelId) {
    try {
      console.log(`Facebook Reel: Inviting collaborator page ${collaboratorPageId}...`);
      const collabRes = await fetch(
        `https://graph.facebook.com/v18.0/${reelId}/collaborators`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            collaborator_page_id: collaboratorPageId,
            access_token: accessToken,
          }),
        }
      );
      const collabData = await collabRes.json();
      if (collabData.error) {
        console.error("Facebook Reel collaborator error:", collabData.error.message);
        reelWarnings.push(`Reel collaborator invite failed: ${collabData.error.message}`);
      } else {
        console.log("Facebook Reel collaborator invited:", JSON.stringify(collabData).slice(0, 200));
      }
    } catch (e) {
      console.error("Facebook Reel collaborator failed:", e);
      reelWarnings.push(`Reel collaborator invite failed: ${e instanceof Error ? e.message : "Unknown error"}`);
    }
  }

  return {
    id: reelId,
    url: reelUrl,
    warnings: reelWarnings,
  };
}

/**
 * Post to Facebook (feed posts, photos, multi-photo albums, Reels)
 *
 * `observeReply` watches the Reel publisher only: the Reel phases are the
 * native publishing requests of the Page login, and the other formats keep
 * their own failure contracts.
 */
export async function postToFacebook(
  account: SocialAccount,
  post: PostData,
  mediaUrls: string[],
  mediaFiles: MediaFile[] = [],
  observeReply?: ObserveMetaReply,
): Promise<PlatformPostResult> {
  const pageId = account.platform_user_id;
  const accessToken = account.access_token;
  const username = account.platform_username || pageId;

  // Check if this is a Page token (required for posting)
  const accountType = (account.account_metadata as Record<string, unknown>)?.type;
  if (accountType === "user") {
    throw new Error("Cannot post with a user account. Please connect a Facebook Page instead.");
  }

  // Get Facebook settings from metadata
  const metadata = post.metadata;
  // The copy the Facebook feed publishes: the creator's own copy for Facebook,
  // or the master copy of the post.
  const facebookCaption = resolvePlatformCaption("facebook", post.caption, metadata, {
    facebookMediaKind: "feed",
  });
  const rawPostType = metadata?.facebook_post_type || "feed";
  // Normalize to array for multi-select support (backward compatible with string)
  const postTypes: string[] = Array.isArray(rawPostType) ? rawPostType : [rawPostType];

  console.log(`Posting to Facebook Page: ${pageId}, types: ${JSON.stringify(postTypes)}`);

  // If multiple post types selected, iterate and collect results
  const allResults: PlatformPostResult[] = [];

  for (const postType of postTypes) {
    // Handle Facebook Reels
    if (postType === "reel") {
      if (mediaUrls.length === 0) {
        throw new Error("FACEBOOK_REELS_MEDIA_REQUIRED: Facebook Reel requires at least one image or video.");
      }
      const explicitVideoIndex = mediaFiles.findIndex(
        (file) =>
          file.file_type?.trim().toLowerCase() === "video" ||
          file.mime_type?.trim().toLowerCase().startsWith("video/"),
      );
      const videoIndex = explicitVideoIndex >= 0
        ? explicitVideoIndex
        : mediaFiles.findIndex((file) => {
          const fileType = file.file_type?.trim().toLowerCase();
          const mimeType = file.mime_type?.trim().toLowerCase();
          const isImageRow = fileType === "image" || fileType === "gif" || Boolean(mimeType?.startsWith("image/"));
          return !isImageRow && typeof file.file_path === "string" && isVideoUrl(file.file_path);
        });
      const reelMediaUrl = (videoIndex >= 0 && videoIndex < mediaUrls.length ? mediaUrls[videoIndex] : undefined) ??
        mediaUrls.find(isVideoUrl) ??
        mediaUrls[0];
      // A Reel has its own description field, then the Facebook copy, then the
      // master copy of the post.
      const reelCaption = resolvePlatformCaption("facebook", post.caption, metadata, {
        facebookMediaKind: "reel",
      });
      const reelResult = await postFacebookReel(
        pageId,
        accessToken,
        username,
        reelCaption,
        reelMediaUrl,
        post,
        observeReply
      );
      allResults.push(reelResult);
      continue;
    }

    // Handle Facebook Stories (primary story posting path) — Two-step upload
    if (postType === "story") {
      if (mediaUrls.length === 0) {
        throw new Error("FACEBOOK_STORY_MEDIA_REQUIRED: Facebook Story requires at least one image or video.");
      }
    let isVideo = false;
    if (mediaFiles.length > 0) {
      const ft = mediaFiles[0].file_type || (mediaFiles[0].mime_type?.startsWith("video/") ? "video" : "image");
      isVideo = ft === "video";
    } else {
      isVideo = isVideoUrl(mediaUrls[0]);
    }

    const mediaUrl = mediaUrls[0];
    console.log(`Facebook Story posting: isVideo=${isVideo}, mediaUrl=${mediaUrl.slice(0, 80)}`);

    if (isVideo) {
      // Video Story: 3-step process
      // Step 1: Initialize upload
      const initRes = await fetch(`https://graph.facebook.com/v18.0/${pageId}/video_stories`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ upload_phase: "start", access_token: accessToken }),
      });
      const initData = await initRes.json();
      console.log("FB Story video init:", JSON.stringify(initData).slice(0, 300));
      if (initData.error) {
        throw new Error(`Facebook Story video init failed: ${initData.error.message}`);
      }
      const videoId = initData.video_id;
      const uploadUrl = initData.upload_url;

      // Step 2: Upload the video binary to Meta's resumable upload URL
      console.log("FB Story: Downloading video binary for upload...");
      const { buffer, mimeType, size } = await downloadMediaAsArrayBuffer(mediaUrl);
      console.log(`FB Story: Video downloaded, size=${size} bytes, mimeType=${mimeType}`);

      const uploadRes = await fetch(uploadUrl, {
        method: "POST",
        headers: {
          "Authorization": `OAuth ${accessToken}`,
          "offset": "0",
          "file_size": String(size),
        },
        body: buffer,
      });
      const uploadData = await uploadRes.json();
      console.log("FB Story video upload:", JSON.stringify(uploadData).slice(0, 300));
      if (uploadData.error) {
        throw new Error(`Facebook Story video upload failed: ${uploadData.error.message}`);
      }
      if (!uploadRes.ok || uploadData.success !== true) {
        throw new Error(`Facebook Story video upload failed: ${JSON.stringify(uploadData).slice(0, 200)}`);
      }

      // Step 3: Finish / publish
      const finishRes = await fetch(`https://graph.facebook.com/v18.0/${pageId}/video_stories`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ upload_phase: "finish", video_id: videoId, access_token: accessToken }),
      });
      const finishData = await finishRes.json();
      console.log("FB Story video finish:", JSON.stringify(finishData).slice(0, 300));
      if (finishData.error) {
        throw new Error(`Facebook Story video publish failed: ${finishData.error.message}`);
      }

      const storyId = finishData.post_id || finishData.id || videoId;
      allResults.push({ id: storyId, url: `https://www.facebook.com/stories/${pageId}/${storyId}`, warnings: [] });
      continue;
    } else {
      // Photo Story: 2-step process
      // Step 1: Upload photo as unpublished to get photo_id
      const photoUploadRes = await fetch(`https://graph.facebook.com/v21.0/${pageId}/photos`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: mediaUrl, published: false, access_token: accessToken }),
      });
      const photoUploadData = await photoUploadRes.json();
      console.log("FB Story photo upload:", JSON.stringify(photoUploadData).slice(0, 300));
      if (photoUploadData.error) {
        throw new Error(`Facebook Story photo upload failed: ${photoUploadData.error.message}`);
      }
      const photoId = photoUploadData.id;

      // Step 2: Publish as photo story
      const storyRes = await fetch(`https://graph.facebook.com/v21.0/${pageId}/photo_stories`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ photo_id: photoId, access_token: accessToken }),
      });
      const storyData = await storyRes.json();
      console.log("FB Story photo publish:", JSON.stringify(storyData).slice(0, 300));
      if (storyData.error) {
        throw new Error(`Facebook Story failed: ${storyData.error.message}`);
      }

      const storyId = storyData.post_id || storyData.id;
      allResults.push({ id: storyId, url: `https://www.facebook.com/stories/${pageId}/${storyId}`, warnings: [] });
      continue;
    }
  }
  }

  // If we only had non-feed types (story/reel) and all were handled, return combined result
  if (allResults.length > 0 && !postTypes.includes("feed")) {
    const combined = allResults[allResults.length - 1];
    return combined;
  }


  // Facebook warnings array for first comment / story failures
  const fbWarnings: string[] = [];

  // Helper: post first comment after successful post
  const postFirstComment = async (postId: string) => {
    const firstComment = metadata?.facebook_first_comment;
    if (!firstComment) return;
    try {
      const commentRes = await fetch(
        `https://graph.facebook.com/v18.0/${postId}/comments`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: firstComment, access_token: accessToken }),
        }
      );
      const commentData = await commentRes.json();
      if (commentData.error) {
        console.error("Facebook first comment error:", commentData.error.message);
        fbWarnings.push(`First comment failed: ${commentData.error.message}`);
      } else {
        console.log("Facebook first comment posted:", commentData.id);
      }
    } catch (e) {
      console.error("Facebook first comment failed:", e);
      fbWarnings.push(`First comment failed: ${e instanceof Error ? e.message : "Unknown error"}`);
    }
  };

  // Helper: share to story after feed post
  // Photo: 2-step flow (POST /photos published=false → photo_id, then POST /photo_stories with photo_id)
  // Video: requires resumable rupload binary upload — not supported here. We push a warning
  //        and recommend using the dedicated "Story" post-type for videos (handled above).
  const shareToStory = async () => {
    if (!metadata?.facebook_share_to_story || mediaUrls.length === 0) return;
    try {
      let isVideo = false;
      if (mediaFiles.length > 0) {
        const ft = mediaFiles[0].file_type || (mediaFiles[0].mime_type?.startsWith("video/") ? "video" : "image");
        isVideo = ft === "video";
      } else {
        isVideo = isVideoUrl(mediaUrls[0]);
      }

      if (isVideo) {
        // TODO: implement video story via 3-step rupload.facebook.com flow.
        // For now, surface a clear warning so user knows it didn't post.
        const msg = "Also share to Story: video stories require resumable upload — please use the 'Story' post-type instead of the toggle for videos.";
        console.warn(`FB ${msg}`);
        fbWarnings.push(msg);
        return;
      }

      // PHOTO: Step 1 — upload as unpublished to get photo_id
      const uploadRes = await fetch(`https://graph.facebook.com/v21.0/${pageId}/photos`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: mediaUrls[0], published: false, access_token: accessToken }),
      });
      const uploadData = await uploadRes.json();
      if (uploadData.error) {
        const msg = `Also share to Story failed (upload): ${uploadData.error.message}`;
        console.error(`FB ${msg}`);
        fbWarnings.push(msg);
        return;
      }
      const photoId = uploadData.id;
      console.log("Facebook story photo uploaded:", photoId);

      // PHOTO: Step 2 — publish as photo_story using the photo_id
      const storyRes = await fetch(`https://graph.facebook.com/v21.0/${pageId}/photo_stories`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ photo_id: photoId, access_token: accessToken }),
      });
      const storyData = await storyRes.json();
      if (storyData.error) {
        const msg = `Also share to Story failed (publish): ${storyData.error.message}`;
        console.error(`FB ${msg}`);
        fbWarnings.push(msg);
        return;
      }
      console.log("Facebook story published:", storyData.post_id || storyData.id);
    } catch (e) {
      const msg = `Also share to Story failed: ${e instanceof Error ? e.message : "Unknown error"}`;
      console.error(`FB ${msg}`);
      fbWarnings.push(msg);
    }
  };

  // Photo tags feature removed — /{photo-id}/tags endpoint was deprecated after Graph API v3.2

  // ── Facebook Location: pre-publish eligibility check ────────────────────
  // Validate the selected place ID before sending it to Meta. Invalid /
  // non-place Pages cause Meta to silently drop `place` on success — we want
  // to either skip with a clear warning or surface the silent drop later.
  const fbLocationId = metadata?.facebook_location_id;
  const fbLocationObj = (metadata as Record<string, unknown> | undefined)?.facebook_location_object as
    | { id?: string; name?: string; source?: string } | undefined;
  let effectiveFbPlaceId: string | null = null;
  if (fbLocationId && !fbLocationId.startsWith("osm_")) {
    const check = await checkFacebookPlaceEligibility(fbLocationId, accessToken);
    if (check.eligible) {
      effectiveFbPlaceId = fbLocationId;
    } else {
      const placeName = check.name || fbLocationObj?.name || "this place";
      fbWarnings.push(
        `Facebook location skipped — '${placeName}' is not a taggable place. Pick a more specific location with city/coordinates.`
      );
      // Fire-and-forget structured log
      logLocationEvent({
        userId: post.user_id,
        errorCode: "fb_location_skipped_pre_publish",
        level: "warn",
        message: `Facebook location skipped pre-publish (${check.reason || "ineligible"})`,
        details: {
          platform: "facebook",
          social_account_id: account.id,
          post_id: post.id,
          location_id: fbLocationId,
          location_name: placeName,
          location_source: fbLocationObj?.source || null,
          meta_endpoint: "/v18.0/{place_id}",
          reason: check.reason || "ineligible",
        },
      });
    }
  } else if (fbLocationId && fbLocationId.startsWith("osm_")) {
    logLocationEvent({
      userId: post.user_id,
      errorCode: "fb_location_skipped_pre_publish",
      level: "info",
      message: "Facebook location skipped — OSM reference",
      details: {
        platform: "facebook",
        social_account_id: account.id,
        post_id: post.id,
        location_id: fbLocationId,
        reason: "osm_reference",
      },
    });
  }
  const hasFbLocation = !!effectiveFbPlaceId;

  // Helper: POST to FB endpoint with retry-without-location safety net.
  // Returns the parsed JSON response (after at most one retry).
  const fbPostWithLocationRetry = async (
    endpoint: string,
    body: Record<string, unknown>,
    placeKey: "place" = "place",
  ): Promise<{ data: GraphResponse; status: number; placeAttempted: boolean }> => {
    const placeAttempted = body[placeKey] != null;
    const doFetch = async (b: Record<string, unknown>) => {
      const r = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(b),
      });
      const d = await r.json();
      return { d, s: r.status };
    };
    let { d, s } = await doFetch(body);
    if (placeAttempted && d?.error && isFbLocationError(d.error as { message?: string; code?: number; error_subcode?: number })) {
      console.warn(
        `Facebook: location-related error (code=${(d.error as { code?: number }).code}, subcode=${(d.error as { error_subcode?: number }).error_subcode}) — retrying without place`
      );
      const retryBody = { ...body };
      delete retryBody[placeKey];
      const retry = await doFetch(retryBody);
      if (!retry.d?.error) {
        fbWarnings.push("Facebook retried without location after Meta rejected the place tag.");
        logLocationEvent({
          userId: post.user_id,
          errorCode: "fb_location_retry_without",
          level: "warn",
          message: "Facebook publish retried without location",
          details: {
            platform: "facebook",
            social_account_id: account.id,
            post_id: post.id,
            location_id: effectiveFbPlaceId,
            meta_endpoint: endpoint.replace(/access_token=[^&]+/g, "").replace(/^https:\/\/graph\.facebook\.com/, ""),
            meta_error_code: (d.error as { code?: number }).code ?? null,
            meta_error_message: safeMetaErrorMessage((d.error as { message?: string }).message),
          },
        });
      }
      d = retry.d;
      s = retry.s;
    }
    return { data: d, status: s, placeAttempted };
  };

  // Helper: post-publish silent-drop verification.
  // Awaited so the warning lands in `fbWarnings` BEFORE the surrounding
  // function returns it for persistence into platform_posts.response_data.warnings[].
  // Logging stays fire-and-forget; verify request itself has a short timeout (2.5s)
  // inside `verifyFacebookPlaceAttached` so publishing is not delayed.
  const verifyAndWarnSilentDrop = async (postId: string): Promise<void> => {
    // No place was attempted → nothing to verify, no warning.
    if (!effectiveFbPlaceId || !postId) return;
    const attached = await verifyFacebookPlaceAttached(postId, accessToken);
    console.log(`Facebook place verification for post ${postId}: attached=${attached}`);
    if (attached === false) {
      fbWarnings.push("Facebook published successfully, but Meta did not attach the selected place.");
      logLocationEvent({
        userId: post.user_id,
        errorCode: "fb_location_silently_dropped",
        level: "warn",
        message: "Facebook published but place was silently dropped by Meta",
        details: {
          platform: "facebook",
          social_account_id: account.id,
          post_id: post.id,
          platform_post_id: postId,
          location_id: effectiveFbPlaceId,
          location_name: fbLocationObj?.name || null,
          page_id: pageId,
          meta_endpoint: "/v18.0/{post_id}",
        },
      });
    } else if (attached === null) {
      // Verification could not be completed (timeout / network / Meta lookup error).
      // Do NOT fail the post — surface a softer warning so the user knows.
      fbWarnings.push("Facebook published successfully, but location verification could not be completed.");
      logLocationEvent({
        userId: post.user_id,
        errorCode: "fb_location_verify_failed",
        level: "info",
        message: "Facebook publish succeeded but place verification lookup failed",
        details: {
          platform: "facebook",
          social_account_id: account.id,
          post_id: post.id,
          platform_post_id: postId,
          location_id: effectiveFbPlaceId,
          page_id: pageId,
          meta_endpoint: "/v18.0/{post_id}",
        },
      });
    }
  };

  if (mediaUrls.length === 0) {
    // Text-only post to Page feed
    const feedBody: Record<string, unknown> = {
      message: facebookCaption,
      access_token: accessToken,
    };
    if (metadata?.facebook_link) {
      feedBody.link = metadata.facebook_link;
    }
    if (hasFbLocation) {
      feedBody.place = effectiveFbPlaceId;
    }

    const { data } = await fbPostWithLocationRetry(
      `https://graph.facebook.com/v18.0/${pageId}/feed`,
      feedBody,
    );
    console.log("Facebook text post response:", JSON.stringify(data).slice(0, 200));

    if (data.error) {
      throw new Error(`Facebook API error: ${data.error.message} (code: ${data.error.code})`);
    }

    const postId = extractFacebookPostId(data.id as string);
    await postFirstComment(data.id as string);
    await verifyAndWarnSilentDrop(data.id as string);
    return {
      id: postId,
      url: `https://www.facebook.com/${pageId}/posts/${postId}`,
      warnings: fbWarnings,
    };

  } else if (mediaUrls.length === 1) {
    const mediaUrl = mediaUrls[0];
    // Detect video: prefer file_type from DB, fallback to URL check
    let mediaIsVideo = false;
    if (mediaFiles.length > 0) {
      const ft = mediaFiles[0].file_type || (mediaFiles[0].mime_type?.startsWith("video/") ? "video" : "image");
      mediaIsVideo = ft === "video";
    } else {
      mediaIsVideo = isVideoUrl(mediaUrl);
    }

    if (mediaIsVideo) {
      // Single video post — use /videos endpoint (not /photos)
      const videoBody: Record<string, unknown> = {
        file_url: mediaUrl,
        description: facebookCaption,
        access_token: accessToken,
      };
      if (hasFbLocation) {
        videoBody.place = effectiveFbPlaceId;
      }
      if (metadata?.facebook_link) {
        fbWarnings.push("Link preview was ignored: Facebook video posts do not support clickable link previews.");
      }

      const { data } = await fbPostWithLocationRetry(
        `https://graph.facebook.com/v18.0/${pageId}/videos`,
        videoBody,
      );
      console.log("Facebook video post response:", JSON.stringify(data).slice(0, 200));

      if (data.error) {
        throw new Error(`Facebook API error: ${data.error.message} (code: ${data.error.code})`);
      }

      const videoId = data.id as string;
      await postFirstComment(videoId);
      await shareToStory();
      await verifyAndWarnSilentDrop(videoId);
      return {
        id: videoId,
        url: `https://www.facebook.com/${username}/videos/${videoId}`,
        warnings: fbWarnings,
      };
    } else {
      // Single photo post to Page
      const photoBody: Record<string, unknown> = {
        url: mediaUrl,
        caption: facebookCaption,
        access_token: accessToken,
      };
      if (hasFbLocation) {
        photoBody.place = effectiveFbPlaceId;
      }
      if (metadata?.facebook_link) {
        fbWarnings.push("Link preview was ignored: Facebook photo posts do not support clickable link previews. Use a text-only post or multi-photo album to attach a link.");
      }

      const { data } = await fbPostWithLocationRetry(
        `https://graph.facebook.com/v18.0/${pageId}/photos`,
        photoBody,
      );
      console.log("Facebook photo post response:", JSON.stringify(data).slice(0, 200));

      if (data.error) {
        throw new Error(`Facebook API error: ${data.error.message} (code: ${data.error.code})`);
      }

      const photoId = data.id as string; // The photo object ID
      const fullPostId = (data.post_id as string) || (data.id as string);
      await postFirstComment(fullPostId);
      await shareToStory();
      await verifyAndWarnSilentDrop(fullPostId);

      // Fetch canonical photo link from Graph API
      let photoUrl = `https://www.facebook.com/${pageId}/posts/${extractFacebookPostId(fullPostId)}`;
      try {
        const linkRes = await fetch(
          `https://graph.facebook.com/v18.0/${photoId}?fields=link&access_token=${accessToken}`
        );
        const linkData = await linkRes.json();
        if (linkData.link) {
          photoUrl = linkData.link;
          console.log("Facebook: Got canonical photo link:", photoUrl);
        }
      } catch (e) {
        console.warn("Facebook: Failed to fetch photo link:", e);
      }

      return {
        id: extractFacebookPostId(fullPostId),
        url: photoUrl,
        warnings: fbWarnings,
      };
    }

  } else {
    // Multi-photo album post to Page
    const photoIds: string[] = [];

    for (const url of mediaUrls) {
      const response = await fetch(
        `https://graph.facebook.com/v18.0/${pageId}/photos`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url,
            published: false,
            access_token: accessToken,
          }),
        }
      );

      const data = await response.json();
      if (data.error) {
        throw new Error(`Facebook API error uploading photo: ${data.error.message}`);
      }
      photoIds.push(data.id);
    }


    // Publish all photos together as a post
    const attachedMedia = photoIds.map(id => ({ media_fbid: id }));
    const feedBody: Record<string, unknown> = {
      message: facebookCaption,
      attached_media: attachedMedia,
      access_token: accessToken,
    };
    if (metadata?.facebook_link) {
      feedBody.link = metadata.facebook_link;
    }
    if (hasFbLocation) {
      feedBody.place = effectiveFbPlaceId;
    }

    let { data } = await fbPostWithLocationRetry(
      `https://graph.facebook.com/v18.0/${pageId}/feed`,
      feedBody,
    );
    console.log("Facebook multi-photo post response:", JSON.stringify(data).slice(0, 200));

    // Retry once for transient error code 1 (rate limit / data throttle)
    if (data.error && data.error.code === 1) {
      console.warn("Facebook: Transient error code 1, retrying after 3s...");
      await new Promise(resolve => setTimeout(resolve, 3000));
      const retryResponse = await fetch(
        `https://graph.facebook.com/v18.0/${pageId}/feed`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(feedBody),
        }
      );
      data = await retryResponse.json();
      console.log("Facebook multi-photo retry response:", JSON.stringify(data).slice(0, 200));
    }

    if (data.error) {
      if (data.error.code === 1) {
        throw new Error(`Facebook is temporarily throttling requests. Please reduce the number of images or wait a few minutes and try again. (code: ${data.error.code})`);
      }
      throw new Error(`Facebook API error: ${data.error.message} (code: ${data.error.code})`);
    }

    const postId = extractFacebookPostId(data.id as string);
    await postFirstComment(data.id as string);
    await shareToStory();
    await verifyAndWarnSilentDrop(data.id as string);
    return {
      id: postId,
      url: `https://www.facebook.com/${pageId}/posts/${postId}`,
      warnings: fbWarnings,
    };
  }
}

// ┌─────────────────────────────────────────────────────────────────────────┐
// │ 5.3 INSTAGRAM                                                           │
// └─────────────────────────────────────────────────────────────────────────┘

/**
 * Optimize a Cloudinary image URL for Instagram's media crawler.
 * Instagram's servers are stricter than Facebook's when fetching image_url.
 * This injects f_jpg,q_auto transformations to force JPEG output with proper
 * Content-Type headers, which Instagram handles reliably.
 * Videos are left untouched (they use video_url, not image_url).
 */
async function optimizeUrlForInstagram(url: string): Promise<string> {
  // Only optimize Cloudinary image URLs (not videos)
  if (url.includes("cloudinary.com") && url.includes("/image/upload/") && !isVideoUrl(url)) {
    // Inject f_jpg,q_auto after /upload/ to force JPEG delivery
    const optimized = url.replace("/image/upload/", "/image/upload/f_jpg,q_auto/");
    console.log(`Instagram URL optimized: ${url.slice(-80)} → ${optimized.slice(-80)}`);

    // Pre-flight HEAD check to verify URL is accessible
    try {
      const headRes = await fetchWithTimeout(optimized, { method: "HEAD" }, 8000);
      if (!headRes.ok) {
        console.warn(`Instagram pre-flight HEAD check failed (${headRes.status}), using original URL`);
        return url;
      }
      const contentType = headRes.headers.get("content-type") || "";
      console.log(`Instagram pre-flight OK: status=${headRes.status}, content-type=${contentType}`);
    } catch (e) {
      console.warn(`Instagram pre-flight HEAD check error, using original URL:`, e);
      return url;
    }

    return optimized;
  }
  return url;
}

/**
 * Optimize an array of URLs for Instagram
 */
async function optimizeUrlsForInstagram(urls: string[]): Promise<string[]> {
  return Promise.all(urls.map(url => optimizeUrlForInstagram(url)));
}

/**
 * Waits for an Instagram container (either login) until it can be published. The wait is
 * `pollContainer`'s, so the deadline bounds the requests as well as the sleeps, for every
 * container, deferrable or not; a Meta API error fails with Meta's reason and a server error
 * is retried. When time runs out `unfinishedError` decides: a deferrable container
 * (`wait.deferKind`) is left for the reconciler, any other fails with "Safe to retry".
 */
async function waitForInstagramContainer(
  statusUrl: string,
  containerId: string,
  maxAttempts: number,
  delayMs: number,
  wait: ContainerWait,
  accessToken: string,
  observeReply?: ObserveMetaReply,
): Promise<string> {
  const container = await pollContainer("instagram", statusUrl, {
    maxAttempts,
    intervalMs: delayMs,
    checkFirst: true,
    deadlineMs: wait.deadlineMs,
    observeReply,
    formatProviderMessage: (message) => safeNativeMetaMessage(message, accessToken),
  });
  switch (container.state) {
    case "published":
      return "PUBLISHED";
    case "finished": {
      // A buffer after FINISHED lets Instagram's backend settle; it counts against the deadline.
      const bufferMs = bufferAfterFinishedMs(wait.deadlineMs, Date.now());
      if (bufferMs > 0) {
        console.log(`Container ${containerId} finished, waiting ${bufferMs}ms before publish...`);
        await new Promise((resolve) => setTimeout(resolve, bufferMs));
      }
      return "FINISHED";
    }
    case "failed":
      if (container.kind === "container") {
        throw new TerminalContainerFailureError("instagram", container.reason);
      }
      throw new Error(containerFailureMessage("instagram", container.reason));
    default:
      throw unfinishedError(wait, containerId, "Instagram");
  }
}

/**
 * Poll Instagram container status until ready
 */
function pollContainerStatus(
  containerId: string,
  accessToken: string,
  wait: ContainerWait,
  maxAttempts = 60, // Increased from 30 to 60 (2 min total for large video reels)
  delayMs = 2000,
  observeReply?: ObserveMetaReply,
): Promise<string> {
  return waitForInstagramContainer(
    `https://graph.facebook.com/v18.0/${containerId}?fields=${CONTAINER_STATUS_FIELDS.instagram}&access_token=${accessToken}`,
    containerId,
    maxAttempts,
    delayMs,
    wait,
    accessToken,
    observeReply,
  );
}

/**
 * An Instagram container's state, asked once. Only the container's own ERROR or EXPIRED is a
 * failure: a status request that fails (an expired token, a 5xx, a timeout) says nothing about
 * the publish, so it comes back as `waiting`, i.e. unknown.
 *
 * The decoded reply is handed to `observeReply` before it is judged: a status request that
 * reports a revoked grant is still only a status request, so the answer stays `waiting`.
 */
async function checkContainerOnce(statusUrl: string, timeoutMs: number, accessToken: string, observeReply?: ObserveMetaReply): Promise<ContainerState> {
  const deadlineMs = Date.now() + timeoutMs;
  try {
    const { response, data } = await fetchJsonWithDeadline(statusUrl, timeoutMs);
    await observeReply?.(response.status, data, deadlineMs);
    if (!response.ok) return { state: "waiting" };
    const container = classifyContainerStatus("instagram", data as Record<string, unknown> | null);
    if (container.state !== "failed") return container;
    return { state: "failed", reason: safeNativeMetaMessage(container.reason, accessToken) ?? "Media processing failed" };
  } catch {
    return { state: "waiting" };
  }
}

/**
 * The media a published container became, looked up in the account's latest media (see
 * matchPublishedMedia), or null when it cannot be told for sure.
 */
async function findPublishedMedia(
  mediaListUrl: string,
  accessToken: string,
  caption: string | null | undefined,
  notBeforeMs: number,
): Promise<MediaSummary | null> {
  const media = await listRecentMedia(mediaListUrl, accessToken);
  return media ? matchPublishedMedia(media, caption, notBeforeMs) : null;
}

/**
 * What earlier runs recorded for this account on the post: its story (a story is not in `/media`,
 * so its own row is the only record) and its feed post or reel. A failed read counts as nothing
 * recorded, like the media list: the retry behaves as it always did.
 */
async function recordedOnRetry(supabase: SupabaseClient, postId: string, socialAccountId: string): Promise<{ story: boolean; feed: boolean }> {
  const { data, error } = await supabase
    .from("platform_posts")
    .select("status, story_subtype:response_data->>ig_post_subtype, story_on_reel:response_data->>story_recorded_on_reel_row, carried_story:response_data->unrecorded_story")
    .eq("post_id", postId)
    .eq("social_account_id", socialAccountId)
    .in("status", ["success", "failed"]);
  if (error) {
    console.warn(`[instagram] retry guard could not read the recorded rows for post ${postId}: ${error.message}`);
    return { story: false, feed: false };
  }
  return recordedOnRetryRows((data ?? []) as RecordedRow[]);
}

/**
 * Which of these media ids another post's row records for the account, or null when unreadable.
 * This post's own rows are not counted: its recorded media is handled as `feedRecorded`.
 */
async function recordedMediaIdsFor(supabase: SupabaseClient, postId: string, socialAccountId: string, ids: string[]): Promise<Set<string> | null> {
  const { data, error } = await supabase
    .from("platform_posts")
    .select("platform_post_id")
    .eq("social_account_id", socialAccountId)
    .neq("post_id", postId)
    .in("platform_post_id", ids);
  if (error) return null;
  return new Set((data ?? []).map((row: { platform_post_id: string | null }) => row.platform_post_id ?? ""));
}

/** The account's latest media, or null when they could not be read (non-200, timeout, error). */
async function listRecentMedia(mediaListUrl: string, accessToken: string): Promise<MediaSummary[] | null> {
  try {
    const response = await fetchWithTimeout(
      `${mediaListUrl}?fields=id,caption,timestamp,permalink,media_type&limit=${PUBLISHED_SEARCH_LIMIT}&access_token=${accessToken}`,
      {},
      8000,
    );
    if (!response.ok) return null;
    const body = await response.json() as { data?: unknown };
    // A list Graph answered but malformed counts as unreadable, so the retry publishes as before.
    return parseMediaList(body.data);
  } catch {
    return null;
  }
}

/**
 * Step 4's retry guard: on a retry, the post as it already is on the account, or null to publish
 * as usual (not a retry, no caption, a story-only post, nothing live, or the media unreadable).
 *
 * `caption` is the copy Instagram published, so the guard looks for exactly that text.
 */
async function liveOnRetry(
  post: PostData,
  retry: RetryState,
  mediaListUrl: string,
  accessToken: string,
  publish: { storyOnly: boolean; mediaType: string; caption?: string | null },
): Promise<Exclude<RetryGuardDecision, { kind: "publish" }> | null> {
  const caption = publish.caption ?? post.caption;
  if (publish.storyOnly || !caption?.trim() || !retry.recordedMediaIds) return null;
  const media = await listRecentMedia(mediaListUrl, accessToken);
  if (!media) {
    console.warn(`[instagram] retry guard could not read media for post ${post.id}; publishing`);
    return null;
  }
  const window = { caption, notBeforeMs: retryWindowStart(post), mediaType: publish.mediaType };
  const sameCaption = candidateMedia(media, window, new Set());
  const recorded = sameCaption.length ? await retry.recordedMediaIds(sameCaption.map((item) => item.id)) : new Set<string>();
  if (!recorded) {
    console.warn(`[instagram] retry guard could not read which media are recorded for post ${post.id}; publishing`);
    return null;
  }
  const decision = retryGuardDecision(candidateMedia(media, window, recorded));
  console.log(`[instagram] retry guard: ${decision.kind} for post ${post.id}`);
  return decision.kind === "publish" ? null : decision;
}

/**
 * Publishes an Instagram container (Facebook login). An unanswered request is settled from the
 * container's state, never assumed failed: see instagramPublish.ts.
 */
function publishInstagramMedia(
  igUserId: string,
  creationId: string,
  accessToken: string,
  deferKind?: DeferredKind,
  observeReply?: ObserveMetaReply,
  deadlineMs = workerPublishDeadline(WORKER_STARTED_AT_MS),
): Promise<{ id: string }> {
  return publishContainer({
    publish: async (timeoutMs) => {
      const response = await fetchWithTimeout(
        `https://graph.facebook.com/v18.0/${igUserId}/media_publish`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ creation_id: creationId, access_token: accessToken }),
        },
        timeoutMs,
      );
      const reply = await response.json() as GraphResponse;
      await observeReply?.(response.status, reply);
      console.log("Instagram publish response:", metaReplyDiagnostic(reply));
      return reply;
    },
    formatProviderError: (error) => metaFailureSummary(error, accessToken),
    containerState: (timeoutMs) => checkContainerOnce(
      `https://graph.facebook.com/v18.0/${creationId}?fields=${CONTAINER_STATUS_FIELDS.instagram}&access_token=${accessToken}`,
      timeoutMs,
      accessToken,
      observeReply,
    ),
  }, { creationId, deferKind, requestTimeoutMs: 20000, deadlineMs });
}

/**
 * The cover the Reel may carry: ours, public, and fetchable by Meta.
 *
 * A cover on a host Postora does not serve media from was never written by
 * Postora, so it is left out and the Reel is published without it. The cover
 * never fails the post.
 */
async function approvedReelCoverUrl(supabase: SupabaseClient, metadata: unknown): Promise<string | null> {
  const url = resolveReelCoverUrl(metadata);
  if (!url) return null;
  const hosts = await approvedMediaHostSet(supabase);
  if (!isApprovedMediaUrl(url, hosts)) {
    console.warn("[process-post] the Reel cover is not on an approved media host; publishing without it");
    return null;
  }
  return url;
}

/**
 * The failure a deferred Reel is settled with when its container ends
 * terminally while the post carried a cover.
 *
 * Per owner decision a resumed run never replaces the container. The message
 * keeps Meta's sanitized processing reason (an ERROR/EXPIRED marker with its
 * detail) and only hints at the cover, because a terminal status does not
 * prove the cover was the cause — without the hint, the post would read as a
 * cover problem even when the video itself was refused.
 */
function resumedReelTerminalFailureMessage(reason: string): string {
  return `Instagram rejected the Reel after processing (${reason}). If the post has a cover image, retry without a cover.`;
}

/**
 * Formats a confirmed terminal container failure for a resumed Reel carrying a cover,
 * preserving `TerminalContainerFailureError` whether it came from polling or publish verification.
 */
function formatResumedReelTerminalFailure(error: unknown, carriedCover: boolean): unknown {
  if (isTerminalContainerFailure(error) && carriedCover) {
    const reason = terminalContainerFailureReason(error) ?? "ERROR";
    return new TerminalContainerFailureError(
      "instagram",
      reason,
      resumedReelTerminalFailureMessage(reason),
    );
  }
  return error;
}

/** How long one container creation may take before it is given up. */
const CREATE_REQUEST_TIMEOUT_MS = 20000;

/** Minimum remaining create budget required before starting a fallback/retry POST. */
const MIN_CREATE_RETRY_BUDGET_MS = 1000;

/** How long a transient create failure is left alone before the one retry. */
const TRANSIENT_CREATE_RETRY_DELAY_MS = 1000;

function hasCreateRetryBudget(deadlineMs?: number): boolean {
  return deadlineMs === undefined || !Number.isFinite(deadlineMs) || deadlineMs - Date.now() >= MIN_CREATE_RETRY_BUDGET_MS;
}

export function resolveCreateDeadlineMs(
  timing: PublishTiming,
  workerStartedAtMs: number,
  nowMs = Date.now(),
): number {
  if (timing.createDeadlineMs !== undefined) return timing.createDeadlineMs;
  const workerStartMs = timing.resume
    ? workerStartedAtMs
    : interactiveWorkerStartMs(workerStartedAtMs, nowMs, timing.startedAtMs);
  if (timing.deadlineMs === CHECK_ONCE_DEADLINE) {
    return workerStartMs + WORKER_LIFETIME_MS - RECORD_RESERVE_MS;
  }
  return deferrableDeadline(timing.deadlineMs, workerStartMs);
}

function isCollaboratorError(error: { code?: number; message?: string }): boolean {
  return error.code === 210 || error.message?.includes("not visible") === true;
}

function shouldRetryWithoutCollaborator(
  data: GraphResponse,
  body: Record<string, unknown>,
  createDeadlineMs: number,
): boolean {
  return Boolean(
    data.error &&
    body.collaborators &&
    hasCreateRetryBudget(createDeadlineMs) &&
    classifyMetaFailure(data.error, data.httpStatus) === "request" &&
    isCollaboratorError(data.error),
  );
}

function isTransientCreateException(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message === "Request timed out" || error.name === "TimeoutError" || error.name === "AbortError";
}

/**
 * Shared Graph POST for Instagram container creation (`graph.facebook.com` and
 * `graph.instagram.com`). Keeps the timeout controller active across both fetch
 * and response body reads, bounded by `deadlineMs`, and synthesizes a structured
 * error when an HTTP error reply has no JSON body.
 */
export async function postIgContainerCreate(
  endpoint: string,
  body: Record<string, unknown>,
  observeReply?: ObserveMetaReply,
  options: { deadlineMs?: number; requestTimeoutMs?: number } = {},
): Promise<GraphResponse> {
  const { deadlineMs, requestTimeoutMs = CREATE_REQUEST_TIMEOUT_MS } = options;
  let timeoutMs = requestTimeoutMs;
  if (deadlineMs !== undefined && Number.isFinite(deadlineMs)) {
    const remainingBudgetMs = deadlineMs - Date.now();
    if (remainingBudgetMs <= 0) {
      throw new Error("Request timed out");
    }
    timeoutMs = Math.min(requestTimeoutMs, Math.max(1, remainingBudgetMs));
  }
  const { response: r, text } = await fetchTextWithDeadline(
    endpoint,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    timeoutMs,
  );
  let reply: GraphResponse | null = null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      reply = parsed as GraphResponse;
    }
  } catch {
    // Non-JSON reply (e.g. HTML 502/503 gateway error): classify from HTTP status below.
  }
  await observeReply?.(r.status, reply);
  if (!reply) {
    if (!r.ok) return { error: { message: `Meta API HTTP ${r.status}` }, httpStatus: r.status };
    throw new Error(`Instagram media create returned unreadable response (HTTP ${r.status})`);
  }
  if (!reply.error && !r.ok) {
    reply.error = { message: `Meta API HTTP ${r.status}` };
  }
  reply.httpStatus = r.status;
  return reply;
}

/**
 * The container Meta refused, with the reason this post can drop removed.
 *
 * A cover Meta cannot use and a collaborator that cannot see the post each make
 * Meta refuse the whole container. Each is dropped once, in either order, and
 * the container is asked again for each drop: at most two retries, and the Reel
 * still goes out.
 *
 * Failure classification runs BEFORE either fallback: a transient failure
 * (timeout, 5xx, 408/425/429, Meta code 1/2) is asked again once with the
 * cover and collaborator kept when the deadline leaves room, and rethrown as it
 * came if it fails again. A rate limit or an auth failure (including code 200)
 * is rethrown at once without mutating collaborators or cover.
 */
async function createReelContainer(args: {
  create: () => Promise<GraphResponse>;
  deadlineMs: number;
  body: Record<string, unknown>;
  thumbnailOffset: number;
  isCollaboratorError: (error: { code?: number; message?: string }) => boolean;
  onCollaboratorDropped: (username: string, error: { code?: number; message?: string }) => void;
  onCoverDropped: (error: { code?: number; message?: string }) => void;
}): Promise<GraphResponse> {
  let retriedTransient = false;
  const canRetryTransient = () =>
    Boolean(args.body.cover_url) &&
    !retriedTransient &&
    args.deadlineMs - Date.now() >= TRANSIENT_CREATE_RETRY_DELAY_MS + CREATE_REQUEST_TIMEOUT_MS;
  const runCreate = async (): Promise<GraphResponse> => {
    while (true) {
      try {
        return await args.create();
      } catch (error) {
        if (isTransientCreateException(error) && canRetryTransient()) {
          retriedTransient = true;
          await new Promise((resolve) => setTimeout(resolve, TRANSIENT_CREATE_RETRY_DELAY_MS));
          continue;
        }
        throw error;
      }
    }
  };

  let data = await runCreate();
  let droppedCollaborators = false;
  let droppedCover = false;
  while (data.error) {
    const failure = classifyMetaFailure(data.error, data.httpStatus);
    if (failure === "transient" && canRetryTransient()) {
      retriedTransient = true;
      await new Promise((resolve) => setTimeout(resolve, TRANSIENT_CREATE_RETRY_DELAY_MS));
      if (Number.isFinite(args.deadlineMs) && args.deadlineMs - Date.now() <= 0) break;
      data = await runCreate();
      continue;
    }
    if (failure !== "request") break;
    if (!hasCreateRetryBudget(args.deadlineMs)) break;
    if (!droppedCollaborators && args.body.collaborators && args.isCollaboratorError(data.error)) {
      droppedCollaborators = true;
      const skipped = (args.body.collaborators as string[])[0];
      delete args.body.collaborators;
      args.onCollaboratorDropped(skipped, data.error);
      data = await runCreate();
      continue;
    }
    if (!droppedCover && args.body.cover_url) {
      droppedCover = true;
      delete args.body.cover_url;
      // The frame the creator chose is still theirs: the cover only displaced it.
      if (args.thumbnailOffset > 0) args.body.thumb_offset = args.thumbnailOffset;
      args.onCoverDropped(data.error);
      data = await runCreate();
      continue;
    }
    break;
  }
  return data;
}

/**
 * The cover Meta refused while it processed the container, before deferral.
 *
 * Meta can reject a container after it accepted it, and the cover is a usual
 * reason. The container was never published, so one coverless container can be
 * asked for and the Reel still goes out. A wait that merely ran out of time is
 * not a refusal and is never answered this way.
 *
 * A container that was already deferred is never replaced here: per owner
 * decision, a resumed run whose deferred container ends in ERROR while a cover
 * was carried fails the post with the cover-refusal message, and the creator
 * retries without a cover. See resumeCoverRefusalError.
 */
async function reelWithoutCoverAfterFailure(args: {
  error: unknown;
  body: Record<string, unknown>;
  thumbnailOffset: number;
  createDeadlineMs?: number;
  createContainer: () => Promise<string | null>;
  poll: (containerId: string) => Promise<string>;
}): Promise<{ containerId: string; status: string } | null> {
  if (!args.body.cover_url || !isTerminalContainerFailure(args.error)) return null;
  if (!hasCreateRetryBudget(args.createDeadlineMs)) return null;
  console.warn(
    "The Reel cover was refused while the container was processed, retrying without it:",
    args.error instanceof Error ? args.error.message : "unknown error",
  );
  delete args.body.cover_url;
  // The frame the creator chose is still theirs: the cover only displaced it.
  if (args.thumbnailOffset > 0) args.body.thumb_offset = args.thumbnailOffset;
  const containerId = await args.createContainer();
  if (!containerId) return null;
  return { containerId, status: await args.poll(containerId) };
}

/**
 * Post to Instagram (feed posts, Reels, carousels)
 *
 * `observeReply` watches the native publishing requests of this host: the
 * container creations, the carousel children, the readiness polls and the final
 * media publish.
 *
 * Exported for the publisher's own suite: the route cannot reach a resumed
 * container without the reconciler's state, and the suite has to drive the
 * publisher with it.
 */
export async function postToInstagram(
  account: SocialAccount,
  post: PostData,
  mediaUrls: string[],
  mediaFiles: MediaFile[],
  supabase: SupabaseClient,
  timing: PublishTiming = NO_DEFERRAL,
  // Writes the story's own row (answering an error, or null) once it is live and the reel is
  // still to come, so a reel that defers or fails does not lose it. See instagramStory.ts.
  recordStory?: (story: StoryRef) => Promise<string | null>,
  retry: RetryState = NOT_A_RETRY,
  // Writes a failed story row for a retry whose feed post or reel is already done (answering an
  // error, or null).
  recordStoryFailure?: (error: string) => Promise<string | null>,
  observeReply?: ObserveMetaReply,
): Promise<PlatformPostResult> {
  const igUserId = account.platform_user_id;
  const accessToken = account.access_token;
  const username = account.platform_username;

  if (mediaUrls.length === 0) {
    throw new Error("Instagram requires at least one image or video");
  }

  // Get Instagram settings from metadata
  const metadata = post.metadata;
  // The copy Instagram publishes: the creator's own copy for Instagram, or the
  // master copy of the post.
  const igCaption = resolvePlatformCaption("instagram", post.caption, metadata);
  const rawIgPostType = metadata?.instagram_post_type || "feed";
  // Normalize to array for multi-select support (backward compatible with string)
  const igPostTypes: string[] = Array.isArray(rawIgPostType) ? rawIgPostType : [rawIgPostType];
  const shareToFeed = resolveInstagramShareToFeed(metadata, true);
  const coverThumbnailOffset = metadata?.instagram_cover_thumbnail_offset || 0;
  const audioName = metadata?.instagram_audio_name;
  const collaborator = metadata?.instagram_collaborator;
  // Location: inject if it's a real Facebook Page ID (not osm_ prefixed)
  const igLocationId = metadata?.instagram_location_id;
  const hasIgLocation = igLocationId && !igLocationId.startsWith("osm_");
  const igAltText = metadata?.instagram_alt_text;
  const disableComments = metadata?.instagram_disable_comments === true;
  const shareToStory = metadata?.instagram_share_to_story === true;
  // The Reel's own cover. Only the Reel container carries it: the Story container
  // and a Threads post publish the video as it is. A missing or unusable cover is
  // not a failure — the Reel is published without it.
  const reelCoverUrl = await approvedReelCoverUrl(supabase, metadata);
  const workerBudgetStartMs = timing.resume
    ? WORKER_STARTED_AT_MS
    : interactiveWorkerStartMs(WORKER_STARTED_AT_MS, Date.now(), timing.startedAtMs);
  const createDeadlineMs = resolveCreateDeadlineMs(timing, workerBudgetStartMs);
  const warnings: string[] = [];

  // ── Location Debug Mode ────────────────────────────────────────────────
  // Auto-on whenever the user touched a location field, or via env / metadata flag.
  // Builds a sanitized debug object that lands in platform_posts.response_data.location_debug.
  const LOCATION_DEBUG_MODE =
    Deno.env.get("LOCATION_DEBUG_MODE") === "true" ||
    (metadata as Record<string, unknown> | undefined)?.location_debug === true ||
    !!(metadata?.instagram_location_id ||
      (metadata as Record<string, unknown> | undefined)?.instagram_location_skipped_reason ||
      metadata?.threads_location_id ||
      (metadata as Record<string, unknown> | undefined)?.threads_location_skipped_reason);

  const locationDebug: Record<string, unknown> = {
    platform: "instagram",
    publish_flow: "facebook_linked",
    selected_location_id: metadata?.instagram_location_id ?? null,
    selected_location_object: (metadata as Record<string, unknown> | undefined)?.instagram_location_object ?? null,
    skipped_reason: (metadata as Record<string, unknown> | undefined)?.instagram_location_skipped_reason ?? null,
    eligibility_check_started: false,
    eligibility_check_result: null as boolean | null,
    eligibility_check_reason: null as string | null,
    media_container_endpoint: null as string | null,
    media_container_body_had_location_id: false,
    media_container_location_id_sent: null as string | null,
    meta_media_create_success: null as boolean | null,
    meta_media_create_error: null as ReturnType<typeof redactMetaError>,
    retry_without_location_attempted: false,
    retry_without_location_success: null as boolean | null,
    post_publish_verify_attempted: false,
    post_publish_verify_result: null as string | null,
    post_publish_verify_error: null as string | null,
    post_publish_location_field: null as unknown,
    final_reason_location_not_visible: null as string | null,
  };

  // Surface frontend-side location skip-reasons so users see why nothing was tagged.
  // The frontend serializer (usePlatformSettings) nulls instagram_location_id when the
  // selected place is reference-only (OSM/Nominatim) or not Instagram-eligible, and
  // records the cause in instagram_location_skipped_reason. We translate that to a
  // user-visible warning here so it shows up in History (response_data.warnings[]).
  {
    const igSkipReason = (metadata as Record<string, unknown> | undefined)?.instagram_location_skipped_reason as
      | string
      | undefined;
    const igLocObj = (metadata as Record<string, unknown> | undefined)?.instagram_location_object as
      | { source?: string }
      | undefined;
    if (igSkipReason && !igLocationId) {
      const reasonMap: Record<string, string> = {
        osm_reference:
          "Instagram location skipped — the selected place is a reference-only result (OpenStreetMap) and Instagram only accepts eligible Meta places.",
        unverified_source:
          "Instagram location skipped — the selected place could not be verified as Instagram-taggable.",
        not_taggable:
          "Instagram location skipped — Meta marked this place as not eligible for Instagram tagging.",
      };
      warnings.push(reasonMap[igSkipReason] || `Instagram location skipped (${igSkipReason}).`);
      // fire-and-forget structured log
      logLocationEvent({
        userId: post.user_id,
        errorCode: "ig_location_skipped_pre_publish",
        level: "info",
        message: `Instagram location skipped pre-publish (${igSkipReason})`,
        details: {
          platform: "instagram",
          social_account_id: account.id,
          post_id: post.id,
          reason: igSkipReason,
          location_object_source: igLocObj?.source ?? null,
        },
      });
    }
  }

  // Helper: check if a Page ID is eligible to be tagged as an Instagram location.
  // Meta silently drops `location_id` on /media when the Page isn't a real "place" Page.
  // We pre-check via Graph API so we can warn the user honestly instead of failing silently.
  let igLocationEligible: boolean | null = null;
  const checkIgLocationEligibility = async (): Promise<boolean> => {
    if (!hasIgLocation) return false;
    if (igLocationEligible !== null) return igLocationEligible;
    locationDebug.eligibility_check_started = true;
    try {
      // Bounded like every request that may run after a publish (a resumed reel's story mirror).
      const data = await followUpGraph(
        `https://graph.facebook.com/v18.0/${igLocationId}?fields=name,location,is_eligible_for_location_tag&access_token=${encodeURIComponent(accessToken)}`
      ) as { name?: string; is_eligible_for_location_tag?: boolean; location?: { latitude?: number; longitude?: number } };
      const loc = data?.location;
      const eligible = data?.is_eligible_for_location_tag === true && loc && (loc.latitude || loc.longitude);
      if (!eligible) {
        const name = data?.name || "this place";
        warnings.push(`Instagram location skipped — '${name}' is not an IG-taggable place. Try a more specific name (e.g. include city).`);
        igLocationEligible = false;
        locationDebug.eligibility_check_result = false;
        locationDebug.eligibility_check_reason = data?.is_eligible_for_location_tag === false ? "not_eligible_flag" : "missing_coordinates";
        logLocationEvent({
          userId: post.user_id,
          errorCode: "ig_location_skipped_pre_publish",
          level: "info",
          message: "Instagram location skipped — not an IG-taggable place",
          details: {
            platform: "instagram",
            social_account_id: account.id,
            post_id: post.id,
            location_id: igLocationId,
            location_name: name,
            meta_endpoint: "/v18.0/{location_id}",
            reason: data?.is_eligible_for_location_tag === false ? "not_eligible_flag" : "missing_coordinates",
          },
        });
        return false;
      }
      igLocationEligible = true;
      locationDebug.eligibility_check_result = true;
      return true;
    } catch (e) {
      warnings.push(`Instagram location check failed: ${e instanceof Error ? e.message : "Unknown error"}`);
      igLocationEligible = false;
      locationDebug.eligibility_check_result = false;
      locationDebug.eligibility_check_reason = "fetch_failed";
      return false;
    }
  };

  // Helper: POST to IG /media with retry-without-location safety net.
  // If Meta rejects the container creation with a location-related error, retry once
  // without `location_id`, push a warning, and emit a structured log.
  const igMediaCreateWithLocationRetry = async (
    endpoint: string,
    body: Record<string, unknown>,
  ): Promise<GraphResponse> => {
    const locationAttempted = body.location_id != null;
    // Capture only the FIRST publish-path /media call (the one we care about for debug)
    if (locationDebug.meta_media_create_success === null) {
      locationDebug.media_container_endpoint = "/v18.0/{ig_user_id}/media";
      locationDebug.media_container_body_had_location_id = locationAttempted;
      locationDebug.media_container_location_id_sent = locationAttempted ? String(body.location_id) : null;
    }
    const doFetch = (b: Record<string, unknown>) =>
      postIgContainerCreate(endpoint, b, observeReply, { deadlineMs: createDeadlineMs });
    let data = await doFetch(body);
    if (locationDebug.meta_media_create_success === null) {
      locationDebug.meta_media_create_success = !data?.error;
      if (data?.error) locationDebug.meta_media_create_error = redactMetaError(data.error, accessToken);
    }
    if (
      locationAttempted &&
      data?.error &&
      classifyMetaFailure(data.error, data.httpStatus) === "request" &&
      isIgLocationError(data.error as { message?: string; code?: number; error_subcode?: number }) &&
      hasCreateRetryBudget(createDeadlineMs)
    ) {
      console.warn(
        `Instagram: location-related error on /media — retrying without location_id (code=${(data.error as { code?: number }).code})`
      );
      const retryBody = { ...body };
      delete retryBody.location_id;
      locationDebug.retry_without_location_attempted = true;
      const retry = await doFetch(retryBody);
      locationDebug.retry_without_location_success = !retry?.error;
      if (!retry?.error) {
        warnings.push("Instagram retried without location after Meta rejected the selected place.");
        logLocationEvent({
          userId: post.user_id,
          errorCode: "ig_location_retry_without",
          level: "warn",
          message: "Instagram /media retried without location",
          details: {
            platform: "instagram",
            social_account_id: account.id,
            post_id: post.id,
            location_id: igLocationId,
            meta_endpoint: "/v18.0/{ig_user_id}/media",
            meta_error_code: (data.error as { code?: number }).code ?? null,
            meta_error_message: safeNativeMetaMessage((data.error as { message?: string }).message, accessToken),
          },
        });
      }
      data = retry;
    }
    return data;
  };

  // Post-publish verification + final-reason computation. Best-effort, never throws.
  const finalizeIgLocationDebug = async (publishedMediaId: string | null): Promise<Record<string, unknown> | undefined> => {
    if (!LOCATION_DEBUG_MODE) return undefined;

    // Runs after the publish, so it gets only what is left of the worker; none left: not run.
    const verifyTimeoutMs = Math.min(4000, followUpTimeoutMs(workerBudgetStartMs, Date.now()));
    if (publishedMediaId && verifyTimeoutMs > 0) {
      locationDebug.post_publish_verify_attempted = true;
      const data = await fetchJsonWithTimeout(
        `https://graph.facebook.com/v18.0/${publishedMediaId}?fields=id,caption,permalink,location&access_token=${encodeURIComponent(accessToken)}`,
        verifyTimeoutMs,
      );
      if (!data) {
        locationDebug.post_publish_verify_result = "verification_failed";
        locationDebug.post_publish_verify_error = "network_or_timeout";
        warnings.push("Instagram published successfully, but location verification failed.");
      } else if (data?.error) {
        const msg = (data.error?.message || "").toLowerCase();
        if (msg.includes("unknown field") || msg.includes("nonexisting field") || msg.includes("does not exist")) {
          locationDebug.post_publish_verify_result = "verification_not_supported";
          warnings.push("Instagram published successfully, but location verification is not supported by the current Meta endpoint.");
        } else {
          locationDebug.post_publish_verify_result = "verification_failed";
          locationDebug.post_publish_verify_error = safeMetaErrorMessage(data.error?.message);
          warnings.push("Instagram published successfully, but location verification failed.");
        }
      } else if (data?.location) {
        locationDebug.post_publish_verify_result = "location_attached";
        locationDebug.post_publish_location_field = data.location;
      } else {
        locationDebug.post_publish_verify_result = "location_missing";
        warnings.push("Instagram published successfully, but Meta did not show the selected location on the final post.");
      }
    }

    // Compute final reason
    const sel = locationDebug.selected_location_id as string | null;
    const skip = locationDebug.skipped_reason as string | null;
    const verify = locationDebug.post_publish_verify_result as string | null;
    let reason: string | null = null;
    if (!sel && !skip) reason = "no_location_selected";
    else if (skip === "osm_reference") reason = "reference_only_osm";
    else if (skip === "not_taggable" || locationDebug.eligibility_check_result === false) reason = "not_taggable_by_meta";
    else if (locationDebug.retry_without_location_attempted) reason = "retried_without_location";
    else if (locationDebug.meta_media_create_success === false) reason = "meta_rejected_location";
    else if (locationDebug.media_container_body_had_location_id === false && sel) reason = "location_id_not_included_in_request";
    else if (verify === "location_missing") reason = "meta_accepted_but_silent_drop";
    else if (verify === "verification_not_supported") reason = "verification_not_supported";
    else if (verify === "verification_failed") reason = "verification_failed";
    else if (verify === "location_attached") reason = null;
    else reason = "unknown";
    locationDebug.final_reason_location_not_visible = reason;

    return locationDebug;
  };

  // Every request after a publish, its body included, is bounded by what is left of the worker,
  // so the live post is still recorded however slow Graph is. No time left, or the time runs
  // out: it throws, and the caller warns.
  const followUpGraph = async (url: string, init: RequestInit = {}): Promise<GraphResponse> => {
    const timeoutMs = followUpTimeoutMs(workerBudgetStartMs, Date.now());
    if (!timeoutMs) throw new Error("no time was left before the worker stopped");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { ...init, signal: controller.signal });
      return await response.json() as GraphResponse;
    } catch (error) {
      throw controller.signal.aborted ? new Error("Request timed out") : error;
    } finally {
      clearTimeout(timer);
    }
  };

  // Helper: disable comments on a published IG media (Page-flow / Graph API)
  const disableIgComments = async (mediaId: string) => {
    if (!disableComments) return;
    try {
      const data = await followUpGraph(
        `https://graph.facebook.com/v18.0/${mediaId}?comment_enabled=false&access_token=${encodeURIComponent(accessToken)}`,
        { method: "POST" }
      );
      if (data.error) {
        warnings.push(`Disable comments failed: ${data.error.message}`);
      }
    } catch (e) {
      warnings.push(`Disable comments failed: ${e instanceof Error ? e.message : "Unknown error"}`);
    }
  };

  // Helper: post the configured first comment on the published IG media.
  // Mirrors disableIgComments — uses the Facebook Graph API with the Page access
  // token and NEVER throws: a comment failure must not mark already-published
  // media as failed. No-op when no instagram_first_comment is configured.
  const postInstagramFirstComment = async (mediaId: string) => {
    const firstComment = metadata?.instagram_first_comment;
    if (!firstComment) return;
    try {
      const commentData = await followUpGraph(
        `https://graph.facebook.com/v18.0/${mediaId}/comments`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: firstComment, access_token: accessToken }),
        }
      );
      if (commentData.error) {
        console.error("Instagram first comment error:", commentData.error.message);
        warnings.push(`Instagram first comment failed: ${commentData.error.message}`);
      }
    } catch (e) {
      console.error("Instagram first comment failed:", e);
      warnings.push(`Instagram first comment failed: ${e instanceof Error ? e.message : "Unknown error"}`);
    }
  };

  // Helper: publish first photo/video of a feed/reel post as a Story (mirror toggle)
  // Answers the published Story (id and a link), or null when it was not published.
  const publishIgStoryFromMedia = async (): Promise<StoryRef | null> => {
    try {
      const storyBody: Record<string, unknown> = {
        media_type: "STORIES",
        access_token: accessToken,
      };
      if (mediaType === "VIDEO") storyBody.video_url = mediaUrls[0];
      else storyBody.image_url = mediaUrls[0];
      // Inject location on Story too if eligible
      if (await checkIgLocationEligibility()) {
        storyBody.location_id = igLocationId;
      }
      const createData = await followUpGraph(
        `https://graph.facebook.com/v18.0/${igUserId}/media`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(storyBody) }
      );
      if (createData.error) {
        warnings.push(`Also share to Story failed: ${createData.error.message}`);
        return null;
      }
      const storyContainerId = graphId(createData, "Also share to Story");
      // On a resumed run timing.deadlineMs is check-once: that suits the deferred reel, not this
      // container, which nothing re-checks. Give it a real bound.
      // Cut to the worker's publish deadline too: a mirror never outlasts the reel's record.
      await pollContainerStatus(storyContainerId, accessToken, {
        deadlineMs: Math.min(
          ownContainerDeadline(timing.deadlineMs, timing.startedAtMs ?? Date.now()),
          workerPublishDeadline(workerBudgetStartMs),
        ),
      });
      const story = await publishInstagramMedia(
        igUserId,
        storyContainerId,
        accessToken,
        undefined,
        undefined,
        workerPublishDeadline(workerBudgetStartMs),
      );
      console.log("Instagram 'Also share to Story' published successfully");
      return { id: story.id, url: username ? `https://www.instagram.com/stories/${username}/` : "https://instagram.com" };
    } catch (e) {
      warnings.push(`Also share to Story failed: ${e instanceof Error ? e.message : "Unknown error"}`);
      return null;
    }
  };
  let mediaType = "IMAGE";
  if (mediaFiles && mediaFiles.length > 0) {
    // The first media file decides, the same way the browser asks it.
    if (publishesAsReel(mediaKind(mediaFiles[0]))) mediaType = "VIDEO";
  } else if (isVideoUrl(mediaUrls[0])) {
    mediaType = "VIDEO";
  }

  // Force Reel type if user selected it and has video
  const isReel = (igPostTypes.includes("reel") && mediaType === "VIDEO") || mediaType === "VIDEO";

  console.log(`Instagram post: types=${JSON.stringify(igPostTypes)}, mediaType=${mediaType}, isReel=${isReel}, shareToFeed=${shareToFeed}`);

  // A retry of a post already live on the account records it instead of posting it again.
  const profileUrl = username ? `https://www.instagram.com/${username}/` : `https://instagram.com`;
  const live = await liveOnRetry(post, retry, `https://graph.facebook.com/v18.0/${igUserId}/media`, accessToken, {
    // Nothing to look for when no feed/reel is wanted, or this post's own row already records it.
    storyOnly: igPostTypes.every((type) => type === "story") || retry.feedRecorded === true,
    mediaType: expectedMediaType(mediaType, mediaUrls.length),
    // The copy Instagram published, so the guard looks for exactly that text.
    caption: igCaption,
  });

  // Handle story separately if included in post types
  const igAllResults: Array<{ id: string; url?: string; warnings?: string[] }> = [];
  // A live story whose row could not be written (even after a retry). If the reel then defers it
  // travels on the pending row, so the resumed or abandoned run writes the missing row.
  let unrecordedStory: StoryRef | null = null;

  // A resumed run finishes only the deferred reel or carousel: the story was handled the first time.
  // A retry posts it again only when no earlier run recorded it.
  if (!timing.resume && !retry.storyRecorded && igPostTypes.includes("story") && mediaUrls.length > 0) {
    const storyBody: Record<string, unknown> = {
      media_type: "STORIES",
      access_token: accessToken,
    };
    if (mediaType === "VIDEO") {
      storyBody.video_url = mediaUrls[0];
    } else {
      storyBody.image_url = mediaUrls[0];
    }
    // Inject location on Story if eligible
    if (await checkIgLocationEligibility()) {
      storyBody.location_id = igLocationId;
    }

    const createResponse = await fetch(
      `https://graph.facebook.com/v18.0/${igUserId}/media`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(storyBody) }
    );
    const createData = await createResponse.json();
    await observeReply?.(createResponse.status, createData);
    console.log("Instagram Story container:", metaReplyDiagnostic(createData));

    if (createData.error) {
      warnings.push(`Instagram Story failed: ${metaFailureSummary(createData.error, accessToken)}`);
    } else {
      // Poll for container readiness (especially for video stories)
      await pollContainerStatus(createData.id, accessToken, { deadlineMs: timing.deadlineMs }, 60, 2000, observeReply);

      // Publish the story
      const publishData = await publishInstagramMedia(igUserId, createData.id, accessToken, undefined, observeReply);

      const mediaResponse = await fetch(
        `https://graph.facebook.com/v18.0/${publishData.id}?fields=permalink&access_token=${accessToken}`
      );
      const mediaData = await mediaResponse.json();

      const storyResult = {
        id: publishData.id,
        url: mediaData.permalink || (username ? `https://www.instagram.com/${username}/` : `https://instagram.com`),
        warnings: [],
      };
      igAllResults.push(storyResult);

      // A story-only post returns this result below and the main loop records it. When a
      // reel or feed post follows, it can defer or fail after the story is already live, so
      // the story is recorded now, as the Business-login path does.
      const storyOnly = igPostTypes.length === 1 && igPostTypes[0] === "story";
      if (!storyOnly && recordStory) {
        const story: StoryRef = { id: storyResult.id, url: storyResult.url };
        const recordError = await recordStory(story);
        if (recordError) {
          console.error(`[IG story] published but not recorded: ${recordError}`);
          warnings.push("The Instagram Story was published but could not be recorded.");
          unrecordedStory = story;
        }
      }
    }
  }

  // Both the first run and retries need a durable mirror receipt. Otherwise a retry sees only
  // the feed row and publishes the already-live Story again. Failed receipts travel on that row.
  const publishAndRecordStoryMirror = async () => {
    if (!shareToStory || igPostTypes.includes("story") || retry.storyRecorded) return;
    const mirror = await publishIgStoryFromMedia();
    const recordError = mirror && recordStory ? await recordStory(mirror) : null;
    if (mirror && recordError) {
      console.error(`[IG story] mirror published but not recorded: ${recordError}`);
      warnings.push("The Instagram Story was published but could not be recorded.");
      unrecordedStory = mirror;
    }
  };

  // The story this retry was for failed again, while its feed post or reel is done: the story
  // gets its own failed row, so History shows it and can retry it.
  const storyFailedAgain = igPostTypes.includes("story") && !retry.storyRecorded && igAllResults.length === 0;
  const storyFailure = () => warnings.join("; ") || "Instagram Story failed";

  // This post's own row already records the feed post or reel: it is done, and that row stays the
  // record. What this retry owes is the story.
  if (retry.feedRecorded && !igPostTypes.every((type) => type === "story")) {
    await publishAndRecordStoryMirror();
    // As in Business Login, the recorded feed post or reel still counts as the account's success.
    // A failed row that could not be written must not be reported as written.
    if (storyFailedAgain) {
      const error = storyFailure();
      const writeError = recordStoryFailure ? await recordStoryFailure(error) : null;
      if (writeError) throw new Error(`${error} (and its failed row could not be recorded: ${writeError})`);
      return {
        selfWroteRows: true,
        subResults: [{ subtype: "story", status: "failed", error }, { subtype: "feed", status: "success" }],
        warnings,
      } as PlatformPostResult;
    }
    // A live story without its own row goes to the main loop, which records and logs it.
    if (unrecordedStory) return { id: unrecordedStory.id, url: unrecordedStory.url, warnings, ...{ unrecorded_story: unrecordedStory } };
    return { selfWroteRows: true, subResults: [{ subtype: "feed", status: "success" }], warnings } as PlatformPostResult;
  }

  // The feed post or reel is already live: recorded, not posted again (the story step above ran).
  if (live) {
    // Its publish went unanswered, so the run that published it never mirrored it to the Story.
    await publishAndRecordStoryMirror();
    if (storyFailedAgain && recordStoryFailure) {
      // As on the recorded-feed path, a failed row that could not be written fails the account, so
      // the main loop writes its fallback row and the story stays retryable. The next retry finds
      // the live feed post or reel again through the guard.
      const error = storyFailure();
      const writeError = await recordStoryFailure(error);
      if (writeError) throw new Error(`${error} (and its failed row could not be recorded: ${writeError})`);
    }
    const carried = unrecordedStory ? { unrecorded_story: unrecordedStory } : {};
    return live.kind === "already_live"
      ? { id: live.media.id, url: live.media.permalink ?? profileUrl, warnings: [...warnings, ALREADY_LIVE_MESSAGE], ...(isReel ? { publicationSubtype: "reel" as const } : {}), ...carried }
      : { url: profileUrl, warnings: [...warnings, alreadyLiveCopiesMessage(live.count)], ...carried };
  }

  // If only story was selected, return the story result
  if (igPostTypes.length === 1 && igPostTypes[0] === "story") {
    if (igAllResults.length > 0) {
      return { ...igAllResults[0], warnings };
    }
    // Story failed but was the only type
    throw new Error(warnings.join("; ") || "Instagram Story failed");
  }

  // Continue with feed/reel logic for remaining post types
  const postType = igPostTypes.includes("reel") ? "reel" : "feed";

  // Location is display-only metadata

  // Optimize image URLs for Instagram's crawler (Cloudinary → JPEG)
  const optimizedMediaUrls = await optimizeUrlsForInstagram(mediaUrls);

  if (isReel) {
    // ─────────────────────────────────────────────────────────────────────
    // Instagram Reels Post (uses video_url, no optimization needed)
    // ─────────────────────────────────────────────────────────────────────
    const reelsBody: Record<string, unknown> = {
      media_type: "REELS",
      video_url: mediaUrls[0],
      caption: igCaption,
      share_to_feed: shareToFeed,
      access_token: accessToken,
    };

    // Add cover thumbnail offset (in milliseconds). A cover image takes the place
    // of the frame, so the two are never sent together.
    if (coverThumbnailOffset > 0 && !reelCoverUrl) {
      reelsBody.thumb_offset = coverThumbnailOffset;
    }

    // The cover image of the Reel. The Story container above never carries one.
    if (reelCoverUrl) {
      reelsBody.cover_url = reelCoverUrl;
    }

    // Add audio name for original audio
    if (audioName) {
      reelsBody.audio_name = audioName;
    }

    // Add collaborator if specified
    if (collaborator) {
      const cleanCollaborator = collaborator.replace("@", "").trim();
      if (cleanCollaborator) {
        reelsBody.collaborators = [cleanCollaborator];
      }
    }

    // Add location if eligible (pre-checked via Graph API to avoid silent drop)
    if (await checkIgLocationEligibility()) {
      reelsBody.location_id = igLocationId;
    }

    // A resumed run already has the container; creating another would publish twice.
    const pageCollaboratorArgs = {
      isCollaboratorError,
      onCollaboratorDropped: (skippedCollaborator: string, error: { code?: number; message?: string }) => {
        console.warn("Collaborator rejected by Instagram API, retrying without collaborator:", metaFailureSummary(error, accessToken));
        warnings.push(`Collaborator @${skippedCollaborator} was skipped — their account must be a Business or Creator account to accept API collaboration invites`);
      },
      onCoverDropped: (error: { code?: number; message?: string }) => {
        console.warn("The Reel cover was refused by Instagram, retrying without it:", metaFailureSummary(error, accessToken));
        warnings.push("The Reel cover image was refused by Instagram, so the Reel was published without it.");
      },
    };
    const containerCarriedCover = timing.resume?.deferral.carried_cover ?? Boolean(reelsBody.cover_url);
    let reelContainerId: string;
    if (timing.resume) {
      reelContainerId = timing.resume.deferral.container_id;
      // The first run published a story it could not record: record it now (the story itself
      // is never published again).
      const carried = timing.resume.unrecordedStory;
      if (carried && recordStory) {
        const recordError = await recordStory(carried);
        if (recordError) {
          console.error(`[IG story] still not recorded on resume: ${recordError}`);
          warnings.push("The Instagram Story was published but could not be recorded.");
          unrecordedStory = carried;
        }
      }
    } else {
      // The credential is in the body: it is never logged.
      console.log("Instagram REELS request:", { media_type: reelsBody.media_type, share_to_feed: reelsBody.share_to_feed });

      // A rejected cover or a rejected collaborator must not fail the Reel: Meta
      // refuses the whole container, and each of them is dropped once.
      const createData = await createReelContainer({
        deadlineMs: createDeadlineMs,
        body: reelsBody,
        thumbnailOffset: coverThumbnailOffset,
        ...pageCollaboratorArgs,
        create: () => igMediaCreateWithLocationRetry(
          `https://graph.facebook.com/v18.0/${igUserId}/media`,
          reelsBody,
        ),
      });
      console.log("Instagram REELS creation response:", metaReplyDiagnostic(createData));

      if (createData.error) throw new Error(metaFailureSummary(createData.error, accessToken));
      // A reply with neither an error nor an id is an error too: polling
      // "undefined" would invent a container Meta never created.
      reelContainerId = graphId(createData, "Instagram reel container");
    }

    // Poll for container status before publishing (Required for videos)
    let reelStatus: string;
    try {
      reelStatus = await pollContainerStatus(reelContainerId, accessToken, {
        deferKind: "ig_reel",
        deadlineMs: deferrableDeadline(timing.deadlineMs, workerBudgetStartMs),
      }, 60, 2000, observeReply);
    } catch (waitError) {
      // A resumed run never replaces the deferred container: it keeps Meta's
      // reason and adds the cover hint only when that container carried a cover.
      if (timing.resume) {
        if (waitError instanceof ContainerStillProcessing) {
          if (unrecordedStory) waitError.unrecordedStory = unrecordedStory;
          waitError.carriedCover = containerCarriedCover;
        }
        throw formatResumedReelTerminalFailure(waitError, containerCarriedCover);
      }
      // Meta can refuse the container while it processes it, and the cover is a
      // usual reason. The container was never published, so one coverless
      // container can be asked for in the same run (see
      // reelWithoutCoverAfterFailure).
      let recovered: Awaited<ReturnType<typeof reelWithoutCoverAfterFailure>> = null;
      try {
        recovered = await reelWithoutCoverAfterFailure({
          error: waitError,
          body: reelsBody,
          thumbnailOffset: coverThumbnailOffset,
          createDeadlineMs,
          createContainer: async () => {
            const retryData = await createReelContainer({
              deadlineMs: createDeadlineMs,
              body: reelsBody,
              thumbnailOffset: coverThumbnailOffset,
              ...pageCollaboratorArgs,
              create: () => igMediaCreateWithLocationRetry(
                `https://graph.facebook.com/v18.0/${igUserId}/media`,
                reelsBody,
              ),
            });
            if (retryData.error) throw new Error(metaFailureSummary(retryData.error, accessToken));
            // A reply with neither an error nor an id is an error too: polling
            // "undefined" would invent a container Meta never created.
            return graphId(retryData, "Instagram coverless reel container");
          },
          poll: (containerId) => pollContainerStatus(containerId, accessToken, {
            deferKind: "ig_reel",
            deadlineMs: deferrableDeadline(timing.deadlineMs, workerBudgetStartMs),
          }, 60, 2000, observeReply),
        });
      } catch (fallbackError) {
        // The replacement's own deferral must carry the live story too, or a
        // later resume could publish the Story a second time.
        if (fallbackError instanceof ContainerStillProcessing) {
          if (unrecordedStory) fallbackError.unrecordedStory = unrecordedStory;
          fallbackError.carriedCover = Boolean(reelsBody.cover_url);
        }
        throw fallbackError;
      }
      if (!recovered) {
        // The pending row carries a story that could not be recorded, or it would be lost here.
        if (waitError instanceof ContainerStillProcessing) {
          if (unrecordedStory) waitError.unrecordedStory = unrecordedStory;
          waitError.carriedCover = Boolean(reelsBody.cover_url);
        }
        throw waitError;
      }
      reelContainerId = recovered.containerId;
      reelStatus = recovered.status;
      warnings.push("The Reel cover image was refused by Instagram, so the Reel was published without it.");
    }
    let publishData: { id: string };
    if (reelStatus === "PUBLISHED") {
      // Only a resumed run sees this: an earlier run's publish went unanswered, or its worker
      // stopped, after Instagram published.
      // The container id is not the media id (analytics would read it as one): find the media.
      const firstDeferredAt = Date.parse(timing.resume?.deferral.first_deferred_at ?? "");
      const media = await findPublishedMedia(
        `https://graph.facebook.com/v18.0/${igUserId}/media`,
        accessToken,
        igCaption,
        (Number.isFinite(firstDeferredAt) ? firstDeferredAt : Date.now()) - PUBLISHED_LOOKBACK_MS,
      );
      if (!media) {
        return {
          url: username ? `https://www.instagram.com/${username}/` : `https://instagram.com`,
          warnings: [
            ...warnings,
            "Instagram had already published this reel, but it could not be identified, so its first comment, comment setting and story share were not applied.",
          ],
          ...(unrecordedStory ? { unrecorded_story: unrecordedStory } : {}),
        };
      }
      publishData = { id: media.id };
    } else {
      // A publish Instagram did not confirm is left for the reconciler, carrying the unrecorded
      // story like the wait above.
      try {
        publishData = await publishInstagramMedia(
          igUserId,
          reelContainerId,
          accessToken,
          "ig_reel",
          observeReply,
          workerPublishDeadline(workerBudgetStartMs),
        );
      } catch (publishError) {
        if (publishError instanceof ContainerStillProcessing) {
          if (unrecordedStory) publishError.unrecordedStory = unrecordedStory;
          publishError.carriedCover = timing.resume
            ? containerCarriedCover
            : Boolean(reelsBody.cover_url);
        }
        throw timing.resume
          ? formatResumedReelTerminalFailure(publishError, containerCarriedCover)
          : publishError;
      }
    }

    // On a resumed run they may have run once already, before a worker stopped: never twice.
    const followUps = await claimFollowUps(timing.resume);
    if (followUps) {
      await postInstagramFirstComment(publishData.id);
      await disableIgComments(publishData.id);
    } else {
      warnings.push("This reel's first comment, comment setting and story share were not run on this attempt, so that they can never run twice.");
    }

    // Get the permalink for the Reel (best effort: the reel is live with or without it)
    let postUrl = username ? `https://www.instagram.com/${username}/` : `https://instagram.com`;
    try {
      const mediaData = await followUpGraph(
        `https://graph.facebook.com/v18.0/${publishData.id}?fields=permalink,shortcode&access_token=${accessToken}`
      );
      if (typeof mediaData.permalink === "string" && mediaData.permalink) {
        postUrl = mediaData.permalink;
      } else if (typeof mediaData.shortcode === "string" && mediaData.shortcode) {
        postUrl = `https://www.instagram.com/reel/${mediaData.shortcode}/`;
      }
    } catch (e) {
      console.warn("Instagram reel permalink could not be read:", e instanceof Error ? e.message : e);
    }

    // Mirror to Story if toggle is on (and Story wasn't already in post types)
    if (followUps && shareToStory && !igPostTypes.includes("story")) {
      await publishAndRecordStoryMirror();
    }

    const reelDebug = await finalizeIgLocationDebug(publishData.id);
    return {
      id: publishData.id,
      url: postUrl,
      warnings,
      ...(reelDebug ? { location_debug: reelDebug } : {}),
      publicationSubtype: "reel",
      // A live reel settles now; a story still unrecorded is kept on its row, never held over it.
      ...(unrecordedStory ? { unrecorded_story: unrecordedStory } : {}),
    };

  } else if (mediaUrls.length === 1) {
    // ─────────────────────────────────────────────────────────────────────
    // Single Image Post
    // ─────────────────────────────────────────────────────────────────────
    const imageBody: Record<string, unknown> = {
      image_url: optimizedMediaUrls[0],
      caption: igCaption,
      access_token: accessToken,
    };

    // Add collaborator for feed posts too
    if (collaborator) {
      const cleanCollaborator = collaborator.replace("@", "").trim();
      if (cleanCollaborator) {
        imageBody.collaborators = [cleanCollaborator];
      }
    }

    // Add location if eligible (pre-checked via Graph API to avoid silent drop)
    if (await checkIgLocationEligibility()) {
      imageBody.location_id = igLocationId;
    }

    // Add alt text (image containers only)
    if (igAltText) {
      imageBody.alt_text = igAltText;
    }

    let createData = await igMediaCreateWithLocationRetry(
      `https://graph.facebook.com/v18.0/${igUserId}/media`,
      imageBody,
    );
    console.log("Instagram container creation response:", metaReplyDiagnostic(createData));

    // Retry without collaborator if "User not visible" error
    if (shouldRetryWithoutCollaborator(createData, imageBody, createDeadlineMs)) {
      const skippedCollaborator = (imageBody.collaborators as string[])[0];
      console.warn("Collaborator rejected by Instagram API, retrying without collaborator:", metaFailureSummary(createData.error, accessToken));
      delete imageBody.collaborators;
      warnings.push(`Collaborator @${skippedCollaborator} was skipped — their account must be a Business or Creator account to accept API collaboration invites`);
      createData = await igMediaCreateWithLocationRetry(
        `https://graph.facebook.com/v18.0/${igUserId}/media`,
        imageBody,
      );
      console.log("Instagram image retry response:", metaReplyDiagnostic(createData));
    }

    if (createData.error) throw new Error(metaFailureSummary(createData.error, accessToken));
    const containerId = graphId(createData, "Instagram image container");

    // Poll for container status before publishing
    await pollContainerStatus(containerId, accessToken, { deadlineMs: timing.deadlineMs }, 60, 2000, observeReply);

    // Publish the media with retry logic
    const publishData = await publishInstagramMedia(
      igUserId,
      containerId,
      accessToken,
      undefined,
      observeReply,
      workerPublishDeadline(workerBudgetStartMs),
    );

    // Post first comment
    await postInstagramFirstComment(publishData.id);
    await disableIgComments(publishData.id);

    // Get the permalink and shortcode for the published post
    const mediaResponse = await fetch(
      `https://graph.facebook.com/v18.0/${publishData.id}?fields=permalink,shortcode&access_token=${accessToken}`
    );
    const mediaData = await mediaResponse.json();
    console.log("Instagram media data:", JSON.stringify(mediaData).slice(0, 300));

    // Extract shortcode from permalink or use the shortcode field
    let shortcode = mediaData.shortcode;
    if (!shortcode && mediaData.permalink) {
      const match = mediaData.permalink.match(/\/p\/([A-Za-z0-9_-]+)/);
      shortcode = match ? match[1] : null;
    }

    // Mirror to Story if toggle is on (and Story wasn't already in post types)
    if (shareToStory && !igPostTypes.includes("story")) {
      await publishAndRecordStoryMirror();
    }

    const singleDebug = await finalizeIgLocationDebug(publishData.id);
    return {
      id: shortcode || publishData.id,
      url: username && shortcode
        ? `https://www.instagram.com/${username}/p/${shortcode}/`
        : mediaData.permalink || `https://instagram.com`,
      warnings,
      ...(singleDebug ? { location_debug: singleDebug } : {}),
      ...(unrecordedStory ? { unrecorded_story: unrecordedStory } : {}),
    };

  } else {
    // ─────────────────────────────────────────────────────────────────────
    // Carousel Post (2-10 images)
    // ─────────────────────────────────────────────────────────────────────
    // A resumed run already has the carousel container; creating another would publish twice.
    let carouselId: string;
    if (timing.resume) {
      carouselId = timing.resume.deferral.container_id;
      // The first run published a story it could not record: record it now (the story itself
      // is never published again).
      const carried = timing.resume.unrecordedStory;
      if (carried && recordStory) {
        const recordError = await recordStory(carried);
        if (recordError) {
          console.error(`[IG story] still not recorded on resume: ${recordError}`);
          warnings.push("The Instagram Story was published but could not be recorded.");
          unrecordedStory = carried;
        }
      }
    } else {
      const childEndpoint = `https://graph.facebook.com/v18.0/${igUserId}/media`;
      const containerIds = await createCarouselChildren(
        optimizedMediaUrls.slice(0, 10),
        (url) => ({ image_url: url, is_carousel_item: true, access_token: accessToken, ...(igAltText ? { alt_text: igAltText } : {}) }),
        async (childBody) => {
          // Bounded like every other Meta call: ten parallel creates cannot hang the worker.
          const response = await fetchWithTimeout(childEndpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(childBody) }, 20000);
          const reply = await response.json();
          // The child is a native publish request of this account: its reply is watched too.
          await observeReply?.(response.status, reply);
          // The child fails with Meta's own text, which can echo the credential.
          return safeMetaReply(reply, accessToken);
        },
      );
      // The children share the carousel's deferrable budget so the publish still fits the worker.
      const children = await waitForCarouselChildren(
        "instagram",
        containerIds,
        (id) => `https://graph.facebook.com/v18.0/${id}?fields=${CONTAINER_STATUS_FIELDS.instagram}&access_token=${accessToken}`,
        { deadlineMs: deferrableDeadline(timing.deadlineMs, workerBudgetStartMs), maxAttempts: 30, intervalMs: 2000, observeReply, formatProviderMessage: (message) => safeNativeMetaMessage(message, accessToken) },
      );
      // Instagram refuses a carousel missing a child, so one failed child fails the carousel.
      if (children.dropped.length > 0) throw new Error(containerFailureMessage("instagram", children.dropped[0].reason));

      const carouselBody: Record<string, unknown> = {
        media_type: "CAROUSEL",
        children: children.finished.join(","),
        caption: igCaption,
        access_token: accessToken,
      };

      // Add collaborator for carousel posts too
      if (collaborator) {
        const cleanCollaborator = collaborator.replace("@", "").trim();
        if (cleanCollaborator) {
          carouselBody.collaborators = [cleanCollaborator];
        }
      }

      // Add location if eligible (pre-checked via Graph API to avoid silent drop)
      if (await checkIgLocationEligibility()) {
        carouselBody.location_id = igLocationId;
      }

      let carouselData = await igMediaCreateWithLocationRetry(
        `https://graph.facebook.com/v18.0/${igUserId}/media`,
        carouselBody,
      );

      // Retry without collaborator if "User not visible" error
      if (shouldRetryWithoutCollaborator(carouselData, carouselBody, createDeadlineMs)) {
        const skippedCollaborator = (carouselBody.collaborators as string[])[0];
        console.warn("Collaborator rejected by Instagram API, retrying without collaborator:", metaFailureSummary(carouselData.error, accessToken));
        delete carouselBody.collaborators;
        warnings.push(`Collaborator @${skippedCollaborator} was skipped — their account must be a Business or Creator account to accept API collaboration invites`);
        carouselData = await igMediaCreateWithLocationRetry(
          `https://graph.facebook.com/v18.0/${igUserId}/media`,
          carouselBody,
        );
      }

      if (carouselData.error) throw new Error(metaFailureSummary(carouselData.error, accessToken));
      carouselId = graphId(carouselData, "Instagram carousel container");
    }

    // The carousel can be finished later like a reel: the reconciler resumes a still-processing one.
    let carouselStatus: string;
    try {
      carouselStatus = await pollContainerStatus(carouselId, accessToken, {
        deferKind: "ig_carousel",
        deadlineMs: deferrableDeadline(timing.deadlineMs, workerBudgetStartMs),
      }, 60, 2000, observeReply);
    } catch (waitError) {
      // The pending row carries a story that could not be recorded, or it would be lost here.
      if (waitError instanceof ContainerStillProcessing && unrecordedStory) waitError.unrecordedStory = unrecordedStory;
      throw waitError;
    }
    let publishData: { id: string };
    if (carouselStatus === "PUBLISHED") {
      // Only a resumed run sees this: an earlier run's publish went unanswered, or its worker
      // stopped, after Instagram published. The container id is not the media id: find the media.
      const firstDeferredAt = Date.parse(timing.resume?.deferral.first_deferred_at ?? "");
      const media = await findPublishedMedia(
        `https://graph.facebook.com/v18.0/${igUserId}/media`,
        accessToken,
        igCaption,
        (Number.isFinite(firstDeferredAt) ? firstDeferredAt : Date.now()) - PUBLISHED_LOOKBACK_MS,
      );
      if (!media) {
        return {
          url: username ? `https://www.instagram.com/${username}/` : `https://instagram.com`,
          warnings: [...warnings, "Instagram had already published this carousel, but it could not be identified, so its first comment, comment setting and story share were not applied."],
          ...(unrecordedStory ? { unrecorded_story: unrecordedStory } : {}),
        };
      }
      publishData = { id: media.id };
    } else {
      // A publish Instagram did not confirm is left for the reconciler, carrying the unrecorded
      // story like the wait above.
      try {
        publishData = await publishInstagramMedia(
          igUserId,
          carouselId,
          accessToken,
          "ig_carousel",
          observeReply,
          workerPublishDeadline(workerBudgetStartMs),
        );
      } catch (publishError) {
        if (publishError instanceof ContainerStillProcessing && unrecordedStory) publishError.unrecordedStory = unrecordedStory;
        throw publishError;
      }
    }

    // On a resumed run they may have run once already, before a worker stopped: never twice.
    const followUps = await claimFollowUps(timing.resume);
    if (followUps) {
      await postInstagramFirstComment(publishData.id);
      await disableIgComments(publishData.id);
    }

    // Get the permalink
    const mediaResponse = await fetch(
      `https://graph.facebook.com/v18.0/${publishData.id}?fields=permalink&access_token=${accessToken}`
    );
    const mediaData = await mediaResponse.json();

    // Mirror to Story if toggle is on (and Story wasn't already in post types)
    if (followUps && shareToStory && !igPostTypes.includes("story")) {
      await publishAndRecordStoryMirror();
    }

    const carouselDebug = await finalizeIgLocationDebug(publishData.id);
    return {
      id: publishData.id,
      url: mediaData.permalink || `https://instagram.com`,
      warnings,
      ...(carouselDebug ? { location_debug: carouselDebug } : {}),
      ...(unrecordedStory ? { unrecorded_story: unrecordedStory } : {}),
    };
  }
}

// ┌─────────────────────────────────────────────────────────────────────────┐
// │ 5.3b INSTAGRAM BUSINESS LOGIN (Direct)                                  │
// └─────────────────────────────────────────────────────────────────────────┘

/**
 * Poll Instagram Business Login container status
 * Uses graph.instagram.com instead of graph.facebook.com
 */
function pollBusinessLoginContainerStatus(
  containerId: string,
  accessToken: string,
  wait: ContainerWait,
  maxAttempts = 30,
  delayMs = 2000,
  observeReply?: ObserveMetaReply,
): Promise<string> {
  return waitForInstagramContainer(
    `https://graph.instagram.com/v22.0/${containerId}?fields=${CONTAINER_STATUS_FIELDS.instagram}&access_token=${accessToken}`,
    containerId,
    maxAttempts,
    delayMs,
    wait,
    accessToken,
    observeReply,
  );
}

/**
 * Publishes an Instagram Business Login container (graph.instagram.com). An unanswered request
 * is settled from the container's state, never assumed failed: see instagramPublish.ts.
 */
function publishBusinessLoginMedia(
  igUserId: string,
  creationId: string,
  accessToken: string,
  deferKind?: DeferredKind,
  observeReply?: ObserveMetaReply,
  deadlineMs = workerPublishDeadline(WORKER_STARTED_AT_MS),
): Promise<{ id: string }> {
  return publishContainer({
    publish: async (timeoutMs) => {
      const response = await fetchWithTimeout(
        `https://graph.instagram.com/v22.0/${igUserId}/media_publish`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ creation_id: creationId, access_token: accessToken }),
        },
        timeoutMs,
      );
      const reply = await response.json() as GraphResponse;
      await observeReply?.(response.status, reply);
      console.log("BL Instagram publish response:", metaReplyDiagnostic(reply));
      return reply;
    },
    formatProviderError: (error) => metaFailureSummary(error, accessToken),
    containerState: (timeoutMs) => checkContainerOnce(
      `https://graph.instagram.com/v22.0/${creationId}?fields=${CONTAINER_STATUS_FIELDS.instagram}&access_token=${accessToken}`,
      timeoutMs,
      accessToken,
      observeReply,
    ),
  }, { creationId, deferKind, requestTimeoutMs: 30000, deadlineMs });
}

/**
 * Post to Instagram via Business Login (Direct)
 * Uses graph.instagram.com endpoints instead of graph.facebook.com
 * Uses account.access_token directly (no page_access_token needed)
 * @updated 2026-04-09 - force redeploy
 *
 * Exported for the publisher's own suite: the suite drives this path to prove
 * that a Reel it cannot publish with a cover is still published without one.
 */
export async function postToInstagramBusinessLogin(
  account: SocialAccount,
  post: PostData,
  mediaUrls: string[],
  mediaFiles: MediaFile[],
  supabase: SupabaseClient,
  postId: string,
  timing: PublishTiming = NO_DEFERRAL,
  retry: RetryState = NOT_A_RETRY,
  recordResultId?: (id: string | null) => void,
  observeReply?: ObserveMetaReply,
): Promise<PlatformPostResult> {
  const igUserId = account.platform_user_id;
  const accessToken = account.access_token;
  const username = account.platform_username;

  if (mediaUrls.length === 0) {
    throw new Error("Instagram requires at least one image or video");
  }

  const metadata = post.metadata;
  // The copy Instagram publishes: the creator's own copy for Instagram, or the
  // master copy of the post.
  const igCaption = resolvePlatformCaption("instagram", post.caption, metadata);
  const rawBLPostType = metadata?.instagram_post_type || "feed";
  const blPostTypes: string[] = Array.isArray(rawBLPostType) ? rawBLPostType : [rawBLPostType];
  const coverThumbnailOffset = metadata?.instagram_cover_thumbnail_offset || 0;
  const audioName = metadata?.instagram_audio_name;
  const collaborator = metadata?.instagram_collaborator;
  const instagramLocationId = metadata?.instagram_location_id;
  const hasValidLocation = instagramLocationId && typeof instagramLocationId === "string" && !instagramLocationId.startsWith("osm_");
  const igAltText = metadata?.instagram_alt_text;
  const disableComments = metadata?.instagram_disable_comments === true;
  const shareToStory = metadata?.instagram_share_to_story === true;
  // The Reel's own cover. Only the Reel container carries it: the Story container
  // and a Threads post publish the video as it is. A missing or unusable cover is
  // not a failure — the Reel is published without it.
  const reelCoverUrl = await approvedReelCoverUrl(supabase, metadata);
  const workerBudgetStartMs = timing.resume
    ? WORKER_STARTED_AT_MS
    : interactiveWorkerStartMs(WORKER_STARTED_AT_MS, Date.now(), timing.startedAtMs);
  const createDeadlineMs = resolveCreateDeadlineMs(timing, workerBudgetStartMs);
  const warnings: string[] = [];
  const unrecordedStory = timing.resume?.unrecordedStory ?? null;
  if (unrecordedStory) {
    warnings.push("The Instagram Story was published but could not be recorded.");
  }
  const subResults: NonNullable<PlatformPostResult["subResults"]> = [];

  // ── Location Debug Mode (Business Login flow) ──────────────────────────
  const LOCATION_DEBUG_MODE =
    Deno.env.get("LOCATION_DEBUG_MODE") === "true" ||
    (metadata as Record<string, unknown> | undefined)?.location_debug === true ||
    !!(metadata?.instagram_location_id ||
      (metadata as Record<string, unknown> | undefined)?.instagram_location_skipped_reason);

  const locationDebug: Record<string, unknown> = {
    platform: "instagram",
    publish_flow: "business_login",
    selected_location_id: metadata?.instagram_location_id ?? null,
    selected_location_object: (metadata as Record<string, unknown> | undefined)?.instagram_location_object ?? null,
    skipped_reason: (metadata as Record<string, unknown> | undefined)?.instagram_location_skipped_reason ?? null,
    eligibility_check_started: false,
    eligibility_check_result: null as boolean | null,
    eligibility_check_reason: null as string | null,
    media_container_endpoint: null as string | null,
    media_container_body_had_location_id: false,
    media_container_location_id_sent: null as string | null,
    meta_media_create_success: null as boolean | null,
    meta_media_create_error: null as ReturnType<typeof redactMetaError>,
    retry_without_location_attempted: false,
    retry_without_location_success: null as boolean | null,
    post_publish_verify_attempted: false,
    post_publish_verify_result: null as string | null,
    post_publish_verify_error: null as string | null,
    post_publish_location_field: null as unknown,
    final_reason_location_not_visible: null as string | null,
  };

  // Surface frontend-side location skip-reasons (same as Page-flow).
  {
    const igSkipReason = (metadata as Record<string, unknown> | undefined)?.instagram_location_skipped_reason as
      | string
      | undefined;
    const igLocObj = (metadata as Record<string, unknown> | undefined)?.instagram_location_object as
      | { source?: string }
      | undefined;
    if (igSkipReason && !instagramLocationId) {
      const reasonMap: Record<string, string> = {
        osm_reference:
          "Instagram location skipped — the selected place is a reference-only result (OpenStreetMap) and Instagram only accepts eligible Meta places.",
        unverified_source:
          "Instagram location skipped — the selected place could not be verified as Instagram-taggable.",
        not_taggable:
          "Instagram location skipped — Meta marked this place as not eligible for Instagram tagging.",
      };
      warnings.push(reasonMap[igSkipReason] || `Instagram location skipped (${igSkipReason}).`);
      logLocationEvent({
        userId: post.user_id,
        errorCode: "ig_location_skipped_pre_publish",
        level: "info",
        message: `Instagram (Business Login) location skipped pre-publish (${igSkipReason})`,
        details: {
          platform: "instagram",
          social_account_id: account.id,
          post_id: post.id,
          reason: igSkipReason,
          location_object_source: igLocObj?.source ?? null,
        },
      });
    }
  }

  // Detect media type
  let mediaType = "IMAGE";
  if (mediaFiles && mediaFiles.length > 0) {
    // The first media file decides, the same way the browser asks it.
    if (publishesAsReel(mediaKind(mediaFiles[0]))) mediaType = "VIDEO";
  } else if (isVideoUrl(mediaUrls[0])) {
    mediaType = "VIDEO";
  }

  console.log(`Instagram BL post: types=${JSON.stringify(blPostTypes)}, mediaType=${mediaType}`);

  // ─── Helpers ───────────────────────────────────────────────────────────────
  let blLocationEligible: boolean | null = null;
  const checkBLLocationEligibility = async (): Promise<boolean> => {
    if (!hasValidLocation) return false;
    if (blLocationEligible !== null) return blLocationEligible;
    locationDebug.eligibility_check_started = true;
    try {
      const res = await fetch(
        `https://graph.instagram.com/v22.0/${instagramLocationId}?fields=name,location,is_eligible_for_location_tag&access_token=${encodeURIComponent(accessToken)}`
      );
      const data = await res.json();
      const loc = data?.location;
      const eligible = data?.is_eligible_for_location_tag === true && loc && (loc.latitude || loc.longitude);
      if (!eligible) {
        const name = data?.name || "this place";
        warnings.push(`Instagram location skipped — '${name}' is not an IG-taggable place.`);
        blLocationEligible = false;
        locationDebug.eligibility_check_result = false;
        locationDebug.eligibility_check_reason = data?.is_eligible_for_location_tag === false ? "not_eligible_flag" : "missing_coordinates";
        logLocationEvent({
          userId: post.user_id,
          errorCode: "ig_location_skipped_pre_publish",
          level: "info",
          message: "Instagram (Business Login) location skipped — not an IG-taggable place",
          details: {
            platform: "instagram",
            social_account_id: account.id,
            post_id: post.id,
            location_id: instagramLocationId,
            location_name: name,
            meta_endpoint: "/v22.0/{location_id}",
            reason: data?.is_eligible_for_location_tag === false ? "not_eligible_flag" : "missing_coordinates",
          },
        });
        return false;
      }
      blLocationEligible = true;
      locationDebug.eligibility_check_result = true;
      return true;
    } catch (e) {
      warnings.push(`Instagram location check failed: ${e instanceof Error ? e.message : "Unknown error"}`);
      blLocationEligible = false;
      locationDebug.eligibility_check_result = false;
      locationDebug.eligibility_check_reason = "fetch_failed";
      return false;
    }
  };

  // Helper: POST to Business-Login /media with retry-without-location safety net.
  // Mirrors igMediaCreateWithLocationRetry from the Page-flow but targets graph.instagram.com.
  const blMediaCreateWithLocationRetry = async (
    endpoint: string,
    body: Record<string, unknown>,
  ): Promise<GraphResponse> => {
    const locationAttempted = body.location_id != null;
    if (locationDebug.meta_media_create_success === null) {
      locationDebug.media_container_endpoint = "/v22.0/{ig_user_id}/media";
      locationDebug.media_container_body_had_location_id = locationAttempted;
      locationDebug.media_container_location_id_sent = locationAttempted ? String(body.location_id) : null;
    }
    const doFetch = (b: Record<string, unknown>) =>
      postIgContainerCreate(endpoint, b, observeReply, { deadlineMs: createDeadlineMs });
    let data = await doFetch(body);
    if (locationDebug.meta_media_create_success === null) {
      locationDebug.meta_media_create_success = !data?.error;
      if (data?.error) locationDebug.meta_media_create_error = redactMetaError(data.error, accessToken);
    }
    if (
      locationAttempted &&
      data?.error &&
      classifyMetaFailure(data.error, data.httpStatus) === "request" &&
      isIgLocationError(data.error as { message?: string; code?: number; error_subcode?: number }) &&
      hasCreateRetryBudget(createDeadlineMs)
    ) {
      console.warn(
        `Instagram (BL): location-related error on /media — retrying without location_id (code=${(data.error as { code?: number }).code})`
      );
      const retryBody = { ...body };
      delete retryBody.location_id;
      locationDebug.retry_without_location_attempted = true;
      const retry = await doFetch(retryBody);
      locationDebug.retry_without_location_success = !retry?.error;
      if (!retry?.error) {
        warnings.push("Instagram retried without location after Meta rejected the selected place.");
        logLocationEvent({
          userId: post.user_id,
          errorCode: "ig_location_retry_without",
          level: "warn",
          message: "Instagram (Business Login) /media retried without location",
          details: {
            platform: "instagram",
            social_account_id: account.id,
            post_id: post.id,
            location_id: instagramLocationId,
            meta_endpoint: "/v22.0/{ig_user_id}/media",
            meta_error_code: (data.error as { code?: number }).code ?? null,
            meta_error_message: safeNativeMetaMessage((data.error as { message?: string }).message, accessToken),
          },
        });
      }
      data = retry;
    }
    return data;
  };

  // Post-publish verify + final-reason for Business Login. Best-effort, never throws.
  const finalizeBLLocationDebug = async (publishedMediaId: string | null): Promise<Record<string, unknown> | undefined> => {
    if (!LOCATION_DEBUG_MODE) return undefined;
    if (publishedMediaId) {
      locationDebug.post_publish_verify_attempted = true;
      const data = await fetchJsonWithTimeout(
        `https://graph.instagram.com/v22.0/${publishedMediaId}?fields=id,caption,permalink,location&access_token=${encodeURIComponent(accessToken)}`,
      );
      if (!data) {
        locationDebug.post_publish_verify_result = "verification_failed";
        locationDebug.post_publish_verify_error = "network_or_timeout";
        warnings.push("Instagram published successfully, but location verification failed.");
      } else if (data?.error) {
        const msg = (data.error?.message || "").toLowerCase();
        if (msg.includes("unknown field") || msg.includes("nonexisting field") || msg.includes("does not exist")) {
          locationDebug.post_publish_verify_result = "verification_not_supported";
          warnings.push("Instagram published successfully, but location verification is not supported by the current Meta endpoint.");
        } else {
          locationDebug.post_publish_verify_result = "verification_failed";
          locationDebug.post_publish_verify_error = safeMetaErrorMessage(data.error?.message);
          warnings.push("Instagram published successfully, but location verification failed.");
        }
      } else if (data?.location) {
        locationDebug.post_publish_verify_result = "location_attached";
        locationDebug.post_publish_location_field = data.location;
      } else {
        locationDebug.post_publish_verify_result = "location_missing";
        warnings.push("Instagram published successfully, but Meta did not show the selected location on the final post.");
      }
    }
    const sel = locationDebug.selected_location_id as string | null;
    const skip = locationDebug.skipped_reason as string | null;
    const verify = locationDebug.post_publish_verify_result as string | null;
    let reason: string | null = null;
    if (!sel && !skip) reason = "no_location_selected";
    else if (skip === "osm_reference") reason = "reference_only_osm";
    else if (skip === "not_taggable" || locationDebug.eligibility_check_result === false) reason = "not_taggable_by_meta";
    else if (locationDebug.retry_without_location_attempted) reason = "retried_without_location";
    else if (locationDebug.meta_media_create_success === false) reason = "meta_rejected_location";
    else if (locationDebug.media_container_body_had_location_id === false && sel) reason = "location_id_not_included_in_request";
    else if (verify === "location_missing") reason = "meta_accepted_but_silent_drop";
    else if (verify === "verification_not_supported") reason = "verification_not_supported";
    else if (verify === "verification_failed") reason = "verification_failed";
    else if (verify === "location_attached") reason = null;
    else reason = "unknown";
    locationDebug.final_reason_location_not_visible = reason;
    return locationDebug;
  };

  const disableBLComments = async (mediaId: string) => {
    if (!disableComments) return;
    try {
      await fetch(
        `https://graph.instagram.com/v22.0/${mediaId}?comment_enabled=false&access_token=${encodeURIComponent(accessToken)}`,
        { method: "POST" }
      );
    } catch (e) {
      console.warn("Disable comments failed:", e);
    }
  };

  const postBLFirstComment = async (mediaId: string) => {
    const firstComment = metadata?.instagram_first_comment;
    if (!firstComment) return;
    try {
      await fetch(
        `https://graph.instagram.com/v22.0/${mediaId}/comments`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: firstComment, access_token: accessToken }),
        }
      );
    } catch (e) {
      console.warn("First comment failed:", e);
    }
  };

  let resolvedAlreadyTerminal = false;
  let unconfirmedTerminalResponse: Response | null = null;

  // Insert a platform_posts row immediately for one IG sub-post and return its DB id
  const insertIGRow = async (
    subtype: "story" | "reel" | "feed",
    status: "success" | "failed",
    mediaId?: string,
    postUrl?: string,
    errorMessage?: string,
    extraData?: Record<string, unknown> & { warnings?: string[] }
  ): Promise<{ rowId: string | null; alreadyTerminal: boolean; unconfirmedTerminalResponse?: Response }> => {
    try {
      const rowWarnings = [...warnings, ...(extraData?.warnings ?? [])];
      const shouldCarryUnrecordedStory = subtype !== "story" && status === "success" && unrecordedStory !== null;
      if (shouldCarryUnrecordedStory) {
        const logError = await writeLogRow(
          supabase,
          liveReelUnrecordedStoryLog(post.user_id, postId, timing.resume?.platformPostId ?? null, unrecordedStory),
        );
        if (logError) console.error("[process-post] could not log the unrecorded story either:", logError);
      }
      // One Instagram post can be several sub-posts (story, reel, feed), each
      // its own target with its own row -- so each is its own occurrence, and
      // keying the event on the POST id rather than the row id would collapse
      // them into one.
      const settled = await settlePlatformPost(supabase, {
        // A resumed run settles the pending row the first run left; only the reel or carousel resumes.
        platformPostId: subtype !== "story" ? timing.resume?.platformPostId ?? null : null,
        postId,
        socialAccountId: account.id,
        platform: "instagram",
        status,
        providerPostId: mediaId || null,
        providerPostUrl: postUrl || null,
        errorMessage: errorMessage || null,
        responseData: {
          ig_post_subtype: subtype,
          account_username: account.platform_username,
          account_metadata: account.account_metadata,
          ...(extraData || {}),
          ...(rowWarnings.length > 0 ? { warnings: rowWarnings } : {}),
          ...(shouldCarryUnrecordedStory ? { [UNRECORDED_STORY_KEY]: unrecordedStory } : {}),
        },
      });
      if (settled.error || !settled.id) {
        console.error(`[IG ${subtype}] settle failed:`, settled.error ?? "settlement returned no row id");
        recordResultId?.(null);
        return { rowId: null, alreadyTerminal: false };
      }
      if (settled.alreadyTerminal) {
        recordResultId?.(settled.id);
        const resolved = await readAlreadyTerminalSummary(supabase, {
          userId: post.user_id,
          postId,
          platformPostId: settled.id,
          platform: "instagram",
        });
        if ("errorResponse" in resolved) {
          return { rowId: settled.id, alreadyTerminal: true, unconfirmedTerminalResponse: resolved.errorResponse };
        }
        for (const entry of resolved.summary.results) {
          subResults.push({
            subtype: resolved.stored.story_on_reel && entry.status === "success" ? "story" : subtype,
            status: entry.status === "success" ? "success" : "failed",
            ...(entry.platform_post_url ? { url: entry.platform_post_url } : {}),
            ...(entry.error_message ? { error: entry.error_message } : {}),
          });
        }
        return { rowId: settled.id, alreadyTerminal: true };
      }
      console.log(`[IG ${subtype}] platform_posts row settled: ${settled.id} (status=${status})`);
      recordResultId?.(settled.id);
      return { rowId: settled.id, alreadyTerminal: false };
    } catch (e) {
      console.error(`[IG ${subtype}] insert exception:`, e);
      recordResultId?.(null);
      return { rowId: null, alreadyTerminal: false };
    }
  };

  const recordFailedIGRow = async (subtype: "story" | "reel" | "feed", msg: string) => {
    const settledRow = await insertIGRow(subtype, "failed", undefined, undefined, msg);
    if (settledRow.alreadyTerminal) {
      resolvedAlreadyTerminal = true;
      if (settledRow.unconfirmedTerminalResponse) {
        unconfirmedTerminalResponse ??= settledRow.unconfirmedTerminalResponse;
      }
      return;
    }
    subResults.push({ subtype, status: "failed", error: msg });
  };

  // Background: enrich a freshly-published IG media (permalink + first comment + disable comments)
  const enrichInBackground = (
    rowId: string | null,
    mediaId: string,
    subtype: "story" | "reel" | "feed",
    fallbackUrl: string
  ) => {
    const work = (async () => {
      try {
        const fields = subtype === "reel" ? "permalink,shortcode" : "permalink";
        const mediaResponse = await fetch(
          `https://graph.instagram.com/v22.0/${mediaId}?fields=${fields}&access_token=${accessToken}`
        );
        const mediaData = await mediaResponse.json();
        let finalUrl = fallbackUrl;
        if (mediaData?.permalink) finalUrl = mediaData.permalink;
        else if (mediaData?.shortcode) finalUrl = `https://www.instagram.com/reel/${mediaData.shortcode}/`;

        if (rowId && finalUrl !== fallbackUrl) {
          await supabase
            .from("platform_posts")
            .update({ platform_post_url: finalUrl })
            .eq("id", rowId);
        }
        await postBLFirstComment(mediaId);
        await disableBLComments(mediaId);
      } catch (e) {
        console.warn(`[IG ${subtype}] background enrichment failed:`, e);
      }
    })();
    if (typeof EdgeRuntime !== "undefined" && EdgeRuntime.waitUntil) {
      EdgeRuntime.waitUntil(work);
    }
  };

  const settleAndEnrichSuccess = async (args: {
    subtype: "story" | "reel" | "feed";
    mediaId?: string;
    url: string;
    extraData?: Record<string, unknown> & { warnings?: string[] };
    enrichWhenNullOnFirstRun?: boolean;
    skipEnrich?: boolean;
  }): Promise<boolean> => {
    const settledRow = await insertIGRow(args.subtype, "success", args.mediaId, args.url, undefined, args.extraData);
    if (settledRow.alreadyTerminal) {
      resolvedAlreadyTerminal = true;
      if (settledRow.unconfirmedTerminalResponse) {
        unconfirmedTerminalResponse ??= settledRow.unconfirmedTerminalResponse;
      }
      return true;
    }
    subResults.push({
      subtype: args.subtype,
      status: "success",
      ...(args.mediaId ? { id: args.mediaId } : {}),
      url: args.url,
    });
    if (!args.skipEnrich && args.mediaId && (settledRow.rowId || args.enrichWhenNullOnFirstRun)) {
      enrichInBackground(settledRow.rowId, args.mediaId, args.subtype, args.url);
    }
    return false;
  };

  // A retry of a post already live on the account records it instead of posting it again.
  const live = await liveOnRetry(post, retry, `https://graph.instagram.com/v22.0/${igUserId}/media`, accessToken, {
    // Nothing to look for when no feed/reel is wanted, or this post's own row already records it.
    storyOnly: (!blPostTypes.includes("feed") && !blPostTypes.includes("reel")) || retry.feedRecorded === true,
    mediaType: expectedMediaType(mediaType, mediaUrls.length),
    // The copy Instagram published, so the guard looks for exactly that text.
    caption: igCaption,
  });
  const optimizedMediaUrls = await optimizeUrlsForInstagram(mediaUrls);

  // ─── 1. STORY ──────────────────────────────────────────────────────────────
  const wantStory = blPostTypes.includes("story") || (shareToStory && mediaUrls.length > 0);
  // A resumed run finishes only the deferred reel or carousel: the story was handled the first time.
  // A retry posts it again only when no earlier run recorded it.
  if (wantStory && !timing.resume && !retry.storyRecorded) {
    try {
      const storyBody: Record<string, unknown> = {
        media_type: "STORIES",
        access_token: accessToken,
      };
      if (mediaType === "VIDEO") storyBody.video_url = mediaUrls[0];
      else storyBody.image_url = mediaUrls[0];
      if (await checkBLLocationEligibility()) storyBody.location_id = instagramLocationId;

      const createResponse = await fetch(
        `https://graph.instagram.com/v22.0/${igUserId}/media`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(storyBody) }
      );
      const createData = await createResponse.json();
      await observeReply?.(createResponse.status, createData);
      if (createData.error) {
        const msg = createData.error.code === 100
          ? `Instagram Story rejected — account may be Personal (not Business/Creator). ${metaFailureSummary(createData.error, accessToken)}`
          : metaFailureSummary(createData.error, accessToken);
        await recordFailedIGRow("story", msg);
      } else {
        await pollBusinessLoginContainerStatus(createData.id, accessToken, { deadlineMs: timing.deadlineMs }, 30, 2000, observeReply);
        const publishData = await publishBusinessLoginMedia(igUserId, createData.id, accessToken, undefined, observeReply);
        const fallbackUrl = username ? `https://www.instagram.com/${username}/` : `https://instagram.com`;
        await settleAndEnrichSuccess({
          subtype: "story",
          mediaId: publishData.id,
          url: fallbackUrl,
          enrichWhenNullOnFirstRun: true,
        });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await recordFailedIGRow("story", msg);
    }
  }

  // ─── 2. REEL or FEED-VIDEO ─────────────────────────────────────────────────
  const wantReel = blPostTypes.includes("reel");
  const wantFeed = blPostTypes.includes("feed");
  const shareToFeed = resolveInstagramShareToFeed(metadata, wantFeed);

  // The feed post or reel is already live: recorded, not posted again (the story step above ran).
  // Already recorded on this post's own row, it is done: nothing to publish or write.
  const feedDone = retry.feedRecorded === true;
  if (!unconfirmedTerminalResponse && live && !feedDone) {
    const subtype = mediaType === "VIDEO" && wantReel ? "reel" : "feed";
    const media = live.kind === "already_live" ? live.media : null;
    const note = live.kind === "already_live" ? ALREADY_LIVE_MESSAGE : alreadyLiveCopiesMessage(live.count);
    const url = media?.permalink ?? (username ? `https://www.instagram.com/${username}/` : `https://instagram.com`);
    const settledRow = await insertIGRow(subtype, "success", media?.id, url, undefined, { warnings: [note] });
    if (settledRow.alreadyTerminal) {
      resolvedAlreadyTerminal = true;
      if (settledRow.unconfirmedTerminalResponse) {
        unconfirmedTerminalResponse ??= settledRow.unconfirmedTerminalResponse;
      }
    } else {
      // Not recorded: say so instead of reporting a success no row shows. A retry finds it live again.
      if (!settledRow.rowId) throw new Error("This post is already live on Instagram, but it could not be recorded. Retrying is safe.");
      subResults.push({ subtype, status: "success", id: media?.id, url });
    }
  }

  if (!unconfirmedTerminalResponse && !live && !feedDone && mediaType === "VIDEO" && (wantReel || wantFeed)) {
    // Meta API: standalone feed videos must be posted as Reels.
    // If user picked "feed" alone, publish as Reel and warn.
    // Explicit UI/API share-to-feed controls visibility; type selection is only the legacy fallback.
    if (wantFeed && !wantReel) {
      warnings.push("Instagram feed-video posts are published as Reels (Meta API requirement).");
    }
    let currentCarriedCover = timing.resume?.deferral.carried_cover ?? Boolean(reelCoverUrl);
    try {
      const reelsBody: Record<string, unknown> = {
        media_type: "REELS",
        video_url: mediaUrls[0],
        caption: igCaption,
        share_to_feed: shareToFeed,
        access_token: accessToken,
      };
      // A cover image takes the place of the frame, so the two are never sent together.
      if (coverThumbnailOffset > 0 && !reelCoverUrl) reelsBody.thumb_offset = coverThumbnailOffset;
      // The cover image of the Reel. The Story container above never carries one.
      if (reelCoverUrl) reelsBody.cover_url = reelCoverUrl;
      if (audioName) reelsBody.audio_name = audioName;
      if (collaborator) {
        const cleanCollaborator = collaborator.replace("@", "").trim();
        if (cleanCollaborator) reelsBody.collaborators = [cleanCollaborator];
      }
      if (await checkBLLocationEligibility()) reelsBody.location_id = instagramLocationId;

      const blCollaboratorArgs = {
        isCollaboratorError,
        onCollaboratorDropped: (skipped: string, error: { code?: number; message?: string }) => {
          console.warn("Collaborator rejected by Instagram API, retrying without collaborator:", metaFailureSummary(error, accessToken));
          warnings.push(`Collaborator @${skipped} skipped — must be a Business or Creator account.`);
        },
        onCoverDropped: (error: { code?: number; message?: string }) => {
          console.warn("The Reel cover was refused by Instagram, retrying without it:", metaFailureSummary(error, accessToken));
          warnings.push("The Reel cover image was refused by Instagram, so the Reel was published without it.");
        },
      };
      const containerCarriedCover = timing.resume?.deferral.carried_cover ?? Boolean(reelsBody.cover_url);
      currentCarriedCover = containerCarriedCover;
      // A resumed run already has the container; creating another would publish twice.
      const createData: Awaited<ReturnType<typeof blMediaCreateWithLocationRetry>> = timing.resume
        ? { id: timing.resume.deferral.container_id }
        : await createReelContainer({
          deadlineMs: createDeadlineMs,
          body: reelsBody,
          thumbnailOffset: coverThumbnailOffset,
          ...blCollaboratorArgs,
          create: () => blMediaCreateWithLocationRetry(
            `https://graph.instagram.com/v22.0/${igUserId}/media`,
            reelsBody,
          ),
        });
      if (!timing.resume) currentCarriedCover = Boolean(reelsBody.cover_url);

      if (createData.error) {
        let msg = metaFailureSummary(createData.error, accessToken);
        if (createData.error.code === 100) {
          msg = `Instagram rejected the request — account may be Personal (not Business/Creator) or app lacks instagram_content_publish. ${metaFailureSummary(createData.error, accessToken)}`;
        } else if (createData.error.message?.includes("does not have permission")) {
          msg = `Instagram permission denied — please disconnect and reconnect Instagram on the Profiles page.`;
        }
        const subtype = wantReel ? "reel" : "feed";
        await recordFailedIGRow(subtype, msg);
      } else {
        let containerId = graphId(createData, `Instagram ${wantReel ? "reel" : "feed"} container`);
        let reelStatus: string;
        try {
          reelStatus = await pollBusinessLoginContainerStatus(containerId, accessToken, {
            deferKind: "ig_business_reel",
            deadlineMs: deferrableDeadline(timing.deadlineMs, workerBudgetStartMs),
          }, 30, 2000, observeReply);
        } catch (waitError) {
          // A resumed run never replaces the deferred container: outer catch formats
          // any terminal failure once with the carried-cover hint and propagates it.
          if (timing.resume) {
            if (waitError instanceof ContainerStillProcessing) {
              waitError.carriedCover = containerCarriedCover;
              if (unrecordedStory && !waitError.unrecordedStory) waitError.unrecordedStory = unrecordedStory;
            }
            throw waitError;
          }
          // Meta can refuse the container while it processes it, and the cover is
          // a usual reason. The container was never published, so one coverless
          // container can be asked for in the same run (see
          // reelWithoutCoverAfterFailure).
          const recovered = await reelWithoutCoverAfterFailure({
            error: waitError,
            body: reelsBody,
            thumbnailOffset: coverThumbnailOffset,
            createDeadlineMs,
            createContainer: async () => {
              const retryData = await createReelContainer({
                deadlineMs: createDeadlineMs,
                body: reelsBody,
                thumbnailOffset: coverThumbnailOffset,
                ...blCollaboratorArgs,
                create: () => blMediaCreateWithLocationRetry(
                  `https://graph.instagram.com/v22.0/${igUserId}/media`,
                  reelsBody,
                ),
              });
              if (retryData.error) throw new Error(metaFailureSummary(retryData.error, accessToken));
              // A reply with neither an error nor an id is an error too: polling
              // "undefined" would invent a container Meta never created.
              const replacementId = graphId(retryData, "Instagram coverless reel container");
              // Clear before polling so a ContainerStillProcessing deferral on the
              // replacement records carried_cover = false.
              currentCarriedCover = false;
              return replacementId;
            },
            poll: (id) => pollBusinessLoginContainerStatus(id, accessToken, {
              deferKind: "ig_business_reel",
              deadlineMs: deferrableDeadline(timing.deadlineMs, workerBudgetStartMs),
            }, 30, 2000, observeReply),
          });
          if (!recovered) throw waitError;
          containerId = recovered.containerId;
          reelStatus = recovered.status;
          warnings.push("The Reel cover image was refused by Instagram, so the Reel was published without it.");
        }
        const fallbackUrl = username ? `https://www.instagram.com/${username}/` : `https://instagram.com`;
        const subtype = wantReel ? "reel" : "feed";
        if (reelStatus === "PUBLISHED") {
          // Only a resumed run sees this: an earlier run's publish went unanswered, or its worker
          // stopped, after Instagram published. Find the media so its follow-up steps still run.
          const firstDeferredAt = Date.parse(timing.resume?.deferral.first_deferred_at ?? "");
          const media = await findPublishedMedia(
            `https://graph.instagram.com/v22.0/${igUserId}/media`,
            accessToken,
            igCaption,
            (Number.isFinite(firstDeferredAt) ? firstDeferredAt : Date.now()) - PUBLISHED_LOOKBACK_MS,
          );
          if (media) {
            const url = media.permalink ?? fallbackUrl;
            await settleAndEnrichSuccess({
              subtype,
              mediaId: media.id,
              url,
              extraData: { shared_to_feed: shareToFeed },
            });
          } else {
            const note = "Instagram had already published this reel, but it could not be identified, so its first comment and comment setting were not applied.";
            const alreadyTerminal = await settleAndEnrichSuccess({
              subtype,
              url: fallbackUrl,
              extraData: { warnings: [note] },
              skipEnrich: true,
            });
            if (!alreadyTerminal) warnings.push(note);
          }
        } else {
          const publishData = await publishBusinessLoginMedia(
            igUserId,
            containerId,
            accessToken,
            "ig_business_reel",
            observeReply,
            workerPublishDeadline(workerBudgetStartMs),
          );
          const blDebug = await finalizeBLLocationDebug(publishData.id);
          await settleAndEnrichSuccess({
            subtype,
            mediaId: publishData.id,
            url: fallbackUrl,
            extraData: {
              shared_to_feed: shareToFeed,
              ...(blDebug ? { location_debug: blDebug } : {}),
            },
            enrichWhenNullOnFirstRun: !timing.resume,
          });
        }
      }
    } catch (e) {
      // Not a failure: the main loop records the container for the reconciler to finish.
      if (e instanceof ContainerStillProcessing) {
        if (e.carriedCover === undefined) e.carriedCover = currentCarriedCover;
        if (unrecordedStory && !e.unrecordedStory) e.unrecordedStory = unrecordedStory;
        throw e;
      }
      // Resumed failures propagate to handleProcessPostRequest so Story recovery,
      // saved terminal_error_message precedence, and 503 settle-failure handling apply.
      if (timing.resume) {
        throw formatResumedReelTerminalFailure(e, currentCarriedCover);
      }
      const msg = e instanceof Error ? e.message : String(e);
      const subtype = wantReel ? "reel" : "feed";
      await recordFailedIGRow(subtype, msg);
    }
  }

  // ─── 3. FEED IMAGE / CAROUSEL ──────────────────────────────────────────────
  if (!unconfirmedTerminalResponse && !live && !feedDone && mediaType === "IMAGE" && wantFeed) {
    try {
      if (mediaUrls.length === 1) {
        const imageBody: Record<string, unknown> = {
          image_url: optimizedMediaUrls[0],
          caption: igCaption,
          access_token: accessToken,
        };
        if (collaborator) {
          const cleanCollaborator = collaborator.replace("@", "").trim();
          if (cleanCollaborator) imageBody.collaborators = [cleanCollaborator];
        }
        if (await checkBLLocationEligibility()) imageBody.location_id = instagramLocationId;
        if (igAltText) imageBody.alt_text = igAltText;

        let createData = await blMediaCreateWithLocationRetry(
          `https://graph.instagram.com/v22.0/${igUserId}/media`,
          imageBody,
        );

        if (shouldRetryWithoutCollaborator(createData, imageBody, createDeadlineMs)) {
          const skipped = (imageBody.collaborators as string[])[0];
          delete imageBody.collaborators;
          warnings.push(`Collaborator @${skipped} skipped.`);
          createData = await blMediaCreateWithLocationRetry(
            `https://graph.instagram.com/v22.0/${igUserId}/media`,
            imageBody,
          );
        }

        if (createData.error) {
          const msg = metaFailureSummary(createData.error, accessToken);
          await recordFailedIGRow("feed", msg);
        } else {
          const containerId = graphId(createData, "Instagram feed container");
          await pollBusinessLoginContainerStatus(containerId, accessToken, { deadlineMs: timing.deadlineMs }, 30, 2000, observeReply);
          const publishData = await publishBusinessLoginMedia(
            igUserId,
            containerId,
            accessToken,
            undefined,
            observeReply,
            workerPublishDeadline(workerBudgetStartMs),
          );
          const fallbackUrl = username ? `https://www.instagram.com/${username}/` : `https://instagram.com`;
          const blDebug = await finalizeBLLocationDebug(publishData.id);
          await settleAndEnrichSuccess({
            subtype: "feed",
            mediaId: publishData.id,
            url: fallbackUrl,
            extraData: blDebug ? { location_debug: blDebug } : undefined,
            enrichWhenNullOnFirstRun: true,
          });
        }
      } else {
        // Carousel
        // A resumed run already has the carousel container; creating another would publish twice.
        let carouselId: string;
        if (timing.resume) {
          carouselId = timing.resume.deferral.container_id;
        } else {
          const childEndpoint = `https://graph.instagram.com/v22.0/${igUserId}/media`;
          const containerIds = await createCarouselChildren(
            optimizedMediaUrls.slice(0, 10),
            (url) => ({ image_url: url, is_carousel_item: true, access_token: accessToken, ...(igAltText ? { alt_text: igAltText } : {}) }),
            async (childBody) => {
              // Bounded like every other Meta call: ten parallel creates cannot hang the worker.
              const response = await fetchWithTimeout(childEndpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(childBody) }, 20000);
              const reply = await response.json();
              // The child is a native publish request of this account: its reply is watched too.
              await observeReply?.(response.status, reply);
              // The child fails with Meta's own text, which can echo the credential.
              return safeMetaReply(reply, accessToken);
            },
          );
          // The children share the carousel's deferrable budget so the publish still fits the worker.
          const children = await waitForCarouselChildren(
            "instagram",
            containerIds,
            (id) => `https://graph.instagram.com/v22.0/${id}?fields=${CONTAINER_STATUS_FIELDS.instagram}&access_token=${accessToken}`,
            { deadlineMs: deferrableDeadline(timing.deadlineMs, workerBudgetStartMs), maxAttempts: 30, intervalMs: 2000, observeReply, formatProviderMessage: (message) => safeNativeMetaMessage(message, accessToken) },
          );
          // Instagram refuses a carousel missing a child, so one failed child fails the carousel.
          if (children.dropped.length > 0) throw new Error(containerFailureMessage("instagram", children.dropped[0].reason));

          const carouselBody: Record<string, unknown> = {
            media_type: "CAROUSEL",
            children: children.finished.join(","),
            caption: igCaption,
            access_token: accessToken,
          };
          if (collaborator) {
            const cleanCollaborator = collaborator.replace("@", "").trim();
            if (cleanCollaborator) carouselBody.collaborators = [cleanCollaborator];
          }
          if (await checkBLLocationEligibility()) carouselBody.location_id = instagramLocationId;

          let carouselData = await blMediaCreateWithLocationRetry(
            `https://graph.instagram.com/v22.0/${igUserId}/media`,
            carouselBody,
          );

          if (shouldRetryWithoutCollaborator(carouselData, carouselBody, createDeadlineMs)) {
            const skipped = (carouselBody.collaborators as string[])[0];
            delete carouselBody.collaborators;
            warnings.push(`Collaborator @${skipped} skipped.`);
            carouselData = await blMediaCreateWithLocationRetry(
              `https://graph.instagram.com/v22.0/${igUserId}/media`,
              carouselBody,
            );
          }

          if (carouselData.error) throw new Error(metaFailureSummary(carouselData.error, accessToken));
          carouselId = graphId(carouselData, "Instagram carousel container");
        }

        // The carousel can be finished later like a reel: the reconciler resumes a still-processing one.
        const carouselStatus = await pollBusinessLoginContainerStatus(carouselId, accessToken, {
          deferKind: "ig_carousel",
          deadlineMs: deferrableDeadline(timing.deadlineMs, workerBudgetStartMs),
        }, 30, 2000, observeReply);
        const fallbackUrl = `https://instagram.com`;
        if (carouselStatus === "PUBLISHED") {
          // Only a resumed run sees this: an earlier run's publish went unanswered, or its worker
          // stopped, after Instagram published. Find the media so its follow-up steps still run.
          const firstDeferredAt = Date.parse(timing.resume?.deferral.first_deferred_at ?? "");
          const media = await findPublishedMedia(
            `https://graph.instagram.com/v22.0/${igUserId}/media`,
            accessToken,
            igCaption,
            (Number.isFinite(firstDeferredAt) ? firstDeferredAt : Date.now()) - PUBLISHED_LOOKBACK_MS,
          );
          if (media) {
            const url = media.permalink ?? fallbackUrl;
            await settleAndEnrichSuccess({
              subtype: "feed",
              mediaId: media.id,
              url,
            });
          } else {
            const note = "Instagram had already published this carousel, but it could not be identified, so its first comment and comment setting were not applied.";
            const alreadyTerminal = await settleAndEnrichSuccess({
              subtype: "feed",
              url: fallbackUrl,
              extraData: { warnings: [note] },
              skipEnrich: true,
            });
            if (!alreadyTerminal) warnings.push(note);
          }
        } else {
          const publishData = await publishBusinessLoginMedia(
            igUserId,
            carouselId,
            accessToken,
            "ig_carousel",
            observeReply,
            workerPublishDeadline(workerBudgetStartMs),
          );
          const blDebug = await finalizeBLLocationDebug(publishData.id);
          await settleAndEnrichSuccess({
            subtype: "feed",
            mediaId: publishData.id,
            url: fallbackUrl,
            extraData: blDebug ? { location_debug: blDebug } : undefined,
            enrichWhenNullOnFirstRun: !timing.resume,
          });
        }
      }
    } catch (e) {
      // Not a failure: the main loop records the container for the reconciler to finish.
      if (e instanceof ContainerStillProcessing) {
        if (unrecordedStory && !e.unrecordedStory) e.unrecordedStory = unrecordedStory;
        throw e;
      }
      // Resumed Carousel failures propagate to handleProcessPostRequest without forcing
      // carried_cover semantics (absent carried_cover compatibility per ARCHITECTURE.md §42 item 7).
      if (timing.resume) {
        throw e;
      }
      const msg = e instanceof Error ? e.message : String(e);
      await recordFailedIGRow("feed", msg);
    }
  }

  // ─── Aggregate ─────────────────────────────────────────────────────────────
  // The feed post or reel an earlier run recorded still counts as this account's success, whatever
  // this retry's story did (its row already says so; nothing new is written).
  if (feedDone) subResults.push({ subtype: "feed", status: "success" });
  if (subResults.length === 0 && !unconfirmedTerminalResponse) {
    throw new Error("Instagram: no post type matched (selected: " + JSON.stringify(blPostTypes) + ")");
  }

  const anySuccess = subResults.find(r => r.status === "success");
  if (!anySuccess && !resolvedAlreadyTerminal) {
    // All sub-posts failed — throw so the outer loop also marks the post failed,
    // but the rows are already in DB from insertIGRow above.
    const err = subResults.map(r => `${r.subtype}: ${r.error}`).join("; ");
    const error: Error & { selfWroteRows?: boolean } = new Error(err);
    error.selfWroteRows = true;
    throw error;
  }

  // attach warnings for the outer loop's logging only (they're already saved per-row)
  return {
    selfWroteRows: true,
    subResults,
    ...(unconfirmedTerminalResponse ? { unconfirmedTerminalResponse } : {}),
    ...(anySuccess?.id ? { id: anySuccess.id } : {}),
    ...(anySuccess?.url ? { url: anySuccess.url } : {}),
    ...(warnings.length > 0 ? ({ warnings } as Record<string, unknown>) : {}),
  };
}

// ┌─────────────────────────────────────────────────────────────────────────┐
// │ 5.4 LINKEDIN                                                            │
// └─────────────────────────────────────────────────────────────────────────┘

/**
 * Post to LinkedIn (text posts, images, articles)
 */
export async function postToLinkedIn(
  account: SocialAccount,
  post: PostData,
  mediaUrls: string[]
): Promise<PlatformPostResult> {
  const accessToken = account.access_token;
  const personUrn = `urn:li:person:${account.platform_user_id}`;
  const metadata = post.metadata;
  // The copy LinkedIn publishes: the creator's own copy for LinkedIn, then the
  // LinkedIn description, then the master copy of the post.
  const linkedinCaption = resolvePlatformCaption("linkedin", post.caption, metadata);
  const visibility = metadata?.linkedin_visibility || "public";
  const articleLink = metadata?.linkedin_article_link;

  // Build the list of destinations to publish to. Accept the new multi-select
  // field; fall back to legacy single linkedin_page_id; default to personal.
  const selectedDestinations = selectedLinkedInDestinationIds(
    metadata?.linkedin_destinations,
    account.id,
  );
  const rawDestinations = selectedDestinations.length > 0
    ? selectedDestinations
    : Array.isArray(metadata?.linkedin_destination_ids)
    ? (metadata!.linkedin_destination_ids as string[])
    : metadata?.linkedin_page_id
    ? ["personal", metadata.linkedin_page_id]
    : ["personal"];
  const destinationIds = Array.from(new Set(rawDestinations)).filter(Boolean);
  if (destinationIds.length === 0) destinationIds.push("personal");

  console.log(
    `LinkedIn post - destinations: ${destinationIds.join(",")}, visibility: ${visibility}, hasMedia: ${mediaUrls.length > 0}`
  );

  const resolveActorUrn = (id: string) =>
    id === "personal" ? personUrn : `urn:li:organization:${id}`;

  /**
   * Publish to a single LinkedIn actor (personal URN or organization URN).
   * Asset registration must happen per actor — LinkedIn rejects an asset
   * URN whose `owner` does not match the post `author`.
   */
  const publishToActor = async (actorUrn: string) => {
    const isOrg = actorUrn.startsWith("urn:li:organization:");

    const shareContent: Record<string, unknown> = {
      author: actorUrn,
      lifecycleState: "PUBLISHED",
      visibility: {
        // Organization pages cannot use CONNECTIONS visibility.
        "com.linkedin.ugc.MemberNetworkVisibility":
          !isOrg && visibility === "connections" ? "CONNECTIONS" : "PUBLIC",
      },
      specificContent: {
        "com.linkedin.ugc.ShareContent": {
          shareCommentary: { text: linkedinCaption },
          shareMediaCategory: "NONE",
        },
      },
    };

    if (articleLink) {
      (shareContent.specificContent as Record<string, unknown>)["com.linkedin.ugc.ShareContent"] = {
        shareCommentary: { text: linkedinCaption },
        shareMediaCategory: "ARTICLE",
        media: [{ status: "READY", originalUrl: articleLink }],
      };
    }

    if (mediaUrls.length > 0 && !articleLink) {
      const isImage = isImageUrl(mediaUrls[0]);
      if (isImage) {
        const registerResponse = await fetch(
          "https://api.linkedin.com/v2/assets?action=registerUpload",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              registerUploadRequest: {
                recipes: ["urn:li:digitalmediaRecipe:feedshare-image"],
                owner: actorUrn,
                serviceRelationships: [
                  { relationshipType: "OWNER", identifier: "urn:li:userGeneratedContent" },
                ],
              },
            }),
          }
        );

        if (!registerResponse.ok) {
          const errorData = await registerResponse.json().catch(() => ({}));
          console.error("LinkedIn register error:", errorData);
          throw new Error(
            `LinkedIn image registration failed: ${errorData?.message || registerResponse.statusText}`
          );
        }

        const registerData = await registerResponse.json();
        const uploadUrl =
          registerData?.value?.uploadMechanism?.[
            "com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest"
          ]?.uploadUrl;
        const asset = registerData?.value?.asset;
        if (!uploadUrl || !asset) throw new Error("LinkedIn did not return upload URL");

        const { blob, mimeType } = await downloadMediaAsBlob(mediaUrls[0]);
        const uploadResponse = await fetch(uploadUrl, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": mimeType,
          },
          body: blob,
        });
        if (!uploadResponse.ok) {
          throw new Error(`LinkedIn image upload failed: ${uploadResponse.statusText}`);
        }

        (shareContent.specificContent as Record<string, unknown>)["com.linkedin.ugc.ShareContent"] = {
          shareCommentary: { text: linkedinCaption },
          shareMediaCategory: "IMAGE",
          media: [{ status: "READY", media: asset }],
        };
      }
    }

    const postResponse = await fetch("https://api.linkedin.com/v2/ugcPosts", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "X-Restli-Protocol-Version": "2.0.0",
      },
      body: JSON.stringify(shareContent),
    });

    if (!postResponse.ok) {
      const errorData = await postResponse.json().catch(() => ({}));
      console.error(`LinkedIn post error for ${actorUrn}:`, errorData);
      if (postResponse.status === 401) {
        throw new Error("LinkedIn authentication expired. Please reconnect your LinkedIn account.");
      }
      if (postResponse.status === 403) {
        throw new Error(
          `LinkedIn permission denied for ${actorUrn}. Make sure your app has w_member_social${isOrg ? " and w_organization_social" : ""} scope.`
        );
      }
      throw new Error(`LinkedIn API error: ${errorData?.message || postResponse.statusText}`);
    }

    const postData = await postResponse.json();
    const postId = postData.id as string;
    return { postId, url: `https://www.linkedin.com/feed/update/${postId}` };
  };

  // Fan out across selected destinations. Per-actor errors are captured;
  // overall result succeeds if at least one destination publishes.
  const results: Array<{
    destination_id: string;
    urn: string;
    post_id?: string;
    url?: string;
    status: "success" | "failed";
    error?: string;
  }> = [];

  for (const destId of destinationIds) {
    const urn = resolveActorUrn(destId);
    try {
      const r = await publishToActor(urn);
      results.push({ destination_id: destId, urn, post_id: r.postId, url: r.url, status: "success" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ destination_id: destId, urn, status: "failed", error: msg });
    }
  }

  const successes = results.filter((r) => r.status === "success");
  if (successes.length === 0) {
    const errors = results.map((r) => `${r.destination_id}: ${r.error}`).join("; ");
    throw new Error(`All LinkedIn destinations failed — ${errors}`);
  }

  const primary = successes[0];
  return {
    id: primary.post_id!,
    url: primary.url!,
    response_data: { destinations: results },
  } as PlatformPostResult;
}

// ┌─────────────────────────────────────────────────────────────────────────┐
// │ 5.5 PINTEREST                                                           │
// └─────────────────────────────────────────────────────────────────────────┘

/**
 * Upload video to Pinterest and get media_id
 * Pinterest video upload is a 3-step process:
 * 1. Register media upload intent
 * 2. Upload video to S3
 * 3. Poll for processing completion
 */
async function uploadPinterestVideo(
  accessToken: string,
  videoUrl: string
): Promise<string> {
  console.log("Pinterest: Starting video upload process...");

  // Step 1: Register media upload intent
  const mediaIntentResponse = await fetch(
    "https://api.pinterest.com/v5/media",
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        media_type: "video",
      }),
    }
  );

  const mediaIntentData = await mediaIntentResponse.json();
  console.log("Pinterest media intent response:", mediaIntentResponse.status, JSON.stringify(mediaIntentData).slice(0, 300));

  if (!mediaIntentResponse.ok || !mediaIntentData.media_id) {
    throw new Error(`Pinterest video intent failed: ${mediaIntentData.message || "Unknown error"}`);
  }

  const { media_id, upload_url, upload_parameters } = mediaIntentData;
  console.log(`Pinterest: Got media_id ${media_id}, uploading to S3...`);

  // Step 2: Download video and upload to Pinterest's S3
  const videoResponse = await fetch(videoUrl);
  if (!videoResponse.ok) {
    throw new Error(`Failed to fetch video from URL: ${videoResponse.status}`);
  }

  const videoBuffer = await videoResponse.arrayBuffer();
  console.log(`Pinterest: Downloaded video, size: ${videoBuffer.byteLength} bytes`);

  // Build multipart form data with upload_parameters
  const formData = new FormData();

  // Add all upload parameters from Pinterest
  if (upload_parameters) {
    for (const [key, value] of Object.entries(upload_parameters)) {
      formData.append(key, String(value));
    }
  }

  // Add the file last (important for S3)
  const videoBlob = new Blob([videoBuffer], { type: "video/mp4" });
  formData.append("file", videoBlob, "video.mp4");

  const uploadResponse = await fetch(upload_url, {
    method: "POST",
    body: formData,
  });

  console.log("Pinterest S3 upload response:", uploadResponse.status);

  // S3 returns 204 No Content on success
  if (uploadResponse.status !== 204 && !uploadResponse.ok) {
    const uploadError = await uploadResponse.text();
    throw new Error(`Pinterest video upload to S3 failed: ${uploadResponse.status} - ${uploadError}`);
  }

  console.log("Pinterest: Video uploaded to S3, polling for processing...");

  // Step 3: Poll for video processing completion
  const maxAttempts = 60; // 5 minutes with 5-second intervals
  const pollInterval = 5000;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await new Promise(resolve => setTimeout(resolve, pollInterval));

    const statusResponse = await fetch(
      `https://api.pinterest.com/v5/media/${media_id}`,
      {
        headers: {
          "Authorization": `Bearer ${accessToken}`,
        },
      }
    );

    const statusData = await statusResponse.json();
    console.log(`Pinterest: Video status check ${attempt + 1}/${maxAttempts}:`, statusData.status);

    if (statusData.status === "succeeded") {
      console.log("Pinterest: Video processing complete!");
      return media_id;
    }

    if (statusData.status === "failed") {
      throw new Error(`Pinterest video processing failed: ${statusData.failure_code || "Unknown error"}`);
    }

    // Continue polling for "registered" or "processing" status
  }

  throw new Error("Pinterest video processing timed out after 5 minutes");
}

/**
 * Post to Pinterest (creates pins for images or videos)
 */
export async function postToPinterest(
  account: SocialAccount,
  post: PostData,
  mediaUrls: string[],
  supabase: SupabaseClient,
  processingStartedAt?: string | null,
): Promise<PlatformPostResult> {
  const accessToken = account.access_token;

  if (mediaUrls.length === 0) {
    throw new Error("Pinterest requires at least one image or video");
  }

  // Get Pinterest settings from metadata
  const metadata = post.metadata;
  // The copy Pinterest publishes: the creator's own copy for Pinterest, or the
  // master copy of the post. The Pin Title stays its own field.
  const pinCaption = resolvePlatformCaption("pinterest", post.caption, metadata);

  // Nested Pinterest metadata (used by our API): metadata.pinterest.{ boardId, title, link }
  const pinterestMetaUnknown = (metadata as unknown as { pinterest?: unknown } | null | undefined)?.pinterest;
  const pinterestMeta =
    pinterestMetaUnknown && typeof pinterestMetaUnknown === "object"
      ? (pinterestMetaUnknown as Record<string, unknown>)
      : undefined;
  const nestedBoardId =
    typeof pinterestMeta?.boardId === "string"
      ? (pinterestMeta.boardId as string)
      : typeof pinterestMeta?.board_id === "string"
        ? (pinterestMeta.board_id as string)
        : undefined;
  const nestedTitle = typeof pinterestMeta?.title === "string" ? (pinterestMeta.title as string) : undefined;
  const nestedLink = typeof pinterestMeta?.link === "string" ? (pinterestMeta.link as string) : undefined;

  // Check if a board ID was specified in the post metadata
  // Support both legacy flat metadata keys and nested metadata.pinterest.* (used by our API)
  // Blank values are treated as omitted consistently with create_post preflight.
  const rawBoardId = nestedBoardId ?? metadata?.pinterest_board_id;
  const specifiedBoardId = typeof rawBoardId === "string" && rawBoardId.trim() !== ""
    ? rawBoardId.trim()
    : undefined;

  // Fetch user's boards (page 1 only when board is omitted; paginated via bookmark cursor for explicit validation)
  const boardItems: Array<{ id: string; name?: string }> = [];
  const boardFetchDeadline = Date.now() + 15_000;
  let bookmark: string | null = null;
  for (let page = 0; page < (specifiedBoardId ? 20 : 1); page++) {
    const remainingMs = boardFetchDeadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error("Pinterest boards request timed out.");
    }
    const boardsUrl = new URL("https://api.pinterest.com/v5/boards");
    boardsUrl.searchParams.set("page_size", "250");
    if (bookmark) boardsUrl.searchParams.set("bookmark", bookmark);

    const boardsResponse = await fetch(boardsUrl.toString(), {
      headers: {
        "Authorization": `Bearer ${accessToken}`,
      },
      signal: AbortSignal.timeout(Math.max(1, remainingMs)),
    });

    const boardsData = await boardsResponse.json();
    console.log("Pinterest boards response:", boardsResponse.status);

    if (!boardsResponse.ok) {
      if (specifiedBoardId && (boardsResponse.status === 404 || boardsResponse.status === 400)) {
        throw new Error(
          `PINTEREST_BOARD_NOT_FOUND: Specified Pinterest board "${specifiedBoardId}" could not be verified.`,
        );
      }
      throw new Error(`Pinterest boards request failed (HTTP ${boardsResponse.status}).`);
    }

    const pageItems = Array.isArray(boardsData?.items) ? boardsData.items : [];
    boardItems.push(...pageItems);
    bookmark = typeof boardsData?.bookmark === "string" && boardsData.bookmark.length > 0
      ? boardsData.bookmark
      : null;
    if (!specifiedBoardId || !bookmark || boardItems.some((b) => b.id === specifiedBoardId)) {
      break;
    }
  }

  // Get list of valid board IDs
  const validBoardIds = boardItems.map((b) => b.id);
  console.log(`Pinterest: Available boards: ${validBoardIds.length}`);

  let boardId: string;

  // Validate the specified board ID BEFORE empty-inventory fallback so deleted boards keep PINTEREST_BOARD_NOT_FOUND
  if (specifiedBoardId) {
    if (!validBoardIds.includes(specifiedBoardId)) {
      throw new Error(
        `PINTEREST_BOARD_NOT_FOUND: Specified Pinterest board "${specifiedBoardId}" was not found on this account.`,
      );
    }
    boardId = specifiedBoardId;
    console.log(`Using selected Pinterest board: ${boardId}`);
  } else {
    if (boardItems.length === 0) {
      throw new Error("PINTEREST_BOARD_NOT_FOUND: No Pinterest boards found. Please create a board first.");
    }
    // Fallback to the first available board only when pinterest_board_id was omitted
    boardId = boardItems[0].id;
    console.log(`Using first available Pinterest board: ${boardId}`);
  }

  // Check if first media is a video
  const firstMediaUrl = mediaUrls[0];
  const isVideo = isVideoUrl(firstMediaUrl);

  console.log(`Pinterest: Media type detected: ${isVideo ? "video" : "image"}`);

  // Resolve the post type for History UI ("video" | "image" | "link" | "multi")
  const hasLink = !!(nestedLink || metadata?.pinterest_link);
  const resolvedPinType: "video" | "image" | "link" | "multi" =
    isVideo ? "video"
    : mediaUrls.length > 1 ? "multi"
    : hasLink ? "link"
    : "image";

  // Stamp pinterest_post_type onto the post's metadata using narrow atomic RPC so /history can render badge
  const stampPinterestType = async () => {
    if (!processingStartedAt) {
      console.warn("Pinterest: processingStartedAt missing, skipping stamp_pinterest_post_type");
      return;
    }
    try {
      const { data, error } = await supabase.rpc("stamp_pinterest_post_type", {
        p_post_id: post.id,
        p_social_account_id: account.id,
        p_expected_processing_started_at: processingStartedAt,
        p_expected_content: threadsImageContentFence(post),
        p_post_type: resolvedPinType,
      });
      if (error) {
        console.warn("Pinterest: stamp_pinterest_post_type RPC error:", error);
      } else if (!data) {
        console.warn("Pinterest: stamp_pinterest_post_type returned false (fence mismatch or post state mismatch)");
      }
    } catch (err) {
      console.warn("Pinterest: failed to stamp pinterest_post_type:", err);
    }
  };

  // Pinterest API doesn't support carousel pins via standard API
  // For videos, only one video pin is supported
  const createdPins: { id: string; url: string }[] = [];
  const errors: string[] = [];

  // If video, handle video upload flow
  if (isVideo) {
    console.log("Pinterest: Processing video pin...");

    try {
      // Upload video and get media_id
      const mediaId = await uploadPinterestVideo(accessToken, firstMediaUrl);

      // Build pin request body for video
      // Pinterest requires a cover image - use key_frame_time to auto-extract from video
      const pinBody: Record<string, unknown> = {
        board_id: boardId,
        media_source: {
          source_type: "video_id",
          media_id: mediaId,
          cover_image_key_frame_time: 1.0, // Use frame at 1 second as cover image
        },
      };

      // Use custom title or fall back to caption
      let baseTitle =
        nestedTitle ||
        metadata?.pinterest_title ||
        pinCaption ||
        "New Video Pin";
      if (baseTitle.length > 100) {
        baseTitle = baseTitle.substring(0, 97).trim() + "...";
      }
      pinBody.title = baseTitle;

      // Use caption as description
      pinBody.description = pinCaption.substring(0, 500);

      // Add destination link if provided
      const destinationLink = nestedLink || metadata?.pinterest_link;
      if (destinationLink) {
        pinBody.link = destinationLink;
      }

      console.log("Pinterest video pin request:", JSON.stringify(pinBody).slice(0, 300));

      // Create the video pin
      const pinResponse = await fetch(
        "https://api.pinterest.com/v5/pins",
        {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(pinBody),
        }
      );

      const pinData = await pinResponse.json();
      console.log("Pinterest create video pin response:", pinResponse.status, JSON.stringify(pinData).slice(0, 200));

      if (!pinResponse.ok || pinData.code) {
        const errorCode = pinData.code || pinResponse.status;
        const errorMessage = pinData.message || "";

        if (errorCode === 403 || errorCode === "403" || errorMessage.toLowerCase().includes("permission") || errorMessage.toLowerCase().includes("scope")) {
          throw new Error("Pinterest permission denied: Your app needs 'pins:write' scope. Please upgrade to Standard Access in the Pinterest Developer Console.");
        }

        if (errorCode === 401 || errorCode === "401" || errorMessage.toLowerCase().includes("unauthorized")) {
          throw new Error("Pinterest authentication failed: Please reconnect your Pinterest account.");
        }

        throw new Error(pinData.message || `Pinterest API error: ${pinData.code}`);
      }

      await stampPinterestType();
      return {
        id: pinData.id,
        url: `https://pinterest.com/pin/${pinData.id}`,
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      console.error("Pinterest video pin failed:", errorMsg);
      throw new Error(`Pinterest video pin failed: ${errorMsg}`);
    }
  }

  // Handle image pins
  console.log(`Pinterest: Creating ${mediaUrls.length} separate pin(s) for ${mediaUrls.length} image(s)`);

  for (let i = 0; i < mediaUrls.length; i++) {
    const imageUrl = mediaUrls[i];

    // Build pin request body with all settings
    const pinBody: Record<string, unknown> = {
      board_id: boardId,
      media_source: {
        source_type: "image_url",
        url: imageUrl,
      },
    };

    // Use custom title or fall back to caption
    const suffix = mediaUrls.length > 1 ? ` (${i + 1}/${mediaUrls.length})` : "";
    const maxTitleLength = 100 - suffix.length;

    let baseTitle = metadata?.pinterest_title || pinCaption || "New Pin";
    if (baseTitle.length > maxTitleLength) {
      baseTitle = baseTitle.substring(0, maxTitleLength - 3).trim() + "...";
    }
    pinBody.title = baseTitle + suffix;

    // Use caption as description
    pinBody.description = pinCaption.substring(0, 500);

    // Add destination link if provided
    if (metadata?.pinterest_link) {
      pinBody.link = metadata.pinterest_link;
    }

    // Add alt text if provided
    if (metadata?.pinterest_alt_text) {
      pinBody.alt_text = metadata.pinterest_alt_text;
    }

    // Add note if provided (private note)
    if (metadata?.pinterest_note) {
      pinBody.note = metadata.pinterest_note;
    }

    console.log(`Pinterest pin ${i + 1}/${mediaUrls.length} request:`, JSON.stringify(pinBody).slice(0, 300));

    try {
      // Create a pin
      const pinResponse = await fetch(
        "https://api.pinterest.com/v5/pins",
        {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(pinBody),
        }
      );

      const pinData = await pinResponse.json();
      console.log(`Pinterest create pin ${i + 1} response:`, pinResponse.status, JSON.stringify(pinData).slice(0, 200));

      if (!pinResponse.ok || pinData.code) {
        const errorCode = pinData.code || pinResponse.status;
        const errorMessage = pinData.message || "";

        if (errorCode === 403 || errorCode === "403" || errorMessage.toLowerCase().includes("permission") || errorMessage.toLowerCase().includes("scope")) {
          throw new Error("Pinterest permission denied: Your app needs 'pins:write' scope. Please upgrade to Standard Access in the Pinterest Developer Console.");
        }

        if (errorCode === 401 || errorCode === "401" || errorMessage.toLowerCase().includes("unauthorized")) {
          throw new Error("Pinterest authentication failed: Please reconnect your Pinterest account.");
        }

        throw new Error(pinData.message || `Pinterest API error: ${pinData.code}`);
      }

      createdPins.push({
        id: pinData.id,
        url: `https://pinterest.com/pin/${pinData.id}`
      });

      // Add a small delay between pin creations to avoid rate limiting
      if (i < mediaUrls.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      errors.push(`Pin ${i + 1}: ${errorMsg}`);
      console.error(`Pinterest pin ${i + 1} failed:`, errorMsg);

      // If first pin fails with auth/permission error, throw immediately
      if (i === 0 && (errorMsg.includes("permission") || errorMsg.includes("authentication"))) {
        throw error;
      }
    }
  }

  // If all pins failed, throw an error
  if (createdPins.length === 0) {
    throw new Error(`All Pinterest pins failed: ${errors.join("; ")}`);
  }

  // If some pins failed, log a warning but return success for the ones that worked
  if (errors.length > 0) {
    console.warn(`Pinterest: ${createdPins.length}/${mediaUrls.length} pins created. Errors: ${errors.join("; ")}`);
  }

  // Return the first pin's info (primary), but include all pin IDs in the response
  await stampPinterestType();
  return {
    id: createdPins.map(p => p.id).join(","),
    url: createdPins.length === 1
      ? createdPins[0].url
      : `https://pinterest.com/pin/${createdPins[0].id}`
  };
}

// ┌─────────────────────────────────────────────────────────────────────────┐
// │ 5.6 REDDIT                                                              │
// └─────────────────────────────────────────────────────────────────────────┘

/**
 * Post to Reddit (self posts, link posts, image posts)
 */
export async function postToReddit(
  account: SocialAccount,
  post: PostData,
  mediaUrls: string[]
): Promise<PlatformPostResult> {
  const accessToken = account.access_token;
  const username = account.platform_username;
  const metadata = post.metadata;
  // The copy Reddit publishes: the creator's own copy for Reddit, or the master
  // copy of the post. The Post Title stays its own field.
  const redditBody = resolvePlatformCaption("reddit", post.caption, metadata);

  console.log(`Reddit: Starting post for user u/${username}...`);

  // Reddit requires a subreddit
  const subreddit = metadata?.reddit_subreddit;
  if (!subreddit) {
    throw new Error("Reddit requires a subreddit to be specified");
  }

  // Reddit requires a title
  const title = metadata?.reddit_title || redditBody.substring(0, 300) || "Untitled";
  if (!title) {
    throw new Error("Reddit requires a title");
  }

  const postType = metadata?.reddit_post_type || "self";
  const apiParams: Record<string, string> = {
    api_type: "json",
    sr: subreddit,
    title: title,
    resubmit: "true",
    sendreplies: String(metadata?.reddit_send_replies !== false),
  };

  if (metadata?.reddit_spoiler) {
    apiParams.spoiler = "true";
  }
  if (metadata?.reddit_nsfw) {
    apiParams.nsfw = "true";
  }
  if (metadata?.reddit_flair) {
    apiParams.flair_text = metadata.reddit_flair;
  }

  // Determine post type
  if (postType === "link") {
    const rawLinkUrl = typeof metadata?.reddit_link_url === "string" ? metadata.reddit_link_url.trim() : "";
    let validLinkUrl: string | null = null;
    if (rawLinkUrl) {
      try {
        const parsed = new URL(rawLinkUrl);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          validLinkUrl = rawLinkUrl;
        }
      } catch {
        validLinkUrl = null;
      }
    }
    if (!validLinkUrl) {
      throw new Error("INVALID_REDDIT_OPTION: Reddit link post requires a valid http or https reddit_link_url.");
    }
    apiParams.kind = "link";
    apiParams.url = validLinkUrl;
  } else if (postType === "image") {
    if (mediaUrls.length === 0) {
      throw new Error("INVALID_REDDIT_OPTION: Reddit image post requires at least one image media URL.");
    }
    apiParams.kind = "link";
    apiParams.url = mediaUrls[0]; // Direct image URL
  } else {
    // Self post (text)
    apiParams.kind = "self";
    apiParams.text = redditBody;
  }

  console.log(`Reddit: Creating ${apiParams.kind} post in r/${subreddit}...`);

  const response = await fetch("https://oauth.reddit.com/api/submit", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "Postora/1.0",
    },
    body: new URLSearchParams(apiParams),
  });

  const data = await response.json();

  console.log("Reddit: Submit response:", JSON.stringify(data).slice(0, 300));

  if (data.json?.errors && data.json.errors.length > 0) {
    const errorMessages = data.json.errors.map((e: string[]) => e.join(": ")).join("; ");
    throw new Error(`Reddit API error: ${errorMessages}`);
  }

  if (!data.json?.data?.url) {
    throw new Error("Reddit API did not return a post URL");
  }

  const postUrl = data.json.data.url;
  const postId = data.json.data.name || data.json.data.id;

  console.log(`Reddit: Post created successfully! URL: ${postUrl}`);

  return {
    id: postId,
    url: postUrl,
  };
}

// ┌─────────────────────────────────────────────────────────────────────────┐
// │ 5.7 THREADS                                                             │
// └─────────────────────────────────────────────────────────────────────────┘

/**
 * Post to Threads (Meta's Twitter alternative).
 *
 * Exported for the publisher's own suite: the Threads container is built from
 * the Threads settings alone, so the suite can prove that nothing from another
 * platform (the Instagram Reel's cover, for one) reaches it.
 */
export async function postToThreads(
  account: SocialAccount,
  post: PostData,
  mediaUrls: string[],
  timing: PublishTiming = NO_DEFERRAL,
  imageCheckpoint?: ThreadsImageCheckpoint,
  attemptStartedAt?: string | null,
): Promise<PlatformPostResult> {
  if (timing.resume?.deferral.media_type === "IMAGE" && timing.resume.accountUpdatedAt &&
    (account as SocialAccount & { updated_at?: string | null }).updated_at !== timing.resume.accountUpdatedAt) {
    throw new ThreadsCheckpointUnavailable("Threads image account credentials changed; pending state retained");
  }
  const accessToken = account.access_token;
  const userId = account.platform_user_id;
  const username = account.platform_username;
  const metadata = post.metadata;

  console.log(`Threads: Starting post for user ${username}...`);

  // Threads API uses a two-step process: create container, then publish
  const containerEndpoint = `https://graph.threads.net/v1.0/${userId}/threads`;
  const publishEndpoint = `https://graph.threads.net/v1.0/${userId}/threads_publish`;

  // Truncate caption for Threads (500 char limit)
  const THREADS_CHAR_LIMIT = 500;
  const threadsWarnings: string[] = [];

  // ── Location Debug Mode (Threads) ──────────────────────────────────────
  const LOCATION_DEBUG_MODE =
    Deno.env.get("LOCATION_DEBUG_MODE") === "true" ||
    (metadata as Record<string, unknown> | undefined)?.location_debug === true ||
    !!(metadata?.threads_location_id ||
      (metadata as Record<string, unknown> | undefined)?.threads_location_skipped_reason ||
      metadata?.instagram_location_id);
  const tLocationDebug: Record<string, unknown> = {
    platform: "threads",
    selected_location_id: metadata?.threads_location_id ?? null,
    selected_location_object: (metadata as Record<string, unknown> | undefined)?.threads_location_object ?? null,
    skipped_reason: (metadata as Record<string, unknown> | undefined)?.threads_location_skipped_reason ?? null,
    capability_can_use_location_tagging: null as boolean | null,
    native_ok: false,
    container_endpoint: "/v1.0/{threads_user_id}/threads",
    container_params_had_location_id: false,
    container_location_id_sent: null as string | null,
    create_container_success: null as boolean | null,
    create_container_error: null as ReturnType<typeof redactMetaError>,
    publish_success: null as boolean | null,
    publish_error: null as ReturnType<typeof redactMetaError>,
    post_publish_verify_attempted: false,
    post_publish_verify_result: null as string | null,
    post_publish_verify_error: null as string | null,
    post_publish_location_field: null as unknown,
    final_reason_location_not_visible: null as string | null,
  };

  // ── Topic Tag debug (Threads-only, sent as `topic_tag` to Meta) ────────
  const rawTopicTagInput = (
    (metadata as Record<string, unknown> | undefined)?.threads_topic_tag as
      | string
      | null
      | undefined
  )?.toString().trim() || "";
  let cleanedTopicTag: string | null = null;
  if (rawTopicTagInput) {
    const cleaned = rawTopicTagInput.replace(/[.&]/g, "").slice(0, 50).trim();
    if (cleaned.length >= 1) cleanedTopicTag = cleaned;
  }
  const tTopicTagDebug: Record<string, unknown> = {
    raw: rawTopicTagInput || null,
    cleaned: cleanedTopicTag,
    sent: false,
    accepted: false,
    returned_by_meta: null as string | null,
  };
  // The copy Threads publishes: the creator's own copy for Threads, or the
  // master copy of the post.
  let threadsText = resolvePlatformCaption("threads", post.caption, metadata);
  if (threadsText.length > THREADS_CHAR_LIMIT) {
    const originalLength = threadsText.length;
    const truncated = threadsText.substring(0, THREADS_CHAR_LIMIT - 1);
    const lastSpace = truncated.lastIndexOf(" ");
    threadsText = (lastSpace > 0 ? truncated.substring(0, lastSpace) : truncated) + "…";
    console.log(`Threads: Caption truncated from ${originalLength} to ${threadsText.length} chars`);
    threadsWarnings.push(`Caption exceeded Threads' 500 character limit (${originalLength} chars) and was auto-truncated.`);
  }

  // Build container params
  const containerParams: Record<string, string> = {
    access_token: accessToken,
    text: threadsText,
  };

  // Add reply control if specified
  if (metadata?.threads_reply_control && metadata.threads_reply_control !== "everyone") {
    const replyControlMap: Record<string, string> = {
      followers: "followers_only",
      following: "accounts_you_follow",
      mentioned: "mentioned_only",
    };
    const mapped = replyControlMap[metadata.threads_reply_control];
    if (mapped) containerParams.reply_control = mapped;
  }

  // ── Topic tag ───────────────────────────────────────────────────────────
  // Meta Threads API: optional `topic_tag` (1–50 chars, no "." or "&").
  // We sanitize again server-side, then attach. Never fail the whole post.
  if (cleanedTopicTag) {
    containerParams.topic_tag = cleanedTopicTag;
    tTopicTagDebug.sent = true;
    console.log(`Threads: Adding topic_tag="${cleanedTopicTag}" (raw="${rawTopicTagInput}")`);
  } else if (rawTopicTagInput) {
    threadsWarnings.push(
      "Topic tag was empty after removing disallowed characters and was not sent."
    );
  }

  // Read capability flags from account metadata (written by threads-oauth probe)
  const caps = (account.account_metadata as any)?.capabilities || {};
  let canCrossShareToIg: boolean | null =
    typeof caps.canCrossShareToIg === "boolean" ? caps.canCrossShareToIg : null;
  // Fallback: if capability is still null, check the granted_scopes array directly
  if (canCrossShareToIg === null) {
    const grantedScopes: string[] = (account.account_metadata as any)?.granted_scopes || [];
    if (grantedScopes.includes("threads_share_to_instagram")) {
      canCrossShareToIg = true;
      console.log("Threads: canCrossShareToIg resolved to true via granted_scopes fallback");
    }
  }
  const canUseLocationTagging: boolean | null =
    typeof caps.canUseLocationTagging === "boolean" ? caps.canUseLocationTagging : null;
  tLocationDebug.capability_can_use_location_tagging = canUseLocationTagging;

  // Determine media composition for cross-share guard
  const hasAnyVideo = mediaUrls.some((u) => isVideoUrl(u));
  const isPureTextOrImage = !hasAnyVideo; // text-only or image(s)

  // ── Location tagging pre-flight guard ─────────────────────────────────
  const rawLocId: string | undefined = metadata?.threads_location_id || undefined;
  const preSkippedReason = metadata?.threads_location_skipped_reason;
  if (rawLocId && rawLocId.startsWith("osm_")) {
    threadsWarnings.push(
      "Location skipped — selected place was a reference (OpenStreetMap), not a Threads-tagable location."
    );
    console.log(`Threads: Skipping location: osm_reference (${rawLocId})`);
    logLocationEvent({
      userId: post.user_id,
      errorCode: "threads_location_skipped",
      level: "info",
      message: "Threads location skipped — OSM reference",
      details: {
        platform: "threads",
        social_account_id: account.id,
        post_id: post.id,
        location_id: rawLocId,
        reason: "osm_reference",
      },
    });
  } else if (preSkippedReason === "osm_reference") {
    threadsWarnings.push(
      "Location skipped — selected place was a reference (OpenStreetMap), not a Threads-tagable location."
    );
    console.log("Threads: Skipping location: osm_reference (pre-stripped by client)");
    logLocationEvent({
      userId: post.user_id,
      errorCode: "threads_location_skipped",
      level: "info",
      message: "Threads location skipped — OSM reference (pre-stripped)",
      details: {
        platform: "threads",
        social_account_id: account.id,
        post_id: post.id,
        reason: "osm_reference_pre_stripped",
      },
    });
  } else if (preSkippedReason === "non_native_source" || preSkippedReason === "not_taggable" || preSkippedReason === "unverified_source") {
    threadsWarnings.push(
      "Threads location skipped — only native Threads location results can be tagged. Reference / Facebook places aren't accepted by Threads."
    );
    console.log(`Threads: Skipping location: ${preSkippedReason} (${rawLocId})`);
    logLocationEvent({
      userId: post.user_id,
      errorCode: "threads_location_skipped",
      level: "info",
      message: `Threads location skipped — ${preSkippedReason}`,
      details: {
        platform: "threads",
        social_account_id: account.id,
        post_id: post.id,
        location_id: rawLocId || null,
        reason: preSkippedReason,
      },
    });
  } else if (rawLocId) {
    // Only attach when metadata explicitly confirms a native Threads-source object.
    const obj: any = (metadata as any)?.threads_location_object;
    const isNativeTaggable = obj && obj.id === rawLocId && obj.source === "threads" && obj.taggable_on_threads === true;
    if (isNativeTaggable) {
      containerParams.location_id = rawLocId;
      tLocationDebug.native_ok = true;
      tLocationDebug.container_params_had_location_id = true;
      tLocationDebug.container_location_id_sent = rawLocId;
      console.log(`Threads: Adding native location_id: ${rawLocId} (canUseLocationTagging=${canUseLocationTagging})`);
    } else {
      threadsWarnings.push(
        "Threads location skipped — only native Threads location results can be tagged. The selected place could not be verified as a native Threads location."
      );
      console.log(`Threads: Skipping location: unverified (${rawLocId})`);
      logLocationEvent({
        userId: post.user_id,
        errorCode: "threads_location_skipped",
        level: "info",
        message: "Threads location skipped — unverified source",
        details: {
          platform: "threads",
          social_account_id: account.id,
          post_id: post.id,
          location_id: rawLocId,
          location_source: obj?.source || null,
          reason: "unverified_source_runtime",
        },
      });
    }
  }

  // ── Cross-share to Instagram Story pre-flight guard ───────────────────
  // Meta's `crossreshare_to_ig` requires renderable media (Stories cannot be
  // text-only). Sending it on a TEXT thread or with no media triggers
  // Graph error code=33 ("This object does not exist or does not support
  // this action"). Videos are also currently blocked by our integration.
  const wantsCrossShare = !!metadata?.threads_cross_share_to_ig;
  let crossShareApplied = false;
  let crossShareCapabilityAtPublish: boolean | null = null;
  let crossShareIgStatus: string | undefined;
  if (wantsCrossShare) {
    crossShareCapabilityAtPublish = canCrossShareToIg;
    if (canCrossShareToIg === false) {
      threadsWarnings.push(
        "Skipped Share to Instagram — token doesn't include threads_share_to_instagram. Reconnect Threads."
      );
      console.log("Threads: Skipping cross-share — capability=false (stale token)");
    } else if (mediaUrls.length === 0) {
      threadsWarnings.push(
        "Share to Instagram requires an image. Text-only Threads posts cannot be cross-shared to an Instagram Story."
      );
      console.log("Threads: Skipping cross-share — text-only post (no media)");
    } else if (hasAnyVideo) {
      threadsWarnings.push(
        "Share to Instagram only supports image posts. Your video was published to Threads only."
      );
      console.log("Threads: Skipping cross-share — video media unsupported");
    } else {
      // Meta's Threads Graph API parameter is `crossreshare_to_ig` (their spelling).
      // The previous name `crosspost_to_instagram` was silently ignored — Thread
      // published, IG Story never created. See docs:
      // https://developers.facebook.com/docs/threads/reference/publishing/
      containerParams.crossreshare_to_ig = "true";
      crossShareApplied = true;
      console.log("Threads: Enabling cross-share to Instagram Story (crossreshare_to_ig=true)");
      if (metadata?.threads_cross_share_to_ig_dark_mode) {
        containerParams.crossreshare_to_ig_dark_mode = "true";
        console.log("Threads: Enabling dark mode for cross-share");
      }
      if (canCrossShareToIg === null) {
        threadsWarnings.push(
          "Cross-sharing to Instagram Story was requested. The threads_share_to_instagram scope could not be verified — if the story doesn't appear, reconnect Threads and ensure your Instagram account is linked in Meta Accounts Center."
        );
      }
    }
  }


  // ── Verbose redacted debug log ────────────────────────────────────────
  const tokenPrefix = (accessToken || "").slice(0, 6);
  const tokenLen = (accessToken || "").length;
  const redactedParams = { ...containerParams, access_token: `[redacted:${tokenLen}c:${tokenPrefix}…]` };
  console.log(
    `Threads: Pre-publish state user=${username} token_len=${tokenLen} prefix=${tokenPrefix}… ` +
    `caps={crossShare:${canCrossShareToIg},location:${canUseLocationTagging}} ` +
    `endpoint=${containerEndpoint} payload=${JSON.stringify(redactedParams).slice(0, 600)}`
  );

  // Handle media
  if (mediaUrls.length > 0 || timing.resume) {
    // Threads has an 8MB per-image hard limit and rejects the whole carousel
    // (error 4279004 "Invalid carousel children") if any single child exceeds
    // it. Cloudinary URLs can be compressed on-the-fly to JPEG q_80 which
    // typically reduces PNGs by ~95% with no visible quality loss.
    const safeMediaUrls = compressMediaUrlsForPlatform(mediaUrls);
    const firstMediaUrl = safeMediaUrls[0];
    const isVideo = firstMediaUrl ? isVideoUrl(firstMediaUrl) : false;

    if (timing.resume && !timing.resume.deferral.carousel_children) {
      containerParams.media_type = timing.resume.deferral.kind === "threads_carousel" ? "CAROUSEL" : threadsMediaType(timing.resume.deferral);
    } else if (mediaUrls.length === 1 && !timing.resume?.deferral.carousel_children) {
      // Single media
      if (isVideo) {
        containerParams.media_type = "VIDEO";
        containerParams.video_url = firstMediaUrl;
      } else {
        containerParams.media_type = "IMAGE";
        containerParams.image_url = firstMediaUrl;
      }
    } else {
      // Carousel - create child containers first
      containerParams.media_type = "CAROUSEL";
      const childIds: string[] = [...(timing.resume?.deferral.carousel_children ?? [])];

      const childReplies = childIds.length ? [] : await Promise.all(safeMediaUrls.slice(0, 10).map(async (mediaUrl) => {
        const isChildVideo = isVideoUrl(mediaUrl);
        const childParams: Record<string, string> = {
          access_token: accessToken,
          is_carousel_item: "true",
        };

        if (isChildVideo) {
          childParams.media_type = "VIDEO";
          childParams.video_url = mediaUrl;
        } else {
          childParams.media_type = "IMAGE";
          childParams.image_url = mediaUrl;
        }

        const childUrl = new URL(containerEndpoint);
        Object.entries(childParams).forEach(([key, value]) => {
          childUrl.searchParams.set(key, value);
        });

        const childResponse = await fetchWithTimeout(childUrl.toString(), { method: "POST" }, 20000);
        const childData = await childResponse.json();

        if (childData.error) {
          console.error(
            "Threads: Child container error:",
            childData.error.message,
            "| media_url:",
            mediaUrl.slice(0, 100),
            "| error_subcode:",
            childData.error.error_subcode
          );
          return null;
        }
        if (!childData.id) throw new Error("Threads returned no child container id");
        return String(childData.id);
      }));
      childIds.push(...childReplies.filter((id): id is string => id !== null));

      // Meta refuses a carousel whose children are still processing: every child is waited for.
      const children = await waitForCarouselChildren(
        "threads",
        childIds,
        (id) => `https://graph.threads.net/v1.0/${id}?fields=${CONTAINER_STATUS_FIELDS.threads}&access_token=${accessToken}`,
        threadsChildWait(timing.deadlineMs, WORKER_STARTED_AT_MS),
      );
      for (const dropped of children.dropped) {
        console.error("Threads: Child container failed:", dropped.reason, "| id:", dropped.id);
      }
      childIds.splice(0, childIds.length, ...children.finished);

      // If no children were created successfully, fail fast with a clear
      // error instead of letting Threads return the generic "Invalid
      // parameter" message.
      if (childIds.length === 0) {
        throw new Error(
          "Threads rejected all carousel child containers. This usually means " +
          "every image exceeded Threads' 8MB per-image limit or used an " +
          "unsupported format. Original media URLs: " +
          safeMediaUrls.slice(0, 3).map((u) => u.slice(0, 80)).join(", ")
        );
      }

      // If some children failed but not all, warn but proceed — Threads
      // will still publish a partial carousel.
      if (childIds.length < safeMediaUrls.length) {
        console.warn(
          `Threads: ${safeMediaUrls.length - childIds.length} carousel child(ren) ` +
          `failed; publishing partial carousel with ${childIds.length} item(s).`
        );
        threadsWarnings.push(
          `${safeMediaUrls.length - childIds.length} of ${safeMediaUrls.length} ` +
          `carousel images were rejected by Threads (likely over 8MB or unsupported ` +
          `format). Published with ${childIds.length} image(s) instead.`
        );
      }

      containerParams.children = childIds.join(",");
    }
  } else {
    containerParams.media_type = "TEXT";
  }

  // Creating the container is skipped on a resumed run, which already has one.
  const createThreadsContainer = async (): Promise<string> => {
    console.log("Threads: Creating container...");

    // Create the container
    const containerUrl = new URL(containerEndpoint);
    Object.entries(containerParams).forEach(([key, value]) => {
      containerUrl.searchParams.set(key, value);
    });

    const containerResponse = await fetchWithTimeout(containerUrl.toString(), { method: "POST" }, 20000);
    const containerData = await containerResponse.json();

    console.log("Threads: Container response:", JSON.stringify(containerData).slice(0, 200));

    if (containerData.error) {
      tLocationDebug.create_container_success = false;
      tLocationDebug.create_container_error = redactMetaError(containerData.error);
      const errMsg = (containerData.error.message || "").toString();
      const errCode = containerData.error.code;
      const errLower = errMsg.toLowerCase();
      const wantedCrossShare = !!metadata?.threads_cross_share_to_ig;

      // If we sent crossreshare_to_ig and Meta rejected the container, retry
      // ONCE without the cross-share flag so the Thread itself still publishes.
      // Common cases:
      //  - code 33 ("does not exist or does not support this action") → no IG
      //    account linked in Meta Accounts Center, or media not Story-eligible.
      //  - code 10 / 200                                              → missing
      //    threads_share_to_instagram scope on the token.
      const crossShareLikelyCulprit =
        crossShareApplied && (
          errCode === 33 || errCode === 10 || errCode === 200 ||
          errLower.includes("crossreshare") ||
          errLower.includes("crosspost") ||
          errLower.includes("instagram") ||
          errLower.includes("ig account") ||
          errLower.includes("linked")
        );

      if (crossShareLikelyCulprit) {
        console.warn(
          `Threads: Container create failed with cross-share enabled [code=${errCode}]: ${errMsg}. Retrying without crossreshare_to_ig…`
        );
        delete containerParams.crossreshare_to_ig;
        delete containerParams.crossreshare_to_ig_dark_mode;
        crossShareApplied = false;
        crossShareIgStatus = "rejected_by_meta";
        threadsWarnings.push(
          `Instagram Story cross-share was rejected by Meta (code ${errCode}). Make sure your Instagram account is linked to this Threads profile in Meta Accounts Center, then reconnect Threads in Postora. The Thread itself was still published.`
        );

        const retryUrl = new URL(containerEndpoint);
        Object.entries(containerParams).forEach(([key, value]) => {
          retryUrl.searchParams.set(key, value);
        });
        const retryResponse = await fetchWithTimeout(retryUrl.toString(), { method: "POST" }, 20000);
        const retryData = await retryResponse.json();
        console.log("Threads: Retry container response:", JSON.stringify(retryData).slice(0, 200));
        if (retryData.error) {
          throw new Error(`Threads API error [code=${retryData.error.code}]: ${retryData.error.message}`);
        }
        // Replace containerData with the successful retry so downstream code uses it.
        (containerData as Record<string, unknown>).id = retryData.id;
      } else {
        throw new Error(`Threads API error [code=${errCode}]: ${containerData.error.message}`);
      }
    }

    tLocationDebug.create_container_success = true;
    // If we sent a topic_tag and the container creation succeeded, Meta accepted it.
    if (tTopicTagDebug.sent) {
      tTopicTagDebug.accepted = true;
    }
    return containerData.id;
  };

  // A resumed run already has the container; creating another would post twice.
  const containerId = await threadsParentContainer(timing.resume, createThreadsContainer);

  // A new image is durable before any status traffic. A successful exclusive claim
  // permits one finite inline observation; a refusal leaves ordinary cron recovery.
  if (!timing.resume && containerParams.media_type === "IMAGE") {
    if (typeof containerId !== "string" || !containerId || !attemptStartedAt) {
      throw new ThreadsCheckpointUnavailable("Threads image container identity or claim fence is missing");
    }
    const deferral = newDeferral("threads", containerId, new Date(), { mediaType: "IMAGE", attemptStartedAt });
    const checkpoint = await checkpointThreadsImage(imageCheckpoint, deferral);
    if (!checkpoint.execution) return { deferredHandoff: checkpoint };
    timing = { ...timing, resume: checkpoint.execution };
  }

  // Poll container status until FINISHED (required by Threads API)
  const statusEndpoint = `https://graph.threads.net/v1.0/${containerId}?fields=${CONTAINER_STATUS_FIELDS.threads}&access_token=${accessToken}`;
  const pollInterval = 2000; // 2 seconds
  const inlineImage = timing.resume?.inline === true && timing.resume.deferral.media_type === "IMAGE";
  // Only a single video can be finished later; a resumed run checks once, now.
  const deferrable = containerParams.media_type === "VIDEO" || containerParams.media_type === "CAROUSEL" ||
    (timing.resume?.deferral.media_type === "IMAGE");
  // The deadline bounds the requests as well as the sleeps, for every container.
  const container = await pollContainer("threads", statusEndpoint, {
    maxAttempts: inlineImage ? 1 : 15,
    intervalMs: pollInterval,
    checkFirst: inlineImage,
    // Inline images get one observation clipped to both the account and worker cutoffs.
    deadlineMs: timing.resume
      ? inlineImage ? deferrableDeadline(timing.deadlineMs, WORKER_STARTED_AT_MS) : CHECK_ONCE_DEADLINE
      : deferrable ? deferrableDeadline(timing.deadlineMs, WORKER_STARTED_AT_MS) : timing.deadlineMs,
  });

  // ERROR/EXPIRED after an unanswered send does not prove the provider rejected that send.
  if (container.state === "failed") {
    if (timing.resume && hasUnresolvedThreadsPublish(timing.resume.deferral)) {
      throw new ContainerStillProcessing("threads", containerId);
    }
    throw new Error(containerFailureMessage("threads", container.reason));
  }
  if (container.state === "waiting") {
    throw unfinishedError({ deadlineMs: timing.deadlineMs, deferKind: deferrable ? (containerParams.media_type === "CAROUSEL" ? "threads_carousel" : "threads") : undefined }, containerId, "Threads");
  }
  if (container.state === "published") {
    // Only a resumed run sees this: an earlier run published but died before recording it.
    // No id: the container id is not the post id, and analytics would read it as one.
    return {
      url: username ? `https://www.threads.com/@${username}` : undefined,
      warnings: [...threadsWarnings, "Threads had already published this post; its direct link could not be read."],
    };
  }

  // Publish the container
  console.log("Threads: Publishing container...");

  const publishUrl = new URL(publishEndpoint);
  publishUrl.searchParams.set("access_token", accessToken);
  publishUrl.searchParams.set("creation_id", containerId);

  const resumedImage = timing.resume?.deferral.media_type === "IMAGE" ? timing.resume : null;
  const resumedCarousel = !resumedImage && timing.resume?.deferral.kind === "threads_carousel" ? timing.resume : null;
  // FINISHED or a readable status failure after an unanswered send still cannot prove non-acceptance.
  if ((resumedImage || resumedCarousel) && hasUnresolvedThreadsPublish((resumedImage ?? resumedCarousel)!.deferral)) {
    throw new ContainerStillProcessing("threads", containerId);
  }

  const publishData = await publishThreadsContainer(async (timeoutMs) => {
    const response = await fetchWithTimeout(publishUrl.toString(), { method: "POST" }, timeoutMs);
    return await response.json();
  }, containerId, containerParams.media_type === "CAROUSEL" ? "threads_carousel" : "threads",
  workerPublishDeadline(WORKER_STARTED_AT_MS), Date.now, {
    beforeSend: resumedImage
      ? async () => {
        const marked = await resumedImage.markPublishStarted?.();
        if (!marked || "error" in marked || !marked.claimed) {
          throw new ThreadsCheckpointUnavailable("Threads image publish attempt could not be persisted; nothing was sent");
        }
      }
      : resumedCarousel
      ? async () => {
        await resumedCarousel.ensureCarouselPublishLease?.(containerId);
      }
      : undefined,
    onDefinitelyUnsent: resumedImage?.releasePublishUnsent ?? resumedCarousel?.releasePublishUnsent,
    onUnknown: resumedImage
      ? () => {
        resumedImage.deferral = withUnresolvedThreadsPublish(resumedImage.deferral);
      }
      : resumedCarousel
      ? () => {
        resumedCarousel.deferral = withUnresolvedThreadsPublish(resumedCarousel.deferral);
      }
      : undefined,
  });
  tLocationDebug.publish_success = true;

  const postId = publishData.id;
  const followUpFetch = (url: string, init: RequestInit = {}) => {
    const timeoutMs = followUpTimeoutMs(WORKER_STARTED_AT_MS, Date.now());
    if (timeoutMs === 0) throw new Error("Threads follow-up skipped to preserve outcome recording time");
    return fetchWithTimeout(url, init, timeoutMs);
  };

  // Fetch permalink + verification fields. Helps us confirm what Meta actually
  // accepted (location_id, is_quote_post, shortcode) — surfaces silent ignores.
  let postUrl = username ? `https://www.threads.com/@${username}` : undefined;
  let verifyData: any = null;
  const crossShareStatus: string | null = null;
  try {
    const verifyRes = await followUpFetch(
      `https://graph.threads.net/v1.0/${postId}?fields=id,permalink,shortcode,is_quote_post,media_type,location,location_id,topic_tag,crossreshare_to_ig_status&access_token=${accessToken}`
    );
    verifyData = await verifyRes.json();
    if (verifyData && typeof verifyData === "object" && "topic_tag" in verifyData) {
      tTopicTagDebug.returned_by_meta = (verifyData as Record<string, unknown>).topic_tag as string | null ?? null;
    }
    if (verifyData?.permalink) {
      postUrl = String(verifyData.permalink).replace("https://www.threads.net/", "https://www.threads.com/");
      console.log("Threads: Got permalink:", postUrl);
    } else {
      console.warn("Threads: No permalink returned, using profile fallback");
    }
    console.log(`Threads: Verification fetch: ${JSON.stringify(verifyData).slice(0, 400)}`);

    // If we attempted cross-share, check Meta's acceptance status.
    if (crossShareApplied) {
      const igStatus = (verifyData as Record<string, unknown>)?.crossreshare_to_ig_status;
      const igStatusStr = typeof igStatus === "string" ? igStatus : "unknown";
      crossShareIgStatus = igStatusStr;
      if (igStatusStr === "SUCCESS") {
        console.log("Threads: Cross-share accepted by Meta — Story should appear within ~2 min.");
      } else if (igStatusStr === "FAILED") {
        threadsWarnings.push(
          "Meta did not accept the cross-share to Instagram. The Instagram account may not be linked in Meta Accounts Center."
        );
        console.warn("Threads: Cross-share rejected by Meta");
      } else {
        console.log(`Threads: Cross-share IG status: ${igStatusStr}`);
      }
    }
  } catch (e) {
    console.warn("Threads: Failed to fetch verification fields:", e);
    if (LOCATION_DEBUG_MODE) {
      tLocationDebug.post_publish_verify_attempted = true;
      tLocationDebug.post_publish_verify_result = "verification_failed";
      tLocationDebug.post_publish_verify_error = String((e as Error)?.message || e).slice(0, 200);
    }
  }

  // ── Location debug: post-publish verification & final reason ────────────
  if (LOCATION_DEBUG_MODE) {
    tLocationDebug.post_publish_verify_attempted = true;
    if (verifyData && !tLocationDebug.post_publish_verify_result) {
      const errMsg = String(verifyData?.error?.message || "").toLowerCase();
      const unknownField =
        errMsg.includes("unknown field") ||
        errMsg.includes("nonexisting field") ||
        errMsg.includes("does not exist on type");
      if (verifyData?.error && unknownField) {
        tLocationDebug.post_publish_verify_result = "verification_not_supported";
        if (tLocationDebug.container_params_had_location_id) {
          threadsWarnings.push(
            "Threads published successfully, but location verification is not supported by the current Meta endpoint."
          );
        }
      } else if (verifyData?.error) {
        tLocationDebug.post_publish_verify_result = "verification_failed";
        tLocationDebug.post_publish_verify_error = String(verifyData.error.message || "").slice(0, 200);
      } else {
        const locField = verifyData?.location ?? verifyData?.location_id ?? null;
        tLocationDebug.post_publish_location_field = locField ?? null;
        if (locField) {
          tLocationDebug.post_publish_verify_result = "location_attached";
        } else if (tLocationDebug.container_params_had_location_id) {
          tLocationDebug.post_publish_verify_result = "location_missing";
          threadsWarnings.push(
            "Threads published successfully, but Meta did not show the selected location on the final post."
          );
        } else {
          tLocationDebug.post_publish_verify_result = "verification_not_supported";
        }
      }
    }

    // Compute final reason
    const sel = tLocationDebug.selected_location_id;
    const skip = tLocationDebug.skipped_reason as string | null;
    const verify = tLocationDebug.post_publish_verify_result as string | null;
    let finalReason: string | null = null;
    if (!sel && !skip) finalReason = "no_location_selected";
    else if (skip === "osm_reference") finalReason = "reference_only_osm";
    else if (skip === "non_native_source" || skip === "unverified_source") finalReason = "non_native_threads_source";
    else if (skip === "not_taggable") finalReason = "not_taggable_by_meta";
    else if (sel && tLocationDebug.native_ok === false) finalReason = "non_native_threads_source";
    else if (tLocationDebug.create_container_success === false) finalReason = "meta_rejected_location";
    else if (tLocationDebug.publish_success === false) finalReason = "meta_rejected_location";
    else if (tLocationDebug.container_params_had_location_id === false && sel) finalReason = "location_id_not_included_in_request";
    else if (verify === "location_missing") finalReason = "meta_accepted_but_silent_drop";
    else if (verify === "verification_not_supported") finalReason = "verification_not_supported";
    else if (verify === "verification_failed") finalReason = "verification_failed";
    else if (verify === "location_attached") finalReason = null;
    else finalReason = "unknown";
    tLocationDebug.final_reason_location_not_visible = finalReason;
  }

  console.log(
    `Threads: Post created successfully! id=${postId} url=${postUrl} ` +
    `warnings=${JSON.stringify(threadsWarnings)}`
  );

  // ── First comment auto-reply (best-effort) ────────────────────────────
  // Same pattern as Instagram first_comment: never fail the main post if this fails.
  const rawFirstComment = (metadata?.threads_first_comment || "").toString().trim();
  if (rawFirstComment && postId && await claimFollowUps(timing.resume)) {
    try {
      let firstCommentText = rawFirstComment;
      if (firstCommentText.length > THREADS_CHAR_LIMIT) {
        const cut = firstCommentText.substring(0, THREADS_CHAR_LIMIT - 1);
        const lastSpace = cut.lastIndexOf(" ");
        firstCommentText = (lastSpace > 0 ? cut.substring(0, lastSpace) : cut) + "…";
      }

      const replyContainerUrl = new URL(containerEndpoint);
      replyContainerUrl.searchParams.set("access_token", accessToken);
      replyContainerUrl.searchParams.set("media_type", "TEXT");
      replyContainerUrl.searchParams.set("text", firstCommentText);
      replyContainerUrl.searchParams.set("reply_to_id", String(postId));

      console.log("Threads: Creating first-comment container…");
      const replyContainerRes = await followUpFetch(replyContainerUrl.toString(), { method: "POST" });
      const replyContainerData = await replyContainerRes.json().catch(() => ({}));

      if (replyContainerData?.error) {
        throw new Error(replyContainerData.error.message || "first-comment container failed");
      }
      const replyContainerId = replyContainerData?.id;
      if (!replyContainerId) throw new Error("No first-comment container id returned");

      // Poll status briefly
      const replyStatusUrl = `https://graph.threads.net/v1.0/${replyContainerId}?fields=status&access_token=${accessToken}`;
      const replyState = await pollContainer("threads", replyStatusUrl, {
        maxAttempts: 8, intervalMs: 1500,
        deadlineMs: Date.now() + followUpTimeoutMs(WORKER_STARTED_AT_MS, Date.now()),
      });
      if (replyState.state !== "finished") throw new Error("Threads first-comment container is not ready; main post remains published");

      const replyPublishUrl = new URL(publishEndpoint);
      replyPublishUrl.searchParams.set("access_token", accessToken);
      replyPublishUrl.searchParams.set("creation_id", replyContainerId);
      const replyPublishRes = await followUpFetch(replyPublishUrl.toString(), { method: "POST" });
      const replyPublishData = await replyPublishRes.json().catch(() => ({}));
      if (replyPublishData?.error) {
        throw new Error(replyPublishData.error.message || "first-comment publish failed");
      }
      console.log(`Threads: First comment posted (id=${replyPublishData?.id})`);
    } catch (firstCommentErr) {
      const msg = (firstCommentErr as Error).message || String(firstCommentErr);
      console.warn("Threads: First comment failed (non-fatal):", msg);
      threadsWarnings.push(`First comment failed: ${msg}`);
    }
  }

  return {
    id: postId,
    url: postUrl,
    cross_share: wantsCrossShare
      ? {
          requested: true,
          attempted: crossShareApplied,
          capability_at_publish: crossShareCapabilityAtPublish,
          dark_mode: !!metadata?.threads_cross_share_to_ig_dark_mode,
          status: crossShareIgStatus,
        }
      : undefined,
    ...(threadsWarnings.length > 0 ? { warnings: threadsWarnings } : {}),
    ...(LOCATION_DEBUG_MODE ? { location_debug: tLocationDebug } : {}),
    ...(rawTopicTagInput ? { topic_tag_debug: tTopicTagDebug } : {}),
  };
}

// ┌─────────────────────────────────────────────────────────────────────────┐
// │ 5.8 TIKTOK                                                              │
// └─────────────────────────────────────────────────────────────────────────┘

/**
 * The most status checks one attempt may spend on this worker.
 *
 * The budget is shared with the recovery pass and the review refresh (30 per
 * minute per token), so the poll never spends more than the provider allows.
 */
const TIKTOK_STATUS_CHECK_LIMIT = 30;

/** The pause between two status checks. */
const TIKTOK_STATUS_CHECK_DELAY_MS = 2000;

/**
 * Post to TikTok (video uploads only)
 */
export async function postToTikTok(
  account: SocialAccount,
  post: PostData,
  mediaUrls: string[],
  supabase: SupabaseClient,
  attempt: TikTokAttemptContext,
): Promise<PlatformPostResult> {
  const accessToken = account.access_token;
  const metadata = post.metadata;

  // THE ATTEMPT FENCE. The admission compares the processing attempt of this
  // claim under the parent lock, so a worker that cannot name its own attempt
  // may not upload. It is checked before the first provider call.
  if (!attempt.processingStartedAt) {
    throw new TikTokAttemptRefused("attempt_fence_unavailable");
  }

  // ─────────────────────────────────────────────────────────────────────
  // The attempt this destination already holds.
  //
  // A destination that already has an open attempt is ADOPTED: the worker
  // makes no provider call and hands the open row over as this run's pending
  // row, so the run reports the destination as still pending and the recovery
  // keeps reconciling it. A destination whose outcome is PROTECTED stops
  // here. A read that fails stops the destination too: an unreadable row must
  // never look like a destination with no attempt.
  //
  // This read is only an early exit. The admission of the attempt below is
  // the authority, because it runs under the parent lock.
  // ─────────────────────────────────────────────────────────────────────
  let existingAttempts: Awaited<ReturnType<typeof readExistingAttempts>> | null = null;
  try {
    existingAttempts = await readExistingAttempts(supabase, {
      postId: post.id,
      socialAccountId: account.id,
    });
  } catch {
    // The rows of this destination could not be read. A read that cannot be
    // answered is NOT an empty destination, so nothing is uploaded and the
    // publication stays UNCONFIRMED: the row may or may not exist, and only
    // the recovery and the sweep may close it. No generic failure is written
    // and no failure is announced.
    const logError = await writeLogRow(supabase, {
      level: "error",
      category: "post",
      source: "process-post",
      user_id: post.user_id,
      message: "The TikTok destination could not be read; no upload was started and the publication stays pending",
      metadata: {
        event: "tiktok_attempt_read_failed",
        post_id: post.id,
        social_account_id: account.id,
      },
    });
    if (logError) console.error("[process-post] could not log the TikTok read failure:", logError);
    console.error("tiktok_attempt_read_failed");
    return { pendingContinuation: true };
  }
  const existingDecision = decideExistingAttempt(existingAttempts);
  if (existingDecision.kind === "adopt") {
    console.log("TikTok: an open attempt of this destination is adopted; no provider call is made");
    return {
      pendingContinuation: true,
      pendingPlatformPostId: existingDecision.platformPostId,
    };
  }
  if (existingDecision.kind === "protected") {
    throw new TikTokAttemptRefused("outcome_protected");
  }
  if (existingDecision.kind === "ambiguous") {
    throw new TikTokAttemptRefused("ambiguous_attempt");
  }

  if (metadata?.tiktok_post_mode && metadata.tiktok_post_mode !== "DIRECT_POST") {
    throw new Error(
      `TIKTOK_OPTION_NOT_ALLOWED: TikTok post mode '${String(metadata.tiktok_post_mode)}' is not supported; only direct posting is allowed.`,
    );
  }

  console.log("TikTok posting", { media_count: mediaUrls.length });

  const reviewSubmissionId = attempt.reviewSubmissionId;
  let reviewPostInfo: Record<string, unknown> | null = null;
  if (reviewSubmissionId) {
    const prepared = await prepareTikTokReviewPublish({
      admin: supabase,
      accessToken,
      submissionId: reviewSubmissionId,
      accountId: account.id,
      post: {
        id: post.id,
        user_id: post.user_id,
        caption: post.caption,
        media_file_ids: post.media_file_ids,
        scheduled_at: post.scheduled_at ?? null,
        metadata: (metadata ?? null) as Record<string, unknown> | null,
      },
    });
    reviewPostInfo = { ...prepared.postInfo };
  }

  // ─────────────────────────────────────────────────────────────────────
  // Pre-flight check: Query creator_info and fail closed when explicit options are carried (C1)
  // Re-checked at dispatch time so scheduled posts enforce live rules too,
  // including when SELF_ONLY was requested explicitly (tiktok_creator_info_required: true).
  // When no explicit TikTok options are set (omitted default SELF_ONLY), preserve
  // warn-and-continue behavior if creator_info is temporarily unavailable.
  // ─────────────────────────────────────────────────────────────────────
  const hasExplicitTikTokOptions =
    metadata?.tiktok_creator_info_required === true ||
    (metadata?.tiktok_privacy_level !== undefined &&
      metadata?.tiktok_privacy_level !== null &&
      metadata?.tiktok_privacy_level !== "SELF_ONLY") ||
    metadata?.tiktok_allow_comment !== undefined ||
    metadata?.tiktok_allow_duet !== undefined ||
    metadata?.tiktok_allow_stitch !== undefined ||
    metadata?.tiktok_disclose_content !== undefined ||
    metadata?.tiktok_your_brand !== undefined ||
    metadata?.tiktok_branded_content !== undefined;

  let creatorCommentDisabled = false;
  let creatorDuetDisabled = false;
  let creatorStitchDisabled = false;

  if (!reviewPostInfo) {
    console.log("TikTok: Checking creator info and account privacy...");
    const creatorLookup = await queryCreatorInfo(
      fetch,
      accessToken,
      account.platform_username,
      null,
    );
    if (creatorLookup.kind === "token_invalid") {
      throw new Error("TIKTOK_CREATOR_INFO_UNAVAILABLE: TikTok session expired. Please reconnect your TikTok account.");
    }
    if (creatorLookup.kind === "blocked") {
      throw new Error(
        `TIKTOK_POSTING_BLOCKED: ${creatorLookup.creator.postingBlockedReason || "TikTok is blocking new posts from this account."}`,
      );
    }
    if (creatorLookup.kind === "unavailable") {
      if (hasExplicitTikTokOptions) {
        throw new Error(
          "TIKTOK_CREATOR_INFO_UNAVAILABLE: TikTok creator_info could not be retrieved to verify privacy and interaction settings.",
        );
      }
      console.warn(
        "TikTok: creator_info unavailable during default SELF_ONLY publish; proceeding with default settings.",
      );
    } else {
      const privacyToCheck = metadata?.tiktok_privacy_level || "SELF_ONLY";
      const capabilityCheck = validateTikTokCreatorCapabilities(
        {
          privacyLevel: privacyToCheck,
          allowComment: metadata?.tiktok_allow_comment,
          allowDuet: metadata?.tiktok_allow_duet,
          allowStitch: metadata?.tiktok_allow_stitch,
        },
        creatorLookup.capabilities,
        creatorLookup.interactionFlagsKnown,
      );
      if (!capabilityCheck.ok) {
        throw new Error(`${capabilityCheck.errorCode}: ${capabilityCheck.message}`);
      }

      creatorCommentDisabled = creatorLookup.capabilities.commentDisabled;
      creatorDuetDisabled = creatorLookup.capabilities.duetDisabled;
      creatorStitchDisabled = creatorLookup.capabilities.stitchDisabled;
    }
  }

  if (mediaUrls.length === 0) {
    throw new Error("TikTok requires media (video or photos)");
  }

  // Determine if it's a video or photo post
  const isVideo = mediaUrls.some(url => isVideoUrl(url));

  console.log(`TikTok post type: ${isVideo ? "video" : "photo"}, media count: ${mediaUrls.length}`);

  // Block photo posts - TikTok requires domain verification for photos
  if (!isVideo) {
    throw new Error(
      "TikTok currently supports video posts only. " +
      "Photo posts require domain verification which is not available yet. " +
      "Please use video content or choose another platform for images."
    );
  }

  // ─────────────────────────────────────────────────────────────────────
  // Video post - use FILE_UPLOAD to avoid URL ownership verification
  // ─────────────────────────────────────────────────────────────────────
  const videoUrl = mediaUrls[0];

  const { bytes: videoBytes, mimeType, size: videoSize } = await downloadMediaAsArrayBuffer(videoUrl);

  const MB = 1024 * 1024;

  // Chunking rules: each chunk 5-64MB, except final chunk can be larger
  let chunkSize = videoSize;
  let totalChunkCount = 1;

  if (videoSize > 64 * MB) {
    const baseChunkSize = 10 * MB;
    const fullChunks = Math.floor(videoSize / baseChunkSize);
    const remainder = videoSize - fullChunks * baseChunkSize;

    chunkSize = baseChunkSize;

    if (remainder === 0) {
      totalChunkCount = fullChunks;
    } else if (remainder < 5 * MB && fullChunks > 0) {
      totalChunkCount = fullChunks;
    } else {
      totalChunkCount = fullChunks + 1;
    }
  }

  // Get TikTok settings from post metadata
  let postInfo: Record<string, unknown>;
  if (reviewPostInfo) {
    postInfo = reviewPostInfo;
  } else {
  const privacyLevel = metadata?.tiktok_privacy_level || "SELF_ONLY";
  const disableComment = metadata?.tiktok_allow_comment !== undefined
    ? metadata.tiktok_allow_comment === false
    : creatorCommentDisabled;
  const disableDuet = metadata?.tiktok_allow_duet !== undefined
    ? metadata.tiktok_allow_duet === false
    : creatorDuetDisabled;
  const disableStitch = metadata?.tiktok_allow_stitch !== undefined
    ? metadata.tiktok_allow_stitch === false
    : creatorStitchDisabled;
  const brandContentToggle = metadata?.tiktok_branded_content ?? false;
  const brandOrganicToggle = metadata?.tiktok_your_brand ?? false;
  const isAigc = metadata?.tiktok_ai_generated ?? false;

  console.log(`TikTok settings - privacy: ${privacyLevel}, comment: ${!disableComment}, duet: ${!disableDuet}, stitch: ${!disableStitch}`);

  // Build post_info with all TikTok settings
  // Use tiktok_title override if provided, otherwise fall back to main caption
  // The copy TikTok publishes: the creator's own copy for TikTok, then the
  // TikTok title, then the master copy of the post.
  const titleToUse = resolvePlatformCaption("tiktok", post.caption, metadata);

  console.log("TikTok title", { has_override: Boolean(metadata?.tiktok_title?.trim()) });

  postInfo = {
    privacy_level: privacyLevel,
    title: titleToUse?.substring(0, 2200) || "",
    disable_comment: disableComment,
    disable_duet: disableDuet,
    disable_stitch: disableStitch,
  };

  // Add brand content disclosure when disclosure is enabled (or unset and either toggle is true)
  if (
    metadata?.tiktok_disclose_content !== false &&
    (brandContentToggle || brandOrganicToggle)
  ) {
    postInfo.brand_content_toggle = brandContentToggle;
    postInfo.brand_organic_toggle = brandOrganicToggle;
  }

  // Add AI-generated content flag if enabled
  if (isAigc) {
    postInfo.is_aigc = true;
  }
  }

  // Step 1: Initialize the upload
  console.log("TikTok: Initializing video upload...");

  const initBody = {
    post_info: postInfo,
    source_info: {
      source: "FILE_UPLOAD",
      video_size: videoSize,
      chunk_size: chunkSize,
      total_chunk_count: totalChunkCount,
    },
  };

  const initResponse = await fetch(
    "https://open.tiktokapis.com/v2/post/publish/video/init/",
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(initBody),
    }
  );

  const initData = await initResponse.json();
  // The init answer carries the SIGNED UPLOAD URL. It is never logged
  // (ARCHITECTURE.md §17): only the error code and the fact that a publish id
  // came back are.
  console.log("TikTok init answered", {
    error_code: initData?.error?.code ?? null,
    has_publish_id: Boolean(initData?.data?.publish_id),
  });

  if (initData?.error?.code && initData.error.code !== "ok") {
    const errorCode = initData.error.code;
    const errorMessage = initData.error.message || "Unknown error";

    if (errorCode === "access_token_invalid") {
      throw new Error("TikTok session expired. Please reconnect your TikTok account.");
    }
    if (errorCode === "scope_not_authorized") {
      throw new Error("TikTok permissions missing. Please reconnect with video.upload scope.");
    }
    if (errorCode === "unaudited_client_can_only_post_to_private_accounts") {
      throw new Error(
        "TikTok requires your account to be set to PRIVATE in your TikTok app settings. " +
        "Go to TikTok app → Settings → Privacy → Private Account → Turn ON. " +
        "This is required for unaudited API clients, separate from the post privacy setting."
      );
    }

    throw new Error(`TikTok error: ${errorMessage} (${errorCode})`);
  }

  const publishId: string | undefined = initData?.data?.publish_id;
  const uploadUrl: string | undefined = initData?.data?.upload_url;

  if (!publishId || !uploadUrl) {
    throw new Error("TikTok upload init failed: missing publish_id or upload_url");
  }

  // ─────────────────────────────────────────────────────────────────────
  // The attempt is recorded BEFORE the first upload byte.
  //
  // Without a recorded publish id nothing can reconcile this attempt, so a
  // refusal stops the publish here: an init with no upload never goes live.
  // The admission is idempotent on the publish id, so a lost acknowledgement
  // is answered by the row that already exists instead of a second row.
  // ─────────────────────────────────────────────────────────────────────
  // Identifies this invocation only. A replay alone cannot prove who owns the upload.
  const registrationId = crypto.randomUUID();
  const admission = await recordPublishAttempt(supabase, {
    postId: post.id,
    socialAccountId: account.id,
    processingStartedAt: attempt.processingStartedAt,
    publishId,
    content: threadsImageContentFence(post),
    accountPlatformUserId: account.platform_user_id,
    reviewSubmissionId,
    responseData: {
      tiktok_registration_id: registrationId,
      account_username: account.platform_username,
      account_metadata: account.account_metadata,
    },
  });

  if (admission.kind === "refuse") {
    console.error("tiktok_attempt_refused", { reason: admission.reason });
    throw new TikTokAttemptRefused(admission.reason);
  }
  if (admission.kind === "already_published") {
    return {
      settledByUpload: true,
      settledStatus: "success",
      pendingPlatformPostId: admission.platformPostId,
      id: publishId,
    };
  }

  const registration = admission.kind === "upload" ? admission : await resolveUnacknowledgedRegistration(
    supabase, admission, {
      postId: post.id, userId: post.user_id, socialAccountId: account.id, publishId, registrationId,
    },
  );
  if (registration.kind === "pending") {
    return { pendingContinuation: true, pendingPlatformPostId: registration.platformPostId };
  }
  const attemptRowId = registration.platformPostId;
  const reportRefusal = createAttemptReporter(supabase, {
    userId: post.user_id, postId: post.id, socialAccountId: account.id, platformPostId: attemptRowId,
  });

  // Step 2: Upload video chunks
  //
  // A failed chunk is classified before anything is settled: only a chunk
  // BEFORE the last one proves that the bytes never reached TikTok, and only
  // that proof may close the row as a plain, retryable failure. The last chunk
  // may have been stored with its answer lost, so its row stays pending and
  // the recovery pass decides.
  const upload = registration.kind === "unsent"
    ? { kind: "proven_non_send" as const, code: "registration_ack_lost_before_upload" }
    : await uploadTikTokChunks({
        bytes: videoBytes,
        chunkSize,
        totalChunks: totalChunkCount,
        uploadChunk: async ({ chunk, startByte, endByte, totalBytes }) => {
          try {
            const remainingMs = attempt.deadlineMs - Date.now();
            if (remainingMs <= 0) return { ok: false, status: null, transportError: true };
            const uploadRes = await fetch(uploadUrl, {
              method: "PUT",
              redirect: "manual",
              signal: AbortSignal.timeout(Math.min(remainingMs, 30_000)),
              headers: {
                "Content-Type": mimeType,
                "Content-Length": String(chunk.byteLength),
                "Content-Range": `bytes ${startByte}-${endByte}/${totalBytes}`,
              },
              body: chunk,
            });
            // Headers decide the outcome. Never wait for a provider error body.
            void uploadRes.body?.cancel().catch(() => {});
            return { ok: uploadRes.ok, status: uploadRes.status, transportError: false };
          } catch {
            return { ok: false, status: null, transportError: true };
          }
        },
      });

  if (upload.kind !== "uploaded") {
    console.error("tiktok_upload_not_completed", {
      total_chunks: totalChunkCount,
      classification: upload.kind,
      code: upload.code,
    });

    if (upload.kind === "proven_non_send") {
      // The remaining bytes never left, so the video can never be complete:
      // the row may be settled as a plain, retryable failure.
      const failureMessage = registration.kind === "unsent"
        ? "TikTok upload did not start because the registration acknowledgement was lost."
        : `TikTok upload failed before the last chunk (${upload.code})`;
      const settled = await settleAttemptOutcome({
        reportRefusal,
        admin: supabase,
        platformPostId: attemptRowId,
        publishId,
        socialAccountId: account.id,
        status: "failed",
        providerPostId: null,
        providerPostUrl: null,
        errorMessage: failureMessage,
      });
      if (settled.kind === "published") {
        // A RACE: the stored winner is a published one, so it decides.
        return {
          settledByUpload: true,
          settledStatus: "success",
          pendingPlatformPostId: settled.platformPostId,
          id: publishId,
          url: settled.url ?? undefined,
          providerPostId: settled.providerPostId ?? undefined,
        };
      }
      if (settled.kind === "failed") {
        return {
          settledByUpload: true,
          settledStatus: "failed",
          pendingPlatformPostId: settled.platformPostId,
          id: publishId,
          failureMessage: settled.message,
        };
      }
      // The settlement could not be completed: the row stays open and the
      // destination is indeterminate, never a confirmed failure.
      return {
        pendingContinuation: true,
        pendingPlatformPostId: attemptRowId,
        id: publishId,
      };
    }

    // AMBIGUOUS. The bytes may have been stored with the answer lost, so the
    // row stays pending and the recovery pass decides.
    return {
      pendingContinuation: true,
      pendingPlatformPostId: attemptRowId,
      id: publishId,
    };
  }

  // Step 3: the bounded inline poll
  //
  // One status reader, one budgeted slot per read, and no outcome but
  // PUBLISH_COMPLETE or FAILED. An error envelope, an invalid token, a
  // timeout and a malformed answer all leave the row PENDING: they are
  // observations, never outcomes.
  console.log(`TikTok: Polling publish status for publish_id: ${publishId}`);

  // Use creator_username from earlier API response if available, fallback to account.platform_username
  // TikTok API returns the actual handle in creator_info response
  const tiktokHandle = ((account.account_metadata as Record<string, unknown>)?.tiktok_username ||
    account.platform_username ||
    "user") as string;

  const outcome = await publishAttemptOutcome({
    admin: supabase,
    platformPostId: attemptRowId,
    publishId,
    socialAccountId: account.id,
    handle: tiktokHandle,
    poll: {
      fetchStatus: (token, id) => fetchPublishStatus(fetch, token, id),
      reserveStatusQuery: (socialAccountId) => reserveStatusQuery(supabase, socialAccountId),
      reportRefusal,
      token: accessToken,
      socialAccountId: account.id,
      publishId,
      maxChecks: TIKTOK_STATUS_CHECK_LIMIT,
      delayMs: TIKTOK_STATUS_CHECK_DELAY_MS,
      deadlineMs: attempt.deadlineMs,
      now: () => Date.now(),
      sleep: attempt.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms))),
    },
  });

  if (outcome.kind === "published") {
    console.log(`TikTok: Video published successfully! Post ID: ${outcome.providerPostId || "unknown"}`);
    return {
      settledByUpload: true,
      settledStatus: "success",
      pendingPlatformPostId: outcome.platformPostId,
      id: publishId,
      url: outcome.url ?? undefined,
      providerPostId: outcome.providerPostId ?? undefined,
    };
  }

  if (outcome.kind === "failed") {
    return {
      settledByUpload: true,
      settledStatus: "failed",
      pendingPlatformPostId: outcome.platformPostId,
      id: publishId,
      failureMessage: outcome.message,
    };
  }

  return {
    pendingContinuation: true,
    pendingPlatformPostId: outcome.platformPostId,
    id: publishId,
  };
}

// ┌─────────────────────────────────────────────────────────────────────────┐
// │ 5.9 TWITTER / X                                                         │
// └─────────────────────────────────────────────────────────────────────────┘

/**
 * Split text into tweet-sized chunks while respecting word boundaries
 */
function splitIntoTweets(text: string, maxLength: number = 280): string[] {
  if (!text || text.length === 0) return [];
  if (text.length <= maxLength) return [text];

  const tweets: string[] = [];
  let remainingText = text;
  let tweetIndex = 1;

  while (remainingText.length > 0) {
    // Reserve space for thread indicator (e.g., "1/5 " = 6 chars max)
    const threadIndicatorSpace = 6;
    const effectiveMaxLength = maxLength - threadIndicatorSpace;

    if (remainingText.length <= effectiveMaxLength) {
      tweets.push(remainingText.trim());
      break;
    }

    // Find a good break point (prefer sentence/paragraph, then word boundary)
    let breakPoint = effectiveMaxLength;

    // Try to break at paragraph
    const paragraphBreak = remainingText.lastIndexOf("\n\n", effectiveMaxLength);
    if (paragraphBreak > effectiveMaxLength * 0.5) {
      breakPoint = paragraphBreak;
    } else {
      // Try to break at sentence
      const sentenceEnders = [". ", "! ", "? ", ".\n", "!\n", "?\n"];
      let lastSentenceEnd = -1;
      for (const ender of sentenceEnders) {
        const idx = remainingText.lastIndexOf(ender, effectiveMaxLength);
        if (idx > lastSentenceEnd && idx > effectiveMaxLength * 0.4) {
          lastSentenceEnd = idx + ender.length - 1;
        }
      }

      if (lastSentenceEnd > effectiveMaxLength * 0.4) {
        breakPoint = lastSentenceEnd;
      } else {
        // Break at word boundary
        const lastSpace = remainingText.lastIndexOf(" ", effectiveMaxLength);
        if (lastSpace > effectiveMaxLength * 0.3) {
          breakPoint = lastSpace;
        }
      }
    }

    const chunk = remainingText.substring(0, breakPoint).trim();
    tweets.push(chunk);
    remainingText = remainingText.substring(breakPoint).trim();
    tweetIndex++;

    // Safety check to prevent infinite loops
    if (tweetIndex > 25) {
      if (remainingText.length > 0) {
        tweets.push(remainingText);
      }
      break;
    }
  }

  return tweets;
}

/**
 * Add thread numbers to tweets (e.g., "1/5", "2/5")
 */
function addThreadNumbers(tweets: string[]): string[] {
  if (tweets.length <= 1) return tweets;

  return tweets.map((tweet, index) => {
    const threadIndicator = `${index + 1}/${tweets.length}`;
    return `${threadIndicator} ${tweet}`;
  });
}

/**
 * Post to Twitter/X (single tweets, threads, with media)
 */
async function postToTwitter(
  account: SocialAccount,
  post: PostData,
  mediaUrls: string[],
  supabase: SupabaseClient
): Promise<PlatformPostResult> {
  let accessToken = account.access_token;
  const username = account.platform_username;
  const metadata = post.metadata;

  // ─────────────────────────────────────────────────────────────────────
  // Check if we need to refresh the token
  // ─────────────────────────────────────────────────────────────────────
  const { data: accountData } = await supabase
    .from("social_accounts")
    .select("token_expires_at, refresh_token")
    .eq("id", account.id)
    .single();

  if (accountData?.token_expires_at) {
    const expiresAt = new Date(accountData.token_expires_at);
    const now = new Date();
    // Refresh if token expires within 5 minutes
    if (expiresAt.getTime() - now.getTime() < 5 * 60 * 1000) {
      console.log("Twitter: Token expiring soon, refreshing...");
      try {
        const refreshResponse = await fetch(
          `${SUPABASE_URL}/functions/v1/twitter-oauth`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
            },
            body: JSON.stringify({
              action: "refresh",
              account_id: account.id,
              refresh_token: accountData.refresh_token,
            }),
          }
        );

        if (refreshResponse.ok) {
          const { data: refreshedAccount } = await supabase
            .from("social_accounts")
            .select("access_token")
            .eq("id", account.id)
            .single();
          if (refreshedAccount?.access_token) {
            accessToken = refreshedAccount.access_token;
            console.log("Twitter: Token refreshed successfully");
          }
        }
      } catch (refreshError) {
        console.warn("Twitter: Token refresh failed, continuing with current token:", refreshError);
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────
  // Upload media if present
  // ─────────────────────────────────────────────────────────────────────
  const mediaIds: string[] = [];

  // Helper: convert ArrayBuffer to base64 without stack overflow
  function arrayBufferToBase64(buffer: ArrayBuffer): string {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunkSize = 8192;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const chunk = bytes.subarray(i, i + chunkSize);
      binary += String.fromCharCode(...chunk);
    }
    return btoa(binary);
  }

  for (const mediaUrl of mediaUrls) {
    try {
      console.log(`Twitter: Uploading media from ${mediaUrl.substring(0, 100)}...`);

      // Download the media file
      const mediaResponse = await fetch(mediaUrl);
      if (!mediaResponse.ok) {
        console.error(`Twitter: Failed to download media: ${mediaResponse.status}`);
        continue;
      }

      const mediaBlob = await mediaResponse.blob();
      const mediaArrayBuffer = await mediaBlob.arrayBuffer();
      const mediaBase64 = arrayBufferToBase64(mediaArrayBuffer);

      // Determine media type
      const contentType = mediaResponse.headers.get("content-type") || "image/jpeg";
      const isVideo = contentType.startsWith("video/");

      if (isVideo) {
        // For video, use chunked upload
        console.log("Twitter: Video detected, using chunked upload...");

        // INIT
        const initResponse = await fetch(
          "https://upload.twitter.com/1.1/media/upload.json",
          {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${accessToken}`,
            },
            body: new URLSearchParams({
              command: "INIT",
              total_bytes: mediaArrayBuffer.byteLength.toString(),
              media_type: contentType,
              media_category: "tweet_video",
            }),
          }
        );

        if (!initResponse.ok) {
          const error = await initResponse.text();
          console.error("Twitter: Media INIT failed:", error);
          continue;
        }

        const initData = await initResponse.json();
        const mediaIdString = initData.media_id_string;

        // APPEND - send in chunks (5MB max per chunk)
        const chunkSize = 5 * 1024 * 1024;
        const chunks = Math.ceil(mediaArrayBuffer.byteLength / chunkSize);

        for (let i = 0; i < chunks; i++) {
          const start = i * chunkSize;
          const end = Math.min(start + chunkSize, mediaArrayBuffer.byteLength);
          const chunk = mediaArrayBuffer.slice(start, end);
          const chunkBase64 = arrayBufferToBase64(chunk);

          const appendResponse = await fetch(
            "https://upload.twitter.com/1.1/media/upload.json",
            {
              method: "POST",
              headers: {
                "Authorization": `Bearer ${accessToken}`,
              },
              body: new URLSearchParams({
                command: "APPEND",
                media_id: mediaIdString,
                media_data: chunkBase64,
                segment_index: i.toString(),
              }),
            }
          );

          if (!appendResponse.ok) {
            const error = await appendResponse.text();
            console.error(`Twitter: Media APPEND chunk ${i} failed:`, error);
            break;
          }
        }

        // FINALIZE
        const finalizeResponse = await fetch(
          "https://upload.twitter.com/1.1/media/upload.json",
          {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${accessToken}`,
            },
            body: new URLSearchParams({
              command: "FINALIZE",
              media_id: mediaIdString,
            }),
          }
        );

        if (!finalizeResponse.ok) {
          const error = await finalizeResponse.text();
          console.error("Twitter: Media FINALIZE failed:", error);
          continue;
        }

        const finalizeData = await finalizeResponse.json();

        // Check processing status if needed
        if (finalizeData.processing_info) {
          let checkAfterSecs = finalizeData.processing_info.check_after_secs || 5;
          let status = finalizeData.processing_info.state;

          while (status === "pending" || status === "in_progress") {
            await new Promise(resolve => setTimeout(resolve, checkAfterSecs * 1000));

            const statusResponse = await fetch(
              `https://upload.twitter.com/1.1/media/upload.json?command=STATUS&media_id=${mediaIdString}`,
              {
                headers: {
                  "Authorization": `Bearer ${accessToken}`,
                },
              }
            );

            const statusData = await statusResponse.json();
            status = statusData.processing_info?.state;
            checkAfterSecs = statusData.processing_info?.check_after_secs || 5;

            if (status === "failed") {
              console.error("Twitter: Video processing failed:", statusData.processing_info?.error);
              break;
            }
          }

          if (status !== "succeeded") {
            console.error("Twitter: Video processing did not succeed");
            continue;
          }
        }

        mediaIds.push(mediaIdString);
        console.log(`Twitter: Video uploaded successfully, media_id: ${mediaIdString}`);

      } else {
        // For images, use simple upload
        const uploadResponse = await fetch(
          "https://upload.twitter.com/1.1/media/upload.json",
          {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${accessToken}`,
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({
              media_data: mediaBase64,
            }),
          }
        );

        if (!uploadResponse.ok) {
          const error = await uploadResponse.text();
          console.error("Twitter: Media upload failed:", error);
          continue;
        }

        const uploadData = await uploadResponse.json();
        mediaIds.push(uploadData.media_id_string);
        console.log(`Twitter: Image uploaded successfully, media_id: ${uploadData.media_id_string}`);
      }
    } catch (mediaError) {
      console.error("Twitter: Media upload error:", mediaError);
    }
  }

  // ─────────────────────────────────────────────────────────────────────
  // Build tweet payload
  // ─────────────────────────────────────────────────────────────────────
  // The copy Twitter publishes: the creator's own copy for Twitter, then the
  // custom title, then the master copy of the post.
  const tweetText = resolvePlatformCaption("twitter", post.caption, metadata);

  const tweetPayload: Record<string, unknown> = {
    text: tweetText,
  };

  // Add media if uploaded
  if (mediaIds.length > 0) {
    const mediaPayload: Record<string, unknown> = {
      media_ids: mediaIds,
    };

    // Add tagged user IDs if provided
    if (metadata?.twitter_tagged_user_ids && metadata.twitter_tagged_user_ids.length > 0) {
      mediaPayload.tagged_user_ids = metadata.twitter_tagged_user_ids;
    }

    tweetPayload.media = mediaPayload;
  }

  // Add poll if enabled
  if (metadata?.twitter_poll_enabled && metadata.twitter_poll_options?.length) {
    const validOptions = metadata.twitter_poll_options.filter(opt => opt.trim());
    if (validOptions.length >= 2) {
      tweetPayload.poll = {
        options: validOptions,
        duration_minutes: metadata.twitter_poll_duration || 1440,
      };
    }
  }

  // Add reply settings
  if (metadata?.twitter_reply_settings && metadata.twitter_reply_settings !== "everyone") {
    const replySettingsMap: Record<string, string> = {
      following: "following",
      mentionedUsers: "mentionedUsers",
      subscribers: "following",
      verified: "mentionedUsers",
    };
    const mappedSetting = replySettingsMap[metadata.twitter_reply_settings];
    if (mappedSetting) {
      tweetPayload.reply_settings = mappedSetting;
    }
  }

  // Add reply to tweet ID
  if (metadata?.twitter_reply_to_tweet_id) {
    const replyPayload: Record<string, unknown> = {
      in_reply_to_tweet_id: metadata.twitter_reply_to_tweet_id,
    };

    if (metadata.twitter_exclude_reply_user_ids && metadata.twitter_exclude_reply_user_ids.length > 0) {
      replyPayload.exclude_reply_user_ids = metadata.twitter_exclude_reply_user_ids;
    }

    tweetPayload.reply = replyPayload;
  }

  // Add quote tweet if specified
  if (metadata?.twitter_quote_tweet_url) {
    const tweetIdMatch = metadata.twitter_quote_tweet_url.match(/status\/(\d+)/);
    if (tweetIdMatch) {
      tweetPayload.quote_tweet_id = tweetIdMatch[1];
    } else if (/^\d+$/.test(metadata.twitter_quote_tweet_url)) {
      tweetPayload.quote_tweet_id = metadata.twitter_quote_tweet_url;
    }
  }

  // Add geo/place tagging
  if (metadata?.twitter_place_id) {
    tweetPayload.geo = {
      place_id: metadata.twitter_place_id,
    };
  }

  // Add for super followers only
  if (metadata?.twitter_for_super_followers_only) {
    tweetPayload.for_super_followers_only = true;
  }

  // Add DM deep link
  if (metadata?.twitter_dm_deep_link && !tweetText.includes(metadata.twitter_dm_deep_link)) {
    tweetPayload.text = `${tweetText}\n\n${metadata.twitter_dm_deep_link}`;
  }

  console.log("Twitter: Creating tweet with settings:", {
    hasMedia: mediaIds.length > 0,
    hasReply: !!metadata?.twitter_reply_to_tweet_id,
    hasQuote: !!metadata?.twitter_quote_tweet_url,
    threadMode: metadata?.twitter_thread_mode,
  });

  // ─────────────────────────────────────────────────────────────────────
  // Thread Mode: Split long tweets into multiple tweets
  // ─────────────────────────────────────────────────────────────────────
  if (metadata?.twitter_thread_mode && tweetText.length > 280) {
    console.log("Twitter: Thread mode enabled, splitting into multiple tweets...");

    const tweetChunks = splitIntoTweets(tweetText, 280);
    const numberedTweets = addThreadNumbers(tweetChunks);

    console.log(`Twitter: Split into ${numberedTweets.length} tweets`);

    let previousTweetId: string | null = metadata?.twitter_reply_to_tweet_id || null;
    let firstTweetId: string | null = null;
    let firstTweetUrl: string | null = null;

    for (let i = 0; i < numberedTweets.length; i++) {
      const tweetContent = numberedTweets[i];
      const isFirstTweet = i === 0;

      const threadTweetPayload: Record<string, unknown> = {
        text: tweetContent,
      };

      // Add media only to the first tweet
      if (isFirstTweet && mediaIds.length > 0) {
        const mediaPayload: Record<string, unknown> = {
          media_ids: mediaIds,
        };
        if (metadata?.twitter_tagged_user_ids && metadata.twitter_tagged_user_ids.length > 0) {
          mediaPayload.tagged_user_ids = metadata.twitter_tagged_user_ids;
        }
        threadTweetPayload.media = mediaPayload;
      }

      // Add reply settings only to first tweet
      if (isFirstTweet && metadata?.twitter_reply_settings && metadata.twitter_reply_settings !== "everyone") {
        const replySettingsMap: Record<string, string> = {
          following: "following",
          mentionedUsers: "mentionedUsers",
          subscribers: "following",
          verified: "mentionedUsers",
        };
        const mappedSetting = replySettingsMap[metadata.twitter_reply_settings];
        if (mappedSetting) {
          threadTweetPayload.reply_settings = mappedSetting;
        }
      }

      // Make subsequent tweets replies to the previous tweet
      if (previousTweetId) {
        threadTweetPayload.reply = {
          in_reply_to_tweet_id: previousTweetId,
        };
      }

      // Add quote tweet only to first tweet
      if (isFirstTweet && metadata?.twitter_quote_tweet_url) {
        const tweetIdMatch = metadata.twitter_quote_tweet_url.match(/status\/(\d+)/);
        if (tweetIdMatch) {
          threadTweetPayload.quote_tweet_id = tweetIdMatch[1];
        } else if (/^\d+$/.test(metadata.twitter_quote_tweet_url)) {
          threadTweetPayload.quote_tweet_id = metadata.twitter_quote_tweet_url;
        }
      }

      // Add geo only to first tweet
      if (isFirstTweet && metadata?.twitter_place_id) {
        threadTweetPayload.geo = {
          place_id: metadata.twitter_place_id,
        };
      }

      console.log(`Twitter: Posting thread tweet ${i + 1}/${numberedTweets.length}...`);

      const threadTweetResponse = await fetch("https://api.twitter.com/2/tweets", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(threadTweetPayload),
      });

      const threadTweetData = await threadTweetResponse.json();

      if (!threadTweetResponse.ok) {
        console.error(`Twitter: Thread tweet ${i + 1} failed:`, threadTweetData);
        if (firstTweetId) {
          return {
            id: firstTweetId,
            url: firstTweetUrl || undefined,
          };
        }
        throw new Error(`Twitter thread failed at tweet ${i + 1}: ${threadTweetData.detail || threadTweetData.title || "Unknown error"}`);
      }

      const newTweetId = threadTweetData.data?.id;
      previousTweetId = newTweetId;

      if (isFirstTweet) {
        firstTweetId = newTweetId;
        firstTweetUrl = username ? `https://x.com/${username}/status/${newTweetId}` : `https://x.com/i/status/${newTweetId}`;
      }

      // Small delay between tweets to avoid rate limiting
      if (i < numberedTweets.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }

    console.log(`Twitter: Thread posted successfully! ${numberedTweets.length} tweets. First tweet: ${firstTweetUrl}`);

    return {
      id: firstTweetId || undefined,
      url: firstTweetUrl || undefined,
    };
  }

  // ─────────────────────────────────────────────────────────────────────
  // Standard single tweet posting
  // ─────────────────────────────────────────────────────────────────────
  console.log("Twitter: Tweet payload preview:", JSON.stringify(tweetPayload).substring(0, 500));

  const tweetResponse = await fetch("https://api.twitter.com/2/tweets", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(tweetPayload),
  });

  const tweetData = await tweetResponse.json();
  console.log("Twitter: Tweet response status:", tweetResponse.status);

  if (!tweetResponse.ok) {
    console.error("Twitter: Tweet creation failed:", tweetData);

    if (tweetResponse.status === 401) {
      throw new Error("Twitter authentication expired. Please reconnect your Twitter/X account.");
    }
    if (tweetResponse.status === 403) {
      const errorDetail = tweetData.detail || tweetData.errors?.[0]?.message || "";
      if (errorDetail.toLowerCase().includes("duplicate")) {
        throw new Error("Twitter rejected this tweet as a duplicate. Please modify the content.");
      }
      if (errorDetail.toLowerCase().includes("credit") || errorDetail.toLowerCase().includes("enrolled account")) {
        throw new Error("Twitter/X API credits exhausted — your X Developer account has no remaining credits. Please upgrade your plan at developer.x.com to continue posting.");
      }
      throw new Error(`Twitter permission denied: ${errorDetail}`);
    }
    if (tweetData.errors) {
      throw new Error(`Twitter API error: ${tweetData.errors[0]?.message || JSON.stringify(tweetData.errors)}`);
    }
    throw new Error(`Twitter API error: ${tweetData.detail || tweetData.title || "Unknown error"}`);
  }

  const tweetId = tweetData.data?.id;
  const tweetUrl = username ? `https://x.com/${username}/status/${tweetId}` : `https://x.com/i/status/${tweetId}`;

  console.log(`Twitter: Tweet created successfully! URL: ${tweetUrl}`);

  return {
    id: tweetId,
    url: tweetUrl,
  };
}

// ┌─────────────────────────────────────────────────────────────────────────┐
// │ 5.10 YOUTUBE                                                            │
// └─────────────────────────────────────────────────────────────────────────┘

/**
 * The CDN origins Postora is willing to read a media file from.
 *
 * The list is built from the running configuration, so a deployment that
 * moves its storage or its CDN keeps working. The storage host comes from
 * `SUPABASE_URL`, and the CDN origin comes from the admin-configured
 * `cdn_storage` setting.
 *
 * A media host that is not on this list never receives a request: the check
 * runs before the first byte is asked for, and again for every redirect hop.
 */
async function approvedMediaHostSet(supabase: SupabaseClient): Promise<Set<string>> {
  const origins: string[] = [];
  try {
    const { data: cdnSetting } = await supabase
      .from("app_settings")
      .select("value")
      .eq("key", "cdn_storage")
      .maybeSingle();
    const serverUrl = (cdnSetting?.value as { openinary?: { serverUrl?: string } } | null)?.openinary?.serverUrl;
    if (typeof serverUrl === "string") origins.push(serverUrl);
  } catch (error) {
    console.warn("[process-post] cdn_storage read failed for the media host policy:", redactProviderText(error));
  }
  return approvedMediaHosts({ supabaseUrl: publicSupabaseUrl(), cdnOrigins: origins });
}

/**
 * The message a YouTube upload refusal becomes.
 *
 * The wording matters as much as the branch: a refusal that needs a human
 * must never read like "safe to try again", because trying again could put a
 * second video on the customer's channel.
 */
function youtubeUploadRefusalMessage(refusal: YoutubeUploadRefusal): string {
  switch (refusal) {
    case "reconcile_required":
      return youtubeUploadPublicMessage(YOUTUBE_UPLOAD_REASON.reconcile);
    case "content_changed":
      return youtubeUploadPublicMessage(YOUTUBE_UPLOAD_REASON.superseded);
    case "lease_held":
      return youtubeUploadPublicMessage(YOUTUBE_UPLOAD_REASON.lease_conflict);
    case "account_not_usable":
      return youtubeUploadPublicMessage(YOUTUBE_UPLOAD_REASON.account_unusable);
    case "media_not_owned":
      return youtubeUploadPublicMessage(YOUTUBE_UPLOAD_REASON.media_unavailable);
    case "post_not_found":
      return youtubeUploadPublicMessage(YOUTUBE_UPLOAD_REASON.not_found);
    case "invalid_size":
      return youtubeUploadPublicMessage(YOUTUBE_UPLOAD_REASON.media_unavailable);
    case "stale_attempt":
      return youtubeUploadPublicMessage(YOUTUBE_UPLOAD_REASON.stale_attempt);
    case "post_superseded":
      return youtubeUploadPublicMessage(YOUTUBE_UPLOAD_REASON.superseded);
    case "session_expired":
      return youtubeUploadPublicMessage(YOUTUBE_UPLOAD_REASON.expired);
    case "too_many_continuations":
      return youtubeUploadPublicMessage(YOUTUBE_UPLOAD_REASON.reconcile);
    case "channel_may_have_published":
      // The channel may already hold a video of this post, so the refusal
      // reads like the reconcile it is: a human has to look before anything is
      // sent again.
      return youtubeUploadPublicMessage(YOUTUBE_UPLOAD_REASON.reconcile);
    case "already_published":
      // The channel holds a video of this post from an earlier attempt. A new
      // attempt is a new publication, and publishing it here would put a
      // second video of the same post on the channel.
      return youtubeUploadPublicMessage(YOUTUBE_UPLOAD_REASON.already_published);
    default:
      return youtubeUploadPublicMessage(YOUTUBE_UPLOAD_REASON.unknown);
  }
}

/**
 * The message an upload outcome becomes.
 *
 * The three cases the protocol keeps apart are three different messages: one
 * that says the upload never started and is safe to try again, one that says
 * it can continue where it stopped, and one that says a human has to look.
 */

/**
 * Admits the durable upload session and takes it for this worker.
 *
 * The admission creates the private session AND the public pending row in one
 * transaction, before the provider is contacted at all. That is what closes
 * the window where a post had a pending row that no continuation could claim.
 *
 * The session is admitted first and claimed second, and the pair is tried
 * twice: a session whose provider session expired between the two calls is
 * reopened by the second round, and a session that was reopened is claimed
 * with the same lease.
 *
 * The admission commits the public pending row together with the session, so
 * a claim that THROWS after the admission leaves that row behind. The throw
 * is converted into an owned failure that carries the row id: the generic
 * failure writer must not record a second row beside it.
 */
export async function openYoutubeUploadSession(
  store: ReturnType<typeof createSupabaseYoutubeUploadSessionStore>,
  input: Parameters<ReturnType<typeof createSupabaseYoutubeUploadSessionStore>["admit"]>[0],
  leaseToken: string,
  leaseMs: number,
): Promise<{
  record: Awaited<ReturnType<typeof store.claim>>["record"];
  refused: YoutubeUploadRefusal | null;
  platformPostId: string | null;
}> {
  let platformPostId: string | null = null;
  try {
    for (let round = 0; round < 2; round += 1) {
      const opened = await store.admit(input);
      platformPostId = opened.platformPostId ?? platformPostId;
      if (opened.refused) return { record: null, refused: opened.refused, platformPostId };
      if (!opened.record) return { record: null, refused: "post_not_found", platformPostId };

      const claimed = await store.claim({
        sessionId: opened.record.id,
        leaseToken,
        leaseMs,
      });
      // The pending row id is the one the session was FIRST admitted with: a
      // reopened session is admitted again without one, and the row the upload
      // settles is still the row the first admission created.
      if (!claimed.refused) return { ...claimed, platformPostId };
      if (claimed.refused !== "session_expired") return { ...claimed, platformPostId };
    }
  } catch (error) {
    // The admission commits the session AND the public pending row in one
    // transaction, so a claim that THROWS after the admission (an RPC or a
    // transport failure) leaves that row behind. The generic failure writer
    // must not record a second row beside it, and the recovery owns the one
    // the admission made.
    if (platformPostId) {
      throw uploadOwnedFailure(
        "The upload session could not be taken after its row was created; the upload recovery owns the row.",
        { platformPostId },
      );
    }
    throw error;
  }
  return { record: null, refused: "session_expired", platformPostId };
}

// The settlement of an upload, and what it hands to the outer loop, live in
// ./youtubeUploadHandoff.ts: a settlement that was not recorded leaves the row
// open, and the post has to stay processing until the recovery settles it.


/**
 * How large a thumbnail may be.
 *
 * A thumbnail is an image for a video, and the provider refuses anything that
 * is not one. The bound is here so a host that answers with a stream of any
 * size cannot fill the worker's memory.
 */
const THUMBNAIL_MAX_BYTES = 10 * 1024 * 1024;

/**
 * The boundary of the YouTube follow-ups.
 *
 * The thumbnail is read from the URL the customer gave, and the read is
 * bounded by what is left of the worker: a host that accepts the connection
 * and then stops sending must not hold the worker, because the worker is the
 * only thing that may settle the outcome.
 *
 * The read also goes through the media host policy: only HTTPS, only a host
 * Postora reviewed, and every redirect hop checked again before it is made. A
 * thumbnail that does not come from a reviewed host is not read at all: the
 * worker must never be talked into fetching an internal address.
 *
 * The budget is asked for EVERY follow-up, not once for both of them, so the
 * second one is skipped rather than started when the worker has already run
 * out of time.
 */
const YOUTUBE_FORCE_SSL_SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";

function accountHasYoutubeCaptionScope(accountMetadata: unknown): boolean {
  if (!accountMetadata || typeof accountMetadata !== "object" || Array.isArray(accountMetadata)) {
    return false;
  }
  const scopes = (accountMetadata as Record<string, unknown>).granted_scopes;
  return Array.isArray(scopes) && scopes.some((scope) => scope === YOUTUBE_FORCE_SSL_SCOPE);
}

function extractYoutubeCaptionFollowUp(
  metadata: Record<string, unknown> | PlatformMetadata | null | undefined,
): YoutubeCaptionFollowUpInput | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return null;
  }
  const raw = (metadata as Record<string, unknown>).youtube_caption;
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    return {
      language: typeof record.language === "string" ? record.language : "",
      name: typeof record.name === "string" ? record.name : "\0",
      format: (record.format === "srt" || record.format === "vtt" ? record.format : "") as "srt" | "vtt",
      content: typeof record.content === "string" ? record.content : "",
    };
  }
  return {
    language: "",
    name: "",
    format: "" as "srt" | "vtt",
    content: "",
  };
}

function youtubeFollowUpDeps(
  mediaHosts: Set<string>,
  canWrite: () => Promise<boolean>,
  supabase: SupabaseClient,
  options?: {
    userId?: string;
    hasCaptionScope?: () => boolean;
  },
): YoutubeFollowUpDeps {
  const rpcWithTimeout = async (fn: string, params: Record<string, unknown>) =>
    await supabase.rpc(fn, params).abortSignal(
      AbortSignal.timeout(followUpTimeoutMs(WORKER_STARTED_AT_MS, Date.now())),
    );
  return {
    fetchImpl: fetch,
    canWrite,
    async downloadThumbnail(url, timeoutMs) {
      const response = await fetchApprovedMedia(
        url,
        { method: "GET", signal: AbortSignal.timeout(timeoutMs) },
        mediaHosts,
        fetch,
      );
      if (!response.ok) {
        throw new Error(`The thumbnail host answered with ${response.status}.`);
      }
      const bytes = await readBoundedBytes(response, THUMBNAIL_MAX_BYTES, { requireExact: false });
      const mimeType = (response.headers.get("content-type") ?? "image/jpeg")
        .split(";")[0]
        .trim();
      return { blob: new Blob([bytes], { type: mimeType }), mimeType };
    },
    budgetMs: () => followUpTimeoutMs(WORKER_STARTED_AT_MS, Date.now()),
    debitWriteBudget: async (units = YOUTUBE_PLAYLIST_INSERT_UNIT_COST) =>
      (await debitYouTubeWriteBudget({
        rpc: rpcWithTimeout,
        units,
      })).allowed,
    hasCaptionScope: options?.hasCaptionScope ?? (() => false),
    checkCaptionUploadAllowance: async () => {
      if (!options?.userId) return false;
      const res = await checkCaptionUploadCounter({
        rpc: rpcWithTimeout,
        userId: options.userId,
      });
      return res.ok;
    },
  };
}

/**
 * Binds the database and the provider to the continuation's port contract.
 *
 * The ports are the boundary: everything the continuation reads or writes goes
 * through them, so the worker itself never touches the database and never
 * learns a provider's URL.
 */
/**
 * The workspaces a post publishes into.
 *
 * The authority is the post's own target accounts, never the media row: a
 * partner media file may be read when its workspace is one of them. When the
 * post names no account selection, every account of the owner is a target,
 * the way the publish run resolves its accounts.
 */
async function loadPostTargetWorkspaceIds(
  supabase: SupabaseClient,
  postId: string,
): Promise<ReadonlySet<string>> {
  const { data: postRow, error: postError } = await supabase
    .from("posts")
    .select("user_id, metadata")
    .eq("id", postId)
    .maybeSingle();
  if (postError || !postRow) return new Set<string>();
  const metadata = (postRow.metadata ?? {}) as Record<string, unknown>;
  const selected = Array.isArray(metadata.selected_account_ids)
    ? metadata.selected_account_ids.filter((value): value is string => typeof value === "string")
    : [];
  let query = supabase
    .from("social_accounts")
    .select("workspace_id")
    .eq("user_id", String(postRow.user_id));
  if (selected.length > 0) {
    query = query.in("id", selected);
  }
  const { data: targetAccounts } = await query;
  return new Set(
    (targetAccounts ?? [])
      .map((row: { workspace_id?: string | null }) => row.workspace_id)
      .filter((workspaceId): workspaceId is string => typeof workspaceId === "string" && workspaceId.length > 0),
  );
}

function buildYoutubeContinuationPorts(
  supabase: SupabaseClient,
  store: ReturnType<typeof createSupabaseYoutubeUploadSessionStore>,
  mediaHosts: Set<string>,
  deadlineMs: number,
  postId: string,
): YoutubeContinuationPorts {
  return {
    async loadPost(id) {
      const { data } = await supabase
        .from("posts")
        .select("id, user_id, status, processing_started_at, metadata, media_file_ids")
        .eq("id", id)
        .maybeSingle();
      if (!data) return null;
      const metadata = (data.metadata ?? {}) as Record<string, unknown>;
      const selected = Array.isArray(metadata.selected_account_ids)
        ? metadata.selected_account_ids.filter((value): value is string => typeof value === "string")
        : [];
      const thumbnail = await resolveYoutubeThumbnail({
        supabase,
        loadOwnedMedia: async (mediaId, ownerId) => {
          const { data: file, error } = await supabase
            .from("media_files")
            .select("*")
            .eq("id", mediaId)
            .eq("user_id", ownerId)
            .maybeSingle();
          return error
            ? { ok: false as const, reason: "read_error" as const }
            : { ok: true as const, row: file as MediaFileRow | null };
        },
        allowedWorkspaceIds: await loadPostTargetWorkspaceIds(supabase, id),
        mediaHosts,
      }, String(data.user_id), metadata);
      return {
        id: String(data.id),
        userId: String(data.user_id),
        status: String(data.status),
        processingStartedAt: typeof data.processing_started_at === "string" ? data.processing_started_at : null,
        selectedAccountIds: selected,
        mediaFileIds: Array.isArray(data.media_file_ids)
          ? data.media_file_ids.filter((value): value is string => typeof value === "string")
          : [],
        thumbnailUrl: thumbnail.ok ? thumbnail.url : null,
        firstComment: typeof metadata.youtube_first_comment === "string" ? metadata.youtube_first_comment : null,
        playlistId: typeof metadata.youtube_playlist_id === "string" && metadata.youtube_playlist_id.trim().length > 0
          ? metadata.youtube_playlist_id.trim()
          : null,
        caption: extractYoutubeCaptionFollowUp(metadata),
        metadata,
      };
    },

    async loadAccount(accountId) {
      const { data } = await supabase
        .from("social_accounts")
        .select("id, user_id, platform, is_active, platform_user_id, access_token, refresh_token, token_expires_at, account_metadata, needs_reauth")
        .eq("id", accountId)
        .maybeSingle();
      if (!data) return null;
      const metadata = (data.account_metadata ?? {}) as Record<string, unknown>;

      // The token is refreshed the way the publishing path refreshes it.
      //
      // A continuation starts long after the publish did, and a token that
      // expired in between turns a resumable upload into a refusal that says
      // nothing about the video. The receipt-only recovery does NOT come here:
      // it settles a stored receipt and never talks to the provider.
      const token = await refreshYoutubeAccessToken({
        supabase,
        account: {
          id: String(data.id),
          accessToken: typeof data.access_token === "string" ? data.access_token : null,
          refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : null,
          tokenExpiresAt: typeof data.token_expires_at === "string" ? data.token_expires_at : null,
          needsReauth: data.needs_reauth === true || metadata.needs_reauth === true,
        },
      });

      const usableToken = youtubeCredentialRefusalReason(token.accessToken, token.expiresAt)
        ? null
        : token.accessToken;
      const needsReauth = data.needs_reauth === true || metadata.needs_reauth === true || token.needsReauth;
      return {
        id: String(data.id),
        userId: String(data.user_id),
        channelId: String(data.platform_user_id ?? ""),
        platform: String(data.platform),
        isActive: data.is_active !== false,
        accessToken: usableToken,
        tokenRefreshPending: usableToken === null && token.reason !== null && !needsReauth,
        needsReauth,
        hasCaptionScope: accountHasYoutubeCaptionScope(metadata),
      };
    },

    async loadMedia(mediaFileId, expectedOwnerId) {
      const { data, error } = await supabase
        .from("media_files")
        .select("id, user_id, current_object_version, file_path, storage_bucket, mime_type, scan_state, file_size, workspace_id")
        .eq("id", mediaFileId)
        .eq("user_id", expectedOwnerId)
        .maybeSingle();
      if (error) throw new Error("YouTube media lookup failed");
      if (!data) return null;
      return {
        id: String(data.id),
        userId: String(data.user_id),
        currentObjectVersion: data.current_object_version === null || data.current_object_version === undefined
          ? null
          : Number(data.current_object_version),
        // The size of the file as it is now. A resumed upload has to send the
        // file the offset was established for, so the size is compared with
        // the total the session persisted.
        fileSize: data.file_size === null || data.file_size === undefined
          ? null
          : Number(data.file_size),
        filePath: String(data.file_path),
        // The bucket is part of the file's identity: a signed URL is only
        // made for the bucket the object is actually in.
        storageBucket: String(data.storage_bucket ?? ""),
        // The workspace the file belongs to. The partner API writes its media
        // under the workspace's prefix, and that prefix is what the resolver
        // checks before it signs the object.
        workspaceId: typeof data.workspace_id === "string" ? data.workspace_id : null,
        mimeType: typeof data.mime_type === "string" ? data.mime_type : null,
        // The shared sendability rule reads this. A resumed upload refuses a
        // file that is still being scanned or that was rejected, exactly as
        // every other send path does.
        scanState: typeof data.scan_state === "string" ? data.scan_state : null,
      };
    },

    async claimSession(id, token, leaseMs) {
      return await store.claim({ sessionId: id, leaseToken: token, leaseMs });
    },

    async createSource({ media }) {
      // The source is rebuilt the way publishing builds it: from the file's own
      // bucket and from the provider rows that match its CURRENT content
      // version. A hard-coded bucket or a stale provider row would upload
      // bytes that are not the video the post names.
      //
      // The workspace read authority is the post's own target workspaces,
      // read from the post's accounts -- never from the media row, which the
      // owner may have rewritten after the admission to name another
      // workspace's partner media.
      const allowedWorkspaceIds = await loadPostTargetWorkspaceIds(supabase, postId);
      return await createOwnedVideoSource({
        supabase,
        file: {
          id: media.id,
          userId: media.userId,
          filePath: media.filePath,
          storageBucket: media.storageBucket,
          workspaceId: media.workspaceId,
          mimeType: media.mimeType,
          currentObjectVersion: media.currentObjectVersion,
          fileSize: media.fileSize,
        },
        allowedWorkspaceIds,
        mediaHosts,
      });
    },

    async runUpload({ record, leaseToken: token, accessToken, source, totalBytes, mimeType, deadlineMs: uploadDeadlineMs }) {
      return await runResumableVideoUpload({
        fetchImpl: fetch,
        store,
        session: record,
        leaseToken: token,
        accessToken,
        source,
        totalBytes,
        // The type of the video, as the media library knows it. The chunks
        // are declared with it, so a resumed upload declares the type the
        // first upload declared: a MOV or a WebM that is resumed as an MP4
        // is refused by the provider.
        mimeType: mimeType ?? "video/mp4",
        // The deadline is the LEASE the claim granted, and never past the
        // worker's own budget. The worker may not write after its lease
        // ended -- another worker may already own the session -- and it may
        // not outlive the request either.
        deadlineMs: Math.min(uploadDeadlineMs, deadlineMs),
        now: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        uploadUrl: buildYoutubeUploadUrl(
          // The settings the approved request was made with. A session that
          // was admitted but never opened a provider session is opened with
          // the SAME request: the same parts, and the same subscriber
          // notification the customer chose.
          record.uploadSettings,
        ),
        // The video resource the publish sent, kept on the session. A session
        // that was admitted but never opened a provider session is opened
        // with the same resource, so the video is the one the customer asked
        // for.
        uploadBody: record.uploadBody ?? {},
        // The live state is asked about before the provider is written to.
        effectAuthority: async () =>
          await store.effectAuthority({ sessionId: record.id, leaseToken: token }),
      });
    },

    async settleUpload(args) {
      // The settlement is fenced to the worker that still owns the session,
      // and the public row and the parent rollup are settled together. A
      // worker that lost its lease settles nothing.
      const settled = await store.settle({
        sessionId: args.sessionId,
        leaseToken: args.leaseToken,
        status: args.status,
        videoId: args.videoId ?? null,
        errorMessage: args.errorMessage ?? null,
        responseData: args.responseData ?? {},
      });
      if (!settled.settled) {
        console.error(
          `[youtube] the upload outcome was not recorded: ${settled.refused ?? "unknown"}`,
        );
      } else {
        await scrubSettledPostCaptionForPost(supabase, postId);
      }
      return settled;
    },

    async completeReceipt(args) {
      // Fenced by the session lease in complete_youtube_upload_session. A
      // stale worker cannot persist a receipt and therefore cannot project it.
      try {
        return await store.complete({
          sessionId: args.sessionId,
          leaseToken: args.leaseToken,
          videoId: args.videoId,
        });
      } catch (error) {
        console.warn("[youtube] a probed receipt could not be persisted:", redactProviderText(error));
        return false;
      }
    },

    async probeReceipt(args) {
      // The protocol's status-only step: a zero-byte PUT with the exact total
      // in Content-Range, manual redirects, host allowlist and bounded body and
      // deadline. It can only find a receipt that already exists; it can never
      // re-enter the upload, so an unproven session sends no video byte.
      const uri = args.record.sessionUri;
      if (!uri) return { videoId: null };
      try {
        const status = await probeResumableUploadStatus({
          fetchImpl: fetch,
          sessionUri: uri,
          accessToken: args.accessToken,
          totalBytes: args.record.totalBytes,
          deadlineMs: args.deadlineMs,
          now: () => Date.now(),
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        }, args.record.bytesSent, args.record.bytesSent);
        return status.kind === "accepted" && /^[A-Za-z0-9_-]{6,64}$/.test(status.videoId)
          ? { videoId: status.videoId }
          : { videoId: null };
      } catch {
        // An unreadable probe is not a receipt. No byte was sent.
        return { videoId: null };
      }
    },

    async projectReceipt(args) {
      // The SQL RPC owns this transition atomically: it reads the durable
      // video id and settles the result row in one fenced operation. There is
      // no second read/replace of platform_posts here: a separate update keyed
      // only by row id could overwrite a newer attempt's response data. For a
      // resumed receipt no follow-up outcome was observed by this worker, so
      // absent evidence renders as honest unknown rather than a fabricated
      // success or a stale overwrite.
      const projected = await store.projectReceipt({ sessionId: args.sessionId });
      if (projected.settled) {
        await scrubSettledPostCaptionForPost(supabase, postId);
      }
      return projected;
    },

    async followUps(args) {
      // The run that created the video does the follow-ups. A run that
      // inherited the receipt never reaches here, so a first comment is never
      // posted twice.
      return await runYoutubeFollowUps(
        {
          videoId: args.videoId,
          channelId: args.channelId,
          accessToken: args.accessToken,
          thumbnailUrl: args.post.thumbnailUrl,
          firstComment: args.post.firstComment,
          playlistId: args.post.playlistId ?? null,
          caption: args.post.caption ?? extractYoutubeCaptionFollowUp(args.post.metadata),
        },
        youtubeFollowUpDeps(
          mediaHosts,
          async () => (await store.effectAuthority({
            sessionId: args.sessionId,
            leaseToken: args.leaseToken,
          })).authorized,
          supabase,
          {
            userId: args.post.userId,
            hasCaptionScope: () => args.hasCaptionScope === true,
          },
        ),
      );
    },

    async effectAuthority(args) {
      // The live state, read under the database's own locks: the attempt, the
      // post status, the content fence, the authorised target and the media.
      return await store.effectAuthority({
        sessionId: args.sessionId,
        leaseToken: args.leaseToken,
      });
    },

    async recoverFanout(args) {
      // The closure is derived from the database and it only happens when the
      // attempt's scope is complete. A destination that never started leaves
      // an explicit terminal state behind instead.
      return await store.recoverFanout({
        sessionId: args.sessionId,
        leaseToken: args.leaseToken ?? null,
      });
    },

    now: () => Date.now(),
  };
}

/**
 * The message a terminal continuation failure answers with.
 *
 * A failed continuation released the session for good: the row was settled and
 * nothing is going to look at it again. The public sentence for an answer that
 * could not be classified promises a check that is never coming, so a terminal
 * failure with that reason answers with the reconcile sentence instead -- the
 * same one the settled public row carries.
 *
 * The REASON is not changed. It stays the code the caller matches on, and it
 * stays the code that says the outcome is uncertain.
 */
function youtubeTerminalFailureMessage(reason: ContinuationResult["reason"]): string {
  if (reason === YOUTUBE_UPLOAD_REASON.unknown) {
    return youtubeUploadPublicMessage(YOUTUBE_UPLOAD_REASON.reconcile);
  }
  return youtubeUploadPublicMessage(reason);
}

/**
 * The answer the worker gives the reconciler.
 *
 * It carries a reason code and the public message, never provider text and
 * never the session URI.
 */
export function youtubeContinuationResponse(result: ContinuationResult): Response {
  if (result.status === "completed") {
    return createJsonResponse({
      success: true,
      status: "completed",
      reason: result.reason,
      video_id: result.videoId ?? null,
    });
  }
  if (result.status === "pending") {
    return createJsonResponse({
      success: true,
      status: "processing",
      reason: result.reason,
      next_check_at: result.nextCheckAt ?? null,
    });
  }
  // The reason code travels with the error.
  //
  // The reconciler and the other callers match on the CODE, not on the
  // message: a lease conflict, a reconciliation requirement and a failed
  // upload are three different things, and a caller that only has the
  // sentence has to guess which one it is.
  if (result.status === "refused") {
    // Nothing was sent to the provider, so a refusal is safe to repeat: the
    // next reconciler pass looks again.
    return createJsonResponse(
      { error: youtubeUploadPublicMessage(result.reason), reason: result.reason },
      503,
    );
  }
  return createJsonResponse(
    { error: youtubeTerminalFailureMessage(result.reason), reason: result.reason },
    500,
  );
}

/**
 * Carries a YouTube upload on.
 *
 * The reconciler claims the session and calls this. The dispatch carried the
 * session id and the claim token; the session URI is read here, from the
 * private table, with that token. It never appears in the response.
 *
 * The work is bounded: one session, one attempt, one lease. A receipt that
 * already exists is projected onto the public row without reading any media
 * and without calling the provider.
 */
async function handleYoutubeUploadContinuation(
  supabase: SupabaseClient,
  postId: string,
  sessionId: string,
  leaseToken: string,
  attemptStartedAt: string | null,
): Promise<Response> {
  const store = createSupabaseYoutubeUploadSessionStore(supabase);
  const mediaHosts = await approvedMediaHostSet(supabase);
  const deadlineMs = workerPublishDeadline(WORKER_STARTED_AT_MS);

  const result = await continueYoutubeUpload(
    buildYoutubeContinuationPorts(supabase, store, mediaHosts, deadlineMs, postId),
    {
      postId,
      sessionId,
      leaseToken,
      attemptStartedAt,
    },
  );

  console.log(`[youtube] continuation ${result.status} (${result.reason})`);
  return youtubeContinuationResponse(result);
}

/**
 * Post to YouTube (video uploads, Shorts)
 *
 * The upload is native and resumable. The video is written in bounded
 * chunks, the provider's answer is asked for after every write that did not
 * answer, and the whole state of the upload is kept in a private, leased
 * session row. That is what makes a second video on the customer's channel
 * impossible: a receipt that already exists is used instead of an upload, and
 * a session that may have been accepted by the provider is left for a human
 * instead of being written again.
 */
async function postToYouTube(
  account: SocialAccount,
  post: PostData,
  mediaUrls: string[],
  mediaFiles: MediaFile[],
  supabase: SupabaseClient,
  attemptStartedAt: string | null,
  targetAccountIds: string[],
): Promise<PlatformPostResult> {
  // The credential is checked BEFORE the admission.
  //
  // The refresh that runs before the publish may have failed, and the token it
  // left behind may be expired. An expired token reaches the provider as a
  // refusal that says nothing about the video, so it is refused here instead:
  // no session is admitted for an upload that cannot start, and the customer
  // is told the same thing the provider would have said.
  //
  // The continuation requires the same of the token it uses, and the rule
  // lives in one place.
  const credentialRefusal = youtubeCredentialRefusalReason(account.access_token, account.token_expires_at);
  if (credentialRefusal) {
    throw new Error(youtubeUploadPublicMessage(credentialRefusal));
  }
  const accessToken = account.access_token;

  // YouTube only supports video uploads
  const videoIndex = mediaUrls.findIndex((url) => isVideoUrl(url));
  const videoUrl = videoIndex >= 0 ? mediaUrls[videoIndex] : null;

  if (!videoUrl) {
    throw new Error("YouTube requires a video file. Please upload a video to post to YouTube.");
  }

  // The media urls are built in the same order as the media files, so the
  // video's own file is the one the durable session is fenced on.
  const videoFile = videoIndex >= 0 ? mediaFiles[videoIndex] : undefined;

  // Get YouTube settings from metadata
  const metadata = post.metadata;
  // A queued post written before the explicit-declaration rule must not be
  // published on an implicit `false`. Refuse before any session or byte read.
  assertNativeYoutubeDeclarations(metadata);
  const isShort = metadata?.youtube_video_type === "short";
  const title = resolveYouTubeVideoTitle({
    title: metadata?.youtube_title,
    caption: post.caption,
    videoType: isShort ? "short" : "video",
  });

  // The copy YouTube publishes: the creator's own copy for YouTube, then the
  // description, then the master copy of the post.
  const description = resolvePlatformCaption("youtube", post.caption, metadata);
  const tags = metadata?.youtube_tags || [];
  const privacyStatus = effectiveYoutubePrivacy(metadata);

  // DEBUG: Log tags to verify they are being received correctly
  console.log(`[YouTube Debug] Raw metadata.youtube_tags:`, JSON.stringify(metadata?.youtube_tags));
  console.log(`[YouTube Debug] Processed tags array:`, JSON.stringify(tags));
  console.log(`[YouTube Debug] Tags type: ${typeof tags}, Is Array: ${Array.isArray(tags)}, Length: ${tags.length}`);

  const firstComment = metadata?.youtube_first_comment;

  console.log(`YouTube upload - type: ${isShort ? "Short" : "Video"}, title: ${title}, privacy: ${privacyStatus}`);

  // ─────────────────────────────────────────────────────────────────────
  // The media host policy.
  //
  // The video is read over the network, so the host it is read from has to
  // be one Postora reviewed. The check runs BEFORE the first request, so an
  // unapproved host never receives one, and the source checks every redirect
  // hop again.
  // ─────────────────────────────────────────────────────────────────────
  const mediaHosts = await approvedMediaHostSet(supabase);
  // A media-id thumbnail is resolved through the owner-bound media contract;
  // an external URL is accepted only from an approved HTTPS host.
  const thumbnailIntake = await resolveYoutubeThumbnail({
    supabase,
    loadOwnedMedia: async (id, ownerId) => {
      const { data, error } = await supabase
        .from("media_files")
        .select("*")
        .eq("id", id)
        .eq("user_id", ownerId)
        .maybeSingle();
      return error
        ? { ok: false as const, reason: "read_error" as const }
        : { ok: true as const, row: data as MediaFileRow | null };
    },
    allowedWorkspaceIds: await loadPostTargetWorkspaceIds(supabase, post.id),
    mediaHosts,
  }, post.user_id, metadata);
  const thumbnailUrl = thumbnailIntake.ok ? thumbnailIntake.url : null;
  const readUrl = youtubeStorageReadUrl(videoUrl);
  if (!isApprovedMediaUrl(readUrl, mediaHosts)) {
    throw new Error(youtubeUploadPublicMessage(YOUTUBE_UPLOAD_REASON.media_origin_not_approved));
  }

  // ─────────────────────────────────────────────────────────────────────
  // Step 1: The video is read a chunk at a time, so only its size and its
  // type are asked for. The file itself is never held whole.
  // ─────────────────────────────────────────────────────────────────────
  const source = await createVideoByteSource({
    url: readUrl,
    mimeType: videoFile?.mime_type ?? null,
    declaredSize: videoFile?.file_size ?? null,
    approvedHosts: mediaHosts,
  });
  const mimeType = source.mimeType;
  const videoSize = source.size;

  console.log(`YouTube: Video ready, size=${videoSize}, mimeType=${mimeType}`);

  // ─────────────────────────────────────────────────────────────────────
  // Step 2: The request the provider is asked to create.
  // ─────────────────────────────────────────────────────────────────────
  // The request is built by the YouTube provider adapter so the fields that
  // the YouTube Data API actually accepts are the ones that get sent.
  const uploadRequest = buildYoutubeUploadRequest({
    metadata,
    title,
    description,
    tags,
  });

  // ─────────────────────────────────────────────────────────────────────
  // Step 3: The durable session.
  //
  // The admission creates the private session AND the public pending row in
  // one transaction, before the provider is contacted at all. It holds the
  // provider's resumable session URI, the confirmed offset and the video id.
  // It is private to the service role, so the URI never reaches a log line, a
  // telemetry event or a client response.
  // ─────────────────────────────────────────────────────────────────────
  const store = createSupabaseYoutubeUploadSessionStore(supabase);
  const leaseToken = crypto.randomUUID();
  const publishDeadlineMs = workerPublishDeadline(WORKER_STARTED_AT_MS);
  const leaseMs = Math.max(60_000, publishDeadlineMs - Date.now() + 10_000);

  const opened = await openYoutubeUploadSession(
    store,
    {
      postId: post.id,
      socialAccountId: account.id,
      mediaFileId: videoFile?.id ?? null,
      mediaObjectVersion: videoFile?.current_object_version ?? null,
      mediaSize: videoSize,
      totalBytes: videoSize,
      uploadBody: uploadRequest.body,
      // The query settings of the request. They travel with the session, so a
      // worker that opens the provider session later makes the SAME request:
      // the same parts, and the same subscriber notification the customer
      // chose.
      uploadSettings: {
        part: uploadRequest.part,
        notifySubscribers: uploadRequest.notifySubscribers,
        mimeType,
      },
      userId: post.user_id,
      attemptStartedAt,
      targetAccountIds,
      // The snapshot the upload body was built from. The admission compares
      // it with the live post under the post's lock, so a body that was
      // built from a stale read is refused rather than blessed.
      expectedContent: threadsImageContentFence(post),
    },
    leaseToken,
    leaseMs,
  );

  if (opened.refused || !opened.record) {
    const refusal = opened.refused ?? "post_not_found";
    if (opened.platformPostId) {
      // The row this session owns is already there: the recovery settled it,
      // and the generic writer must not record a second row beside it. The
      // marker the recovery wrote is on that row, so the error carries none.
      throw uploadOwnedFailure(youtubeUploadRefusalMessage(refusal), {
        platformPostId: opened.platformPostId,
      });
    }
    // The refusal carries the uncertain marker when the channel may already
    // hold a video of this post, so the row the outer loop writes is never
    // offered as a retry that could publish a second one.
    throw uploadRefusalFailure(refusal, youtubeUploadRefusalMessage(refusal));
  }

  // The public row the upload settles when it finishes.
  const pendingPlatformPostId = opened.platformPostId;
  const uploadSessionId = opened.record.id;
  // The record the upload runs against, captured before the closure that may
  // hand the destination over: narrowing does not travel into a callback.
  const uploadRecord = opened.record;

  // A receipt that already exists belongs to an earlier attempt. The video
  // is not uploaded again, and the first comment is not posted again either.
  const inheritedReceipt = opened.record.videoId;

  // ─────────────────────────────────────────────────────────────────────
  // Step 4: The upload itself.
  // ─────────────────────────────────────────────────────────────────────
  // A throw here is an RPC or transport failure, not an outcome: the row the
  // admission created is still open, and the upload it names may be on the
  // provider. The throw is converted into the handoff of an unfinished
  // upload: the generic failure writer must not record a failed row beside
  // the pending one.
  const UPLOAD_THREW = Symbol("youtube-upload-threw");
  const outcomeOrThrow: ResumableUploadOutcome | typeof UPLOAD_THREW = await (async () => {
    try {
      return await runResumableVideoUpload({
        fetchImpl: fetch,
        store,
        session: uploadRecord,
        leaseToken,
        accessToken,
        source,
        totalBytes: videoSize,
        mimeType,
        deadlineMs: publishDeadlineMs,
        now: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        uploadUrl: uploadRequest.url,
        uploadBody: uploadRequest.body,
        // The live state is asked about before the provider is written to. The
        // lease says this worker owns the upload; only the live state says the
        // post, the content, the target and the media are still what this worker
        // saw.
        effectAuthority: async () =>
          await store.effectAuthority({ sessionId: uploadSessionId, leaseToken }),
      });
    } catch (error) {
      console.error("[youtube] the upload ended without an outcome:", redactProviderText(error));
      return UPLOAD_THREW;
    }
  })();
  if (outcomeOrThrow === UPLOAD_THREW) {
    // The row stays pending and the post stays processing: the continuation
    // settles the row when the upload is finished.
    return { pendingContinuation: true, pendingPlatformPostId: pendingPlatformPostId ?? undefined };
  }
  const outcome = outcomeOrThrow;

  // A file that is still being scanned is a WAIT, not a failure: the scan
  // finishes on its own and the upload continues afterwards. The row stays
  // pending so the continuation carries it on, and the post is not failed
  // over a file the customer has not uploaded yet.
  const waitsForTheScan =
    outcome.kind !== "completed" && outcome.reason === YOUTUBE_UPLOAD_REASON.resumable;

  if (outcome.kind === "resumable" || waitsForTheScan) {
    // The upload continues in a later worker. The row stays pending and the
    // post stays processing, so the sweeper leaves it alone and the
    // continuation finishes it.
    console.log(`YouTube upload continues later (${outcome.reason}).`);
    return { pendingContinuation: true, pendingPlatformPostId: pendingPlatformPostId ?? undefined };
  }

  if (outcome.kind !== "completed") {
    // The upload ended for good.
    //
    // The public row is settled through the fenced settlement, because only
    // the worker that still owns the upload may record the outcome. A
    // settlement that is refused, or whose answer was lost, leaves the row to
    // the upload recovery: the row exists, it belongs to this attempt, and
    // the generic writer must not record a second one beside it.
    //
    // The marker says the outcome is not a proof. History and the API retry
    // selector read it, so a video the provider may already hold is never
    // offered as a retry.
    const settlement = await settleYoutubeUpload(store, opened.record.id, leaseToken, {
      status: "failed",
      errorMessage: youtubeUploadOutcomeReason(outcome),
      responseData: youtubeUploadFailureResponseData(outcome),
    });
    const handoff = youtubeUploadHandoff(settlement, pendingPlatformPostId);
    if (handoff.kind === "pending") {
      // The failure was NOT written.
      //
      // The row is still open and still belongs to this attempt, so the upload
      // recovery owns it: the row stays pending and the post stays PROCESSING
      // until the recovery settles it.
      //
      // Claiming that the failure was written would be a lie with two edges:
      // the generic writer would skip the row, and the parent would roll up
      // to a terminal state while its destination row is still open. A post
      // that is failed and a row that is pending are two different truths,
      // and only one of them is true here.
      console.log("The YouTube failure could not be recorded; the upload recovery owns the row.");
      return {
        pendingContinuation: handoff.pendingContinuation,
        pendingPlatformPostId: handoff.pendingPlatformPostId,
      };
    }
    //
    // A CONFIRMED settlement is the final word: the row is a failure and the
    // customer is told what it was.
    throw uploadOwnedFailure(youtubeUploadOutcomeMessage(outcome), {
      platformPostId: pendingPlatformPostId,
    });
  }

  const videoId = outcome.videoId;

  console.log("YouTube upload complete:", videoId);

  // ─────────────────────────────────────────────────────────────────────
  // Step 5 and 6: the follow-ups.
  //
  // They belong to the run that CREATED the video. A run that inherited a
  // receipt does not repeat them: a first comment posted twice is a duplicate
  // on the customer's channel.
  // ─────────────────────────────────────────────────────────────────────
  let followUpResults: YoutubeFollowUpResults | undefined;
  if (!inheritedReceipt) {
    // The follow-ups are provider WRITES, so the live state is asked about
    // first: the lease says this worker owns the upload, and it says nothing
    // about the post, the target or the content being what they were. A post
    // that was edited or cancelled while the video was being written is not
    // given a thumbnail and a comment.
    //
    // Their observed outcomes travel into the FENCED settlement below: the
    // generic result writer is skipped for this path, so dropping them here
    // would leave History and REST/MCP with no evidence at all.
    followUpResults = await runYoutubeFollowUps(
      {
        videoId,
        channelId: account.platform_user_id ?? "",
        accessToken,
        thumbnailUrl: thumbnailUrl ?? null,
        firstComment: firstComment ?? null,
        playlistId: typeof metadata?.youtube_playlist_id === "string" && metadata.youtube_playlist_id.trim().length > 0
          ? metadata.youtube_playlist_id.trim()
          : null,
        caption: extractYoutubeCaptionFollowUp(metadata),
      },
      youtubeFollowUpDeps(
        mediaHosts,
        async () => (await store.effectAuthority({
          sessionId: uploadSessionId,
          leaseToken,
        })).authorized,
        supabase,
        {
          userId: post.user_id,
          hasCaptionScope: () => accountHasYoutubeCaptionScope(account.account_metadata),
        },
      ),
    );
  } else {
    if (thumbnailUrl) console.log("YouTube thumbnail skipped: the video was uploaded by an earlier attempt");
    if (firstComment) console.log("First comment skipped: the video was uploaded by an earlier attempt");
  }

  // ─────────────────────────────────────────────────────────────────────
  // Step 7: Record the outcome.
  //
  // The receipt is stored and the public row is settled in one fenced step,
  // so the row and the receipt cannot disagree.
  // ─────────────────────────────────────────────────────────────────────
  // The schedule the post asked for, and whether the provider took it.
  //
  // The publisher refuses a schedule that cannot be honoured, and the upload
  // refuses one whose time has gone by before the provider session is opened.
  // Either way the video was uploaded as private and not scheduled, and the
  // customer is told so.
  const savedPublishAt = (uploadRecord.uploadBody?.status as Record<string, unknown> | undefined)?.publishAt;
  const wasStrippedAtOpen =
    outcome.scheduleWarning === "stale_schedule" || uploadRecord.lastOutcome === "stale_schedule";
  const scheduled = Boolean(savedPublishAt) && !wasStrippedAtOpen;
  const scheduleWarning =
    wasStrippedAtOpen || (hasYoutubeScheduleRequest(metadata) && !savedPublishAt)
      ? "stale_schedule"
      : null;
  const baseWarnings = uploadRequest.warnings.filter(
    (warning) => warning !== YOUTUBE_STALE_SCHEDULE_WARNING_MESSAGE,
  );
  const settledWarnings = scheduleWarning === "stale_schedule"
    ? [...baseWarnings, YOUTUBE_STALE_SCHEDULE_WARNING_MESSAGE]
    : baseWarnings;

  const settlement = await settleYoutubeUpload(store, opened.record.id, leaseToken, {
    status: "success",
    videoId,
    responseData: {
      youtube_video_id: videoId,
      youtube_upload_source: "publish",
      youtube_publish_evidence: youtubeSettlementEvidence(metadata, {
        effectivePrivacy: "unknown",
        thumbnailState: followUpResults?.thumbnail.state,
        thumbnailReason: followUpResults?.thumbnail.reason,
        commentState: followUpResults?.first_comment.state,
        commentReason: followUpResults?.first_comment.reason,
        playlistState: followUpResults?.playlist.state,
        playlistReason: followUpResults?.playlist.reason,
        captionState: followUpResults?.caption.state,
        captionReason: followUpResults?.caption.reason,
        scheduleWarning,
        scheduled,
      }),
      ...(settledWarnings.length > 0 ? { warnings: settledWarnings } : {}),
    },
  });
  const handoff = youtubeUploadHandoff(settlement, pendingPlatformPostId);
  if (handoff.kind === "pending") {
    // The outcome was not recorded, or its answer was lost. The row belongs to
    // this attempt, so it is handed to the upload recovery with its id: the
    // recovery settles it, and the generic writer does not write a second row
    // beside it.
    //
    // The receipt is already stored, so the recovery finds the video instead
    // of uploading it again, and the customer is never told that a retry is
    // safe when it is not.
    //
    // The post stays PROCESSING while that happens. The video exists, but the
    // row that says so is still open: a parent that rolled up to a terminal
    // state now, with an open row under it, would be telling the customer
    // that the publication is over while it is still being recorded.
    console.log("The YouTube outcome could not be recorded; the upload recovery owns the row.");
    return {
      pendingContinuation: handoff.pendingContinuation,
      pendingPlatformPostId: handoff.pendingPlatformPostId,
    };
  }

  return {
    id: videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    pendingPlatformPostId: pendingPlatformPostId ?? undefined,
    settledByUpload: true,
    ...(settledWarnings.length > 0 ? { warnings: settledWarnings } : {}),
  };
}

