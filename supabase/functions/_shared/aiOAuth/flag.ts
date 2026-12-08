import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { USER_OAUTH_PROVIDERS, type UserOAuthProviderId } from "./clients.ts";

const FLAG_KEY = "feature_ai_provider_oauth";
export const USER_AI_OAUTH_FLAG_KEY = "feature_user_ai_oauth";
export const USER_AI_OAUTH_PROVIDERS_KEY = "user_ai_oauth_providers";

export interface OAuthFlagAdmin {
  from(table: string): {
    select(columns: string): {
      eq(column: string, value: unknown): {
        eq(column: string, value: unknown): {
          abortSignal?(signal: AbortSignal): { maybeSingle(): PromiseLike<{ data: unknown; error: unknown }> };
          maybeSingle(): PromiseLike<{ data: unknown; error: unknown }>;
        };
        abortSignal?(signal: AbortSignal): { maybeSingle(): PromiseLike<{ data: unknown; error: unknown }> };
        maybeSingle(): PromiseLike<{ data: unknown; error: unknown }>;
      };
    };
  };
}

function asRecordOrNull(value: unknown, errorMessage: string): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(errorMessage);
  }
  return value as Record<string, unknown>;
}

/**
 * The subscription-OAuth feature flag. Strictly the JSON boolean `true` turns
 * it on; absent row, string "true", or false all mean OFF. The migration seeds
 * false and production must stay off unless the owner accepts the account and
 * terms risk (spec §1).
 */
export async function isAiProviderOAuthEnabled(admin: SupabaseClient, signal?: AbortSignal): Promise<boolean> {
  const query = admin
    .from("system_settings")
    .select("value")
    .eq("key", FLAG_KEY);
  const { data, error } = await (signal ? query.abortSignal(signal) : query).maybeSingle();
  if (error || !data) return false;
  return data.value === true;
}

/**
 * Resolves `feature_user_ai_oauth` from `app_settings` + `user_feature_overrides`.
 * Accepts jsonb `true` or string `"true"`, and throws on any database read error
 * (AGENTS.md Rule 3).
 */
export async function readUserAiOAuthFlag(
  admin: OAuthFlagAdmin,
  userId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const globalQuery = admin.from("app_settings").select("value").eq("key", USER_AI_OAUTH_FLAG_KEY);
  const globalRes = await (signal && globalQuery.abortSignal ? globalQuery.abortSignal(signal) : globalQuery).maybeSingle();
  if (globalRes.error) throw new Error("User AI OAuth flag read failed");

  const overrideQuery = admin
    .from("user_feature_overrides")
    .select("enabled, expires_at")
    .eq("user_id", userId)
    .eq("feature_key", USER_AI_OAUTH_FLAG_KEY);
  const overrideRes = await (signal && overrideQuery.abortSignal ? overrideQuery.abortSignal(signal) : overrideQuery).maybeSingle();
  if (overrideRes.error) throw new Error("User AI OAuth override read failed");

  const overrideRow = asRecordOrNull(overrideRes.data, "Invalid user AI OAuth override response");
  const unexpired = overrideRow !== null && (
    !overrideRow.expires_at ||
    Date.parse(String(overrideRow.expires_at)) > Date.now()
  );
  if (unexpired) {
    return overrideRow.enabled === true || overrideRow.enabled === "true";
  }
  const globalRow = asRecordOrNull(globalRes.data, "Invalid user AI OAuth flag response");
  const globalValue = globalRow?.value;
  return globalValue === true || globalValue === "true";
}

/**
 * Reads `user_ai_oauth_providers` JSONB array allow-list from `app_settings`.
 * Throws on any DB read error or malformed JSON/array value (Rule 3).
 */
export async function readUserAiOAuthAllowList(
  admin: OAuthFlagAdmin,
  signal?: AbortSignal,
): Promise<UserOAuthProviderId[]> {
  signal?.throwIfAborted();
  const query = admin.from("app_settings").select("value").eq("key", USER_AI_OAUTH_PROVIDERS_KEY);
  const { data, error } = await (signal && query.abortSignal ? query.abortSignal(signal) : query).maybeSingle();
  if (error) throw new Error("User AI OAuth provider allow-list read failed");
  if (data === null || data === undefined) return [];

  const row = asRecordOrNull(data, "Invalid user AI OAuth provider allow-list");
  let rawValue = row?.value;
  if (typeof rawValue === "string") {
    try {
      rawValue = JSON.parse(rawValue);
    } catch {
      throw new Error("Invalid user AI OAuth provider allow-list");
    }
  }
  if (!Array.isArray(rawValue)) {
    throw new Error("Invalid user AI OAuth provider allow-list");
  }
  const allowedSet = new Set<string>(USER_OAUTH_PROVIDERS);
  const result: UserOAuthProviderId[] = [];
  for (const entry of rawValue) {
    if (typeof entry !== "string") {
      throw new Error("Invalid user AI OAuth provider allow-list");
    }
    if (allowedSet.has(entry) && !result.includes(entry as UserOAuthProviderId)) {
      result.push(entry as UserOAuthProviderId);
    }
  }
  return result;
}

export async function readUserAiOAuthPolicy(
  admin: OAuthFlagAdmin,
  userId: string,
  signal?: AbortSignal,
): Promise<{ enabled: boolean; allowedProviders: UserOAuthProviderId[] }> {
  const [enabled, allowedProviders] = await Promise.all([
    readUserAiOAuthFlag(admin, userId, signal),
    readUserAiOAuthAllowList(admin, signal),
  ]);
  return { enabled, allowedProviders };
}
