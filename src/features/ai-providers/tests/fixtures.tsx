import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { vi } from "vitest";
import type {
  AiProvidersGateway,
  KeyStatus,
  ProviderModel,
  UserAiOAuthGateway,
  UserOAuthCapabilities,
} from "../application/ports";

export const connectedKey: KeyStatus = {
  id: "key-1",
  user_id: "user-1",
  provider_code: "openai",
  key_hint: "1234",
  status: "active",
  last_verified_at: "2026-09-06T10:00:00Z",
};
export const model: ProviderModel = {
  id: "model-1",
  model_id: "gpt-test",
  name: "Test model",
  provider_code: "openai",
};

export const defaultOAuthCapabilities: UserOAuthCapabilities = {
  enabled: true,
  providers: [
    {
      oauth_provider: "openai-codex",
      provider_code: "openai",
      flow: "device_code",
      fallback_flow: "pkce_paste",
      enabled: true,
      supports_tools: false,
      connection: null,
    },
    {
      oauth_provider: "anthropic",
      provider_code: "claude",
      flow: "pkce_paste",
      fallback_flow: null,
      enabled: true,
      supports_tools: false,
      connection: null,
    },
    {
      oauth_provider: "kimi-coding",
      provider_code: "moonshot",
      flow: "device_code",
      fallback_flow: null,
      enabled: true,
      supports_tools: false,
      connection: null,
    },
    {
      oauth_provider: "zai-coding",
      provider_code: "zai",
      flow: "device_code",
      fallback_flow: null,
      enabled: true,
      supports_tools: false,
      connection: null,
    },
    {
      oauth_provider: "minimax-code",
      provider_code: "minimax",
      flow: "device_code",
      fallback_flow: null,
      enabled: true,
      supports_tools: false,
      connection: null,
    },
    {
      oauth_provider: "openrouter",
      provider_code: "openrouter",
      flow: "pkce_callback",
      fallback_flow: null,
      enabled: true,
      supports_tools: true,
      connection: null,
    },
  ],
};

export function fakeGateway() {
  return {
    listKeys: vi.fn<AiProvidersGateway["listKeys"]>().mockResolvedValue([connectedKey]),
    saveKey: vi.fn<AiProvidersGateway["saveKey"]>().mockResolvedValue(connectedKey),
    testKey: vi.fn<AiProvidersGateway["testKey"]>().mockResolvedValue(connectedKey),
    deleteKey: vi.fn<AiProvidersGateway["deleteKey"]>().mockResolvedValue(undefined),
    getPreferences: vi.fn<AiProvidersGateway["getPreferences"]>().mockResolvedValue([]),
    upsertPreference: vi.fn<AiProvidersGateway["upsertPreference"]>().mockResolvedValue(undefined),
    deletePreference: vi.fn<AiProvidersGateway["deletePreference"]>().mockResolvedValue(undefined),
    listModels: vi.fn<AiProvidersGateway["listModels"]>().mockResolvedValue([model]),
  };
}

export function fakeOAuthGateway(capabilities: UserOAuthCapabilities = defaultOAuthCapabilities) {
  return {
    capabilities: vi.fn<UserAiOAuthGateway["capabilities"]>().mockResolvedValue(capabilities),
    start: vi.fn<UserAiOAuthGateway["start"]>().mockResolvedValue({
      authorize_url: "https://auth.example.com/authorize?state=st-1",
      flow: "pkce_paste",
    }),
    finish: vi.fn<UserAiOAuthGateway["finish"]>().mockResolvedValue({
      connection: {
        status: "connected",
        account_label: "user@example.com",
        expires_at: null,
        connected_at: "2026-12-08T00:00:00Z",
      },
    }),
    startDevice: vi.fn<UserAiOAuthGateway["startDevice"]>().mockResolvedValue({
      attempt: "att-1",
      verification_uri: "https://auth.example.com/device",
      user_code: "ABCD-1234",
      interval: 5,
      expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
      flow: "device_code",
    }),
    poll: vi.fn<UserAiOAuthGateway["poll"]>().mockResolvedValue({
      status: "pending",
      interval: 5,
    }),
    cancelDevice: vi.fn<UserAiOAuthGateway["cancelDevice"]>().mockResolvedValue({ cancelled: true }),
    disconnect: vi.fn<UserAiOAuthGateway["disconnect"]>().mockResolvedValue({ disconnected: true }),
    test: vi.fn<UserAiOAuthGateway["test"]>().mockResolvedValue({ ok: true, model: "gpt-5.2-codex" }),
    listModels: vi.fn<UserAiOAuthGateway["listModels"]>().mockResolvedValue({
      source: "live",
      models: [
        {
          id: "openai:oauth:gpt-5.2-codex",
          model_id: "gpt-5.2-codex",
          name: "GPT 5.2 Codex",
          provider_code: "openai",
        },
      ],
    }),
  };
}

export function queryWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }
  return { client, wrapper: Wrapper };
}
