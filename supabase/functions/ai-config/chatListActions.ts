import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getModels } from "npm:@mariozechner/pi-ai@0.73.1";
import { OAUTH_PROVIDER_CODE, type OAuthProviderId } from "../_shared/aiOAuth/clients.ts";
import { fallbackOAuthModels } from "../_shared/aiOAuth/models.ts";
import { readAiTextFlags } from "../_shared/aiOAuth/textFlags.ts";
import { resolveProviderKey } from "../_shared/providerKeys.ts";
import type { RowReader } from "../_shared/providerEndpoint.ts";
import { resolvePlatformApiKey } from "../_shared/ai-fallback.ts";
import type { AiRoutingAdmin } from "../_shared/ai-user-routing.ts";
import { readCatalogue } from "./readCatalogue.ts";
import { buildChatListPolicy, buildTriageListPolicy, ChatTierError, validateChatTier, validateTriageTier, type ChatPolicySnapshot } from "./chatListPolicy.ts";
import { buildAgentListPolicy, validateAgentTier } from "./agentListPolicy.ts";

export async function loadChatPolicySnapshot(admin: SupabaseClient, flags: ChatPolicySnapshot["flags"], signal: AbortSignal): Promise<ChatPolicySnapshot> {
  const [providers, catalogue, settings, statuses, overrideSchema] = await Promise.all([
    admin.from("ai_providers").select("id,provider_code,name,is_active").order("name").abortSignal(signal),
    readCatalogue(admin, signal),
    admin.from("system_settings").select("key,value").or("key.like.default_ai_model_chat%,key.like.model_catalog_synced_at_%").abortSignal(signal),
    admin.rpc("get_ai_oauth_statuses").abortSignal(signal),
    // The additive migration commits the column, writer and guard together.
    // A missing migration is a failed readiness read, never selectable Auth.
    admin.from('user_ai_model_overrides').select('auth_method').limit(0).abortSignal(signal),
  ]);
  if (providers.error || settings.error || statuses.error || overrideSchema.error) throw new Error("Chat readiness read failed");
  const apiKeys = Object.fromEntries(await Promise.all((providers.data ?? []).map(async provider => [
    provider.provider_code, Boolean(await resolveProviderKey(admin as unknown as RowReader, provider.provider_code, signal)),
  ])));
  const syncedOAuthIdsByProviderCode = new Map<string, string[]>();
  const codeByProviderId = new Map((providers.data ?? []).map((p) => [p.id as string, p.provider_code as string]));
  for (const row of catalogue.oauthModels as Array<{ provider_id: string; model_id: string; is_active: boolean }>) {
    if (!row.is_active) continue;
    const code = codeByProviderId.get(row.provider_id);
    if (!code) continue;
    const list = syncedOAuthIdsByProviderCode.get(code) ?? [];
    list.push(row.model_id);
    syncedOAuthIdsByProviderCode.set(code, list);
  }
  const registry = Object.fromEntries(
    (Object.entries(OAUTH_PROVIDER_CODE) as Array<[OAuthProviderId, string]>).map(([oauthProvider, providerCode]) => {
      const synced = syncedOAuthIdsByProviderCode.get(providerCode) ?? [];
      const fallback = fallbackOAuthModels(oauthProvider).map((model) => model.id);
      return [providerCode, [...new Set([...synced, ...fallback])]];
    }),
  );
  // The shared catalogue reader preserves provider-specific columns. This seam
  // projects only non-secret fields needed by eligibility and the admin UI.
  // Chat's inherited floor also serves Caption/Hashtags when category ladders
  // are disabled. Credential readiness must not depend on that picker flag.
  const textFloorAvailable = Boolean((await resolvePlatformApiKey(admin as unknown as AiRoutingAdmin, "google", signal)).trim());
  const toolRegistry = {
    claude: [...new Set([
      ...(syncedOAuthIdsByProviderCode.get("claude") ?? []),
      ...getModels("anthropic").filter(model => model.api === "anthropic-messages").map(model => model.id),
    ])],
    openai: [...new Set([
      ...(syncedOAuthIdsByProviderCode.get("openai") ?? []),
      ...getModels("openai-codex").filter(model => model.api === "openai-codex-responses").map(model => model.id),
    ])],
  };
  return { flags, providers: providers.data ?? [], settings: settings.data ?? [], statuses: statuses.data ?? [], apiKeys, registry, toolRegistry, textFloorAvailable,
    models: [...catalogue.models, ...catalogue.oauthModels] as unknown as ChatPolicySnapshot["models"] };
}

export interface ChatActionDeps {
  isAdmin(): Promise<boolean>;
  flags(): Promise<ChatPolicySnapshot["flags"]>;
  snapshot(flags: ChatPolicySnapshot["flags"]): Promise<ChatPolicySnapshot>;
  persist(tier: ReturnType<typeof validateChatTier> | ReturnType<typeof validateTriageTier> | ReturnType<typeof validateAgentTier>): Promise<void>;
  logRefusal(reason: string): Promise<void>;
}

export async function runChatListAction(action: "chat-list-policy" | "set-chat-tier" | "set-triage-tier" | "set-agent-tier", body: unknown, deps: ChatActionDeps): Promise<Response> {
  try {
    if (!(await deps.isAdmin())) throw new ChatTierError("not_admin", 403);
    const flags = await deps.flags();
    if (!flags.feature_ai_text_auth_lists) {
      if (action === "chat-list-policy") return Response.json({ enabled: false });
      throw new ChatTierError("text_lists_disabled");
    }
    const snapshot = await deps.snapshot(flags);
    if (action === "chat-list-policy") return Response.json({ ...buildChatListPolicy(snapshot), overrideWriterReady: true, searchGroups: buildChatListPolicy(snapshot, 'search').groups, agentGroups: buildAgentListPolicy(snapshot).groups, triageGroups: buildTriageListPolicy(snapshot).groups, categoryLaddersEnabled: flags.feature_ai_category_text_ladders });
    await deps.persist(action === "set-agent-tier" ? validateAgentTier(body, snapshot) : action === "set-triage-tier" ? validateTriageTier(body, snapshot) : validateChatTier(body, snapshot));
    return Response.json({ success: true });
  } catch (cause) {
    const reason = cause instanceof ChatTierError ? cause.code : "configuration_read_or_write_failed";
    // A failed operational log must preserve the original sanitized refusal.
    try { await deps.logRefusal(reason); }
    catch { console.warn({ event: "ai_chat_refusal_log_failed", reason }); }
    return Response.json({ error: reason }, { status: cause instanceof ChatTierError ? cause.status : 503 });
  }
}

export function chatActionDeps(admin: SupabaseClient, userId: string, signal: AbortSignal): ChatActionDeps {
  return {
    isAdmin: async () => {
      const { data, error } = await admin.from("user_roles").select("role").eq("user_id", userId).eq("role", "admin").abortSignal(signal).maybeSingle();
      if (error) throw new Error("Admin check failed");
      return Boolean(data);
    },
    flags: () => readAiTextFlags(admin, signal),
    snapshot: flags => loadChatPolicySnapshot(admin, flags, signal),
    persist: async tier => {
      signal.throwIfAborted();
      const rpc = tier.key.startsWith("default_ai_model_agent_triage") ? "write_ai_triage_tier" : tier.key.startsWith("default_ai_model_agent") ? "write_ai_agent_tier" : "write_ai_chat_tier";
      const { data, error } = await admin.rpc(rpc, { p_key: tier.key, p_value: tier.value, p_expected: tier.expected }).abortSignal(signal);
      if (error) throw new Error("Chat tier write failed");
      if (data !== true) throw new ChatTierError("configuration_changed_retry");
    },
    logRefusal: async reason => {
      // The request may have exhausted its budget; logging gets only 250ms more.
      const { error } = await admin.from("system_logs").insert({ level: "warn", category: "ai", source: "ai-config", message: "Chat configuration refused", user_id: userId, metadata: { reason } }).abortSignal(AbortSignal.timeout(250));
      if (error) console.warn({ event: "ai_chat_refusal_log_failed", reason });
    },
  };
}
