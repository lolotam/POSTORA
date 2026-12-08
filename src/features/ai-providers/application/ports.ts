export const PROVIDERS = {
  openai: "OpenAI",
  claude: "Anthropic",
  gemini: "Google Gemini",
  openrouter: "OpenRouter",
  moonshot: "Kimi Code (kimi.ai)",
  zai: "GLM Coding Plan (Z.ai)",
  minimax: "MiniMax Coding Plan",
} as const;

export type ProviderCode = keyof typeof PROVIDERS;
export type Capability = "*" | "chat" | "agent";
export type RoutingMode = "postora_only" | "user_first" | "user_only";
export type AuthMethod = "api_key" | "oauth";

export const CODING_KEY_PROVIDERS: readonly ProviderCode[] = ["moonshot", "zai", "minimax"];

export function isCodingKeyProvider(code: ProviderCode): boolean {
  return (CODING_KEY_PROVIDERS as readonly string[]).includes(code);
}

export const USER_OAUTH_PROVIDERS = [
  "openai-codex",
  "anthropic",
  "kimi-coding",
  "zai-coding",
  "minimax-code",
  "openrouter",
] as const;

export type UserOAuthProviderId = (typeof USER_OAUTH_PROVIDERS)[number];
export type UserOAuthFlow = "device_code" | "pkce_paste" | "pkce_callback";
export type UserOAuthStatus = "connected" | "reauth_required";

export const USER_OAUTH_PROVIDER_LABELS: Record<UserOAuthProviderId, string> = {
  "openai-codex": "OpenAI (ChatGPT)",
  anthropic: "Anthropic (Claude)",
  "kimi-coding": "Kimi Code (kimi.ai)",
  "zai-coding": "GLM Coding Plan (Z.ai)",
  "minimax-code": "MiniMax Coding Plan",
  openrouter: "OpenRouter",
};

export const OAUTH_PROVIDER_TO_CODE: Record<UserOAuthProviderId, Exclude<ProviderCode, "gemini">> = {
  "openai-codex": "openai",
  anthropic: "claude",
  "kimi-coding": "moonshot",
  "zai-coding": "zai",
  "minimax-code": "minimax",
  openrouter: "openrouter",
};

const CODE_TO_OAUTH_PROVIDER: Partial<Record<ProviderCode, UserOAuthProviderId>> = {
  openai: "openai-codex",
  claude: "anthropic",
  moonshot: "kimi-coding",
  zai: "zai-coding",
  minimax: "minimax-code",
  openrouter: "openrouter",
};

export function oauthProviderForCode(code: ProviderCode): UserOAuthProviderId | null {
  return CODE_TO_OAUTH_PROVIDER[code] ?? null;
}

export function codeForOAuthProvider(oauthProvider: UserOAuthProviderId): Exclude<ProviderCode, "gemini"> {
  return OAUTH_PROVIDER_TO_CODE[oauthProvider];
}

/**
 * Default v1 tool-calling support matrix per provider and credential kind.
 * Only catalog API keys and OpenRouter PKCE sign-in support function tools in v1.
 */
export const DEFAULT_TOOL_SUPPORT: Record<ProviderCode, { api_key: boolean; oauth: boolean }> = {
  openai: { api_key: true, oauth: false },
  claude: { api_key: true, oauth: false },
  gemini: { api_key: true, oauth: false },
  openrouter: { api_key: true, oauth: true },
  moonshot: { api_key: false, oauth: false },
  zai: { api_key: false, oauth: false },
  minimax: { api_key: false, oauth: false },
};

export interface KeyStatus {
  id?: string;
  user_id?: string;
  provider_code: ProviderCode;
  key_hint: string | null;
  status: "active" | "invalid";
  last_verified_at: string | null;
  updated_at?: string;
}

export interface RoutingPreference {
  capability: Capability;
  mode: RoutingMode;
  preferred_provider_code: ProviderCode | null;
  preferred_model_id: string | null;
  preferred_auth_method?: AuthMethod;
  allow_platform_fallback: boolean;
  updated_at?: string;
}

export interface ProviderModel {
  id: string;
  model_id: string;
  name: string;
  provider_code: ProviderCode;
}

export type ToolSupportPolicy = Record<ProviderCode, { api_key: boolean; oauth: boolean }>;

export interface AiProvidersGateway {
  listKeys(): Promise<KeyStatus[]>;
  saveKey(provider: ProviderCode, key: string): Promise<KeyStatus>;
  testKey(provider: ProviderCode): Promise<KeyStatus>;
  deleteKey(provider: ProviderCode): Promise<void>;
  getPreferences(): Promise<RoutingPreference[]>;
  upsertPreference(preference: RoutingPreference): Promise<void>;
  deletePreference(capability: Capability): Promise<void>;
  listModels(provider?: ProviderCode, authMethod?: AuthMethod): Promise<ProviderModel[]>;
  routingListPolicy?(): Promise<{ enabled: boolean; supports_tools?: ToolSupportPolicy }>;
}

export interface UserOAuthConnection {
  status: UserOAuthStatus;
  account_label: string | null;
  expires_at: string | null;
  connected_at: string;
}

export interface UserOAuthCapabilityEntry {
  oauth_provider: UserOAuthProviderId;
  provider_code: Exclude<ProviderCode, "gemini">;
  flow: UserOAuthFlow;
  fallback_flow: "pkce_paste" | null;
  enabled: boolean;
  supports_tools: boolean;
  connection: UserOAuthConnection | null;
}

export interface UserOAuthCapabilities {
  enabled: boolean;
  providers: UserOAuthCapabilityEntry[];
}

export interface DeviceAttempt {
  attempt: string;
  verification_uri: string;
  user_code: string | null;
  interval: number;
  expires_at: string;
  flow?: UserOAuthFlow;
}

export type DevicePollResult =
  | { status: "pending"; interval: number }
  | { status: "slow_down" }
  | { status: "connected"; connection: UserOAuthConnection }
  | { status: "expired" | "denied"; message: string };

export interface UserAiOAuthGateway {
  capabilities(): Promise<UserOAuthCapabilities>;
  start(provider: UserOAuthProviderId): Promise<{ authorize_url: string; flow: UserOAuthFlow }>;
  finish(provider: UserOAuthProviderId, pasted: string): Promise<{ connection: UserOAuthConnection }>;
  startDevice(provider: UserOAuthProviderId): Promise<DeviceAttempt>;
  poll(provider: UserOAuthProviderId, attempt: string): Promise<DevicePollResult>;
  cancelDevice(provider: UserOAuthProviderId, attempt?: string): Promise<{ cancelled: boolean }>;
  disconnect(provider: UserOAuthProviderId): Promise<{ disconnected: boolean }>;
  test(provider: UserOAuthProviderId, modelId?: string): Promise<{ ok: boolean; model?: string; error?: string }>;
  listModels(provider: UserOAuthProviderId): Promise<{ models: ProviderModel[]; source: "live" | "fallback" }>;
}
