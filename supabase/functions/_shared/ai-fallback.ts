import { parseTextLadder, legacyTextSlots, textTierKeys, TEXT_LAST_RESORT, supportsOutputCap, type TextCategory } from "./textLadders.ts";
import { normalizeStoredTextTier } from "./textTierValue.ts";
import { callAnthropic } from "./anthropic-adapter.ts";
import {
  AI_USER_KEY_INVALID,
  AI_USER_OAUTH_REAUTH_REQUIRED,
  AI_USER_PROVIDER_TOOLS_UNSUPPORTED,
  redactProviderError,
} from "./ai-routing-errors.ts";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import type { AiRoutingAdmin } from "./ai-user-routing.ts";
import type { OAuthChainDeps } from "./aiOAuth/chainTier.ts";
import { callOAuthTier, isActiveOAuthTierModel } from "./aiOAuth/chainTier.ts";
import type { OAuthProviderId } from "./aiOAuth/clients.ts";
import { defaultCredentialDeps, getFreshOAuthCredential } from "./aiOAuth/credentials.ts";
import { AiOAuthError } from "./aiOAuth/errors.ts";
import { callCodingPlanBearer, CODING_PLAN_ENDPOINTS, codingPlanOAuthProvider } from "./aiOAuth/piCall.ts";
import { needsToolTransport } from "./aiOAuth/toolTranscript.ts";
import { BUILTIN_CHAT_PROVIDERS, loadOpenAiCompatibleBase } from "./providerEndpoint.ts";
import { resolveProviderKey } from "./providerKeys.ts";
import { bufferedResponse, withDeadline } from "./deadline.ts";

export type AiAuthMethod = 'api_key' | 'oauth';

export type AiTier =
  | { provider: string; model: string; credentialSource: 'user'; authMethod?: 'api_key'; apiKey: string }
  | { provider: string; model: string; credentialSource: 'user'; authMethod: 'oauth'; oauthProvider: OAuthProviderId; userId: string; apiKey?: undefined }
  | { provider: string; model: string; credentialSource: 'platform'; apiKey?: string; authMethod?: AiAuthMethod };

export const USER_PROVIDER_FIXED_ENDPOINTS = {
  openai: 'https://api.openai.com/v1/chat/completions',
  claude: 'https://api.anthropic.com/v1/messages',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  google: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
  moonshot: CODING_PLAN_ENDPOINTS.moonshot,
  zai: CODING_PLAN_ENDPOINTS.zai,
  minimax: CODING_PLAN_ENDPOINTS.minimax,
} as const;

export function hasFixedUserProviderEndpoint(provider: string): boolean {
  return Object.hasOwn(USER_PROVIDER_FIXED_ENDPOINTS, provider);
}

export function userTierSupportsTools(tier: AiTier & { credentialSource: 'user' }): boolean {
  if (codingPlanOAuthProvider(tier.provider) !== null) return false;
  if (tier.authMethod === 'oauth') return tier.oauthProvider === 'openrouter';
  return true;
}

export async function logUserAiTierSkipped(
  admin: AiRoutingAdmin | SupabaseClient | undefined,
  details: {
    source: string;
    userId: string | null;
    providerCode: string;
    authMethod: AiAuthMethod;
    capability: 'chat' | 'agent';
    reason: 'tools_unsupported' | 'tools_flag_off' | 'tool_safety_unmet';
  },
): Promise<void> {
  const table = (admin as {
    from?: (name: string) => {
      insert?: (row: Record<string, unknown>) => PromiseLike<{ error?: unknown }>;
    };
  } | undefined)?.from?.('system_logs');
  if (!table?.insert) return;
  try {
    const { error } = await table.insert({
      level: 'info',
      category: 'ai',
      source: details.source,
      message: 'User AI tier skipped',
      user_id: details.userId,
      metadata: {
        event: 'user_ai_tier_skipped',
        reason: details.reason,
        provider_code: details.providerCode,
        auth_method: details.authMethod,
        capability: details.capability,
      },
    });
    if (error) {
      console.error('Failed to log user AI tier skip:', (error as { message?: string }).message ?? 'unknown');
    }
  } catch (e) {
    console.error('Failed to log user AI tier skip:', e instanceof Error ? e.message : e);
  }
}

export interface AiEndpoint {
  kind?: 'anthropic';
  apiUrl: string;
  apiKey: string;
  headers: Record<string, string>;
}

export interface AiTierResult {
  tier: 'primary' | 'fallback' | 'last_resort';
  provider: string;
  model: string;
  status: number;
  upstreamStatus?: number;
  error?: string;
  credentialSource?: 'user' | 'platform';
  authMethod?: AiAuthMethod;
  credentialRevision?: number | null;
  reason?: 'tier_cap' | 'tools_unsupported';
}

export interface AiCallResult {
  response: Response;
  tierUsed: 'primary' | 'fallback' | 'last_resort';
  modelUsed: string;
  providerUsed: string;
  tiers: AiTierResult[];
  credentialSource?: 'user' | 'platform';
  fallbackReason?: string;
  /** Set when every attempted tier was the user's own credential and failed for an actionable user reason. */
  errorCode?:
    | 'AI_USER_KEY_INVALID'
    | 'AI_USER_OAUTH_REAUTH_REQUIRED'
    | 'AI_USER_PROVIDER_TOOLS_UNSUPPORTED'
    | 'ai_output_cap_unsupported';
}

/** Category-aware hardcoded last resort models */
const CATEGORY_LAST_RESORT: Record<string, { provider: string; model: string } | null> = {
  chat: TEXT_LAST_RESORT,
  caption: TEXT_LAST_RESORT,
  hashtags: TEXT_LAST_RESORT,
  image: { provider: 'google', model: 'gemini-2.5-flash-image' },
  tts: { provider: 'google', model: 'gemini-3.8-flash-tts' },
  video: null,
  search: null,
  stt: { provider: 'openai', model: 'whisper-1' },
  // Image & Document Understanding. OpenRouter, so the floor sits on a different vendor
  // account from the Gemini key the configured rungs usually start with.
  vision: { provider: 'openrouter', model: 'google/gemini-3.1-flash-lite' },
};

export function getAiEndpoint(provider: string, suppliedKey?: string, baseUrl?: string): AiEndpoint {
  if (provider === 'claude') {
    const apiKey = suppliedKey ?? Deno.env.get('ANTHROPIC_API_KEY') ?? '';
    return { kind: 'anthropic', apiUrl: '', apiKey, headers: {} };
  }
  if (provider === 'openai') {
    const apiKey = suppliedKey ?? Deno.env.get('OPENAI_API_KEY') ?? '';
    return { apiUrl: 'https://api.openai.com/v1/chat/completions', apiKey,
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' } };
  }
  if (provider === 'openrouter') {
    const apiKey = suppliedKey ?? Deno.env.get('OPENROUTER_API_KEY') ?? '';
    return {
      apiUrl: 'https://openrouter.ai/api/v1/chat/completions',
      apiKey,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://postora.cloud',
        'X-Title': 'Postora',
      },
    };
  }

  if (provider === 'xai') {
    const apiKey = suppliedKey ?? '';
    return { apiUrl: 'https://api.x.ai/v1/chat/completions', apiKey,
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' } };
  }

  if (baseUrl && !BUILTIN_CHAT_PROVIDERS.has(provider)) {
    // Data-driven providers get their key from resolveProviderKey; there is no env var to read here.
    const apiKey = suppliedKey ?? '';
    return { apiUrl: `${baseUrl}/chat/completions`, apiKey,
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' } };
  }

  // Default: Google AI Studio direct
  const apiKey = suppliedKey ?? Deno.env.get('GOOGLE_AI_STUDIO_KEY') ?? '';
  return {
    apiUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    apiKey,
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
  };
}

export async function resolvePlatformApiKey(admin: AiRoutingAdmin | undefined, provider: string, signal?: AbortSignal): Promise<string> {
  // A data-driven provider must never fall through to the Google default key below.
  if (!BUILTIN_CHAT_PROVIDERS.has(provider)) return (await resolveProviderKey(admin, provider, signal)) ?? '';
  if (admin) {
    const query = admin.from('provider_api_keys').select('api_key')
      .eq('provider_code', provider === 'google' ? 'gemini' : provider);
    if (signal && !query.abortSignal) throw new Error('Platform AI key cancellation is unavailable');
    const { data, error } = await (signal ? query.abortSignal!(signal) : query).maybeSingle();
    if (error) throw new Error('Platform AI key read failed');
    if (data !== null) {
      if (typeof data !== 'object' || !('api_key' in data) || typeof data.api_key !== 'string') throw new Error('Invalid platform AI key response');
      if (data.api_key.trim()) return data.api_key;
    }
  }
  return getAiEndpoint(provider).apiKey;
}

export function normalizeModelName(model: string, provider: string): string {
  if (provider === 'google' || provider === 'gemini' || provider === 'lovable') {
    return model.replace(/^google\//, '');
  }
  return model;
}

function chatRequestForTier(request: Record<string, unknown>, tier: AiTier): Record<string, unknown> {
  const model = normalizeModelName(tier.model, tier.provider);
  const body: Record<string, unknown> = { ...request, model };
  if (tier.provider !== 'openai' || !/^(?:gpt-5(?:[.-]|$)|o[134](?:-|$))/.test(model)) return body;
  // GPT-5 and o-series reject the legacy token parameter. Build a fresh body
  // per tier: removing fields from the caller would also alter Google fallback.
  if (body.max_completion_tokens === undefined && body.max_tokens !== undefined) {
    body.max_completion_tokens = body.max_tokens;
  }

  delete body.max_tokens;
  const samplingSupported = /^gpt-5\.[1-9][0-9]*(?:-|$)/.test(model) && body.reasoning_effort === 'none';
  if (!samplingSupported) {
    delete body.temperature;
    delete body.top_p;
    delete body.logprobs;
    delete body.top_logprobs;
  }
  return body;
}

/**
 * Fetch AI settings (primary + fallback) from app_settings table.
 */
export async function fetchAiSettings(supabaseAdmin: SupabaseClient): Promise<{
  primaryProvider: string;
  primaryModel: string;
  fallbackProvider: string;
  fallbackModel: string;
}> {
  const { data: settings, error: settingsError } = await supabaseAdmin
    .from('app_settings')
    .select('key, value')
    .in('key', ['ai_provider', 'ai_model', 'ai_fallback_provider', 'ai_fallback_model']);

  if (settingsError) throw new Error('AI settings read failed');

  let primaryProvider = 'google';
  let primaryModel = 'google/gemini-3.1-flash-lite';
  let fallbackProvider = '';
  let fallbackModel = '';

  for (const s of settings || []) {
    try {
      const val = typeof s.value === 'string' ? JSON.parse(s.value) : s.value;
      if (s.key === 'ai_provider' && val) primaryProvider = String(val);
      if (s.key === 'ai_model' && val) primaryModel = String(val);
      if (s.key === 'ai_fallback_provider' && val) fallbackProvider = String(val);
      if (s.key === 'ai_fallback_model' && val) fallbackModel = String(val);
    } catch { /* use defaults */ }
  }

  return { primaryProvider, primaryModel, fallbackProvider, fallbackModel };
}

/**
 * Saved tier values carry `auth_method` only when the admin chose the
 * subscription pathway; anything else (including old rows) is the API-key path.
 */
function authMethodFrom(val: { auth_method?: unknown } | null | undefined): 'oauth' | undefined {
  return val?.auth_method === 'oauth' ? 'oauth' : undefined;
}

/**
 * Fetch per-category AI settings from system_settings table.
 */
export async function fetchCategoryAiSettings(supabaseAdmin: SupabaseClient, category: string, storedRows?: Array<{ key: string; value: unknown }>, signal?: AbortSignal): Promise<{
  primaryProvider: string;
  primaryModel: string;
  primaryAuthMethod: 'oauth' | undefined;
  fallbackProvider: string;
  fallbackModel: string;
  fallbackAuthMethod: 'oauth' | undefined;
  lastResortProvider: string;
  lastResortModel: string;
  lastResortAuthMethod: 'oauth' | undefined;
}> {
  const primaryKey = `default_ai_model_${category}`;
  const fallbackKey = `default_ai_model_${category}_fallback`;
  // The admin UI writes a THIRD tier (useAIConfiguration.ts:126). Reading only the first
  // two silently discarded whatever an operator picked as last resort and substituted the
  // hardcoded CATEGORY_LAST_RESORT instead -- for every category, not just stt.
  const fallback2Key = `default_ai_model_${category}_fallback_2`;

  const settingsQuery = storedRows ? null : supabaseAdmin.from('system_settings').select('key, value').in('key', [primaryKey, fallbackKey, fallback2Key]);
  const { data: settings, error: settingsError } = storedRows ? { data: storedRows, error: null }
    : await (signal ? settingsQuery!.abortSignal(signal) : settingsQuery!);

  if (settingsError) throw new Error('AI settings read failed');

  let primaryProvider = 'google';
  let primaryModel = 'google/gemini-3.1-flash-lite';
  let primaryAuthMethod: 'oauth' | undefined;
  let fallbackProvider = '';
  let fallbackModel = '';
  let fallbackAuthMethod: 'oauth' | undefined;
  let configuredLastResortProvider = '';
  let configuredLastResortModel = '';
  let configuredLastResortAuthMethod: 'oauth' | undefined;

  for (const s of settings || []) {
    try {
      const val = normalizeStoredTextTier(s.value);
      if (s.key === primaryKey && val?.provider_code && val?.model_id) {
        primaryProvider = val.provider_code;
        primaryModel = val.model_id;
        primaryAuthMethod = authMethodFrom(val);
      }
      if (s.key === fallbackKey && val?.provider_code && val?.model_id) {
        fallbackProvider = val.provider_code;
        fallbackModel = val.model_id;
        fallbackAuthMethod = authMethodFrom(val);
      }
      if (s.key === fallback2Key && val?.provider_code && val?.model_id) {
        configuredLastResortProvider = val.provider_code;
        configuredLastResortModel = val.model_id;
        configuredLastResortAuthMethod = authMethodFrom(val);
      }
    } catch { /* use defaults */ }
  }

  // An operator's explicit third choice outranks the hardcoded floor -- but only when it
  // names a model that actually exists and is active.
  //
  // This guard is not theoretical: default_ai_model_chat_fallback_2 held
  // openrouter/nvidia/nemotron-3-ultra-550b-a55b:free, which is absent from ai_models.
  // The row had been inert while nothing read _fallback_2, so switching it on would have
  // silently replaced chat's known-good floor with an unvalidated model. A stale setting
  // must not be able to take out the last line of defence for every AI category.
  let useConfiguredLastResort = false;
  if (configuredLastResortAuthMethod === 'oauth') {
    try {
      useConfiguredLastResort = await isActiveOAuthTierModel(
        supabaseAdmin as unknown as SupabaseClient | undefined,
        configuredLastResortProvider,
        configuredLastResortModel,
        signal,
      );
      if (!useConfiguredLastResort) {
        console.warn(
          `[ai-fallback] ignoring ${category} third tier ` +
          `${configuredLastResortProvider}/${configuredLastResortModel}: not a subscription model`,
        );
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      console.warn(
        `[ai-fallback] ignoring ${category} third tier ` +
        `${configuredLastResortProvider}/${configuredLastResortModel}: catalog read failed; keeping hardcoded floor`,
      );
    }
  } else if (configuredLastResortProvider && configuredLastResortModel) {
    const modelQuery = supabaseAdmin
      .from('ai_models')
      .select('id, ai_providers!inner(provider_code)')
      .eq('auth_method', 'api_key')
      .eq('model_id', configuredLastResortModel)
      .eq('is_active', true)
      .eq('ai_providers.provider_code', configuredLastResortProvider);
    const { data: known, error: modelError } = await (signal ? modelQuery.abortSignal(signal) : modelQuery).maybeSingle();
    if (modelError) throw new Error('AI model catalog read failed');
    useConfiguredLastResort = Boolean(known);
    if (!useConfiguredLastResort) {
      console.warn(
        `[ai-fallback] ignoring ${category} third tier ` +
        `${configuredLastResortProvider}/${configuredLastResortModel}: not an active model`,
      );
    }
  }

  // A category listed with `null` (video, search) has NO hardcoded floor. `||` used to
  // treat that null like an unknown category and hand back the chat model, so a search
  // or video ladder would silently end on a text model that cannot do either job.
  // Only categories missing from the map fall back to chat's floor.
  const lastResort = category in CATEGORY_LAST_RESORT ? CATEGORY_LAST_RESORT[category] : CATEGORY_LAST_RESORT['chat']!;
  const lastResortProvider = useConfiguredLastResort
    ? configuredLastResortProvider
    : (lastResort ? lastResort.provider : '');
  const lastResortModel = useConfiguredLastResort
    ? configuredLastResortModel
    : (lastResort ? lastResort.model : '');
  const lastResortAuthMethod = useConfiguredLastResort ? configuredLastResortAuthMethod : undefined;

  if (category === 'chat' || category === 'caption' || category === 'hashtags') {
    const [primary, fallback, last] = legacyTextSlots(settings || [], category, useConfiguredLastResort);
    return { primaryProvider: primary.provider_code, primaryModel: primary.model_id, primaryAuthMethod: authMethodFrom(primary),
      fallbackProvider: fallback?.provider_code ?? '', fallbackModel: fallback?.model_id ?? '', fallbackAuthMethod: authMethodFrom(fallback),
      lastResortProvider: last.provider_code, lastResortModel: last.model_id, lastResortAuthMethod: authMethodFrom(last) };
  }
  return { primaryProvider, primaryModel, primaryAuthMethod, fallbackProvider, fallbackModel, fallbackAuthMethod, lastResortProvider, lastResortModel, lastResortAuthMethod };
}

/**
 * Resolve the chat-model 3-tier configuration following the canonical pathway:
 *   1. User-specific override (user_ai_model_overrides) — highest precedence
 *   2. Admin "Chat" primary + fallback (system_settings.default_ai_model_chat[_fallback])
 *   3. Hard-coded last resort (google/gemini-3-flash-preview)
 *
 * If a user override is active, it becomes the primary tier and admin settings
 * become fallback + last-resort, so the override never leaves the user without recovery.
 */
export async function resolveTextModelConfig(
  supabaseAdmin: SupabaseClient,
  userId: string | null,
  category: 'chat' | TextCategory = 'chat',
  signal?: AbortSignal,
): Promise<{
  primaryProvider: string;
  primaryModel: string;
  primaryAuthMethod: 'oauth' | undefined;
  fallbackProvider: string;
  fallbackModel: string;
  fallbackAuthMethod: 'oauth' | undefined;
  lastResortProvider: string;
  lastResortModel: string;
  lastResortAuthMethod: 'oauth' | undefined;
  source: 'user_override' | 'admin_chat' | 'admin_caption' | 'admin_hashtags' | 'hardcoded';
  categoryEnabled?: true;
}> {
  let selectedCategory: 'chat' | TextCategory = 'chat';
  let categoryEnabled: true | undefined;
  let storedRows: Array<{ key: string; value: unknown }> | undefined;
  const requestSignal = signal ?? AbortSignal.timeout(50_000);
  if (category !== 'chat') {
    const { data: flag, error } = await supabaseAdmin.from('system_settings').select('value')
      .eq('key', 'feature_ai_category_text_ladders').abortSignal(requestSignal!).maybeSingle();
    if (error) throw new Error('AI text configuration read failed');
    if (flag?.value === true) {
      categoryEnabled = true;
      const { data: rows, error: readError } = await supabaseAdmin.from('system_settings').select('key,value').in('key', textTierKeys(category)).abortSignal(requestSignal!);
      if (readError || !Array.isArray(rows)) throw new Error('AI text configuration read failed');
      if (parseTextLadder(rows, category)) { selectedCategory = category; storedRows = rows; }
    }
  }
  const adminConfig = await fetchCategoryAiSettings(supabaseAdmin, selectedCategory, storedRows, requestSignal);
  const categoryState = categoryEnabled ? { categoryEnabled } : {};

  // Check user-specific override (non-expired)
  if (userId) {
    const overrideQuery = supabaseAdmin.from('user_ai_model_overrides').select('provider, model, auth_method, expires_at').eq('user_id', userId);
    const { data: userOverride, error: overrideError } = await (requestSignal ? overrideQuery.abortSignal(requestSignal) : overrideQuery).maybeSingle();

    if (overrideError) throw new Error('AI model override read failed');
    if (userOverride && (!userOverride.expires_at || new Date(userOverride.expires_at) > new Date())) {
      const overrideTier = normalizeStoredTextTier({ provider_code: userOverride.provider, model_id: userOverride.model,
        ...(userOverride.auth_method === undefined ? {} : { auth_method: userOverride.auth_method }) });
      return {
        primaryProvider: userOverride.provider,
        primaryModel: userOverride.model,
        primaryAuthMethod: overrideTier?.auth_method === 'oauth' ? 'oauth' : undefined,
        fallbackProvider: adminConfig.primaryProvider,
        fallbackModel: adminConfig.primaryModel,
        fallbackAuthMethod: adminConfig.primaryAuthMethod,
        lastResortProvider: adminConfig.fallbackProvider || adminConfig.lastResortProvider,
        lastResortModel: adminConfig.fallbackModel || adminConfig.lastResortModel,
        lastResortAuthMethod: adminConfig.fallbackProvider
          ? adminConfig.fallbackAuthMethod
          : adminConfig.lastResortAuthMethod,
        source: 'user_override',
        ...categoryState,
      };
    }
  }

  return {
    primaryProvider: adminConfig.primaryProvider,
    primaryModel: adminConfig.primaryModel,
    primaryAuthMethod: adminConfig.primaryAuthMethod,
    fallbackProvider: adminConfig.fallbackProvider,
    fallbackModel: adminConfig.fallbackModel,
    fallbackAuthMethod: adminConfig.fallbackAuthMethod,
    lastResortProvider: adminConfig.lastResortProvider,
    lastResortModel: adminConfig.lastResortModel,
    lastResortAuthMethod: adminConfig.lastResortAuthMethod,
    source: selectedCategory === 'chat' ? 'admin_chat' : selectedCategory === 'caption' ? 'admin_caption' : 'admin_hashtags',
    ...categoryState,
  };
}

/** Compatibility entry point for every existing Chat consumer. */
export function resolveChatModelConfig(admin: SupabaseClient, userId: string | null) {
  return resolveTextModelConfig(admin, userId, 'chat');
}

/**
 * Execute a 3-tier AI call with fallback chain.
 */
// Per-tier hard timeout. Keeps total request time bounded so edge gateway
// (Kong ~60s) never returns a 504 with stripped CORS headers.
const AI_TIER_TIMEOUT_MS = 15_000;

export async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  return await withDeadline(timeoutMs, init.signal ?? undefined, async signal =>
    await bufferedResponse(await fetch(url, { ...init, signal }), signal));
}

export function platformChatTiers(config: {
  primaryProvider: string; primaryModel: string; primaryAuthMethod?: AiAuthMethod;
  fallbackProvider: string; fallbackModel: string; fallbackAuthMethod?: AiAuthMethod;
  lastResortProvider?: string; lastResortModel?: string; lastResortAuthMethod?: AiAuthMethod;
}): AiTier[] {
  // ── Tier 1: Primary ──
  const tiers: AiTier[] = [{ provider: config.primaryProvider, model: config.primaryModel, credentialSource: 'platform', authMethod: config.primaryAuthMethod }];
  // ── Tier 2: Fallback ──
  if (config.fallbackProvider && config.fallbackModel) tiers.push({ provider: config.fallbackProvider, model: config.fallbackModel, credentialSource: 'platform', authMethod: config.fallbackAuthMethod });
  // ── Tier 3: Last Resort ──
  tiers.push({ provider: config.lastResortProvider || 'google', model: config.lastResortModel || 'gemini-3-flash-preview', credentialSource: 'platform', authMethod: config.lastResortAuthMethod });
  return tiers;
}

/**
 * One chat-completions call to one platform tier, under the caller's own deadline. The
 * agent's triage step uses it for chat-model tiers: same key resolution, endpoint and
 * per-model request shaping as callAiChain, but no ladder (triage owns its own) and no
 * Anthropic (its Messages API has no JSON-mode equivalent here).
 */
export async function callChatCompletion(
  admin: AiRoutingAdmin | undefined,
  tier: { provider: string; model: string; authMethod?: AiAuthMethod },
  requestBody: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
  oauth?: OAuthChainDeps,
): Promise<Response> {
  const body = chatRequestForTier(requestBody, { ...tier, credentialSource: 'platform' });
  if (tier.authMethod === 'oauth') {
    // The subscription pathway supports Claude: pi-ai owns the endpoint, so the
    // plain-key Claude refusal below does not apply here.
    const outcome = await callOAuthTier(admin as unknown as SupabaseClient | undefined, tier, body, timeoutMs, oauth, signal);
    return 'response' in outcome
      ? outcome.response
      : new Response(JSON.stringify({ error: outcome.error }), { status: 502, headers: { 'content-type': 'application/json' } });
  }
  if (tier.provider === 'claude') return new Response(null, { status: 400 });
  const startedAt = Date.now();
  const apiKey = await resolvePlatformApiKey(admin, tier.provider, signal);
  if (!apiKey) return new Response(null, { status: 401 });
  let baseUrl: string | undefined;
  if (!BUILTIN_CHAT_PROVIDERS.has(tier.provider)) {
    const base = await loadOpenAiCompatibleBase(admin, tier.provider, signal);
    if (!base) return new Response(null, { status: 424 });
    baseUrl = base;
  }
  const endpoint = getAiEndpoint(tier.provider, apiKey, baseUrl);
  signal?.throwIfAborted();
  return await fetchWithTimeout(endpoint.apiUrl, { method: 'POST', headers: endpoint.headers, body: JSON.stringify(body), signal }, signal ? Math.max(1, timeoutMs - (Date.now() - startedAt)) : timeoutMs);
}

export async function callAiChain(
  admin: AiRoutingAdmin | undefined,
  requestBody: Record<string, unknown>,
  candidates: AiTier[],
  oauth?: OAuthChainDeps & {
    deadlineAt?: number;
    enforceOutputCap?: boolean;
    capability?: 'chat' | 'agent';
    logSource?: string;
    userId?: string;
  },
): Promise<AiCallResult> {
  if (candidates.some((tier) => tier.credentialSource === 'user' && tier.authMethod !== 'oauth' && !tier.apiKey?.trim())) {
    throw new Error('User AI tier requires an API key');
  }
  if (candidates.some((tier) => tier.credentialSource === 'user' && tier.authMethod === 'oauth' && (!tier.userId?.trim() || !tier.oauthProvider))) {
    throw new Error('User OAuth AI tier requires userId and oauthProvider');
  }
  const labels = ['primary', 'fallback', 'last_resort'] as const;
  const skipped: AiTierResult[] = candidates.slice(3).map((tier) => ({
    tier: 'last_resort', provider: tier.provider, model: tier.model, status: 0, reason: 'tier_cap', credentialSource: tier.credentialSource,
  }));
  const tiers: AiTierResult[] = [];
  const platformKeys = new Map<string, string>();
  const capped = oauth?.enforceOutputCap && (requestBody.max_tokens !== undefined || requestBody.max_completion_tokens !== undefined);
  const capUnsupported = capped && !candidates.slice(0, 3).some(supportsOutputCap);
  let fallbackReason: string | undefined;
  for (const [index, tier] of candidates.slice(0, 3).entries()) {
    const attempt: AiTierResult = {
      tier: labels[index],
      provider: tier.provider,
      model: tier.model,
      status: 0,
      credentialSource: tier.credentialSource,
    };
    attempt.authMethod = tier.authMethod ?? (tier.credentialSource === 'user' ? 'api_key' : undefined);
    tiers.push(attempt);

    // P0-1: User credentials (api_key or oauth) resolve endpoints strictly from
    // the fixed code-level map and NEVER consult ai_providers.api_endpoint.
    if (tier.credentialSource === 'user' && !hasFixedUserProviderEndpoint(tier.provider)) {
      throw new Error(`User AI provider '${tier.provider}' has no fixed endpoint`);
    }

    const timeoutMs = Math.min(AI_TIER_TIMEOUT_MS, (oauth?.deadlineAt ?? Infinity) - Date.now());
    if (timeoutMs <= 0) { attempt.error = 'request_deadline_exceeded'; break; }
    if (capped && !supportsOutputCap(tier)) { attempt.error = 'oauth_max_tokens_unsupported'; continue; }

    // P0-2: Text-only coding-plan providers and v1 user native OAuth skip tool-bearing
    // requests before any credential fetch or network call, writing a structured log row.
    if (
      tier.credentialSource === 'user' &&
      (needsToolTransport(requestBody) || oauth?.requireTools) &&
      !userTierSupportsTools(tier)
    ) {
      attempt.error = AI_USER_PROVIDER_TOOLS_UNSUPPORTED;
      attempt.reason = 'tools_unsupported';
      await logUserAiTierSkipped(admin, {
        source: oauth?.logSource ?? 'ai-fallback',
        userId: oauth?.userId ?? (tier.authMethod === 'oauth' ? tier.userId : null),
        providerCode: tier.provider,
        authMethod: attempt.authMethod ?? 'api_key',
        capability: oauth?.capability ?? 'chat',
        reason: 'tools_unsupported',
      });
      fallbackReason = 'user_tier_skipped:tools_unsupported';
      continue;
    }

    if (tier.credentialSource === 'user' && tier.authMethod === 'oauth') {
      const body = chatRequestForTier(requestBody, tier);
      if (tier.oauthProvider === 'openrouter') {
        let credApiKey = '';
        try {
          const credDeps = oauth?.credentials
            ? (oauth.credentials.scope ? oauth.credentials : { ...oauth.credentials, scope: { kind: 'user' as const, userId: tier.userId } })
            : { ...defaultCredentialDeps(admin as unknown as SupabaseClient), scope: { kind: 'user' as const, userId: tier.userId } };
          const cred = await getFreshOAuthCredential(credDeps, 'openrouter');
          credApiKey = cred.apiKey;
          attempt.credentialRevision = cred.revision ?? null;
          const remainingMs = Math.min(timeoutMs, (oauth?.deadlineAt ?? Infinity) - Date.now());
          if (remainingMs <= 0) { attempt.error = 'request_deadline_exceeded'; break; }
          const endpoint = getAiEndpoint('openrouter', cred.apiKey);
          const response = await fetchWithTimeout(
            endpoint.apiUrl,
            { method: 'POST', headers: endpoint.headers, body: JSON.stringify(body), redirect: 'error' },
            remainingMs,
          );
          attempt.status = response.status;
          if (response.ok) {
            return {
              response,
              tierUsed: attempt.tier,
              modelUsed: tier.model,
              providerUsed: tier.provider,
              credentialSource: tier.credentialSource,
              fallbackReason,
              tiers: [...tiers, ...skipped],
            };
          }
          attempt.error = [401, 403].includes(response.status)
            ? AI_USER_OAUTH_REAUTH_REQUIRED
            : redactProviderError(await response.text(), cred.apiKey);
        } catch (error) {
          if (error instanceof AiOAuthError && error.code === 'reauth_required') {
            attempt.status = 401;
            attempt.error = AI_USER_OAUTH_REAUTH_REQUIRED;
          } else if (error instanceof AiOAuthError) {
            attempt.error = error.code;
          } else {
            attempt.error = redactProviderError(error instanceof Error ? error.message : 'AI request failed', credApiKey);
          }
        }
        fallbackReason = `user_tier_failed:${attempt.status}`;
        continue;
      }

      const outcome = await callOAuthTier(
        admin as unknown as SupabaseClient | undefined,
        tier,
        body,
        timeoutMs,
        { ...oauth, scope: { kind: 'user', userId: tier.userId } },
      );
      if ('response' in outcome) {
        attempt.status = outcome.response.status;
        if (outcome.response.ok) {
          return {
            response: outcome.response,
            tierUsed: attempt.tier,
            modelUsed: tier.model,
            providerUsed: tier.provider,
            credentialSource: tier.credentialSource,
            fallbackReason,
            tiers: [...tiers, ...skipped],
          };
        }
        attempt.error = redactProviderError(await outcome.response.text(), '');
      } else {
        if (outcome.upstreamStatus !== undefined) attempt.upstreamStatus = outcome.upstreamStatus;
        if (outcome.credentialRevision !== undefined) attempt.credentialRevision = outcome.credentialRevision;
        if (outcome.error === 'oauth_credential_rejected' || outcome.error === 'reauth_required') {
          attempt.status = outcome.upstreamStatus ?? 401;
          attempt.credentialRevision = outcome.credentialRevision ?? null;
          attempt.error = AI_USER_OAUTH_REAUTH_REQUIRED;
        } else {
          attempt.error = redactProviderError(
            outcome.detail ? `${outcome.error}: ${outcome.detail}` : outcome.error,
            '',
            500,
          );
        }
      }
      fallbackReason = `user_tier_failed:${attempt.status}`;
      continue;
    }

    // The subscription pathway never resolves a platform API key: its
    // credential comes from the Vault through callOAuthTier.
    if (tier.credentialSource === 'platform' && attempt.authMethod === 'oauth') {
      const body = chatRequestForTier(requestBody, tier);
      const outcome = await callOAuthTier(admin as unknown as SupabaseClient | undefined, tier, body, timeoutMs, oauth);
      if ('response' in outcome) {
        attempt.status = outcome.response.status;
        if (outcome.response.ok) return { response: outcome.response, tierUsed: attempt.tier, modelUsed: tier.model, providerUsed: tier.provider,
          credentialSource: tier.credentialSource, fallbackReason, tiers: [...tiers, ...skipped] };
        attempt.error = redactProviderError(await outcome.response.text(), '');
      } else {
        if (outcome.upstreamStatus !== undefined) attempt.upstreamStatus = outcome.upstreamStatus;
        attempt.error = redactProviderError(
          outcome.detail ? `${outcome.error}: ${outcome.detail}` : outcome.error,
          '',
          500,
        );
      }
      continue;
    }
    // Resolve outside the provider catch: failed database reads are not missing keys.
    let apiKey = tier.apiKey;
    if (tier.credentialSource === 'platform') {
      if (!platformKeys.has(tier.provider)) platformKeys.set(tier.provider, await resolvePlatformApiKey(admin, tier.provider));
      apiKey = platformKeys.get(tier.provider)!;
    }
    if (!apiKey) { attempt.error = 'API key not configured'; continue; }
    try {
      const body = chatRequestForTier(requestBody, tier);
      const remainingMs = Math.min(timeoutMs, (oauth?.deadlineAt ?? Infinity) - Date.now());
      if (remainingMs <= 0) { attempt.error = 'request_deadline_exceeded'; break; }

      let response: Response;
      if (tier.credentialSource === 'user' && codingPlanOAuthProvider(tier.provider) !== null) {
        response = await callCodingPlanBearer(
          tier.provider,
          normalizeModelName(tier.model, tier.provider),
          body,
          apiKey,
          remainingMs,
        );
      } else {
        let baseUrl: string | undefined;
        // Guard P0-1: never consult ai_providers.api_endpoint for user credentials.
        if (tier.credentialSource !== 'user' && !BUILTIN_CHAT_PROVIDERS.has(tier.provider)) {
          const base = await loadOpenAiCompatibleBase(admin, tier.provider);
          if (!base) { attempt.error = 'Provider endpoint not configured'; continue; }
          baseUrl = base;
        }
        const endpoint = getAiEndpoint(tier.provider, apiKey, baseUrl);
        response = endpoint.kind === 'anthropic'
          ? await callAnthropic(body, apiKey, remainingMs)
          : await fetchWithTimeout(
            endpoint.apiUrl,
            {
              method: 'POST',
              headers: endpoint.headers,
              body: JSON.stringify(body),
              ...(tier.credentialSource === 'user' ? { redirect: 'error' as const } : {}),
            },
            remainingMs,
          );
      }
      attempt.status = response.status;
      if (response.ok) return { response, tierUsed: attempt.tier, modelUsed: tier.model, providerUsed: tier.provider,
        credentialSource: tier.credentialSource, fallbackReason, tiers: [...tiers, ...skipped] };
      attempt.error = tier.credentialSource === 'user' && [401, 403].includes(response.status)
        ? AI_USER_KEY_INVALID : redactProviderError(await response.text(), apiKey);
    } catch (error) {
      attempt.error = redactProviderError(error instanceof Error ? error.message : 'AI request failed', apiKey);
    }
    if (tier.credentialSource === 'user') fallbackReason = `user_tier_failed:${attempt.status}`;
  }
  const last = tiers[tiers.length - 1];
  // A chain made only of the user's rejected or tool-unsupported credential is not
  // a provider outage: keep the actionable code so callers can tell the user.
  const allUserKeyRejected = tiers.length > 0 &&
    tiers.every((t) => t.credentialSource === 'user' && t.error === AI_USER_KEY_INVALID);
  const allUserOAuthReauth = tiers.length > 0 &&
    tiers.every((t) => t.credentialSource === 'user' && t.error === AI_USER_OAUTH_REAUTH_REQUIRED);
  const allUserToolsUnsupported = tiers.length > 0 &&
    tiers.every((t) => t.credentialSource === 'user' && t.error === AI_USER_PROVIDER_TOOLS_UNSUPPORTED);
  const errorCode = capUnsupported
    ? 'ai_output_cap_unsupported'
    : allUserOAuthReauth
    ? AI_USER_OAUTH_REAUTH_REQUIRED
    : allUserToolsUnsupported
    ? AI_USER_PROVIDER_TOOLS_UNSUPPORTED
    : allUserKeyRejected
    ? AI_USER_KEY_INVALID
    : undefined;
  return { response: new Response(JSON.stringify({ error: errorCode ?? 'All AI tiers failed' }), { status: 502 }),
    tierUsed: last?.tier ?? 'last_resort', modelUsed: last?.model ?? '', providerUsed: last?.provider ?? '',
    credentialSource: last?.credentialSource, fallbackReason, errorCode, tiers: [...tiers, ...skipped] };
}

export async function callAiWithFallback(
  requestBody: Record<string, unknown>,
  primaryProvider: string,
  primaryModel: string,
  fallbackProvider: string,
  fallbackModel: string,
  lastResortProvider?: string,
  lastResortModel?: string,
): Promise<AiCallResult> {
  const result = await callAiChain(undefined, requestBody, platformChatTiers({ primaryProvider, primaryModel,
    fallbackProvider, fallbackModel, lastResortProvider, lastResortModel }));
  // The positional API keeps its last-resort label even when slot two is unset.
  if (!fallbackProvider || !fallbackModel) {
    if (result.tiers[1]) result.tiers[1].tier = 'last_resort';
    if (result.tierUsed === 'fallback') result.tierUsed = 'last_resort';
  }
  return result;
}

/**
 * Log an AI call to system_logs.
 *
 * `options` is optional and only affects a failed call: `failureMessage`
 * replaces the default failure text and `failureLevel` replaces the default
 * 'error' level. It exists for the case where the provider answered and only
 * the answer was unusable, which is not a provider outage. A caller that
 * passes neither keeps the previous behaviour exactly.
 */
export async function logAiCall(
  supabaseAdmin: SupabaseClient,
  feature: string,
  source: string,
  userId: string | null,
  success: boolean,
  result: AiCallResult,
  extraMeta?: Record<string, unknown>,
  options?: { failureMessage?: string; failureLevel?: 'warn' | 'error' },
): Promise<void> {
  try {
    const tierDetails: Record<string, unknown> = {};
    for (const t of result.tiers) {
      tierDetails[t.reason === 'tier_cap' ? `skipped_${Object.keys(tierDetails).length}` : t.tier] = {
        provider: t.provider,
        model: t.model,
        status: t.status,
        ...(t.upstreamStatus !== undefined ? { upstream_status: t.upstreamStatus } : {}),
        error: t.error || undefined,
        credential_source: t.credentialSource,
        reason: t.reason,
      };
    }

    const { error } = await supabaseAdmin.from('system_logs').insert({
      level: success ? 'info' : (options?.failureLevel ?? 'error'),
      category: 'ai',
      source,
      message: success
        ? `AI ${feature} succeeded using ${result.modelUsed} (${result.tierUsed})`
        : (options?.failureMessage ?? `AI ${feature} failed after all fallback tiers`),
      user_id: userId,
      metadata: {
        feature,
        model_used: result.modelUsed,
        provider_used: result.providerUsed,
        tier_used: result.tierUsed,
        credential_source: result.credentialSource,
        fallback_reason: result.fallbackReason,
        success,
        tiers: tierDetails,
        ...extraMeta,
      },
    });
    if (error) throw new Error(`AI call log write failed: ${(error as { message?: string }).message ?? 'unknown'}`);
  } catch (e) {
    console.error('Failed to log AI call:', e instanceof Error ? e.message : e);
  }
}
