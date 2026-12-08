// Login constants copied from @mariozechner/pi-ai@0.73.1 dist/utils/oauth/{anthropic,openai-codex}.js — pi-ai does not export them. Re-check on every pi-ai bump.
// The OpenRouter client is ours: OpenRouter runs its own PKCE flow
// (https://openrouter.ai/docs/guides/overview/auth/oauth) and pi-ai 0.73.1 has
// no OAuth provider for it — only the plain API-key provider.

import { AiOAuthError } from "./errors.ts";
import {
  CODEX_CLIENT_ID,
  parseCodexTokenCredentials,
  type DeviceAuthProviderId,
} from "./deviceClients.ts";

export type OAuthScope = { kind: "platform" } | { kind: "user"; userId: string };

export const USER_OAUTH_PROVIDERS = [
  'anthropic',
  'openai-codex',
  'openrouter',
  'kimi-coding',
  'minimax-code',
  'zai-coding',
] as const;

export type UserOAuthProviderId = (typeof USER_OAUTH_PROVIDERS)[number];

export type OAuthProviderId =
  | 'anthropic'
  | 'openai-codex'
  | 'openrouter'
  | 'kimi-coding'
  | 'minimax-code'
  | 'zai-coding';

export type OAuthProviderCode =
  | 'claude'
  | 'openai'
  | 'openrouter'
  | 'moonshot'
  | 'minimax'
  | 'zai';

export type PkceOAuthProviderId = 'anthropic' | 'openai-codex' | 'openrouter';

/** Only transports covered by the pinned function-tool wire fixtures. */
export function supportsOAuthToolTransport(provider: OAuthProviderId): boolean {
  return provider === 'anthropic' || provider === 'openai-codex';
}

/**
 * How the admin hands the authorization result back to us.
 * - `pkce_paste`: the provider lands on a callback/copy page, so the admin
 *   pastes the code or URL into the settings card.
 * - `pkce_callback`: the provider lands on our own route, which finishes the
 *   login by itself.
 * - `device_code`: the server starts a device/browser-approval session and
 *   polls until the user confirms sign-in.
 */
export type OAuthFlow = 'pkce_paste' | 'pkce_callback' | 'device_code';

export const OAUTH_PROVIDER_CODE: Record<OAuthProviderId, OAuthProviderCode> = {
  anthropic: 'claude',
  'openai-codex': 'openai',
  openrouter: 'openrouter',
  'kimi-coding': 'moonshot',
  'minimax-code': 'minimax',
  'zai-coding': 'zai',
};

export const ALL_OAUTH_PROVIDERS = Object.keys(OAUTH_PROVIDER_CODE) as readonly OAuthProviderId[];

const CODE_TO_OAUTH_PROVIDER: Record<OAuthProviderCode, OAuthProviderId> = {
  claude: 'anthropic',
  openai: 'openai-codex',
  openrouter: 'openrouter',
  moonshot: 'kimi-coding',
  minimax: 'minimax-code',
  zai: 'zai-coding',
};

export function oauthProviderForCode(providerCode: string): OAuthProviderId | null {
  return Object.hasOwn(CODE_TO_OAUTH_PROVIDER, providerCode)
    ? CODE_TO_OAUTH_PROVIDER[providerCode as OAuthProviderCode]
    : null;
}

export const OAUTH_PROVIDER_FLOW: Record<OAuthProviderId, { flow: OAuthFlow; supportsPasteFallback: boolean }> = {
  anthropic: { flow: 'pkce_paste', supportsPasteFallback: false },
  'openai-codex': { flow: 'device_code', supportsPasteFallback: true },
  openrouter: { flow: 'pkce_callback', supportsPasteFallback: false },
  'kimi-coding': { flow: 'device_code', supportsPasteFallback: false },
  'minimax-code': { flow: 'device_code', supportsPasteFallback: false },
  'zai-coding': { flow: 'device_code', supportsPasteFallback: false },
};

export function isDeviceAuthProvider(provider: OAuthProviderId): provider is DeviceAuthProviderId {
  return OAUTH_PROVIDER_FLOW[provider].flow === 'device_code';
}

export function isPkceOAuthProvider(provider: OAuthProviderId): provider is PkceOAuthProviderId {
  return provider === 'anthropic' || provider === 'openai-codex' || provider === 'openrouter';
}

function hexRandom(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// pi-ai's own expiry margin: refresh five minutes before the provider says so.
const EXPIRY_SAFETY_MS = 5 * 60 * 1000;

/**
 * The credential as it is stored in Vault. `expires` is epoch milliseconds:
 * OpenRouter's key never expires, so it carries the largest value a timestamp
 * can hold and is therefore never refreshed.
 */
export interface ZaiProjectLocation {
  organizationId: string;
  projectId: string;
  apiKeyId: string;
}

export interface OAuthCredentials {
  access: string;
  refresh: string;
  expires: number;
  /** The provider's own account id, when it carries one. */
  accountId?: string;
  /** Z.ai organization/project/key location for project-token refreshes. */
  location?: ZaiProjectLocation;
}

export interface OAuthClient {
  id: PkceOAuthProviderId;
  flow: OAuthFlow;
  authorizeUrl(challenge: string, state: string, scope?: OAuthScope): string;
  /** The address the provider redirects to. Resolved per call, not at import. */
  redirectUri(scope?: OAuthScope): string;
  createState(verifier: string): string;
  exchangeRequest(code: string, state: string, verifier: string, scope?: OAuthScope): { url: string; init: RequestInit };
  /**
   * Reads the provider's token response into the credential we store. Every
   * provider answers with its own shape, so the parsing lives with the client
   * instead of in the shared login flow.
   */
  credentialsFromToken(body: unknown, now: number): {
    credentials: OAuthCredentials;
    /** The ISO timestamp stored next to the credential. */
    expiresAt: string;
    accountLabel: string | null;
  };
}

/** The token shape Anthropic and ChatGPT both answer with. */
interface OAuthTokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
}

/** The account a stored credential belongs to, when the provider names one. */
interface TokenAccount {
  id(access: string): string | null;
  label(access: string): string | null;
}

/** Anthropic's token names no account, so there is nothing to show or require. */
const NO_ACCOUNT: TokenAccount = { id: () => null, label: () => null };

function tokenCredentials(
  body: unknown,
  now: number,
  account: TokenAccount,
  requireAccountId: boolean,
): { credentials: OAuthCredentials; expiresAt: string; accountLabel: string | null } {
  const token = (body ?? {}) as OAuthTokenResponse;
  const access = typeof token.access_token === 'string' ? token.access_token : '';
  const refresh = typeof token.refresh_token === 'string' ? token.refresh_token : '';
  const expiresIn = typeof token.expires_in === 'number' ? token.expires_in : undefined;
  if (!access || !refresh || expiresIn === undefined) {
    throw new AiOAuthError('exchange_failed', 'token response is missing required fields');
  }

  const accountId = account.id(access);
  if (requireAccountId && !accountId) {
    throw new AiOAuthError('exchange_failed', 'token response carries no ChatGPT account id');
  }

  const expires = now + expiresIn * 1000 - EXPIRY_SAFETY_MS;
  const credentials: OAuthCredentials = { access, refresh, expires };
  if (accountId) credentials.accountId = accountId;
  return {
    credentials,
    expiresAt: new Date(expires).toISOString(),
    accountLabel: account.label(access),
  };
}

const ANTHROPIC_CLIENT_ID = atob('OWQxYzI1MGEtZTYxYi00NGQ5LTg4ZWQtNTk0NGQxOTYyZjVl');

const anthropicClient: OAuthClient = {
  id: 'anthropic',
  flow: 'pkce_paste',
  redirectUri: () => 'https://platform.claude.com/oauth/code/callback',
  createState: (verifier) => verifier,
  authorizeUrl(challenge, state) {
    const params = new URLSearchParams({
      code: 'true',
      client_id: ANTHROPIC_CLIENT_ID,
      response_type: 'code',
      redirect_uri: this.redirectUri(),
      scope:
        'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
    });
    return `https://claude.ai/oauth/authorize?${params.toString()}`;
  },
  exchangeRequest(code, state, verifier) {
    return {
      url: 'https://platform.claude.com/v1/oauth/token',
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          client_id: ANTHROPIC_CLIENT_ID,
          code,
          state,
          redirect_uri: this.redirectUri(),
          code_verifier: verifier,
        }),
      },
    };
  },
  // Anthropic's token carries no account claim, so there is no label to show.
  credentialsFromToken: (body, now) => tokenCredentials(body, now, NO_ACCOUNT, false),
};

const openaiCodexClient: OAuthClient = {
  id: 'openai-codex',
  flow: 'device_code',
  redirectUri: () => 'http://localhost:1455/auth/callback',
  createState: () => hexRandom(),
  authorizeUrl(challenge, state) {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: CODEX_CLIENT_ID,
      redirect_uri: this.redirectUri(),
      scope: 'openid profile email offline_access',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      id_token_add_organizations: 'true',
      codex_cli_simplified_flow: 'true',
      originator: 'codex_cli_rs',
    });
    return `https://auth.openai.com/oauth/authorize?${params.toString()}`;
  },
  exchangeRequest(code, _state, verifier) {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: CODEX_CLIENT_ID,
      code,
      code_verifier: verifier,
      redirect_uri: this.redirectUri(),
    });
    return {
      url: 'https://auth.openai.com/oauth/token',
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      },
    };
  },
  // Codex only answers for a ChatGPT account, so the account id must be there.
  credentialsFromToken: (body, now) => parseCodexTokenCredentials(body, now),
};

/**
 * The public origin the OpenRouter callback is built from. Only the server's
 * own configuration decides it: a request header must never, or the provider
 * would hand the authorization code to whoever asked. A malformed value falls
 * back to the default rather than producing a callback nobody can reach.
 */
const DEFAULT_APP_ORIGIN = 'https://postora.cloud';
// Plain http is only safe on the developer's own machine.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function appOrigin(): string {
  const configured = Deno.env.get('PUBLIC_APP_ORIGIN');
  if (!configured) return DEFAULT_APP_ORIGIN;
  try {
    const url = new URL(configured);
    const allowedProtocol = url.protocol === 'https:' ||
      (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
    if (!allowedProtocol || url.username || url.password) return DEFAULT_APP_ORIGIN;
    if (url.pathname !== '/' || url.search || url.hash) return DEFAULT_APP_ORIGIN;
    return url.origin;
  } catch {
    return DEFAULT_APP_ORIGIN;
  }
}

/** The route the admin OpenRouter redirect lands on. */
export const OPENROUTER_CALLBACK_PATH = '/admin/settings/ai/oauth/openrouter/callback';
/** The route the user OpenRouter redirect lands on. */
export const USER_OPENROUTER_CALLBACK_PATH = '/settings/ai/oauth/openrouter/callback';

// OpenRouter's key is permanent: there is no refresh token and no expiry.
// The largest timestamp keeps it fresh forever, so it is never refreshed.
const OPENROUTER_KEY_EXPIRES = 8_640_000_000_000_000;
const OPENROUTER_KEY_EXPIRES_AT = '9999-12-31T00:00:00Z';

const openrouterClient: OAuthClient = {
  id: 'openrouter',
  flow: 'pkce_callback',
  redirectUri: (scope?: OAuthScope) =>
    `${appOrigin()}${scope?.kind === 'user' ? USER_OPENROUTER_CALLBACK_PATH : OPENROUTER_CALLBACK_PATH}`,
  createState: () => hexRandom(),
  authorizeUrl(challenge, state, scope?: OAuthScope) {
    const params = new URLSearchParams({
      // OpenRouter documents that it returns `state` unchanged on the callback.
      // The callback itself carries no query string: a provider that appends
      // `?code=` to it would otherwise produce an address with two `?`.
      callback_url: this.redirectUri(scope),
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
    });
    return `https://openrouter.ai/auth?${params.toString()}`;
  },
  exchangeRequest(code, _state, verifier) {
    return {
      url: 'https://openrouter.ai/api/v1/auth/keys',
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code,
          code_verifier: verifier,
          code_challenge_method: 'S256',
        }),
      },
    };
  },
  credentialsFromToken(body) {
    const key = (body as { key?: unknown } | null | undefined)?.key;
    if (typeof key !== 'string' || key.length === 0) {
      throw new AiOAuthError('exchange_failed', 'the exchange response carries no API key');
    }
    return {
      credentials: { access: key, refresh: '', expires: OPENROUTER_KEY_EXPIRES },
      expiresAt: OPENROUTER_KEY_EXPIRES_AT,
      accountLabel: null,
    };
  },
};

export const OAUTH_CLIENTS: Record<PkceOAuthProviderId, OAuthClient> = {
  anthropic: anthropicClient,
  'openai-codex': openaiCodexClient,
  openrouter: openrouterClient,
};
