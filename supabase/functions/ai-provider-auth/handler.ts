import { z } from "npm:zod@3.23.8";
import {
  isPkceOAuthProvider,
  OAUTH_PROVIDER_CODE,
  OAUTH_PROVIDER_FLOW,
  type OAuthProviderId,
} from "../_shared/aiOAuth/clients.ts";
import { AiOAuthError } from "../_shared/aiOAuth/errors.ts";
import type { DevicePollStatusResult } from "../_shared/aiOAuth/loginFlow.ts";

export interface Caller {
  userId: string;
}

export interface OAuthStatusRow {
  oauth_provider: string;
  provider_code: string;
  status: string;
  account_label: string | null;
  expires_at: string | null;
}

export interface ModelListSnapshot {
  models: string[];
  syncedAt: string | null;
  error: string | null;
}

/** Everything the handler touches, injected so the boundary stays testable. */
export interface HandlerDeps {
  isAdmin(userId: string): Promise<boolean>;
  oauthEnabled(): Promise<boolean>;
  listModels(oauthProvider: string): string[];
  listModelsWithStatus?(
    oauthProvider: OAuthProviderId,
    connected: boolean,
    forceRefresh?: boolean,
  ): Promise<ModelListSnapshot>;
  /** The ai_providers row: its display name and the admin's on/off switch. */
  providerInfo(providerCode: string): Promise<{ name: string | null; active: boolean }>;
  /**
   * Whether the provider also carries an API key (the env var its ai_providers
   * row names, or a saved provider_api_keys row). Null when the status could
   * not be read: only the server can see the env var, so the browser asks here
   * instead of guessing.
   */
  providerHasApiKey(providerCode: string): Promise<boolean | null>;
  statuses(): Promise<OAuthStatusRow[]>;
  start(provider: OAuthProviderId, userId: string): Promise<{ authorizeUrl: string }>;
  finish(provider: OAuthProviderId, pasted: string, userId: string): Promise<{ accountLabel: string | null }>;
  startDevice?(
    provider: OAuthProviderId,
    userId: string,
  ): Promise<{
    attemptId: string;
    verificationUri: string;
    userCode: string | null;
    intervalSec: number;
    expiresAt: string;
  }>;
  pollDevice?(
    provider: OAuthProviderId,
    attemptId: string,
    userId: string,
  ): Promise<DevicePollStatusResult>;
  onConnected?(provider: OAuthProviderId): Promise<void>;
  disconnect(provider: OAuthProviderId): Promise<void>;
  test(provider: OAuthProviderId, modelId: string): Promise<{ ok: boolean; latency_ms: number; error?: string }>;
  logRefusal(details: { action: string; reason: string; userId: string | null }): Promise<void>;
}

const OAuthProviderSchema = z.enum([
  "anthropic",
  "openai-codex",
  "openrouter",
  "kimi-coding",
  "minimax-code",
  "zai-coding",
]);

const RequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("capabilities"), refresh_models: z.boolean().optional() }),
  z.object({ action: z.literal("start"), oauth_provider: OAuthProviderSchema }),
  z.object({
    action: z.literal("finish"),
    oauth_provider: OAuthProviderSchema,
    pasted: z.string().min(1).max(4096),
  }),
  z.object({ action: z.literal("start_device"), oauth_provider: OAuthProviderSchema }),
  z.object({
    action: z.literal("poll"),
    oauth_provider: OAuthProviderSchema,
    attempt_id: z.string().min(1).max(128),
  }),
  z.object({ action: z.literal("disconnect"), oauth_provider: OAuthProviderSchema }),
  z.object({
    action: z.literal("test"),
    oauth_provider: OAuthProviderSchema,
    model_id: z.string().min(1).max(120),
  }),
]);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function logSanitizedRefusal(
  deps: HandlerDeps,
  action: string,
  reason: string,
  userId: string | null,
): Promise<void> {
  // Sanitized operational event only: action + reason, never credentials.
  try {
    await deps.logRefusal({ action, reason, userId });
  } catch (logError) {
    console.warn({ event: "ai_provider_auth_refusal_log_failed", reason: logError instanceof Error ? logError.message : "unknown" });
  }
}

async function refusal(
  deps: HandlerDeps,
  action: string,
  reason: string,
  userId: string | null,
  status: number,
): Promise<Response> {
  await logSanitizedRefusal(deps, action, reason, userId);
  return json({ error: reason }, status);
}

/**
 * The provider's API key status. A failed key read is not a missing key, so
 * the status stays unknown (null) and the provider keeps its place in the
 * admin's API-key group instead of vanishing from the picker.
 */
async function apiKeyStatus(deps: HandlerDeps, providerCode: string): Promise<boolean | null> {
  try {
    return await deps.providerHasApiKey(providerCode);
  } catch (error) {
    console.warn({
      event: "ai_provider_auth_key_status_failed",
      provider_code: providerCode,
      error: error instanceof Error ? error.message : "unknown",
    });
    return null;
  }
}

export async function handle(body: unknown, caller: Caller, deps: HandlerDeps): Promise<Response> {
  const parsed = RequestSchema.safeParse(body);
  if (!parsed.success) return json({ error: "invalid_request" }, 400);
  const request = parsed.data;
  const { userId } = caller;

  // The admin check runs first for every action (ARCHITECTURE §39): a non-admin
  // may not even learn whether the flag is on.
  if (!(await deps.isAdmin(userId))) {
    return refusal(deps, request.action, "not_admin", userId, 403);
  }

  if (request.action === "capabilities") {
    const [statuses, enabled] = await Promise.all([deps.statuses(), deps.oauthEnabled()]);
    const entries = Object.entries(OAUTH_PROVIDER_CODE) as Array<[OAuthProviderId, string]>;
    const providers = await Promise.all(
      entries.map(async ([oauthProvider, providerCode]) => {
        const flowMeta = OAUTH_PROVIDER_FLOW[oauthProvider];
        const row = statuses.find((s) => s.oauth_provider === oauthProvider);
        const status = row?.status ?? "not_connected";
        // When the feature flag is off, never trigger token refresh, provider
        // `/models` calls, or catalogue writes: pass connected=false so only
        // cached/fallback models are returned.
        const allowLiveModels = enabled && status === "connected";
        const forceRefreshModels = enabled && request.refresh_models === true;
        const [info, hasApiKey, modelSnapshot] = await Promise.all([
          deps.providerInfo(providerCode),
          apiKeyStatus(deps, providerCode),
          deps.listModelsWithStatus
            ? deps.listModelsWithStatus(oauthProvider, allowLiveModels, forceRefreshModels).catch(
              (err): ModelListSnapshot => ({
                models: deps.listModels(oauthProvider),
                syncedAt: null,
                error: err instanceof Error ? err.message : "Model listing failed",
              }),
            )
            : Promise.resolve<ModelListSnapshot>({
              models: deps.listModels(oauthProvider),
              syncedAt: null,
              error: null,
            }),
        ]);
        return {
          provider_code: providerCode,
          oauth_provider: oauthProvider,
          name: info.name,
          active: info.active,
          status,
          account_label: row?.account_label ?? null,
          expires_at: row?.expires_at ?? null,
          models: modelSnapshot.models,
          models_synced_at: modelSnapshot.syncedAt,
          models_error: modelSnapshot.error,
          flow: flowMeta.flow,
          supports_paste_fallback: flowMeta.supportsPasteFallback,
          has_api_key: hasApiKey,
        };
      }),
    );
    return json({ enabled, providers });
  }

  if (request.action === "disconnect") {
    // Disconnect works regardless of the flag: an admin must always be able to
    // remove a stored credential.
    await deps.disconnect(request.oauth_provider);
    return json({ status: "not_connected" });
  }

  // start / finish / start_device / poll / test drive the subscription pathway,
  // which only exists while the flag is on.
  if (!(await deps.oauthEnabled())) {
    return refusal(deps, request.action, "oauth_disabled", userId, 409);
  }

  switch (request.action) {
    case "start": {
      if (!isPkceOAuthProvider(request.oauth_provider)) {
        return refusal(deps, "start", "oauth_unsupported_provider", userId, 400);
      }
      const { authorizeUrl } = await deps.start(request.oauth_provider, userId);
      const pkceFlow = request.oauth_provider === "openrouter" ? "pkce_callback" : "pkce_paste";
      return json({ authorize_url: authorizeUrl, flow: pkceFlow });
    }
    case "finish": {
      if (!isPkceOAuthProvider(request.oauth_provider)) {
        return refusal(deps, "finish", "oauth_unsupported_provider", userId, 400);
      }
      try {
        const { accountLabel } = await deps.finish(request.oauth_provider, request.pasted, userId);
        await deps.onConnected?.(request.oauth_provider).catch(() => {});
        return json({ status: "connected", account_label: accountLabel });
      } catch (cause) {
        // The stable code only: the error message can quote provider output.
        if (cause instanceof AiOAuthError) return refusal(deps, "finish", cause.code, userId, 400);
        throw cause;
      }
    }
    case "start_device": {
      if (!deps.startDevice) {
        return refusal(deps, "start_device", "oauth_unsupported_provider", userId, 400);
      }
      try {
        const started = await deps.startDevice(request.oauth_provider, userId);
        return json({
          attempt_id: started.attemptId,
          verification_uri: started.verificationUri,
          user_code: started.userCode,
          interval_sec: started.intervalSec,
          expires_at: started.expiresAt,
        });
      } catch (cause) {
        if (cause instanceof AiOAuthError) return refusal(deps, "start_device", cause.code, userId, 400);
        throw cause;
      }
    }
    case "poll": {
      if (!deps.pollDevice) {
        return refusal(deps, "poll", "oauth_unsupported_provider", userId, 400);
      }
      try {
        const outcome = await deps.pollDevice(request.oauth_provider, request.attempt_id, userId);
        if (outcome.status === "connected") {
          await deps.onConnected?.(request.oauth_provider).catch(() => {});
          return json({ status: "connected", account_label: outcome.accountLabel });
        }
        if (outcome.status === "expired" || outcome.status === "denied") {
          await logSanitizedRefusal(deps, "poll", outcome.status, userId);
          return json({ status: outcome.status, message: outcome.message });
        }
        return json({ status: outcome.status, interval_sec: outcome.intervalSec });
      } catch (cause) {
        if (cause instanceof AiOAuthError) {
          const status = cause.code === "poll_too_fast" ? 429 : 400;
          return refusal(deps, "poll", cause.code, userId, status);
        }
        throw cause;
      }
    }
    case "test": {
      const result = await deps.test(request.oauth_provider, request.model_id);
      return json(result);
    }
  }
}
