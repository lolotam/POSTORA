import { redactProviderError, sanitizeErrorCode } from "../_shared/ai-routing-errors.ts";
import {
  isDeviceAuthProvider,
  isPkceOAuthProvider,
  OAUTH_PROVIDER_CODE,
  OAUTH_PROVIDER_FLOW,
  USER_OAUTH_PROVIDERS,
  type UserOAuthProviderId,
} from "../_shared/aiOAuth/clients.ts";
import { AiOAuthError } from "../_shared/aiOAuth/errors.ts";
import type { DevicePollStatusResult } from "../_shared/aiOAuth/loginFlow.ts";
import type { ListedOAuthModel } from "../_shared/aiOAuth/models.ts";
import { parseUserAuthRequest, type RefusalReason } from "./validation.ts";

export interface UserOAuthStatusRow {
  oauth_provider: string;
  provider_code: string;
  status: string;
  account_label: string | null;
  expires_at: string | null;
  revision: number;
  connected_at: string;
  updated_at: string;
}

export interface UserOAuthConnectionView {
  status: string;
  account_label: string | null;
  expires_at: string | null;
  connected_at: string;
}

export interface RateLimiter {
  check(userId: string, action: string, limit: number, nowMs: number): boolean;
}

export function createUserAuthRateLimiter(): RateLimiter {
  const buckets = new Map<string, number[]>();
  const windowMs = 10 * 60_000;
  return {
    check(userId: string, action: string, limit: number, nowMs: number): boolean {
      for (const [key, times] of buckets) {
        if (times.length === 0 || times[times.length - 1] <= nowMs - windowMs) {
          buckets.delete(key);
        }
      }
      const key = `${userId}:${action}`;
      const active = (buckets.get(key) ?? []).filter((t) => t > nowMs - windowMs);
      if (active.length >= limit) return false;
      buckets.set(key, [...active, nowMs]);
      return true;
    },
  };
}

export interface HandlerDeps {
  serviceRoleKey: string;
  anonClient(authorization: string): {
    auth: {
      getUser(): PromiseLike<{ data: { user: { id: string } | null }; error: unknown }>;
    };
  };
  now(): number;
  rateLimit: RateLimiter;
  readPolicy(userId: string): Promise<{ enabled: boolean; allowedProviders: UserOAuthProviderId[] }>;
  statuses(userId: string): Promise<UserOAuthStatusRow[]>;
  start(provider: UserOAuthProviderId, userId: string): Promise<{ authorizeUrl: string }>;
  finish(provider: UserOAuthProviderId, pasted: string, userId: string): Promise<{ accountLabel: string | null }>;
  startDevice(provider: UserOAuthProviderId, userId: string): Promise<{
    attemptId: string;
    verificationUri: string;
    userCode: string | null;
    intervalSec: number;
    expiresAt: string;
  }>;
  pollDevice(provider: UserOAuthProviderId, attemptId: string, userId: string): Promise<DevicePollStatusResult>;
  cancelDevice(provider: UserOAuthProviderId, attemptId: string | undefined, userId: string): Promise<void>;
  disconnect(provider: UserOAuthProviderId, userId: string): Promise<boolean>;
  testConnection(
    provider: UserOAuthProviderId,
    userId: string,
    modelId?: string,
  ): Promise<{ ok: boolean; model?: string; error?: string }>;
  listModels(
    provider: UserOAuthProviderId,
    userId: string,
    revision: number,
  ): Promise<{ models: ListedOAuthModel[]; source: "live" | "fallback" }>;
  logRefusal(details: {
    action: string;
    reason: RefusalReason;
    userId: string | null;
    oauthProvider?: UserOAuthProviderId;
    status: number;
    detail?: string;
  }): Promise<void>;
}

export interface HandlerResult {
  status: number;
  body: unknown;
}

const REFUSAL_LOG_DEADLINE_MS = 250;

function toConnectionView(row: UserOAuthStatusRow | undefined | null): UserOAuthConnectionView | null {
  if (!row) return null;
  return {
    status: row.status,
    account_label: row.account_label ?? null,
    expires_at: row.expires_at ?? null,
    connected_at: row.connected_at,
  };
}

async function logSanitizedRefusal(
  deps: HandlerDeps,
  details: {
    action: string;
    reason: RefusalReason;
    userId: string | null;
    oauthProvider?: UserOAuthProviderId;
    status: number;
    detail?: string;
    knownSecrets?: readonly string[];
  },
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const safeDetail = details.detail
      ? redactProviderError(details.detail, details.knownSecrets ?? [], 300)
      : undefined;
    const work = Promise.resolve(deps.logRefusal({
      action: details.action,
      reason: details.reason,
      userId: details.userId,
      ...(details.oauthProvider ? { oauthProvider: details.oauthProvider } : {}),
      status: details.status,
      ...(safeDetail ? { detail: safeDetail } : {}),
    }));
    work.catch(() => {});
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, REFUSAL_LOG_DEADLINE_MS);
      }),
    ]);
  } catch (err) {
    console.warn({
      event: "user_ai_provider_auth_refusal_log_failed",
      reason: err instanceof Error ? err.message : "unknown",
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function refusal(
  deps: HandlerDeps,
  action: string,
  reason: RefusalReason,
  userId: string | null,
  status: number,
  options?: { oauthProvider?: UserOAuthProviderId; detail?: string; knownSecrets?: readonly string[] },
): Promise<HandlerResult> {
  await logSanitizedRefusal(deps, {
    action,
    reason,
    userId,
    status,
    oauthProvider: options?.oauthProvider,
    detail: options?.detail,
    knownSecrets: options?.knownSecrets,
  });
  return { status, body: { error: reason } };
}

function mapAiOAuthErrorToRefusal(err: AiOAuthError): { reason: RefusalReason; status: number } {
  switch (err.code) {
    case "too_many_pending":
      return { reason: "too_many_pending", status: 429 };
    case "invalid_state":
      return { reason: "state_mismatch", status: 400 };
    case "device_expired":
      return { reason: "state_expired", status: 400 };
    case "oauth_disabled":
      return { reason: "flag_off", status: 409 };
    case "not_connected":
    case "reauth_required":
      return { reason: "not_connected", status: 409 };
    default:
      return { reason: "exchange_failed", status: 400 };
  }
}

function flowForProvider(provider: UserOAuthProviderId): string {
  return OAUTH_PROVIDER_FLOW[provider].flow;
}

function extractPastedSecrets(pasted: string): string[] {
  const secrets = new Set<string>([pasted]);
  const hashIdx = pasted.indexOf("#");
  if (hashIdx > 0) {
    secrets.add(pasted.slice(0, hashIdx));
    secrets.add(pasted.slice(hashIdx + 1));
  }
  try {
    const parsed = new URL(pasted);
    for (const [, val] of parsed.searchParams.entries()) {
      if (val) secrets.add(val);
    }
  } catch {
    const qIdx = pasted.indexOf("?");
    if (qIdx >= 0) {
      for (const [, val] of new URLSearchParams(pasted.slice(qIdx + 1)).entries()) {
        if (val) secrets.add(val);
      }
    }
  }
  return Array.from(secrets);
}

/**
 * Authenticates the caller via the verified JWT (never trusting body `user_id`
 * and refusing service-role bearer tokens), validates input, enforces flags and
 * per-isolate rate limits, and dispatches user-scope AI OAuth operations.
 */
export async function handleUserAiProviderAuth(
  req: Request,
  deps: HandlerDeps,
  parseBody: () => Promise<unknown> = () => req.json(),
): Promise<HandlerResult> {
  const authorization = req.headers.get("Authorization") ?? "";
  const token = /^Bearer\s+(\S+)$/i.exec(authorization)?.[1];
  if (!token) {
    return await refusal(deps, "unknown", "unauthenticated", null, 401);
  }
  if (token === deps.serviceRoleKey) {
    return await refusal(deps, "unknown", "service_role_token", null, 403, {
      knownSecrets: [token, deps.serviceRoleKey],
    });
  }
  const { data: authData, error: authError } = await deps.anonClient(authorization).auth.getUser();
  if (authError || !authData.user?.id) {
    return await refusal(deps, "unknown", "unauthenticated", null, 401, {
      knownSecrets: [token],
    });
  }
  const userId = authData.user.id;

  if (req.method !== "POST") {
    return await refusal(deps, "unknown", "invalid_body", userId, 405);
  }

  let rawBody: unknown;
  try {
    rawBody = await parseBody();
  } catch {
    return await refusal(deps, "unknown", "invalid_body", userId, 400);
  }

  const parsed = parseUserAuthRequest(rawBody);
  if (!parsed.ok) {
    return await refusal(deps, parsed.action, parsed.reason, userId, 400);
  }
  const request = parsed.data;

  // Unlimited actions that never require admission flags: capabilities, disconnect, cancel_device.
  if (request.action === "capabilities") {
    let policy: { enabled: boolean; allowedProviders: UserOAuthProviderId[] };
    try {
      policy = await deps.readPolicy(userId);
    } catch (err) {
      return await refusal(deps, "capabilities", "flag_read_failed", userId, 503, {
        detail: err instanceof Error ? err.message : "flag read failed",
      });
    }
    let rows: UserOAuthStatusRow[];
    try {
      rows = await deps.statuses(userId);
    } catch (err) {
      return await refusal(deps, "capabilities", "status_read_failed", userId, 503, {
        detail: err instanceof Error ? err.message : "status read failed",
      });
    }
    const providers = USER_OAUTH_PROVIDERS.map((oauthProvider) => {
      const flowMeta = OAUTH_PROVIDER_FLOW[oauthProvider];
      const row = rows.find((r) => r.oauth_provider === oauthProvider);
      return {
        oauth_provider: oauthProvider,
        provider_code: OAUTH_PROVIDER_CODE[oauthProvider],
        flow: flowMeta.flow,
        fallback_flow: flowMeta.supportsPasteFallback ? "pkce_paste" : null,
        enabled: policy.enabled && policy.allowedProviders.includes(oauthProvider),
        supports_tools: oauthProvider === "openrouter",
        connection: toConnectionView(row),
      };
    });
    return { status: 200, body: { enabled: policy.enabled, providers } };
  }

  if (request.action === "disconnect") {
    const disconnected = await deps.disconnect(request.oauth_provider, userId);
    return { status: 200, body: { disconnected } };
  }

  if (request.action === "cancel_device") {
    await deps.cancelDevice(request.oauth_provider, request.attempt, userId);
    return { status: 200, body: { cancelled: true } };
  }

  // Per-isolate rate limits before flag/DB work on bounded actions.
  const nowMs = deps.now();
  if (
    request.action === "start" ||
    request.action === "start_device" ||
    request.action === "finish" ||
    request.action === "test"
  ) {
    if (!deps.rateLimit.check(userId, request.action, 10, nowMs)) {
      return await refusal(deps, request.action, "rate_limited", userId, 429, {
        oauthProvider: request.oauth_provider,
      });
    }
  } else if (request.action === "list_models") {
    if (!deps.rateLimit.check(userId, request.action, 20, nowMs)) {
      return await refusal(deps, request.action, "rate_limited", userId, 429, {
        oauthProvider: request.oauth_provider,
      });
    }
  }

  // Connected-row actions: test & list_models.
  if (request.action === "test" || request.action === "list_models") {
    let rows: UserOAuthStatusRow[];
    try {
      rows = await deps.statuses(userId);
    } catch (err) {
      return await refusal(deps, request.action, "status_read_failed", userId, 503, {
        oauthProvider: request.oauth_provider,
        detail: err instanceof Error ? err.message : "status read failed",
      });
    }
    const row = rows.find((r) => r.oauth_provider === request.oauth_provider);
    if (!row || row.status !== "connected") {
      return await refusal(deps, request.action, "not_connected", userId, 409, {
        oauthProvider: request.oauth_provider,
      });
    }
    try {
      if (request.action === "test") {
        const outcome = await deps.testConnection(request.oauth_provider, userId, request.model_id);
        return { status: 200, body: outcome };
      }
      const listResult = await deps.listModels(request.oauth_provider, userId, row.revision);
      return { status: 200, body: listResult };
    } catch (cause) {
      if (cause instanceof AiOAuthError) {
        const mapped = mapAiOAuthErrorToRefusal(cause);
        return await refusal(deps, request.action, mapped.reason, userId, mapped.status, {
          oauthProvider: request.oauth_provider,
          detail: cause.message,
        });
      }
      return await refusal(deps, request.action, "exchange_failed", userId, 503, {
        oauthProvider: request.oauth_provider,
        detail: cause instanceof Error ? cause.message : "upstream request failed",
      });
    }
  }

  // Admission-gated actions: start, finish, start_device, poll.
  let policy: { enabled: boolean; allowedProviders: UserOAuthProviderId[] };
  try {
    policy = await deps.readPolicy(userId);
  } catch (err) {
    return await refusal(deps, request.action, "flag_read_failed", userId, 503, {
      oauthProvider: request.oauth_provider,
      detail: err instanceof Error ? err.message : "flag read failed",
    });
  }
  if (!policy.enabled) {
    return await refusal(deps, request.action, "flag_off", userId, 409, {
      oauthProvider: request.oauth_provider,
    });
  }
  if (!policy.allowedProviders.includes(request.oauth_provider)) {
    return await refusal(deps, request.action, "provider_disabled", userId, 409, {
      oauthProvider: request.oauth_provider,
    });
  }

  switch (request.action) {
    case "start": {
      if (!isPkceOAuthProvider(request.oauth_provider)) {
        return await refusal(deps, "start", "unknown_provider", userId, 400, {
          oauthProvider: request.oauth_provider,
        });
      }
      try {
        const { authorizeUrl } = await deps.start(request.oauth_provider, userId);
        const flow = request.oauth_provider === "openrouter" ? "pkce_callback" : "pkce_paste";
        return { status: 200, body: { authorize_url: authorizeUrl, flow } };
      } catch (cause) {
        if (cause instanceof AiOAuthError) {
          const mapped = mapAiOAuthErrorToRefusal(cause);
          return await refusal(deps, "start", mapped.reason, userId, mapped.status, {
            oauthProvider: request.oauth_provider,
            detail: cause.message,
          });
        }
        throw cause;
      }
    }

    case "finish": {
      const pastedSecrets = extractPastedSecrets(request.pasted);
      if (!isPkceOAuthProvider(request.oauth_provider)) {
        return await refusal(deps, "finish", "unknown_provider", userId, 400, {
          oauthProvider: request.oauth_provider,
          knownSecrets: pastedSecrets,
        });
      }
      try {
        const { accountLabel } = await deps.finish(request.oauth_provider, request.pasted, userId);
        let connection: UserOAuthConnectionView | null = null;
        try {
          const rows = await deps.statuses(userId);
          connection = toConnectionView(rows.find((r) => r.oauth_provider === request.oauth_provider));
        } catch {
          // Fallback view if status reread fails right after atomic save.
        }
        if (!connection) {
          connection = {
            status: "connected",
            account_label: accountLabel ?? null,
            expires_at: null,
            connected_at: new Date(deps.now()).toISOString(),
          };
        }
        return { status: 200, body: { connection } };
      } catch (cause) {
        if (cause instanceof AiOAuthError) {
          const mapped = mapAiOAuthErrorToRefusal(cause);
          return await refusal(deps, "finish", mapped.reason, userId, mapped.status, {
            oauthProvider: request.oauth_provider,
            detail: cause.message,
            knownSecrets: pastedSecrets,
          });
        }
        throw cause;
      }
    }

    case "start_device": {
      if (!isDeviceAuthProvider(request.oauth_provider)) {
        return await refusal(deps, "start_device", "unknown_provider", userId, 400, {
          oauthProvider: request.oauth_provider,
        });
      }
      try {
        const started = await deps.startDevice(request.oauth_provider, userId);
        return {
          status: 200,
          body: {
            attempt: started.attemptId,
            verification_uri: started.verificationUri,
            user_code: started.userCode,
            interval: started.intervalSec,
            expires_at: started.expiresAt,
            flow: flowForProvider(request.oauth_provider),
          },
        };
      } catch (cause) {
        if (cause instanceof AiOAuthError) {
          const mapped = mapAiOAuthErrorToRefusal(cause);
          return await refusal(deps, "start_device", mapped.reason, userId, mapped.status, {
            oauthProvider: request.oauth_provider,
            detail: cause.message,
          });
        }
        throw cause;
      }
    }

    case "poll": {
      if (!isDeviceAuthProvider(request.oauth_provider)) {
        return await refusal(deps, "poll", "unknown_provider", userId, 400, {
          oauthProvider: request.oauth_provider,
          knownSecrets: [request.attempt],
        });
      }
      try {
        const outcome = await deps.pollDevice(request.oauth_provider, request.attempt, userId);
        if (outcome.status === "connected") {
          let connection: UserOAuthConnectionView | null = null;
          try {
            const rows = await deps.statuses(userId);
            connection = toConnectionView(rows.find((r) => r.oauth_provider === request.oauth_provider));
          } catch {
            // Fallback view if status reread fails right after atomic save.
          }
          if (!connection) {
            connection = {
              status: "connected",
              account_label: outcome.accountLabel ?? null,
              expires_at: null,
              connected_at: new Date(deps.now()).toISOString(),
            };
          }
          return { status: 200, body: { status: "connected", connection } };
        }
        if (outcome.status === "expired" || outcome.status === "denied") {
          await logSanitizedRefusal(deps, {
            action: "poll",
            reason: outcome.status === "expired" ? "state_expired" : "exchange_failed",
            userId,
            oauthProvider: request.oauth_provider,
            status: 200,
            knownSecrets: [request.attempt],
          });
          return {
            status: 200,
            body: { status: outcome.status, message: sanitizeErrorCode(outcome.message) ?? outcome.status },
          };
        }
        return { status: 200, body: { status: "pending", interval: outcome.intervalSec } };
      } catch (cause) {
        if (cause instanceof AiOAuthError) {
          if (cause.code === "poll_too_fast") {
            return { status: 200, body: { status: "slow_down" } };
          }
          const mapped = mapAiOAuthErrorToRefusal(cause);
          return await refusal(deps, "poll", mapped.reason, userId, mapped.status, {
            oauthProvider: request.oauth_provider,
            detail: cause.message,
            knownSecrets: [request.attempt],
          });
        }
        throw cause;
      }
    }
  }
}
