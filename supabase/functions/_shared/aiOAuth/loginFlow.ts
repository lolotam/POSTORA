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
  type OAuthScope,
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
  /** Defaults to platform scope so existing admin callers stay unchanged. */
  scope?: OAuthScope;
}

function resolveScope(deps: Pick<LoginDeps, "scope">): OAuthScope {
  return deps.scope ?? { kind: "platform" };
}

function assertScopeUser(deps: Pick<LoginDeps, "scope">, userId: string): OAuthScope {
  const scope = resolveScope(deps);
  if (scope.kind === "user" && userId !== scope.userId) {
    throw new AiOAuthError("invalid_state", "login state does not belong to this user");
  }
  return scope;
}

interface ScopedStateResult {
  data: unknown;
  error: { message: string } | null;
}

interface ScopedStateQuery extends PromiseLike<ScopedStateResult> {
  eq(column: string, value: unknown): ScopedStateQuery;
  is(column: string, value: null): ScopedStateQuery;
  gt(column: string, value: string): ScopedStateQuery;
  like(column: string, pattern: string): ScopedStateQuery;
  select(columns: string): ScopedStateQuery;
  maybeSingle(): PromiseLike<ScopedStateResult>;
}

interface ScopedStateTable {
  select(columns: string): ScopedStateQuery;
  update(patch: Record<string, unknown>): ScopedStateQuery;
  delete(): ScopedStateQuery;
  insert(values: Record<string, unknown>): PromiseLike<{ error: { message: string } | null }>;
}

/**
 * Single PostgREST boundary for `oauth_states` in this module. Always applies
 * `scope_kind` (and `user_id` from `deps.scope.userId` in user scope or from
 * `options.userId` in platform scope) so no query can cross scopes or users.
 */
function scopedStates(
  deps: Pick<LoginDeps, "admin" | "scope">,
  options: { userId?: string } = {},
) {
  const scope = resolveScope(deps);
  let effectiveUserId = options.userId;
  if (scope.kind === "user") {
    if (options.userId !== undefined && options.userId !== scope.userId) {
      throw new AiOAuthError("invalid_state", "login state does not belong to this user");
    }
    effectiveUserId = scope.userId;
  }
  // Supabase's PostgREST query generic blows up (TS2589) when wrapped through a
  // dynamic `select(columns: string)` helper, so narrow it to a typed query port.
  const table = deps.admin.from("oauth_states") as unknown as ScopedStateTable;
  const applyScope = (query: ScopedStateQuery): ScopedStateQuery => {
    let q = query.eq("scope_kind", scope.kind);
    if (effectiveUserId !== undefined) {
      q = q.eq("user_id", effectiveUserId);
    }
    return q;
  };
  return {
    select: (columns: string) => applyScope(table.select(columns)),
    update: (patch: Record<string, unknown>) => applyScope(table.update(patch)),
    delete: () => applyScope(table.delete()),
    insertPlatform: async (values: Record<string, unknown>): Promise<{ error: { message: string } | null }> => {
      if (scope.kind !== "platform") {
        throw new AiOAuthError("invalid_state", "user-scope login states must be created via begin_user_ai_oauth_state");
      }
      return await table.insert({
        ...values,
        scope_kind: "platform",
        ...(effectiveUserId !== undefined ? { user_id: effectiveUserId } : {}),
      });
    },
  };
}

const LOGIN_TTL_MS = 10 * 60 * 1000;
// Bounds the whole exchange, response body included. The authorization code is
// single use, so a timed-out exchange is reported, never retried.
const EXCHANGE_TIMEOUT_MS = 15_000;
// A claimed PKCE row must outlive the bounded exchange and the consume that follows it,
// or the global expiry cleanup (deleteExpiredStateRows) can delete it mid-exchange and
// turn a spent authorization code into invalid_state (issue #675).
const PKCE_CLAIM_TTL_MS = EXCHANGE_TIMEOUT_MS + 30_000;
// The lifetime a claimed row must still have when the token exchange STARTS.
// The claim's deadline is computed before the claim is sent to PostgREST, so a
// slow database can spend most of it in transit. The exchange is bounded at
// EXCHANGE_TIMEOUT_MS and the atomic save that follows it needs its own room,
// so a claim with less than this much left is extended before the exchange.
const PKCE_EXCHANGE_MARGIN_MS = EXCHANGE_TIMEOUT_MS + 5_000;
// Bounds one poll's upstream provider work; the in-flight CAS lease exceeds it
// by 10s so a second poll cannot overtake an active upstream request.
const POLL_WORK_TIMEOUT_MS = 40_000;
// The work lease must ALSO cover the atomic credential save that follows the
// upstream request. Without this margin the save can start after the lease
// already expired, and the SQL consume RPC then refuses the credentials the
// provider just issued.
const POLL_SAVE_MARGIN_MS = 5_000;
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
  const scope = assertScopeUser(deps, userId);
  await deleteExpiredStateRows(deps);
  const client: OAuthClient = OAUTH_CLIENTS[provider];
  const { verifier, challenge } = await generatePkce();
  const state = client.createState(verifier);
  const redirectUri = client.redirectUri(scope);
  const expiresAt = new Date(deps.now() + LOGIN_TTL_MS).toISOString();

  if (scope.kind === "user") {
    const { data, error } = await deps.admin.rpc("begin_user_ai_oauth_state", {
      p_user_id: scope.userId,
      p_oauth_provider: provider,
      p_state: state,
      p_code_verifier: verifier,
      p_redirect_uri: redirectUri,
      p_return_to: null,
      p_expires_at: expiresAt,
    });
    if (error) {
      throw new AiOAuthError("invalid_state", `could not persist the login state: ${error.message}`);
    }
    if (data !== true) {
      throw new AiOAuthError("too_many_pending", "too many pending sign-in attempts");
    }
  } else {
    const { error } = await scopedStates(deps, { userId }).insertPlatform({
      state,
      provider_code: provider,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      user_id: userId,
      expires_at: expiresAt,
    });
    if (error) {
      throw new AiOAuthError("invalid_state", `could not persist the login state: ${error.message}`);
    }
  }

  return { authorizeUrl: client.authorizeUrl(challenge, state, scope) };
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
  const scope = assertScopeUser(deps, userId);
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
  const claimed = await scopedStates(deps, { userId })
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
    .is("return_to", null)
    .gt("expires_at", new Date(deps.now()).toISOString())
    .select("*")
    .maybeSingle();
  if (claimed.error || !claimed.data) {
    throw new AiOAuthError("invalid_state", "login state is unknown, expired or already used");
  }
  const stored = claimed.data as { code_verifier: string; expires_at?: unknown };

  // The claim's deadline was computed BEFORE the update was sent to PostgREST.
  // A slow database can spend most of the TTL in transit or on a lock, and the
  // single-use authorization code would then be redeemed after the claimed row
  // expired: the cleanup deletes the row mid-exchange and the credentials the
  // provider just issued are lost. The remaining lifetime is therefore
  // re-checked AFTER the claim commits, and the still-owned claim is extended
  // before the exchange starts.
  const claimExpiresAtMs = new Date(String(stored.expires_at ?? "")).getTime();
  // An unparseable expiry is NOT "plenty of time left": NaN comparisons are
  // false, so the guard has to test for it explicitly.
  if (
    !Number.isFinite(claimExpiresAtMs) ||
    claimExpiresAtMs - deps.now() < PKCE_EXCHANGE_MARGIN_MS
  ) {
    const extended = await scopedStates(deps, { userId })
      .update({
        expires_at: new Date(deps.now() + PKCE_CLAIM_TTL_MS).toISOString(),
      })
      .eq("state", parsed.state)
      .eq("provider_code", provider)
      // The claim marker AND the nonce: only the worker that owns the claim may
      // extend it, so a cancelled or superseded login is never resurrected.
      .eq("return_to", PKCE_EXCHANGING_MARKER)
      .eq("code_verifier", stored.code_verifier)
      .select("expires_at")
      .maybeSingle();
    if (extended.error || !extended.data) {
      throw new AiOAuthError("invalid_state", "login state was cancelled or superseded");
    }
    // The extension itself can be slow: its own deadline was computed before
    // the update was sent, so the remaining lifetime is re-checked AFTER it
    // commits. A claim that cannot still cover the whole exchange is refused
    // BEFORE the single-use authorization code is redeemed.
    const extendedExpiresAtMs = new Date(
      String((extended.data as { expires_at?: unknown }).expires_at ?? ""),
    ).getTime();
    if (
      !Number.isFinite(extendedExpiresAtMs) ||
      extendedExpiresAtMs - deps.now() < PKCE_EXCHANGE_MARGIN_MS
    ) {
      throw new AiOAuthError("invalid_state", "login state was cancelled or superseded");
    }
  }

  let token: unknown;
  try {
    token = await exchangeCode(
      deps,
      client.exchangeRequest(parsed.code, parsed.state, stored.code_verifier, scope),
      [parsed.code, parsed.state, stored.code_verifier],
    );
  } catch (cause) {
    try {
      await scopedStates(deps, { userId })
        .delete()
        .eq("state", parsed.state)
        .eq("provider_code", provider)
        .eq("return_to", PKCE_EXCHANGING_MARKER);
    } catch {
      // Best-effort cleanup of the claimed state after an exchange failure.
    }
    throw cause;
  }

  // Every provider answers with its own token shape, so the client reads it.
  const { credentials, expiresAt, accountLabel } = client.credentialsFromToken(token, deps.now());

  // Atomically consume the claimed state row and save credentials under the
  // scope's advisory lock shared with disconnect so a concurrent disconnect
  // cannot lose the race between consume and Vault write.
  const commonArgs = {
    p_state: parsed.state,
    p_oauth_provider: provider,
    p_provider_code: OAUTH_PROVIDER_CODE[provider],
    p_expected_return_to: PKCE_EXCHANGING_MARKER,
    p_expected_code_verifier: null,
    p_credentials: credentials,
    p_account_label: accountLabel,
    p_expires_at: expiresAt,
    p_now: new Date(deps.now()).toISOString(),
  };
  const saved = scope.kind === "user"
    ? await deps.admin.rpc("consume_state_and_save_user_ai_oauth_credentials", {
      ...commonArgs,
      p_user_id: scope.userId,
    })
    : await deps.admin.rpc("consume_state_and_save_ai_oauth_credentials", {
      ...commonArgs,
      p_user: userId,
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

/** Bounded rounds of CAS reconciliation while settling a spent session row. */
const MAX_TERMINAL_CLEANUP_ROUNDS = 3;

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

/**
 * Classifies an already-terminal row.
 *
 * ONE classifier for every place that re-reads a row: a terminal row is never
 * overwritten with a fresh marker (that would reopen a spent session or extend
 * a recovery deadline). Returns null when the row is not terminal.
 */
function classifyTerminalStateRow(liveRow: LiveDeviceStateRow): TerminalMarkOutcome | null {
  const currentCasVersion = typeof liveRow.code_verifier === "string" ? liveRow.code_verifier : null;
  const terminalStatus = parseTerminalStatus(liveRow.return_to);
  if (terminalStatus === "spent") {
    return { kind: "already_spent", currentCasVersion };
  }
  if (terminalStatus === "expired") {
    return {
      kind: "already_expired",
      recoveryUntilMs: parseLeaseUntilMs(liveRow.return_to) ?? 0,
      // The row's OWN expiry, read from this very row: the caller's stale value
      // belongs to a predecessor and must never decide this row's deadlines.
      rowExpiresAtMs: new Date(String(liveRow.expires_at ?? "")).getTime(),
      currentCasVersion,
    };
  }
  return null;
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
    // Only the two known markers may pass: an unknown marker is a corrupted
    // payload and must never reach a destructive cleanup path.
    if (
      parsed.terminalStatus !== undefined &&
      parsed.terminalStatus !== "expired" &&
      parsed.terminalStatus !== "spent"
    ) {
      throw new AiOAuthError("invalid_state", "device login state is corrupted");
    }
    return parsed;
  } catch (err) {
    if (err instanceof AiOAuthError) throw err;
    throw new AiOAuthError("invalid_state", "device login state is corrupted");
  }
}

/**
 * The effective live-lease deadline of a row.
 *
 * The recovery floor must never be the SESSION expiry: a session can keep many
 * minutes while a work lease is only seconds long. The effective deadline is the
 * work lease, capped by the row's own expiry (the SQL consume RPC enforces
 * both). A row without a live lease has no floor at all.
 */
function effectiveLiveLeaseDeadlineMs(
  attempt: LeasedDeviceAttemptState | null,
  rowExpiresAtMs?: number,
): number {
  const leaseUntilMs = typeof attempt?.leaseUntilMs === "number" && Number.isFinite(attempt.leaseUntilMs)
    ? attempt.leaseUntilMs
    : 0;
  if (leaseUntilMs <= 0) return 0;
  if (typeof rowExpiresAtMs === "number" && Number.isFinite(rowExpiresAtMs)) {
    return Math.min(leaseUntilMs, rowExpiresAtMs);
  }
  return leaseUntilMs;
}

/**
 * True while a recovery window is still open.
 *
 * BOTH deadlines must hold: the recovery marker carries its own deadline, and
 * the row's own `expires_at` is enforced by the SQL consume RPC, so a row whose
 * `expires_at` elapsed can no longer store credentials even if its marker
 * window is still open.
 */
function isRecoveryWindowOpen(
  recoveryUntilMs: number,
  rowExpiresAtMs: number,
  nowMs: number,
): boolean {
  return recoveryUntilMs > nowMs && rowExpiresAtMs > nowMs;
}

/**
 * Best-effort sweep of expired session rows.
 *
 * `excludeState` keeps the caller's own row out of the sweep: the poll settles
 * its own session strictly, and a sweep that removed it would make the poll
 * report an expiry (or an invalid state) for a session it still owns.
 */
async function deleteExpiredStateRows(deps: LoginDeps, excludeState?: string): Promise<void> {
  try {
    await deps.admin.rpc("purge_expired_oauth_states", {
      p_now: new Date(deps.now()).toISOString(),
      ...(excludeState !== undefined ? { p_exclude_state: excludeState } : {}),
    });
  } catch {
    // Best-effort opportunistic cleanup; never block an active login.
  }
}

async function deleteDeviceStateRow(
  deps: Pick<LoginDeps, "admin" | "scope">,
  attemptId: string,
  userId: string,
  casVersion?: string,
): Promise<boolean> {
  let query = scopedStates(deps, { userId })
    .delete()
    .eq("state", attemptId);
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
  deps: Pick<LoginDeps, "admin" | "scope">,
  attemptId: string,
  userId: string,
  casVersion?: string,
): Promise<"deleted" | "missed"> {
  let query = scopedStates(deps, { userId })
    .delete()
    .eq("state", attemptId);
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
  deps: Pick<LoginDeps, "admin" | "scope">,
  provider: OAuthProviderId,
  attemptId: string,
  userId: string,
): Promise<LiveDeviceStateResult> {
  const liveCheck = await scopedStates(deps, { userId })
    .select("code_verifier, expires_at, return_to")
    .eq("state", attemptId)
    .eq("provider_code", provider)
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
  deps: Pick<LoginDeps, "admin" | "scope">,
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
  const scope = assertScopeUser(deps, args.userId);
  const commonArgs = {
    p_state: args.attemptId,
    p_oauth_provider: args.provider,
    p_provider_code: OAUTH_PROVIDER_CODE[args.provider],
    p_expected_return_to: null,
    p_expected_code_verifier: args.expectedCodeVerifier,
    p_credentials: args.credentials,
    p_account_label: args.accountLabel,
    p_expires_at: args.expiresAt,
    p_now: args.nowIso,
  };
  const saved = scope.kind === "user"
    ? await deps.admin.rpc("consume_state_and_save_user_ai_oauth_credentials", {
      ...commonArgs,
      p_user_id: scope.userId,
    })
    : await deps.admin.rpc("consume_state_and_save_ai_oauth_credentials", {
      ...commonArgs,
      p_user: args.userId,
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
 *
 * A storage error is reported apart from a CAS miss: a miss means "somebody
 * else owns it now", an error means "we do not know".
 */
type DeviceLeaseClaim =
  | { kind: "claimed" }
  | { kind: "missed" }
  | { kind: "error"; message: string };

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
): Promise<DeviceLeaseClaim> {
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
  const { data, error } = await scopedStates(deps, { userId: args.userId })
    .update({
      return_to: JSON.stringify(leasedState),
      code_verifier: args.newCasVersion,
      // Ensure an in-flight leased poll has a bounded completion deadline
      // enforced inside the SQL consume RPC.
      expires_at: new Date(deadlineMs).toISOString(),
    })
    .eq("state", args.attemptId)
    .eq("provider_code", args.provider)
    .eq("code_verifier", args.expectedCasVersion)
    .gt("expires_at", new Date(args.now).toISOString())
    .select("state")
    .maybeSingle();
  if (error) return { kind: "error", message: error.message };
  return data ? { kind: "claimed" } : { kind: "missed" };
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
  | {
      kind: "marked";
      recoveryUntilMs: number | null;
      rowExpiresAtMs: number;
      currentCasVersion: string | null;
    }
  | {
      kind: "already_expired";
      recoveryUntilMs: number;
      rowExpiresAtMs: number;
      currentCasVersion: string | null;
    }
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
    rowExpiresAtMs?: number;
    now: number;
    terminalStatus: "expired" | "spent";
  },
): Promise<TerminalMarkOutcome> {
  let expectedCasVersion = args.expectedCasVersion;
  // The stored state and the recovery deadline are re-derived on every round:
  // a write that stalls must never overwrite a live successor with a stale
  // attempt or an already elapsed recovery window. The floor starts from the
  // successor the caller already knows about.
  let currentAttempt = args.attempt;
  let minRecoveryUntilMs = effectiveLiveLeaseDeadlineMs(args.attempt, args.rowExpiresAtMs);

  for (let round = 0; round < MAX_TERMINAL_MARK_ROUNDS; round++) {
    const roundNow = deps.now();
    const recoveryUntilMs = Math.max(roundNow + DEVICE_CREDENTIAL_RECOVERY_MS, minRecoveryUntilMs);
    const base = currentAttempt ?? {
      kind: "device_code" as const,
      provider: args.provider as DeviceAuthProviderId,
      intervalSec: 5,
      nextPollAt: roundNow,
      expiresAtMs: roundNow,
      verificationUri: "",
      userCode: null,
    };
    const terminalState: LeasedDeviceAttemptState = {
      ...base,
      // "expired" keeps a bounded recovery window (the worker that received the
      // credentials may still store them); "spent" is final, so no lease is left.
      leaseUntilMs: args.terminalStatus === "expired" ? recoveryUntilMs : undefined,
      nextPollAt: args.terminalStatus === "expired" ? recoveryUntilMs : roundNow,
      terminalStatus: args.terminalStatus,
    };
    // The nonce this write installs: the caller needs it to settle the row.
    const nextCasVersion = crypto.randomUUID();
    const patch: Record<string, unknown> = {
      return_to: JSON.stringify(terminalState),
      // Rotate the nonce: the worker that reports the outcome gives the row up,
      // so only a fenced claim can take it over again.
      code_verifier: nextCasVersion,
    };
    if (args.terminalStatus === "expired") {
      // The recovery window also bounds the row's own lifetime: past it the row
      // is expired and the global cleanup removes it.
      patch.expires_at = new Date(recoveryUntilMs).toISOString();
    }
    const { data, error } = await scopedStates(deps, { userId: args.userId })
      .update(patch)
      .eq("state", args.attemptId)
      .eq("provider_code", args.provider)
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
        // The write set the row's expiry to the recovery deadline; a "spent"
        // marker keeps the row's own expiry, which is irrelevant (no recovery).
        rowExpiresAtMs: args.terminalStatus === "expired" ? recoveryUntilMs : 0,
        currentCasVersion: nextCasVersion,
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
    // The stored payload is validated before its marker is inspected: an
    // inconsistent row is never acted upon.
    const liveAttempt = parseStoredDeviceState(liveRow.return_to, args.provider);
    // The successor's own LIVE LEASE is the floor for the marker we write: a
    // live successor lease must never be replaced by a shorter or elapsed
    // window, and the session expiry is never promoted into a lease floor.
    const liveRowExpiresMs = new Date(String(liveRow.expires_at ?? "")).getTime();
    minRecoveryUntilMs = effectiveLiveLeaseDeadlineMs(
      liveAttempt,
      Number.isFinite(liveRowExpiresMs) ? liveRowExpiresMs : undefined,
    );
    currentAttempt = liveAttempt;
    const currentCasVersion = typeof liveRow.code_verifier === "string" ? liveRow.code_verifier : null;
    const classified = classifyTerminalStateRow(liveRow);
    if (classified) {
      if (args.terminalStatus === "spent" && classified.kind === "already_expired") {
        // "spent" supersedes "expired": the recovery marker is not a live poll,
        // so the session is final. Retry the write against the current nonce and
        // promote the marker.
        if (!currentCasVersion) return { kind: "gone" };
        expectedCasVersion = currentCasVersion;
        continue;
      }
      return classified;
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
 * ONE bounded CAS reconciliation loop settles the row:
 *  - the row is deleted under the nonce we know;
 *  - a storage error is reported, a missing row is terminal;
 *  - a row already marked terminal is settled as it is;
 *  - a row another worker holds under an ACTIVE lease is MARKED SPENT (the
 *    device code is gone, so a later release of that lease must not make it
 *    pollable again);
 *  - otherwise the delete is retried under the row's CURRENT nonce, which also
 *    covers a row that was claimed and released in between.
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
  let targetCasVersion = args.activeCasVersion;

  for (let round = 0; round < MAX_TERMINAL_CLEANUP_ROUNDS; round++) {
    const deleted = await deleteDeviceStateRowStrict(
      deps,
      args.attemptId,
      args.userId,
      targetCasVersion,
    );
    if (deleted === "deleted") return "deleted";

    const live = await readLiveDeviceStateResult(deps, args.provider, args.attemptId, args.userId);
    if (live.kind === "error") {
      throw storageFailure("read the device login session", live.message);
    }
    if (live.kind === "missing") return "deleted";
    const liveRow = live.row;
    // The stored payload is validated before its marker or lease is inspected:
    // an inconsistent row is never acted upon.
    const liveAttempt = parseStoredDeviceState(liveRow.return_to, args.provider);
    const currentCasVersion = typeof liveRow.code_verifier === "string" ? liveRow.code_verifier : null;
    if (!currentCasVersion) return "kept";

    const liveTerminalStatus = liveAttempt.terminalStatus;
    if (liveTerminalStatus === "spent") return "spent_marked";
    if (liveTerminalStatus === "expired") {
      // A recovery marker is NOT a live poll: the worker that wrote it already
      // exited and rotated its nonce. Promote it to "spent" so the session can
      // never be polled again.
      const promoted = await markDeviceStateSpent(deps, {
        attemptId: args.attemptId,
        provider: args.provider,
        userId: args.userId,
        liveRow,
        now: deps.now(),
      });
      if (promoted) return "spent_marked";
      await deleteDeviceStateRowStrict(deps, args.attemptId, args.userId, currentCasVersion);
      return "deleted";
    }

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

    // Nobody holds the row: retry the delete under its current nonce.
    targetCasVersion = currentCasVersion;
  }

  throw storageFailure(
    "settle the spent device login session",
    "the row kept changing ownership",
  );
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
    attempt: parseStoredDeviceState(args.liveRow.return_to, args.provider),
    rowExpiresAtMs: new Date(String(args.liveRow.expires_at ?? "")).getTime(),
    now: args.now,
    terminalStatus: "spent",
  });
  // "marked" revoked the lease; "already_spent"/"gone" mean the row is terminal
  // anyway. An open recovery marker ("already_expired") is only revocable once
  // its recovery window has elapsed.
  if (marked.kind === "already_expired") {
    return !isRecoveryWindowOpen(marked.recoveryUntilMs, marked.rowExpiresAtMs, args.now);
  }
  return true;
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
      // A read failure must not skip the spent-session cleanup: report it as a
      // failure so the caller settles the session before throwing.
      return {
        kind: "failed",
        message: storageFailure("read the device login session", live.message).message,
        activeCasVersion,
      };
    }
    if (live.kind === "missing") return { kind: "exhausted", activeCasVersion };
    const liveRow = live.row;
    // The stored payload is validated before its marker or lease is inspected.
    const liveAttempt = parseStoredDeviceState(liveRow.return_to, args.provider);
    const now = deps.now();
    if (!(new Date(String(liveRow.expires_at ?? "")).getTime() > now)) {
      return { kind: "exhausted", activeCasVersion };
    }
    const ownerCasVersion = typeof liveRow.code_verifier === "string" ? liveRow.code_verifier : null;
    if (!ownerCasVersion) return { kind: "exhausted", activeCasVersion };

    // A SPENT session is final: never reclaim it and never store credentials
    // after a terminal result was reported. A recovery marker ("expired") is
    // different: it was opened exactly so this worker could store its tokens.
    if (liveAttempt.terminalStatus === "spent") {
      return { kind: "exhausted", activeCasVersion: ownerCasVersion };
    }
    const leaseUntilMs = liveAttempt.leaseUntilMs;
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
      if (claimed.kind === "error") {
        return {
          kind: "failed",
          message: storageFailure("claim the device login session", claimed.message).message,
          activeCasVersion,
        };
      }
      if (claimed.kind === "missed") continue;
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
      if (refreshed.kind === "error") {
        return {
          kind: "failed",
          message: storageFailure("claim the device login session", refreshed.message).message,
          activeCasVersion,
        };
      }
      if (refreshed.kind === "missed") continue;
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

/**
 * Settles a session whose recovery window elapsed.
 *
 * The spent row is dropped and the expiry reported - but ONLY when the row was
 * really ours to drop. A missed delete means somebody else took the row in
 * between (a credential save consumed it, or another poll rotated it), so the
 * outcome is reconciled instead of reporting a false expiry.
 *
 * Shared by BOTH elapsed-recovery paths (the initial terminal read and the
 * expiry reconciliation), so they can never disagree.
 */
/** What a re-read row means for an elapsed recovery window. */
type ElapsedRecoveryInspection =
  | { kind: "open_recovery" }
  | {
      kind: "retry";
      casVersion: string | null;
      liveAttempt: LeasedDeviceAttemptState;
      liveRow: LiveDeviceStateRow;
      rowExpiresAtMs: number;
    };

/**
 * Inspects the session row after a delete miss and decides what it means.
 *
 * ONE inspector for the reconciliation loop and for the final reconciliation,
 * so the two can never disagree:
 *  - a storage error is reported;
 *  - a missing row is an ambiguous completion (another worker consumed it, or
 *    the admin cancelled it) - terminal, never an expiry;
 *  - a spent marker is dropped and the session is terminal;
 *  - an open recovery window keeps the outcome retryable;
 *  - anything else must be reconciled further.
 */
async function inspectElapsedRecoveryRow(
  deps: LoginDeps,
  args: {
    attemptId: string;
    provider: OAuthProviderId;
    userId: string;
  },
): Promise<ElapsedRecoveryInspection> {
  const live = await readLiveDeviceStateResult(deps, args.provider, args.attemptId, args.userId);
  if (live.kind === "error") {
    throw storageFailure("read the device login session", live.message);
  }
  if (live.kind === "missing") {
    throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
  }
  const liveRow = live.row;
  // The stored payload is validated before its marker or lease is inspected.
  const liveAttempt = parseStoredDeviceState(liveRow.return_to, args.provider);
  const currentCasVersion = typeof liveRow.code_verifier === "string" ? liveRow.code_verifier : null;
  const rowExpiresAtMs = new Date(String(liveRow.expires_at ?? "")).getTime();
  const classified = classifyTerminalStateRow(liveRow);
  // The clock is sampled AFTER the re-read: a deadline that elapsed during the
  // delete and the read must not be reported as open.
  const freshNow = deps.now();

  if (classified?.kind === "already_spent") {
    // The device code is definitively gone: drop the row, never report pending.
    if (currentCasVersion) {
      await deleteDeviceStateRowStrict(deps, args.attemptId, args.userId, currentCasVersion);
    }
    throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
  }
  if (
    classified?.kind === "already_expired" &&
    isRecoveryWindowOpen(classified.recoveryUntilMs, rowExpiresAtMs, freshNow)
  ) {
    return { kind: "open_recovery" };
  }
  return { kind: "retry", casVersion: currentCasVersion, liveAttempt, liveRow, rowExpiresAtMs };
}

async function settleElapsedRecoveryExpiry(
  deps: LoginDeps,
  args: {
    attemptId: string;
    provider: OAuthProviderId;
    userId: string;
    casVersion: string | null;
    intervalSec: number;
    outcomeMessage: string;
  },
): Promise<DevicePollStatusResult> {
  let targetCasVersion = args.casVersion;

  for (let round = 0; round < MAX_TERMINAL_MARK_ROUNDS; round++) {
    if (targetCasVersion) {
      const deleted = await deleteDeviceStateRowStrict(
        deps,
        args.attemptId,
        args.userId,
        targetCasVersion,
      );
      if (deleted === "deleted") {
        return { status: "expired", message: args.outcomeMessage };
      }
    }

    // The delete missed: inspect the row strictly.
    const inspected = await inspectElapsedRecoveryRow(deps, {
      attemptId: args.attemptId,
      provider: args.provider,
      userId: args.userId,
    });
    if (inspected.kind === "open_recovery") {
      // The recovery window is open again: the outcome is not final yet.
      return { status: "pending", intervalSec: args.intervalSec };
    }
    if (!inspected.casVersion) {
      throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
    }
    if (inspected.liveAttempt.terminalStatus) {
      // Terminal but elapsed: retry the delete under the current nonce (bounded).
      targetCasVersion = inspected.casVersion;
      continue;
    }
    // Not terminal: another worker owns a live row. Its state is not overwritten;
    // the bounded recovery is opened for it so it can still store its tokens.
    const marked = await markDeviceStateTerminal(deps, {
      attemptId: args.attemptId,
      provider: args.provider,
      userId: args.userId,
      expectedCasVersion: inspected.casVersion,
      attempt: inspected.liveAttempt,
      rowExpiresAtMs: inspected.rowExpiresAtMs,
      now: deps.now(),
      terminalStatus: "expired",
    });
    if (marked.kind === "already_spent") {
      if (marked.currentCasVersion) {
        await deleteDeviceStateRowStrict(deps, args.attemptId, args.userId, marked.currentCasVersion);
      }
      throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
    }
    if (marked.kind === "gone") {
      throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
    }
    // The marked outcome carries the ROW's OWN deadlines: a predecessor's stale
    // expiry must never decide this row's recovery window.
    if (!isRecoveryWindowOpen(marked.recoveryUntilMs ?? 0, marked.rowExpiresAtMs, deps.now())) {
      if (marked.currentCasVersion) {
        // The marker we just installed is already elapsed: drop the row under
        // the nonce we installed instead of burning another round.
        const settled = await deleteDeviceStateRowStrict(
          deps,
          args.attemptId,
          args.userId,
          marked.currentCasVersion,
        );
        if (settled === "deleted") {
          return { status: "expired", message: args.outcomeMessage };
        }
        // The nonce is dead: the next round re-reads the row instead of
        // deleting the same dead nonce again.
        targetCasVersion = null;
        continue;
      }
      // Elapsed again: retry the delete under its nonce (bounded).
      targetCasVersion = marked.currentCasVersion;
      continue;
    }
    // The recovery window is open: the outcome is not final yet.
    return { status: "pending", intervalSec: args.intervalSec };
  }

  // The bounded budget is spent: reconcile the row ONE last time, so the outcome
  // is never a bare storage failure (a consumed row is terminal, a live
  // successor is still retryable).
  const inspected = await inspectElapsedRecoveryRow(deps, {
    attemptId: args.attemptId,
    provider: args.provider,
    userId: args.userId,
  });
  if (inspected.kind === "open_recovery") {
    return { status: "pending", intervalSec: args.intervalSec };
  }
  throw storageFailure(
    "settle the elapsed device login session",
    "the row kept changing ownership",
  );
}

/**
 * Applies the outcome of marking a device session expired.
 *
 * Both expiry branches (with and without a predecessor lease) share this, so
 * the login outcome can never differ between them:
 *  - "marked" / an open recovery window -> retryable "pending" (the outcome is
 *    NOT final: a worker may still store credentials it already received);
 *  - an elapsed recovery window -> the spent row is settled and the expiry is
 *    reported;
 *  - "already_spent" -> the row is dropped and the session is terminal;
 *  - "gone" -> an ambiguous completion (another worker consumed the row, or the
 *    admin cancelled it): terminal, and never reported as an expiry.
 */
async function applyExpiredRecoveryOutcome(
  deps: LoginDeps,
  args: {
    attemptId: string;
    provider: OAuthProviderId;
    userId: string;
    attempt: LeasedDeviceAttemptState;
    outcomeMessage: string;
    marked: TerminalMarkOutcome;
  },
): Promise<DevicePollStatusResult> {
  if (args.marked.kind === "marked" || args.marked.kind === "already_expired") {
    // The outcome carries the ROW's OWN deadlines, and the clock is sampled
    // here: a deadline that elapsed during the write is not an open recovery.
    if (isRecoveryWindowOpen(args.marked.recoveryUntilMs ?? 0, args.marked.rowExpiresAtMs, deps.now())) {
      // The recovery window is open: the outcome is not final yet.
      return { status: "pending", intervalSec: args.attempt.intervalSec };
    }
    // The recovery window elapsed without a successful save: settle it strictly.
    return settleElapsedRecoveryExpiry(deps, {
      attemptId: args.attemptId,
      provider: args.provider,
      userId: args.userId,
      casVersion: args.marked.currentCasVersion,
      intervalSec: args.attempt.intervalSec,
      outcomeMessage: args.outcomeMessage,
    });
  }
  if (args.marked.kind === "already_spent") {
    // The device code is definitively gone: drop the row, never report pending.
    if (args.marked.currentCasVersion) {
      await deleteDeviceStateRowStrict(deps, args.attemptId, args.userId, args.marked.currentCasVersion);
    }
    throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
  }
  // "gone": another worker consumed the row (the credentials are stored) or the
  // admin cancelled it. Neither is an expiry - never report a false one.
  throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
}

/** Cancels one (or all) pending device-login attempts for the caller's scope and user. */
export async function cancelDeviceLogin(
  deps: Pick<LoginDeps, "admin" | "scope">,
  provider: OAuthProviderId,
  userId: string,
  attemptId?: string,
): Promise<void> {
  assertScopeUser(deps, userId);
  let query = scopedStates(deps, { userId })
    .delete()
    .eq("provider_code", provider)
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
  deps: Pick<LoginDeps, "admin" | "scope">,
  provider: OAuthProviderId,
): Promise<void> {
  if (resolveScope(deps).kind === "user") {
    throw new AiOAuthError("invalid_state", "cancelPendingProviderLogins is platform-only");
  }
  const { error } = await scopedStates(deps)
    .delete()
    .eq("provider_code", provider);
  if (error) {
    throw new Error("Could not cancel pending login sessions");
  }
}

/**
 * Starts a server-held device-code or browser-approval session and stores its
 * private handles inside the state table so only an opaque attempt id reaches the browser.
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
  const scope = assertScopeUser(deps, userId);
  await deleteExpiredStateRows(deps);
  const started = await startDeviceAuthorization(provider, deps.fetch, deps.now());
  const attemptId = crypto.randomUUID();
  const casVersion = crypto.randomUUID();

  if (scope.kind === "user") {
    const { data, error } = await deps.admin.rpc("begin_user_ai_oauth_state", {
      p_user_id: scope.userId,
      p_oauth_provider: provider,
      p_state: attemptId,
      p_code_verifier: casVersion,
      p_redirect_uri: started.verificationUri,
      p_return_to: JSON.stringify(started.attempt),
      p_expires_at: started.expiresAt,
    });
    if (error) {
      throw new AiOAuthError("device_start_failed", `could not persist device login state: ${error.message}`);
    }
    if (data !== true) {
      throw new AiOAuthError("too_many_pending", "too many pending sign-in attempts");
    }
  } else {
    const { error } = await scopedStates(deps, { userId }).insertPlatform({
      state: attemptId,
      provider_code: provider,
      // Store an opaque non-secret CAS version here so polling never passes secret JSON in query filters.
      code_verifier: casVersion,
      redirect_uri: started.verificationUri,
      user_id: userId,
      return_to: JSON.stringify(started.attempt),
      expires_at: started.expiresAt,
    });
    if (error) {
      throw new AiOAuthError("device_start_failed", `could not persist device login state: ${error.message}`);
    }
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
  const { data, error } = await scopedStates(deps, { userId })
    .update({
      return_to: JSON.stringify(releasedAttempt),
      code_verifier: crypto.randomUUID(),
      expires_at: originalExpiresAt,
    })
    .eq("state", attemptId)
    .eq("provider_code", provider)
    .eq("code_verifier", expectedCasVersion)
    .select("state")
    .maybeSingle();
  return !error && Boolean(data);
}

/**
 * Settles an expired device session and reports the outcome.
 *
 * The delete is strict: a storage error is reported and a miss means the row is
 * not ours any more. A miss is reconciled by re-reading the row strictly:
 *  - a missing row is an ambiguous completion (a credential save consumed it,
 *    or the admin cancelled it) - terminal, never an expiry;
 *  - a terminal marker is handled FIRST: a recovery marker carries a lease
 *    deadline, so it would otherwise look like a live poll, and a spent marker
 *    must never be reported as an expiry;
 *  - a row another poll holds under an active lease may still complete, so it
 *    is left alone (poll_too_fast);
 *  - an expired unleased row is dropped strictly, so no pollable expired row is
 *    left behind.
 */
async function deleteRowOrRethrowLiveLease(
  deps: LoginDeps,
  provider: OAuthProviderId,
  attemptId: string,
  userId: string,
  casVersion: string,
  originalExpiresAtMs: number,
  runCleanup: boolean,
): Promise<DevicePollStatusResult> {
  const expired: DevicePollStatusResult = {
    status: "expired",
    message: "Device login expired. Start sign-in again.",
  };
  const deleted = await deleteDeviceStateRowStrict(deps, attemptId, userId, casVersion);
  if (deleted === "deleted") {
    if (runCleanup) await deleteExpiredStateRows(deps, attemptId);
    return expired;
  }

  // The delete missed: re-read strictly. A storage error is reported, and a
  // missing row is an ambiguous completion - never a false expiry.
  const live = await readLiveDeviceStateResult(deps, provider, attemptId, userId);
  if (live.kind === "error") {
    throw storageFailure("read the device login session", live.message);
  }
  if (live.kind === "missing") {
    throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
  }
  const liveRow = live.row;
  // The stored payload is validated before its marker or lease is inspected: an
  // inconsistent row is never acted upon.
  const liveAttempt = parseStoredDeviceState(liveRow.return_to, provider);
  const currentCasVersion = typeof liveRow.code_verifier === "string" ? liveRow.code_verifier : null;
  // The clock is sampled AFTER the re-read: the delete and the read take time,
  // and a deadline that elapsed in between must not be reported as open.
  const freshNow = deps.now();
  const freshExpiresMs = new Date(String(liveRow.expires_at ?? "")).getTime();

  // Terminal markers are handled BEFORE the active-lease check: a recovery
  // marker carries a lease deadline and would otherwise look like a live poll.
  if (liveAttempt.terminalStatus === "spent") {
    if (currentCasVersion) {
      await deleteDeviceStateRowStrict(deps, attemptId, userId, currentCasVersion);
    }
    throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
  }
  if (liveAttempt.terminalStatus === "expired") {
    const recoveryUntilMs = typeof liveAttempt.leaseUntilMs === "number" ? liveAttempt.leaseUntilMs : 0;
    const intervalSec = Number.isFinite(liveAttempt.intervalSec) && liveAttempt.intervalSec > 0
      ? liveAttempt.intervalSec
      : 5;
    if (isRecoveryWindowOpen(recoveryUntilMs, freshExpiresMs, freshNow)) {
      // The recovery window is open: the outcome is not final yet.
      return { status: "pending", intervalSec };
    }
    // The recovery window elapsed: settle it through the shared handling.
    return settleElapsedRecoveryExpiry(deps, {
      attemptId,
      provider,
      userId,
      casVersion: currentCasVersion,
      intervalSec,
      outcomeMessage: expired.message,
    });
  }

  // Non-terminal: another poll may hold an active lease on this row.
  const freshLeaseUntil = liveAttempt.leaseUntilMs ?? 0;
  if (
    (freshExpiresMs > originalExpiresAtMs && freshExpiresMs > freshNow) ||
    freshLeaseUntil > freshNow
  ) {
    // Another poll holds an active lease on this row: it may still complete.
    throw new AiOAuthError("poll_too_fast", "Device poll already in progress.");
  }

  // An expired unleased row: drop it so no pollable expired row is left behind.
  if (currentCasVersion) {
    const removed = await deleteDeviceStateRowStrict(deps, attemptId, userId, currentCasVersion);
    if (removed === "deleted") {
      if (runCleanup) await deleteExpiredStateRows(deps, attemptId);
      return expired;
    }
  }
  throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
}

/**
 * The deadline reached while a predecessor may still hold credentials.
 *
 * The original authorization window closed, so no NEW upstream work may start.
 * It must NOT discard the state though: a worker that already redeemed the
 * single-use device code needs the row to store the credentials it received
 * (both the atomic save and the recovery read look the row up). The row is
 * therefore marked terminal with a bounded recovery window instead of being
 * deleted, and the outcome stays retryable until that window closes.
 */
async function expireWithPredecessorRecovery(
  deps: LoginDeps,
  args: {
    attemptId: string;
    provider: OAuthProviderId;
    userId: string;
    casVersion: string;
    attempt: LeasedDeviceAttemptState;
    rowExpiresAtMs: number;
    outcomeMessage: string;
  },
): Promise<DevicePollStatusResult> {
  const marked = await markDeviceStateTerminal(deps, {
    attemptId: args.attemptId,
    provider: args.provider,
    userId: args.userId,
    expectedCasVersion: args.casVersion,
    attempt: args.attempt,
    rowExpiresAtMs: args.rowExpiresAtMs,
    now: deps.now(),
    terminalStatus: "expired",
  });
  return applyExpiredRecoveryOutcome(deps, {
    attemptId: args.attemptId,
    provider: args.provider,
    userId: args.userId,
    attempt: args.attempt,
    outcomeMessage: args.outcomeMessage,
    marked,
  });
}

async function expireOrRejectPastDeadline(
  deps: LoginDeps,
  args: {
    provider: OAuthProviderId;
    attemptId: string;
    userId: string;
    casVersion: string;
    attempt: LeasedDeviceAttemptState;
    originalExpiresAtMs: number;
    rowExpiresAtMs: number;
    currentMs: number;
    runCleanup: boolean;
  },
): Promise<DevicePollStatusResult | null> {
  if (args.originalExpiresAtMs > args.currentMs) return null;
  // Preserve an active in-flight lease held by another poll until its bounded deadline elapses.
  const activeLeaseUntilMs = Math.max(
    args.rowExpiresAtMs > args.originalExpiresAtMs ? args.rowExpiresAtMs : 0,
    args.attempt.leaseUntilMs ?? 0,
  );
  if (activeLeaseUntilMs > args.currentMs) {
    throw new AiOAuthError("poll_too_fast", "Device poll already in progress.");
  }
  // A latched predecessor lease means another worker may still be storing the
  // credentials it already received for this single-use device code: the row
  // must survive the deadline, so it enters the bounded recovery window
  // instead of being destroyed.
  if (hasPredecessorLease(args.attempt)) {
    return await expireWithPredecessorRecovery(deps, {
      attemptId: args.attemptId,
      provider: args.provider,
      userId: args.userId,
      casVersion: args.casVersion,
      attempt: args.attempt,
      rowExpiresAtMs: args.rowExpiresAtMs,
      outcomeMessage: "Device login expired. Start sign-in again.",
    });
  }
  return await deleteRowOrRethrowLiveLease(
    deps,
    args.provider,
    args.attemptId,
    args.userId,
    args.casVersion,
    args.originalExpiresAtMs,
    args.runCleanup,
  );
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
  assertScopeUser(deps, userId);
  const read = await scopedStates(deps, { userId })
    .select("*")
    .eq("state", attemptId)
    .eq("provider_code", provider)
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

  // The stored device state is validated BEFORE anything is done with the row: an
  // inconsistent payload must never delete a session or open a recovery window.
  // The terminal marker is also inspected BEFORE the generic row expiry, because a
  // recovery row's expires_at IS its recovery deadline - the expiry branch would
  // otherwise report a false expiry instead of settling the session (a credential
  // save may have consumed the row in between).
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
    const intervalSec = Number.isFinite(attempt.intervalSec) && attempt.intervalSec > 0
      ? attempt.intervalSec
      : 5;
    if (isRecoveryWindowOpen(recoveryUntilMs, rowExpiresAtMs, now)) {
      return { status: "pending", intervalSec };
    }
    // The recovery window closed without a successful save: settle it strictly.
    return settleElapsedRecoveryExpiry(deps, {
      attemptId,
      provider,
      userId,
      casVersion: row.code_verifier,
      intervalSec,
      outcomeMessage: "Device login expired. Start sign-in again.",
    });
  }

  if (rowExpiresAtMs <= now) {
    return await deleteRowOrRethrowLiveLease(
      deps,
      provider,
      attemptId,
      userId,
      row.code_verifier,
      rowExpiresAtMs,
      true,
    );
  }

  const originalExpiresAtMs = Number.isFinite(attempt.expiresAtMs)
    ? attempt.expiresAtMs
    : rowExpiresAtMs;
  const expiredAtRead = await expireOrRejectPastDeadline(deps, {
    provider,
    attemptId,
    userId,
    casVersion: row.code_verifier,
    attempt,
    originalExpiresAtMs,
    rowExpiresAtMs,
    currentMs: now,
    runCleanup: true,
  });
  if (expiredAtRead) return expiredAtRead;
  const originalExpiresAt = new Date(originalExpiresAtMs).toISOString();
  // The sweep never touches this poll's own row: the post-cleanup deadline check
  // settles it strictly, so a row that crosses its deadline mid-sweep is still
  // reported as an expiry instead of an invalid state.
  await deleteExpiredStateRows(deps, attemptId);

  const leaseStartNow = deps.now();
  // Check post-cleanup expiration BEFORE cooldown so an expired session is never
  // masked behind HTTP 429 poll_too_fast.
  const expiredBeforeCas = await expireOrRejectPastDeadline(deps, {
    provider,
    attemptId,
    userId,
    casVersion: row.code_verifier,
    attempt,
    originalExpiresAtMs,
    rowExpiresAtMs,
    currentMs: leaseStartNow,
    runCleanup: false,
  });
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
  if (claimed.kind === "error") {
    throw storageFailure("claim the device login session", claimed.message);
  }
  if (claimed.kind === "missed") {
    throw new AiOAuthError("poll_too_fast", "Device poll already in progress.");
  }

  // Recheck BOTH the original authorization deadline AND remaining lease margin
  // after acquiring CAS so slow DB cleanup/CAS cannot launch an under-protected
  // upstream call that overlaps a later poll.
  const pollNow = deps.now();
  if (originalExpiresAtMs <= pollNow) {
    // The authorization window closed. A latched predecessor lease means
    // another worker may still be storing credentials it already received, so
    // the row enters the bounded recovery window instead of being destroyed.
    if (hasPredecessorLease(attempt)) {
      return await expireWithPredecessorRecovery(deps, {
        attemptId,
        provider,
        userId,
        casVersion: nextCasVersion,
        attempt,
        rowExpiresAtMs,
        outcomeMessage: "Device login expired. Start sign-in again.",
      });
    }
    return await deleteRowOrRethrowLiveLease(
      deps,
      provider,
      attemptId,
      userId,
      nextCasVersion,
      originalExpiresAtMs,
      true,
    );
  }
  const minRequiredLeaseEnd = pollNow + POLL_WORK_TIMEOUT_MS + POLL_SAVE_MARGIN_MS;
  // The WORK lease is what fences the credential save, so it is what must
  // cover the bounded upstream work AND the save that follows it. The session
  // expiry is NOT a work margin (it can be minutes away).
  //
  // The COOLDOWN (leasedState.nextPollAt) is deliberately NOT part of this
  // check: it is the earliest time the NEXT poll may start, not a deadline
  // for this one, and it is derived from the claim's own start
  // (leaseStartNow + max(intervalSec, POLL_LEASE_MS)) rather than from the
  // work that still has to happen. Comparing the two refuses a perfectly
  // healthy poll as soon as the claim took a few seconds (nextPollAt is at
  // least 50s out while the requirement is 45s past pollNow), even though the
  // work lease still has the whole upstream request and save inside it.
  // Competing polls are fenced by the LEASE, not by the cooldown: the next
  // poll is blocked until Math.max(attempt.nextPollAt, attempt.leaseUntilMs).
  const workLeaseUntilMs = leasedState.leaseUntilMs ?? 0;
  if (workLeaseUntilMs < minRequiredLeaseEnd) {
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
      // The authorization window closed during the upstream call. A latched
      // predecessor lease means another worker may still be storing credentials
      // it already received, so the row enters the bounded recovery window
      // instead of being destroyed.
      if (hasPredecessorLease(attempt)) {
        return await expireWithPredecessorRecovery(deps, {
          attemptId,
          provider,
          userId,
          casVersion: nextCasVersion,
          attempt,
          rowExpiresAtMs,
          outcomeMessage: "Device login expired. Start sign-in again.",
        });
      }
      return await deleteRowOrRethrowLiveLease(
        deps,
        provider,
        attemptId,
        userId,
        nextCasVersion,
        originalExpiresAtMs,
        true,
      );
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
      if (hasPredecessorLease(attempt)) {
        return await expireWithPredecessorRecovery(deps, {
          attemptId,
          provider,
          userId,
          casVersion: nextCasVersion,
          attempt,
          rowExpiresAtMs,
          outcomeMessage: "Device login expired. Start sign-in again.",
        });
      }
      return await deleteRowOrRethrowLiveLease(
        deps,
        provider,
        attemptId,
        userId,
        nextCasVersion,
        originalExpiresAtMs,
        true,
      );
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
    if (outcome.localCooldownExhausted) {
      // The LOCAL cooldown is exhausted: the next permitted poll would fall
      // past the authorization deadline, so this session is over. The provider
      // never reported the device code as spent, so NO new credential-recovery
      // window may be opened here - a recovery exists for credentials that
      // were already issued, and this outcome proves nothing about that.
      if (hasPredecessorLease(attempt)) {
        // A predecessor worker held this row's lease, so it may still be
        // storing credentials it already received for this single-use device
        // code: the row enters the bounded recovery window instead of being
        // destroyed under our nonce.
        return await expireWithPredecessorRecovery(deps, {
          attemptId,
          provider,
          userId,
          casVersion: nextCasVersion,
          attempt,
          rowExpiresAtMs,
          outcomeMessage: "Device login expired. Start sign-in again.",
        });
      }
      // Nobody can hold credentials for it: the row is settled like an
      // ordinary expiry, and an ALREADY open recovery window is preserved.
      return await deleteRowOrRethrowLiveLease(
        deps,
        provider,
        attemptId,
        userId,
        nextCasVersion,
        originalExpiresAtMs,
        true,
      );
    }
    if (!hasPredecessorLease(attempt)) {
      // No predecessor worker ever held this row's lease, so nobody can hold
      // credentials for it: the session is over and the row is destroyed.
      const deleted = await deleteDeviceStateRowStrict(deps, attemptId, userId, nextCasVersion);
      if (deleted === "deleted") {
        return { status: "expired", message: outcome.message };
      }
      // A successor may have claimed our expired lease and even redeemed the
      // device code. Re-read strictly and open (or preserve) the bounded
      // recovery instead of revoking a row whose successor may still hold
      // already-issued credentials.
      const live = await readLiveDeviceStateResult(deps, provider, attemptId, userId);
      if (live.kind === "error") {
        throw storageFailure("read the device login session", live.message);
      }
      if (live.kind === "missing") {
        throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
      }
      const currentCasVersion = typeof live.row.code_verifier === "string" ? live.row.code_verifier : null;
      if (!currentCasVersion) {
        throw new AiOAuthError("invalid_state", "device login session was cancelled or superseded");
      }
      // The stored payload is validated BEFORE its marker is inspected or the row
      // is rewritten: an inconsistent successor row is never acted upon.
      const liveAttempt = parseStoredDeviceState(live.row.return_to, provider);
      const liveRowExpiresMs = new Date(String(live.row.expires_at ?? "")).getTime();
      // A terminal successor row is never overwritten: a spent row must not be
      // reopened as a recovery, and a recovery deadline must not be extended.
      const classified = classifyTerminalStateRow(live.row);
      const marked = classified ?? await markDeviceStateTerminal(deps, {
        attemptId,
        provider,
        userId,
        expectedCasVersion: currentCasVersion,
        attempt: liveAttempt,
        rowExpiresAtMs: liveRowExpiresMs,
        now: deps.now(),
        terminalStatus: "expired",
      });
      return applyExpiredRecoveryOutcome(deps, {
        attemptId,
        provider,
        userId,
        attempt,
        outcomeMessage: outcome.message,
        marked,
      });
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
      rowExpiresAtMs: rowExpiresAtMs,
      now: deps.now(),
      terminalStatus: "expired",
    });
    return applyExpiredRecoveryOutcome(deps, {
      attemptId,
      provider,
      userId,
      attempt,
      outcomeMessage: outcome.message,
      marked,
    });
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
