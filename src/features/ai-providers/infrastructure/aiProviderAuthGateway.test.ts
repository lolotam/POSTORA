import { describe, expect, it, vi } from "vitest";
import { aiProviderAuthGateway } from "./aiProviderAuthGateway";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { functions: { invoke } } }));

const claude = {
  provider_code: "claude", oauth_provider: "anthropic", name: "Anthropic", active: true,
  status: "connected", account_label: null, expires_at: null, models: ["claude-sonnet-4-5"],
};

// The edge function and the frontend bundle deploy separately, in either order.
describe("aiProviderAuthGateway.capabilities across a rolling deploy", () => {
  it("reads an older edge payload without flow as the paste flow", async () => {
    invoke.mockResolvedValueOnce({ data: { enabled: true, providers: [claude] }, error: null });

    const result = await aiProviderAuthGateway.capabilities();

    expect(result.providers).toEqual([{ ...claude, flow: "pkce_paste" }]);
  });

  it("drops a provider this bundle does not know and keeps the others", async () => {
    const unknown = { ...claude, provider_code: "bedrock", oauth_provider: "bedrock", flow: "pkce_paste" };
    invoke.mockResolvedValueOnce({ data: { enabled: true, providers: [unknown, claude] }, error: null });

    const result = await aiProviderAuthGateway.capabilities();

    expect(result.providers.map((p) => p.provider_code)).toEqual(["claude"]);
  });

  it("parses new device-code subscription providers (Kimi, MiniMax, Z.ai, Codex)", async () => {
    const codex = {
      provider_code: "openai",
      oauth_provider: "openai-codex",
      name: "OpenAI",
      active: true,
      status: "not_connected",
      account_label: null,
      expires_at: null,
      models: ["gpt-5.4-codex"],
      flow: "device_code",
      supports_paste_fallback: true,
    };
    const kimi = {
      ...codex,
      provider_code: "moonshot",
      oauth_provider: "kimi-coding",
      supports_paste_fallback: false,
      models: ["kimi-for-coding"],
    };
    invoke.mockResolvedValueOnce({ data: { enabled: true, providers: [codex, kimi] }, error: null });

    const result = await aiProviderAuthGateway.capabilities();
    expect(result.providers.map((p) => [p.provider_code, p.flow])).toEqual([
      ["openai", "device_code"],
      ["moonshot", "device_code"],
    ]);
  });

  it.each([
    ["a field has the wrong type", { ...claude, models: "not a list" }],
    ["it names another provider's login", { ...claude, oauth_provider: "openrouter" }],
  ])("fails the read when a provider it knows breaks the contract: %s", async (_case, broken) => {
    invoke.mockResolvedValueOnce({ data: { enabled: true, providers: [broken] }, error: null });

    await expect(aiProviderAuthGateway.capabilities()).rejects.toThrow("AI_PROVIDER_AUTH_INVALID_RESPONSE");
  });

  it("sends supports_device_code opt-in, resolves preferred_flow over legacy flow, and tolerates unknown flows", async () => {
    invoke.mockResolvedValueOnce({
      data: {
        enabled: true,
        providers: [
          { ...claude, flow: "qr_code" },
          {
            provider_code: "openai",
            oauth_provider: "openai-codex",
            name: "OpenAI",
            active: true,
            status: "not_connected",
            account_label: null,
            expires_at: null,
            models: ["gpt-5.4-codex"],
            flow: "pkce_paste",
            preferred_flow: "device_code",
            supports_paste_fallback: true,
          },
        ],
      },
      error: null,
    });

    const result = await aiProviderAuthGateway.capabilities();
    expect(invoke).toHaveBeenCalledWith("ai-provider-auth", {
      body: { action: "capabilities", supports_device_code: true },
    });
    expect(result.providers.map((p) => [p.provider_code, p.flow])).toEqual([
      ["claude", "unknown"],
      ["openai", "device_code"],
    ]);
  });

  it("resolves an explicit unknown preferred_flow without legacy flow to unknown instead of paste login", async () => {
    invoke.mockResolvedValueOnce({
      data: {
        enabled: true,
        providers: [
          { ...claude, preferred_flow: "future_qr_v2" },
        ],
      },
      error: null,
    });

    const result = await aiProviderAuthGateway.capabilities();
    expect(result.providers[0].flow).toBe("unknown");
  });

  it("sends cancel_device with provider and attempt_id", async () => {
    invoke.mockResolvedValueOnce({ data: { status: "cancelled" }, error: null });
    await aiProviderAuthGateway.cancelDevice("openai-codex", "att-cancel-1");
    expect(invoke).toHaveBeenCalledWith("ai-provider-auth", {
      body: { action: "cancel_device", oauth_provider: "openai-codex", attempt_id: "att-cancel-1" },
    });
  });

  it("parses start_device with optional expires_in_sec for clock-skew-safe scheduling", async () => {
    invoke.mockResolvedValueOnce({
      data: {
        attempt_id: "att-1",
        verification_uri: "https://auth.openai.com/codex/device",
        user_code: "ABCD-1234",
        interval_sec: 5,
        expires_at: "2026-12-01T00:15:00.000Z",
        expires_in_sec: 900,
      },
      error: null,
    });
    const res = await aiProviderAuthGateway.startDevice("openai-codex");
    expect(res.expires_in_sec).toBe(900);
  });
});
