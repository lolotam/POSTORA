import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { authenticateCaller } from "../_shared/auth-helper.ts";
import {
  handleRestrictedCorsOptions,
  restrictedCorsHeaders,
  restrictedErrorResponse,
  restrictedJsonResponse,
} from "../_shared/cors.ts";
import { callPiOAuth, defaultPiCallDeps } from "../_shared/aiOAuth/piCall.ts";
import { defaultCredentialDeps, getFreshOAuthCredential } from "../_shared/aiOAuth/credentials.ts";
import {
  cancelDeviceLogin,
  cancelPendingProviderLogins,
  finishLogin,
  pollDeviceLogin,
  startDeviceLogin,
  startLogin,
} from "../_shared/aiOAuth/loginFlow.ts";
import {
  fallbackOAuthModels,
  listOAuthModelsWithStatus,
  resolveOAuthModelsForTest,
} from "../_shared/aiOAuth/models.ts";
import { redactProviderError, sanitizeErrorCode } from "../_shared/ai-routing-errors.ts";
import { isAiProviderOAuthEnabled } from "../_shared/aiOAuth/flag.ts";
import { AiOAuthError } from "../_shared/aiOAuth/errors.ts";
import { type OAuthProviderId } from "../_shared/aiOAuth/clients.ts";
import { handle, type HandlerDeps, type ModelListSnapshot, type OAuthStatusRow } from "./handler.ts";
import { resolveProviderKey } from "../_shared/providerKeys.ts";
import type { RowReader } from "../_shared/providerEndpoint.ts";

// This function authenticates in-handler via authenticateCaller and keeps the
// gateway's JWT verification, exactly like higgsfield-oauth
// (supabase/config.toml [functions.higgsfield-oauth] verify_jwt = true).
// The matching [functions.ai-provider-auth] verify_jwt = true entry is in
// config.toml, so the two stay in lockstep.

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return handleRestrictedCorsOptions(req);
  if (req.method !== "POST") return restrictedErrorResponse(req, "Method not allowed", 405);

  let caller: { userId: string };
  try {
    caller = await authenticateCaller(req);
  } catch {
    return restrictedErrorResponse(req, "Unauthorized", 401);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  // Service role only: the connection table and RPCs are revoked from every
  // other role, so the browser can never read a credential (spec §8).
  const admin = createClient(supabaseUrl, serviceKey);

  const loginDeps = { admin: admin as never, fetch: globalThis.fetch, now: () => Date.now() };

  const listModelsWithStatus = (
    oauthProvider: OAuthProviderId,
    connected: boolean,
    forceRefresh = false,
  ): Promise<ModelListSnapshot> =>
    listOAuthModelsWithStatus(
      {
        admin: admin as never,
        getAccessToken: async (provider) => {
          const credentials = defaultCredentialDeps(admin as never);
          return (await getFreshOAuthCredential(credentials, provider)).apiKey;
        },
        fetchImpl: globalThis.fetch,
        errorCodeFrom: (cause) => (cause instanceof AiOAuthError ? cause.code : "model_list_failed"),
      },
      oauthProvider,
      connected,
      forceRefresh,
    );

  const deps: HandlerDeps = {
    isAdmin: async (userId) => {
      const { data, error } = await admin.from("user_roles")
        .select("role").eq("user_id", userId).eq("role", "admin").maybeSingle();
      return !error && !!data;
    },
    oauthEnabled: async () => isAiProviderOAuthEnabled(admin as never),
    listModels: (oauthProvider) => fallbackOAuthModels(oauthProvider as OAuthProviderId).map((m) => m.id),
    listModelsWithStatus,
    providerInfo: async (providerCode) => {
      const { data, error } = await admin.from("ai_providers")
        .select("name, is_active").eq("provider_code", providerCode).maybeSingle();
      if (error) throw new Error("AI provider read failed");
      return {
        name: (data?.name as string | undefined) ?? null,
        active: data?.is_active === true,
      };
    },
    providerHasApiKey: async (providerCode) => {
      // The same resolver the inference path uses: the saved provider_api_keys
      // row first, then the env var the ai_providers row names.
      const key = await resolveProviderKey(admin as unknown as RowReader, providerCode);
      return Boolean(key);
    },
    statuses: async () => {
      // A failed read must not look like "nothing connected": the admin would
      // see every subscription as disconnected. Throwing surfaces a 500.
      const { data, error } = await admin.rpc("get_ai_oauth_statuses");
      if (error) throw new Error("OAuth status read failed");
      return (data ?? []) as OAuthStatusRow[];
    },
    start: (provider: OAuthProviderId, userId) => startLogin(loginDeps, provider, userId),
    finish: (provider: OAuthProviderId, pasted: string, userId) =>
      finishLogin(loginDeps, provider, pasted, userId),
    startDevice: (provider: OAuthProviderId, userId) => startDeviceLogin(loginDeps, provider, userId),
    pollDevice: (provider: OAuthProviderId, attemptId: string, userId) =>
      pollDeviceLogin(loginDeps, provider, attemptId, userId),
    cancelDevice: (provider: OAuthProviderId, attemptId, userId) =>
      cancelDeviceLogin(loginDeps, provider, userId, attemptId),
    onConnected: async (provider: OAuthProviderId) => {
      await listModelsWithStatus(provider, true, true);
    },
    scheduleBackground: (work) => {
      const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: (promise: Promise<unknown>) => void } }).EdgeRuntime;
      if (typeof runtime?.waitUntil === "function") runtime.waitUntil(work);
    },
    disconnect: async (provider) => {
      // Cancel pending and in-exchange oauth_states rows first as defense in
      // depth; delete_ai_oauth_connection also acquires the per-provider
      // advisory lock shared with consume_state_and_save_ai_oauth_credentials
      // and deletes platform oauth_states rows in the same SQL transaction as
      // removing the connection row and Vault secret.
      await cancelPendingProviderLogins(loginDeps, provider);
      // Reporting not_connected after a failed delete would leave a live
      // credential the admin believes is gone.
      const { error } = await admin.rpc("delete_ai_oauth_connection", { p_oauth_provider: provider });
      if (error) throw new Error("OAuth disconnect failed");
    },
    test: async (provider, modelId) => {
      const startedAt = Date.now();
      try {
        const credentials = defaultCredentialDeps(admin as never);
        const { apiKey } = await getFreshOAuthCredential(credentials, provider);
        const allowedModels = await resolveOAuthModelsForTest(admin as never, provider, modelId, {
          apiKey,
          fetchImpl: globalThis.fetch,
        });
        // Eligibility is decided before any provider I/O: a model the catalogue
        // no longer permits must never reach inference, not even to be refused there.
        if (!allowedModels.some((m) => m.id === modelId)) {
          return { ok: false, latency_ms: Date.now() - startedAt, error: "model_not_allowed" };
        }
        const response = await callPiOAuth(
          defaultPiCallDeps({ allowedModels: { [provider]: allowedModels } }),
          provider,
          modelId,
          { messages: [{ role: "user", content: "Reply with OK" }] },
          apiKey,
          20_000,
        );
        const latency_ms = Date.now() - startedAt;
        if (!response.ok) {
          // callPiOAuth already redacted the provider text against the api key.
          // Surface the sanitized message only, never the raw envelope.
          const headerDetail = response.headers.get("x-oauth-error-detail");
          const raw = await response.text().catch(() => "");
          let message = headerDetail ?? raw;
          try {
            const parsed = JSON.parse(raw) as { error?: { message?: string; code?: string } };
            if (typeof parsed.error?.message === "string") message = parsed.error.message;
            else if (headerDetail) message = headerDetail;
            else {
              const safeCode = sanitizeErrorCode(parsed.error?.code, apiKey);
              if (safeCode) message = safeCode;
            }
          } catch {
            // Not JSON: fall through to shared sanitization.
          }
          return { ok: false, latency_ms, error: redactProviderError(message, apiKey, 300) };
        }
        return { ok: true, latency_ms };
      } catch (cause) {
        // The credential error codes are stable and safe to surface; anything
        // else stays generic and carries no token.
        const code = cause instanceof AiOAuthError ? cause.code : "test_failed";
        return {
          ok: false,
          latency_ms: Date.now() - startedAt,
          error: code,
        };
      }
    },
    logRefusal: async ({ action, reason, userId }) => {
      const { error } = await admin.from("system_logs").insert({
        level: "warn",
        category: "ai",
        source: "ai-provider-auth",
        message: "refused",
        user_id: userId,
        metadata: { action, reason: sanitizeErrorCode(reason) ?? "refused" },
      }).abortSignal(AbortSignal.timeout(250));
      if (error) console.warn({ event: "ai_provider_auth_log_failed", action, reason });
    },
  };

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return restrictedJsonResponse(req, { error: "invalid_json" }, 400);
  }

  try {
    const response = await handle(body, { userId: caller.userId }, deps);
    return new Response(response.body, {
      status: response.status,
      headers: { ...restrictedCorsHeaders(req), "content-type": "application/json" },
    });
  } catch (cause) {
    console.warn({
      event: "ai_provider_auth_failed",
      reason: redactProviderError(cause instanceof Error ? cause.message : "unknown", "", 300),
    });
    return restrictedErrorResponse(req, "Internal error", 500);
  }
});
