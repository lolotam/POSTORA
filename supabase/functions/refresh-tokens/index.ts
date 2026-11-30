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
  capCadenceSelection,
  classifyAccountHealth,
  dueCadenceAccounts,
  isGrantExpiring,
  oldestDueDays,
  parseProtectedCadenceSettings,
  PROTECTED_CADENCE_SETTING_KEY,
  type CadenceAccountView,
  type CadenceRowView,
  type ProtectedCadenceSettings,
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
import { mayStartAnotherAccount } from "./sweepBudget.ts";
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

// Last health alert sent key (stored in memory, resets on function restart)
let lastHealthAlertSentAt: Date | null = null;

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
  /** The cadence rows, keyed by account id. */
  rows: Map<string, CadenceRowView>;
  /**
   * The bound User grant expiry, keyed by account id. A null value means the
   * expiry is unknown: either there is no binding, or the binding has no
   * known expiry.
   */
  grantExpiries: Map<string, string | null>;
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
 * Reads the bound User grant expiry of every given account.
 *
 * The read is COLUMN LEVEL and never selects the token: the binding table
 * carries identifiers only, and the credential read asks for the expiry and
 * nothing else. A grant that expires soon, or that has already expired, is
 * reported to the admin. It is never latched: only the owner can renew it.
 */
async function readBoundGrantExpiries(
  supabaseAdmin: AnySupabase,
  accountIds: string[],
): Promise<Map<string, string | null>> {
  const expiries = new Map<string, string | null>();
  if (accountIds.length === 0) return expiries;

  const { data: bindings, error: bindingError } = await supabaseAdmin
    .from('facebook_user_credential_bindings')
    .select('social_account_id, credential_id')
    .in('social_account_id', accountIds);

  if (bindingError || !Array.isArray(bindings)) {
    console.error('[refresh-tokens] protected binding read failed', {
      event: 'protected_cadence_grant_read_failed',
    });
    return expiries;
  }

  const credentialIds: string[] = [];
  for (const row of bindings) {
    const accountId = String((row as { social_account_id?: unknown })?.social_account_id ?? '');
    const credentialId = String((row as { credential_id?: unknown })?.credential_id ?? '');
    if (!accountId || !credentialId) continue;
    if (!credentialIds.includes(credentialId)) credentialIds.push(credentialId);
  }
  if (credentialIds.length === 0) return expiries;

  const { data: credentials, error: credentialError } = await supabaseAdmin
    .from('facebook_user_credentials')
    .select('id, token_expires_at')
    .in('id', credentialIds);

  if (credentialError || !Array.isArray(credentials)) {
    console.error('[refresh-tokens] protected credential read failed', {
      event: 'protected_cadence_grant_read_failed',
    });
    return expiries;
  }

  const expiryByCredential = new Map<string, string | null>();
  for (const row of credentials) {
    const id = String((row as { id?: unknown })?.id ?? '');
    const expiry = (row as { token_expires_at?: unknown })?.token_expires_at;
    if (!id) continue;
    expiryByCredential.set(id, typeof expiry === 'string' ? expiry : null);
  }

  for (const row of bindings) {
    const accountId = String((row as { social_account_id?: unknown })?.social_account_id ?? '');
    const credentialId = String((row as { credential_id?: unknown })?.credential_id ?? '');
    if (!accountId || !credentialId) continue;
    if (expiries.has(accountId)) continue;
    expiries.set(accountId, expiryByCredential.get(credentialId) ?? null);
  }

  return expiries;
}

/**
 * Reads the protected Meta accounts with an unknown token expiry, together
 * with their cadence rows and their bound grant expiry.
 *
 * The accounts with a KNOWN expiry are deliberately not read: they stay on
 * the existing 7-day rule, and the capability backfill depends on that path.
 */
async function readCadencePopulation(input: {
  supabaseAdmin: AnySupabase;
  protectedContext: ProtectedRefreshContext;
}): Promise<CadencePopulation> {
  const empty: CadencePopulation = {
    accounts: [],
    rows: new Map<string, CadenceRowView>(),
    grantExpiries: new Map<string, string | null>(),
  };

  const { data, error } = await input.supabaseAdmin
    .from('social_accounts')
    .select('*')
    .eq('is_active', true)
    .in('platform', ['facebook', 'instagram'])
    .is('token_expires_at', null);

  if (error || !Array.isArray(data)) {
    console.error('[refresh-tokens] protected cadence account read failed', {
      event: 'protected_cadence_account_read_failed',
    });
    return empty;
  }

  const protectedAccounts = (data as CadenceAccountRow[]).filter((account) =>
    input.protectedContext.accountMode(account) === 'protected' &&
    isProtectedMetaRefreshPlatform(account.platform)
  );
  if (protectedAccounts.length === 0) return empty;

  const accountIds = protectedAccounts.map((account) => account.id);

  const { data: rowData, error: rowError } = await input.supabaseAdmin
    .from('meta_protected_refresh_cadence')
    .select('social_account_id, last_success_at')
    .in('social_account_id', accountIds);

  const rows = new Map<string, CadenceRowView>();
  if (rowError || !Array.isArray(rowData)) {
    console.error('[refresh-tokens] protected cadence row read failed', {
      event: 'protected_cadence_row_read_failed',
    });
  } else {
    for (const row of rowData as CadenceRowView[]) {
      const id = String(row?.social_account_id ?? '');
      if (!id || rows.has(id)) continue;
      rows.set(id, {
        social_account_id: id,
        last_success_at: typeof row.last_success_at === 'string' ? row.last_success_at : null,
      });
    }
  }

  const grantExpiries = await readBoundGrantExpiries(input.supabaseAdmin, accountIds);

  return { accounts: protectedAccounts, rows, grantExpiries };
}

/**
 * Whether the legacy analytics bootstrap is running.
 *
 * The bootstrap's input fence includes the capability and the connection
 * rows, so a reconciliation in the middle of a bootstrap run would end that
 * job as `stale_capture`. The bootstrap job tables are not readable by the
 * service role, so the master switch is the signal.
 */
async function isLegacyBootstrapRunning(supabaseAdmin: AnySupabase): Promise<boolean> {
  try {
    const { data, error } = await supabaseAdmin
      .from('app_settings')
      .select('value')
      .eq('key', 'analytics_legacy_bootstrap_enabled')
      .maybeSingle();
    if (error || !data || typeof data.value !== 'string') return false;
    return data.value === 'true';
  } catch {
    console.error('[refresh-tokens] bootstrap switch read failed', {
      event: 'protected_cadence_bootstrap_switch_unreadable',
    });
    return false;
  }
}

/** The Story job phases that will never move again. */
const TERMINAL_STORY_PHASES = new Set(['published', 'failed']);

/**
 * The accounts whose Instagram Story job is still in flight.
 *
 * A reconciliation advances the Instagram capability generation, and a Story
 * job in flight fails its next checkpoint when the generation moves. The
 * account is skipped for that run; it is not failed and not recorded.
 *
 * A failed read is NOT read as "no job in flight": the guard cannot be
 * evaluated, and the reconciliation would advance a fence on unknown data.
 */
async function accountsWithStoryJobsInFlight(
  supabaseAdmin: AnySupabase,
  accountIds: string[],
): Promise<{ guarded: Set<string>; readable: boolean }> {
  const guarded = new Set<string>();
  if (accountIds.length === 0) return { guarded, readable: true };

  let rows: unknown;
  try {
    const { data, error } = await supabaseAdmin
      .from('instagram_story_jobs')
      .select('social_account_id, phase')
      .in('social_account_id', accountIds);
    if (error || !Array.isArray(data)) {
      console.error('[refresh-tokens] protected story job read failed', {
        event: 'protected_cadence_story_guard_unreadable',
      });
      return { guarded, readable: false };
    }
    rows = data;
  } catch {
    console.error('[refresh-tokens] protected story job read failed', {
      event: 'protected_cadence_story_guard_unreadable',
    });
    return { guarded, readable: false };
  }

  for (const row of rows as Array<Record<string, unknown>>) {
    const accountId = String(row?.social_account_id ?? '');
    const phase = String(row?.phase ?? '');
    if (!accountId || !phase) continue;
    if (TERMINAL_STORY_PHASES.has(phase)) continue;
    guarded.add(accountId);
  }
  return { guarded, readable: true };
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

/**
 * One protected account outcome, as the cadence records it.
 */
interface CadenceSelection {
  /** The rollout mode of this run. */
  mode: ProtectedCadenceSettings['mode'];
  /** Every due account, in the order they are worked through. */
  due: CadenceAccountRow[];
  /** The accounts this run starts, after the expiry-driven list. */
  selected: CadenceAccountRow[];
  /** The age of the oldest recorded success among the due accounts. */
  oldestDueDays: number;
  /** The bookkeeping of the protected population. */
  population: CadencePopulation;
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
 * The accounts that may be started in this run.
 *
 * A due account is skipped for this run, WITHOUT being recorded as an
 * outcome, when the legacy bootstrap is running or when the account has an
 * Instagram Story job in flight. The Story guard fails closed: an unreadable
 * guard is an unknown answer, and the reconciliation advances a fence.
 */
async function cadenceEligibleAccounts(input: {
  supabaseAdmin: AnySupabase;
  due: CadenceAccountRow[];
}): Promise<CadenceAccountRow[]> {
  if (await isLegacyBootstrapRunning(input.supabaseAdmin)) {
    console.log('[protected-cadence] the legacy bootstrap is running; no cadence account is started');
    return [];
  }
  const story = await accountsWithStoryJobsInFlight(
    input.supabaseAdmin,
    input.due.map((account) => account.id),
  );
  if (!story.readable) {
    console.log('[protected-cadence] the Story job guard is unreadable; no cadence account is started');
    return [];
  }
  return input.due.filter((account) => !story.guarded.has(account.id));
}

/**
 * Selects the cadence accounts of this run.
 *
 * The selection runs only on a scheduled sweep whose platform filter is
 * empty or includes Facebook or Instagram. A manual or force request never
 * runs it, and it never bypasses the attempt cooldown.
 */
async function selectCadenceAccounts(input: {
  supabaseAdmin: AnySupabase;
  protectedContext: ProtectedRefreshContext;
  settings: ProtectedCadenceSettings;
  now: Date;
  platforms: string[];
  adminTriggered: boolean;
}): Promise<CadenceSelection> {
  const empty: CadenceSelection = {
    mode: input.settings.mode,
    due: [],
    selected: [],
    oldestDueDays: 0,
    population: { accounts: [], rows: new Map(), grantExpiries: new Map() },
  };
  if (input.settings.mode === 'off') return empty;

  // A manual or force request never runs the cadence.
  if (input.adminTriggered) return empty;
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

  const accountsById = new Map(population.accounts.map((account) => [account.id, account]));
  const dueViews = dueCadenceAccounts({
    accounts: population.accounts.map(toCadenceAccountView),
    rows: [...population.rows.values()],
    intervalDays: input.settings.intervalDays,
    nowMs: input.now.getTime(),
    // The population is already the protected Meta accounts with an unknown
    // expiry.
    isProtected: () => true,
  });
  const due = dueViews
    .map((view) => accountsById.get(view.id))
    .filter((account): account is CadenceAccountRow => account !== undefined);

  // The guards. A due account is skipped for this run, WITHOUT being
  // recorded as an outcome, when the legacy bootstrap is running or when the
  // account has an Instagram Story job in flight.
  const eligible = await cadenceEligibleAccounts({
    supabaseAdmin: input.supabaseAdmin,
    due,
  });

  // In report mode nothing is started: the selection is computed and
  // reported, and no capture is begun.
  const selected = input.settings.mode === 'on'
    ? capCadenceSelection(eligible, input.settings.maxPerRun)
    : [];

  console.log('[protected-cadence] protected cadence selection', {
    event: 'protected_cadence_selection',
    mode: input.settings.mode,
    due: due.length,
    selected: selected.length,
    backlog: Math.max(0, due.length - selected.length),
  });

  return {
    mode: input.settings.mode,
    due,
    selected,
    oldestDueDays: oldestDueDays({
      due: dueViews,
      rows: [...population.rows.values()],
      nowMs: input.now.getTime(),
    }),
    population,
  };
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
      // supervised force refresh resets it too. The recording is skipped
      // entirely while the rollout is `off`: the merged code changes nothing
      // until the setting is switched on.
      if (input.protectedContext.cadence.mode !== 'off') {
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

    // Get the current time for comparisons
    const now = new Date();
    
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

    // The protected cadence: a SECOND selection, appended AFTER the
    // expiry-driven list. A protected Meta account with an UNKNOWN expiry is
    // reconciled on its own interval, measured from its last SUCCESSFUL
    // reconciliation. `tokenNeedsRefresh` is not involved and is not changed.
    const cadence = await selectCadenceAccounts({
      supabaseAdmin,
      protectedContext,
      settings: protectedContext.cadence,
      now,
      platforms,
      adminTriggered,
    });

    const accountsNeedingRefresh = [...expiryDrivenAccounts, ...cadence.selected];

    if ((!allAccounts || allAccounts.length === 0) && accountsNeedingRefresh.length === 0) {
      return jsonResponse({
        message: 'No accounts to check',
        refreshed: 0,
        checked: 0,
        platforms,
        ...cadenceResponseFragment(cadence, []),
      });
    }

    if (accountsNeedingRefresh.length === 0) {
      return jsonResponse({ 
        message: 'No tokens need refreshing', 
        refreshed: 0,
        checked: allAccounts.length,
        platforms_checked: [...new Set(allAccounts.map((a: SocialAccountWithDetails) => a.platform))],
        platforms_filter: platforms.length > 0 ? platforms : 'all',
        ...cadenceResponseFragment(cadence, []),
      });
    }

    // Log which platforms need refresh
    const platformsNeedingRefresh = [...new Set(accountsNeedingRefresh.map((a: SocialAccountWithDetails) => a.platform))];
    console.log('Platforms needing refresh:', platformsNeedingRefresh);

    const results: RefreshResult[] = [];
    const refusedAccountIds = new Set<string>();
    const accountsToAlert: SocialAccountWithDetails[] = [];

    // The cadence accounts this run actually starts. The list is appended
    // AFTER the expiry-driven accounts, so a cadence account can never take
    // the budget of an account that is about to expire.
    const cadenceAccountIds = new Set(cadence.selected.map((account) => account.id));
    const cadenceStartedIds: string[] = [];

    // 57 accounts × 8s worst case is 456s against a 60s worker ceiling — a per-request
    // timeout cannot bound the sweep, only a sweep-wide deadline can.
    const sweepStartedAt = Date.now();
    let processed = 0;

    for (const account of accountsNeedingRefresh as SocialAccountWithDetails[]) {
      // The test is whether the WORST CASE for one more account still fits, not whether
      // the budget is already spent. Checking elapsed alone let the sweep start an
      // account at 44.9s that could then spend 8s on the exchange plus 8s fetching and
      // 8s uploading the avatar — 68.9s against a 60s ceiling, killed mid-write. A bound
      // that can be exceeded by 24s is not a bound.
      if (!mayStartAnotherAccount(Date.now() - sweepStartedAt)) {
        console.log(`[refresh-budget] budget spent; deferring ${accountsNeedingRefresh.length - processed} accounts to the next run`);
        for (const deferred of accountsNeedingRefresh.slice(processed)) {
          // Deferred accounts are skipped, NEVER failed: they were never attempted, so
          // handleRefreshFailure must not run for them — otherwise the budget itself
          // would increment failure_count and, three sweeps later, latch healthy accounts.
          results.push({ id: deferred.id, platform: deferred.platform, status: 'skipped', error: 'Deferred: sweep budget spent' });
        }
        break;
      }
      processed++;
      if (cadenceAccountIds.has(account.id)) cadenceStartedIds.push(account.id);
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
    const resultsWithUsernames = results.map(r => {
      const account = accountsNeedingRefresh.find((a: SocialAccountWithDetails) => a.id === r.id);
      return { ...r, username: account?.platform_username };
    });
    await logRefreshHistory(supabaseAdmin, resultsWithUsernames, triggerType, cronCategory);

    // Check overall health and send admin alert if below threshold
    try {
      // Fetch current health status of all active accounts
      const { data: allActiveAccounts, error: healthError } = await supabaseAdmin
        .from('social_accounts')
        .select('id, user_id, platform, platform_username, token_expires_at, needs_reauth, is_active')
        .eq('is_active', true);

      if (!healthError && (allActiveAccounts ?? []).length > 0) {
        const healthNow = new Date();

        // The classification. Every active account is classified ONCE, and a
        // protected Meta account has its OWN definition: its token expiry is
        // unknown by design, so an unknown expiry is neither expired nor a
        // reason to trip the alert.
        const classified = (allActiveAccounts as HealthAccountRow[]).map((account) => {
          const isProtected =
            protectedContext.accountMode(account) === 'protected' &&
            isProtectedMetaRefreshPlatform(account.platform);
          const row = cadence.population.rows.get(account.id);
          return {
            account,
            isProtected,
            classification: classifyAccountHealth({
              tokenExpiresAt: account.token_expires_at ?? null,
              needsReauth: account.needs_reauth === true,
              isProtected,
              hasCadenceRow: row !== undefined,
              lastSuccessAt: row?.last_success_at ?? null,
              intervalDays: protectedContext.cadence.intervalDays,
              nowMs: healthNow.getTime(),
            }),
          };
        });

        // The population that DRIVES the alert.
        //
        // While the rollout is `off` or `report`, the protected Meta accounts
        // stay out of it and the old population drives the alert, exactly as
        // before. The decision is per account, so a legacy Meta account still
        // counts while one protected account is left out. Non-Meta accounts
        // still count, and a mixed sweep can still alert for them.
        //
        // While the rollout is `on`, the protected accounts join the
        // population with the classification above.
        const includeProtected = protectedContext.cadence.mode === 'on';
        const healthAccounts = classified.filter((entry) => {
          if (refusedAccountIds.has(entry.account.id)) return false;
          if (!includeProtected && entry.isProtected) return false;
          return true;
        });

        // The protected accounts that are not refused. Their two counts are
        // reported to the admin in every mode: a protected account with no
        // recent successful reconciliation is stale, and a bound User grant
        // that expires soon, or that has already expired, needs a reconnect
        // that only the owner can perform. Neither count latches anything.
        const protectedAccounts = classified.filter((entry) =>
          entry.isProtected && !refusedAccountIds.has(entry.account.id)
        );
        const protectedStaleCount = protectedAccounts.filter(
          (entry) => entry.classification.protectedStale,
        ).length;
        const grantExpiringCount = protectedAccounts.filter((entry) =>
          isGrantExpiring({
            grantExpiresAt: cadence.population.grantExpiries.get(entry.account.id) ?? null,
            nowMs: healthNow.getTime(),
          })
        ).length;

        if (healthAccounts.length > 0) {
          // Calculate health: healthy = not expired and not needs_reauth
          const healthyCount = healthAccounts.filter(
            (entry) => entry.classification.healthy,
          ).length;

          const totalAccounts = healthAccounts.length;
          const healthPercentage = Math.round((healthyCount / totalAccounts) * 100);

          console.log(`[health-check] Overall health: ${healthPercentage}% (${healthyCount}/${totalAccounts})`);

          if (protectedAccounts.length > 0) {
            console.log('[health-check] protected Meta accounts', {
              event: 'protected_health_report',
              count: protectedAccounts.length,
              stale: protectedStaleCount,
              grant_expiring: grantExpiringCount,
            });
          }

          // Check if we should send a health alert
          const shouldSendHealthAlert = healthPercentage < HEALTH_THRESHOLD_PERCENT && 
            (!lastHealthAlertSentAt || (healthNow.getTime() - lastHealthAlertSentAt.getTime()) > HEALTH_ALERT_COOLDOWN_MS);

          if (shouldSendHealthAlert) {
            console.log(`[health-alert] Health ${healthPercentage}% is below threshold ${HEALTH_THRESHOLD_PERCENT}%, sending admin alert`);
          
            // Group unhealthy accounts by status
            const expiredCount = healthAccounts.filter(
              (entry) => entry.classification.expired,
            ).length;
          
            const needsReauthCount = healthAccounts.filter(
              (entry) => entry.classification.needsReauth,
            ).length;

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
                    protectedStaleCount,
                    grantExpiringCount,
                    timestamp: healthNow.toISOString(),
                  }
                }),
              }
            );

            if (healthAlertResponse.ok) {
              lastHealthAlertSentAt = healthNow;
              console.log(`[health-alert] Admin health alert sent successfully`);
            } else {
              console.error('[health-alert] Failed to send health alert:', await healthAlertResponse.text());
            }
          }
        }
      }
    } catch (healthCheckError) {
      console.error('[health-check] Error checking overall health:', healthCheckError);
    }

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
      processed: accountsNeedingRefresh.length,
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
