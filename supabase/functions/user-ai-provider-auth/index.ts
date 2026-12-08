import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  AI_USER_OAUTH_REAUTH_REQUIRED,
  redactProviderError,
  sanitizeErrorCode,
} from "../_shared/ai-routing-errors.ts";
import { type AiRoutingAdmin, markUserOAuthReauth } from "../_shared/ai-user-routing.ts";
import { OAUTH_PROVIDER_CODE, type UserOAuthProviderId } from "../_shared/aiOAuth/clients.ts";
import {
  defaultCredentialDeps,
  forceRefreshOAuthCredential,
  getFreshOAuthCredential,
} from "../_shared/aiOAuth/credentials.ts";
import { AiOAuthError } from "../_shared/aiOAuth/errors.ts";
import { readUserAiOAuthPolicy, type OAuthFlagAdmin } from "../_shared/aiOAuth/flag.ts";
import {
  cancelDeviceLogin,
  finishLogin,
  pollDeviceLogin,
  startDeviceLogin,
  startLogin,
} from "../_shared/aiOAuth/loginFlow.ts";
import { fallbackOAuthModels, listUserProviderModels } from "../_shared/aiOAuth/models.ts";
import { callPiOAuth, defaultPiCallDeps } from "../_shared/aiOAuth/piCall.ts";
import {
  handleRestrictedCorsOptions,
  restrictedErrorResponse,
  restrictedJsonResponse,
} from "../_shared/cors.ts";
import {
  createUserAuthRateLimiter,
  type HandlerDeps,
  handleUserAiProviderAuth,
  type UserOAuthStatusRow,
} from "./handler.ts";

const rateLimit = createUserAuthRateLimiter();

const DEFAULT_TEST_MODELS: Record<UserOAuthProviderId, string> = {
  anthropic: "claude-sonnet-4-5",
  "openai-codex": "gpt-5.2-codex",
  openrouter: "openai/gpt-4o-mini",
  "kimi-coding": "kimi-for-coding",
  "minimax-code": "MiniMax-M2.7",
  "zai-coding": "glm-4.7",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return handleRestrictedCorsOptions(req);

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ||
    Deno.env.get("SUPABASE_PUBLISHABLE_KEY")!;

  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(25_000)]);
  const boundedFetch: typeof fetch = (input, init) =>
    fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });

  // Refresh settlement and unstarted lease cleanup run on an independent
  // client so client disconnect or request deadline expiry cannot abort a
  // Vault save after an upstream token rotation has already succeeded.
  const settlementFetch: typeof fetch = (input, init) => {
    const deadline = AbortSignal.timeout(30_000);
    return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline });
  };

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    global: { fetch: boundedFetch },
  });
  const settlementAdmin = createClient(supabaseUrl, serviceRoleKey, {
    global: { fetch: settlementFetch },
  });

  const deps: HandlerDeps = {
    serviceRoleKey,
    anonClient: (authorization) =>
      createClient(supabaseUrl, anonKey, {
        global: { headers: { Authorization: authorization }, fetch: boundedFetch },
        auth: { persistSession: false, autoRefreshToken: false },
      }),
    now: Date.now,
    rateLimit,
    readPolicy: (userId) => readUserAiOAuthPolicy(admin as unknown as OAuthFlagAdmin, userId, signal),
    statuses: async (userId) => {
      const { data, error } = await admin.rpc("get_user_ai_oauth_statuses", {
        p_user_id: userId,
      }).abortSignal(signal);
      if (error) throw new Error("User OAuth status read failed");
      return (data ?? []) as UserOAuthStatusRow[];
    },
    start: (provider, userId) =>
      startLogin(
        { admin: admin as never, fetch: boundedFetch, now: Date.now, scope: { kind: "user", userId } },
        provider,
        userId,
      ),
    finish: (provider, pasted, userId) =>
      finishLogin(
        { admin: admin as never, fetch: boundedFetch, now: Date.now, scope: { kind: "user", userId } },
        provider,
        pasted,
        userId,
      ),
    startDevice: (provider, userId) =>
      startDeviceLogin(
        { admin: admin as never, fetch: boundedFetch, now: Date.now, scope: { kind: "user", userId } },
        provider,
        userId,
      ),
    pollDevice: (provider, attemptId, userId) =>
      pollDeviceLogin(
        { admin: admin as never, fetch: boundedFetch, now: Date.now, scope: { kind: "user", userId } },
        provider,
        attemptId,
        userId,
      ),
    cancelDevice: (provider, attemptId, userId) =>
      cancelDeviceLogin(
        { admin: admin as never, scope: { kind: "user", userId } },
        provider,
        userId,
        attemptId,
      ),
    disconnect: async (provider, userId) => {
      const { data, error } = await admin.rpc("delete_user_ai_oauth_connection", {
        p_user_id: userId,
        p_oauth_provider: provider,
      }).abortSignal(signal);
      if (error) throw new Error("User OAuth disconnect failed");
      return data === true;
    },
    listModels: async (provider, userId, revision) => {
      const credDeps = {
        ...defaultCredentialDeps(settlementAdmin as never, settlementFetch),
        scope: { kind: "user" as const, userId },
      };
      const { apiKey } = await getFreshOAuthCredential(credDeps, provider, signal);
      return await listUserProviderModels(provider, apiKey, boundedFetch, signal, {
        userId,
        revisionOrUpdatedAt: revision,
      });
    },
    testConnection: async (provider, userId, requestedModel) => {
      const credDeps = {
        ...defaultCredentialDeps(settlementAdmin as never, settlementFetch),
        scope: { kind: "user" as const, userId },
      };
      let currentKey = "";
      let sentRevision: number | null = null;
      try {
        const cred = await getFreshOAuthCredential(credDeps, provider, signal);
        currentKey = cred.apiKey;
        sentRevision = cred.revision;
        let model = requestedModel ?? fallbackOAuthModels(provider)[0]?.id;
        if (!model) {
          const listed = await listUserProviderModels(provider, currentKey, boundedFetch, signal, {
            userId,
            revisionOrUpdatedAt: sentRevision ?? 0,
          });
          model = listed.models[0]?.id ?? DEFAULT_TEST_MODELS[provider];
        }

        const runProbe = async (key: string): Promise<{ ok: boolean; status: number; message?: string }> => {
          if (provider === "openrouter") {
            const res = await boundedFetch("https://openrouter.ai/api/v1/chat/completions", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
                "HTTP-Referer": "https://postora.cloud",
                "X-Title": "Postora",
              },
              body: JSON.stringify({
                model,
                messages: [{ role: "user", content: "Reply with OK" }],
                max_tokens: 16,
              }),
              redirect: "error",
              signal,
            });
            const bodyText = await res.text().catch(() => "");
            return { ok: res.ok, status: res.status, message: bodyText };
          }
          const piRes = await callPiOAuth(
            defaultPiCallDeps({ allowedModels: { [provider]: [model] } }),
            provider,
            model,
            { messages: [{ role: "user", content: "Reply with OK" }] },
            key,
            20_000,
            signal,
            { scope: "user" },
          );
          if (piRes.ok) return { ok: true, status: piRes.status };
          const upstreamHeader = piRes.headers.get("x-oauth-upstream-status");
          const status = upstreamHeader && /^\d{3}$/.test(upstreamHeader)
            ? Number(upstreamHeader)
            : piRes.status;
          const bodyText = await piRes.text().catch(() => "");
          return { ok: false, status, message: piRes.headers.get("x-oauth-error-detail") ?? bodyText };
        };

        let probe = await runProbe(currentKey);
        if ((probe.status === 401 || probe.status === 403) && sentRevision !== null) {
          const refreshed = await forceRefreshOAuthCredential(credDeps, provider, sentRevision, signal);
          if (refreshed.refreshed) {
            sentRevision = refreshed.revision ?? sentRevision;
            currentKey = refreshed.apiKey;
            probe = await runProbe(currentKey);
          }
        }
        if ((probe.status === 401 || probe.status === 403) && sentRevision !== null) {
          await markUserOAuthReauth(
            settlementAdmin as unknown as AiRoutingAdmin,
            userId,
            OAUTH_PROVIDER_CODE[provider],
            sentRevision,
            AI_USER_OAUTH_REAUTH_REQUIRED,
          );
          return { ok: false, model, error: AI_USER_OAUTH_REAUTH_REQUIRED };
        }
        if (!probe.ok) {
          return {
            ok: false,
            model,
            error: redactProviderError(probe.message || `HTTP ${probe.status}`, currentKey, 200),
          };
        }
        return { ok: true, model };
      } catch (cause) {
        const code = cause instanceof AiOAuthError ? cause.code : "test_failed";
        return { ok: false, error: code };
      }
    },
    logRefusal: async ({ action, reason, userId, oauthProvider, status, detail }) => {
      const { error } = await settlementAdmin.from("system_logs").insert({
        level: "warn",
        category: "ai",
        source: "user-ai-provider-auth",
        message: "refused",
        user_id: userId,
        metadata: {
          action,
          reason: sanitizeErrorCode(reason) ?? "refused",
          status,
          ...(oauthProvider ? { oauth_provider: oauthProvider } : {}),
          ...(detail ? { detail: redactProviderError(detail, "", 300) } : {}),
        },
      }).abortSignal(AbortSignal.timeout(250));
      if (error) console.warn({ event: "user_ai_provider_auth_log_failed", action, reason });
    },
  };

  try {
    const result = await handleUserAiProviderAuth(req, deps, () => req.json());
    return restrictedJsonResponse(req, result.body, result.status);
  } catch (cause) {
    console.warn({
      event: "user_ai_provider_auth_failed",
      reason: redactProviderError(cause instanceof Error ? cause.message : "unknown", serviceRoleKey, 300),
    });
    return restrictedErrorResponse(req, "Internal error", 500);
  }
});
