import { beforeEach, describe, expect, it, vi } from "vitest";
import { USER_AI_OAUTH_INVALID_RESPONSE, createUserAiOAuthGateway } from "./userAiOAuthGateway";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { functions: { invoke } },
}));

const gateway = createUserAiOAuthGateway();

const validCapabilities = {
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
      connection: {
        status: "connected",
        account_label: "user@example.com",
        expires_at: "2027-01-01T00:00:00Z",
        connected_at: "2026-12-08T00:00:00Z",
      },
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

describe("User AI OAuth gateway", () => {
  beforeEach(() => {
    invoke.mockReset();
  });

  it("parses capabilities for all 6 providers", async () => {
    invoke.mockResolvedValueOnce({ data: validCapabilities, error: null });
    const caps = await gateway.capabilities();
    expect(invoke).toHaveBeenCalledWith("user-ai-provider-auth", {
      body: { action: "capabilities" },
      timeout: 30_000,
    });
    expect(caps.enabled).toBe(true);
    expect(caps.providers).toHaveLength(6);
    expect(caps.providers[1].connection?.status).toBe("connected");
    expect(caps.providers[5].supports_tools).toBe(true);
  });

  it("rejects capabilities read failure instead of returning empty or disabled", async () => {
    invoke.mockResolvedValueOnce({
      data: null,
      error: { context: new Response(JSON.stringify({ error: "flag_read_failed" }), { status: 503 }) },
    });
    await expect(gateway.capabilities()).rejects.toMatchObject({
      message: "flag_read_failed",
      code: "flag_read_failed",
    });
  });

  it("rejects mismatched oauth_provider and provider_code with invalid response code", async () => {
    invoke.mockResolvedValueOnce({
      data: {
        enabled: true,
        providers: [{ ...validCapabilities.providers[0], provider_code: "claude" }],
      },
      error: null,
    });
    await expect(gateway.capabilities()).rejects.toMatchObject({
      message: USER_AI_OAUTH_INVALID_RESPONSE,
      code: USER_AI_OAUTH_INVALID_RESPONSE,
    });
  });

  it("handles start, finish, startDevice, poll, cancelDevice, disconnect, and test", async () => {
    invoke.mockResolvedValueOnce({
      data: { authorize_url: "https://openrouter.ai/auth?state=s1", flow: "pkce_callback" },
      error: null,
    });
    expect(await gateway.start("openrouter")).toEqual({
      authorize_url: "https://openrouter.ai/auth?state=s1",
      flow: "pkce_callback",
    });

    const conn = {
      status: "connected",
      account_label: "a@b.com",
      expires_at: null,
      connected_at: "2026-12-08T00:00:00Z",
    };
    invoke.mockResolvedValueOnce({ data: { connection: conn }, error: null });
    expect(await gateway.finish("anthropic", "code#state")).toEqual({ connection: conn });

    invoke.mockResolvedValueOnce({
      data: {
        attempt: "att-1",
        verification_uri: "https://auth.openai.com/device",
        user_code: "ABCD-1234",
        interval: 5,
        expires_at: "2026-12-08T00:15:00Z",
        flow: "device_code",
      },
      error: null,
    });
    expect(await gateway.startDevice("openai-codex")).toMatchObject({
      attempt: "att-1",
      user_code: "ABCD-1234",
      interval: 5,
    });

    invoke.mockResolvedValueOnce({ data: { status: "pending", interval: 5 }, error: null });
    expect(await gateway.poll("openai-codex", "att-1")).toEqual({ status: "pending", interval: 5 });

    invoke.mockResolvedValueOnce({ data: { status: "slow_down" }, error: null });
    expect(await gateway.poll("openai-codex", "att-1")).toEqual({ status: "slow_down" });

    invoke.mockResolvedValueOnce({ data: { cancelled: true }, error: null });
    expect(await gateway.cancelDevice("openai-codex", "att-1")).toEqual({ cancelled: true });

    invoke.mockResolvedValueOnce({ data: { disconnected: true }, error: null });
    expect(await gateway.disconnect("zai-coding")).toEqual({ disconnected: true });

    invoke.mockResolvedValueOnce({ data: { ok: true, model: "gpt-5.2-codex" }, error: null });
    expect(await gateway.test("openai-codex")).toEqual({ ok: true, model: "gpt-5.2-codex" });
  });

  it("maps listModels into ProviderModel[] with provider_code and unique OAuth id", async () => {
    invoke.mockResolvedValueOnce({
      data: {
        source: "live",
        models: [
          { id: "gpt-5.2-codex", name: "GPT 5.2 Codex" },
          { id: "codex-mini", name: "Codex Mini" },
        ],
      },
      error: null,
    });
    const res = await gateway.listModels("openai-codex");
    expect(res).toEqual({
      source: "live",
      models: [
        { id: "openai:oauth:codex-mini", model_id: "codex-mini", name: "Codex Mini", provider_code: "openai" },
        { id: "openai:oauth:gpt-5.2-codex", model_id: "gpt-5.2-codex", name: "GPT 5.2 Codex", provider_code: "openai" },
      ],
    });
  });

  it("maps 429 HTTP responses to code '429' and transport failures to generic code", async () => {
    invoke.mockResolvedValueOnce({
      data: null,
      error: { context: new Response("", { status: 429 }) },
    });
    await expect(gateway.start("anthropic")).rejects.toMatchObject({ message: "429", code: "429" });

    invoke.mockResolvedValueOnce({
      data: null,
      error: new Error("secret leaked in transport"),
    });
    await expect(gateway.listModels("anthropic")).rejects.toMatchObject({
      message: "USER_AI_OAUTH_REQUEST_FAILED",
      code: "USER_AI_OAUTH_REQUEST_FAILED",
    });
  });
});
