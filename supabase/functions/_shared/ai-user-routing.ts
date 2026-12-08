import type { AiTier, AiTierResult } from "./ai-fallback.ts";
import {
  AI_USER_KEY_INVALID,
  AI_USER_OAUTH_REAUTH_REQUIRED,
  ProviderHttpError,
  redactProviderError,
  USER_MODEL_ID_REGEX,
} from "./ai-routing-errors.ts";
import { oauthProviderForCode, USER_OAUTH_PROVIDERS } from "./aiOAuth/clients.ts";
import { readUserAiOAuthPolicy, type OAuthFlagAdmin } from "./aiOAuth/flag.ts";

export const USER_PROVIDER_CODES = [
  "openai",
  "claude",
  "gemini",
  "openrouter",
  "moonshot",
  "zai",
  "minimax",
] as const;

export type UserProviderCode = typeof USER_PROVIDER_CODES[number];

interface DbResult {
  data: unknown;
  error: unknown;
}
interface AbortableResult extends PromiseLike<DbResult> {
  abortSignal?(signal: AbortSignal): PromiseLike<DbResult>;
}
interface Query extends PromiseLike<DbResult> {
  abortSignal?(signal: AbortSignal): Query;
  eq(column: string, value: unknown): Query;
  in(column: string, values: readonly string[]): Query;
  maybeSingle(): PromiseLike<DbResult>;
}
export interface AiRoutingAdmin {
  from(table: string): {
    select(columns: string): Query;
    update(values: Record<string, unknown>): Query;
  };
  rpc(name: string, args: Record<string, unknown>): AbortableResult;
}
export interface UserAiRoute {
  mode: "postora_only" | "user_first" | "user_only";
  userTier?: AiTier & { credentialSource: "user" };
  allowPlatformFallback: boolean;
  reason?:
    | "flag_off"
    | "no_preference"
    | "user_key_missing"
    | "user_oauth_missing"
    | "user_oauth_reauth_required"
    | "user_oauth_disabled";
  /** The key row's updated_at at read time; markUserKeyInvalid matches on it. */
  fetchedAt?: string;
  /** The OAuth row's revision at read time; markUserOAuthReauth matches on it. */
  oauthRevision?: number;
}
function row(value: unknown): Record<string, unknown> | null {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid AI routing response");
  }
  return value as Record<string, unknown>;
}

export async function resolveUserAiRoute(
  admin: AiRoutingAdmin,
  userId: string,
  capability: "chat" | "agent",
  signal?: AbortSignal,
): Promise<UserAiRoute> {
  const bounded = (query: Query) => signal && query.abortSignal ? query.abortSignal(signal) : query;
  signal?.throwIfAborted();
  const global = await bounded(admin.from("app_settings").select("value").eq(
    "key",
    "feature_byok_providers",
  )).maybeSingle();
  if (global.error) throw new Error("AI feature flag read failed");
  const override = await bounded(admin.from("user_feature_overrides").select(
    "enabled, expires_at",
  )
    .eq("user_id", userId).eq("feature_key", "feature_byok_providers"))
    .maybeSingle();
  if (override.error) throw new Error("AI feature override read failed");
  const overrideRow = row(override.data);
  const unexpired = overrideRow &&
    (!overrideRow.expires_at ||
      Date.parse(String(overrideRow.expires_at)) > Date.now());
  // app_settings values have been written both as jsonb true and as the
  // string "true" (see useFeatureFlags.tsx); accept both, like the frontend.
  const globalValue = row(global.data)?.value;
  const enabled = unexpired
    ? overrideRow.enabled === true
    : globalValue === true || globalValue === "true";
  if (!enabled) {
    return {
      mode: "postora_only",
      allowPlatformFallback: false,
      reason: "flag_off",
    };
  }

  const preferences = await bounded(admin.from("user_ai_routing_preferences")
    .select(
      "capability, mode, preferred_provider_code, preferred_model_id, preferred_auth_method, allow_platform_fallback",
    )
    .eq("user_id", userId).in("capability", [capability, "*"]));
  if (preferences.error) throw new Error("AI routing preference read failed");
  if (!Array.isArray(preferences.data)) {
    throw new Error("Invalid AI routing preferences response");
  }
  const rows = preferences.data.map(row);
  const preference = rows.find((entry) => entry?.capability === capability) ??
    rows.find((entry) => entry?.capability === "*");
  if (!preference) {
    return {
      mode: "postora_only",
      allowPlatformFallback: false,
      reason: "no_preference",
    };
  }
  const mode = preference.mode;
  if (mode === "postora_only") return { mode, allowPlatformFallback: false };
  if (mode !== "user_first" && mode !== "user_only") {
    throw new Error("Invalid AI routing mode");
  }
  if (mode === "user_first" && preference.allow_platform_fallback !== true) {
    throw new Error("AI platform fallback consent required");
  }
  const provider = preference.preferred_provider_code;
  const model = preference.preferred_model_id;
  const rawAuthMethod = preference.preferred_auth_method;
  const authMethod = rawAuthMethod === undefined || rawAuthMethod === null ? "api_key" : rawAuthMethod;
  if (authMethod !== "api_key" && authMethod !== "oauth") {
    throw new Error("Invalid AI routing auth method");
  }
  if (
    typeof provider !== "string" ||
    !(USER_PROVIDER_CODES as readonly string[]).includes(provider) ||
    typeof model !== "string" || !USER_MODEL_ID_REGEX.test(model.trim())
  ) {
    throw new Error("Invalid AI routing preference");
  }
  const trimmedModel = model.trim();

  if (authMethod === "oauth") {
    const oauthProvider = oauthProviderForCode(provider);
    if (!oauthProvider || !(USER_OAUTH_PROVIDERS as readonly string[]).includes(oauthProvider)) {
      throw new Error("Invalid AI routing preference");
    }
    const policy = await readUserAiOAuthPolicy(admin as unknown as OAuthFlagAdmin, userId, signal);
    if (!policy.enabled || !policy.allowedProviders.includes(oauthProvider)) {
      return {
        mode,
        allowPlatformFallback: mode === "user_first",
        reason: "user_oauth_disabled",
      };
    }
    const statusQuery = admin.rpc("get_user_ai_oauth_statuses", { p_user_id: userId });
    const statusResult = await (signal && statusQuery.abortSignal ? statusQuery.abortSignal(signal) : statusQuery);
    if (statusResult.error) throw new Error("AI OAuth status read failed");
    if (!Array.isArray(statusResult.data)) {
      throw new Error("Invalid AI OAuth status response");
    }
    const statusRow = statusResult.data
      .map(row)
      .find((entry) => entry?.oauth_provider === oauthProvider);
    if (!statusRow) {
      return {
        mode,
        allowPlatformFallback: mode === "user_first",
        reason: "user_oauth_missing",
      };
    }
    if (statusRow.status !== "connected" && statusRow.status !== "reauth_required") {
      throw new Error("Invalid AI OAuth status response");
    }
    if (statusRow.status === "reauth_required") {
      return {
        mode,
        allowPlatformFallback: mode === "user_first",
        reason: "user_oauth_reauth_required",
      };
    }
    if (typeof statusRow.revision !== "number" || !Number.isFinite(statusRow.revision)) {
      throw new Error("Invalid AI OAuth status response");
    }
    return {
      mode,
      allowPlatformFallback: mode === "user_first",
      oauthRevision: statusRow.revision,
      userTier: {
        provider,
        model: trimmedModel,
        credentialSource: "user",
        authMethod: "oauth",
        oauthProvider,
        userId,
      },
    };
  }

  // The key and its row version come from ONE statement, so they always
  // describe the same revision. markUserKeyInvalid matches on equality with
  // that updated_at; a replacement that commits later bumps it and can never
  // be invalidated by the old key's rejection. (Two statements, or a Deno
  // clock compared with <=, both race the replacement transaction.)
  const snapshotQuery = admin.rpc("get_user_ai_provider_key_snapshot", {
    p_user_id: userId,
    p_provider_code: provider,
  });
  const snapshot = await (signal && snapshotQuery.abortSignal ? snapshotQuery.abortSignal(signal) : snapshotQuery);
  if (snapshot.error) throw new Error("AI provider key read failed");
  const snapshotRows = Array.isArray(snapshot.data)
    ? snapshot.data
    : snapshot.data === null
    ? []
    : [snapshot.data];
  if (snapshotRows.length === 0) {
    return {
      mode,
      allowPlatformFallback: mode === "user_first",
      reason: "user_key_missing",
    };
  }
  const keyRow = row(snapshotRows[0]);
  if (
    !keyRow || typeof keyRow.api_key !== "string" ||
    typeof keyRow.updated_at !== "string" || !keyRow.updated_at
  ) {
    throw new Error("Invalid AI provider key response");
  }
  if (!keyRow.api_key.trim()) {
    return {
      mode,
      allowPlatformFallback: mode === "user_first",
      reason: "user_key_missing",
    };
  }
  return {
    mode,
    allowPlatformFallback: mode === "user_first",
    fetchedAt: keyRow.updated_at,
    userTier: {
      provider,
      model: trimmedModel,
      credentialSource: "user",
      apiKey: keyRow.api_key,
    },
  };
}

export async function markUserKeyInvalid(
  admin: AiRoutingAdmin,
  userId: string,
  providerCode: string,
  fetchedAt: string,
): Promise<void> {
  const { error } = await admin.from("user_ai_provider_keys")
    .update({ status: "invalid", last_error_code: AI_USER_KEY_INVALID })
    .eq("user_id", userId).eq("provider_code", providerCode)
    .eq("updated_at", fetchedAt);
  if (error) throw new Error("AI provider key invalidation failed");
}

export async function markUserOAuthReauth(
  admin: AiRoutingAdmin,
  userId: string,
  providerCode: string,
  expectedRevision: number,
  errorText = AI_USER_OAUTH_REAUTH_REQUIRED,
): Promise<void> {
  const oauthProvider = oauthProviderForCode(providerCode);
  if (!oauthProvider) throw new Error("Invalid OAuth provider code");
  if (typeof expectedRevision !== "number" || !Number.isFinite(expectedRevision)) {
    throw new Error("AI OAuth revision missing");
  }
  const { error } = await admin.rpc("mark_user_ai_oauth_reauth", {
    p_user_id: userId,
    p_oauth_provider: oauthProvider,
    p_expected_revision: expectedRevision,
    p_error: redactProviderError(errorText, "", 500),
  });
  if (error) throw new Error("AI OAuth reauth invalidation failed");
}

export function composeAiTiers(
  route: UserAiRoute,
  platformTiers: AiTier[],
): AiTier[] {
  return [
    ...(route.userTier ? [route.userTier] : []),
    ...(route.mode === "user_only" ? [] : platformTiers),
  ].slice(0, 3);
}

export async function invalidateRejectedUserTier(
  admin: AiRoutingAdmin,
  userId: string,
  route: UserAiRoute,
  error: unknown,
): Promise<void> {
  if (
    error instanceof ProviderHttpError && error.credentialSource === "user" &&
    [401, 403].includes(error.status)
  ) {
    const authMethod = error.authMethod ?? (route.userTier?.authMethod === "oauth" ? "oauth" : "api_key");
    if (authMethod === "oauth") {
      const revision = error.credentialRevision ?? route.oauthRevision;
      if (typeof revision !== "number" || !Number.isFinite(revision)) {
        throw new Error("AI OAuth revision missing");
      }
      await markUserOAuthReauth(admin, userId, error.provider, revision);
      return;
    }
    if (!route.fetchedAt) throw new Error("AI credential read version missing");
    await markUserKeyInvalid(admin, userId, error.provider, route.fetchedAt);
  }
}

export async function invalidateRejectedUserChainTiers(
  admin: AiRoutingAdmin,
  userId: string,
  route: UserAiRoute,
  tiers: ReadonlyArray<Pick<AiTierResult, "credentialSource" | "authMethod" | "provider" | "error" | "credentialRevision">>,
): Promise<void> {
  for (const tier of tiers) {
    if (tier.credentialSource !== "user") continue;
    const authMethod = tier.authMethod ?? (route.userTier?.authMethod === "oauth" ? "oauth" : "api_key");
    if (authMethod === "oauth" && tier.error === AI_USER_OAUTH_REAUTH_REQUIRED) {
      const expectedRevision = tier.credentialRevision ?? route.oauthRevision;
      if (typeof expectedRevision !== "number" || !Number.isFinite(expectedRevision)) {
        throw new Error("AI OAuth revision missing");
      }
      await markUserOAuthReauth(admin, userId, tier.provider, expectedRevision);
    } else if (authMethod !== "oauth" && tier.error === AI_USER_KEY_INVALID && route.fetchedAt) {
      await markUserKeyInvalid(admin, userId, tier.provider, route.fetchedAt);
    }
  }
}
