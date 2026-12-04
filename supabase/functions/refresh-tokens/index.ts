import { verifyCronAuth } from "../_shared/cron-auth.ts";
import {
  appSettingReadResult,
  configurationClientError,
  createAppSettingLookup,
  isLifecycleRefusal,
  LIFECYCLE_PREREQUISITE_CODE,
  LIFECYCLE_PREREQUISITE_MESSAGE,
  LIFECYCLE_PREREQUISITE_STATUS,
  loadFacebookCredentialSettings,
  refuseProtectedLifecycle,
  type FacebookCredentialMode,
} from "../_shared/facebookCredentialMode.ts";
import {
  accountCredentialMode,
  readProtectedAuthorities,
} from "../_shared/protectedAccountCutover.ts";
import {
  isProtectedMetaRefreshPlatform,
  PROTECTED_REFRESH_REASONS,
  refreshTripwirePorts,
  settleMetaRefreshAttempt,
  type ProtectedDirectDeps,
} from "./protectedMetaRefresh.ts";
import {
  cadenceOutcomeRecord,
  classifyAccountHealth,
  dueCadenceAccounts,
  isGrantExpiring,
  isPlainRecord,
  isStoryGuardOnlyRow,
  mergeStoryDeferralMarkers,
  oldestDueDays,
  parseProtectedCadenceSettings,
  parseStoryDeferralMarkers,
  PROTECTED_CADENCE_SETTING_KEY,
  PROTECTED_CADENCE_STORY_DEFERRAL_MARKERS_KEY,
  PROTECTED_CADENCE_STORY_DEFERRAL_REASON,
  scopeCadenceRowToBinding,
  serializeStoryDeferralMarkers,
  storyDeferralRetryTimestamps,
  type CadenceAccountView,
  type CadenceRowView,
  type ProtectedCadenceSettings,
  type StoryDeferralBindingIdentity,
  type StoryDeferralMarker,
} from "./protectedRefreshCadence.ts";
import {
  refreshProtectedMetaAccount,
  type ProtectedMetaAccountOutcome,
  type ProtectedMetaPageDeps,
} from "./protectedPageReconciliation.ts";
import { createMetaRefreshStore } from "./metaRefreshStore.ts";
import { createMetaRefreshTransport } from "./metaRefreshProvider.ts";
import {
  createMetaPageReconciliationStore,
  type ProtectedBindingReader,
} from "./metaPageReconciliationStore.ts";
import { createMetaPageReconciliationProvider } from "./metaPageReconciliationProvider.ts";
import {
  createInstagramAccountCapabilityStore,
  createServiceRpcCaller,
} from "../_shared/facebookUserCredentialStore.ts";
import {
  accountCanAttemptRefresh,
  metaRefreshStrategy,
  metaTokenTooYoungToRefresh,
} from "../_shared/refreshEligibility.ts";
import { nextFailureCount, shouldEscalateToReauth } from "./escalation.ts";
import {
  computeCadenceRowsWaitDeadlineMs,
  computeGrantBindingsDeadlineMs,
  computeGrantCandidateDeadlineMs,
  computeGrantMetadataDeadlineMs,
  computeGrantSliceDeadlineMs,
  computeHealthAlertToggleDeadlineMs,
  computeHealthPrefixDeadlineMs,
  computeHealthScanDeadlineMs,
  computeHealthTailDeadlineMs,
  computeStoryMarkerDeadlineMs,
  GRANT_ALERT_DELIVERY_RESERVE_MS,
  GRANT_ELIGIBILITY_IO_BUDGET_MS,
  isHealthBudgetExhausted,
  mayStartAnotherAccount,
  WORKER_HEALTH_DEADLINE_MS,
} from "./sweepBudget.ts";
import { type MetaProviderError } from "../_shared/metaErrors.ts";
import { readMaybeSingle } from "../_shared/metaOAuthProtectedBoundary.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { handleCorsOptions, jsonResponse, errorResponse } from "../_shared/cors.ts";
import {
  PLATFORM_REFRESH_CONFIG,
  tokenNeedsRefresh,
  isShortLivedPlatform,
  isCronExcludedPlatform,
  TIME_CONSTANTS,
} from '../_shared/tokenExpiryConstants.ts';
import { createLogger, logTokenEvent } from '../_shared/logging.ts';
import { composioClientFromEnv } from '../_shared/composioClient.ts';
import {
  COMPOSIO_YOUTUBE_REAUTH_MESSAGE,
  probeYouTubeProvider,
  refreshNativeYouTubeAccount,
} from './youtubeProviderRefresh.ts';

import {
  SocialAccount,
  refreshFacebookToken,
  refreshInstagramBusinessToken,
  refreshTikTokToken,
  refreshPinterestToken,
  refreshLinkedInToken,
  refreshTwitterToken,
  refreshThreadsToken,
  refreshBlueskyToken,
  refreshRedditToken,
} from '../_shared/social-auth.ts';

import {
  cacheAvatarToCdn,
  fetchFacebookAvatarUrl,
  fetchInstagramAvatarUrl,
  fetchTikTokAvatarUrl,
  fetchTwitterAvatarUrl,
  fetchLinkedInAvatarUrl,
  fetchPinterestAvatarUrl,
  fetchYouTubeAvatarUrl,
  fetchThreadsAvatarUrl,
  fetchBlueskyAvatarUrl,
  fetchRedditAvatarUrl,
} from '../_shared/avatar-cache.ts';

interface SocialAccountWithDetails extends SocialAccount {
  platform_username?: string;
  ig_auth_type?: string | null;
  avatar_url?: string;
  account_metadata?: Record<string, unknown>;
  needs_reauth?: boolean;
  failure_count?: number;
  last_refresh_error?: string;
  last_alert_sent_at?: string;
  alerts_snoozed?: boolean;
  last_refresh_attempt_at?: string;
  auth_provider?: "native" | "composio";
  connection_id?: string | null;
  workspace_id?: string | null;
}

interface RefreshResult {
  id: string;
  platform: string;
  username?: string;
  userId?: string;
  status: 'refreshed' | 'error' | 'failed' | 'skipped' | 'needs_reauth' | 'already_refreshed' | 'cooldown';
  error?: string;
  error_code?: string;
  avatarRefreshed?: boolean;
}

// Alert cooldown: 24 hours
const ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

// Refresh attempt cooldown: 5 minutes (prevents concurrent refresh races)
const REFRESH_ATTEMPT_COOLDOWN_MS = 5 * 60 * 1000;

// Health threshold for admin alerts (percentage)
const HEALTH_THRESHOLD_PERCENT = 70;

// Health alert cooldown: 24 hours (once daily max)
const HEALTH_ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

// Last health alert sent timestamps (stored in memory, resets on function restart).
// Partial/truncated fleet scans track a separate cooldown so an incomplete
// denominator never suppresses a subsequent confirmed complete-fleet alert.
let lastHealthAlertSentAt: Date | null = null;
let lastPartialHealthAlertSentAt: Date | null = null;

// The persisted 24-hour cooldown of the protected grant alert. It lives in
// `app_settings` so every worker and every cold start honours it; the
// timestamp is written ONLY after a confirmed delivery.
const GRANT_ALERT_COOLDOWN_KEY = 'protected_grant_alert_last_sent_at';
const GRANT_ALERT_COOLDOWN_DESCRIPTION =
  'The last CONFIRMED delivery of the protected grant alert (UTC). The 24-hour cooldown of the sweep reads it.';
// The short-lived send claim. Two overlapping sweeps both read the same
// expired cooldown; only the one that wins the conditional update on this
// row sends. The LEASE CLOCK is the row's own `updated_at` (the table's
// trigger stamps it on every update), so the claim never compares a jsonb
// value. A lost or crashed sweep lets the lease expire, so the alert is
// retried instead of suppressed.
const GRANT_ALERT_CLAIM_KEY = 'protected_grant_alert_claim_until';
const GRANT_ALERT_CLAIM_DESCRIPTION =
  'The send claim of the protected grant alert. The value is the lease end (UTC); the lease clock is the updated_at of this row.';
const GRANT_ALERT_CLAIM_LEASE_MS = 5 * 60 * 1000;
const GRANT_ALERT_MAX_ACCOUNTS = 1000;
const GRANT_SCAN_CURSOR_KEY = 'protected_meta_grant_scan_cursor';
const GRANT_SCAN_CURSOR_DESCRIPTION =
  'Keyset continuation cursor (last scanned social_account_id) for Meta grant scans when active accounts exceed the 20,000-row page cap.';
/**
 * The shape the persisted grant-scan cursor must have to be usable.
 *
 * `social_accounts.id` is a UUID, so the keyset filter can only be built from a
 * UUID. A non-empty string of any other shape is rejected by PostgREST, which
 * turns the sweep into a failed scan instead of a row-0 fallback — and a failed
 * scan never clears the stored value, so the sweep stays broken until someone
 * edits the row by hand.
 */
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROFILE_LOOKUP_CHUNK_SIZE = 200;
const HEALTH_ALERTS_SETTING_KEY = 'admin_email_token_health_alerts';

// Max failures before marking as needs_reauth
const MAX_FAILURES_BEFORE_REAUTH = 3;

// Errors that indicate permanent auth failure (user needs to reconnect)
// These trigger immediate needs_reauth without waiting for MAX_FAILURES
const PERMANENT_AUTH_ERRORS = [
  'invalid_grant',
  'Token has been expired or revoked',
  'The access token was revoked',
  'User has revoked access',
  'access_denied',
  'Authorization has been revoked',
  // TikTok-specific permanent errors
  'Refresh token is invalid or expired',
  'refresh_token_invalid',
  'invalid_refresh_token',
  // General refresh token errors
  'The refresh token is invalid',
  'Refresh token has expired',
  'refresh token expired',
  // Meta's revoked-grant phrase. Codes and subcodes are handled by isPermanentMetaError —
  // never put a bare number in this list, it is matched as a substring.
  'Error validating access token',
];

function isPermanentAuthError(error: string | undefined): boolean {
  if (!error) return false;
  const lowerError = error.toLowerCase();
  return PERMANENT_AUTH_ERRORS.some(e => lowerError.includes(e.toLowerCase()));
}

// Check if account was recently refreshed (within cooldown period)
function isWithinRefreshCooldown(lastRefreshAttemptAt: string | undefined): boolean {
  if (!lastRefreshAttemptAt) return false;
  const lastAttempt = new Date(lastRefreshAttemptAt);
  const now = new Date();
  return (now.getTime() - lastAttempt.getTime()) < REFRESH_ATTEMPT_COOLDOWN_MS;
}

// Log refresh history to database
async function logRefreshHistory(
  supabaseAdmin: AnySupabase,
  results: RefreshResult[],
  triggerType: 'cron' | 'manual' | 'force',
  cronCategory?: string
): Promise<void> {
  if (results.length === 0) return;

  try {
    const historyEntries = results.map(result => ({
      account_id: result.id,
      platform: result.platform,
      platform_username: result.username || null,
      status: result.status,
      error_message: result.error || null,
      trigger_type: triggerType,
      cron_category: cronCategory || null,
    }));

    const { error } = await supabaseAdmin
      .from('token_refresh_history')
      .insert(historyEntries);

    if (error) {
      console.error('[refresh-history] Failed to log history:', error);
    } else {
      console.log(`[refresh-history] Logged ${results.length} refresh attempts`);
    }
  } catch (err) {
    console.error('[refresh-history] Error logging history:', err);
  }
}

// deno-lint-ignore no-explicit-any
type AnySupabase = any;

// Helper to refresh and cache avatar during token refresh
async function refreshAndCacheAvatar(
  account: SocialAccountWithDetails,
  newAccessToken: string,
  supabaseAdmin: AnySupabase
): Promise<boolean> {
  try {
    let freshAvatarUrl: string | null = null;

    switch (account.platform) {
      case 'facebook':
        freshAvatarUrl = await fetchFacebookAvatarUrl(newAccessToken, account.platform_user_id);
        break;
      case 'instagram':
        freshAvatarUrl = await fetchInstagramAvatarUrl(newAccessToken, account.platform_user_id);
        break;
      case 'tiktok':
        freshAvatarUrl = await fetchTikTokAvatarUrl(newAccessToken);
        break;
      case 'twitter':
        freshAvatarUrl = await fetchTwitterAvatarUrl(newAccessToken);
        break;
      case 'linkedin':
        freshAvatarUrl = await fetchLinkedInAvatarUrl(newAccessToken);
        break;
      case 'pinterest':
        freshAvatarUrl = await fetchPinterestAvatarUrl(newAccessToken);
        break;
      case 'youtube':
        freshAvatarUrl = await fetchYouTubeAvatarUrl(newAccessToken);
        break;
      case 'threads':
        freshAvatarUrl = await fetchThreadsAvatarUrl(newAccessToken, account.platform_user_id);
        break;
      case 'bluesky':
        freshAvatarUrl = await fetchBlueskyAvatarUrl(newAccessToken, account.platform_username || '');
        break;
      case 'reddit':
        freshAvatarUrl = await fetchRedditAvatarUrl(newAccessToken);
        break;
    }

    if (freshAvatarUrl) {
      // Cache to Cloudinary for permanent storage
      const cachedUrl = await cacheAvatarToCdn(
        freshAvatarUrl,
        account.user_id,
        account.platform,
        account.platform_user_id
      );

      if (cachedUrl && cachedUrl !== account.avatar_url) {
        // Update avatar URL in database
        const { error } = await supabaseAdmin
          .from('social_accounts')
          .update({ avatar_url: cachedUrl } as Record<string, unknown>)
          .eq('id', account.id);

        if (error) {
          console.error(`[avatar-refresh] Failed to update avatar for ${account.platform}/${account.id}:`, error);
          return false;
        }

        console.log(`[avatar-refresh] Updated avatar for ${account.platform}/${account.id}`);
        return true;
      }
    }

    return false;
  } catch (error) {
    console.error(`[avatar-refresh] Error refreshing avatar for ${account.platform}/${account.id}:`, error);
    return false;
  }
}

// Mark refresh attempt timestamp before starting
async function markRefreshAttempt(
  supabaseAdmin: AnySupabase,
  accountId: string
): Promise<void> {
  await supabaseAdmin
    .from('social_accounts')
    .update({ 
      last_refresh_attempt_at: new Date().toISOString() 
    } as Record<string, unknown>)
    .eq('id', accountId);
}

// Handle successful token refresh with optimistic concurrency
// Returns true if update was applied, false if token was already refreshed by another process
async function handleRefreshSuccess(
  supabaseAdmin: AnySupabase,
  accountId: string,
  oldRefreshToken: string | null,
  newToken: string,
  expiresAt: string,
  newRefreshToken?: string
): Promise<{ updated: boolean }> {
  const updateData: Record<string, unknown> = {
    access_token: newToken,
    token_expires_at: expiresAt,
    updated_at: new Date().toISOString(),
    // Reset failure tracking on success
    needs_reauth: false,
    failure_count: 0,
    last_refresh_error: null,
  };

  if (newRefreshToken) {
    updateData.refresh_token = newRefreshToken;
  }

  // Use optimistic concurrency: only update if refresh_token hasn't changed
  // This prevents race conditions where two workers refresh the same account
  let query = supabaseAdmin
    .from('social_accounts')
    .update(updateData)
    .eq('id', accountId);

  // If we have the old refresh token, use it as a guard
  // This ensures we don't overwrite a token that was already refreshed by another process
  if (oldRefreshToken) {
    query = query.eq('refresh_token', oldRefreshToken);
  }

  const { data, error, count } = await query.select('id');

  if (error) {
    console.error(`[refresh-success] Database error for account ${accountId}:`, error);
    return { updated: false };
  }

  // Check if any rows were updated
  const rowsUpdated = data?.length || 0;
  
  if (rowsUpdated === 0 && oldRefreshToken) {
    // No rows updated means the refresh token was already changed by another process
    console.log(`[refresh-success] Account ${accountId}: Token already refreshed by another process (optimistic concurrency)`);
    return { updated: false };
  }

  console.log(`[refresh-success] Account ${accountId}: Token updated successfully`);
  return { updated: true };
}

// Handle failed token refresh - increment failures and potentially mark as needs_reauth
interface RefreshFailureOutcome {
  message: string;
  failureCount: number;
  needsReauth: boolean;
  shouldAlert: boolean;
  failureIsTransient: boolean;
  isPermanentError: boolean;
}

/** The account fields the escalation decision reads. */
interface RefreshFailureAccount {
  platform: string;
  refresh_token?: string | null;
  failure_count?: number;
  last_alert_sent_at?: string;
  alerts_snoozed?: boolean;
}

/**
 * The escalation decision for one failed legacy refresh.
 *
 * The legacy path records this outcome with the partner failure RPC.
 * Protected Meta refresh never reaches this function. It refuses before any
 * failure write, reauthorization event, or alert.
 */
function computeRefreshFailureOutcome(
  account: RefreshFailureAccount,
  errorMessage: string,
  providerError?: MetaProviderError,
): RefreshFailureOutcome {
  const failureIsTransient = providerError?.transient === true;
  const currentFailureCount = nextFailureCount(account.failure_count || 0, providerError);
  const isPermanentError = isPermanentAuthError(errorMessage) || errorMessage.includes('Token limit exceeded');
  const needsReauth = shouldEscalateToReauth({
    failureCount: currentFailureCount,
    maxFailures: MAX_FAILURES_BEFORE_REAUTH,
    isPermanentMessage: isPermanentError,
    canAttemptRefresh: accountCanAttemptRefresh({
      platform: account.platform,
      refresh_token: account.refresh_token ?? null,
    }),
    providerError,
  });

  // Check alert cooldown (24 hours)
  const now = new Date();
  const lastAlertSentAt = account.last_alert_sent_at ? new Date(account.last_alert_sent_at) : null;
  const shouldAlert = !account.alerts_snoozed && (
    !lastAlertSentAt ||
    (now.getTime() - lastAlertSentAt.getTime()) > ALERT_COOLDOWN_MS
  );

  return {
    message: errorMessage,
    failureCount: currentFailureCount,
    needsReauth,
    shouldAlert,
    failureIsTransient,
    isPermanentError,
  };
}

async function handleRefreshFailure(
  supabaseAdmin: AnySupabase,
  account: SocialAccountWithDetails,
  errorMessage: string,
  providerError?: MetaProviderError,
): Promise<{ needsReauth: boolean; shouldAlert: boolean }> {
  const {
    failureCount: currentFailureCount,
    needsReauth,
    shouldAlert,
    failureIsTransient,
    isPermanentError,
  } = computeRefreshFailureOutcome(account, errorMessage, providerError);

  // Log detailed info for debugging
  console.log(`[refresh-failure] Account ${account.id} (${account.platform}):`, {
    error: errorMessage,
    isPermanentError,
    currentFailureCount,
    needsReauth,
    platform_username: account.platform_username,
    token_expires_at: account.token_expires_at,
  });

  if (failureIsTransient) {
    // Recorded so the error is visible, but the count is deliberately left where it was.
    console.log(`[refresh-failure] transient failure for ${account.id}; failure_count held at ${currentFailureCount}`);
  }

  // The failure record and the account.reauthorization_required fan-out are
  // ONE statement (D5 R1, Phase 6): partner_record_refresh_failure performs
  // this exact update and enqueues the event for the accounts whose
  // needs_reauth actually flipped false -> true, in the same transaction. A
  // second client call here would have a crash gap between the flag and the
  // event. The occurrence id carries the transition timestamp because an
  // account can be flipped, repaired, and flipped again -- the second flip
  // is a new occurrence, not a duplicate.
  const now = new Date();
  const { data: reauthResult, error: reauthError } = await supabaseAdmin
    .rpc('partner_record_refresh_failure', {
      p_account_id: account.id,
      p_failure_count: currentFailureCount,
      p_last_error: errorMessage,
      p_escalate_reauth: needsReauth,
      p_last_alert_sent_at: shouldAlert ? now.toISOString() : null,
    });
  if (reauthError) {
    // Logged, never thrown: the refresh loop must survive one account's
    // bookkeeping failure, exactly as it survived an ignored update error
    // before this moved into the RPC.
    console.error(`[refresh-failure] Account ${account.id} failure record write failed:`, reauthError.message);
  } else if (reauthResult?.transitioned) {
    console.log(`[refresh-failure] Account ${account.id} escalated to needs_reauth; ${reauthResult.enqueued} webhook delivery row(s) enqueued`);
  }

  console.log(`[refresh-failure] Account ${account.id} (${account.platform}): failure #${currentFailureCount}, needsReauth=${needsReauth}, shouldAlert=${shouldAlert}`);

  return { needsReauth, shouldAlert };
}

async function probeComposioYouTubeAccount(
  supabaseAdmin: AnySupabase,
  account: SocialAccountWithDetails,
): Promise<{ result: RefreshResult; shouldAlert: boolean } | null> {
  if (account.platform !== 'youtube' || account.auth_provider !== 'composio') return null;
  let failure = { needsReauth: false, shouldAlert: false };
  try {
    const probe = await probeYouTubeProvider(account, {
      admin: supabaseAdmin,
      client: composioClientFromEnv(),
      refreshNative: async () => null,
      markInactive: async () => {
        failure = await handleRefreshFailure(
          supabaseAdmin,
          account,
          COMPOSIO_YOUTUBE_REAUTH_MESSAGE,
        );
      },
    });
    return probe.provider === 'composio' && probe.active
      ? { result: { id: account.id, platform: account.platform, status: 'skipped' }, shouldAlert: false }
      : {
        result: {
          id: account.id,
          platform: account.platform,
          status: failure.needsReauth ? 'needs_reauth' : 'failed',
          error: COMPOSIO_YOUTUBE_REAUTH_MESSAGE,
        },
        shouldAlert: failure.shouldAlert,
      };
  } catch (error) {
    const code = error instanceof Error ? error.message : 'connector_unavailable';
    return {
      result: { id: account.id, platform: account.platform, status: 'failed', error: code },
      shouldAlert: false,
    };
  }
}

// Single account refresh helper (used for force refresh)
async function refreshSingleAccount(
  supabaseAdmin: AnySupabase,
  account: SocialAccountWithDetails,
  _force: boolean = false,
  protectedContext?: ProtectedRefreshContext,
): Promise<RefreshResult> {
  // A protected Meta account never reaches the legacy path. The route reaches
  // the protected service before this helper is called, and it does so
  // exactly once: this gate is the fail-closed backstop, and it never starts
  // a second capture.
  if (protectedContext?.accountMode(account) === "protected" && isProtectedMetaRefreshPlatform(account.platform)) {
    const refusal = refuseProtectedLifecycle("meta_refresh", "manual");
    return {
      id: account.id,
      platform: account.platform,
      status: "skipped",
      error: refusal.error,
      error_code: refusal.errorCode,
    };
  }

  const oldRefreshToken = account.refresh_token;

  const composioProbe = await probeComposioYouTubeAccount(supabaseAdmin, account);
  if (composioProbe) return composioProbe.result;

  // Meta platforms exchange their access token in place and never hold a refresh
  // token; only platforms that genuinely need one are failed here.
  if (metaTokenTooYoungToRefresh(account)) {
    console.log(`[force-refresh] Account ${account.id} (${account.platform}): token too young for provider refresh`);
    return { id: account.id, platform: account.platform, status: 'skipped', error: 'Token too new to refresh' };
  }

  if (!accountCanAttemptRefresh(account)) {
    console.log(`[force-refresh] Account ${account.id} has no refresh token`);
    await handleRefreshFailure(supabaseAdmin, account, 'No refresh token available');
    return { id: account.id, platform: account.platform, status: 'needs_reauth', error: 'No refresh token' };
  }

  let refreshResult = null;

  try {
    switch (account.platform) {
      case 'facebook': {
        const outcome = await refreshFacebookToken(account);
        if (outcome.ok) {
          const expiresAt = new Date();
          expiresAt.setSeconds(expiresAt.getSeconds() + outcome.expires_in);
          const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, outcome.access_token, expiresAt.toISOString());
          if (updated) {
            const avatarRefreshed = await refreshAndCacheAvatar(account, outcome.access_token, supabaseAdmin);
            return { id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed };
          } else {
            return { id: account.id, platform: account.platform, status: 'already_refreshed' };
          }
        } else {
          const message = outcome.error.message || 'Could not refresh token';
          await handleRefreshFailure(supabaseAdmin, account, message, outcome.error);
          return { id: account.id, platform: account.platform, status: 'failed', error: message };
        }
      }

      case 'instagram': {
        // Business Login accounts hold Instagram-scoped tokens; Page-backed ones hold
        // Facebook Page tokens. The flavour lives in the ig_auth_type column.
        const outcome = metaRefreshStrategy(account) === 'ig_refresh'
          ? await refreshInstagramBusinessToken(account)
          : await refreshFacebookToken(account);

        if (outcome.ok) {
          const expiresAt = new Date();
          expiresAt.setSeconds(expiresAt.getSeconds() + outcome.expires_in);
          const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, outcome.access_token, expiresAt.toISOString());
          if (updated) {
            const avatarRefreshed = await refreshAndCacheAvatar(account, outcome.access_token, supabaseAdmin);
            return { id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed };
          } else {
            return { id: account.id, platform: account.platform, status: 'already_refreshed' };
          }
        } else {
          const message = outcome.error.message || 'Could not refresh Instagram token';
          await handleRefreshFailure(supabaseAdmin, account, message, outcome.error);
          return { id: account.id, platform: account.platform, status: 'failed', error: message };
        }
      }

      case 'tiktok':
        try {
          refreshResult = await refreshTikTokToken(account);
          if (refreshResult) {
            const expiresAt = new Date();
            expiresAt.setSeconds(expiresAt.getSeconds() + refreshResult.expires_in);
            const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, refreshResult.access_token, expiresAt.toISOString(), refreshResult.refresh_token);
            if (updated) {
              const avatarRefreshed = await refreshAndCacheAvatar(account, refreshResult.access_token, supabaseAdmin);
              return { id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed };
            } else {
              return { id: account.id, platform: account.platform, status: 'already_refreshed' };
            }
          } else {
            await handleRefreshFailure(supabaseAdmin, account, 'Could not refresh token');
            return { id: account.id, platform: account.platform, status: 'failed', error: 'Could not refresh token' };
          }
        } catch (tiktokError) {
          const errorMessage = tiktokError instanceof Error ? tiktokError.message : 'Could not refresh token';
          console.error(`[tiktok-force-refresh] Error for ${account.id}:`, errorMessage);
          await handleRefreshFailure(supabaseAdmin, account, errorMessage);
          return { id: account.id, platform: account.platform, status: 'failed', error: errorMessage };
        }

      case 'youtube': {
        // The administrator force-refresh routes deliberately include accounts
        // already flagged needs_reauth, so the exchange runs under the lease
        // with adminRecovery; the store RPC clears the flag only when the new
        // token is persisted. The cron sweep never sets this: it filters
        // needs_reauth accounts out of its query.
        const ytResult = await refreshNativeYouTubeAccount(account, {
          admin: supabaseAdmin,
          force: _force,
          adminRecovery: _force === true,
          maxFailures: MAX_FAILURES_BEFORE_REAUTH,
        });
        if (ytResult.status === 'refreshed' && ytResult.accessToken) {
          const avatarRefreshed = await refreshAndCacheAvatar(account, ytResult.accessToken, supabaseAdmin);
          return { id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed };
        }
        return {
          id: account.id,
          platform: account.platform,
          status: ytResult.status,
          ...(ytResult.error ? { error: ytResult.error } : {}),
        };
      }

      case 'pinterest':
        refreshResult = await refreshPinterestToken(account);
        if (refreshResult) {
          const expiresAt = new Date();
          expiresAt.setSeconds(expiresAt.getSeconds() + refreshResult.expires_in);
          const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, refreshResult.access_token, expiresAt.toISOString(), refreshResult.refresh_token);
          if (updated) {
            const avatarRefreshed = await refreshAndCacheAvatar(account, refreshResult.access_token, supabaseAdmin);
            return { id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed };
          } else {
            return { id: account.id, platform: account.platform, status: 'already_refreshed' };
          }
        } else {
          await handleRefreshFailure(supabaseAdmin, account, 'Could not refresh token');
          return { id: account.id, platform: account.platform, status: 'failed', error: 'Could not refresh token' };
        }

      case 'linkedin':
        refreshResult = await refreshLinkedInToken(account);
        if (refreshResult) {
          const expiresAt = new Date();
          expiresAt.setSeconds(expiresAt.getSeconds() + refreshResult.expires_in);
          const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, refreshResult.access_token, expiresAt.toISOString(), refreshResult.refresh_token);
          if (updated) {
            const avatarRefreshed = await refreshAndCacheAvatar(account, refreshResult.access_token, supabaseAdmin);
            return { id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed };
          } else {
            return { id: account.id, platform: account.platform, status: 'already_refreshed' };
          }
        } else {
          await handleRefreshFailure(supabaseAdmin, account, 'Could not refresh token');
          return { id: account.id, platform: account.platform, status: 'failed', error: 'Could not refresh token' };
        }

      case 'twitter':
        refreshResult = await refreshTwitterToken(account);
        if (refreshResult) {
          const expiresAt = new Date();
          expiresAt.setSeconds(expiresAt.getSeconds() + refreshResult.expires_in);
          const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, refreshResult.access_token, expiresAt.toISOString(), refreshResult.refresh_token);
          if (updated) {
            const avatarRefreshed = await refreshAndCacheAvatar(account, refreshResult.access_token, supabaseAdmin);
            return { id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed };
          } else {
            return { id: account.id, platform: account.platform, status: 'already_refreshed' };
          }
        } else {
          await handleRefreshFailure(supabaseAdmin, account, 'Could not refresh token');
          return { id: account.id, platform: account.platform, status: 'failed', error: 'Could not refresh token' };
        }

      case 'threads': {
        const outcome = await refreshThreadsToken(account);
        if (outcome.ok) {
          const expiresAt = new Date();
          expiresAt.setSeconds(expiresAt.getSeconds() + outcome.expires_in);
          const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, outcome.access_token, expiresAt.toISOString());
          if (updated) {
            const avatarRefreshed = await refreshAndCacheAvatar(account, outcome.access_token, supabaseAdmin);
            return { id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed };
          } else {
            return { id: account.id, platform: account.platform, status: 'already_refreshed' };
          }
        } else {
          const message = outcome.error.message || 'Could not refresh token';
          await handleRefreshFailure(supabaseAdmin, account, message, outcome.error);
          return { id: account.id, platform: account.platform, status: 'failed', error: message };
        }
      }

      case 'bluesky':
        refreshResult = await refreshBlueskyToken(account);
        if (refreshResult) {
          const expiresAt = new Date();
          expiresAt.setSeconds(expiresAt.getSeconds() + refreshResult.expires_in);
          const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, refreshResult.access_token, expiresAt.toISOString(), refreshResult.refresh_token);
          if (updated) {
            const avatarRefreshed = await refreshAndCacheAvatar(account, refreshResult.access_token, supabaseAdmin);
            return { id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed };
          } else {
            return { id: account.id, platform: account.platform, status: 'already_refreshed' };
          }
        } else {
          await handleRefreshFailure(supabaseAdmin, account, 'Could not refresh token');
          return { id: account.id, platform: account.platform, status: 'failed', error: 'Could not refresh token' };
        }

      case 'reddit':
        refreshResult = await refreshRedditToken(account);
        if (refreshResult) {
          const expiresAt = new Date();
          expiresAt.setSeconds(expiresAt.getSeconds() + refreshResult.expires_in);
          const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, refreshResult.access_token, expiresAt.toISOString(), refreshResult.refresh_token);
          if (updated) {
            const avatarRefreshed = await refreshAndCacheAvatar(account, refreshResult.access_token, supabaseAdmin);
            return { id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed };
          } else {
            return { id: account.id, platform: account.platform, status: 'already_refreshed' };
          }
        } else {
          await handleRefreshFailure(supabaseAdmin, account, 'Could not refresh token');
          return { id: account.id, platform: account.platform, status: 'failed', error: 'Could not refresh token' };
        }

      default:
        console.log(`[force-refresh] Platform not supported: ${account.platform}`);
        return { id: account.id, platform: account.platform, status: 'skipped', error: 'Platform not supported for auto-refresh' };
    }
  } catch (platformError) {
    console.error(`[force-refresh] Error for ${account.platform} account ${account.id}:`, platformError);
    const errorMessage = platformError instanceof Error ? platformError.message : 'Unknown error';
    await handleRefreshFailure(supabaseAdmin, account, errorMessage);
    return { id: account.id, platform: account.platform, status: 'error', error: errorMessage };
  }
}

/**
 * Authorize a refresh-tokens request.
 *
 * Two accepted callers:
 *  - the cron job, via CRON_SECRET (or, when CRON_SECRET is unset, the service-role key as a
 *    bearer token — this stack has shipped without CRON_SECRET before);
 *  - a signed-in admin, via their Supabase JWT, for the admin "Refresh tokens" button.
 */
/**
 * Server-controlled credential mode, decided per account.
 *
 * A global `protected` moves every Meta account, as before. Under a global
 * `legacy`, a Meta account runs protected only when it already holds a
 * protected authority owned by the same user (`protectedAccountCutover.ts`);
 * every other account keeps the existing legacy refresh. A protected account
 * owns the Meta token and health writes: the direct Instagram branch and the
 * Page reconciliation branch are supported, and every other protected Meta
 * account is refused before any capture, provider call or write.
 */
interface ProtectedRefreshContext {
  /** The global switch. Logging only; decisions use `accountMode`. */
  mode: FacebookCredentialMode;
  /** The mode one account runs in. */
  accountMode: (account: { id: string; user_id: string; platform: string }) => FacebookCredentialMode;
  /** The accepted protected lifecycle. Never used while the mode is legacy. */
  deps: ProtectedDirectDeps;
  /** The Page reconciliation branch. Never used while the mode is legacy. */
  pageDeps: ProtectedMetaPageDeps;
  /**
   * The protected cadence rollout setting. Read once per run.
   *
   * `off` is the inert state: the merged code selects nothing, records
   * nothing, and leaves the health population exactly as it was.
   */
  cadence: ProtectedCadenceSettings;
}

/**
 * Reads the protected cadence rollout setting.
 *
 * Read once per run. A setting that cannot be read, or that is not exactly
 * the accepted shape, reads as `off`: the merged code stays inert and the
 * sweep keeps its current behaviour. An unreadable setting never fails the
 * sweep — the sweep is the thing that has to keep working.
 */
async function readProtectedCadenceSettings(
  supabaseAdmin: AnySupabase,
): Promise<{ settings: ProtectedCadenceSettings; valid: boolean }> {
  let raw: unknown = null;
  let found = false;
  try {
    const lookup = createAppSettingLookup(async (key) => {
      const { data, error } = await supabaseAdmin
        .from('app_settings')
        .select('value')
        .eq('key', key)
        .maybeSingle();
      return appSettingReadResult(data, error);
    });
    const result = await lookup(PROTECTED_CADENCE_SETTING_KEY);
    found = result.found;
    raw = result.value;
  } catch {
    console.error('[refresh-tokens] protected cadence settings unavailable', {
      event: 'protected_cadence_settings_unavailable',
    });
    return parseProtectedCadenceSettings(null);
  }

  const parsed = parseProtectedCadenceSettings(raw);
  if (found && !parsed.valid) {
    console.error('[refresh-tokens] protected cadence settings invalid', {
      event: 'protected_cadence_settings_invalid',
    });
  }
  return parsed;
}

async function resolveProtectedRefreshContext(
  supabaseAdmin: AnySupabase,
): Promise<ProtectedRefreshContext> {
  const { credentialMode } = await loadFacebookCredentialSettings(
    createAppSettingLookup(async (key) => {
      const { data, error } = await supabaseAdmin
        .from('app_settings')
        .select('value')
        .eq('key', key)
        .maybeSingle();
      return appSettingReadResult(data, error);
    }),
  );
  // Existence only, read once per run. Skipped when the global mode already
  // decides every Meta account.
  const authorities = credentialMode === 'protected'
    ? { has: () => true }
    : await readProtectedAuthorities(supabaseAdmin);
  const cadence = await readProtectedCadenceSettings(supabaseAdmin);
  return {
    mode: credentialMode,
    accountMode: (account) =>
      accountCredentialMode(credentialMode, authorities, {
        id: account.id,
        userId: account.user_id,
        platform: account.platform,
      }),
    deps: createProtectedDirectDeps(supabaseAdmin),
    pageDeps: createProtectedPageDeps(supabaseAdmin),
    cadence: cadence.settings,
  };
}

/**
 * The composition root of the protected branch.
 *
 * The client is never constructed here: the adapters take the client as a
 * dependency, so the whole protected path stays testable without a database.
 */
function createProtectedDirectDeps(supabaseAdmin: AnySupabase): ProtectedDirectDeps {
  const rpc = createServiceRpcCaller(supabaseAdmin);
  return {
    store: createMetaRefreshStore(rpc),
    capabilities: createInstagramAccountCapabilityStore(rpc),
    transport: createMetaRefreshTransport({
      supabaseUrl: Deno.env.get('SUPABASE_URL') ?? '',
      serviceRoleKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      // A strict owner-scoped read. The envelope is validated by the
      // transport; a missing row is a genuine absence, not a failure.
      readProfileEmail: (userId: string) =>
        supabaseAdmin
          .from('profiles')
          .select('id, email')
          .eq('id', userId)
          .maybeSingle(),
    }),
  };
}

/**
 * The narrow protected-binding read.
 *
 * The composition root owns the query and the client. The projection is
 * EXACTLY the accepted protected evidence of the binding relation, and the
 * filters are the owner, the selected account, the captured credential and
 * the captured connection version. The raw envelope is returned unchanged:
 * normalizing it here would make a malformed envelope look successful before
 * validation.
 *
 * The read carries no secret: the binding relation holds identifiers only.
 */
function createProtectedBindingReader(supabaseAdmin: AnySupabase): ProtectedBindingReader {
  return (request) =>
    supabaseAdmin
      .from('facebook_user_credential_bindings')
      .select(
        'social_account_id,user_id,platform,credential_id,connection_version,' +
          'verified_facebook_user_id,verified_facebook_page_id,verified_instagram_user_id',
      )
      .eq('social_account_id', request.socialAccountId)
      .eq('user_id', request.userId)
      .eq('credential_id', request.credentialId)
      .eq('connection_version', request.connectionVersion)
      .maybeSingle();
}

/**
 * The composition root of the Page reconciliation branch.
 *
 * The same accepted SQL seam as the direct branch, the same notification
 * transport, and the bounded Graph provider with the configured version.
 */
function createProtectedPageDeps(supabaseAdmin: AnySupabase): ProtectedMetaPageDeps {
  const rpc = createServiceRpcCaller(supabaseAdmin);
  return {
    store: createMetaPageReconciliationStore(rpc, createProtectedBindingReader(supabaseAdmin)),
    provider: createMetaPageReconciliationProvider({
      // The configured Graph version wins. A malformed configured value
      // refuses inside the provider; it never selects another version.
      graphVersion: Deno.env.get('FACEBOOK_GRAPH_API_VERSION') ?? null,
    }),
    transport: createMetaRefreshTransport({
      supabaseUrl: Deno.env.get('SUPABASE_URL') ?? '',
      serviceRoleKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      readProfileEmail: (userId: string) =>
        supabaseAdmin
          .from('profiles')
          .select('id, email')
          .eq('id', userId)
          .maybeSingle(),
    }),
  };
}

// ---------------------------------------------------------------------------
// The protected cadence
// ---------------------------------------------------------------------------

/**
 * The protected Meta accounts with an unknown token expiry, and what the
 * cadence table and the bound grant know about them.
 *
 * This is bookkeeping, not authority: no token, no scope, no identity.
 */
interface CadencePopulation {
  /** The protected Meta accounts whose token expiry is unknown. */
  accounts: CadenceAccountRow[];
  /** The cadence rows scoped to the current binding, keyed by account id. */
  rows: Map<string, CadenceRowView>;
  /**
   * The bound User grant expiry, keyed by account id. A null value means the
   * expiry is unknown: either there is no binding, or the binding has no
   * known expiry.
   */
  grantExpiries: Map<string, string | null>;
  /** The anchor timestamp (`updated_at` / `created_at`) of each account's current Page binding. */
  bindingCreatedAt: Map<string, string | null>;
  /** The full binding snapshot captured at selection time for relink detection. */
  bindingsByAccount: Map<string, ProtectedBindingView>;
  /**
   * Whether every read behind this population came back whole. An INCOMPLETE
   * population is an unknown answer: the selection starts nothing and the
   * health block refuses to classify from it. A missing row is never a
   * confirmed absence.
   */
  complete: boolean;
}

/**
 * The account row the cadence population carries.
 *
 * The cadence reads the full row, because the selected account then goes
 * through the same sweep loop as every other account. The sweep already
 * reads the full row; the cadence adds no new secret handling.
 */
interface CadenceAccountRow extends SocialAccountWithDetails {
  is_active: boolean;
  needs_reauth: boolean;
}

/**
 * The narrow account row the health population carries.
 *
 * The health query selects a projection, so it declares its own row type
 * instead of borrowing the full sweep row.
 */
interface HealthAccountRow {
  id: string;
  user_id: string;
  platform: string;
  platform_username?: string;
  token_expires_at: string | null;
  needs_reauth?: boolean;
  is_active?: boolean;
}

function toCadenceAccountView(account: CadenceAccountRow): CadenceAccountView {
  return {
    id: account.id,
    user_id: account.user_id,
    platform: account.platform,
    token_expires_at: account.token_expires_at ?? null,
    is_active: account.is_active === true,
    needs_reauth: account.needs_reauth === true,
  };
}

/**
 * The rows one bounded read may return.
 *
 * PostgREST caps a response, so an unbounded read silently truncates: a
 * missing cadence row makes a reconciled account due again, and a missing
 * Story row hides a live job. Every collection read below is walked in
 * bounded pages instead.
 */
const READ_PAGE_SIZE = 500;
const READ_MAX_PAGES = 40;
const METADATA_BATCH_CHUNK_SIZE = 200;
const METADATA_BATCH_CONCURRENCY = 4;
const GRANT_METADATA_BATCH_SIZE = METADATA_BATCH_CHUNK_SIZE * METADATA_BATCH_CONCURRENCY;
const STORY_DEFERRAL_MARKERS_DESCRIPTION =
  'Per-account Story-guard retry markers for protected cadence queue rotation without altering reconciliation evidence';

/**
 * One query of a bounded page read, the way the clients build it.
 *
 * The structural shape is what the read needs: the chainable filters of the
 * candidate read and the page bound. The concrete builder of the driver is
 * cast at the call site, the same way `AuthorityTable` is in
 * `protectedAccountCutover.ts`.
 */
interface CadencePageQuery extends PromiseLike<{ data?: unknown; error?: unknown }> {
  eq(column: string, value: unknown): CadencePageQuery;
  gt(column: string, value: unknown): CadencePageQuery;
  in(column: string, values: unknown[]): CadencePageQuery;
  is(column: string, value: unknown): CadencePageQuery;
  not(column: string, operator: string, value: string): CadencePageQuery;
  order(column: string, options?: { ascending?: boolean }): CadencePageQuery;
  limit(count: number): CadencePageQuery;
  abortSignal?(signal: AbortSignal): CadencePageQuery;
}

interface CadencePageTable {
  select(columns: string): CadencePageQuery;
}

interface PagedReadResult {
  rows: unknown[];
  complete: boolean;
  truncated: boolean;
  failed: boolean;
  budgetExhausted: boolean;
}

type DeadlineQueryResult<T> =
  | { aborted: false; value: T }
  | { aborted: true };

function withOptionalAbortSignal(
  query: CadencePageQuery,
  signal: AbortSignal | undefined,
): CadencePageQuery {
  return signal && typeof query.abortSignal === 'function' ? query.abortSignal(signal) : query;
}

async function awaitQueryWithDeadline<T extends { data?: unknown; error?: unknown }>(
  buildQuery: (signal: AbortSignal | undefined) => PromiseLike<T>,
  deadlineMs: number | undefined,
): Promise<DeadlineQueryResult<T>> {
  if (deadlineMs === undefined) {
    return { aborted: false, value: await buildQuery(undefined) };
  }
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    return { aborted: true };
  }

  const controller = new AbortController();
  let timedOut = false;
  let timerId: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<DeadlineQueryResult<T>>((resolve) => {
    timerId = setTimeout(() => {
      timedOut = true;
      controller.abort();
      resolve({ aborted: true });
    }, remainingMs);
  });

  const queryPromise = Promise.resolve()
    .then(() => buildQuery(controller.signal))
    .then(
      (value): DeadlineQueryResult<T> => {
        if (timedOut || controller.signal.aborted) {
          return { aborted: true };
        }
        return { aborted: false, value };
      },
      (reason) => {
        if (timedOut || controller.signal.aborted) {
          return { aborted: true as const };
        }
        throw reason;
      },
    );
  // Prevent unhandled rejections if timeoutPromise settles first and the aborted fetch rejects later.
  queryPromise.catch(() => {});

  try {
    return await Promise.race([queryPromise, timeoutPromise]);
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

/**
 * Awaits an ALREADY STARTED read for at most until `deadlineMs`, without
 * abandoning what it produced.
 *
 * Unlike `awaitQueryWithDeadline` this does not build or abort a query: it only
 * stops WAITING for one that is already in flight, so an already-settled read
 * is always taken — even when the deadline has passed by the time the caller
 * gets here. A read that has not settled by then is reported as unavailable
 * and keeps running in the background; its own query deadline still bounds it,
 * and its rejection stays handled so it can never surface as an unhandled
 * rejection.
 */
async function awaitSettledWithin<T>(
  promise: Promise<T>,
  deadlineMs: number,
): Promise<{ available: true; value: T } | { available: false }> {
  let outcome: { available: true; value: T } | null = null;
  const tracked = promise.then(
    (value) => {
      outcome = { available: true as const, value };
    },
    () => {
      outcome = null;
    },
  );
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    // A zero delay still yields to the microtask queue first, so a read that
    // already settled is never reported as unavailable.
    timerId = setTimeout(resolve, Math.max(0, deadlineMs - Date.now()));
  });
  try {
    await Promise.race([tracked, expired]);
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
  return outcome ?? { available: false };
}

/**
 * One bounded `app_settings` value read, addressed by its key.
 *
 * Only the `value` column is selected. What an absent row, a returned error,
 * or a spent deadline MEANS is the caller's decision: the same read decides
 * "no cursor" for the grant scan and "alerts stay enabled" for the admin
 * toggle, so this returns the raw outcome instead of an interpreted one.
 */
async function readAppSettingValue(
  supabaseAdmin: AnySupabase,
  key: string,
  deadlineMs: number | undefined,
): Promise<DeadlineQueryResult<{ data?: unknown; error?: unknown }>> {
  return awaitQueryWithDeadline((signal) => {
    const baseQuery = (supabaseAdmin.from('app_settings') as CadencePageTable)
      .select('value')
      .eq('key', key);
    const boundedQuery = withOptionalAbortSignal(baseQuery, signal) as CadencePageQuery & {
      maybeSingle(): PromiseLike<{ data?: unknown; error?: unknown }>;
    };
    return boundedQuery.maybeSingle();
  }, deadlineMs);
}

/**
 * Reads every row of one table, in bounded keyset pages.
 *
 * Keyset pagination (`orderBy > lastKey`) avoids the silent row skipping that
 * offset `.range()` suffers when earlier-page rows are deleted or deactivated
 * between page requests.
 */
async function readRowsInPages(input: {
  supabaseAdmin: AnySupabase;
  table: string;
  columns: string;
  orderBy: string;
  filter: (query: CadencePageQuery) => CadencePageQuery;
  event: string;
  initialAfterId?: string | number | null;
  deadlineMs?: number;
}): Promise<PagedReadResult> {
  const rows: unknown[] = [];
  let lastKey: string | number | null = input.initialAfterId ?? null;
  for (let page = 0; page < READ_MAX_PAGES; page += 1) {
    let queryResult: DeadlineQueryResult<{ data?: unknown; error?: unknown }>;
    try {
      queryResult = await awaitQueryWithDeadline((signal) => {
        let query = (input.supabaseAdmin.from(input.table) as CadencePageTable)
          .select(input.columns);
        query = input.filter(query);
        if (lastKey !== null) {
          query = query.gt(input.orderBy, lastKey);
        }
        return withOptionalAbortSignal(
          query.order(input.orderBy, { ascending: true }).limit(READ_PAGE_SIZE),
          signal,
        );
      }, input.deadlineMs);
    } catch {
      // A thrown transport rejection must fail this read CLOSED, never abort
      // the caller: `readMetaGrantScanCandidates` and the fleet scan both run
      // inside `reportAccountHealth`, whose independent grant alerting and
      // cursor persistence must survive one table read failing.
      console.error('[refresh-tokens] protected cadence read failed', {
        event: input.event,
      });
      return { rows, complete: false, truncated: false, failed: true, budgetExhausted: false };
    }
    if (queryResult.aborted) {
      console.error('[refresh-tokens] protected cadence page read reached health budget', {
        event: input.event,
      });
      return { rows, complete: false, truncated: true, failed: false, budgetExhausted: true };
    }
    const { data, error } = queryResult.value;
    if (error || !Array.isArray(data)) {
      console.error('[refresh-tokens] protected cadence read failed', {
        event: input.event,
      });
      return { rows, complete: false, truncated: false, failed: true, budgetExhausted: false };
    }
    if (data.length === 0) {
      return { rows, complete: true, truncated: false, failed: false, budgetExhausted: false };
    }
    rows.push(...data);
    if (data.length < READ_PAGE_SIZE) {
      return { rows, complete: true, truncated: false, failed: false, budgetExhausted: false };
    }
    const tail = data[data.length - 1] as Record<string, unknown> | null;
    const nextKey = tail?.[input.orderBy];
    if (
      (typeof nextKey !== 'string' && typeof nextKey !== 'number') ||
      nextKey === '' ||
      nextKey === lastKey
    ) {
      console.error('[refresh-tokens] protected cadence read invalid cursor', {
        event: input.event,
      });
      return { rows, complete: false, truncated: false, failed: true, budgetExhausted: false };
    }
    lastKey = nextKey;
  }
  // All READ_MAX_PAGES full pages were read (20,000 rows). Probe one row
  // beyond `lastKey` so an exact 20,000-row table is reported complete.
  let probeResult: DeadlineQueryResult<{ data?: unknown; error?: unknown }>;
  try {
    probeResult = await awaitQueryWithDeadline((signal) => {
      let probeQuery = (input.supabaseAdmin.from(input.table) as CadencePageTable)
        .select(input.orderBy);
      probeQuery = input.filter(probeQuery);
      if (lastKey !== null) {
        probeQuery = probeQuery.gt(input.orderBy, lastKey);
      }
      return withOptionalAbortSignal(
        probeQuery.order(input.orderBy, { ascending: true }).limit(1),
        signal,
      );
    }, input.deadlineMs);
  } catch {
    console.error('[refresh-tokens] protected cadence read failed', {
      event: input.event,
    });
    return { rows, complete: false, truncated: false, failed: true, budgetExhausted: false };
  }
  if (probeResult.aborted) {
    console.error('[refresh-tokens] protected cadence page probe reached health budget', {
      event: input.event,
    });
    return { rows, complete: false, truncated: true, failed: false, budgetExhausted: true };
  }
  const { data: probeData, error: probeError } = probeResult.value;
  if (probeError || !Array.isArray(probeData)) {
    console.error('[refresh-tokens] protected cadence read failed', {
      event: input.event,
    });
    return { rows, complete: false, truncated: false, failed: true, budgetExhausted: false };
  }
  if (probeData.length === 0) {
    return { rows, complete: true, truncated: false, failed: false, budgetExhausted: false };
  }
  console.error('[refresh-tokens] protected cadence read truncated', {
    event: input.event,
  });
  return { rows, complete: false, truncated: true, failed: false, budgetExhausted: false };
}

/** The Page linkage of one account: the Facebook User credential it holds. */
interface ProtectedBindingView {
  userId: string;
  credentialId: string;
  /** Per-account monotonic connection fence; advances on every relink. */
  connectionVersion: number | null;
  /**
   * When the account became Page-linked. The per-account anchor of the
   * activation grace: a newly linked account gets its full grace.
   */
  createdAt: string | null;
  /** When the binding row was last updated (e.g., an in-place rebind). */
  updatedAt: string | null;
}

const BINDING_COLUMNS =
  'social_account_id, user_id, credential_id, connection_version, created_at, updated_at';

function parseProtectedBindingRow(
  row: Record<string, unknown> | null | undefined,
): (ProtectedBindingView & { accountId: string }) | null {
  const accountId = String(row?.social_account_id ?? '');
  const userId = String(row?.user_id ?? '');
  const credentialId = String(row?.credential_id ?? '');
  if (!accountId || !userId || !credentialId) return null;
  const rawVersion = row?.connection_version;
  const connectionVersion = typeof rawVersion === 'number' && Number.isSafeInteger(rawVersion)
    ? rawVersion
    : null;
  return {
    accountId,
    userId,
    credentialId,
    connectionVersion,
    createdAt: typeof row?.created_at === 'string' ? row.created_at : null,
    updatedAt: typeof row?.updated_at === 'string' ? row.updated_at : null,
  };
}

function bindingAnchorTimestamp(
  binding: Pick<ProtectedBindingView, 'createdAt' | 'updatedAt'> | undefined,
): string | null {
  if (!binding) return null;
  const createdMs = parseIsoTimestamp(binding.createdAt);
  const updatedMs = parseIsoTimestamp(binding.updatedAt);
  if (createdMs !== null && updatedMs !== null) {
    return updatedMs >= createdMs ? binding.updatedAt : binding.createdAt;
  }
  return binding.updatedAt ?? binding.createdAt ?? null;
}

/**
 * Reads rows matching a bounded set of IDs in fixed-size `.in()` chunks with
 * bounded concurrency so large unrelated tables never hit the global 20,000-row
 * scan cap and metadata batches finish within the worker health budget.
 */
async function readRowsInIdChunks(input: {
  supabaseAdmin: AnySupabase;
  table: string;
  columns: string;
  keyColumn: string;
  ids: readonly string[];
  event: string;
  deadlineMs?: number;
  onChunkSettled?: (chunkIds: readonly string[], chunkRows: readonly Record<string, unknown>[]) => void;
}): Promise<{ rows: Array<Record<string, unknown>>; complete: boolean; budgetExhausted: boolean }> {
  const uniqueIds = [...new Set(input.ids.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return { rows: [], complete: true, budgetExhausted: false };

  const chunks: string[][] = [];
  for (let i = 0; i < uniqueIds.length; i += METADATA_BATCH_CHUNK_SIZE) {
    chunks.push(uniqueIds.slice(i, i + METADATA_BATCH_CHUNK_SIZE));
  }

  const rows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < chunks.length; i += METADATA_BATCH_CONCURRENCY) {
    if (input.deadlineMs !== undefined && isHealthBudgetExhausted(Date.now(), input.deadlineMs)) {
      console.error('[refresh-tokens] protected cadence chunk read reached health budget', {
        event: input.event,
      });
      return { rows, complete: false, budgetExhausted: true };
    }
    const batch = chunks.slice(i, i + METADATA_BATCH_CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map(async (chunk) => {
        try {
          const queryResult = await awaitQueryWithDeadline(
            (signal) =>
              withOptionalAbortSignal(
                (input.supabaseAdmin.from(input.table) as CadencePageTable)
                  .select(input.columns)
                  .in(input.keyColumn, chunk),
                signal,
              ),
            input.deadlineMs,
          );
          if (queryResult.aborted) {
            return { aborted: true as const, ok: false as const, data: [] as Array<Record<string, unknown>> };
          }
          const { data, error } = queryResult.value;
          if (error || !Array.isArray(data)) {
            return { aborted: false as const, ok: false as const, data: [] as Array<Record<string, unknown>> };
          }
          const typedData = data as Array<Record<string, unknown>>;
          // Emit each settled chunk immediately so an outer wait cutoff can
          // still retain partial rows while a sibling chunk stays in flight.
          input.onChunkSettled?.(chunk, typedData);
          return { aborted: false as const, ok: true as const, data: typedData };
        } catch {
          return { aborted: false as const, ok: false as const, data: [] as Array<Record<string, unknown>> };
        }
      }),
    );
    if (batchResults.some((result) => result.aborted)) {
      console.error('[refresh-tokens] protected cadence chunk read reached health budget', {
        event: input.event,
      });
      return { rows, complete: false, budgetExhausted: true };
    }
    for (const result of batchResults) {
      if (!result.ok) {
        console.error('[refresh-tokens] protected cadence read failed', {
          event: input.event,
        });
        return { rows, complete: false, budgetExhausted: false };
      }
      rows.push(...result.data);
    }
  }
  return { rows, complete: true, budgetExhausted: false };
}

/**
 * Reads the Page linkage of the given protected accounts.
 *
 * The binding table carries identifiers only. It IS the Page linkage: a
 * Facebook Page and a Page-linked Instagram account hold one, and a direct
 * Instagram login cannot (the credential writer refuses it).
 */
async function readProtectedBindings(
  supabaseAdmin: AnySupabase,
  accountIds: readonly string[],
  options?: { deadlineMs?: number },
): Promise<{ bindings: Map<string, ProtectedBindingView>; complete: boolean; budgetExhausted: boolean }> {
  const bindings = new Map<string, ProtectedBindingView>();
  const read = await readRowsInIdChunks({
    supabaseAdmin,
    table: 'facebook_user_credential_bindings',
    columns: BINDING_COLUMNS,
    keyColumn: 'social_account_id',
    ids: accountIds,
    event: 'protected_cadence_binding_read_failed',
    deadlineMs: options?.deadlineMs,
  });
  for (const row of read.rows) {
    const parsed = parseProtectedBindingRow(row);
    if (!parsed || bindings.has(parsed.accountId)) continue;
    bindings.set(parsed.accountId, {
      userId: parsed.userId,
      credentialId: parsed.credentialId,
      connectionVersion: parsed.connectionVersion,
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
    });
  }
  return { bindings, complete: read.complete, budgetExhausted: read.budgetExhausted };
}

/**
 * Reads the User grant expiry of the given credentials.
 *
 * The read is COLUMN LEVEL and never selects the token: the credential read
 * asks for the expiry and nothing else. A grant that expires soon, or that
 * has already expired, is reported to the admin. It is never latched: only
 * the owner can renew it.
 */
async function readGrantExpiries(
  supabaseAdmin: AnySupabase,
  credentialIds: readonly string[],
  options?: { deadlineMs?: number },
): Promise<{ expiries: Map<string, string | null>; complete: boolean; budgetExhausted: boolean }> {
  const expiries = new Map<string, string | null>();
  const read = await readRowsInIdChunks({
    supabaseAdmin,
    table: 'facebook_user_credentials',
    columns: 'id, token_expires_at',
    keyColumn: 'id',
    ids: credentialIds,
    event: 'protected_cadence_grant_read_failed',
    deadlineMs: options?.deadlineMs,
  });
  for (const row of read.rows) {
    const id = String(row?.id ?? '');
    if (!id) continue;
    const expiry = row?.token_expires_at;
    expiries.set(id, typeof expiry === 'string' ? expiry : null);
  }
  return { expiries, complete: read.complete, budgetExhausted: read.budgetExhausted };
}

/**
 * The grant expiry of every given account, keyed by account id.
 *
 * A null value means the expiry is unknown: either there is no Page linkage,
 * or the grant has no known expiry.
 */
function grantExpiriesForAccounts(
  bindings: Map<string, ProtectedBindingView>,
  grantExpiries: Map<string, string | null>,
  accountIds: string[],
): Map<string, string | null> {
  const result = new Map<string, string | null>();
  for (const accountId of accountIds) {
    const binding = bindings.get(accountId);
    if (!binding) {
      result.set(accountId, null);
      continue;
    }
    result.set(accountId, grantExpiries.get(binding.credentialId) ?? null);
  }
  return result;
}

/**
 * Reads the protected Page-linked accounts with an unknown token expiry,
 * together with their cadence rows and their bound grant expiry.
 *
 * The accounts with a KNOWN expiry are deliberately not read: they stay on
 * the existing 7-day rule, and the capability backfill depends on that path.
 *
 * An account must hold an OWNER-MATCHED Facebook User credential binding.
 * That binding IS the Page linkage, and the Page reconciliation is the only
 * thing the cadence can run. A protected direct Instagram account and an
 * unbound Meta account have no Page to reconcile, so they never take a
 * cadence slot.
 */
async function readCadencePopulation(input: {
  supabaseAdmin: AnySupabase;
  protectedContext: ProtectedRefreshContext;
}): Promise<CadencePopulation> {
  const empty: CadencePopulation = {
    accounts: [],
    rows: new Map<string, CadenceRowView>(),
    grantExpiries: new Map<string, string | null>(),
    bindingCreatedAt: new Map<string, string | null>(),
    bindingsByAccount: new Map<string, ProtectedBindingView>(),
    complete: false,
  };

  const accountRead = await readRowsInPages({
    supabaseAdmin: input.supabaseAdmin,
    table: 'social_accounts',
    columns: '*',
    orderBy: 'id',
    filter: (query: CadencePageQuery) =>
      query
        .eq('is_active', true)
        .in('platform', ['facebook', 'instagram'])
        .is('token_expires_at', null),
    event: 'protected_cadence_account_read_failed',
  });
  if (!accountRead.complete) return empty;

  const candidateAccounts = (accountRead.rows as CadenceAccountRow[]).filter((account) =>
    input.protectedContext.accountMode(account) === 'protected' &&
    isProtectedMetaRefreshPlatform(account.platform)
  );
  if (candidateAccounts.length === 0) {
    return { ...empty, complete: true };
  }

  const bindingsRead = await readProtectedBindings(
    input.supabaseAdmin,
    candidateAccounts.map((account) => account.id),
  );
  const protectedAccounts = candidateAccounts.filter((account) => {
    const binding = bindingsRead.bindings.get(account.id);
    // The binding must belong to the same owner: a cross-owner row is not
    // this account's Page linkage.
    return binding !== undefined && binding.userId === account.user_id;
  });
  if (protectedAccounts.length === 0) {
    return {
      ...empty,
      complete: bindingsRead.complete,
    };
  }

  const credentialIds = protectedAccounts
    .map((account) => bindingsRead.bindings.get(account.id)?.credentialId ?? '')
    .filter((id) => id.length > 0);
  const grantsRead = await readGrantExpiries(input.supabaseAdmin, credentialIds);
  // An incomplete Page-linkage or grant read is an unknown answer: the
  // population cannot claim to know which accounts are Page-linked, so the
  // selection starts nothing this run.
  const complete = bindingsRead.complete && grantsRead.complete;

  const protectedAccountIds = protectedAccounts.map((account) => account.id);
  const rowsRead = await readCadenceRows(input.supabaseAdmin, protectedAccountIds);
  const bindingCreatedAt = new Map<string, string | null>();
  const bindingsByAccount = new Map<string, ProtectedBindingView>();
  const scopedRows = new Map<string, CadenceRowView>();
  for (const account of protectedAccounts) {
    const binding = bindingsRead.bindings.get(account.id);
    if (binding) {
      bindingsByAccount.set(account.id, binding);
    }
    const anchorTimestamp = bindingAnchorTimestamp(binding);
    bindingCreatedAt.set(account.id, anchorTimestamp);
    const rawRow = rowsRead.rows.get(account.id);
    const scopedRow = scopeCadenceRowToBinding(rawRow, anchorTimestamp);
    if (scopedRow !== undefined) {
      scopedRows.set(account.id, scopedRow);
    }
  }
  const grantExpiryMap = grantExpiriesForAccounts(
    bindingsRead.bindings,
    grantsRead.expiries,
    protectedAccountIds,
  );

  return {
    accounts: protectedAccounts,
    rows: scopedRows,
    grantExpiries: grantExpiryMap,
    bindingCreatedAt,
    bindingsByAccount,
    complete: complete && rowsRead.complete,
  };
}

interface CadenceRowsReadResult {
  rows: Map<string, CadenceRowView>;
  checkedAccountIds: Set<string>;
  complete: boolean;
  budgetExhausted: boolean;
}

function parseCadenceRowView(row: Record<string, unknown>): CadenceRowView | null {
  const id = String(row?.social_account_id ?? '');
  if (!id) return null;
  return {
    social_account_id: id,
    last_success_at: typeof row.last_success_at === 'string' ? row.last_success_at : null,
    last_outcome_at: typeof row.last_outcome_at === 'string' ? row.last_outcome_at : null,
    created_at: typeof row.created_at === 'string' ? row.created_at : null,
    last_outcome: typeof row.last_outcome === 'string' ? row.last_outcome : null,
    last_reason: typeof row.last_reason === 'string' ? row.last_reason : null,
  };
}

/**
 * Reads cadence bookkeeping rows strictly scoped to the given active/eligible
 * Meta `social_account_id`s in bounded `.in()` chunks, so deactivated accounts'
 * historical rows in `meta_protected_refresh_cadence` never exhaust the page cap.
 *
 * The outcome and its reason travel with the row: the health block needs
 * them to tell a reconciliation attempt from a guard deferral.
 */
async function readCadenceRows(
  supabaseAdmin: AnySupabase,
  accountIds: readonly string[],
  options?: {
    deadlineMs?: number;
    partialRows?: Map<string, CadenceRowView>;
    partialCheckedAccountIds?: Set<string>;
  },
): Promise<CadenceRowsReadResult> {
  const rows = options?.partialRows ?? new Map<string, CadenceRowView>();
  const checkedAccountIds = options?.partialCheckedAccountIds ?? new Set<string>();
  const read = await readRowsInIdChunks({
    supabaseAdmin,
    table: 'meta_protected_refresh_cadence',
    columns:
      'social_account_id, last_success_at, last_outcome_at, created_at, last_outcome, last_reason',
    keyColumn: 'social_account_id',
    ids: accountIds,
    event: 'protected_cadence_row_read_failed',
    deadlineMs: options?.deadlineMs,
    onChunkSettled: (chunkIds, chunkRows) => {
      for (const row of chunkRows) {
        const parsed = parseCadenceRowView(row);
        if (!parsed || rows.has(parsed.social_account_id)) continue;
        rows.set(parsed.social_account_id, parsed);
      }
      for (const accountId of chunkIds) {
        checkedAccountIds.add(accountId);
      }
    },
  });
  return {
    rows,
    checkedAccountIds,
    complete: read.complete,
    budgetExhausted: read.budgetExhausted,
  };
}

/**
 * Whether the legacy analytics bootstrap is running.
 *
 * The bootstrap's input fence includes the capability and the connection
 * rows, so a reconciliation in the middle of a bootstrap run would end that
 * job as `stale_capture`. The bootstrap job tables are not readable by the
 * service role, so the master switch is the signal.
 *
 * The switch is stored as a JSON BOOLEAN, not as a JSON string: the
 * migration inserts `'false'` into a `jsonb` column, which is the boolean
 * `false`. Only an explicit `true`/`false` — boolean or string — is a
 * readable answer; ANY other value is unreadable.
 *
 * An unreadable switch is NOT read as "the bootstrap is stopped". The guard
 * fails CLOSED: the caller starts no cadence account for that run.
 */
async function readLegacyBootstrapSwitch(
  supabaseAdmin: AnySupabase,
): Promise<{ running: boolean; readable: boolean }> {
  try {
    const { data, error } = await supabaseAdmin
      .from('app_settings')
      .select('value')
      .eq('key', 'analytics_legacy_bootstrap_enabled')
      .maybeSingle();
    if (error || !data) {
      console.error('[refresh-tokens] bootstrap switch read failed', {
        event: 'protected_cadence_bootstrap_switch_unreadable',
      });
      return { running: false, readable: false };
    }
    const value = data.value;
    if (value === true || value === 'true') return { running: true, readable: true };
    if (value === false || value === 'false') return { running: false, readable: true };
    // A null, a missing value or an unexpected shape is not "the bootstrap
    // is off": the switch cannot be read, so the run starts nothing.
    console.error('[refresh-tokens] bootstrap switch value is not readable', {
      event: 'protected_cadence_bootstrap_switch_unreadable',
    });
    return { running: false, readable: false };
  } catch {
    console.error('[refresh-tokens] bootstrap switch read failed', {
      event: 'protected_cadence_bootstrap_switch_unreadable',
    });
    return { running: false, readable: false };
  }
}

/**
 * The Story job phases that will never move again.
 *
 * `uncertain` is one of them: the Story worker settles an ambiguous
 * publication as `uncertain` and only a `failed` job can be retried, so an
 * uncertain job never reaches another checkpoint.
 */
const TERMINAL_STORY_PHASES = new Set(['published', 'failed', 'uncertain']);

/**
 * The Story job phases the lifecycle binds to a checkpoint deadline.
 *
 * Only THESE FOUR may be treated as abandoned past `give_up_at`: their
 * checkpoint RPC refuses every call past the bound, so the job can never
 * pass a checkpoint again with or without a reconciliation. A phase this
 * code does not recognise has no known deadline semantics, so it is guarded
 * whatever its bound.
 */
const LIVE_STORY_PHASES = new Set(['queued', 'creating', 'processing', 'publishing']);

/**
 * The accounts whose Instagram Story job is still in flight.
 *
 * A reconciliation advances the Instagram capability generation, and a Story
 * job in flight fails its next checkpoint when the generation moves. The
 * account is skipped for that run; it is not failed and not recorded.
 *
 * Only the NON-TERMINAL phases are fetched, so the historical rows cannot
 * fill the response and hide a live job.
 *
 * Two deadline rules, from the job lifecycle itself:
 *
 *   - an `awaiting_reel` job is guarded whatever its `give_up_at`. The
 *     enqueue trigger accepts that phase and RESETS the bound without
 *     changing the captured generation, so a job past its bound is not
 *     abandoned: it can still be enqueued, and a reconciliation now would
 *     then fail its checkpoint;
 *   - a queued, creating, processing or publishing job past its bound is NOT
 *     guarded. Its checkpoint RPC refuses every call past `give_up_at`, so
 *     the job can never pass a checkpoint again — with or without a
 *     reconciliation.
 *
 * Every phase that reaches this function and is neither terminal nor a KNOWN
 * checkpoint-bound phase past its deadline is guarded — including a phase
 * this code does not recognise. The guard cannot know that an unknown phase
 * is settled, or that it cannot be requeued past its deadline, and an
 * unknown answer is not a safe one to advance a fence on.
 *
 * A failed or incomplete read is NOT read as "no job in flight": the guard
 * cannot be evaluated, and the reconciliation would advance a fence on
 * unknown data.
 */
async function accountsWithStoryJobsInFlight(
  supabaseAdmin: AnySupabase,
  accountIds: string[],
): Promise<{ guarded: Set<string>; readable: boolean }> {
  const guarded = new Set<string>();
  if (accountIds.length === 0) return { guarded, readable: true };

  const read = await readRowsInPages({
    supabaseAdmin,
    table: 'instagram_story_jobs',
    columns: 'id, social_account_id, phase, give_up_at',
    orderBy: 'id',
    filter: (query: CadencePageQuery) =>
      query
        .in('social_account_id', accountIds)
        .not('phase', 'in', '("published","failed","uncertain")'),
    event: 'protected_cadence_story_guard_unreadable',
  });
  if (!read.complete) return { guarded, readable: false };

  const nowMs = Date.now();
  for (const row of read.rows as Array<Record<string, unknown>>) {
    const accountId = String(row?.social_account_id ?? '');
    const phase = String(row?.phase ?? '');
    if (!accountId || !phase) continue;
    if (TERMINAL_STORY_PHASES.has(phase)) continue;
    if (phase === 'awaiting_reel') {
      // Guarded whatever its bound: the enqueue trigger resets `give_up_at`
      // and keeps the captured generation, so the job is not abandoned past
      // the bound.
      guarded.add(accountId);
      continue;
    }
    const giveUpMs = parseStoryBound(row?.give_up_at);
    if (giveUpMs === null || giveUpMs > nowMs) {
      // Still within its bound, or boundless: guarded.
      guarded.add(accountId);
      continue;
    }
    // Past the bound the checkpoint RPC refuses every call — but ONLY for
    // the four phases the lifecycle binds to a checkpoint deadline. A phase
    // this code does not recognise may still be requeued after its
    // deadline, so an unknown answer is guarded, never abandoned.
    if (LIVE_STORY_PHASES.has(phase)) continue;
    guarded.add(accountId);
  }
  return { guarded, readable: true };
}

/** The timestamp of a Story job's own bound, or null when it has none. */
function parseStoryBound(value: unknown): number | null {
  if (typeof value !== "string" || value === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Records one protected account outcome in the cadence table.
 *
 * The RPC is the only writer: the service role may read the table and may
 * not write it directly. A failed call is logged and nothing else: a lost
 * call only makes the account due sooner.
 */
async function recordCadenceOutcome(input: {
  supabaseAdmin: AnySupabase;
  userId: string;
  socialAccountId: string;
  outcome: Parameters<typeof cadenceOutcomeRecord>[0];
  /**
   * A guard deferral rotates the queue only: the RPC never lets it
   * overwrite the attempt evidence of a settled reconciliation.
   */
  isGuardDeferral?: boolean;
}): Promise<void> {
  const record = cadenceOutcomeRecord(input.outcome);
  try {
    const { error } = await input.supabaseAdmin.rpc(
      'record_meta_protected_refresh_outcome',
      {
        p_user_id: input.userId,
        p_social_account_id: input.socialAccountId,
        p_outcome: record.outcome,
        p_reason: record.reason,
        p_is_guard_deferral: input.isGuardDeferral === true,
      },
    );
    if (error) {
      console.error('[refresh-tokens] protected cadence write failed', {
        event: 'protected_cadence_write_failed',
        outcome: record.outcome,
      });
    }
  } catch {
    console.error('[refresh-tokens] protected cadence write failed', {
      event: 'protected_cadence_write_failed',
      outcome: record.outcome,
    });
  }
}

interface StoryDeferralMarkersRead {
  markers: Map<string, StoryDeferralMarker>;
  readable: boolean;
  rowPresent: boolean;
  version: string | null;
  updatedAt: string | null;
}

async function readStoryDeferralMarkers(
  supabaseAdmin: AnySupabase,
  options?: { deadlineMs?: number },
): Promise<StoryDeferralMarkersRead> {
  const unreadable: StoryDeferralMarkersRead = {
    markers: new Map(),
    readable: false,
    rowPresent: false,
    version: null,
    updatedAt: null,
  };
  try {
    const queryResult = await awaitQueryWithDeadline(
      (signal) => {
        const baseQuery = (supabaseAdmin.from('app_settings') as CadencePageTable)
          .select('value, updated_at')
          .eq('key', PROTECTED_CADENCE_STORY_DEFERRAL_MARKERS_KEY);
        const boundedQuery = withOptionalAbortSignal(baseQuery, signal) as CadencePageQuery & {
          maybeSingle(): PromiseLike<{ data?: unknown; error?: unknown }>;
        };
        return boundedQuery.maybeSingle();
      },
      options?.deadlineMs,
    );
    if (queryResult.aborted) {
      return unreadable;
    }
    const { data, error } = queryResult.value;
    if (error) {
      return unreadable;
    }
    if (!data) {
      return {
        markers: new Map(),
        readable: true,
        rowPresent: false,
        version: null,
        updatedAt: null,
      };
    }
    const row = data as { value?: unknown; updated_at?: unknown };
    const rawValue = row.value;
    if (rawValue !== null && rawValue !== undefined && !isPlainRecord(rawValue)) {
      return unreadable;
    }
    let version: string | null = null;
    if (isPlainRecord(rawValue) && rawValue._version !== undefined && rawValue._version !== null) {
      if (typeof rawValue._version !== 'string' || rawValue._version.trim().length === 0) {
        return unreadable;
      }
      version = rawValue._version;
    }
    const updatedAt = typeof row.updated_at === 'string' && row.updated_at.length > 0
      ? row.updated_at
      : null;
    return {
      markers: parseStoryDeferralMarkers(rawValue),
      readable: true,
      rowPresent: true,
      version,
      updatedAt,
    };
  } catch {
    return unreadable;
  }
}

async function writeStoryDeferralMarkersCas(
  supabaseAdmin: AnySupabase,
  latest: StoryDeferralMarkersRead,
  nextValue: Record<string, unknown>,
  deadlineMs: number,
): Promise<'written' | 'retry' | 'failed'> {
  if (!latest.rowPresent) {
    const insertResult = await awaitQueryWithDeadline(
      (signal) => {
        const query = (supabaseAdmin.from('app_settings') as unknown as {
          insert(payload: Record<string, unknown>): {
            select(columns: string): CadencePageQuery;
          };
        })
          .insert({
            key: PROTECTED_CADENCE_STORY_DEFERRAL_MARKERS_KEY,
            value: nextValue,
            description: STORY_DEFERRAL_MARKERS_DESCRIPTION,
          })
          .select('key');
        return withOptionalAbortSignal(query, signal);
      },
      deadlineMs,
    );
    if (insertResult.aborted) return 'failed';
    const { error } = insertResult.value;
    if (!error) return 'written';
    return (error as { code?: unknown }).code === '23505' ? 'retry' : 'failed';
  }

  const updateResult = await awaitQueryWithDeadline(
    (signal) => {
      let query = (supabaseAdmin.from('app_settings') as unknown as {
        update(payload: Record<string, unknown>): CadencePageQuery;
      })
        .update({
          value: nextValue,
          description: STORY_DEFERRAL_MARKERS_DESCRIPTION,
          updated_at: new Date().toISOString(),
        })
        .eq('key', PROTECTED_CADENCE_STORY_DEFERRAL_MARKERS_KEY);
      if (latest.version !== null) {
        query = query.eq('value->>_version', latest.version);
      } else {
        query = query.is('value->>_version', null);
        query = latest.updatedAt !== null
          ? query.eq('updated_at', latest.updatedAt)
          : query.is('updated_at', null);
      }
      const selectable = query as CadencePageQuery & {
        select(columns: string): CadencePageQuery;
      };
      return withOptionalAbortSignal(selectable.select('key'), signal);
    },
    deadlineMs,
  );
  if (updateResult.aborted) return 'failed';
  const { data, error } = updateResult.value;
  if (error) return 'failed';
  return Array.isArray(data) && data.length > 0 ? 'written' : 'retry';
}

async function persistStoryDeferralMarkers(input: {
  supabaseAdmin: AnySupabase;
  requestStartedAt: number;
  retentionDays: number;
  pendingUpdates: ReadonlyMap<string, StoryDeferralMarker>;
  clearedAccountIds: ReadonlySet<string>;
  selectionMarkers: ReadonlyMap<string, StoryDeferralMarker>;
}): Promise<void> {
  const logWriteFailed = () => {
    console.error('[protected-cadence] failed to persist Story-guard deferral markers', {
      event: 'protected_cadence_deferral_marker_write_failed',
    });
  };
  const persistDeadlineMs = computeStoryMarkerDeadlineMs(Date.now(), input.requestStartedAt);
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (isHealthBudgetExhausted(Date.now(), persistDeadlineMs)) break;
      const latest = await readStoryDeferralMarkers(input.supabaseAdmin, {
        deadlineMs: persistDeadlineMs,
      });
      if (!latest.readable) break;
      const merged = mergeStoryDeferralMarkers({
        latestMarkers: latest.markers,
        pendingUpdates: input.pendingUpdates,
        clearedAccountIds: input.clearedAccountIds,
        selectionMarkers: input.selectionMarkers,
      });
      const serializedMarkers = serializeStoryDeferralMarkers(
        merged,
        Date.now(),
        input.retentionDays,
      );
      const outcome = await writeStoryDeferralMarkersCas(
        input.supabaseAdmin,
        latest,
        { ...serializedMarkers, _version: crypto.randomUUID() },
        persistDeadlineMs,
      );
      if (outcome === 'written') return;
      if (outcome === 'failed') break;
    }
    logWriteFailed();
  } catch {
    logWriteFailed();
  }
}

/**
 * One protected account outcome, as the cadence records it.
 */
interface CadenceSelection {
  /** The rollout mode of this run. */
  mode: ProtectedCadenceSettings['mode'];
  /** Every due account, in the order they are worked through. */
  due: CadenceAccountRow[];
  /** The age of the oldest recorded success among the due accounts. */
  oldestDueDays: number;
  /** The anchor timestamp of each account's current Page binding. */
  bindingCreatedAt: Map<string, string | null>;
  /** Full selection-time binding snapshots for relink fencing before Story deferrals. */
  bindingsByAccount: Map<string, ProtectedBindingView>;
  /** Separate Story-guard retry markers read at selection time. */
  rawStoryDeferralMarkers: Map<string, StoryDeferralMarker>;
}

/**
 * The response fragment of the cadence.
 *
 * While the rollout is off there is no fragment at all: the response stays
 * exactly as it was before this feature existed. The fragment carries
 * identifiers and counts only, never a token.
 */
function cadenceResponseFragment(
  cadence: CadenceSelection,
  startedIds: string[],
): Record<string, unknown> {
  if (cadence.mode === 'off') return {};
  return {
    cadence: {
      mode: cadence.mode,
      due: cadence.due.map((account) => account.id),
      started: startedIds,
      backlog: Math.max(0, cadence.due.length - startedIds.length),
      oldest_due_days: cadence.oldestDueDays,
    },
  };
}

/**
 * Selects the cadence accounts of this run.
 *
 * The selection runs only on a SCHEDULED sweep: a cron-authenticated request
 * that is neither a manual nor a force refresh. An admin request never starts
 * scheduled cadence work, whatever it asks for.
 *
 * A single-platform filter is honoured exactly: a Facebook-only sweep never
 * picks an Instagram account, and the reverse.
 */
async function selectCadenceAccounts(input: {
  supabaseAdmin: AnySupabase;
  protectedContext: ProtectedRefreshContext;
  settings: ProtectedCadenceSettings;
  now: Date;
  platforms: string[];
  scheduled: boolean;
  requestStartedAt: number;
}): Promise<CadenceSelection> {
  const empty: CadenceSelection = {
    mode: input.settings.mode,
    due: [],
    oldestDueDays: 0,
    bindingCreatedAt: new Map<string, string | null>(),
    bindingsByAccount: new Map<string, ProtectedBindingView>(),
    rawStoryDeferralMarkers: new Map<string, StoryDeferralMarker>(),
  };
  if (input.settings.mode === 'off') return empty;

  // Only a scheduled sweep runs the cadence.
  if (!input.scheduled) return empty;
  // A platform filter that excludes both Meta platforms excludes the cadence.
  if (
    input.platforms.length > 0 &&
    !input.platforms.includes('facebook') &&
    !input.platforms.includes('instagram')
  ) {
    return empty;
  }

  const population = await readCadencePopulation({
    supabaseAdmin: input.supabaseAdmin,
    protectedContext: input.protectedContext,
  });

  // An INCOMPLETE population is an unknown answer. A missing row must never
  // read as a confirmed absence, so the run selects nothing instead of
  // deciding from partial data.
  if (!population.complete) {
    console.log('[protected-cadence] the protected population read is incomplete; no cadence account is started', {
      event: 'protected_cadence_population_incomplete',
    });
    return { ...empty };
  }

  // The requested platform filter applies to the cadence candidates, exactly
  // as it applies to the expiry-driven accounts. Filter before marker I/O so
  // empty-candidate sweeps do not read Story deferral markers.
  const filtered = input.platforms.length > 0
    ? population.accounts.filter((account) => input.platforms.includes(account.platform))
    : population.accounts;
  if (filtered.length === 0) {
    return { ...empty };
  }

  const markerRead = await readStoryDeferralMarkers(input.supabaseAdmin, {
    deadlineMs: computeStoryMarkerDeadlineMs(Date.now(), input.requestStartedAt),
  });
  if (!markerRead.readable) {
    console.error('[protected-cadence] Story deferral markers are unreadable; no cadence account is started', {
      event: 'protected_cadence_deferral_marker_read_failed',
    });
    return { ...empty };
  }
  const rawStoryDeferralMarkers = markerRead.markers;
  const bindingIdentities = new Map<string, StoryDeferralBindingIdentity>();
  for (const [accountId, binding] of population.bindingsByAccount.entries()) {
    bindingIdentities.set(accountId, {
      bindingAnchor: population.bindingCreatedAt.get(accountId) ?? null,
      connectionVersion: binding.connectionVersion,
    });
  }
  const storyDeferralMarkers = storyDeferralRetryTimestamps(
    rawStoryDeferralMarkers,
    bindingIdentities,
  );

  const accountsById = new Map(population.accounts.map((account) => [account.id, account]));
  const dueViews = dueCadenceAccounts({
    accounts: filtered.map(toCadenceAccountView),
    rows: [...population.rows.values()],
    grantExpiries: population.grantExpiries,
    storyDeferralMarkers,
    intervalDays: input.settings.intervalDays,
    nowMs: input.now.getTime(),
    // The population is already the protected Page-linked accounts with an
    // unknown expiry.
    isProtected: () => true,
  });
  const due = dueViews
    .map((view) => accountsById.get(view.id))
    .filter((account): account is CadenceAccountRow => account !== undefined);

  console.log('[protected-cadence] protected cadence selection', {
    event: 'protected_cadence_selection',
    mode: input.settings.mode,
    due: due.length,
    population: population.accounts.length,
  });

  return {
    mode: input.settings.mode,
    due,
    oldestDueDays: oldestDueDays({
      due: dueViews,
      rows: [...population.rows.values()],
      nowMs: input.now.getTime(),
      activatedAtMs: input.settings.activatedAt,
      bindingCreatedAt: population.bindingCreatedAt,
    }),
    bindingCreatedAt: population.bindingCreatedAt,
    bindingsByAccount: population.bindingsByAccount,
    rawStoryDeferralMarkers,
  };
}

type StoryGuardDeferralAction =
  | {
    action: 'skip';
    recordMarker: true;
    bindingAnchor: string | null;
    connectionVersion: number | null;
  }
  | {
    action: 'skip';
    recordMarker: false;
    clearExisting: boolean;
  };

/**
 * Re-reads `facebook_user_credential_bindings` before recording a Story-guard
 * deferral marker.
 *
 * Story-guard skips rotate solely via the binding-scoped deferral marker
 * (never via the unfenced `record_meta_protected_refresh_outcome` RPC, which
 * advances `last_outcome_at` without a binding fence). Only a binding confirmed
 * unchanged since selection records a new marker; confirmed unlinks/relinks
 * clear any existing marker; re-read DB errors leave existing markers untouched.
 */
async function resolveStoryGuardDeferralAction(input: {
  supabaseAdmin: AnySupabase;
  accountId: string;
  userId: string;
  selectionBinding: ProtectedBindingView | undefined;
}): Promise<StoryGuardDeferralAction> {
  if (!input.selectionBinding) {
    console.log('[protected-cadence] Story-guard deferral skipped: missing selection binding snapshot', {
      event: 'cadence_guard_deferral_skipped_relink',
    });
    return { action: 'skip', recordMarker: false, clearExisting: true };
  }
  try {
    const { data: bindingData, error: bindingError } = await input.supabaseAdmin
      .from('facebook_user_credential_bindings')
      .select(BINDING_COLUMNS)
      .eq('social_account_id', input.accountId)
      .maybeSingle();
    if (bindingError) {
      console.error('[protected-cadence] Story-guard binding re-read failed', {
        event: 'protected_cadence_binding_read_failed',
      });
      return { action: 'skip', recordMarker: false, clearExisting: false };
    }
    if (!bindingData) {
      console.log('[protected-cadence] Story-guard deferral skipped: binding unlinked on re-read', {
        event: 'cadence_guard_deferral_skipped_relink',
      });
      return { action: 'skip', recordMarker: false, clearExisting: true };
    }
    const reReadBinding = parseProtectedBindingRow(bindingData as Record<string, unknown>);
    if (
      !reReadBinding ||
      reReadBinding.userId !== input.userId ||
      reReadBinding.credentialId !== input.selectionBinding.credentialId ||
      reReadBinding.connectionVersion !== input.selectionBinding.connectionVersion ||
      reReadBinding.createdAt !== input.selectionBinding.createdAt ||
      reReadBinding.updatedAt !== input.selectionBinding.updatedAt
    ) {
      console.log('[protected-cadence] Story-guard deferral skipped: binding changed after selection', {
        event: 'cadence_guard_deferral_skipped_relink',
      });
      return { action: 'skip', recordMarker: false, clearExisting: true };
    }
    return {
      action: 'skip',
      recordMarker: true,
      bindingAnchor: bindingAnchorTimestamp(reReadBinding),
      connectionVersion: reReadBinding.connectionVersion,
    };
  } catch {
    console.error('[protected-cadence] Story-guard binding re-read failed', {
      event: 'protected_cadence_binding_read_failed',
    });
    return { action: 'skip', recordMarker: false, clearExisting: false };
  }
}

/**
 * Reconciles the due cadence accounts of this run.
 *
 * It runs AFTER the expiry-driven accounts, so a cadence account can never
 * take the budget of an account that is about to expire.
 *
 * The guards are evaluated HERE, as late as possible. The Story job read is
 * the last thing before the capture, because a Story job created after an
 * earlier read can still capture the current credential generation and would
 * then fail its next checkpoint.
 *
 * A skipped account is not recorded as an ATTEMPT: it was never tried. The
 * one exception is the Story-job deferral, which IS recorded as a `deferred`
 * outcome. The queue's rotation key is the last recorded outcome, so an
 * unrecorded deferral would leave the account at its head on every following
 * run and starve the accounts behind it for as long as the job stays live.
 * A recorded deferral puts the account behind the retry backoff instead, and
 * the next due account takes the slot.
 */
async function runCadenceAccounts(input: {
  supabaseAdmin: AnySupabase;
  protectedContext: ProtectedRefreshContext;
  cadence: CadenceSelection;
  sweepStartedAt: number;
  requestStartedAt: number;
  results: RefreshResult[];
  refusedAccountIds: Set<string>;
}): Promise<string[]> {
  const startedIds: string[] = [];
  const { cadence } = input;
  const maxPerRun = input.protectedContext.cadence.maxPerRun;
  const pendingStoryDeferralUpdates = new Map<string, StoryDeferralMarker>();
  const clearedStoryDeferralIds = new Set<string>();

  // The bootstrap guard is global, so it is read once. An UNREADABLE switch
  // fails CLOSED: the guard cannot be evaluated, and a reconciliation would
  // change the input fence of a live bootstrap job.
  const bootstrap = await readLegacyBootstrapSwitch(input.supabaseAdmin);
  if (!bootstrap.readable) {
    console.log('[protected-cadence] the bootstrap switch is unreadable; no cadence account is started');
    return startedIds;
  }
  if (bootstrap.running) {
    console.log('[protected-cadence] the legacy bootstrap is running; no cadence account is started');
    return startedIds;
  }

  for (const account of cadence.due) {
    const defer = (reason: string) => {
      input.results.push({
        id: account.id,
        platform: account.platform,
        status: 'skipped',
        error: reason,
      });
    };

    if (startedIds.length >= maxPerRun) {
      // Once the per-run cap is reached, the remaining due accounts stay in the
      // cadence backlog without writing noisy "skipped" refresh_history rows.
      break;
    }
    if (!mayStartAnotherAccount(Date.now() - input.sweepStartedAt)) {
      defer('Deferred: sweep budget spent');
      break;
    }

    // The Story guard, read as late as possible: immediately before the
    // capture that advances the credential generation.
    const story = await accountsWithStoryJobsInFlight(input.supabaseAdmin, [account.id]);
    if (!story.readable) {
      defer('Deferred: the Instagram Story job guard is unreadable');
      break;
    }
    if (story.guarded.has(account.id)) {
      defer('Deferred: an Instagram Story job is in flight');
      // Re-verify the binding snapshot on every Story-guard deferral so a
      // post-selection unlink/relink clears stale markers instead of carrying
      // backoff onto a replacement binding, and DB read errors leave existing
      // markers untouched.
      const guardResult = await resolveStoryGuardDeferralAction({
        supabaseAdmin: input.supabaseAdmin,
        accountId: account.id,
        userId: account.user_id,
        selectionBinding: cadence.bindingsByAccount.get(account.id),
      });
      if (guardResult.recordMarker) {
        pendingStoryDeferralUpdates.set(account.id, {
          deferredAt: new Date(Date.now()).toISOString(),
          bindingAnchor: guardResult.bindingAnchor,
          connectionVersion: guardResult.connectionVersion,
        });
      } else if (guardResult.clearExisting && cadence.rawStoryDeferralMarkers.has(account.id)) {
        clearedStoryDeferralIds.add(account.id);
      }
      continue;
    }

    // The guard read spends time the budget reserved for this account. A slow
    // read must not start a capture that cannot finish inside the sweep
    // deadline.
    if (!mayStartAnotherAccount(Date.now() - input.sweepStartedAt)) {
      defer('Deferred: sweep budget spent');
      break;
    }

    const dispatchedIds = startedIds.length;
    startedIds.push(account.id);
    const protectedResult = await runProtectedRefresh({
      account,
      trigger: "scheduled",
      bypassCooldown: false,
      protectedContext: input.protectedContext,
      supabaseAdmin: input.supabaseAdmin,
    });
    if (protectedResult) {
      if (protectedResult.error_code === LIFECYCLE_PREREQUISITE_CODE) {
        input.refusedAccountIds.add(account.id);
        // The lifecycle prerequisite refused the dispatch BEFORE any capture
        // began: it is not a start, so it stays out of `started`, out of
        // `processed` and out of the per-run cap. It consumed no capture
        // budget, so the next due account may take its slot.
        startedIds.splice(dispatchedIds, 1);
      } else if (cadence.rawStoryDeferralMarkers.has(account.id)) {
        clearedStoryDeferralIds.add(account.id);
      }
      input.results.push(protectedResult);
    }
  }

  if (pendingStoryDeferralUpdates.size > 0 || clearedStoryDeferralIds.size > 0) {
    await persistStoryDeferralMarkers({
      supabaseAdmin: input.supabaseAdmin,
      requestStartedAt: input.requestStartedAt,
      retentionDays: Math.max(input.protectedContext.cadence.intervalDays, 30),
      pendingUpdates: pendingStoryDeferralUpdates,
      clearedAccountIds: clearedStoryDeferralIds,
      selectionMarkers: cadence.rawStoryDeferralMarkers,
    });
  }

  return startedIds;
}

interface ClassifiedHealthEntry {
  account: HealthAccountRow;
  isProtected: boolean;
  eligible: boolean;
  scopedRow: CadenceRowView | undefined;
  classification: ReturnType<typeof classifyAccountHealth>;
}

interface FleetHealthPolicy {
  includeProtected: boolean;
  cadenceDataComplete: boolean;
  protectedScanComplete: boolean;
  bindingsComplete: boolean;
  cadenceCheckedAccountIds?: ReadonlySet<string>;
  refusedAccountIds: ReadonlySet<string>;
}

interface FleetHealthTotals {
  totalAccounts: number;
  healthyCount: number;
  expiredCount: number;
  needsReauthCount: number;
  protectedStaleCount: number;
  cadenceExcludedCount: number;
}

function classifyFleetInclusion(
  entry: ClassifiedHealthEntry,
  policy: FleetHealthPolicy,
): 'include' | 'exclude_policy' | 'exclude_incomplete_cadence' {
  if (policy.refusedAccountIds.has(entry.account.id)) return 'exclude_policy';
  if (!policy.includeProtected && entry.isProtected) return 'exclude_policy';
  if (
    policy.includeProtected &&
    entry.isProtected &&
    !policy.cadenceDataComplete &&
    (entry.account.token_expires_at ?? null) === null &&
    entry.account.needs_reauth !== true &&
    !(policy.protectedScanComplete &&
      entry.eligible &&
      policy.cadenceCheckedAccountIds?.has(entry.account.id)) &&
    (!policy.bindingsComplete || entry.eligible)
  ) {
    return 'exclude_incomplete_cadence';
  }
  return 'include';
}

function accumulateHealthRows(
  rows: readonly HealthAccountRow[],
  classifyEntry: (account: HealthAccountRow) => ClassifiedHealthEntry,
  policy: FleetHealthPolicy,
  totals: FleetHealthTotals,
): void {
  for (const account of rows) {
    if (policy.refusedAccountIds.has(account.id)) continue;
    const entry = classifyEntry(account);
    const decision = classifyFleetInclusion(entry, policy);
    if (decision !== 'include') {
      if (decision === 'exclude_incomplete_cadence') {
        totals.cadenceExcludedCount += 1;
      }
      continue;
    }
    totals.totalAccounts += 1;
    if (entry.classification.healthy) totals.healthyCount += 1;
    if (entry.classification.expired) totals.expiredCount += 1;
    if (entry.classification.needsReauth) totals.needsReauthCount += 1;
    if (entry.classification.protectedStale) totals.protectedStaleCount += 1;
  }
}

/**
 * Streams active `social_accounts` pages past the 20,000-row cap (or resumes
 * after a timed-out prefix, including an empty prefix when `afterId` is null)
 * without retaining tail rows in memory, bounded by the worker's health deadline.
 */
async function streamHealthAccountTail(input: {
  supabaseAdmin: AnySupabase;
  afterId: string | null;
  deadlineMs: number;
  onPage: (rows: HealthAccountRow[]) => void;
}): Promise<{ complete: boolean; failed: boolean; budgetExhausted: boolean }> {
  let lastKey: string | number | null = input.afterId;
  while (true) {
    let queryResult: DeadlineQueryResult<{ data?: unknown; error?: unknown }>;
    try {
      queryResult = await awaitQueryWithDeadline(
        (signal) => {
          let query = (input.supabaseAdmin.from('social_accounts') as CadencePageTable)
            .select('id, user_id, platform, platform_username, token_expires_at, needs_reauth, is_active')
            .eq('is_active', true);
          if (lastKey !== null) {
            query = query.gt('id', lastKey);
          }
          return withOptionalAbortSignal(
            query.order('id', { ascending: true }).limit(READ_PAGE_SIZE),
            signal,
          );
        },
        input.deadlineMs,
      );
    } catch {
      // A rejected tail query must fail the FLEET score only. Grant alerting and
      // grant-cursor persistence are independent of the tail scan and must still
      // run, so this returns instead of throwing out of `reportAccountHealth`.
      console.error('[health-check] the active account tail scan failed', {
        event: 'protected_health_data_unavailable',
      });
      return { complete: false, failed: true, budgetExhausted: false };
    }
    if (queryResult.aborted) {
      console.error('[health-check] the active account tail scan reached the health budget', {
        event: 'protected_health_tail_budget_exhausted',
      });
      return { complete: false, failed: false, budgetExhausted: true };
    }
    const { data, error } = queryResult.value;
    if (error || !Array.isArray(data)) {
      console.error('[health-check] the active account tail scan failed', {
        event: 'protected_health_data_unavailable',
      });
      return { complete: false, failed: true, budgetExhausted: false };
    }
    if (data.length === 0) return { complete: true, failed: false, budgetExhausted: false };
    input.onPage(data as HealthAccountRow[]);
    if (data.length < READ_PAGE_SIZE) {
      return { complete: true, failed: false, budgetExhausted: false };
    }
    const tail = data[data.length - 1] as Record<string, unknown> | null;
    const nextKey = tail?.id;
    if (
      (typeof nextKey !== 'string' && typeof nextKey !== 'number') ||
      nextKey === '' ||
      nextKey === lastKey
    ) {
      console.error('[health-check] the active account tail scan returned an invalid cursor', {
        event: 'protected_health_data_unavailable',
      });
      return { complete: false, failed: true, budgetExhausted: false };
    }
    lastKey = nextKey;
  }
}

async function readGrantScanCursor(
  supabaseAdmin: AnySupabase,
  options?: { deadlineMs?: number },
): Promise<{ cursor: string | null; unreadable: boolean; budgetExhausted: boolean }> {
  try {
    const queryResult = await readAppSettingValue(
      supabaseAdmin,
      GRANT_SCAN_CURSOR_KEY,
      options?.deadlineMs,
    );
    if (queryResult.aborted) {
      // A timeout is not a missing row: the caller falls back to a row-0 scan,
      // so the distinction has to be visible in the log.
      console.error('[health-check] failed to read the Meta grant scan cursor', {
        event: 'protected_grant_scan_cursor_read_failed',
        reason: 'deadline_exceeded',
      });
      return { cursor: null, unreadable: true, budgetExhausted: true };
    }
    const { data, error } = queryResult.value;
    if (error) {
      console.error('[health-check] failed to read the Meta grant scan cursor', {
        event: 'protected_grant_scan_cursor_read_failed',
        reason: 'query_error',
      });
      return { cursor: null, unreadable: true, budgetExhausted: false };
    }
    if (!data) {
      return { cursor: null, unreadable: false, budgetExhausted: false };
    }
    const value = (data as { value?: unknown }).value;
    if (typeof value === 'string' && value.trim().length > 0) {
      const candidate = value.trim();
      if (UUID_REGEX.test(candidate)) {
        return { cursor: candidate, unreadable: false, budgetExhausted: false };
      }
      // A non-UUID string cannot build a keyset filter: PostgREST rejects it
      // and the sweep takes the failed-scan path, which never clears the row.
      // It is an unknown answer, not a continuation point — the same treatment
      // a malformed value gets — so the sweep scans from row 0 and leaves the
      // stored value alone.
      console.error('[health-check] failed to read the Meta grant scan cursor', {
        event: 'protected_grant_scan_cursor_read_failed',
        reason: 'not_a_uuid',
      });
      return { cursor: null, unreadable: true, budgetExhausted: false };
    }
    if (value !== null && value !== undefined && typeof value !== 'string') {
      // A malformed stored value is an unknown answer, not "no cursor": treating
      // it as absent would let the next sweep overwrite it blindly.
      console.error('[health-check] failed to read the Meta grant scan cursor', {
        event: 'protected_grant_scan_cursor_read_failed',
        reason: 'malformed_value',
      });
      return { cursor: null, unreadable: true, budgetExhausted: false };
    }
    return { cursor: null, unreadable: false, budgetExhausted: false };
  } catch {
    console.error('[health-check] failed to read the Meta grant scan cursor', {
      event: 'protected_grant_scan_cursor_read_failed',
      reason: 'query_rejected',
    });
    return { cursor: null, unreadable: true, budgetExhausted: false };
  }
}

async function rememberGrantScanCursor(
  supabaseAdmin: AnySupabase,
  cursor: string | null,
): Promise<void> {
  try {
    const { error } = await supabaseAdmin
      .from('app_settings')
      .upsert(
        {
          key: GRANT_SCAN_CURSOR_KEY,
          value: cursor,
          description: GRANT_SCAN_CURSOR_DESCRIPTION,
        },
        { onConflict: 'key' },
      );
    if (error) {
      console.error('[health-check] failed to persist Meta grant scan cursor', {
        event: 'protected_grant_scan_cursor_write_failed',
      });
    }
  } catch {
    console.error('[health-check] failed to persist Meta grant scan cursor', {
      event: 'protected_grant_scan_cursor_write_failed',
    });
  }
}

async function readMetaGrantScanCandidates(
  supabaseAdmin: AnySupabase,
  candidateDeadlineMs: number,
  cursorDeadlineMs: number,
): Promise<{
  candidateRows: HealthAccountRow[];
  scanTruncated: boolean;
  scanFailed: boolean;
  budgetExhausted: boolean;
  usedCursor: boolean;
  canPersistCursor: boolean;
  nextCursorToSave: string | null | undefined;
}> {
  const cursorRead = await readGrantScanCursor(supabaseAdmin, { deadlineMs: cursorDeadlineMs });
  // An unreadable cursor is an unknown continuation point, NOT an empty fleet.
  // Scanning from row 0 restores fleet scoring and grant alerts for Meta fleets
  // that fit in the page cap, while `canPersistCursor: false` keeps the
  // unreadable stored value from being overwritten by this sweep.
  const canPersistCursor = !cursorRead.unreadable;
  if (
    cursorRead.unreadable &&
    (cursorRead.budgetExhausted || isHealthBudgetExhausted(Date.now(), candidateDeadlineMs))
  ) {
    return {
      candidateRows: [],
      scanTruncated: true,
      scanFailed: false,
      budgetExhausted: true,
      usedCursor: false,
      canPersistCursor: false,
      nextCursorToSave: undefined,
    };
  }
  const startCursor = cursorRead.unreadable ? null : cursorRead.cursor;
  let usedCursor = startCursor !== null;
  let nextCursorToSave: string | null | undefined = undefined;

  const readMetaPageWindow = (afterId: string | null) =>
    readRowsInPages({
      supabaseAdmin,
      table: 'social_accounts',
      columns: 'id, user_id, platform, platform_username, token_expires_at, needs_reauth, is_active',
      orderBy: 'id',
      initialAfterId: afterId,
      deadlineMs: candidateDeadlineMs,
      filter: (query: CadencePageQuery) =>
        query.eq('is_active', true).in('platform', ['facebook', 'instagram']),
      event: 'protected_health_account_read_failed',
    });

  let metaRead = await readMetaPageWindow(startCursor);
  if (
    startCursor !== null &&
    !metaRead.failed &&
    !metaRead.budgetExhausted &&
    metaRead.rows.length === 0 &&
    !isHealthBudgetExhausted(Date.now(), candidateDeadlineMs)
  ) {
    usedCursor = false;
    metaRead = await readMetaPageWindow(null);
    nextCursorToSave = null;
  }

  if (metaRead.failed) {
    return {
      candidateRows: [],
      scanTruncated: true,
      scanFailed: true,
      budgetExhausted: false,
      usedCursor,
      canPersistCursor,
      nextCursorToSave,
    };
  }

  const candidateRows = metaRead.rows as HealthAccountRow[];
  if ((metaRead.truncated || metaRead.budgetExhausted) && candidateRows.length > 0) {
    nextCursorToSave = candidateRows[candidateRows.length - 1].id;
  } else if (!metaRead.truncated && !metaRead.budgetExhausted && startCursor !== null) {
    nextCursorToSave = null;
  }

  return {
    candidateRows,
    scanTruncated: metaRead.truncated || metaRead.budgetExhausted || usedCursor,
    scanFailed: false,
    budgetExhausted: metaRead.budgetExhausted,
    usedCursor,
    canPersistCursor,
    nextCursorToSave,
  };
}

function findCandidateIdBefore(
  candidateRows: readonly HealthAccountRow[],
  accountId: string,
): string | null {
  const index = candidateRows.findIndex((row) => row.id === accountId);
  return index > 0 ? candidateRows[index - 1].id : null;
}

/**
 * Resolves bindings and credential grant expiries in bounded batches over an
 * id-ordered Meta candidate slice so cursor progress only advances through
 * accounts whose grant state was actually checked.
 */
async function readGrantMetadataInBatches(input: {
  supabaseAdmin: AnySupabase;
  candidateRows: readonly HealthAccountRow[];
  protectedRows: readonly HealthAccountRow[];
  deadlineMs: number;
}): Promise<{
  bindings: Map<string, ProtectedBindingView>;
  grantExpiries: Map<string, string | null>;
  bindingsCheckedProtectedRows: HealthAccountRow[];
  checkedGrantProtectedRows: HealthAccountRow[];
  lastCheckedCandidateId: string | null;
  allBindingsChecked: boolean;
  allGrantsChecked: boolean;
  bindingsFailed: boolean;
  grantsFailed: boolean;
}> {
  const bindings = new Map<string, ProtectedBindingView>();
  const grantCredentialExpiries = new Map<string, string | null>();
  let bindingsCheckedCount = 0;
  let bindingsFailed = false;
  let grantCheckedCount = 0;
  let grantsFailed = false;
  let grantPrefixStopped = false;
  let pendingTimedOutBatchGrants: {
    offset: number;
    batchLength: number;
    promise: Promise<{ expiries: Map<string, string | null>; complete: boolean; budgetExhausted: boolean }>;
  } | null = null;
  const recordCompletedBatchGrants = (
    expiries: Map<string, string | null>,
    offset: number,
    batchLength: number,
  ): void => {
    for (const [credentialId, expiry] of expiries.entries()) {
      grantCredentialExpiries.set(credentialId, expiry);
    }
    grantCheckedCount = offset + batchLength;
  };

  for (let offset = 0; offset < input.protectedRows.length; offset += GRANT_METADATA_BATCH_SIZE) {
    const batch = input.protectedRows.slice(offset, offset + GRANT_METADATA_BATCH_SIZE);
    const batchStartedAt = Date.now();
    if (isHealthBudgetExhausted(batchStartedAt, input.deadlineMs)) {
      break;
    }

    const batchBindings = await readProtectedBindings(
      input.supabaseAdmin,
      batch.map((account) => account.id),
      { deadlineMs: input.deadlineMs },
    );
    if (!batchBindings.complete) {
      if (!batchBindings.budgetExhausted) {
        bindingsFailed = true;
      }
      break;
    }

    // Preserve completed batch bindings immediately so a grant read error or
    // timeout never discards verified binding coverage for cadence scoring.
    for (const [accountId, binding] of batchBindings.bindings.entries()) {
      bindings.set(accountId, binding);
    }
    bindingsCheckedCount = offset + batch.length;

    if (grantPrefixStopped) {
      continue;
    }

    const batchCredentialIds = [...new Set(
      [...batchBindings.bindings.values()].map((binding) => binding.credentialId),
    )].filter((id) => !grantCredentialExpiries.has(id));
    if (batchCredentialIds.length === 0) {
      grantCheckedCount = offset + batch.length;
      continue;
    }

    // Run grant lookups against the full metadata slice, but wait only until
    // the early sub-deadline when later batches still need their bindings
    // verified. If it misses that sub-deadline, keep the in-flight lookup
    // running while later batches verify bindings during the reserve, then
    // await it after the loop so any remaining metadata slice still advances
    // the continuation cursor.
    const hasLaterBatches = offset + batch.length < input.protectedRows.length;
    const batchGrantsPromise = readGrantExpiries(
      input.supabaseAdmin,
      batchCredentialIds,
      { deadlineMs: input.deadlineMs },
    );
    let batchGrants: { expiries: Map<string, string | null>; complete: boolean; budgetExhausted: boolean };
    if (hasLaterBatches) {
      const subDeadlineMs = computeGrantBindingsDeadlineMs(Date.now(), input.deadlineMs);
      const settled = await awaitSettledWithin(batchGrantsPromise, subDeadlineMs);
      if (!settled.available) {
        grantPrefixStopped = true;
        pendingTimedOutBatchGrants = {
          offset,
          batchLength: batch.length,
          promise: batchGrantsPromise,
        };
        if (isHealthBudgetExhausted(Date.now(), input.deadlineMs)) {
          break;
        }
        continue;
      }
      batchGrants = settled.value;
    } else {
      batchGrants = await batchGrantsPromise;
    }

    if (!batchGrants.complete) {
      grantPrefixStopped = true;
      grantsFailed = !batchGrants.budgetExhausted;
      // Only stop the whole walk when the metadata deadline itself is spent;
      // otherwise keep verifying bindings for the remaining batches so cadence
      // scoring keeps its verified binding coverage.
      if (isHealthBudgetExhausted(Date.now(), input.deadlineMs)) {
        break;
      }
      continue;
    }

    recordCompletedBatchGrants(batchGrants.expiries, offset, batch.length);
  }

  if (pendingTimedOutBatchGrants !== null) {
    const settledBatchGrants = await pendingTimedOutBatchGrants.promise;
    if (settledBatchGrants.complete) {
      recordCompletedBatchGrants(
        settledBatchGrants.expiries,
        pendingTimedOutBatchGrants.offset,
        pendingTimedOutBatchGrants.batchLength,
      );
    } else {
      grantsFailed = !settledBatchGrants.budgetExhausted;
    }
  }

  const allBindingsChecked = !bindingsFailed && bindingsCheckedCount === input.protectedRows.length;
  const allGrantsChecked =
    !grantsFailed && !grantPrefixStopped && grantCheckedCount === input.protectedRows.length;
  const bindingsCheckedProtectedRows = input.protectedRows.slice(0, bindingsCheckedCount);
  const checkedGrantProtectedRows = input.protectedRows.slice(0, grantCheckedCount);
  const lastCheckedCandidateId = allGrantsChecked
    ? (input.candidateRows.length > 0
      ? input.candidateRows[input.candidateRows.length - 1].id
      : null)
    : findCandidateIdBefore(input.candidateRows, input.protectedRows[grantCheckedCount].id);

  return {
    bindings,
    grantExpiries: grantExpiriesForAccounts(
      bindings,
      grantCredentialExpiries,
      checkedGrantProtectedRows.map((account) => account.id),
    ),
    bindingsCheckedProtectedRows,
    checkedGrantProtectedRows,
    lastCheckedCandidateId,
    allBindingsChecked,
    allGrantsChecked,
    bindingsFailed,
    grantsFailed,
  };
}

/**
 * Classifies the health population and sends the admin alerts.
 *
 * It runs on EVERY sweep, including a sweep that selected nothing: the
 * health population is the whole fleet, and an idle sweep is exactly when a
 * protected account can stop being watched.
 *
 * The bookkeeping is read HERE, after the sweep, so the classification sees
 * the state this run produced and not the state it started from.
 *
 * Three alerts leave here:
 *
 *   - the health alert, when the percentage is below the threshold. It is
 *     unchanged.
 *   - the protected grant alert, on its OWN persisted cooldown, whenever a
 *     bound Facebook User grant has expired or is about to — while the
 *     rollout is `report` or `on`. With the latch removed this count is the
 *     ONLY signal the owner has, so it must not wait for the overall health
 *     to fall, and a failed overall-health delivery must not block it.
 *
 * An incomplete bookkeeping or grant read is an unknown answer: the
 * protected classification is skipped for that run rather than judged from
 * missing rows, and no grant alert leaves on partial data.
 */
async function reportAccountHealth(input: {
  supabaseAdmin: AnySupabase;
  protectedContext: ProtectedRefreshContext;
  cadence: CadenceSelection;
  refusedAccountIds: Set<string>;
  now: Date;
  requestStartedAt: number;
}): Promise<void> {
  const { supabaseAdmin, protectedContext } = input;
  const healthNow = input.now;
  const healthStartedAt = Date.now();
  const healthDeadlineMs = computeHealthScanDeadlineMs(input.requestStartedAt, healthStartedAt);
  const protectedReportingEnabled = protectedContext.cadence.mode !== 'off';
  const prefixDeadlineMs = computeHealthPrefixDeadlineMs(
    healthStartedAt,
    healthDeadlineMs,
    protectedReportingEnabled,
  );

  // The health scan walks the whole fleet, so it is PAGED like every other
  // collection read: an account beyond the PostgREST cap must not silently
  // disappear from the denominator or from the grant join.
  const accountRead = await readRowsInPages({
    supabaseAdmin,
    table: 'social_accounts',
    columns: 'id, user_id, platform, platform_username, token_expires_at, needs_reauth, is_active',
    orderBy: 'id',
    filter: (query: CadencePageQuery) => query.eq('is_active', true),
    deadlineMs: prefixDeadlineMs,
    event: 'protected_health_account_read_failed',
  });
  if (accountRead.failed) {
    // The denominator itself is an unknown answer: nothing is classified and
    // no alert leaves from partial fleet data.
    console.error('[health-check] the active account scan is incomplete', {
      event: 'protected_health_data_unavailable',
    });
    return;
  }
  if (accountRead.truncated) {
    console.error('[health-check] the active account scan reached the page cap; protected classification truncated and tail streamed for fleet health', {
      event: 'protected_health_account_scan_truncated',
    });
  }
  const activeRows = accountRead.rows as HealthAccountRow[];
  if (activeRows.length === 0 && !accountRead.budgetExhausted) return;

  // When the fleet-wide scan truncated at the page cap, fetch active Meta
  // accounts specifically with a persisted continuation cursor so >20,000-row
  // Meta fleets advance across sweeps and never starve tail grant checks.
  // Grant continuation + metadata lookup run in their own bounded slice so
  // neither a slow prefix nor a huge Meta scan starves tail streaming.
  let protectedCandidateRows: HealthAccountRow[] = activeRows;
  let protectedAccountScanTruncated = accountRead.truncated;
  let protectedAccountScanFailed = false;
  let metaReadBudgetExhausted = false;
  let usedGrantCursor = false;
  let canPersistGrantCursor = true;
  let nextGrantCursorToSave: string | null | undefined = undefined;
  const grantSliceStartedAt = Date.now();
  const grantDeadlineMs = accountRead.truncated && protectedReportingEnabled
    ? computeGrantSliceDeadlineMs(grantSliceStartedAt, healthDeadlineMs)
    : healthDeadlineMs;

  if (accountRead.truncated && protectedReportingEnabled) {
    // Reserve part of the grant slice so candidate pagination never exhausts
    // the budget needed for binding and grant-expiry lookups. The cursor read
    // is bounded by the CANDIDATE deadline too: a hung cursor read must not
    // eat the metadata reserve on top of it.
    const grantCandidateDeadlineMs = computeGrantCandidateDeadlineMs(
      grantSliceStartedAt,
      grantDeadlineMs,
    );
    const metaScan = await readMetaGrantScanCandidates(
      supabaseAdmin,
      grantCandidateDeadlineMs,
      grantCandidateDeadlineMs,
    );
    protectedCandidateRows = metaScan.candidateRows;
    protectedAccountScanTruncated = metaScan.scanTruncated;
    protectedAccountScanFailed = metaScan.scanFailed;
    metaReadBudgetExhausted = metaScan.budgetExhausted;
    usedGrantCursor = metaScan.usedCursor;
    canPersistGrantCursor = metaScan.canPersistCursor;
    nextGrantCursorToSave = metaScan.nextCursorToSave;
  }

  // The protected population and its reads. When the cadence is `off`, skip
  // protected metadata and bookkeeping reads on busy sweeps too.
  const protectedRows = protectedCandidateRows.filter((account) =>
    protectedContext.accountMode(account) === 'protected' &&
    isProtectedMetaRefreshPlatform(account.platform)
  );
  const metaScanEmptyOnBudget = metaReadBudgetExhausted && protectedCandidateRows.length === 0;
  let bindings = new Map<string, ProtectedBindingView>();
  let bindingsComplete = true;
  let grantsComplete = true;
  let grantExpiries = new Map<string, string | null>();
  let bindingsCheckedProtectedRows = protectedRows;
  let checkedGrantProtectedRows = protectedRows;
  let grantAllChecked = true;
  let rowsRead: CadenceRowsReadResult = {
    rows: new Map<string, CadenceRowView>(),
    checkedAccountIds: new Set<string>(),
    complete: true,
    budgetExhausted: false,
  };

  // Delivery-phase settings reads are bounded by the worker's own health
  // deadline (+57s), NOT the 12s scan cap (`healthDeadlineMs`): a fast sweep
  // whose early health scan exhausts 12s still has ~44s of worker lifetime.
  const workerHealthDeadlineMs = input.requestStartedAt + WORKER_HEALTH_DEADLINE_MS;
  const grantDeliveryDeadlineMs = workerHealthDeadlineMs - GRANT_ALERT_DELIVERY_RESERVE_MS;
  // Lazy lookup of the admin health-alert toggle so sweeps with disabled
  // alerts neither claim nor post to `send-token-failure-alert`, while healthy
  // sweeps incur no extra settings read. A timed-out short read is NOT cached
  // as confirmed `true` so the fleet-health check can retry under its later
  // worker deadline.
  let cachedHealthAlertsEnabled: boolean | null = null;
  const checkHealthAlertsEnabled = async (deadlineMs: number): Promise<boolean> => {
    if (cachedHealthAlertsEnabled !== null) {
      return cachedHealthAlertsEnabled;
    }
    const status = await areHealthAlertsEnabled(supabaseAdmin, { deadlineMs });
    if (!status.timedOut) {
      cachedHealthAlertsEnabled = status.enabled;
    }
    return status.enabled;
  };
  /**
   * Whether this sweep can actually DELIVER a protected grant alert right now.
   *
   * An UNREADABLE cooldown is an active one: the alert is skipped and a later
   * sweep retries, so a store outage can never turn into repeated email. The
   * admin toggle reads as ENABLED when unreadable, because a store hiccup must
   * never suppress a genuine alert.
   */
  const resolveGrantAlertDeliverable = async (mayAlertOnGrants: boolean): Promise<boolean> => {
    // Nothing is read for a sweep that has no expiring grant or runs with the
    // cadence off.
    if (!mayAlertOnGrants) return false;
    // Sized HERE, not hoisted, and capped by `workerHealthDeadlineMs` (NOT
    // `healthDeadlineMs` or `grantDeliveryDeadlineMs`): both reads share
    // `GRANT_ELIGIBILITY_IO_BUDGET_MS` concurrently so neither starves the other.
    const deadlineMs = Math.min(
      Date.now() + GRANT_ELIGIBILITY_IO_BUDGET_MS,
      workerHealthDeadlineMs,
    );
    const [grantCooldown, alertsEnabled] = await Promise.all([
      readGrantAlertCooldown(supabaseAdmin, { deadlineMs }),
      checkHealthAlertsEnabled(deadlineMs),
    ]);
    const cooldownFree = grantCooldown.readable && (
      grantCooldown.at === null ||
      (healthNow.getTime() - grantCooldown.at) > HEALTH_ALERT_COOLDOWN_MS
    );
    return cooldownFree && alertsEnabled;
  };
  // Resolved as early as the grant expiries allow and reused below, so the
  // delivery decision is made ONCE: reading it again before the tail would
  // spend the tail window a second time.
  let grantAlertDeliverable = false;

  const isGrantDataComplete = (): boolean => {
    const hasCheckedGrantPrefix =
      accountRead.truncated &&
      !protectedAccountScanFailed &&
      !metaScanEmptyOnBudget &&
      !grantAllChecked &&
      checkedGrantProtectedRows.length > 0;
    return protectedReportingEnabled &&
      !protectedAccountScanFailed &&
      !metaScanEmptyOnBudget &&
      (hasCheckedGrantPrefix || (bindingsComplete && grantsComplete));
  };
  const hasVerifiedExpiringGrant = (candidates: readonly HealthAccountRow[]): boolean =>
    candidates.some((account) =>
      !input.refusedAccountIds.has(account.id) &&
      isGrantExpiring({
        grantExpiresAt: grantExpiries.get(account.id) ?? null,
        nowMs: healthNow.getTime(),
      })
    );

  const cadenceEligibleIdsFor = (candidates: readonly HealthAccountRow[]): string[] =>
    candidates
      .filter((account) =>
        (account.token_expires_at ?? null) === null &&
        account.needs_reauth !== true &&
        bindings.get(account.id)?.userId === account.user_id
      )
      .map((account) => account.id);

  interface InFlightCadenceRead {
    promise: Promise<CadenceRowsReadResult>;
    partialRows: Map<string, CadenceRowView>;
    partialCheckedIds: Set<string>;
  }

  const startCadenceRowsRead = (
    candidates: readonly HealthAccountRow[],
    cadenceDeadlineMs: number,
  ): InFlightCadenceRead => {
    const partialRows = new Map<string, CadenceRowView>();
    const partialCheckedIds = new Set<string>();
    const promise = readCadenceRows(
      supabaseAdmin,
      cadenceEligibleIdsFor(candidates),
      {
        deadlineMs: cadenceDeadlineMs,
        partialRows,
        partialCheckedAccountIds: partialCheckedIds,
      },
    );
    return { promise, partialRows, partialCheckedIds };
  };

  const awaitCadenceRowsAfterGrantGate = async (
    cadenceReadState: InFlightCadenceRead,
    cadenceDeadlineMs: number,
  ): Promise<CadenceRowsReadResult> => {
    const cadenceRead = await awaitSettledWithin(
      cadenceReadState.promise,
      computeCadenceRowsWaitDeadlineMs(
        Date.now(),
        cadenceDeadlineMs,
        grantAlertDeliverable,
        grantDeliveryDeadlineMs,
      ),
    );
    return cadenceRead.available
      ? cadenceRead.value
      : {
        rows: new Map(cadenceReadState.partialRows),
        checkedAccountIds: new Set(cadenceReadState.partialCheckedIds),
        complete: false,
        budgetExhausted: true,
      };
  };

  if (protectedReportingEnabled && accountRead.truncated) {
    if (!protectedAccountScanFailed && !metaScanEmptyOnBudget) {
      // Reserve a slice of the grant metadata deadline for `readCadenceRows`.
      // Without it a grant-expiry timeout hands `readCadenceRows` a deadline that
      // is already spent, and every cadence-eligible account silently drops out
      // of `on`-mode fleet scoring.
      const hasCadenceCandidates = protectedRows.some((account) =>
        (account.token_expires_at ?? null) === null && account.needs_reauth !== true
      );
      const grantMetadata = await readGrantMetadataInBatches({
        supabaseAdmin,
        candidateRows: protectedCandidateRows,
        protectedRows,
        deadlineMs: computeGrantMetadataDeadlineMs(
          Date.now(),
          grantDeadlineMs,
          hasCadenceCandidates,
        ),
      });
      bindings = grantMetadata.bindings;
      bindingsComplete = grantMetadata.allBindingsChecked;
      bindingsCheckedProtectedRows = grantMetadata.bindingsCheckedProtectedRows;
      grantExpiries = grantMetadata.grantExpiries;
      checkedGrantProtectedRows = grantMetadata.checkedGrantProtectedRows;
      grantAllChecked = grantMetadata.allGrantsChecked;
      grantsComplete = grantMetadata.allGrantsChecked;
      if (grantMetadata.checkedGrantProtectedRows.length === 0 && protectedRows.length > 0) {
        grantsComplete = false;
        nextGrantCursorToSave = undefined;
      } else if (!grantMetadata.allGrantsChecked) {
        nextGrantCursorToSave = grantMetadata.lastCheckedCandidateId ?? undefined;
      }
    } else {
      bindingsComplete = false;
      grantsComplete = false;
      bindingsCheckedProtectedRows = [];
      checkedGrantProtectedRows = [];
      nextGrantCursorToSave = undefined;
    }
    // An unreadable stored cursor must never be overwritten — not even by the
    // partial-batch `lastCheckedCandidateId` assigned just above, which on a
    // row-0 fallback scan points at a position the persisted cursor never had.
    if (!canPersistGrantCursor) {
      nextGrantCursorToSave = undefined;
    }
    // Start `readCadenceRows` before awaiting `resolveGrantAlertDeliverable` so
    // a stalled cooldown read cannot burn the 750ms `CADENCE_ROWS_RESERVE_MS`
    // and starve cadence scoring even when `readCadenceRows` settles quickly.
    const cadenceReadState = startCadenceRowsRead(bindingsCheckedProtectedRows, grantDeadlineMs);
    grantAlertDeliverable = await resolveGrantAlertDeliverable(
      isGrantDataComplete() && hasVerifiedExpiringGrant(checkedGrantProtectedRows),
    );
    rowsRead = await awaitCadenceRowsAfterGrantGate(cadenceReadState, grantDeadlineMs);
  } else if (protectedReportingEnabled && protectedRows.length > 0) {
    const bindingsRead = await readProtectedBindings(
      supabaseAdmin,
      protectedRows.map((account) => account.id),
      { deadlineMs: healthDeadlineMs },
    );
    bindings = bindingsRead.bindings;
    bindingsComplete = bindingsRead.complete;
    bindingsCheckedProtectedRows = bindingsRead.complete ? protectedRows : [];
    // Cadence rows and grant expiries depend only on `bindings`, never on each
    // other, so they run CONCURRENTLY: a timeout or failure in either table must
    // not starve the other and suppress a verified grant alert.
    const grantCredentialIds = bindingsRead.complete
      ? [...new Set(
        [...bindings.values()].map((binding) => binding.credentialId),
      )]
      : [];
    const cadenceReadState = startCadenceRowsRead(bindingsCheckedProtectedRows, healthDeadlineMs);
    const grantsRead = await (grantCredentialIds.length > 0
      ? readGrantExpiries(supabaseAdmin, grantCredentialIds, { deadlineMs: healthDeadlineMs })
      : Promise.resolve({
        expiries: new Map<string, string | null>(),
        complete: true,
        budgetExhausted: false,
      }));
    grantsComplete = grantsRead.complete;
    grantExpiries = grantExpiriesForAccounts(
      bindings,
      grantsRead.expiries,
      protectedRows.map((account) => account.id),
    );
    // The grant alert is only sent after the cadence read settles, so a hung
    // cadence read would strand a VERIFIED expiring grant at the worker health
    // deadline. Once the grant expiries are in, resolve whether this sweep can
    // ACTUALLY deliver — a cooldown or a disabled admin toggle means nothing
    // has to be reserved, and fleet scoring must keep its whole budget for it —
    // then stop waiting for the cadence rows and score the fleet on whatever
    // they produced. They keep running and are still accounted for below.
    const hasExpiringGrants = grantsRead.complete && hasVerifiedExpiringGrant(protectedRows);
    grantAlertDeliverable = await resolveGrantAlertDeliverable(
      hasExpiringGrants && protectedReportingEnabled,
    );
    rowsRead = await awaitCadenceRowsAfterGrantGate(cadenceReadState, healthDeadlineMs);
  }

  const rows = rowsRead.rows;

  // Decouple cadence health completeness from grant-expiry completeness so a
  // grant-read outage never drops valid cadence accounts from fleet scoring.
  const grantDataComplete = isGrantDataComplete();
  const grantScanTruncated = protectedReportingEnabled &&
    (protectedAccountScanTruncated || metaReadBudgetExhausted || usedGrantCursor || !grantAllChecked);
  const rowsComplete = protectedReportingEnabled && rowsRead.complete;
  const cadenceHealthDataComplete = protectedReportingEnabled &&
    !protectedAccountScanTruncated &&
    !protectedAccountScanFailed &&
    bindingsComplete &&
    rowsComplete;

  if (
    protectedReportingEnabled &&
    (!grantDataComplete || !rowsComplete) &&
    (protectedRows.length > 0 || protectedAccountScanFailed || metaScanEmptyOnBudget)
  ) {
    console.error('[health-check] the protected health data is incomplete', {
      event: 'protected_health_data_unavailable',
    });
  }

  // Cadence eligibility. Only the accounts the cadence is RESPONSIBLE for —
  // null expiry and an owner-matched Page binding — carry the activation
  // grace and the unreconciled count. A direct Instagram login and a
  // known-expiry account are never in the queue.
  const isCadenceEligible = (account: HealthAccountRow): boolean =>
    protectedReportingEnabled &&
    (account.token_expires_at ?? null) === null &&
    bindings.get(account.id)?.userId === account.user_id;

  // The no-row grace is anchored on the LATER of the switch-on stamp and the
  // moment the account became Page-linked, and only while the rollout
  // actually reconciles: in `report` nothing is begun, so an unreconciled
  // account is the expected state, not a stale one.
  const activatedAtMs = protectedContext.cadence.mode === 'on'
    ? protectedContext.cadence.activatedAt
    : null;
  const classifyEntry = (account: HealthAccountRow) => {
    const isProtected =
      protectedContext.accountMode(account) === 'protected' &&
      isProtectedMetaRefreshPlatform(account.platform);
    const binding = protectedReportingEnabled ? bindings.get(account.id) : undefined;
    const eligible = isProtected && isCadenceEligible(account);
    const bindingAnchor = bindingAnchorTimestamp(binding);
    const scopedRow = eligible
      ? scopeCadenceRowToBinding(rows.get(account.id), bindingAnchor)
      : undefined;
    let graceAnchorMs: number | null = null;
    if (eligible && activatedAtMs !== null) {
      const linkedMs = parseIsoTimestamp(bindingAnchor);
      graceAnchorMs = linkedMs !== null ? Math.max(activatedAtMs, linkedMs) : activatedAtMs;
    }
    return {
      account,
      isProtected,
      eligible,
      scopedRow,
      classification: classifyAccountHealth({
        tokenExpiresAt: account.token_expires_at ?? null,
        needsReauth: account.needs_reauth === true,
        isProtected,
        cadenceEligible: eligible,
        hasCadenceRow: eligible && scopedRow !== undefined,
        lastSuccessAt: eligible ? scopedRow?.last_success_at ?? null : null,
        intervalDays: protectedContext.cadence.intervalDays,
        nowMs: healthNow.getTime(),
        graceAnchorMs,
        storyGuardOnly: eligible && isStoryGuardOnlyRow(scopedRow),
      }),
    };
  };

  // The protected accounts that are not refused. Their counts are reported
  // to the admin in every mode (`report` and `on`): a protected account with
  // no recent successful reconciliation is stale, and a bound User grant that
  // expires soon, or that has already expired, needs a reconnect that only
  // the owner can perform. Neither count latches anything.
  const protectedAccounts = protectedReportingEnabled
    ? bindingsCheckedProtectedRows
      .filter((account) => !input.refusedAccountIds.has(account.id))
      .map(classifyEntry)
    : [];
  const isProtectedEntryCadenceResolved = (entry: ClassifiedHealthEntry): boolean =>
    cadenceHealthDataComplete ||
    (!protectedAccountScanTruncated &&
      !protectedAccountScanFailed &&
      ((entry.eligible && rowsRead.checkedAccountIds.has(entry.account.id)) ||
        (bindingsComplete && !entry.eligible)));
  const protectedStaleCount = protectedReportingEnabled
    ? protectedAccounts.filter((entry) =>
      isProtectedEntryCadenceResolved(entry) && entry.classification.protectedStale
    ).length
    : 0;
  // The unreconciled count is the QUEUE the grace measures: only the
  // cadence-eligible accounts.
  const protectedUnreconciledCount = cadenceHealthDataComplete
    ? protectedAccounts.filter((entry) => entry.eligible && entry.scopedRow === undefined).length
    : 0;
  const grantCheckedAccountIds = new Set(checkedGrantProtectedRows.map((account) => account.id));
  const grantExpiring = grantDataComplete
    ? protectedAccounts.filter((entry) =>
      grantCheckedAccountIds.has(entry.account.id) &&
      isGrantExpiring({
        grantExpiresAt: grantExpiries.get(entry.account.id) ?? null,
        nowMs: healthNow.getTime(),
      })
    )
    : [];

  if (protectedReportingEnabled && protectedAccounts.length > 0) {
    console.log('[health-check] protected Meta accounts', {
      event: 'protected_health_report',
      count: protectedAccounts.length,
      stale: protectedStaleCount,
      unreconciled: protectedUnreconciledCount,
      grant_expiring: grantDataComplete ? grantExpiring.length : null,
      cadence_data_complete: cadenceHealthDataComplete,
      grant_data_complete: grantDataComplete,
    });
  }

  // The population that DRIVES the percentage.
  //
  // Run the tail scan BEFORE grant alert delivery and cursor-save I/O so
  // reserved tail budget is spent on scanning while keeping independent grant
  // alert delivery intact even if the tail scan fails.
  const fleetPolicy: FleetHealthPolicy = {
    includeProtected: protectedContext.cadence.mode === 'on',
    cadenceDataComplete: cadenceHealthDataComplete,
    protectedScanComplete: !protectedAccountScanTruncated && !protectedAccountScanFailed,
    bindingsComplete: !protectedAccountScanTruncated && !protectedAccountScanFailed && bindingsComplete,
    cadenceCheckedAccountIds: rowsRead.checkedAccountIds,
    refusedAccountIds: input.refusedAccountIds,
  };
  const fleetTotals: FleetHealthTotals = {
    totalAccounts: 0,
    healthyCount: 0,
    expiredCount: 0,
    needsReauthCount: 0,
    protectedStaleCount: 0,
    cadenceExcludedCount: 0,
  };
  accumulateHealthRows(activeRows, classifyEntry, fleetPolicy, fleetTotals);

  // Both paths already resolved grant-alert deliverability before awaiting
  // cadence rows; reuse that decision so neither path re-reads eligibility
  // before the tail scan.
  const mayAlertOnGrants = grantExpiring.length > 0 && protectedReportingEnabled;
  grantAlertDeliverable = grantAlertDeliverable && mayAlertOnGrants;
  const wantsToSendGrantAlert = grantAlertDeliverable;
  const tailDeadlineMs = computeHealthTailDeadlineMs(
    input.requestStartedAt,
    healthDeadlineMs,
    wantsToSendGrantAlert,
  );
  let tailFailed = false;
  let tailBudgetExhausted = false;
  if (accountRead.truncated) {
    if (isHealthBudgetExhausted(Date.now(), tailDeadlineMs)) {
      tailBudgetExhausted = true;
    } else {
      try {
        const tailResult = await streamHealthAccountTail({
          supabaseAdmin,
          afterId: activeRows.length > 0 ? activeRows[activeRows.length - 1].id : null,
          deadlineMs: tailDeadlineMs,
          onPage: (page) => accumulateHealthRows(page, classifyEntry, fleetPolicy, fleetTotals),
        });
        tailFailed = tailResult.failed;
        tailBudgetExhausted = tailResult.budgetExhausted;
      } catch {
        // The tail scan only feeds the fleet percentage. A rejection here must
        // not abort the independent grant alert delivery and cursor persistence
        // that run below it.
        console.error('[health-check] the active account tail scan failed', {
          event: 'protected_health_data_unavailable',
        });
        tailFailed = true;
      }
    }
  }

  // The protected grant alert. It has its OWN cooldown, persisted so a cold
  // start or another worker honours it, and it does NOT depend on the
  // overall health — neither on the percentage nor on the health email's
  // delivery. With the latch removed, this count is the only signal that a
  // protected account needs its owner to reconnect.
  //
  // A short-lived database claim closes the concurrent-sweep window: two
  // overlapping sweeps both read the same expired cooldown, but only ONE
  // wins the compare-and-set on the claim key, so only one sends. The claim
  // is taken ONLY when this sweep actually intends to send.
  // Clean grant windows advance/clear the continuation cursor right away; when
  // expiring grants were found, keep the cursor pinned until delivery is confirmed
  // so cooldowns or failed sends never skip warning the admin on the next sweep.
  //
  // `wantsToSendGrantAlert` was resolved ABOVE the tail scan, because the tail
  // reserve must only be held back for a delivery that can actually leave.
  if (grantDataComplete && !mayAlertOnGrants && nextGrantCursorToSave !== undefined) {
    await rememberGrantScanCursor(supabaseAdmin, nextGrantCursorToSave);
  }
  let claimed = false;
  if (wantsToSendGrantAlert) {
    claimed = await claimGrantAlertSend(supabaseAdmin, healthNow);
  }
  if (wantsToSendGrantAlert && claimed) {
    console.log(`[protected-grant-alert] ${grantExpiring.length} protected grants expire or have expired, sending admin alert`);
    const delivered = await sendProtectedGrantAlert({
      supabaseAdmin,
      accounts: grantExpiring.map((entry) => ({
        account: entry.account,
        grantExpiresAt: grantExpiries.get(entry.account.id) ?? null,
      })),
      scanTruncated: grantScanTruncated,
      now: healthNow,
    });
    // Only a CONFIRMED delivery starts the cooldown and advances the grant
    // continuation cursor: a failed email is retried on the next sweep.
    if (delivered) {
      await rememberGrantAlertSentAt(supabaseAdmin, healthNow);
      if (nextGrantCursorToSave !== undefined) {
        await rememberGrantScanCursor(supabaseAdmin, nextGrantCursorToSave);
      }
    }
  }

  // An incomplete tail or empty denominator means there is nothing reliable to
  // score for overall fleet health this run, while grant alerting above already ran.
  if (tailFailed || fleetTotals.totalAccounts === 0) return;

  // Calculate health: healthy = not expired and not needs_reauth
  const { healthyCount, totalAccounts, expiredCount, needsReauthCount } = fleetTotals;
  const healthPercentage = Math.round((healthyCount / totalAccounts) * 100);
  const reportedProtectedStaleCount = cadenceHealthDataComplete || !fleetPolicy.includeProtected
    ? protectedStaleCount
    : fleetTotals.protectedStaleCount;
  const cadenceDataIncomplete = protectedReportingEnabled &&
    (!cadenceHealthDataComplete || tailBudgetExhausted);

  console.log(`[health-check] Overall health: ${healthPercentage}% (${healthyCount}/${totalAccounts})`);

  // Check if we should send a health alert. Partial/truncated scans use their
  // own cooldown only when the fleet scan itself is incomplete or missing
  // cadence metadata actually excluded accounts from the fleet denominator.
  const isPartialHealthScore = tailBudgetExhausted || fleetTotals.cadenceExcludedCount > 0;
  const healthAlertCooldownTs = isPartialHealthScore
    ? (lastPartialHealthAlertSentAt && lastHealthAlertSentAt
      ? Math.max(lastPartialHealthAlertSentAt.getTime(), lastHealthAlertSentAt.getTime())
      : (lastPartialHealthAlertSentAt ?? lastHealthAlertSentAt)?.getTime() ?? null)
    : lastHealthAlertSentAt?.getTime() ?? null;
  // Bound the DB toggle read to a short independent I/O window capped by
  // `workerHealthDeadlineMs` (NOT the +52s grant delivery cutoff and NOT raw
  // +57s): a late sweep past +52s still retries/honours `false`, while a
  // stalled read on an early sweep fails open in ~2s instead of burning until
  // +57s and leaving ~3s for the alert POST.
  const shouldSendHealthAlert = healthPercentage < HEALTH_THRESHOLD_PERCENT &&
    (healthAlertCooldownTs === null || (healthNow.getTime() - healthAlertCooldownTs) > HEALTH_ALERT_COOLDOWN_MS) &&
    await checkHealthAlertsEnabled(
      computeHealthAlertToggleDeadlineMs(Date.now(), workerHealthDeadlineMs),
    );

  if (shouldSendHealthAlert) {
    console.log(`[health-alert] Health ${healthPercentage}% is below threshold ${HEALTH_THRESHOLD_PERCENT}%, sending admin alert`);

    // The health alert's own delivery must not block anything else: a
    // transport failure here is contained in this branch.
    try {
      // Send health alert
      const healthAlertResponse = await fetch(
        `${Deno.env.get('SUPABASE_URL')}/functions/v1/send-token-failure-alert`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
          },
          body: JSON.stringify({
            healthAlert: {
              healthPercentage,
              threshold: HEALTH_THRESHOLD_PERCENT,
              totalAccounts,
              healthyCount,
              expiredCount,
              needsReauthCount,
              ...(protectedReportingEnabled
                ? {
                  protectedStaleCount: reportedProtectedStaleCount,
                  protectedUnreconciledCount,
                  ...(cadenceDataIncomplete ? { cadenceDataIncomplete: true } : {}),
                  ...(grantDataComplete
                    ? {
                      grantExpiringCount: grantExpiring.length,
                      ...(grantScanTruncated ? { grantScanTruncated: true } : {}),
                    }
                    : { grantDataUnavailable: true }),
                }
                : {}),
              ...(tailBudgetExhausted ? { fleetScanTruncated: true } : {}),
              timestamp: healthNow.toISOString(),
            }
          }),
        }
      );

      if (healthAlertResponse.ok) {
        // A skipped alert (delivery disabled by admin) is not a send: only a
        // confirmed delivery starts the in-memory cooldown.
        if (await isConfirmedAlertDelivery(healthAlertResponse)) {
          if (isPartialHealthScore) {
            lastPartialHealthAlertSentAt = healthNow;
          } else {
            lastHealthAlertSentAt = healthNow;
          }
          console.log(`[health-alert] Admin health alert sent successfully`);
        } else {
          console.log('[health-alert] The delivery is disabled by admin; nothing was sent');
        }
      } else {
        console.error('[health-alert] Failed to send health alert:', await healthAlertResponse.text());
      }
    } catch (error) {
      console.error('[health-alert] Failed to deliver the health alert:', error);
    }
  }
}

/**
 * Checks whether admin health/grant alerts are enabled before claiming or posting.
 *
 * Defaults to enabled when the setting row is absent or unreadable so a
 * settings read hiccup never suppresses a genuine health alert (the receiver
 * still enforces the authoritative check).
 */
async function areHealthAlertsEnabled(
  supabaseAdmin: AnySupabase,
  options?: { deadlineMs?: number },
): Promise<{ enabled: boolean; timedOut: boolean }> {
  try {
    const queryResult = await readAppSettingValue(
      supabaseAdmin,
      HEALTH_ALERTS_SETTING_KEY,
      options?.deadlineMs,
    );
    // A settings read that ran out of budget is unreadable, and unreadable
    // means ENABLED for the current decision — while staying marked timedOut
    // so a later phase with more budget can retry it.
    if (queryResult.aborted) return { enabled: true, timedOut: true };
    const { data, error } = queryResult.value;
    if (error || !data) return { enabled: true, timedOut: false };
    const raw = (data as { value?: unknown }).value;
    if (raw === false || raw === 'false') return { enabled: false, timedOut: false };
    if (typeof raw === 'string') {
      try {
        return { enabled: JSON.parse(raw) !== false, timedOut: false };
      } catch {
        return { enabled: true, timedOut: false };
      }
    }
    return { enabled: true, timedOut: false };
  } catch {
    return { enabled: true, timedOut: false };
  }
}

/**
 * The persisted 24-hour cooldown of the protected grant alert.
 *
 * `at` is null when no delivery was ever recorded. An existing row whose
 * value is not a valid timestamp, or any read failure, is reported as NOT
 * readable: the caller treats it as an active cooldown. The driver text is
 * never logged.
 */
async function readGrantAlertCooldown(
  supabaseAdmin: AnySupabase,
  options?: { deadlineMs?: number },
): Promise<{ readable: boolean; at: number | null }> {
  const unreadable = () => {
    console.error('[protected-grant-alert] the cooldown could not be read', {
      event: 'protected_grant_alert_cooldown_read_failed',
    });
    return { readable: false, at: null };
  };
  try {
    const queryResult = await readAppSettingValue(
      supabaseAdmin,
      GRANT_ALERT_COOLDOWN_KEY,
      options?.deadlineMs,
    );
    // A cooldown read that ran out of budget is unreadable, and unreadable is
    // an ACTIVE cooldown: a later sweep retries instead of sending twice.
    if (queryResult.aborted) return unreadable();
    const { data, error } = queryResult.value;
    if (error) return unreadable();
    if (!data) return { readable: true, at: null };
    const at = parseStrictUtcIsoTimestamp((data as { value?: unknown }).value);
    if (at === null) return unreadable();
    return { readable: true, at };
  } catch {
    return unreadable();
  }
}

/** Records a confirmed grant-alert delivery for every worker to honour. */
async function rememberGrantAlertSentAt(supabaseAdmin: AnySupabase, at: Date): Promise<void> {
  try {
    const { error } = await supabaseAdmin
      .from('app_settings')
      .upsert(
        { key: GRANT_ALERT_COOLDOWN_KEY, value: at.toISOString(), description: GRANT_ALERT_COOLDOWN_DESCRIPTION },
        { onConflict: 'key' },
      );
    if (error) {
      // A returned error is a lost write, exactly like a thrown one: the
      // next sweep may re-send. The driver error itself is never logged.
      console.error('[protected-grant-alert] the cooldown write failed', {
        event: 'protected_grant_alert_cooldown_write_failed',
      });
    }
  } catch {
    console.error('[protected-grant-alert] the cooldown write failed', {
      event: 'protected_grant_alert_cooldown_write_failed',
    });
  }
}

/**
 * Takes the short-lived send claim of the protected grant alert.
 *
 * The claim is ONE conditional UPDATE on `app_settings`: it matches only a
 * row whose lease clock (`updated_at`, stamped by the table's trigger on
 * every update) is older than the lease, so two overlapping sweeps cannot
 * both match. When no row matched, the claim row either does not exist yet
 * or another sweep holds a live lease; an INSERT tells them apart
 * atomically, because it succeeds only when the unique `key` is free.
 *
 * The lease expires by itself, so a sweep that crashes between the claim
 * and the send retries on a later sweep instead of suppressing the alert,
 * and a failed delivery is retried once the lease is over.
 */
async function claimGrantAlertSend(supabaseAdmin: AnySupabase, now: Date): Promise<boolean> {
  const claimUntil = new Date(now.getTime() + GRANT_ALERT_CLAIM_LEASE_MS).toISOString();
  const leaseCutoff = new Date(now.getTime() - GRANT_ALERT_CLAIM_LEASE_MS).toISOString();
  const updatedAt = now.toISOString();
  try {
    const { data: claimed, error } = await supabaseAdmin
      .from('app_settings')
      .update({ value: claimUntil, updated_at: updatedAt })
      .eq('key', GRANT_ALERT_CLAIM_KEY)
      .lt('updated_at', leaseCutoff)
      .select('key');
    if (error) return false;
    if (Array.isArray(claimed) && claimed.length > 0) return true;
    const { error: insertError } = await supabaseAdmin
      .from('app_settings')
      .insert({
        key: GRANT_ALERT_CLAIM_KEY,
        value: claimUntil,
        description: GRANT_ALERT_CLAIM_DESCRIPTION,
        updated_at: updatedAt,
      });
    // A unique violation means another sweep holds the claim.
    return !insertError;
  } catch {
    // An unreadable claim surface cannot widen anything: this sweep sends
    // nothing and a later one retries.
    console.error('[protected-grant-alert] the send claim could not be taken', {
      event: 'protected_grant_alert_claim_failed',
    });
    return false;
  }
}

/**
 * Whether a successful alert response is a CONFIRMED delivery.
 *
 * Both alert receivers emit explicit `delivered: true` after provider
 * acceptance and `delivered: false` when skipped; anything else is treated
 * as unconfirmed so retries are not suppressed.
 */
async function isConfirmedAlertDelivery(response: Response): Promise<boolean> {
  try {
    const result = await response.json() as { delivered?: boolean } | null;
    return result?.delivered === true;
  } catch {
    return false;
  }
}

/** The timestamp of an ISO string, or null. */
function parseIsoTimestamp(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value === '') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

const STRICT_UTC_ISO_TIMESTAMP_PATTERN =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d{1,6})?Z$/;

/**
 * Strictly parses a UTC ISO-8601 timestamp and rejects non-existent calendar
 * dates (such as `"2026-02-30"`) that `Date.parse` would otherwise normalize.
 */
function parseStrictUtcIsoTimestamp(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = STRICT_UTC_ISO_TIMESTAMP_PATTERN.exec(value);
  if (!match) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  const [, datePart, timePart] = match;
  if (!new Date(parsed).toISOString().startsWith(`${datePart}T${timePart}`)) {
    return null;
  }
  return parsed;
}

/**
 * Sends the protected grant alert to the admin.
 *
 * The payload carries the affected accounts, their owner and the grant
 * expiry. It never carries a token, and it never carries the User secret
 * itself: the admin needs to know WHICH account to ask about, not how to
 * renew it.
 *
 * Returns whether the delivery was CONFIRMED: only then does the caller
 * start the cooldown. A transport failure or a non-2xx answer is a failed
 * delivery, and the next sweep retries.
 */
async function sendProtectedGrantAlert(input: {
  supabaseAdmin: AnySupabase;
  accounts: Array<{ account: HealthAccountRow; grantExpiresAt: string | null }>;
  scanTruncated?: boolean;
  now: Date;
}): Promise<boolean> {
  const totalCount = input.accounts.length;
  const capped = input.accounts.slice(0, GRANT_ALERT_MAX_ACCOUNTS);
  const userIds = [...new Set(capped.map((entry) => entry.account.user_id))];
  const emailByUser = new Map<string, string>();
  for (let i = 0; i < userIds.length; i += PROFILE_LOOKUP_CHUNK_SIZE) {
    const chunk = userIds.slice(i, i + PROFILE_LOOKUP_CHUNK_SIZE);
    const { data: profiles } = await input.supabaseAdmin
      .from('profiles')
      .select('id, email')
      .in('id', chunk);
    for (const profile of (profiles ?? []) as Array<{ id: string; email: string }>) {
      emailByUser.set(profile.id, profile.email);
    }
  }

  const accounts = capped.map((entry) => ({
    accountId: entry.account.id,
    platform: entry.account.platform,
    username: entry.account.platform_username ?? null,
    userId: entry.account.user_id,
    userEmail: emailByUser.get(entry.account.user_id) ?? '',
    grantExpiresAt: entry.grantExpiresAt,
  }));

  try {
    const response = await fetch(
      `${Deno.env.get('SUPABASE_URL')}/functions/v1/send-token-failure-alert`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
        },
        body: JSON.stringify({
          protectedGrantAlert: {
            count: accounts.length,
            totalCount,
            accounts,
            ...(input.scanTruncated ? { scanTruncated: true } : {}),
            timestamp: input.now.toISOString(),
          },
        }),
      }
    );
    if (!response.ok) {
      console.error('[protected-grant-alert] Failed to send the alert:', await response.text());
      return false;
    }
    if (!await isConfirmedAlertDelivery(response)) {
      console.log('[protected-grant-alert] The delivery is disabled or unconfirmed; nothing was sent');
      return false;
    }
    console.log(`[protected-grant-alert] Alert sent for ${accounts.length}/${totalCount} accounts`);
    return true;
  } catch (error) {
    console.error('[protected-grant-alert] Failed to send the alert:', error);
    return false;
  }
}

/**
 * Maps one protected outcome onto the existing result shape.
 *
 * The browser contract does not change: the statuses are the ones the route
 * already returned, and the reasons are stable codes. A provider message, a
 * token and a capture never reach this result.
 */
function mapProtectedOutcomeToResult(
  account: { id: string; platform: string },
  outcome: ProtectedMetaAccountOutcome,
): RefreshResult {
  switch (outcome.kind) {
    case "refreshed":
      return { id: account.id, platform: account.platform, status: 'refreshed' };
    case "committed_failure":
      return {
        id: account.id,
        platform: account.platform,
        status: outcome.needsReauth ? 'needs_reauth' : 'failed',
        error: outcome.category,
        error_code: outcome.category,
      };
    case "unsupported":
      return {
        id: account.id,
        platform: account.platform,
        status: 'skipped',
        error: LIFECYCLE_PREREQUISITE_MESSAGE,
        error_code: LIFECYCLE_PREREQUISITE_CODE,
      };
    case "deferred":
      return {
        id: account.id,
        platform: account.platform,
        status: outcome.reason === PROTECTED_REFRESH_REASONS.refreshCooldown ? 'cooldown' : 'skipped',
        error: outcome.reason,
        error_code: outcome.reason,
      };
    case "local_failure":
      return {
        id: account.id,
        platform: account.platform,
        status: 'failed',
        error: outcome.reason,
        error_code: outcome.reason,
      };
    case "indeterminate":
      return {
        id: account.id,
        platform: account.platform,
        status: 'error',
        error: outcome.reason,
        error_code: outcome.reason,
      };
  }
}

/**
 * Runs the protected lifecycle for one account, exactly once.
 *
 * Returns null when the account is not a protected Meta account, and the
 * caller then continues with the legacy path. For a protected Meta account
 * the legacy path is never taken: the accepted SQL owns the attempt marker,
 * the health columns, the counters and the failure policy.
 */
async function runProtectedRefresh(input: {
  account: SocialAccountWithDetails;
  trigger: "scheduled" | "manual";
  /** A manual force bypasses the window and the cooldown, never the age. */
  bypassCooldown: boolean;
  protectedContext: ProtectedRefreshContext;
  /** The service client. It writes the cadence bookkeeping and nothing else. */
  supabaseAdmin: AnySupabase;
}): Promise<RefreshResult | null> {
  const { deps, pageDeps } = input.protectedContext;
  const mode = input.protectedContext.accountMode(input.account);
  if (mode !== "protected" || !isProtectedMetaRefreshPlatform(input.account.platform)) {
    return null;
  }

  const settled = await settleMetaRefreshAttempt<RefreshResult>({
    mode,
    platform: input.account.platform,
    trigger: input.trigger,
    ports: refreshTripwirePorts(),
    legacy: async () => {
      throw new Error("legacy refresh invoked");
    },
    onLegacyFailure: async () => {
      throw new Error("legacy refresh failure handler invoked");
    },
    // The protected-Meta gate covers both protected platforms. The entry
    // decides the branch itself: a direct Instagram account goes to the
    // accepted direct function unchanged, a Page-linked account and a
    // Facebook Page go to the Page reconciliation.
    supportedMeta: async () => {
      const outcome = await refreshProtectedMetaAccount({
        account: {
          id: input.account.id,
          // The owner comes from the validated account row, never from the
          // request body.
          userId: input.account.user_id,
          platform: input.account.platform,
          platformUsername: input.account.platform_username ?? null,
          platformUserId: input.account.platform_user_id ?? null,
          lastRefreshAttemptAt: input.account.last_refresh_attempt_at ?? null,
        },
        trigger: input.trigger,
        bypassCooldown: input.bypassCooldown,
        deps: { direct: deps, page: pageDeps, now: deps.now },
      });
      if (outcome.kind === 'committed_failure' && outcome.alert) {
        // The delivery outcome is its own operational event. It is never a
        // refresh failure, and it never rolls back the committed failure,
        // its counter or its alert marker.
        console.log('[refresh-tokens] protected refresh notification', {
          event: 'protected_refresh_alert',
          account_id: input.account.id,
          platform: input.account.platform,
          outcome: outcome.alert.outcome,
          reason: outcome.alert.reason,
        });
      }
      // The cadence clock. EVERY protected outcome is recorded, so a
      // supervised force refresh resets it too. The recording happens only in
      // `on` mode: `report` observes without changing what it observes.
      if (input.protectedContext.cadence.mode === 'on') {
        await recordCadenceOutcome({
          supabaseAdmin: input.supabaseAdmin,
          userId: input.account.user_id,
          socialAccountId: input.account.id,
          outcome: {
            kind: outcome.kind,
            reason: 'reason' in outcome ? outcome.reason : null,
            category: outcome.kind === 'committed_failure' ? outcome.category : null,
          },
        });
      }
      return mapProtectedOutcomeToResult(input.account, outcome);
    },
  });

  if (isLifecycleRefusal(settled)) {
    return {
      id: input.account.id,
      platform: input.account.platform,
      status: "skipped",
      error: settled.error,
      error_code: settled.errorCode,
    };
  }
  return settled;
}

async function authorizeRefreshRequest(
  req: Request,
): Promise<{ ok: true; mode: 'cron' | 'admin' } | { ok: false; response: Response }> {
  if (Deno.env.get('CRON_SECRET')) {
    const cron = verifyCronAuth(req);
    if (cron.ok) return { ok: true, mode: 'cron' };
  } else {
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
    const header = req.headers.get('authorization') || req.headers.get('Authorization') || '';
    const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    if (serviceKey && bearer && bearer === serviceKey) return { ok: true, mode: 'cron' };
  }

  const authHeader = req.headers.get('Authorization') || req.headers.get('authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return { ok: false, response: errorResponse('Unauthorized', 401) };
  }

  try {
    const admin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    const { data: { user }, error } = await admin.auth.getUser(token);
    if (error || !user) return { ok: false, response: errorResponse('Unauthorized', 401) };

    // The role read is the raw driver envelope, not a truthy check.
    // Success is an own `data` object and an own `error: null`, then an own
    // `role` of exactly `admin`. A missing, undefined, false or inherited
    // error is a failure. The driver error itself is never logged.
    const roleRead = await readMaybeSingle(() =>
      admin
        .from('user_roles')
        .select('role')
        .eq('user_id', user.id)
        .eq('role', 'admin')
        .maybeSingle(),
    );
    if (roleRead.status === 'failed') {
      console.error('[refresh-tokens] admin role read failed', {
        event: 'admin_role_read_failed',
      });
    }
    const roleField = roleRead.status === 'row'
      ? Object.getOwnPropertyDescriptor(roleRead.row, 'role')
      : undefined;
    if (
      roleRead.status !== 'row' ||
      roleField === undefined ||
      !('value' in roleField) ||
      roleField.value !== 'admin'
    ) {
      return { ok: false, response: errorResponse('Admin access required', 403) };
    }

    console.log(`refresh-tokens authorized via admin JWT: ${user.id}`);
    return { ok: true, mode: 'admin' };
  } catch (e) {
    console.error(e);
    return { ok: false, response: errorResponse('Unauthorized', 401) };
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return handleCorsOptions();
  }

  // Capture request entry before auth, settings, and initial queries so slow
  // setup cannot push the worker-relative health deadline past the 60s ceiling.
  const requestStartedAt = Date.now();

  const auth = await authorizeRefreshRequest(req);
  if (!auth.ok) return auth.response;

  try {
    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    );

    const logger = createLogger(supabaseAdmin, 'refresh-tokens', 'token');

    // Server-controlled credential mode. Legacy mode keeps the existing refresh
    // behaviour; protected mode owns the Meta token and health writes.
    const protectedContext = await resolveProtectedRefreshContext(supabaseAdmin);
    if (protectedContext.mode === 'protected') {
      console.log('[refresh-tokens] protected credential mode is active');
    }

    // Parse request body for optional parameters
    let accountId: string | null = null;
    let accountIds: string[] = [];
    let force = false;
    let manual = false;
    let platforms: string[] = [];

    try {
      const body = await req.json();
      accountId = body.accountId || null;
      accountIds = body.accountIds || [];
      force = body.force === true;
      manual = body.manual === true;
      platforms = body.platforms || [];
    } catch {
      // No body or invalid JSON - proceed with default behavior
    }

    // An admin pressing "refresh" is not a scheduled sweep: it should reach every account,
    // ignoring both the per-platform refresh window and the concurrency cooldown.
    const adminTriggered = force || manual;

    // Single account force refresh mode
    if (accountId && force) {
      await logger.info(`Force refreshing single account: ${accountId}`);
      
      // Fetch the specific account (bypass needs_reauth filter for force refresh)
      const { data: account, error: fetchError } = await supabaseAdmin
        .from('social_accounts')
        .select('*')
        .eq('id', accountId)
        .eq('is_active', true)
        .single();

      if (fetchError || !account) {
        console.error('[refresh-tokens] account read failed', { event: 'account_read_failed' });
        return errorResponse('Account not found');
      }

      // Only mark the attempt. Clearing needs_reauth/failure_count here would declare
      // the account healthy BEFORE proving the refresh works: refreshSingleAccount is
      // handed the pre-reset object, so a subsequent handleRefreshFailure computes
      // failure_count from the stale value, stays under MAX_FAILURES_BEFORE_REAUTH and
      // never restores the flag — leaving a genuinely dead account green.
      // handleRefreshSuccess is the only place that may clear these.
      //
      // The protected lifecycle is reached first and exactly once. It owns the
      // attempt marker, the health columns and the failure policy, so the
      // legacy marker and the legacy failure handler are never reached for a
      // protected account.
      const protectedResult = await runProtectedRefresh({
        account: account as SocialAccountWithDetails,
        trigger: "manual",
        bypassCooldown: true,
        protectedContext,
        supabaseAdmin,
      });
      if (protectedResult) {
        protectedResult.username = account.platform_username;
        await logRefreshHistory(supabaseAdmin, [protectedResult], 'force');
        if (protectedResult.error_code === LIFECYCLE_PREREQUISITE_CODE) {
          return jsonResponse({
            ...protectedResult,
            message: 'Protected Meta refresh refused',
            error_code: protectedResult.error_code,
            error: protectedResult.error,
            accountId,
            refused: 1,
          }, LIFECYCLE_PREREQUISITE_STATUS);
        }
        await logger.info(`Force refresh complete for ${accountId}:`, { result: protectedResult });
        return jsonResponse({
          message: 'Force refresh complete',
          accountId,
          ...protectedResult,
        });
      }
      await markRefreshAttempt(supabaseAdmin, accountId);

      // Attempt the refresh
      const result = await refreshSingleAccount(supabaseAdmin, account as SocialAccountWithDetails, true, protectedContext);
      result.username = account.platform_username;
      
      // Log to history
      await logRefreshHistory(supabaseAdmin, [result], 'force');
      
      await logger.info(`Force refresh complete for ${accountId}:`, { result });
      
      return jsonResponse({
        message: 'Force refresh complete',
        accountId,
        ...result,
      });
    }

    // Bulk force refresh mode - refresh multiple accounts at once
    if (accountIds.length > 0 && force) {
      await logger.info(`Bulk force refreshing ${accountIds.length} accounts`);
      
      // Fetch all specified accounts (bypass needs_reauth filter for force refresh)
      const { data: accountsToRefresh, error: fetchError } = await supabaseAdmin
        .from('social_accounts')
        .select('*')
        .in('id', accountIds)
        .eq('is_active', true);

      if (fetchError) {
        console.error('[refresh-tokens] account read failed', { event: 'account_read_failed' });
        return errorResponse('Could not load accounts');
      }

      if (!accountsToRefresh || accountsToRefresh.length === 0) {
        return jsonResponse({ message: 'No accounts found', refreshed: 0, total: 0 });
      }

      const bulkResults: RefreshResult[] = [];
      
      for (const account of accountsToRefresh as SocialAccountWithDetails[]) {
        // The protected lifecycle is reached first and exactly once, before the
        // legacy attempt marker and before the legacy failure handler.
        const protectedResult = await runProtectedRefresh({
          account,
          trigger: "manual",
          bypassCooldown: true,
          protectedContext,
          supabaseAdmin,
        });
        if (protectedResult) {
          protectedResult.username = account.platform_username;
          bulkResults.push(protectedResult);
          continue;
        }
        await markRefreshAttempt(supabaseAdmin, account.id);

        // Attempt the refresh
        const result = await refreshSingleAccount(supabaseAdmin, account, true, protectedContext);
        result.username = account.platform_username;
        bulkResults.push(result);
      }

      // Log all results to history
      await logRefreshHistory(supabaseAdmin, bulkResults, 'force');

      const refreshed = bulkResults.filter(r => r.status === 'refreshed').length;
      const alreadyRefreshed = bulkResults.filter(r => r.status === 'already_refreshed').length;
      const failed = bulkResults.filter(r => r.status === 'failed' || r.status === 'error' || r.status === 'needs_reauth').length;
      const refused = bulkResults.filter(r => r.error_code === LIFECYCLE_PREREQUISITE_CODE).length;
      const allRefused = bulkResults.length > 0 && refused === bulkResults.length;
      
      await logger.info(`Bulk force refresh complete: ${refreshed} refreshed, ${alreadyRefreshed} already_refreshed, ${failed} failed`);
      
      return jsonResponse({
        message: allRefused ? 'Protected Meta refresh refused' : 'Bulk force refresh complete',
        ...(allRefused
          ? { error_code: LIFECYCLE_PREREQUISITE_CODE, error: LIFECYCLE_PREREQUISITE_MESSAGE }
          : {}),
        refreshed,
        alreadyRefreshed,
        failed,
        ...(refused > 0 ? { refused } : {}),
        total: accountsToRefresh.length,
        results: bulkResults,
      }, allRefused ? LIFECYCLE_PREREQUISITE_STATUS : 200);
    }

    // Log platform filter if provided
    if (platforms.length > 0) {
      await logger.info(`Starting token refresh check for platforms: ${platforms.join(', ')}`);
    } else {
      await logger.info('Starting token refresh check for all platforms...');
    }

    // Get the current time for comparisons (reuse requestStartedAt so clock stubs stay deterministic)
    const now = new Date(requestStartedAt);
    
    // Build query - Fetch all active accounts with token expiry that DON'T need reauth
    let query = supabaseAdmin
      .from('social_accounts')
      .select('*')
      .eq('is_active', true)
      .or('needs_reauth.is.null,needs_reauth.eq.false') // Skip accounts marked as needs_reauth
      .or('token_expires_at.not.is.null,auth_provider.eq.composio')
      // Oldest attempt first, never-attempted before everything. The sweep always stops
      // at the same budget, so without this rotation the same head-of-list accounts
      // would be refreshed every run and the tail would starve forever.
      .order('last_refresh_attempt_at', { ascending: true, nullsFirst: true });

    // Filter by platforms if specified
    if (platforms.length > 0) {
      query = query.in('platform', platforms);
    }

    const { data: allAccounts, error: fetchError } = await query;

    if (fetchError) {
      console.error('[refresh-tokens] account read failed', { event: 'account_read_failed' });
      throw new Error('account_read_failed');
    }

    const platformsFilter = platforms.length > 0 ? ` for platforms [${platforms.join(', ')}]` : '';
    console.log(`Found ${allAccounts?.length || 0} active accounts with token expiry set${platformsFilter} (excluding needs_reauth)`);

    // Filter accounts that need refresh based on platform-specific windows
    // Skip cron-excluded platforms (like YouTube) in automatic cron cycles
    const expiryDrivenAccounts = (allAccounts ?? []).filter((account: SocialAccountWithDetails) => {
      // Skip YouTube (and other cron-excluded platforms) in automatic cron cycles.
      // They only refresh via force/manual trigger or when explicitly requested by platform filter.
      if (!adminTriggered && platforms.length === 0 && isCronExcludedPlatform(account.platform)) {
        console.log(`[cron-skip] Skipping ${account.platform} account ${account.id} — cron-excluded (JIT refresh only)`);
        return false;
      }
      if (adminTriggered) return true;
      return tokenNeedsRefresh(account.platform, account.token_expires_at);
    });

    console.log(`${expiryDrivenAccounts.length} accounts need token refresh based on platform-specific windows`);

    const results: RefreshResult[] = [];
    const refusedAccountIds = new Set<string>();
    const accountsToAlert: SocialAccountWithDetails[] = [];

    // 57 accounts × 8s worst case is 456s against a 60s worker ceiling — a per-request
    // timeout cannot bound the sweep, only a sweep-wide deadline can.
    const sweepStartedAt = Date.now();
    let processed = 0;

    // Phase 1. The expiry-driven accounts, exactly as before.
    for (const account of expiryDrivenAccounts as SocialAccountWithDetails[]) {
      // The test is whether the WORST CASE for one more account still fits, not whether
      // the budget is already spent. Checking elapsed alone let the sweep start an
      // account at 44.9s that could then spend 8s on the exchange plus 8s fetching and
      // 8s uploading the avatar — 68.9s against a 60s ceiling, killed mid-write. A bound
      // that can be exceeded by 24s is not a bound.
      if (!mayStartAnotherAccount(Date.now() - sweepStartedAt)) {
        console.log(`[refresh-budget] budget spent; deferring ${expiryDrivenAccounts.length - processed} accounts to the next run`);
        for (const deferred of expiryDrivenAccounts.slice(processed)) {
          // Deferred accounts are skipped, NEVER failed: they were never attempted, so
          // handleRefreshFailure must not run for them — otherwise the budget itself
          // would increment failure_count and, three sweeps later, latch healthy accounts.
          results.push({ id: deferred.id, platform: deferred.platform, status: 'skipped', error: 'Deferred: sweep budget spent' });
        }
        break;
      }
      processed++;
      const platformConfig = PLATFORM_REFRESH_CONFIG[account.platform.toLowerCase()];
      
      // Enhanced logging with more context
      console.log(`[refresh-check] Account ${account.id}:`, {
        platform: account.platform,
        username: account.platform_username,
        token_expires_at: account.token_expires_at,
        last_refresh_attempt_at: account.last_refresh_attempt_at,
        failure_count: account.failure_count || 0,
        refresh_window: platformConfig?.refreshWindowSeconds || 'default',
      });

      // The protected lifecycle is reached first and exactly once, before the
      // legacy cooldown handling, the legacy no-token failure write, the
      // legacy attempt marker, the legacy platform switch and the legacy
      // catch. The accepted SQL owns all of those for a protected account.
      const protectedResult = await runProtectedRefresh({
        account,
        trigger: adminTriggered ? "manual" : "scheduled",
        bypassCooldown: adminTriggered,
        protectedContext,
        supabaseAdmin,
      });
      if (protectedResult) {
        if (protectedResult.error_code === LIFECYCLE_PREREQUISITE_CODE) {
          refusedAccountIds.add(account.id);
        }
        results.push(protectedResult);
        continue;
      }

      // Check cooldown to prevent concurrent refresh attempts
      if (!adminTriggered && isWithinRefreshCooldown(account.last_refresh_attempt_at)) {
        console.log(`[refresh-cooldown] Account ${account.id} (${account.platform}): Recently attempted, skipping (cooldown: ${REFRESH_ATTEMPT_COOLDOWN_MS / 1000}s)`);
        results.push({ 
          id: account.id, 
          platform: account.platform, 
          status: 'cooldown', 
          error: 'Recently attempted refresh' 
        });
        continue;
      }

      // Meta refuses to refresh an Instagram/Threads token under 24h old. Attempting it
      // anyway records a failure against a perfectly healthy, freshly reconnected account.
      if (metaTokenTooYoungToRefresh(account)) {
        console.log(`[refresh-skip] Account ${account.id} (${account.platform}): token too young for provider refresh`);
        results.push({ id: account.id, platform: account.platform, status: 'skipped', error: 'Token too new to refresh' });
        continue;
      }

      const composioProbe = await probeComposioYouTubeAccount(supabaseAdmin, account);
      if (composioProbe) {
        results.push(composioProbe.result);
        if (composioProbe.shouldAlert) accountsToAlert.push(account);
        continue;
      }

      // Meta platforms exchange their access token in place and never hold a refresh
      // token; only platforms that genuinely need one are failed here.
      if (!accountCanAttemptRefresh(account)) {
        console.log(`Account ${account.id} has no refresh token - marking as needs_reauth`);
        const { shouldAlert } = await handleRefreshFailure(supabaseAdmin, account, 'No refresh token available');
        results.push({ id: account.id, platform: account.platform, status: 'needs_reauth', error: 'No refresh token' });
        if (shouldAlert) accountsToAlert.push(account);
        continue;
      }

      // Mark refresh attempt before starting (prevents concurrent attempts).
      // Protected Meta accounts already continued above, so this write is the
      // legacy path only.
      await markRefreshAttempt(supabaseAdmin, account.id);

      // Store the old refresh token for optimistic concurrency
      const oldRefreshToken = account.refresh_token;

      let refreshResult = null;

      try {
        switch (account.platform) {
          case 'facebook':
          case 'instagram': {
            // Instagram Business Login accounts hold Instagram-scoped tokens and must
            // exchange at graph.instagram.com; Facebook Pages and Page-backed Instagram
            // accounts use fb_exchange_token.
            const outcome = metaRefreshStrategy(account) === 'ig_refresh'
              ? await refreshInstagramBusinessToken(account)
              : await refreshFacebookToken(account);

            if (outcome.ok) {
              const expiresAt = new Date();
              expiresAt.setSeconds(expiresAt.getSeconds() + outcome.expires_in);
              const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, outcome.access_token, expiresAt.toISOString());
              if (updated) {
                const avatarRefreshed = await refreshAndCacheAvatar(account, outcome.access_token, supabaseAdmin);
                results.push({ id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed });
              } else {
                results.push({ id: account.id, platform: account.platform, status: 'already_refreshed' });
              }
            } else {
              const message = outcome.error.message || 'Could not refresh token';
              const { needsReauth, shouldAlert } = await handleRefreshFailure(supabaseAdmin, account, message, outcome.error);
              results.push({ id: account.id, platform: account.platform, status: needsReauth ? 'needs_reauth' : 'failed', error: message });
              if (shouldAlert) accountsToAlert.push(account);
            }
            break;
          }

          case 'tiktok':
            try {
              refreshResult = await refreshTikTokToken(account);
              if (refreshResult) {
                const expiresAt = new Date();
                expiresAt.setSeconds(expiresAt.getSeconds() + refreshResult.expires_in);
                const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, refreshResult.access_token, expiresAt.toISOString(), refreshResult.refresh_token);
                if (updated) {
                  const avatarRefreshed = await refreshAndCacheAvatar(account, refreshResult.access_token, supabaseAdmin);
                  results.push({ id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed });
                } else {
                  results.push({ id: account.id, platform: account.platform, status: 'already_refreshed' });
                }
              } else {
                const { needsReauth, shouldAlert } = await handleRefreshFailure(supabaseAdmin, account, 'Could not refresh token');
                results.push({ id: account.id, platform: account.platform, status: needsReauth ? 'needs_reauth' : 'failed', error: 'Could not refresh token' });
                if (shouldAlert) accountsToAlert.push(account);
              }
            } catch (tiktokError) {
              // TikTok now throws with actual error message
              const errorMessage = tiktokError instanceof Error ? tiktokError.message : 'Could not refresh token';
              console.error(`[tiktok-refresh] Error for ${account.id}:`, errorMessage);
              const { needsReauth, shouldAlert } = await handleRefreshFailure(supabaseAdmin, account, errorMessage);
              results.push({ id: account.id, platform: account.platform, status: needsReauth ? 'needs_reauth' : 'failed', error: errorMessage });
              if (shouldAlert) accountsToAlert.push(account);
            }
            break;

          case 'youtube': {
            const ytResult = await refreshNativeYouTubeAccount(account, {
              admin: supabaseAdmin,
              force: adminTriggered,
              maxFailures: MAX_FAILURES_BEFORE_REAUTH,
            });
            if (ytResult.status === 'refreshed' && ytResult.accessToken) {
              const avatarRefreshed = await refreshAndCacheAvatar(account, ytResult.accessToken, supabaseAdmin);
              results.push({ id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed });
            } else {
              results.push({
                id: account.id,
                platform: account.platform,
                status: ytResult.status,
                ...(ytResult.error ? { error: ytResult.error } : {}),
              });
              if (ytResult.shouldAlert) accountsToAlert.push(account);
            }
            break;
          }

          case 'pinterest':
            refreshResult = await refreshPinterestToken(account);
            if (refreshResult) {
              const expiresAt = new Date();
              expiresAt.setSeconds(expiresAt.getSeconds() + refreshResult.expires_in);
              const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, refreshResult.access_token, expiresAt.toISOString(), refreshResult.refresh_token);
              if (updated) {
                const avatarRefreshed = await refreshAndCacheAvatar(account, refreshResult.access_token, supabaseAdmin);
                results.push({ id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed });
              } else {
                results.push({ id: account.id, platform: account.platform, status: 'already_refreshed' });
              }
            } else {
              const { needsReauth, shouldAlert } = await handleRefreshFailure(supabaseAdmin, account, 'Could not refresh token');
              results.push({ id: account.id, platform: account.platform, status: needsReauth ? 'needs_reauth' : 'failed', error: 'Could not refresh token' });
              if (shouldAlert) accountsToAlert.push(account);
            }
            break;

          case 'linkedin':
            refreshResult = await refreshLinkedInToken(account);
            if (refreshResult) {
              const expiresAt = new Date();
              expiresAt.setSeconds(expiresAt.getSeconds() + refreshResult.expires_in);
              const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, refreshResult.access_token, expiresAt.toISOString(), refreshResult.refresh_token);
              if (updated) {
                const avatarRefreshed = await refreshAndCacheAvatar(account, refreshResult.access_token, supabaseAdmin);
                results.push({ id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed });
              } else {
                results.push({ id: account.id, platform: account.platform, status: 'already_refreshed' });
              }
            } else {
              const { needsReauth, shouldAlert } = await handleRefreshFailure(supabaseAdmin, account, 'Could not refresh token');
              results.push({ id: account.id, platform: account.platform, status: needsReauth ? 'needs_reauth' : 'failed', error: 'Could not refresh token' });
              if (shouldAlert) accountsToAlert.push(account);
            }
            break;

          case 'twitter':
            refreshResult = await refreshTwitterToken(account);
            if (refreshResult) {
              const expiresAt = new Date();
              expiresAt.setSeconds(expiresAt.getSeconds() + refreshResult.expires_in);
              const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, refreshResult.access_token, expiresAt.toISOString(), refreshResult.refresh_token);
              if (updated) {
                const avatarRefreshed = await refreshAndCacheAvatar(account, refreshResult.access_token, supabaseAdmin);
                results.push({ id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed });
              } else {
                results.push({ id: account.id, platform: account.platform, status: 'already_refreshed' });
              }
            } else {
              const { needsReauth, shouldAlert } = await handleRefreshFailure(supabaseAdmin, account, 'Could not refresh token');
              results.push({ id: account.id, platform: account.platform, status: needsReauth ? 'needs_reauth' : 'failed', error: 'Could not refresh token' });
              if (shouldAlert) accountsToAlert.push(account);
            }
            break;

          case 'threads': {
            const outcome = await refreshThreadsToken(account);
            if (outcome.ok) {
              const expiresAt = new Date();
              expiresAt.setSeconds(expiresAt.getSeconds() + outcome.expires_in);
              const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, outcome.access_token, expiresAt.toISOString());
              if (updated) {
                const avatarRefreshed = await refreshAndCacheAvatar(account, outcome.access_token, supabaseAdmin);
                results.push({ id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed });
              } else {
                results.push({ id: account.id, platform: account.platform, status: 'already_refreshed' });
              }
            } else {
              const message = outcome.error.message || 'Could not refresh token';
              const { needsReauth, shouldAlert } = await handleRefreshFailure(supabaseAdmin, account, message, outcome.error);
              results.push({ id: account.id, platform: account.platform, status: needsReauth ? 'needs_reauth' : 'failed', error: message });
              if (shouldAlert) accountsToAlert.push(account);
            }
            break;
          }

          case 'bluesky':
            refreshResult = await refreshBlueskyToken(account);
            if (refreshResult) {
              const expiresAt = new Date();
              expiresAt.setSeconds(expiresAt.getSeconds() + refreshResult.expires_in);
              const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, refreshResult.access_token, expiresAt.toISOString(), refreshResult.refresh_token);
              if (updated) {
                const avatarRefreshed = await refreshAndCacheAvatar(account, refreshResult.access_token, supabaseAdmin);
                results.push({ id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed });
              } else {
                results.push({ id: account.id, platform: account.platform, status: 'already_refreshed' });
              }
            } else {
              const { needsReauth, shouldAlert } = await handleRefreshFailure(supabaseAdmin, account, 'Could not refresh token');
              results.push({ id: account.id, platform: account.platform, status: needsReauth ? 'needs_reauth' : 'failed', error: 'Could not refresh token' });
              if (shouldAlert) accountsToAlert.push(account);
            }
            break;

          case 'reddit':
            refreshResult = await refreshRedditToken(account);
            if (refreshResult) {
              const expiresAt = new Date();
              expiresAt.setSeconds(expiresAt.getSeconds() + refreshResult.expires_in);
              const { updated } = await handleRefreshSuccess(supabaseAdmin, account.id, oldRefreshToken, refreshResult.access_token, expiresAt.toISOString(), refreshResult.refresh_token);
              if (updated) {
                const avatarRefreshed = await refreshAndCacheAvatar(account, refreshResult.access_token, supabaseAdmin);
                results.push({ id: account.id, platform: account.platform, status: 'refreshed', avatarRefreshed });
              } else {
                results.push({ id: account.id, platform: account.platform, status: 'already_refreshed' });
              }
            } else {
              const { needsReauth, shouldAlert } = await handleRefreshFailure(supabaseAdmin, account, 'Could not refresh token');
              results.push({ id: account.id, platform: account.platform, status: needsReauth ? 'needs_reauth' : 'failed', error: 'Could not refresh token' });
              if (shouldAlert) accountsToAlert.push(account);
            }
            break;

          default:
            console.log(`Token refresh not implemented for platform: ${account.platform}`);
            results.push({ id: account.id, platform: account.platform, status: 'skipped', error: 'Platform not supported for auto-refresh' });
        }
      } catch (platformError) {
        console.error(`[refresh-error] ${account.platform} account ${account.id}:`, platformError);
        const errorMessage = platformError instanceof Error ? platformError.message : 'Unknown error';
        const { needsReauth, shouldAlert } = await handleRefreshFailure(supabaseAdmin, account, errorMessage);
        results.push({ 
          id: account.id, 
          platform: account.platform, 
          status: needsReauth ? 'needs_reauth' : 'error', 
          error: errorMessage 
        });
        if (shouldAlert) accountsToAlert.push(account);
      }
    }

    // Phase 2. The protected cadence: a SECOND selection, run AFTER the
    // expiry-driven accounts, so a cadence account can never take the budget
    // of an account that is about to expire. A protected Meta account with an
    // UNKNOWN expiry is reconciled on its own interval, measured from its
    // last SUCCESSFUL reconciliation. `tokenNeedsRefresh` is not involved
    // and is not changed.
    const cadence = await selectCadenceAccounts({
      supabaseAdmin,
      protectedContext,
      settings: protectedContext.cadence,
      now,
      platforms,
      // Only a scheduled sweep runs the cadence. An admin request never
      // starts scheduled cadence work.
      scheduled: auth.mode === 'cron' && !adminTriggered,
      requestStartedAt,
    });
    const cadenceStartedIds = cadence.mode === 'on'
      ? await runCadenceAccounts({
        supabaseAdmin,
        protectedContext,
        cadence,
        sweepStartedAt,
        requestStartedAt,
        results,
        refusedAccountIds,
      })
      : [];

    // The idle responses of the sweep. With the cadence OFF (the default) an
    // idle sweep answers HERE, before any health, grant or bookkeeping work:
    // the rollout switch makes no new read and sends no new alert. With the
    // cadence ON they are answered after the health report below.
    const idleSweepResponse = (): Response | null => {
      const cadenceWork = cadence.mode === 'on' ? cadence.due : [];
      if ((!allAccounts || allAccounts.length === 0) &&
        expiryDrivenAccounts.length === 0 && cadenceWork.length === 0) {
        return jsonResponse({
          message: 'No accounts to check',
          refreshed: 0,
          checked: 0,
          platforms,
          ...cadenceResponseFragment(cadence, cadenceStartedIds),
        });
      }
      if (expiryDrivenAccounts.length === 0 && cadenceWork.length === 0) {
        return jsonResponse({
          message: 'No tokens need refreshing',
          refreshed: 0,
          checked: allAccounts.length,
          platforms_checked: [...new Set(allAccounts.map((a: SocialAccountWithDetails) => a.platform))],
          platforms_filter: platforms.length > 0 ? platforms : 'all',
          ...cadenceResponseFragment(cadence, cadenceStartedIds),
        });
      }
      return null;
    };
    if (cadence.mode === 'off') {
      const offIdleResponse = idleSweepResponse();
      if (offIdleResponse) return offIdleResponse;
    }

    // Log which platforms need refresh
    const platformsNeedingRefresh = [
      ...new Set(
        [...expiryDrivenAccounts, ...cadence.due].map(
          (account: SocialAccountWithDetails) => account.platform,
        ),
      ),
    ];
    console.log('Platforms needing refresh:', platformsNeedingRefresh);

    // Summary stats
    const refreshed = results.filter(r => r.status === 'refreshed').length;
    const alreadyRefreshed = results.filter(r => r.status === 'already_refreshed').length;
    const cooldown = results.filter(r => r.status === 'cooldown').length;
    const failed = results.filter(r => r.status === 'failed' || r.status === 'error').length;
    const skipped = results.filter(r => r.status === 'skipped').length;
    const markedNeedsReauth = results.filter(r => r.status === 'needs_reauth').length;
    const refused = results.filter(r => r.error_code === LIFECYCLE_PREREQUISITE_CODE).length;
    const allRefused = results.length > 0 && refused === results.length;

    // Log summary with enhanced stats
    await logger.info(`Token refresh complete: ${refreshed} refreshed, ${alreadyRefreshed} already_refreshed, ${cooldown} cooldown, ${failed} failed, ${skipped} skipped, ${markedNeedsReauth} needs_reauth`, {
      refreshed,
      alreadyRefreshed,
      cooldown,
      failed,
      skipped,
      markedNeedsReauth,
      total_checked: allAccounts.length,
    });

    // Send email alerts ONLY for accounts that should be alerted (respecting cooldown)
    if (accountsToAlert.length > 0) {
      await logger.warn(`${accountsToAlert.length} accounts need alerts (within cooldown window)`, { 
        accountIds: accountsToAlert.map(a => a.id) 
      });
      
      try {
        // Get user emails for accounts to alert
        const userIds = [...new Set(accountsToAlert.map(a => a.user_id))];
        const { data: profiles } = await supabaseAdmin
          .from('profiles')
          .select('id, email')
          .in('id', userIds);

        const userEmailMap = new Map(profiles?.map((p: { id: string; email: string }) => [p.id, p.email]) || []);

        const failureAlerts = accountsToAlert.map(account => {
          const resultForAccount = results.find(r => r.id === account.id);
          return {
            platform: account.platform,
            accountId: account.id,
            username: account.platform_username,
            userId: account.user_id,
            userEmail: userEmailMap.get(account.user_id) || '',
            errorMessage: resultForAccount?.error || account.last_refresh_error || 'Unknown error',
            failedAt: new Date().toISOString(),
            failureCount: (account.failure_count || 0) + 1,
            needsReauth: resultForAccount?.status === 'needs_reauth',
          };
        });

        // Call the alert edge function
        const alertResponse = await fetch(
          `${Deno.env.get('SUPABASE_URL')}/functions/v1/send-token-failure-alert`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
            },
            body: JSON.stringify({ failures: failureAlerts }),
          }
        );

        if (!alertResponse.ok) {
          console.error('Failed to send failure alerts:', await alertResponse.text());
        } else {
          console.log(`Failure alerts sent for ${accountsToAlert.length} accounts`);
        }
      } catch (alertError) {
        console.error('Error sending failure alerts:', alertError);
      }
    } else {
      console.log('No alerts to send (all failures within cooldown or snoozed)');
    }

    // Determine trigger type and cron category for logging
    const triggerType: 'cron' | 'manual' | 'force' =
      force ? 'force' : (manual || auth.mode === 'admin') ? 'manual' : 'cron';
    let cronCategory: string | undefined;
    if (platforms.length > 0) {
      // Determine category based on platforms
      const shortPlatforms = ['twitter', 'youtube', 'reddit', 'bluesky'];
      const mediumPlatforms = ['tiktok', 'pinterest'];
      const longPlatforms = ['facebook', 'instagram', 'threads', 'linkedin'];
      
      if (platforms.every(p => shortPlatforms.includes(p))) cronCategory = 'short';
      else if (platforms.every(p => mediumPlatforms.includes(p))) cronCategory = 'medium';
      else if (platforms.every(p => longPlatforms.includes(p))) cronCategory = 'long';
    }

    // Log all results to history
    const accountsById = new Map(
      [...expiryDrivenAccounts, ...cadence.due].map((account: SocialAccountWithDetails) => [
        account.id,
        account,
      ]),
    );
    const resultsWithUsernames = results.map(r => {
      const account = accountsById.get(r.id);
      return { ...r, username: account?.platform_username };
    });
    await logRefreshHistory(supabaseAdmin, resultsWithUsernames, triggerType, cronCategory);

    // Check overall health and send admin alert if below threshold. The
    // health population is the whole fleet, so this runs on EVERY sweep,
    // including a sweep that selected nothing.
    try {
      await reportAccountHealth({
        supabaseAdmin,
        protectedContext,
        cadence,
        refusedAccountIds,
        now,
        requestStartedAt,
      });
    } catch (healthCheckError) {
      console.error('[health-check] Error checking overall health:', healthCheckError);
    }

    // With the cadence ON the early responses come AFTER the health report:
    // an idle sweep is exactly when a protected account can stop being
    // watched. (With the cadence OFF they came before it, above.)
    const idleResponse = idleSweepResponse();
    if (idleResponse) return idleResponse;

    return jsonResponse({
      message: allRefused ? 'Protected Meta refresh refused' : 'Token refresh complete',
      ...(allRefused
        ? { error_code: LIFECYCLE_PREREQUISITE_CODE, error: LIFECYCLE_PREREQUISITE_MESSAGE }
        : {}),
      refreshed,
      alreadyRefreshed,
      cooldown,
      failed,
      skipped,
      markedNeedsReauth,
      ...(refused > 0 ? { refused } : {}),
      alertsSent: accountsToAlert.length,
      checked: allAccounts.length,
      // What this run actually STARTED: the expiry-driven accounts that fit
      // the budget, plus the cadence accounts whose capture really began.
      // The due list and the backlog stay in the cadence fragment.
      processed: processed + cadenceStartedIds.length,
      results,
      ...cadenceResponseFragment(cadence, cadenceStartedIds),
    }, allRefused ? LIFECYCLE_PREREQUISITE_STATUS : 200);

  } catch (error: unknown) {
    const config = configurationClientError(error);
    if (config) {
      console.error("[refresh-tokens] credential configuration refused", {
        event: config.error_code,
      });
      return jsonResponse({ error_code: config.error_code, error: config.error }, config.status);
    }
    console.error("Error in refresh-tokens:", error instanceof Error ? error.name : "unknown");
    return errorResponse("Token refresh failed");
  }
});
