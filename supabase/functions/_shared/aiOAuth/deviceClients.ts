import { AiOAuthError } from "./errors.ts";
import { redactProviderError, sanitizeErrorCode } from "../ai-routing-errors.ts";
import { generatePkce } from "./pkce.ts";
import type { OAuthCredentials, ZaiProjectLocation } from "./clients.ts";

export type DeviceAuthProviderId =
  | "openai-codex"
  | "kimi-coding"
  | "minimax-code"
  | "zai-coding";

export const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const CODEX_DEVICE_USER_CODE_URL = "https://auth.openai.com/api/accounts/deviceauth/usercode";
export const CODEX_DEVICE_TOKEN_URL = "https://auth.openai.com/api/accounts/deviceauth/token";
export const CODEX_DEVICE_VERIFICATION_URI = "https://auth.openai.com/codex/device";
export const CODEX_DEVICE_REDIRECT_URI = "https://auth.openai.com/deviceauth/callback";
export const CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";

export const KIMI_CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
export const KIMI_OAUTH_HOST = "https://auth.kimi.ai";

export const MINIMAX_HOST = "https://account.minimax.io";
export const MINIMAX_CLIENT_ID = "659cf4c1-615c-45f6-a5f6-4bf15eb476e5";

export const ZCODE_HOST = "https://zcode.z.ai/api/v1";
export const ZAI_HOST = "https://api.z.ai";

const EXPIRY_SAFETY_MS = 5 * 60 * 1000;
const MAX_DEVICE_TTL_MS = 15 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;

export interface DeviceAttemptState {
  kind: "device_code";
  provider: DeviceAuthProviderId;
  intervalSec: number;
  nextPollAt: number;
  expiresAtMs: number;
  verificationUri: string;
  userCode: string | null;
  deviceAuthId?: string;
  deviceCode?: string;
  codeVerifier?: string;
  state?: string;
  flowId?: string;
  pollToken?: string;
}

export interface DeviceStartResult {
  attempt: DeviceAttemptState;
  verificationUri: string;
  userCode: string | null;
  intervalSec: number;
  expiresAt: string;
}

export type DevicePollResult =
  | { status: "pending"; intervalSec: number }
  | { status: "slow_down"; intervalSec: number }
  | { status: "expired"; message: string; localCooldownExhausted?: boolean }
  | { status: "denied"; message: string }
  | {
    status: "complete";
    credentials: OAuthCredentials;
    expiresAt: string;
    accountLabel: string | null;
  }
  | {
    status: "mint_failed";
    message: string;
  };

function compactSecrets(...values: Array<string | undefined | null>): string[] {
  return values.filter((value): value is string => typeof value === "string" && value.length > 0);
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function clampPollIntervalSec(raw: unknown, fallbackSec: number): number {
  const parsed = typeof raw === "string" ? Number(raw.trim()) : typeof raw === "number" ? raw : NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) return fallbackSec;
  return Math.max(1, Math.ceil(parsed));
}

/**
 * The outcome of a provider's `slow_down`.
 *
 * When the next permitted poll would already fall past the authorization
 * deadline, no further upstream call can happen: the session is over. That is
 * a LOCAL calculation and it says NOTHING about the device code: the provider
 * never reported it as spent. The flag says so, so the caller can settle the
 * session without opening a credential-recovery window for a code that was
 * never redeemed.
 */
function slowDownOutcome(
  nextIntervalSec: number,
  attempt: DeviceAttemptState,
  now: number,
  expiredMessage: string,
): DevicePollResult {
  if (now + nextIntervalSec * 1000 >= attempt.expiresAtMs) {
    return { status: "expired", message: expiredMessage, localCooldownExhausted: true };
  }
  return { status: "slow_down", intervalSec: nextIntervalSec };
}

function clampDeadlineMs(rawMs: number, now: number): number {
  return Math.min(rawMs, now + MAX_DEVICE_TTL_MS);
}

function trustedHttpsUrl(value: unknown, allowedHosts: readonly string[]): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    if (!allowedHosts.includes(url.hostname)) return null;
    return url.href;
  } catch {
    return null;
  }
}

function requireText(value: unknown, code: "device_start_failed" | "exchange_failed" | "refresh_failed", label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new AiOAuthError(code, `provider response missing ${label}`);
  }
  return value.trim();
}

function computeAdjustedExpiry(
  rawExpiresMs: number,
  now: number,
  errorCode: "exchange_failed" | "refresh_failed" = "exchange_failed",
): { expires: number; expiresAt: string } {
  if (!Number.isFinite(rawExpiresMs) || rawExpiresMs <= now) {
    throw new AiOAuthError(errorCode, "provider token expiry is invalid or already expired");
  }
  const adjusted = rawExpiresMs - EXPIRY_SAFETY_MS;
  const expires = adjusted > now ? adjusted : rawExpiresMs;
  return { expires, expiresAt: new Date(expires).toISOString() };
}

function extractOAuthErrorCode(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const err = record.error;
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object") {
    const nested = (err as Record<string, unknown>).code ?? (err as Record<string, unknown>).error;
    if (typeof nested === "string" && nested.trim()) return nested.trim();
  }
  return null;
}

function extractErrorDescription(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const record = body as Record<string, unknown>;
  if (typeof record.error_description === "string" && record.error_description.trim()) {
    return record.error_description.trim();
  }
  if (record.error && typeof record.error === "object") {
    const msg = (record.error as Record<string, unknown>).message;
    if (typeof msg === "string" && msg.trim()) return msg.trim();
  }
  return "";
}

function formatOAuthBodyError(
  prefix: string,
  status: number,
  body: unknown,
  knownSecrets: string | readonly string[] = "",
): string {
  const code = sanitizeErrorCode(extractOAuthErrorCode(body), knownSecrets);
  const detail = extractErrorDescription(body);
  const safeDetail = detail ? redactProviderError(detail, knownSecrets, 200) : "";
  return redactProviderError(
    `${prefix} (${status})${safeDetail ? `: ${safeDetail}` : code ? `: ${code}` : ""}`,
    knownSecrets,
    300,
  );
}

async function safeReadJson(response: Response, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted();
  const text = await response.text();
  signal?.throwIfAborted();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

async function readProviderJson(
  response: Response,
  context: {
    errorCode: "device_start_failed" | "exchange_failed" | "refresh_failed";
    label: string;
    knownSecrets: string | readonly string[];
    signal?: AbortSignal;
  },
): Promise<unknown> {
  try {
    return await safeReadJson(response, context.signal);
  } catch (err) {
    if (context.signal?.aborted) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new AiOAuthError(
      context.errorCode,
      redactProviderError(`${context.label} (${response.status}): ${msg}`, context.knownSecrets, 300),
    );
  }
}

async function boundedFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  outerSignal?: AbortSignal,
): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return await fetchImpl(url, {
    ...init,
    redirect: "error",
    signal: outerSignal ? AbortSignal.any([outerSignal, timeoutSignal]) : timeoutSignal,
  });
}

function assertPlanEnvelopeOk(body: unknown, errorCode: "device_start_failed" | "exchange_failed" | "refresh_failed"): Record<string, unknown> {
  // An array is a parsed JSON body that carries no envelope at all: treating it
  // as an object would let `[]` reach the caller as a successful empty envelope.
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AiOAuthError(errorCode, "invalid JSON response from provider");
  }
  const record = body as Record<string, unknown>;
  const baseResp = record.base_resp as Record<string, unknown> | undefined;
  const baseStatus = baseResp?.status_code;
  if (typeof baseStatus === "number" && baseStatus !== 0) {
    throw new AiOAuthError(errorCode, "provider authorization was rejected");
  }
  if (record.code !== undefined && ![0, 200, "0", "200"].includes(record.code as string | number)) {
    throw new AiOAuthError(errorCode, "provider authorization was rejected");
  }
  return record;
}

export function decodeJwtPayload(access: string): Record<string, unknown> | null {
  const segments = access.split(".");
  if (segments.length < 2) return null;
  try {
    const normalized = segments[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    return JSON.parse(atob(padded)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseCodexTokenCredentials(
  body: unknown,
  now: number,
  previousRefresh?: string,
): { credentials: OAuthCredentials; expiresAt: string; accountLabel: string | null } {
  const token = (body ?? {}) as Record<string, unknown>;
  const access = typeof token.access_token === "string" ? token.access_token : "";
  const refresh = typeof token.refresh_token === "string" && token.refresh_token
    ? token.refresh_token
    : previousRefresh ?? "";
  const expiresIn = typeof token.expires_in === "number" ? token.expires_in : undefined;
  if (!access || !refresh || expiresIn === undefined) {
    throw new AiOAuthError("exchange_failed", "token response is missing required fields");
  }

  const payload = decodeJwtPayload(access);
  const auth = payload?.["https://api.openai.com/auth"] as { chatgpt_account_id?: string } | undefined;
  const accountId = typeof auth?.chatgpt_account_id === "string" ? auth.chatgpt_account_id : null;
  if (!accountId) {
    throw new AiOAuthError("exchange_failed", "token response carries no ChatGPT account id");
  }

  const email = typeof payload?.email === "string" && payload.email.length > 0 ? payload.email : null;
  const { expires, expiresAt } = computeAdjustedExpiry(now + expiresIn * 1000, now);
  return {
    credentials: { access, refresh, expires, accountId },
    expiresAt,
    accountLabel: email ?? `acc_${accountId.slice(0, 6)}`,
  };
}

// --- OpenAI Codex device auth ---

async function startCodexDevice(fetchImpl: typeof fetch, now: number): Promise<DeviceStartResult> {
  const response = await boundedFetch(fetchImpl, CODEX_DEVICE_USER_CODE_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: CODEX_CLIENT_ID }),
  });
  if (response.status === 404) {
    throw new AiOAuthError(
      "device_not_enabled",
      "OpenAI Codex device code login is not enabled. Enable device code sign-in in ChatGPT account security settings or use the paste fallback.",
    );
  }
  if (!response.ok) {
    const errJson = await safeReadJson(response);
    throw new AiOAuthError(
      "device_start_failed",
      formatOAuthBodyError("Codex device auth start failed", response.status, errJson),
    );
  }
  const json = (await safeReadJson(response)) as Record<string, unknown> | null;
  const deviceAuthId = requireText(json?.device_auth_id, "device_start_failed", "device_auth_id");
  const userCode = requireText(json?.user_code, "device_start_failed", "user_code");
  const intervalSec = clampPollIntervalSec(json?.interval, 5);
  const expiresAtMs = now + MAX_DEVICE_TTL_MS;
  return {
    attempt: {
      kind: "device_code",
      provider: "openai-codex",
      intervalSec,
      nextPollAt: now + intervalSec * 1000,
      expiresAtMs,
      verificationUri: CODEX_DEVICE_VERIFICATION_URI,
      userCode,
      deviceAuthId,
    },
    verificationUri: CODEX_DEVICE_VERIFICATION_URI,
    userCode,
    intervalSec,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

async function pollCodexDevice(
  fetchImpl: typeof fetch,
  attempt: DeviceAttemptState,
  now: number,
  signal?: AbortSignal,
): Promise<DevicePollResult> {
  if (!attempt.deviceAuthId || !attempt.userCode) {
    throw new AiOAuthError("invalid_state", "Codex device state is incomplete");
  }
  const response = await boundedFetch(fetchImpl, CODEX_DEVICE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ device_auth_id: attempt.deviceAuthId, user_code: attempt.userCode }),
  }, signal);

  if (response.ok) {
    const json = (await safeReadJson(response, signal)) as Record<string, unknown> | null;
    const authorizationCode = requireText(json?.authorization_code, "exchange_failed", "authorization_code");
    const codeVerifier = requireText(json?.code_verifier, "exchange_failed", "code_verifier");
    const tokenSecrets = compactSecrets(authorizationCode, codeVerifier, attempt.deviceAuthId, attempt.userCode);
    let tokenRes: Response;
    try {
      tokenRes = await boundedFetch(fetchImpl, CODEX_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: CODEX_CLIENT_ID,
          code: authorizationCode,
          code_verifier: codeVerifier,
          redirect_uri: CODEX_DEVICE_REDIRECT_URI,
        }).toString(),
      }, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      const timedOut = err instanceof DOMException && err.name === "TimeoutError";
      throw new AiOAuthError(
        "exchange_failed",
        timedOut ? "Codex device token exchange timed out" : "Codex device token exchange request failed",
      );
    }
    const tokenJson = await readProviderJson(tokenRes, {
      errorCode: "exchange_failed",
      label: "Codex device token exchange failed",
      knownSecrets: tokenSecrets,
      signal,
    });
    if (!tokenRes.ok) {
      throw new AiOAuthError(
        "exchange_failed",
        formatOAuthBodyError("Codex device token exchange failed", tokenRes.status, tokenJson, tokenSecrets),
      );
    }
    const parsed = parseCodexTokenCredentials(tokenJson, now);
    return { status: "complete", ...parsed };
  }

  const body = await safeReadJson(response, signal);
  const code = extractOAuthErrorCode(body);
  if (code === "deviceauth_authorization_pending" || code === "authorization_pending") {
    return { status: "pending", intervalSec: attempt.intervalSec };
  }
  if (code === "slow_down") {
    const intervalSec = clampPollIntervalSec((body as Record<string, unknown> | null)?.interval, attempt.intervalSec + 5);
    return slowDownOutcome(
      Math.max(intervalSec, attempt.intervalSec + 5),
      attempt,
      now,
      "ChatGPT device code expired. Start sign-in again.",
    );
  }
  if (code === "expired_token") {
    return { status: "expired", message: "ChatGPT device code expired. Start sign-in again." };
  }
  if (code === "access_denied") {
    return { status: "denied", message: "ChatGPT sign-in was cancelled or denied." };
  }
  // Codex returns 403/404 with no structured OAuth code while authorization is still pending.
  if (response.status === 403 || response.status === 404) {
    return { status: "pending", intervalSec: attempt.intervalSec };
  }
  const detail = extractErrorDescription(body);
  throw new AiOAuthError(
    "exchange_failed",
    redactProviderError(
      `Codex device auth failed (${response.status})${detail ? `: ${detail}` : ""}`,
      compactSecrets(attempt.deviceAuthId, attempt.userCode),
      300,
    ),
  );
}

// --- Kimi Code device auth ---

async function startKimiDevice(fetchImpl: typeof fetch, now: number): Promise<DeviceStartResult> {
  const response = await boundedFetch(fetchImpl, `${KIMI_OAUTH_HOST}/api/oauth/device_authorization`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams({ client_id: KIMI_CLIENT_ID }).toString(),
  });
  if (!response.ok) {
    const errJson = await safeReadJson(response);
    throw new AiOAuthError(
      "device_start_failed",
      formatOAuthBodyError("Kimi device auth start failed", response.status, errJson),
    );
  }
  const json = (await safeReadJson(response)) as Record<string, unknown> | null;
  const deviceCode = requireText(json?.device_code, "device_start_failed", "device_code");
  const userCode = requireText(json?.user_code, "device_start_failed", "user_code");
  const baseUri = trustedHttpsUrl(json?.verification_uri, ["auth.kimi.ai", "kimi.ai", "www.kimi.com"]);
  const completeUri = trustedHttpsUrl(json?.verification_uri_complete, ["auth.kimi.ai", "kimi.ai", "www.kimi.com"]);
  const verificationUri = completeUri ?? baseUri;
  if (!verificationUri) {
    throw new AiOAuthError("device_start_failed", "Kimi returned an untrusted verification URL");
  }
  const intervalSec = clampPollIntervalSec(json?.interval, 5);
  const rawExpiresIn = typeof json?.expires_in === "number" && Number.isFinite(json.expires_in) && json.expires_in > 0
    ? json.expires_in * 1000
    : MAX_DEVICE_TTL_MS;
  const expiresAtMs = clampDeadlineMs(now + rawExpiresIn, now);

  return {
    attempt: {
      kind: "device_code",
      provider: "kimi-coding",
      intervalSec,
      nextPollAt: now + intervalSec * 1000,
      expiresAtMs,
      verificationUri,
      userCode,
      deviceCode,
    },
    verificationUri,
    userCode,
    intervalSec,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

function parseKimiTokenCredentials(
  json: unknown,
  now: number,
  previousRefresh?: string,
  errorCode: "exchange_failed" | "refresh_failed" = "exchange_failed",
): { credentials: OAuthCredentials; expiresAt: string; accountLabel: string | null } {
  const record = (json ?? {}) as Record<string, unknown>;
  const access = requireText(record.access_token, errorCode, "access_token");
  const refresh = typeof record.refresh_token === "string" && record.refresh_token
    ? record.refresh_token
    : previousRefresh ?? "";
  if (!refresh) {
    throw new AiOAuthError(errorCode, "Kimi token response is missing refresh_token");
  }
  const expiresIn = typeof record.expires_in === "number" && Number.isFinite(record.expires_in) && record.expires_in > 0
    ? record.expires_in
    : 0;
  if (!expiresIn) {
    throw new AiOAuthError(errorCode, "Kimi token response is missing expires_in");
  }
  const { expires, expiresAt } = computeAdjustedExpiry(now + expiresIn * 1000, now, errorCode);
  return {
    credentials: { access, refresh, expires },
    expiresAt,
    accountLabel: null,
  };
}

async function pollKimiDevice(
  fetchImpl: typeof fetch,
  attempt: DeviceAttemptState,
  now: number,
  signal?: AbortSignal,
): Promise<DevicePollResult> {
  if (!attempt.deviceCode) {
    throw new AiOAuthError("invalid_state", "Kimi device state is incomplete");
  }
  const response = await boundedFetch(fetchImpl, `${KIMI_OAUTH_HOST}/api/oauth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams({
      client_id: KIMI_CLIENT_ID,
      device_code: attempt.deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(),
  }, signal);

  if (response.status >= 500) {
    throw new AiOAuthError(
      "exchange_failed",
      redactProviderError(`Kimi token poll failed (${response.status})`, attempt.deviceCode, 300),
    );
  }
  const json = (await safeReadJson(response, signal)) as Record<string, unknown> | null;
  if (response.ok && typeof json?.access_token === "string") {
    return { status: "complete", ...parseKimiTokenCredentials(json, now) };
  }
  const error = extractOAuthErrorCode(json);
  if (error === "authorization_pending") {
    return { status: "pending", intervalSec: attempt.intervalSec };
  }
  if (error === "slow_down") {
    const intervalSec = clampPollIntervalSec(json?.interval, attempt.intervalSec + 5);
    return slowDownOutcome(
      Math.max(intervalSec, attempt.intervalSec + 5),
      attempt,
      now,
      "Kimi device authorization expired. Restart sign-in.",
    );
  }
  if (error === "expired_token") {
    return { status: "expired", message: "Kimi device authorization expired. Restart sign-in." };
  }
  if (error === "access_denied") {
    return { status: "denied", message: "Kimi Code login was denied." };
  }
  const detail = extractErrorDescription(json);
  throw new AiOAuthError(
    "exchange_failed",
    redactProviderError(`Kimi device poll failed (${response.status})${detail ? `: ${detail}` : ""}`, attempt.deviceCode, 300),
  );
}

export async function refreshKimiCredentials(
  fetchImpl: typeof fetch,
  refreshToken: string,
  now: number,
): Promise<{ credentials: OAuthCredentials; expiresAt: string }> {
  let response: Response;
  try {
    response = await boundedFetch(fetchImpl, `${KIMI_OAUTH_HOST}/api/oauth/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({
        client_id: KIMI_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }).toString(),
    });
  } catch (err) {
    const timedOut = err instanceof DOMException && err.name === "TimeoutError";
    throw new AiOAuthError("refresh_failed", timedOut ? "Kimi refresh timed out" : "Kimi refresh failed");
  }
  const json = await readProviderJson(response, {
    errorCode: "refresh_failed",
    label: "Kimi refresh failed",
    knownSecrets: refreshToken,
  });
  if (!response.ok) {
    // Use the raw parsed OAuth code for protocol state transitions; never sanitize/lowercase it first.
    const rawCode = extractOAuthErrorCode(json);
    if (rawCode === "invalid_grant") {
      throw new AiOAuthError("reauth_required", redactProviderError(`Kimi refresh unauthorized (${response.status})`, refreshToken, 300));
    }
    throw new AiOAuthError("refresh_failed", redactProviderError(`Kimi refresh failed (${response.status})`, refreshToken, 300));
  }
  const parsed = parseKimiTokenCredentials(json, now, refreshToken, "refresh_failed");
  return { credentials: parsed.credentials, expiresAt: parsed.expiresAt };
}

// --- MiniMax Code device auth ---

async function startMiniMaxDevice(fetchImpl: typeof fetch, now: number): Promise<DeviceStartResult> {
  const { verifier, challenge } = await generatePkce();
  const state = randomHex(16);
  let response: Response;
  try {
    response = await boundedFetch(fetchImpl, `${MINIMAX_HOST}/oauth2/device/code`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: MINIMAX_CLIENT_ID,
        scope: "openid profile coding_plan",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
      }).toString(),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AiOAuthError(
      "device_start_failed",
      redactProviderError(`MiniMax device start failed: ${msg}`, compactSecrets(verifier, challenge, state), 300),
    );
  }
  const raw = await safeReadJson(response);
  if (!response.ok) {
    const startSecrets = compactSecrets(state, challenge, verifier);
    const code = sanitizeErrorCode(extractOAuthErrorCode(raw), startSecrets);
    throw new AiOAuthError(
      "device_start_failed",
      redactProviderError(`MiniMax device start failed (${response.status})${code ? `: ${code}` : ""}`, startSecrets, 300),
    );
  }
  const start = assertPlanEnvelopeOk(raw, "device_start_failed");
  if (start.state !== state) {
    throw new AiOAuthError("device_start_failed", "MiniMax device state mismatch");
  }
  const userCode = requireText(start.user_code, "device_start_failed", "user_code");
  const verificationUri = trustedHttpsUrl(start.verification_uri, ["account.minimax.io", "platform.minimax.io"]);
  if (!verificationUri) {
    throw new AiOAuthError("device_start_failed", "MiniMax returned an untrusted verification URL");
  }
  const rawDeadline = Number(start.expired_in);
  if (!Number.isFinite(rawDeadline) || rawDeadline <= now) {
    throw new AiOAuthError("device_start_failed", "MiniMax device authorization expiry is invalid");
  }
  const expiresAtMs = clampDeadlineMs(rawDeadline, now);
  // MiniMax reports interval in milliseconds.
  const rawIntervalMs = Number(start.interval) || 3000;
  const intervalSec = Math.max(1, Math.ceil(rawIntervalMs / 1000));

  return {
    attempt: {
      kind: "device_code",
      provider: "minimax-code",
      intervalSec,
      nextPollAt: now + intervalSec * 1000,
      expiresAtMs,
      verificationUri,
      userCode,
      codeVerifier: verifier,
      state,
    },
    verificationUri,
    userCode,
    intervalSec,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

function parseMiniMaxTokenCredentials(
  body: Record<string, unknown>,
  now: number,
  previousRefresh?: string,
  errorCode: "exchange_failed" | "refresh_failed" = "exchange_failed",
): { credentials: OAuthCredentials; expiresAt: string; accountLabel: string | null } {
  const access = requireText(body.access_token, errorCode, "access_token");
  const refresh = typeof body.refresh_token === "string" && body.refresh_token
    ? body.refresh_token
    : previousRefresh ?? "";
  if (!refresh) {
    throw new AiOAuthError(errorCode, "MiniMax token response missing refresh_token");
  }
  const rawExpiresMs = Number(body.expired_in);
  const { expires, expiresAt } = computeAdjustedExpiry(rawExpiresMs, now, errorCode);
  return {
    credentials: { access, refresh, expires },
    expiresAt,
    accountLabel: null,
  };
}

async function pollMiniMaxDevice(
  fetchImpl: typeof fetch,
  attempt: DeviceAttemptState,
  now: number,
  signal?: AbortSignal,
): Promise<DevicePollResult> {
  if (!attempt.userCode || !attempt.codeVerifier) {
    throw new AiOAuthError("invalid_state", "MiniMax device state is incomplete");
  }
  const response = await boundedFetch(fetchImpl, `${MINIMAX_HOST}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: MINIMAX_CLIENT_ID,
      user_code: attempt.userCode,
      code_verifier: attempt.codeVerifier,
    }).toString(),
  }, signal);
  const raw = await safeReadJson(response, signal);
  if (!response.ok) {
    const code = extractOAuthErrorCode(raw);
    if (code === "authorization_pending") return { status: "pending", intervalSec: attempt.intervalSec };
    if (code === "slow_down") {
      return slowDownOutcome(attempt.intervalSec + 5, attempt, now, "MiniMax device code expired.");
    }
    if (code === "expired_token") return { status: "expired", message: "MiniMax device code expired." };
    // A single-use device code that was already redeemed answers with
    // `invalid_grant`, not with an explicit denial: the session is spent, not
    // refused, so it must not be treated as a destructive user denial.
    if (code === "invalid_grant") return { status: "expired", message: "MiniMax device code expired." };
    if (code === "access_denied") {
      return { status: "denied", message: "MiniMax authorization was denied." };
    }
    const pollSecrets = compactSecrets(attempt.codeVerifier, attempt.userCode);
    const safeCode = sanitizeErrorCode(code, pollSecrets);
    throw new AiOAuthError(
      "exchange_failed",
      redactProviderError(`MiniMax device poll failed (${response.status})${safeCode ? `: ${safeCode}` : ""}`, pollSecrets, 300),
    );
  }
  const body = assertPlanEnvelopeOk(raw, "exchange_failed");
  if (body.status === "pending") {
    return { status: "pending", intervalSec: attempt.intervalSec };
  }
  if (body.status !== "success") {
    return { status: "denied", message: "MiniMax authorization was denied." };
  }
  return { status: "complete", ...parseMiniMaxTokenCredentials(body, now) };
}

export async function refreshMiniMaxCredentials(
  fetchImpl: typeof fetch,
  refreshToken: string,
  now: number,
): Promise<{ credentials: OAuthCredentials; expiresAt: string }> {
  let response: Response;
  try {
    response = await boundedFetch(fetchImpl, `${MINIMAX_HOST}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: MINIMAX_CLIENT_ID,
        refresh_token: refreshToken,
      }).toString(),
    });
  } catch (err) {
    const timedOut = err instanceof DOMException && err.name === "TimeoutError";
    throw new AiOAuthError("refresh_failed", timedOut ? "MiniMax refresh timed out" : "MiniMax refresh failed");
  }
  const raw = await readProviderJson(response, {
    errorCode: "refresh_failed",
    label: "MiniMax refresh failed",
    knownSecrets: refreshToken,
  });
  if (!response.ok) {
    const rawCode = extractOAuthErrorCode(raw);
    if (rawCode === "invalid_grant") {
      throw new AiOAuthError("reauth_required", redactProviderError(`MiniMax refresh unauthorized (${response.status})`, refreshToken, 300));
    }
    throw new AiOAuthError("refresh_failed", redactProviderError(`MiniMax refresh failed (${response.status})`, refreshToken, 300));
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AiOAuthError("refresh_failed", "invalid JSON response from provider");
  }
  // A 2xx is not proof of a live grant, and MiniMax error envelopes can pair a
  // failing `code` / `base_resp.status_code` with the revocation signal: check
  // explicit revocation before generic envelope validation, then require
  // `status === "success"` before parsing credentials.
  const rawRecord = raw as Record<string, unknown>;
  const rawOAuthCode = extractOAuthErrorCode(rawRecord);
  const envelopeStatus = typeof rawRecord.status === "string" ? rawRecord.status : null;
  const revoked =
    rawOAuthCode === "invalid_grant" ||
    rawOAuthCode === "expired_token" ||
    envelopeStatus === "expired" ||
    envelopeStatus === "denied" ||
    envelopeStatus === "revoked";
  if (revoked) {
    throw new AiOAuthError("reauth_required", "MiniMax refresh token is no longer active");
  }
  const body = assertPlanEnvelopeOk(rawRecord, "refresh_failed");
  if (body.status !== "success") {
    throw new AiOAuthError("refresh_failed", "MiniMax refresh response did not report success");
  }
  const parsed = parseMiniMaxTokenCredentials(body, now, refreshToken, "refresh_failed");
  return { credentials: parsed.credentials, expiresAt: parsed.expiresAt };
}

// --- Z.ai Coding Plan browser-approval + project token chain ---

async function zaiJsonRequest(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  errorCode: "device_start_failed" | "exchange_failed" | "refresh_failed",
  signal?: AbortSignal,
  knownSecrets: readonly string[] = [],
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await boundedFetch(fetchImpl, url, init, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    const timedOut = err instanceof DOMException && err.name === "TimeoutError";
    throw new AiOAuthError(errorCode, timedOut ? "Z.ai request timed out" : "Z.ai request failed");
  }
  const raw = await readProviderJson(response, {
    errorCode,
    label: "Z.ai request failed",
    knownSecrets,
    signal,
  });
  if (!response.ok) {
    signal?.throwIfAborted();
    const code = extractOAuthErrorCode(raw);
    const safeCode = sanitizeErrorCode(code, knownSecrets);
    // Only /api/auth/z/login presents the stored OAuth token directly; downstream
    // /api/biz/* 401/403s can be project-permission or transient business-token errors.
    const isOAuthTokenLogin = url === `${ZAI_HOST}/api/auth/z/login`;
    // A status-only 401 is only a revocation signal when `/api/auth/z/login`
    // answered with a JSON object carrying no structured `error` field/code.
    // Structured transient/client/server errors stay retryable unless an explicit
    // token-revocation code is present.
    const hasJsonObjectBody = raw !== null && typeof raw === "object" && !Array.isArray(raw);
    const rawErrorField = hasJsonObjectBody ? (raw as Record<string, unknown>).error : undefined;
    const hasStructuredError =
      code !== null ||
      (typeof rawErrorField === "string"
        ? rawErrorField.trim().length > 0
        : rawErrorField !== undefined && rawErrorField !== null);
    const isExplicitLoginRevocationCode =
      code === "invalid_token" || code === "expired_token" || code === "token_expired";
    if (
      errorCode === "refresh_failed" &&
      (code === "invalid_grant" ||
        (isOAuthTokenLogin &&
          response.status === 401 &&
          hasJsonObjectBody &&
          (isExplicitLoginRevocationCode || !hasStructuredError)))
    ) {
      throw new AiOAuthError("reauth_required", redactProviderError(`Z.ai authorization failed (${response.status})`, knownSecrets, 300));
    }
    throw new AiOAuthError(errorCode, redactProviderError(`Z.ai request failed (${response.status})${safeCode ? `: ${safeCode}` : ""}`, knownSecrets, 300));
  }
  return assertPlanEnvelopeOk(raw, errorCode);
}

export async function mintZaiProjectToken(
  fetchImpl: typeof fetch,
  oauthToken: string,
  now: number,
  options: {
    location?: ZaiProjectLocation;
    email?: string;
    accountId?: string;
    errorCode?: "exchange_failed" | "refresh_failed";
    signal?: AbortSignal;
  } = {},
): Promise<{ credentials: OAuthCredentials; expiresAt: string; accountLabel: string | null }> {
  const errCode = options.errorCode ?? "exchange_failed";
  const postJson = (url: string, body: unknown, bearerToken?: string, extraSecrets: readonly string[] = []) =>
    zaiJsonRequest(
      fetchImpl,
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
        },
        body: JSON.stringify(body),
      },
      errCode,
      options.signal,
      compactSecrets(oauthToken, bearerToken, options.accountId, options.location?.apiKeyId, ...extraSecrets),
    );

  const loginRes = await postJson(`${ZAI_HOST}/api/auth/z/login`, { token: oauthToken });
  const loginData = (loginRes.data ?? {}) as Record<string, unknown>;
  const business = requireText(loginData.access_token ?? loginData.accessToken, errCode, "Z.ai business token");

  let location = options.location;
  if (!location) {
    const bizSecrets = compactSecrets(oauthToken, business, options.accountId);
    const customerRes = await zaiJsonRequest(
      fetchImpl,
      `${ZAI_HOST}/api/biz/customer/getCustomerInfo`,
      { method: "GET", headers: { Authorization: business } },
      errCode,
      options.signal,
      bizSecrets,
    );
    const customerData = (customerRes.data ?? {}) as {
      organizations?: Array<{
        organizationId?: string;
        organizationName?: string;
        projects?: Array<{ projectId?: string; projectName?: string }>;
      }>;
    };
    const orgs = Array.isArray(customerData.organizations) ? customerData.organizations : [];
    const usableOrgs = orgs
      .filter((o): o is typeof o & { organizationId: string } =>
        typeof o?.organizationId === "string" && o.organizationId.trim().length > 0
      )
      .map((o) => ({
        ...o,
        projects: (Array.isArray(o.projects) ? o.projects : []).filter(
          (p): p is typeof p & { projectId: string } =>
            typeof p?.projectId === "string" && p.projectId.trim().length > 0,
        ),
      }))
      .filter((o) => o.projects.length > 0);
    const org = usableOrgs.find(
      (o) => typeof o.organizationName === "string" && o.organizationName.includes("默认机构"),
    ) ?? usableOrgs[0];
    const project = org?.projects.find(
      (p) => typeof p.projectName === "string" && p.projectName.includes("默认项目"),
    ) ?? org?.projects[0];
    if (!org || !project) {
      throw new AiOAuthError(errCode, "No Z.ai coding-plan project is available");
    }
    const baseLocation = { organizationId: org.organizationId.trim(), projectId: project.projectId.trim() };
    const keysUrl = `${ZAI_HOST}/api/biz/v1/organization/${encodeURIComponent(baseLocation.organizationId)}/projects/${encodeURIComponent(baseLocation.projectId)}/api_keys`;
    const keysRes = await zaiJsonRequest(
      fetchImpl,
      keysUrl,
      { method: "GET", headers: { Authorization: `Bearer ${business}` } },
      errCode,
      options.signal,
      bizSecrets,
    );
    if (!Array.isArray(keysRes.data)) {
      throw new AiOAuthError(errCode, "Invalid Z.ai api_keys response");
    }
    const existing = (keysRes.data as Array<{ name?: string; apiKey?: string }>).find(
      (k) => k.name === "postora-coding-plan",
    );
    const created = existing
      ? existing
      : ((await postJson(keysUrl, { name: "postora-coding-plan", usageScene: 1 }, business)).data as { apiKey?: string } | undefined);
    const apiKeyId = requireText(created?.apiKey, errCode, "Z.ai apiKey");
    location = { ...baseLocation, apiKeyId };
  }

  const tokenUrl = `${ZAI_HOST}/api/biz/v1/organization/${encodeURIComponent(location.organizationId)}/projects/${encodeURIComponent(location.projectId)}/api_keys/${encodeURIComponent(location.apiKeyId)}/access_tokens`;
  const startedAt = now;
  const tokenRes = await postJson(
    tokenUrl,
    { clientType: "postora", clientVersion: "0.4.7" },
    business,
    [location.apiKeyId],
  );
  const token = (tokenRes.data ?? {}) as Record<string, unknown>;
  if (token.enable === false) {
    throw new AiOAuthError(errCode, "Z.ai project access tokens are not enabled for this account");
  }
  if (token.tokenType !== "Bearer") {
    throw new AiOAuthError(errCode, "Invalid Z.ai project token type");
  }
  const expiryCandidates: number[] = [];
  if (token.expiresAt !== undefined && token.expiresAt !== null && token.expiresAt !== "") {
    const ts = toMsTimestamp(token.expiresAt);
    if (Number.isFinite(ts) && ts > 0) expiryCandidates.push(ts);
  }
  if (token.expiresIn !== undefined && token.expiresIn !== null && token.expiresIn !== "") {
    const sec = Number(token.expiresIn);
    if (Number.isFinite(sec) && sec > 0) expiryCandidates.push(startedAt + sec * 1000);
  }
  const rawExpiresMs = expiryCandidates.length > 0 ? Math.min(...expiryCandidates) : NaN;
  const { expires, expiresAt } = computeAdjustedExpiry(rawExpiresMs, now, errCode);
  const access = requireText(token.accessToken, errCode, "Z.ai accessToken");
  return {
    credentials: {
      access,
      refresh: oauthToken,
      expires,
      ...(options.accountId ? { accountId: options.accountId } : {}),
      location,
    },
    expiresAt,
    accountLabel: options.email ?? options.accountId ?? null,
  };
}

function toMsTimestamp(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return NaN;
  return num < 1e12 ? num * 1000 : num;
}

async function startZaiDevice(fetchImpl: typeof fetch, now: number): Promise<DeviceStartResult> {
  const pollToken = randomHex(32);
  const res = await zaiJsonRequest(
    fetchImpl,
    `${ZCODE_HOST}/oauth/cli/init`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pollToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ provider: "zai" }),
    },
    "device_start_failed",
    undefined,
    [pollToken],
  );
  const data = (res.data ?? {}) as Record<string, unknown>;
  const flowId = requireText(data.flow_id, "device_start_failed", "flow_id");
  const verificationUri = trustedHttpsUrl(data.authorize_url, ["zcode.z.ai", "z.ai", "chat.z.ai"]);
  if (!verificationUri) {
    throw new AiOAuthError("device_start_failed", "Z.ai returned an untrusted authorization URL");
  }
  const expiresAtServerMs = toMsTimestamp(data.expires_at);
  const serverNowMs = data.server_time == null ? NaN : toMsTimestamp(data.server_time);
  const lifetime = Number.isFinite(serverNowMs) ? expiresAtServerMs - serverNowMs : NaN;
  const candidateDeadline = Number.isFinite(lifetime) && lifetime > 0 ? now + lifetime : expiresAtServerMs;
  if (!Number.isFinite(candidateDeadline) || candidateDeadline <= now) {
    throw new AiOAuthError("device_start_failed", "Z.ai authorization expiry is invalid");
  }
  const expiresAtMs = clampDeadlineMs(candidateDeadline, now);
  const intervalSec = clampPollIntervalSec(data.poll_interval_sec, 3);

  return {
    attempt: {
      kind: "device_code",
      provider: "zai-coding",
      intervalSec,
      nextPollAt: now + intervalSec * 1000,
      expiresAtMs,
      verificationUri,
      userCode: null,
      flowId,
      pollToken,
    },
    verificationUri,
    userCode: null,
    intervalSec,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

async function pollZaiDevice(
  fetchImpl: typeof fetch,
  attempt: DeviceAttemptState,
  now: number,
  signal?: AbortSignal,
): Promise<DevicePollResult> {
  if (!attempt.flowId || !attempt.pollToken) {
    throw new AiOAuthError("invalid_state", "Z.ai login state is incomplete");
  }
  const res = await zaiJsonRequest(
    fetchImpl,
    `${ZCODE_HOST}/oauth/cli/poll/${encodeURIComponent(attempt.flowId)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${attempt.pollToken}`,
        "content-type": "application/json",
      },
    },
    "exchange_failed",
    signal,
    compactSecrets(attempt.pollToken, attempt.flowId),
  );
  const data = (res.data ?? {}) as Record<string, unknown>;
  if (data.status === "pending") {
    return { status: "pending", intervalSec: attempt.intervalSec };
  }
  if (data.status !== "ready") {
    return { status: "denied", message: "Z.ai sign-in was denied or cancelled." };
  }
  const zaiPayload = (data.zai ?? {}) as Record<string, unknown>;
  const userPayload = (data.user ?? {}) as Record<string, unknown>;
  const oauthToken = requireText(zaiPayload.access_token ?? zaiPayload.accessToken, "exchange_failed", "Z.ai oauth token");
  const email = typeof userPayload.email === "string" ? userPayload.email : undefined;
  const accountId = typeof userPayload.user_id === "string" ? userPayload.user_id : undefined;

  try {
    const minted = await mintZaiProjectToken(fetchImpl, oauthToken, now, {
      email,
      accountId,
      errorCode: "exchange_failed",
      signal,
    });
    return { status: "complete", ...minted };
  } catch (err) {
    return {
      status: "mint_failed",
      message: err instanceof AiOAuthError
        ? redactProviderError(err.message, compactSecrets(oauthToken, attempt.pollToken, accountId), 300)
        : "Z.ai project token minting failed",
    };
  }
}

export async function startDeviceAuthorization(
  provider: DeviceAuthProviderId,
  fetchImpl: typeof fetch,
  now: number,
): Promise<DeviceStartResult> {
  try {
    switch (provider) {
      case "openai-codex":
        return await startCodexDevice(fetchImpl, now);
      case "kimi-coding":
        return await startKimiDevice(fetchImpl, now);
      case "minimax-code":
        return await startMiniMaxDevice(fetchImpl, now);
      case "zai-coding":
        return await startZaiDevice(fetchImpl, now);
    }
  } catch (err) {
    if (err instanceof AiOAuthError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new AiOAuthError("device_start_failed", redactProviderError(`Device auth start failed: ${msg}`, "", 300));
  }
}

export async function pollDeviceAuthorization(
  attempt: DeviceAttemptState,
  fetchImpl: typeof fetch,
  now: number,
  signal?: AbortSignal,
): Promise<DevicePollResult> {
  try {
    switch (attempt.provider) {
      case "openai-codex":
        return await pollCodexDevice(fetchImpl, attempt, now, signal);
      case "kimi-coding":
        return await pollKimiDevice(fetchImpl, attempt, now, signal);
      case "minimax-code":
        return await pollMiniMaxDevice(fetchImpl, attempt, now, signal);
      case "zai-coding":
        return await pollZaiDevice(fetchImpl, attempt, now, signal);
    }
  } catch (err) {
    if (err instanceof AiOAuthError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    const attemptSecrets = compactSecrets(
      attempt.deviceAuthId,
      attempt.userCode,
      attempt.deviceCode,
      attempt.codeVerifier,
      attempt.state,
      attempt.flowId,
      attempt.pollToken,
    );
    throw new AiOAuthError("exchange_failed", redactProviderError(`Device auth poll failed: ${msg}`, attemptSecrets, 300));
  }
}
