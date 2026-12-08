import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getOAuthProvider, refreshAnthropicToken, refreshOpenAICodexToken } from "npm:@mariozechner/pi-ai@0.73.1/oauth";
import { AiOAuthError, AiOAuthStorageError, type AiOAuthErrorCode } from "./errors.ts";
import { redactProviderError } from "../ai-routing-errors.ts";
import { createSettlementFetch } from "../providerEndpoint.ts";
import type { OAuthProviderId, OAuthScope, ZaiProjectLocation } from "./clients.ts";
import {
  mintZaiProjectToken,
  refreshKimiCredentials,
  refreshMiniMaxCredentials,
} from "./deviceClients.ts";

export interface CredentialDeps {
  admin: SupabaseClient;
  /** Request-independent client for post-rotation settlement and unstarted lease cleanup. */
  settlementAdmin?: SupabaseClient;
  /** Which credential store (admin platform vs per-user) to read and refresh. Defaults to platform. */
  scope?: OAuthScope;
  /** Provider refresh; returns the ROTATED credentials. */
  refresh: (
    provider: OAuthProviderId,
    refreshToken: string,
    current?: Record<string, unknown>,
  ) => Promise<{ access: string; refresh: string; expires: number; [k: string]: unknown }>;
  /** Derives the request credential from stored OAuth credentials. */
  getApiKey: (provider: OAuthProviderId, creds: Record<string, unknown>) => string;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export type ForceRefreshResult =
  | { refreshed: true; apiKey: string; revision: number | null }
  | { refreshed: false; reauthRequired: true }
  | { refreshed: false; nonRefreshable: true };

const BEARER_OAUTH_PROVIDERS = new Set<OAuthProviderId>([
  "openrouter",
  "kimi-coding",
  "minimax-code",
  "zai-coding",
]);

export function defaultCredentialDeps(
  admin: SupabaseClient,
  fetchImpl: typeof fetch = createSettlementFetch(),
  settlementAdmin?: SupabaseClient,
): CredentialDeps {
  return {
    admin,
    ...(settlementAdmin ? { settlementAdmin } : {}),
    async refresh(provider, refreshToken, current) {
      // OpenRouter's credential is a permanent API key: there is nothing to
      // rotate, and the key's expiry keeps it out of this path entirely.
      if (provider === "openrouter") {
        throw new AiOAuthError("oauth_unsupported_provider", provider);
      }
      if (provider === "anthropic") {
        return (await refreshAnthropicToken(refreshToken)) as {
          access: string;
          refresh: string;
          expires: number;
          [k: string]: unknown;
        };
      }
      if (provider === "openai-codex") {
        return (await refreshOpenAICodexToken(refreshToken)) as {
          access: string;
          refresh: string;
          expires: number;
          [k: string]: unknown;
        };
      }
      if (provider === "kimi-coding") {
        return (await refreshKimiCredentials(fetchImpl, refreshToken, Date.now())).credentials as unknown as {
          access: string;
          refresh: string;
          expires: number;
          [k: string]: unknown;
        };
      }
      if (provider === "minimax-code") {
        return (await refreshMiniMaxCredentials(fetchImpl, refreshToken, Date.now())).credentials as unknown as {
          access: string;
          refresh: string;
          expires: number;
          [k: string]: unknown;
        };
      }
      if (provider === "zai-coding") {
        const location = current?.location as ZaiProjectLocation | undefined;
        const accountId = typeof current?.accountId === "string" ? current.accountId : undefined;
        return (await mintZaiProjectToken(fetchImpl, refreshToken, Date.now(), {
          location,
          accountId,
          errorCode: "refresh_failed",
        })).credentials as unknown as {
          access: string;
          refresh: string;
          expires: number;
          [k: string]: unknown;
        };
      }
      throw new AiOAuthError("oauth_unsupported_provider", provider);
    },
    getApiKey(provider, creds) {
      if (BEARER_OAUTH_PROVIDERS.has(provider)) {
        const access = creds.access;
        if (typeof access !== "string" || access.length === 0) {
          throw new AiOAuthError("not_connected", provider);
        }
        return access;
      }
      const oauthProvider = getOAuthProvider(provider);
      if (!oauthProvider) throw new AiOAuthError("oauth_unsupported_provider", provider);
      return oauthProvider.getApiKey(creds as never);
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/**
 * pi-ai 0.73.1 puts the token endpoint's HTTP status in a fixed position:
 * Anthropic "HTTP request failed. status=400; url=...; body=...", Codex
 * "OpenAI Codex token refresh failed (401): ...". Only that position is read:
 * the response body follows it and can quote any number, so a transient 503
 * whose body mentions 400 must stay a retryable failure. A 400/401 alone is
 * not enough either: RFC 6749 §5.2 also uses them for invalid_request and
 * invalid_client, which leave the refresh token valid. Only invalid_grant
 * means the token itself was revoked.
 */
export function isReauthRefreshError(message: string): boolean {
  const rejected = REJECTED_REFRESH.exec(message);
  return rejected !== null && oauthErrorCode(rejected[1]) === "invalid_grant";
}

/**
 * The RFC 6749 §5.2 `error` value of a token-endpoint body: the top-level
 * JSON field when the body is JSON (a nested `error` is not the response's
 * code), otherwise the whole plain-text body. Anthropic's wrapped message
 * appends "; stack=..." after the body, which is cut first.
 */
function oauthErrorCode(body: string): string {
  const text = body.replace(/; stack=[\s\S]*$/, "").trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  const code = parsed !== null && typeof parsed === "object" ? (parsed as { error?: unknown }).error : undefined;
  return typeof code === "string" ? code : "";
}

/**
 * Anchored to the start of the message so status-shaped text inside a body
 * can never match. refreshAnthropicToken wraps the HTTP error:
 * "Anthropic token refresh request failed. url=<TOKEN_URL>; details=Error: HTTP request failed. status=400; ...".
 */
const REJECTED_REFRESH =
  /^(?:(?:Anthropic token refresh request failed\. url=[^;\s]*; details=Error: )?HTTP request failed\. status=(?:400|401); url=[^;\s]*; body=|OpenAI Codex token refresh failed \((?:400|401)\): )([\s\S]*)$/;

/**
 * Longer than the edge worker can live (150 s wall clock), so the lease cannot
 * expire while this worker's refresh is still in flight: Anthropic's refresh
 * aborts at 30 s, Codex's has no timeout but dies with the worker. A caller
 * that gave up at its tier deadline therefore never hands the lease to a
 * second refresher mid-rotation.
 */
const LEASE_SECONDS = 180;
const FRESH_MARGIN_MS = 60_000;
const WAIT_MS = 750;
const MAX_WAIT_ROUNDS = 4;

interface StoredCredentials {
  status: string;
  expires: number;
  refresh: string;
  revision?: unknown;
  [k: string]: unknown;
}

type CredentialRpcOp = "get" | "claim" | "complete" | "fail" | "release";

const CREDENTIAL_RPCS: Record<OAuthScope["kind"], Record<CredentialRpcOp, string>> = {
  platform: {
    get: "get_ai_oauth_credentials",
    claim: "claim_ai_oauth_refresh",
    complete: "complete_ai_oauth_refresh",
    fail: "fail_ai_oauth_refresh",
    release: "release_ai_oauth_refresh",
  },
  user: {
    get: "get_user_ai_oauth_credentials",
    claim: "claim_user_ai_oauth_refresh",
    complete: "complete_user_ai_oauth_refresh",
    fail: "fail_user_ai_oauth_refresh",
    release: "release_user_ai_oauth_refresh",
  },
};

function resolveScope(deps: CredentialDeps): OAuthScope {
  return deps.scope ?? { kind: "platform" };
}

function settlementDeps(deps: CredentialDeps): CredentialDeps {
  return deps.settlementAdmin && deps.settlementAdmin !== deps.admin
    ? { ...deps, admin: deps.settlementAdmin }
    : deps;
}

function credentialRevision(deps: CredentialDeps, credentials: StoredCredentials): number | null {
  if (resolveScope(deps).kind !== "user") return null;
  return typeof credentials.revision === "number" && Number.isFinite(credentials.revision)
    ? credentials.revision
    : null;
}

function isFresh(credentials: StoredCredentials, nowMs: number): boolean {
  return credentials.expires - FRESH_MARGIN_MS > nowMs;
}

async function credentialRpc(deps: CredentialDeps, name: string, args: Record<string, unknown>, signal?: AbortSignal) {
  try {
    signal?.throwIfAborted();
    const query = deps.admin.rpc(name, args);
    const result = await (signal ? query.abortSignal(signal) : query);
    if (result.error) throw new AiOAuthStorageError();
    signal?.throwIfAborted();
    return { data: result.data };
  } catch {
    throw new AiOAuthStorageError();
  }
}

function scopedCredentialRpc(
  deps: CredentialDeps,
  op: CredentialRpcOp,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const scope = resolveScope(deps);
  const rpcArgs = scope.kind === "user" ? { p_user_id: scope.userId, ...args } : args;
  return credentialRpc(deps, CREDENTIAL_RPCS[scope.kind][op], rpcArgs, signal);
}

async function readCredentials(
  deps: CredentialDeps,
  provider: OAuthProviderId,
  signal?: AbortSignal,
): Promise<StoredCredentials | null> {
  const { data } = await scopedCredentialRpc(deps, "get", { p_oauth_provider: provider }, signal);
  if (!data || typeof data !== "object") return null;
  return data as StoredCredentials;
}

interface Lease {
  provider: OAuthProviderId;
  token: string;
}

function collectCredentialSecrets(
  current: StoredCredentials,
  rotated?: Record<string, unknown>,
): string[] {
  const secrets: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value.length > 0) secrets.push(value);
  };
  const fromRecord = (record: Record<string, unknown> | undefined) => {
    if (!record) return;
    push(record.access);
    push(record.refresh);
    push(record.accountId);
    const location = record.location;
    if (location && typeof location === "object") {
      push((location as Record<string, unknown>).apiKeyId);
    }
  };
  fromRecord(current);
  fromRecord(rotated);
  return secrets;
}

/** Records the failure on the row only while this caller still holds the lease. */
async function throwAfterFail(
  deps: CredentialDeps,
  lease: Lease,
  code: AiOAuthErrorCode,
  message: string,
  reauth: boolean,
  knownSecrets: string | readonly string[] = "",
): Promise<never> {
  const safeMessage = redactProviderError(message, knownSecrets, 500);
  const { data: recorded } = await scopedCredentialRpc(
    settlementDeps(deps),
    "fail",
    {
      p_oauth_provider: lease.provider,
      p_lease_token: lease.token,
      p_error: safeMessage,
      p_reauth: reauth,
    },
    AbortSignal.timeout(10_000),
  );
  // The row still says connected and holds the lease, so the requested
  // status transition did not happen: report that instead of claiming it.
  // false: a disconnect or reconnect replaced this lease, so the row never
  // took the requested status and must not be reported as if it had.
  if (recorded !== true) throw new AiOAuthError("lease_lost", "the connection changed while refreshing");
  throw new AiOAuthError(code, safeMessage);
}

/**
 * Rotates the stored refresh token under the lease. The save is fenced on the
 * lease token: a disconnect or reconnect while the provider call is in flight
 * clears the token, so this refresh writes nothing and is reported as failed.
 */
async function refreshUnderLease(
  deps: CredentialDeps,
  lease: Lease,
  current: StoredCredentials,
): Promise<{ apiKey: string; revision: number | null }> {
  if (!current.refresh) {
    // Nothing to rotate: only a fresh browser login can fix this row.
    return await throwAfterFail(deps, lease, "reauth_required", "stored credential carries no refresh token", true);
  }
  const previousRevision = credentialRevision(deps, current);
  let rotated: { access: string; refresh: string; expires: number; [k: string]: unknown } | undefined;
  try {
    rotated = await deps.refresh(lease.provider, current.refresh, current);
    const { data: saved } = await scopedCredentialRpc(
      settlementDeps(deps),
      "complete",
      {
        p_oauth_provider: lease.provider,
        p_lease_token: lease.token,
        p_credentials: rotated,
        p_expires_at: new Date(rotated.expires).toISOString(),
      },
      AbortSignal.timeout(15_000),
    );
    if (saved !== true) throw new AiOAuthError("lease_lost", "the connection changed while refreshing");
  } catch (cause) {
    // Never clear the lease after an ambiguous save: the rotated token may have
    // committed. Keep the fence until expiry instead of rotating again.
    if (cause instanceof AiOAuthStorageError || (cause instanceof AiOAuthError && cause.code === "lease_lost")) throw cause;
    if (cause instanceof AiOAuthError) {
      return await throwAfterFail(
        deps,
        lease,
        cause.code,
        cause.message,
        cause.code === "reauth_required",
        collectCredentialSecrets(current, rotated),
      );
    }
    // pi-ai's message can quote the token endpoint's response body, so only
    // a fixed sentence is stored and returned.
    const message = cause instanceof Error ? cause.message : "";
    if (isReauthRefreshError(message)) {
      return await throwAfterFail(deps, lease, "reauth_required", "refresh token was rejected by the provider", true);
    }
    return await throwAfterFail(deps, lease, "refresh_failed", "the provider token endpoint refused the refresh", false);
  }

  if (resolveScope(deps).kind !== "user") {
    return {
      apiKey: deps.getApiKey(lease.provider, rotated),
      revision: null,
    };
  }

  let postSave: StoredCredentials | null;
  try {
    postSave = await readCredentials(settlementDeps(deps), lease.provider, AbortSignal.timeout(5_000));
  } catch {
    // Non-fatal fallback: never pair the just-rotated key with an unverified revision.
    return {
      apiKey: deps.getApiKey(lease.provider, rotated),
      revision: null,
    };
  }
  if (!postSave) {
    throw new AiOAuthError("lease_lost", "the connection changed while refreshing");
  }
  if (postSave.status === "reauth_required") {
    throw new AiOAuthError("reauth_required", "stored credential requires re-authentication");
  }
  const storedRevision = credentialRevision(deps, postSave);
  return {
    // Derive both key and revision from the same snapshot so a concurrent
    // login between save and read never pairs the old key with the new revision.
    apiKey: deps.getApiKey(lease.provider, postSave),
    revision: storedRevision !== null && storedRevision > (previousRevision ?? -Infinity)
      ? storedRevision
      : null,
  };
}

/** Before rotation no provider token has been spent, so cancellation can free the fence. */
async function releaseUnstartedRefresh(deps: CredentialDeps, provider: OAuthProviderId, token: string): Promise<void> {
  await scopedCredentialRpc(settlementDeps(deps), "release", {
    p_oauth_provider: provider, p_lease_token: token,
  }, AbortSignal.timeout(5_000));
}

/** A lost response can be retried with the same known token without taking a second lease. */
async function claimRefreshLease(deps: CredentialDeps, provider: OAuthProviderId): Promise<string | null> {
  const token = crypto.randomUUID();
  const claim = () => scopedCredentialRpc(deps, "claim", {
    p_oauth_provider: provider, p_lease_seconds: LEASE_SECONDS, p_lease_token: token,
  }, AbortSignal.timeout(5_000));
  let data: unknown;
  try {
    try { data = (await claim()).data; }
    catch (error) {
      if (!(error instanceof AiOAuthStorageError)) throw error;
      data = (await claim()).data;
    }
  } catch (error) {
    await releaseUnstartedRefresh(deps, provider, token);
    throw error;
  }
  if (typeof data === "string" && data.length > 0) return data;
  if (data === true) return token;
  return null;
}

/**
 * Returns an apiKey derived from the stored subscription credential (plus its
 * user-scope revision, or null for platform scope), refreshing (single-flight,
 * via the RPC lease) when it is within a minute of expiring. Never logs,
 * returns or embeds the token itself in an error.
 */
export async function getFreshOAuthCredential(
  deps: CredentialDeps,
  provider: OAuthProviderId,
  signal?: AbortSignal,
): Promise<{ apiKey: string; revision: number | null }> {
  const credentials = await readCredentials(deps, provider, signal);
  if (!credentials) throw new AiOAuthError("not_connected", provider);
  if (credentials.status === "reauth_required") {
    throw new AiOAuthError("reauth_required", provider);
  }
  if (isFresh(credentials, deps.now())) {
    return {
      apiKey: deps.getApiKey(provider, credentials),
      revision: credentialRevision(deps, credentials),
    };
  }

  signal?.throwIfAborted();
  const leaseToken = await claimRefreshLease(deps, provider);

  if (typeof leaseToken === "string") {
    // Refresh tokens rotate: a worker that held the previous lease may already
    // have spent the token read above, so the refresh must use the stored one.
    let current: StoredCredentials;
    try {
      const stored = await readCredentials(deps, provider, AbortSignal.timeout(5_000));
      if (!stored) throw new AiOAuthError("not_connected", provider);
      if (stored.status === "reauth_required") throw new AiOAuthError("reauth_required", provider);
      signal?.throwIfAborted();
      current = stored;
    } catch (error) {
      await releaseUnstartedRefresh(deps, provider, leaseToken);
      throw error;
    }
    if (isFresh(current, deps.now())) {
      await releaseUnstartedRefresh(deps, provider, leaseToken);
      return {
        apiKey: deps.getApiKey(provider, current),
        revision: credentialRevision(deps, current),
      };
    }
    // Once rotation starts it must settle under its lease, even if the health
    // caller stops waiting. Cancelling the save would discard a rotated token.
    return await refreshUnderLease(deps, { provider, token: leaseToken }, current);
  }

  // Lost the lease: a concurrent caller is refreshing. Wait, re-read, repeat.
  for (let round = 0; round < MAX_WAIT_ROUNDS; round++) {
    await deps.sleep(WAIT_MS);
    const reRead = await readCredentials(deps, provider, signal);
    if (!reRead) throw new AiOAuthError("not_connected", provider);
    if (reRead.status === "reauth_required") throw new AiOAuthError("reauth_required", provider);
    if (isFresh(reRead, deps.now())) {
      return {
        apiKey: deps.getApiKey(provider, reRead),
        revision: credentialRevision(deps, reRead),
      };
    }
  }
  throw new AiOAuthError("refresh_failed", "another refresh is still in flight");
}

/**
 * Forces a single-flight refresh after an upstream 401/403 against
 * `staleRevision`. Refreshes under the lease only while the stored revision
 * still equals `staleRevision`; if another worker already rotated the
 * credential, returns that newer credential without spending the refresh token
 * again. Providers without a refresh grant (OpenRouter) report non-refreshable.
 */
export async function forceRefreshOAuthCredential(
  deps: CredentialDeps,
  provider: OAuthProviderId,
  staleRevision: number,
  signal?: AbortSignal,
): Promise<ForceRefreshResult> {
  signal?.throwIfAborted();
  if (provider === "openrouter") {
    return { refreshed: false, nonRefreshable: true };
  }

  const credentials = await readCredentials(deps, provider, signal);
  if (!credentials) throw new AiOAuthError("not_connected", provider);
  if (credentials.status === "reauth_required") {
    return { refreshed: false, reauthRequired: true };
  }
  const readRevision = credentialRevision(deps, credentials);
  if (readRevision !== null && readRevision !== staleRevision) {
    return {
      refreshed: true,
      apiKey: deps.getApiKey(provider, credentials),
      revision: readRevision,
    };
  }

  signal?.throwIfAborted();
  const leaseToken = await claimRefreshLease(deps, provider);

  if (typeof leaseToken === "string") {
    let current: StoredCredentials;
    try {
      const stored = await readCredentials(deps, provider, AbortSignal.timeout(5_000));
      if (!stored) throw new AiOAuthError("not_connected", provider);
      if (stored.status === "reauth_required") {
        await releaseUnstartedRefresh(deps, provider, leaseToken);
        return { refreshed: false, reauthRequired: true };
      }
      signal?.throwIfAborted();
      const postClaimRevision = credentialRevision(deps, stored);
      if (postClaimRevision !== null && postClaimRevision !== staleRevision) {
        await releaseUnstartedRefresh(deps, provider, leaseToken);
        return {
          refreshed: true,
          apiKey: deps.getApiKey(provider, stored),
          revision: postClaimRevision,
        };
      }
      current = stored;
    } catch (error) {
      await releaseUnstartedRefresh(deps, provider, leaseToken);
      throw error;
    }

    try {
      const rotated = await refreshUnderLease(deps, { provider, token: leaseToken }, current);
      return { refreshed: true, apiKey: rotated.apiKey, revision: rotated.revision };
    } catch (cause) {
      if (cause instanceof AiOAuthError && cause.code === "reauth_required") {
        return { refreshed: false, reauthRequired: true };
      }
      throw cause;
    }
  }

  for (let round = 0; round < MAX_WAIT_ROUNDS; round++) {
    await deps.sleep(WAIT_MS);
    const reRead = await readCredentials(deps, provider, signal);
    if (!reRead) throw new AiOAuthError("not_connected", provider);
    if (reRead.status === "reauth_required") {
      return { refreshed: false, reauthRequired: true };
    }
    const newRevision = credentialRevision(deps, reRead);
    if (
      (newRevision !== null && newRevision !== staleRevision) ||
      (newRevision === null && isFresh(reRead, deps.now()))
    ) {
      return {
        refreshed: true,
        apiKey: deps.getApiKey(provider, reRead),
        revision: newRevision,
      };
    }
  }
  throw new AiOAuthError("refresh_failed", "another refresh is still in flight");
}
