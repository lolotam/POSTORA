import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { AiOAuthError } from "./errors.ts";
import {
  isDeviceAuthProvider,
  isPkceOAuthProvider,
  OAUTH_CLIENTS,
  OAUTH_PROVIDER_CODE,
  type OAuthClient,
  type OAuthCredentials,
  type OAuthProviderId,
} from "./clients.ts";
import {
  pollDeviceAuthorization,
  startDeviceAuthorization,
  type DeviceAttemptState,
  type DeviceAuthProviderId,
} from "./deviceClients.ts";
import { generatePkce } from "./pkce.ts";
import { redactProviderError, sanitizeErrorCode } from "../ai-routing-errors.ts";

export interface LoginDeps {
  admin: SupabaseClient;
  fetch: typeof fetch;
  now: () => number;
}

const LOGIN_TTL_MS = 10 * 60 * 1000;
// Bounds the whole exchange, response body included. The authorization code is
// single use, so a timed-out exchange is reported, never retried.
const EXCHANGE_TIMEOUT_MS = 15_000;
// A claimed PKCE row must outlive the bounded exchange and the consume that follows it,
// or the global expiry cleanup (deleteExpiredStateRows) can delete it mid-exchange and
// turn a spent authorization code into invalid_state (issue #675).
const PKCE_CLAIM_TTL_MS = EXCHANGE_TIMEOUT_MS + 30_000;
// Bounds one poll's upstream provider work; the in-flight CAS lease exceeds it
// by 10s so a second poll cannot overtake an active upstream request.
const POLL_WORK_TIMEOUT_MS = 40_000;
const POLL_LEASE_MS = POLL_WORK_TIMEOUT_MS + 10_000;
// Rollout note (#669 review, #675):
// 1. Create `/etc/dokploy/postora-edge-deploy.paused` AND acquire/release
//    `postora-edge-deploy.sh`'s flock lock (treating a lock timeout as a failed
//    pause so no in-progress deploy can still roll out across this fence).
// 2. Stop admission of new `finish` / `poll` requests on legacy Edge workers BEFORE
//    draining (`system_settings.value = 'false'::jsonb` for `feature_ai_provider_oauth`,
//    which makes `handler.ts` return `409 oauth_disabled` while leaving `disconnect`
//    available), then wait for any active in-flight `finish` / `poll` requests to
//    drain so no pre-atomic worker can still call `save_ai_oauth_credentials`.
// 3. Snapshot DB, apply `20261206120000_ai_oauth_atomic_state_consume.sql`, and
//    confirm PostgREST reloaded schema.
// 4. Unpause / run `postora-edge-deploy.sh`, verify all serving workers run the
//    updated handlers, and restore `feature_ai_provider_oauth`.
const PKCE_EXCHANGING_MARKER = '{"kind":"pkce","exchanging":true}';

function formatExchangeHttpError(
  status: number,
  body: string,
  knownSecrets: string | readonly string[],
): string {
  let detail = "";
  try {
    const parsed = JSON.parse(body) as { error?: unknown; error_description?: unknown };
    const rawDesc = typeof parsed?.error_description === "string"
      ? parsed.error_description.trim()
      : parsed?.error && typeof parsed.error === "object" && typeof (parsed.error as { message?: unknown }).message === "string"
        ? String((parsed.error as { message: string }).message).trim()
        : "";
    if (rawDesc) {
      detail = redactProviderError(rawDesc, knownSecrets, 200);
    } else {
      const rawCode = typeof parsed?.error === "string"
        ? parsed.error
        : parsed?.error && typeof parsed.error === "object"
          ? (parsed.error as { code?: unknown; error?: unknown }).code ?? (parsed.error as { error?: unknown }).error
          : undefined;
      detail = sanitizeErrorCode(rawCode, knownSecrets) ?? "";
    }
  } catch {
    // Non-JSON exchange failure: keep fixed status-only message rather than echoing raw body.
  }
  return redactProviderError(
    `token exchange failed with status ${status}${detail ? `: ${detail}` : ""}`,
    knownSecrets,
    300,
  );
}

/** One bounded POST to the token endpoint; the signal also cuts a stalled body read. */
async function exchangeCode(
  deps: LoginDeps,
  request: { url: string; init: RequestInit },
  knownSecrets: string | readonly string[] = "",
): Promise<unknown> {
  try {
    const response = await deps.fetch(request.url, {
      ...request.init,
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new AiOAuthError("exchange_failed", formatExchangeHttpError(response.status, body, knownSecrets));
    }
    return (await response.json()) as unknown;
  } catch (cause) {
    if (cause instanceof AiOAuthError) throw cause;
    const timedOut = cause instanceof DOMException && cause.name === "TimeoutError";
    throw new AiOAuthError(
      "exchange_failed",
      timedOut ? "token exchange timed out" : "token exchange request failed",
    );
  }
}

/**
 * Parses what the admin pasted after approving in the browser. Accepts, in
 * pi-ai's order: a full redirect URL, `code#state`, a bare
 * `code=…&state=…` querystring, or a bare code.
 */
export function parseAuthorizationInput(input: string): { code?: string; state?: string } {
  const trimmed = input.trim();
  if (trimmed.length === 0) return {};

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      return {
        code: url.searchParams.get("code") ?? undefined,
        state: url.searchParams.get("state") ?? undefined,
      };
    } catch {
      return {};
    }
  }

  const hashAt = trimmed.indexOf("#");
  if (hashAt > 0) {
    return { code: trimmed.slice(0, hashAt), state: trimmed.slice(hashAt + 1) };
  }

  if (trimmed.startsWith("code=") || trimmed.includes("&") || trimmed.includes("?")) {
    const params = new URLSearchParams(trimmed.replace(/^[?&]+/, ""));
    return {
      code: params.get("code") ?? undefined,
      state: params.get("state") ?? undefined,
    };
  }

  return { code: trimmed };
}

export async function startLogin(
  deps: LoginDeps,
  provider: OAuthProviderId,
  userId: string,
): Promise<{ authorizeUrl: string }> {
  if (!isPkceOAuthProvider(provider)) {
    throw new AiOAuthError("oauth_unsupported_provider", `${provider} does not use browser PKCE login`);
  }
  await deleteExpiredStateRows(deps);
  const client: OAuthClient = OAUTH_CLIENTS[provider];
  const { verifier, challenge } = await generatePkce();
  const state = client.createState(verifier);

  const { error } = await deps.admin.from("oauth_states").insert({
    state,
    provider_code: provider,
    code_verifier: verifier,
    redirect_uri: client.redirectUri(),
    scope_kind: "platform",
    user_id: userId,
    expires_at: new Date(deps.now() + LOGIN_TTL_MS).toISOString(),
  });
  if (error) {
    throw new AiOAuthError("invalid_state", `could not persist the login state: ${error.message}`);
  }

  return { authorizeUrl: client.authorizeUrl(challenge, state) };
}

export async function finishLogin(
  deps: LoginDeps,
  provider: OAuthProviderId,
  pasted: string,
  userId: string,
): Promise<{ accountLabel: string | null }> {
  if (!isPkceOAuthProvider(provider)) {
    throw new AiOAuthError("oauth_unsupported_provider", `${provider} does not use browser PKCE login`);
  }
  const client: OAuthClient = OAUTH_CLIENTS[provider];
  const parsed = parseAuthorizationInput(pasted);
  if (!parsed.code) {
    throw new AiOAuthError("invalid_code", "the pasted text contains no authorization code");
  }
  // A bare code is not accepted: the state binds the paste to the stored verifier.
  if (!parsed.state) {
    throw new AiOAuthError("invalid_state", "the pasted text contains no state parameter");
  }

  // Claim the unused PKCE row atomically before exchanging the code so replay
  // stays single-use while a concurrent disconnect can still cancel it mid-flight.
  const claimed = await deps.admin
    .from("oauth_states")
    .update({
      return_to: PKCE_EXCHANGING_MARKER,
      // Set in the same statement that claims the row, so no cleanup can run between
      // the claim and the extension. It may also shorten a later login TTL, which is
      // intended: a claimed row can never be claimed again (return_to IS NULL), so its
      // only remaining reader is the consume below, and a crashed exchange is cleaned
      // up sooner. A disconnect still deletes it (cancelPendingProviderLogins).
      expires_at: new Date(deps.now() + PKCE_CLAIM_TTL_MS).toISOString(),
    })
    .eq("state", parsed.state)
    .eq("provider_code", provider)
    .eq("scope_kind", "platform")
    .eq("user_id", userId)
    .is("return_to", null)
    .gt("expires_at", new Date(deps.now()).toISOString())
    .select("*")
    .maybeSingle();
  if (claimed.error || !claimed.data) {
    throw new AiOAuthError("invalid_state", "login state is unknown, expired or already used");
  }
  const stored = claimed.data as { code_verifier: string };

  let token: unknown;
  try {
    token = await exchangeCode(
      deps,
      client.exchangeRequest(parsed.code, parsed.state, stored.code_verifier),
      [parsed.code, parsed.state, stored.code_verifier],
    );
  } catch (cause) {
    try {
      await deps.admin
        .from("oauth_states")
        .delete()
        .eq("state", parsed.state)
        .eq("provider_code", provider)
        .eq("scope_kind", "platform")
        .eq("user_id", userId)
        .eq("return_to", PKCE_EXCHANGING_MARKER);
    } catch {
      // Best-effort cleanup of the claimed state after an exchange failure.
    }
    throw cause;
  }

  // Every provider answers with its own token shape, so the client reads it.
  const { credentials, expiresAt, accountLabel } = client.credentialsFromToken(token, deps.now());

  // Atomically consume the claimed oauth_states row and save credentials under
  // the per-provider advisory lock shared with delete_ai_oauth_connection so a
  // concurrent disconnect cannot lose the race between consume and Vault write.
  const saved = await deps.admin.rpc("consume_state_and_save_ai_oauth_credentials", {
    p_state: parsed.state,
    p_oauth_provider: provider,
    p_provider_code: OAUTH_PROVIDER_CODE[provider],
    p_user: userId,
    p_expected_return_to: PKCE_EXCHANGING_MARKER,
    p_expected_code_verifier: null,
    p_credentials: credentials,
    p_account_label: accountLabel,
    p_expires_at: expiresAt,
    p_now: new Date(deps.now()).toISOString(),
  });
  if (saved.error) {
    const credSecrets = [
      credentials.access,
      credentials.refresh,
      credentials.accountId ?? "",
      credentials.location?.apiKeyId ?? "",
    ];
    throw new AiOAuthError(
      "exchange_failed",
      redactProviderError(`could not store credentials: ${saved.error.message}`, credSecrets, 300),
    );
  }
  if (saved.data !== true) {
    throw new AiOAuthError("invalid_state", "login state was cancelled or superseded");
  }

  return { accountLabel };
}

export type DevicePollStatusResult =
  | { status: "pending"; intervalSec: number }
  | { status: "slow_down"; intervalSec: number }
  | { status: "expired"; message: string }
  | { status: "denied"; message: string }
  | { status: "connected"; accountLabel: string | null };

type LeasedDeviceAttemptState = DeviceAttemptState & {
  /** Bounded timestamp covering an active in-flight CAS poll through SQL save. */
  leaseUntilMs?: number;
  /**
   * Set when the session must never be polled upstream again.
   * - "expired": the provider reported the device code as spent. A bounded
   *   recovery window may still let the worker that received the credentials
   *   store them.
   * - "spent": the device code is definitively gone; nothing can be recovered.
   */
  terminalStatus?: "expired" | "spent";
  /**
   * Latched when a predecessor worker held this row's lease, so that worker may
   * still be storing the credentials it already received for this device code.
   */
  hadExpiredLease?: boolean;
};

/**
 * Bounded window in which a worker that already received the credentials can
 * still store them after another worker reported the device code as expired.
 * The window carries the lease deadline, so the terminal row is never deleted
 * while that recovery is still possible.
 */
const DEVICE_CREDENTIAL_RECOVERY_MS = 120_000;

/** Bounded rounds of reconciliation before a terminal marker is given up on. */
const MAX_TERMINAL_MARK_ROUNDS = 3;

/**
 * True when a predecessor worker held this row's lease, so it may still be
 * storing credentials it already received for this single-use device code.
 * Latched on the attempt, so it survives a lease release.
 */
function hasPredecessorLease(attempt: LeasedDeviceAttemptState): boolean {
  return attempt.hadExpiredLease === true || typeof attempt.leaseUntilMs === "number";
}

/** Reads a stored attempt state without the kind/provider validation. */
function parseStoredAttemptState(raw: unknown): LeasedDeviceAttemptState | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as LeasedDeviceAttemptState | null;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** Reads the terminal marker out of a stored attempt state. */
function parseTerminalStatus(raw: unknown): "expired" | "spent" | undefined {
  const parsed = parseStoredAttemptState(raw);
  return parsed?.terminalStatus === "expired" || parsed?.terminalStatus === "spent"
    ? parsed.terminalStatus
    : undefined;
}

function parseStoredDeviceState(raw: unknown, provider: OAuthProviderId): LeasedDeviceAttemptState {
  if (typeof raw !== "string" || !raw) {
    throw new AiOAuthError("invalid_state", "device login state is missing");
  }
  try {
    const parsed = JSON.parse(raw) as LeasedDeviceAttemptState;
    if (parsed?.kind !== "device_code" || parsed.provider !== provider) {
      throw new AiOAuthError("invalid_state", "device login state does not match provider");
    }
    return parsed;
  } catch (err) {
    if (err instanceof AiOAuthError) throw err;
    throw new AiOAuthError("invalid_state", "device login state is corrupted");
  }
}

async function deleteExpiredStateRows(deps: LoginDeps): Promise<void> {
  try {
    await deps.admin
      .from("oauth_states")
      .delete()
      .lte("expires_at", new Date(deps.now()).toISOString());
  } catch {
    // Best-effort opportunistic cleanup; never block an active login.
  }
}

async function deleteDeviceStateRow(
  deps: Pick<LoginDeps, "admin">,
  attemptId: string,
  userId: string,
  casVersion?: string,
): Promise<boolean> {
  let query = deps.admin
    .from("oauth_states")
    .delete()
    .eq("state", attemptId)
    .eq("scope_kind", "platform")
    .eq("user_id", userId);
  if (casVersion !== undefined) {
    query = query.eq("code_verifier", casVersion);
  }
  const { data, error } = await query.select("state").maybeSingle();
  return !error && Boolean(data);
}

/**
 * Strict delete: `"deleted"` when the row was removed, `"missed"` when the CAS
 * no longer matched. A storage error is thrown, never reported as a miss: a
 * miss means "somebody else owns it now", an error means "we do not know".
 */
async function deleteDeviceStateRowStrict(
  deps: Pick<LoginDeps, "admin">,
  attemptId: string,
  userId: string,
  casVersion?: string,
): Promise<"deleted" | "missed"> {
  let query = deps.admin
    .from("oauth_states")
    .delete()
    .eq("state", attemptId)
    .eq("scope_kind", "platform")
    .eq("user_id", userId);
  if (casVersion !== undefined) {
    query = query.eq("code_verifier", casVersion);
  }
  const { data, error } = await query.select("state").maybeSingle();
  if (error) {
    throw storageFailure("delete the device login session", error.message);
  }
  return data ? "deleted" : "missed";
}

/** A live `oauth_states` row as seen by the post-save re-read. */
interface LiveDeviceStateRow {
  code_verifier?: unknown;
  expires_at?: unknown;
  return_to?: unknown;
}

/** Reads the bounded work lease out of a stored attempt state. */
function parseLeaseUntilMs(returnTo: unknown): number | undefined {
  if (typeof returnTo !== "string" || !returnTo) return undefined;
  try {
    const parsed = JSON.parse(returnTo) as { leaseUntilMs?: unknown };
    return typeof parsed?.leaseUntilMs === "number" ? parsed.leaseUntilMs : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Re-reads the leased device session row. After a refused save this tells
 * "a replacement lease took the row over" apart from "our own bounded lease
 * expired while our CAS nonce still owns the row".
 *
 * A storage error is NEVER reported as a missing row: the two are different
 * outcomes, and treating a failure as "the row is gone" would report a login
 * outcome the database never confirmed.
 */
type LiveDeviceStateResult =
  | { kind: "found"; row: LiveDeviceStateRow }
  | { kind: "missing" }
  | { kind: "error"; message: string };

async function readLiveDeviceStateResult(
  deps: Pick<LoginDeps, "admin">,
  provider: OAuthProviderId,
  attemptId: string,
  userId: string,
): Promise<LiveDeviceStateResult> {
  const liveCheck = await deps.admin
    .from("oauth_states")
    .select("code_verifier, expires_at, return_to")
    .eq("state", attemptId)
    .eq("provider_code", provider)
    .eq("scope_kind", "platform")
    .eq("user_id", userId)
    .maybeSingle();
  if (liveCheck.error) return { kind: "error", message: liveCheck.error.message };
  if (!liveCheck.data) return { kind: "missing" };
  return { kind: "found", row: liveCheck.data as LiveDeviceStateRow };
}

/** Turns a storage error into a typed failure; never hides it as "missing". */
function storageFailure(action: string, message: string): AiOAuthError {
  return new AiOAuthError(
    "exchange_failed",
    redactProviderError(`could not ${action}: ${message}`, "", 300),
  );
}

/**
 * True when another CAS nonce still holds an ACTIVE lease on the row.
 *
 * `expires_at` is the session deadline, NOT the lease deadline: a released
 * lease restores it, so it alone cannot tell "another poll is working on this
 * session right now" from "the session is still valid but nobody holds it".
 * An active lease is `expires_at > now` AND `leaseUntilMs > now`.
 */
function leaseHeldByOther(
  liveRow: LiveDeviceStateRow | null,
  ownCasVersion: string,
  nowMs: number,
): boolean {
  if (!liveRow) return false;
  if (liveRow.code_verifier === ownCasVersion) return false;
  if (!(new Date(String(liveRow.expires_at ?? "")).getTime() > nowMs)) return false;
  const leaseUntilMs = parseLeaseUntilMs(liveRow.return_to);
  return typeof leaseUntilMs === "number" && leaseUntilMs > nowMs;
}

/** Outcome of the atomic consume+save RPC for one leased device session. */
type DeviceCredentialSave =
  | { kind: "saved" }
  | { kind: "refused" }
  | { kind: "failed"; message: string };

/**
 * Consumes the leased device session and saves the credentials under the
 * per-provider advisory lock shared with delete_ai_oauth_connection. Provider
 * secrets are redacted from transport errors here, so the first save and the
 * fenced retry cannot drift apart; cleanup stays with the caller.
 */
async function saveDeviceCredentials(
  deps: Pick<LoginDeps, "admin">,
  args: {
    attemptId: string;
    provider: OAuthProviderId;
    userId: string;
    expectedCodeVerifier: string;
    credentials: OAuthCredentials;
    accountLabel: string | null;
    expiresAt: string;
    nowIso: string;
  },
): Promise<DeviceCredentialSave> {
  const saved = await deps.admin.rpc("consume_state_and_save_ai_oauth_credentials", {
    p_state: args.attemptId,
    p_oauth_provider: args.provider,
    p_provider_code: OAUTH_PROVIDER_CODE[args.provider],
    p_user: args.userId,
    p_expected_return_to: null,
    p_expected_code_verifier: args.expectedCodeVerifier,
    p_credentials: args.credentials,
    p_account_label: args.accountLabel,
    p_expires_at: args.expiresAt,
    p_now: args.nowIso,
  });
  if (saved.error) {
    const credSecrets = [
      args.credentials.access,
      args.credentials.refresh,
      args.credentials.accountId ?? "",
      args.credentials.location?.apiKeyId ?? "",
    ];
    return {
      kind: "failed",
      message: redactProviderError(`could not store credentials: ${saved.error.message}`, credSecrets, 300),
    };
  }
  return saved.data === true ? { kind: "saved" } : { kind: "refused" };
}

/**
 * Fenced CAS refresh of a leased device session: rotates the CAS nonce and
 * installs a fresh bounded work lease. Only the nonce that currently owns the
 * row may take it over, so a concurrent poll never loses its ownership.
 */
async function claimDeviceStateLease(
  deps: LoginDeps,
  args: {
    attemptId: string;
    provider: OAuthProviderId;
    userId: string;
    expectedCasVersion: string;
    newCasVersion: string;
    attempt: LeasedDeviceAttemptState;
    originalExpiresAtMs: number;
    now: number;
  },
): Promise<boolean> {
  const leaseUntilMs = args.now + POLL_LEASE_MS + 30_000;
  const deadlineMs = Math.max(args.originalExpiresAtMs, leaseUntilMs);
  const leasedState: LeasedDeviceAttemptState = {
    ...args.attempt,
    expiresAtMs: args.originalExpiresAtMs,
    leaseUntilMs,
    nextPollAt: args.now + Math.max(args.attempt.intervalSec * 1000, POLL_LEASE_MS),
    // Latch "a predecessor worker held this row": it may still be storing the
    // credentials it received for this single-use device code.
    hadExpiredLease: hasPredecessorLease(args.attempt),
  };
  const { data, error } = await deps.admin
    .from("oauth_states")
    .update({
      return_to: JSON.stringify(leasedState),
      code_verifier: args.newCasVersion,
      // Ensure an in-flight leased poll has a bounded completion deadline
      // enforced inside the SQL consume RPC.
      expires_at: new Date(deadlineMs).toISOString(),
    })
    .eq("state", args.attemptId)
    .eq("provider_code", args.provider)
    .eq("scope_kind", "platform")
    .eq("user_id", args.userId)
    .eq("code_verifier", args.expectedCasVersion)
    .gt("expires_at", new Date(args.now).toISOString())
    .select("state")
    .maybeSingle();
  return !error && Boolean(data);
}

/** Result of persisting credentials the provider already issued. */
type DeviceCredentialPersist =
  | { kind: "saved" }
  | { kind: "failed"; message: string; activeCasVersion: string }
  | { kind: "exhausted"; activeCasVersion: string };

/**
 * The distinct outcomes of marking a device session terminal. They are NOT
 * interchangeable: "expired" still carries a recovery window, "spent" does not,
 * and "gone" is an ambiguous completion (another worker consumed the row, or
 * the admin cancelled it) that must never be reported as an expiry.
 */
type TerminalMarkOutcome =
  | { kind: "marked"; recoveryUntilMs: number | null; currentCasVersion: string | null }
  | { kind: "already_expired"; recoveryUntilMs: number; currentCasVersion: string | null }
  | { kind: "already_spent"; currentCasVersion: string | null }
  | { kind: "gone" };

/**
 * Marks a device session terminal WITHOUT deleting it.
 *
 * The provider reports `expired_token` when the single-use device code was
 * already redeemed - often by another worker that now holds the credentials.
 * Deleting the row here would destroy that worker's only chance to store
 * them, and they can never be fetched again. So the row is marked instead:
 * the marker makes the session non-pollable upstream (checked before any
 * upstream call) and the recovery window keeps the row alive for the worker
 * that already holds the credentials.
 *
 * The nonce is rotated, so a later `releasePollLease` (which CAS-checks the
 * nonce it owns) can never revive the row into a pollable state.
 *
 * A storage error is never swallowed: the caller must not report a final
 * outcome it could not persist. A CAS miss is reconciled against the row's
 * current owner (bounded), because the row may have rotated under us.
 */
async function markDeviceStateTerminal(
  deps: LoginDeps,
  args: {
    attemptId: string;
    provider: OAuthProviderId;
    userId: string;
    expectedCasVersion: string;
    attempt: LeasedDeviceAttemptState | null;
    now: number;
    terminalStatus: "expired" | "spent";
  },
): Promise<TerminalMarkOutcome> {
  const recoveryUntilMs = args.now + DEVICE_CREDENTIAL_RECOVERY_MS;
  let expectedCasVersion = args.expectedCasVersion;

  for (let round = 0; round < MAX_TERMINAL_MARK_ROUNDS; round++) {
    const base = args.attempt ?? {
      kind: "device_code" as const,
      provider: args.provider as DeviceAuthProviderId,
      intervalSec: 5,
      nextPollAt: args.now,
      expiresAtMs: args.now,
      verificationUri: "",
      userCode: null,
    };
    const terminalState: LeasedDeviceAttemptState = {
      ...base,
      // "expired" keeps a bounded recovery window (the worker that received the
      // credentials may still store them); "spent" is final, so no lease is left.
      leaseUntilMs: args.terminalStatus === "expired" ? recoveryUntilMs : undefined,
      nextPollAt: args.terminalStatus === "expired" ? recoveryUntilMs : args.now,
      terminalStatus: args.terminalStatus,
    };
    const patch: Record<string, unknown> = {
      return_to: JSON.stringify(terminalState),
      // Rotate the nonce: the worker that reports the outcome gives the row up,
      // so only a fenced claim can take it over again.
      code_verifier: crypto.randomUUID(),
    };
    if (args.terminalStatus === "expired") {
      // The recovery window also bounds the row's own lifetime: past it the row
      // is expired and the global cleanup removes it.
      patch.expires_at = new Date(recoveryUntilMs).toISOString();
    }
    const { data, error } = await deps.admin
      .from("oauth_states")
      .update(patch)
      .eq("state", args.attemptId)
      .eq("provider_code", args.provider)
      .eq("scope_kind", "platform")
      .eq("user_id", args.userId)
      .eq("code_verifier", expectedCasVersion)
      .select("state")
      .maybeSingle();
    if (error) {
      throw storageFailure(`mark the device login session as ${args.terminalStatus}`, error.message);
    }
    if (data) {
      return {
        kind: "marked",
        recoveryUntilMs: args.terminalStatus === "expired" ? recoveryUntilMs : null,
        currentCasVersion: null,
      };
    }

    // CAS miss: reconcile against whoever owns the row now. The row is never
    // recreated - a missing row means it was cancelled or already consumed.
    const live = await readLiveDeviceStateResult(deps, args.provider, args.attemptId, args.userId);
    if (live.kind === "error") {
      throw storageFailure("read the device login session", live.message);
    }
    if (live.kind === "missing") return { kind: "gone" };
    const liveRow = live.row;
    const currentCasVersion = typeof liveRow.code_verifier === "string" ? liveRow.code_verifier : null;
    const liveTerminalStatus = parseTerminalStatus(liveRow.return_to);
    if (liveTerminalStatus === "spent") {
      return { kind: "already_spent", currentCasVersion };
    }
    if (liveTerminalStatus === "expired") {
      return {
        kind: "already_expired",
        recoveryUntilMs: parseLeaseUntilMs(liveRow.return_to) ?? 0,
        currentCasVersion,
      };
    }
    if (!currentCasVersion) return { kind: "gone" };
    expectedCasVersion = currentCasVersion;
  }

  throw new AiOAuthError(
    "exchange_failed",
    `could not mark the device login session as ${args.terminalStatus}`,
  );
}

/**
 * Terminal cleanup for a device save that could not land: a spent single-use
 * device code must not stay pollable.
 *
 * The worker's own nonce is tried first. When that misses, the row is re-read:
 * a row another worker still holds under an ACTIVE lease is MARKED SPENT (the
 * device code is gone, so a later release of that lease must not make it
 * pollable again), and a row nobody holds any more is deleted under its
 * CURRENT nonce. A third poll may claim the row in between, so the delete is
 * re-checked once more.
 *
 * "replacement_live" is reserved for an ACTIVE lease that was NOT revoked: the
 * only outcome that may still complete on its own.
 */
async function cleanupTerminalDeviceSave(
  deps: LoginDeps,
  args: {
    attemptId: string;
    provider: OAuthProviderId;
    userId: string;
    activeCasVersion: string;
  },
): Promise<"deleted" | "spent_marked" | "replacement_live" | "kept"> {
  const deleted = await deleteDeviceStateRowStrict(
    deps,
    args.attemptId,
    args.userId,
    args.activeCasVersion,
  );
  if (deleted === "deleted") return "deleted";

  const live = await readLiveDeviceStateResult(deps, args.provider, args.attemptId, args.userId);
  if (live.kind === "error") {
    throw storageFailure("read the device login session", live.message);
  }
  if (live.kind === "missing") return "deleted";
  const liveRow = live.row;
  const currentCasVersion = typeof liveRow.code_verifier === "string" ? liveRow.code_verifier : null;
  if (!currentCasVersion) return "kept";

  if (leaseHeldByOther(liveRow, args.activeCasVersion, deps.now())) {
    // Another worker holds the row under an active lease, but the device code is
    // spent: mark it terminal so a later release cannot revive it.
    const revoked = await markDeviceStateSpent(deps, {
      attemptId: args.attemptId,
      provider: args.provider,
      userId: args.userId,
      liveRow,
      now: deps.now(),
    });
    return revoked ? "spent_marked" : "replacement_live";
  }
  if (parseTerminalStatus(liveRow.return_to)) return "spent_marked";

  const removed = await deleteDeviceStateRowStrict(
    deps,
    args.attemptId,
    args.userId,
    currentCasVersion,
  );
  if (removed === "deleted") return "deleted";
  // A third poll claimed the row in between: re-read and decide again.
  const fresh = await readLiveDeviceStateResult(deps, args.provider, args.attemptId, args.userId);
  if (fresh.kind === "error") {
    throw storageFailure("read the device login session", fresh.message);
  }
  if (fresh.kind === "missing") return "deleted";
  if (leaseHeldByOther(fresh.row, args.activeCasVersion, deps.now())) {
    const revoked = await markDeviceStateSpent(deps, {
      attemptId: args.attemptId,
      provider: args.provider,
      userId: args.userId,
      liveRow: fresh.row,
      now: deps.now(),
    });
    return revoked ? "spent_marked" : "replacement_live";
  }
  return "kept";
}

/**
 * Marks the row spent under the current owner's CAS nonce and rotates the
 * nonce, so the owner can neither release the row back to a pollable state nor
 * have its own release overwrite the marker.
 *
 * Returns false when the row carries no usable CAS nonce, i.e. when the
 * replacement's lease could not be revoked.
 */
async function markDeviceStateSpent(
  deps: LoginDeps,
  args: {
    attemptId: string;
    provider: OAuthProviderId;
    userId: string;
    liveRow: LiveDeviceStateRow;
    now: number;
  },
): Promise<boolean> {
  const currentCasVersion = typeof args.liveRow.code_verifier === "string" ? args.liveRow.code_verifier : null;
  if (!currentCasVersion) return false;
  const marked = await markDeviceStateTerminal(deps, {
    attemptId: args.attemptId,
    provider: args.provider,
    userId: args.userId,
    expectedCasVersion: currentCasVersion,
    attempt: parseStoredAttemptState(args.liveRow.return_to),
    now: args.now,
    terminalStatus: "spent",
  });
  // "marked" revoked the lease; "already_spent"/"gone" mean the row is terminal
  // anyway; "already_expired" means somebody marked it terminal first.
  return marked.kind !== "already_expired" || marked.recoveryUntilMs <= args.now;
}

/** Bounded rounds of ownership reconciliation before giving up on a save. */
const MAX_CREDENTIAL_PERSIST_ROUNDS = 2;

/**
 * Persists credentials the provider already issued for a leased device session.
 *
 * The device code is single-use: once the provider issued the tokens, the only
 * way to finish the sign-in is to store THOSE tokens. They must never be
 * dropped (upstream cannot issue them twice) and they must never be parked in
 * `oauth_states` - plaintext tokens belong in Vault only (ARCHITECTURE §37).
 *
 * The atomic RPC fences the consume on the row's CAS nonce AND on the row's
 * lease, so this walks the ownership states until the save lands:
 *  - we still own the row: refresh an expired lease (fenced CAS) and save;
 *  - a replacement owns the row WITHOUT an active lease (it released the row,
 *    or its lease expired): claim its nonce (fenced CAS) and save;
 *  - a replacement owns the row WITH an active lease: the RPC still accepts the
 *    current owner's nonce while that lease is live, so save under it. That
 *    replacement polls the same single-use device code, so it holds the very
 *    same tokens: no sign-in is lost either way.
 */
async function persistIssuedDeviceCredentials(
  deps: LoginDeps,
  args: {
    attemptId: string;
    provider: OAuthProviderId;
    userId: string;
    attempt: LeasedDeviceAttemptState;
    originalExpiresAtMs: number;
    ownCasVersion: string;
    credentials: OAuthCredentials;
    accountLabel: string | null;
    expiresAt: string;
  },
): Promise<DeviceCredentialPersist> {
  const { attemptId, provider, userId, attempt, originalExpiresAtMs } = args;
  let activeCasVersion = args.ownCasVersion;

  for (let round = 0; round < MAX_CREDENTIAL_PERSIST_ROUNDS; round++) {
    const live = await readLiveDeviceStateResult(deps, provider, attemptId, userId);
    if (live.kind === "error") {
      throw storageFailure("read the device login session", live.message);
    }
    if (live.kind === "missing") return { kind: "exhausted", activeCasVersion };
    const liveRow = live.row;
    const now = deps.now();
    if (!(new Date(String(liveRow.expires_at ?? "")).getTime() > now)) {
      return { kind: "exhausted", activeCasVersion };
    }
    const ownerCasVersion = typeof liveRow.code_verifier === "string" ? liveRow.code_verifier : null;
    if (!ownerCasVersion) return { kind: "exhausted", activeCasVersion };
    const leaseUntilMs = parseLeaseUntilMs(liveRow.return_to);
    const leaseIsLive = typeof leaseUntilMs === "number" && leaseUntilMs > now;

    if (ownerCasVersion !== activeCasVersion) {
      if (leaseIsLive) {
        // The replacement holds an active lease: save under its nonce so the
        // already-issued tokens are never dropped.
        const saved = await saveDeviceCredentials(deps, {
          attemptId,
          provider,
          userId,
          expectedCodeVerifier: ownerCasVersion,
          credentials: args.credentials,
          accountLabel: args.accountLabel,
          expiresAt: args.expiresAt,
          nowIso: new Date(now).toISOString(),
        });
        if (saved.kind === "saved") return { kind: "saved" };
        // The save ran under the replacement's nonce, so that is the nonce the
        // cleanup must use.
        if (saved.kind === "failed") {
          return { kind: "failed", message: saved.message, activeCasVersion: ownerCasVersion };
        }
        // Refused: the replacement moved on, so re-read and decide again.
        continue;
      }
      // Nobody holds the row: claim it with a fresh CAS nonce and lease.
      const claimedCasVersion = crypto.randomUUID();
      const claimed = await claimDeviceStateLease(deps, {
        attemptId,
        provider,
        userId,
        expectedCasVersion: ownerCasVersion,
        newCasVersion: claimedCasVersion,
        attempt,
        originalExpiresAtMs,
        now,
      });
      if (!claimed) continue;
      activeCasVersion = claimedCasVersion;
    } else if (!leaseIsLive) {
      // We own the row but our bounded lease expired: refresh it before saving.
      const refreshedCasVersion = crypto.randomUUID();
      const refreshed = await claimDeviceStateLease(deps, {
        attemptId,
        provider,
        userId,
        expectedCasVersion: activeCasVersion,
        newCasVersion: refreshedCasVersion,
        attempt,
        originalExpiresAtMs,
        now,
      });
      if (!refreshed) continue;
      activeCasVersion = refreshedCasVersion;
    }

    const saved = await saveDeviceCredentials(deps, {
      attemptId,
      provider,
      userId,
      expectedCodeVerifier: activeCasVersion,
      credentials: args.credentials,
      accountLabel: args.accountLabel,
      expiresAt: args.expiresAt,
      nowIso: new Date(deps.now()).toISOString(),
    });
    if (saved.kind === "saved") return { kind: "saved" };
    if (saved.kind === "failed") return { kind: "failed", message: saved.message, activeCasVersion };
    // Refused again: re-read and decide again (bounded by the round cap).
  }

  return { kind: "exhausted", activeCasVersion };
}

/** Cancels one (or all) pending platform device-login attempts for a specific admin. */
export async function cancelDeviceLogin(
  deps: Pick<LoginDeps, "admin">,
  provider: OAuthProviderId,
  userId: string,
  attemptId?: string,
): Promise<void> {
  let query = deps.admin
    .from("oauth_states")
    .delete()
    .eq("provider_code", provider)
    .eq("scope_kind", "platform")
    .eq("user_id", userId)
    .like("return_to", '%"kind":"device_code"%');
  if (attemptId) {
    query = query.eq("state", attemptId);
  }
  const { error } = await query;
  if (error) {
    throw new AiOAuthError("invalid_state", "could not cancel pending device login");
  }
}

/** Invalidates all pending platform OAuth attempts (device and PKCE) for a provider on disconnect. */
export async function cancelPendingProviderLogins(
  deps: Pick<LoginDeps, "admin">,
  provider: OAuthProviderId,
): Promise<void> {
  const { error } = await deps.admin
    .from("oauth_states")
    .delete()
    .eq("provider_code", provider)
    .eq("scope_kind", "platform");
  if (error) {
    throw new Error("Could not cancel pending login sessions");
  }
}

/**
 * Starts a server-held device-code or browser-approval session and stores its
 * private handles inside `oauth_states` so only an opaque attempt id reaches the browser.
 */
export async function startDeviceLogin(
  deps: LoginDeps,
  provider: OAuthProviderId,
  userId: string,
): Promise<{
  attemptId: string;
  verificationUri: string;
  userCode: string | null;
  intervalSec: number;
  expiresAt: string;
  expiresInSec: number;
}> {
  if (!isDeviceAuthProvider(provider)) {
    throw new AiOAuthError("oauth_unsupported_provider", `${provider} does not use device-code login`);
  }
  await deleteExpiredStateRows(deps);
  const started = await startDeviceAuthorization(provider, deps.fetch, deps.now());
  const attemptId = crypto.randomUUID();
  const casVersion = crypto.randomUUID();
  const { error } = await deps.admin.from("oauth_states").insert({
    state: attemptId,
    provider_code: provider,
    // Store an opaque non-secret CAS version here so polling never passes secret JSON in query filters.
    code_verifier: casVersion,
    redirect_uri: started.verificationUri,
    scope_kind: "platform",
    user_id: userId,
    return_to: JSON.stringify(started.attempt),
    expires_at: started.expiresAt,
  });
  if (error) {
    throw new AiOAuthError("device_start_failed", `could not persist device login state: ${error.message}`);
  }
  const expiresAtMs = new Date(started.expiresAt).getTime();
  const expiresInSec = Number.isFinite(expiresAtMs)
    ? Math.max(0, Math.floor((expiresAtMs - deps.now()) / 1000))
    : 0;
  return {
    attemptId,
    verificationUri: started.verificationUri,
    userCode: started.userCode,
    intervalSec: started.intervalSec,
    expiresAt: started.expiresAt,
    expiresInSec,
  };
}

async function releasePollLease(
  deps: LoginDeps,
  provider: OAuthProviderId,
  attemptId: string,
  userId: string,
  expectedCasVersion: string,
  nextAttempt: LeasedDeviceAttemptState,
  originalExpiresAt: string,
): Promise<boolean> {
  // The predecessor latch must survive the release: it is what tells a later
  // worker that another worker may still be storing issued credentials for this
  // single-use device code. It is recomputed BEFORE the lease is stripped.
  const { leaseUntilMs: _clearedLease, ...releasedAttempt } = {
    ...nextAttempt,
    hadExpiredLease: hasPredecessorLease(nextAttempt),
  };
  const { data, error } = await deps.admin
    .from("oauth_states")
    .update({
      return_to: JSON.stringify(releasedAttempt),
      code_verifier: crypto.randomUUID(),
      expires_at: originalExpiresAt,
    })
    .eq("state", attemptId)
    .eq("provider_code", provider)
    .eq("scope_kind", "platform")
    .eq("user_id", userId)
    .eq("code_verifier", expectedCasVersion)
    .select("state")
    .maybeSingle();
  return !error && Boolean(data);
}

async function deleteRowOrRethrowLiveLease(
  deps: LoginDeps,
  provider: OAuthProviderId,
  attemptId: string,
  userId: string,
  casVersion: string,
  originalExpiresAtMs: number,
  currentMs: number,
  allowReread: boolean,
): Promise<void> {
  const deleted = await deleteDeviceStateRow(deps, attemptId, userId, casVersion);
  if (!deleted && allowReread) {
    // Another poll may have acquired an active lease after our initial read; re-read before returning expired.
    const fresh = await deps.admin
      .from("oauth_states")
      .select("expires_at, return_to")
      .eq("state", attemptId)
      .eq("provider_code", provider)
      .eq("scope_kind", "platform")
      .eq("user_id", userId)
      .maybeSingle();
    if (!fresh.error && fresh.data) {
      const freshRow = fresh.data as { expires_at: string; return_to?: unknown };
      const freshExpiresMs = new Date(freshRow.expires_at).getTime();
      // A corrupted return_to reads as "no lease" and never blocks the expiry.
      const freshLeaseUntil = parseLeaseUntilMs(freshRow.return_to) ?? 0;
      if (
        (freshExpiresMs > originalExpiresAtMs && freshExpiresMs > currentMs) ||
        freshLeaseUntil > currentMs
      ) {
        throw new AiOAuthError("poll_too_fast", "Device poll already in progress.");
      }
    }
  }
}

async function expireOrRejectPastDeadline(
  deps: LoginDeps,
  provider: OAuthProviderId,
  attemptId: string,
  userId: string,
  casVersion: string,
  originalExpiresAtMs: number,
  rowExpiresAtMs: number,
  leaseUntilMs: number | undefined,
  currentMs: number,
  runCleanup: boolean,
): Promise<DevicePollStatusResult | null> {
  if (originalExpiresAtMs > currentMs) return null;
  // Preserve an active in-flight lease held by another poll until its bounded deadline elapses.
  const activeLeaseUntilMs = Math.max(
    rowExpiresAtMs > originalExpiresAtMs ? rowExpiresAtMs : 0,
    leaseUntilMs ?? 0,
  );
  if (activeLeaseUntilMs > currentMs) {
    throw new AiOAuthError("poll_too_fast", "Device poll already in progress.");
  }
  await deleteRowOrRethrowLiveLease(
    deps,
    provider,
    attemptId,
    userId,
    casVersion,
    originalExpiresAtMs,
    currentMs,
    rowExpiresAtMs > 0,
  );
  if (runCleanup) await deleteExpiredStateRows(deps);
  return { status: "expired", message: "Device login expired. Start sign-in again." };
}

/**
 * Performs one bounded upstream poll for an active device session, enforcing
 * the server interval and saving Vault credentials once approved.
 */
export async function pollDeviceLogin(
  deps: LoginDeps,
  provider: OAuthProviderId,
  attemptId: string,
  userId: string,
): Promise<DevicePollStatusResult> {
  if (!isDeviceAuthProvider(provider)) {
    throw new AiOAuthError("oauth_unsupported_provider", `${provider} does not use device-code login`);
  }
  const read = await deps.admin
    .from("oauth_states")
    .select("*")
    .eq("state", attemptId)
    .eq("provider_code", provider)
    .eq("scope_kind", "platform")
    .eq("user_id", userId)
    .maybeSingle();
  if (read.error) {
    throw new AiOAuthError("invalid_state", `could not read device login state: ${read.error.message}`);
  }
  if (!read.data) {
    throw new AiOAuthError("invalid_state", "device login session is unknown or already completed");
  }
  const row = read.data as { code_verifier: string; return_to: unknown; expires_at: string };
  const now = deps.now();
  const rowExpiresAtMs = new Date(row.expires_at).getTime();
  if (rowExpiresAtMs <= now) {
    await deleteRowOrRethrowLiveLease(
      deps,
      provider,
      attemptId,
      userId,
      row.code_verifier,
      rowExpiresAtMs,
      now,
      true,
    );
    await deleteExpiredStateRows(deps);
    return { status: "expired", message: "Device login expired. Start sign-in again." };
  }

  const attempt = parseStoredDeviceState(row.return_to, provider);
  if (attempt.terminalStatus === "spent") {
    // The device code is definitively spent and no credential can be recovered
    // from it: drop the row and never reach the provider again.
    await deleteDeviceStateRowStrict(deps, attemptId, userId, row.code_verifier);
    throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
  }
  if (attempt.terminalStatus === "expired") {
    // The provider already reported this device code as spent. While the bounded
    // recovery window is open another worker may still be storing the
    // credentials it received, so the login outcome is NOT final yet: stay
    // retryable and never call the provider again.
    const recoveryUntilMs = typeof attempt.leaseUntilMs === "number" ? attempt.leaseUntilMs : 0;
    if (recoveryUntilMs > now) {
      return { status: "pending", intervalSec: attempt.intervalSec };
    }
    // The recovery window closed without a successful save: the session is over.
    await deleteDeviceStateRowStrict(deps, attemptId, userId, row.code_verifier);
    return { status: "expired", message: "Device login expired. Start sign-in again." };
  }
  const originalExpiresAtMs = Number.isFinite(attempt.expiresAtMs)
    ? attempt.expiresAtMs
    : rowExpiresAtMs;
  const expiredAtRead = await expireOrRejectPastDeadline(
    deps,
    provider,
    attemptId,
    userId,
    row.code_verifier,
    originalExpiresAtMs,
    rowExpiresAtMs,
    attempt.leaseUntilMs,
    now,
    true,
  );
  if (expiredAtRead) return expiredAtRead;
  const originalExpiresAt = new Date(originalExpiresAtMs).toISOString();
  await deleteExpiredStateRows(deps);

  const leaseStartNow = deps.now();
  // Check post-cleanup expiration BEFORE cooldown so an expired session is never
  // masked behind HTTP 429 poll_too_fast.
  const expiredBeforeCas = await expireOrRejectPastDeadline(
    deps,
    provider,
    attemptId,
    userId,
    row.code_verifier,
    originalExpiresAtMs,
    rowExpiresAtMs,
    attempt.leaseUntilMs,
    leaseStartNow,
    false,
  );
  if (expiredBeforeCas) return expiredBeforeCas;
  const blockedUntilMs = Math.max(attempt.nextPollAt, attempt.leaseUntilMs ?? 0);
  if (leaseStartNow < blockedUntilMs) {
    throw new AiOAuthError("poll_too_fast", `Wait ${Math.ceil((blockedUntilMs - leaseStartNow) / 1000)}s before polling again.`);
  }

  // Acquire an in-flight lease covering the bounded upstream poll + margin with
  // compare-and-set on the non-secret `code_verifier` nonce so parallel polls
  // cannot overtake active upstream work and secrets stay out of query filters.
  // Persist `leaseUntilMs` separately from `nextPollAt` so ownership holds until
  // SQL credential save completes or fails, while `expiresAtMs` stays pinned to
  // the original authorization deadline.
  const nextCasVersion = crypto.randomUUID();
  const leaseDeadlineMs = Math.max(originalExpiresAtMs, leaseStartNow + POLL_LEASE_MS + 30_000);
  const leasedState: LeasedDeviceAttemptState = {
    ...attempt,
    expiresAtMs: originalExpiresAtMs,
    leaseUntilMs: leaseStartNow + POLL_LEASE_MS + 30_000,
    nextPollAt: leaseStartNow + Math.max(attempt.intervalSec * 1000, POLL_LEASE_MS),
  };
  const claimed = await claimDeviceStateLease(deps, {
    attemptId,
    provider,
    userId,
    expectedCasVersion: row.code_verifier,
    newCasVersion: nextCasVersion,
    attempt,
    originalExpiresAtMs,
    now: leaseStartNow,
  });
  if (!claimed) {
    throw new AiOAuthError("poll_too_fast", "Device poll already in progress.");
  }

  // Recheck BOTH the original authorization deadline AND remaining lease margin
  // after acquiring CAS so slow DB cleanup/CAS cannot launch an under-protected
  // upstream call that overlaps a later poll.
  const pollNow = deps.now();
  if (originalExpiresAtMs <= pollNow) {
    await deleteRowOrRethrowLiveLease(
      deps,
      provider,
      attemptId,
      userId,
      nextCasVersion,
      originalExpiresAtMs,
      pollNow,
      true,
    );
    await deleteExpiredStateRows(deps);
    return { status: "expired", message: "Device login expired. Start sign-in again." };
  }
  const minRequiredLeaseEnd = pollNow + POLL_WORK_TIMEOUT_MS;
  if (leasedState.nextPollAt < minRequiredLeaseEnd || leaseDeadlineMs < minRequiredLeaseEnd) {
    await releasePollLease(deps, provider, attemptId, userId, nextCasVersion, {
      ...attempt,
      expiresAtMs: originalExpiresAtMs,
      nextPollAt: pollNow + attempt.intervalSec * 1000,
    }, originalExpiresAt).catch(() => {});
    throw new AiOAuthError("poll_too_fast", "Device poll lease lacked sufficient margin; try again.");
  }

  let outcome: Awaited<ReturnType<typeof pollDeviceAuthorization>>;
  try {
    outcome = await pollDeviceAuthorization(
      attempt,
      deps.fetch,
      pollNow,
      AbortSignal.timeout(POLL_WORK_TIMEOUT_MS),
    );
  } catch (cause) {
    if (cause instanceof AiOAuthError && cause.code === "invalid_state") {
      await deleteDeviceStateRow(deps, attemptId, userId, nextCasVersion);
      throw cause;
    }
    await releasePollLease(deps, provider, attemptId, userId, nextCasVersion, {
      ...attempt,
      expiresAtMs: originalExpiresAtMs,
      hadExpiredLease: hasPredecessorLease(attempt),
      nextPollAt: deps.now() + attempt.intervalSec * 1000,
    }, originalExpiresAt).catch(() => {});
    throw cause;
  }

  if (outcome.status === "pending") {
    const afterUpstreamNow = deps.now();
    if (originalExpiresAtMs <= afterUpstreamNow) {
      await deleteRowOrRethrowLiveLease(
        deps,
        provider,
        attemptId,
        userId,
        nextCasVersion,
        originalExpiresAtMs,
        afterUpstreamNow,
        true,
      );
      return { status: "expired", message: "Device login expired. Start sign-in again." };
    }
    const stillActive = await releasePollLease(deps, provider, attemptId, userId, nextCasVersion, {
      ...attempt,
      expiresAtMs: originalExpiresAtMs,
      hadExpiredLease: hasPredecessorLease(attempt),
      nextPollAt: deps.now() + outcome.intervalSec * 1000,
    }, originalExpiresAt);
    if (!stillActive) {
      throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
    }
    return { status: "pending", intervalSec: outcome.intervalSec };
  }
  if (outcome.status === "slow_down") {
    const afterUpstreamNow = deps.now();
    if (originalExpiresAtMs <= afterUpstreamNow) {
      await deleteRowOrRethrowLiveLease(
        deps,
        provider,
        attemptId,
        userId,
        nextCasVersion,
        originalExpiresAtMs,
        afterUpstreamNow,
        true,
      );
      return { status: "expired", message: "Device login expired. Start sign-in again." };
    }
    const stillActive = await releasePollLease(deps, provider, attemptId, userId, nextCasVersion, {
      ...attempt,
      expiresAtMs: originalExpiresAtMs,
      hadExpiredLease: hasPredecessorLease(attempt),
      intervalSec: outcome.intervalSec,
      nextPollAt: deps.now() + outcome.intervalSec * 1000,
    }, originalExpiresAt);
    if (!stillActive) {
      throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
    }
    return { status: "slow_down", intervalSec: outcome.intervalSec };
  }
  if (outcome.status === "mint_failed") {
    await deleteDeviceStateRow(deps, attemptId, userId, nextCasVersion);
    throw new AiOAuthError("exchange_failed", outcome.message);
  }
  if (outcome.status === "expired") {
    if (!hasPredecessorLease(attempt)) {
      // No predecessor worker ever held this row's lease, so nobody can hold
      // credentials for it: the session is over and the row is destroyed.
      const deleted = await deleteDeviceStateRowStrict(deps, attemptId, userId, nextCasVersion);
      if (deleted === "deleted") {
        return { status: "expired", message: outcome.message };
      }
      // A concurrent worker rotated or deleted the row in between. Re-read
      // STRICTLY: a storage error is reported, a missing row is an ambiguous
      // completion, and a live row is marked terminal instead of left pollable.
      const live = await readLiveDeviceStateResult(deps, provider, attemptId, userId);
      if (live.kind === "error") {
        throw storageFailure("read the device login session", live.message);
      }
      if (live.kind === "missing") {
        throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
      }
      const currentCasVersion = typeof live.row.code_verifier === "string" ? live.row.code_verifier : null;
      if (currentCasVersion) {
        await markDeviceStateTerminal(deps, {
          attemptId,
          provider,
          userId,
          expectedCasVersion: currentCasVersion,
          attempt: parseStoredAttemptState(live.row.return_to),
          now: deps.now(),
          terminalStatus: "spent",
        });
      }
      throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
    }
    // A predecessor worker held this row, so it may still be storing the
    // credentials it received for this single-use device code. The row is marked
    // terminal (never polled upstream again) and keeps a bounded recovery window:
    // the login outcome is not final until that window closes.
    const marked = await markDeviceStateTerminal(deps, {
      attemptId,
      provider,
      userId,
      expectedCasVersion: nextCasVersion,
      attempt,
      now: deps.now(),
      terminalStatus: "expired",
    });
    if (marked.kind === "marked") {
      return { status: "pending", intervalSec: attempt.intervalSec };
    }
    if (marked.kind === "already_expired") {
      if (marked.recoveryUntilMs > deps.now()) {
        // Somebody else already opened the recovery window and it is still open.
        return { status: "pending", intervalSec: attempt.intervalSec };
      }
      // The recovery window elapsed without a successful save: drop the row.
      if (marked.currentCasVersion) {
        await deleteDeviceStateRowStrict(deps, attemptId, userId, marked.currentCasVersion);
      }
      return { status: "expired", message: outcome.message };
    }
    if (marked.kind === "already_spent") {
      // The device code is definitively gone: drop the row, never report pending.
      if (marked.currentCasVersion) {
        await deleteDeviceStateRowStrict(deps, attemptId, userId, marked.currentCasVersion);
      }
      throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
    }
    // "gone": another worker consumed the row (the credentials are stored) or the
    // admin cancelled it. Neither is an expiry - never report a false one.
    throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
  }
  if (outcome.status === "denied") {
    // An explicit denial: the provider issued no credentials for this session,
    // so nothing can be recovered and the session is destroyed.
    await deleteDeviceStateRow(deps, attemptId, userId, nextCasVersion);
    return { status: "denied", message: outcome.message };
  }

  // Atomically consume the leased device session and save credentials under the
  // per-provider advisory lock shared with delete_ai_oauth_connection. If the
  // RPC fails (e.g., Vault unavailable), Postgres rolls back the transaction so
  // deleteDeviceStateRow runs below to ensure the spent one-time session cannot
  // remain pollable.
  const saved = await saveDeviceCredentials(deps, {
    attemptId,
    provider,
    userId,
    expectedCodeVerifier: nextCasVersion,
    credentials: outcome.credentials,
    accountLabel: outcome.accountLabel,
    expiresAt: outcome.expiresAt,
    nowIso: new Date(deps.now()).toISOString(),
  });
  if (saved.kind === "failed") {
    // The save failed (e.g. Vault unavailable): the spent device code must not
    // stay pollable, and a replacement may already own the row.
    await cleanupTerminalDeviceSave(deps, {
      attemptId,
      provider,
      userId,
      activeCasVersion: nextCasVersion,
    });
    throw new AiOAuthError("exchange_failed", saved.message);
  }
  if (saved.kind === "refused") {
    // The provider already issued the tokens, so the device code is spent: the
    // credentials must be persisted now and never dropped (upstream cannot
    // issue them twice, and they must not be parked in oauth_states).
    const persisted = await persistIssuedDeviceCredentials(deps, {
      attemptId,
      provider,
      userId,
      attempt,
      originalExpiresAtMs,
      ownCasVersion: nextCasVersion,
      credentials: outcome.credentials,
      accountLabel: outcome.accountLabel,
      expiresAt: outcome.expiresAt,
    });
    if (persisted.kind === "saved") {
      return { status: "connected", accountLabel: outcome.accountLabel };
    }
    if (persisted.kind === "failed") {
      await cleanupTerminalDeviceSave(deps, {
        attemptId,
        provider,
        userId,
        activeCasVersion: persisted.activeCasVersion,
      });
      throw new AiOAuthError("exchange_failed", persisted.message);
    }
    // The save could not land. A spent single-use device code must not stay
    // pollable, so the row is dropped or marked spent. Only an ACTIVE lease
    // that was NOT revoked can still complete on its own, and only that one may
    // be reported as a retryable poll.
    const cleanup = await cleanupTerminalDeviceSave(deps, {
      attemptId,
      provider,
      userId,
      activeCasVersion: persisted.activeCasVersion,
    });
    if (cleanup === "replacement_live") {
      throw new AiOAuthError("poll_too_fast", "Device poll already in progress.");
    }
    throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
  }
  return { status: "connected", accountLabel: outcome.accountLabel };
}
