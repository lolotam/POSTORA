import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseAiProvidersGateway } from "./supabaseAiProvidersGateway";

const { invoke, response, operations } = vi.hoisted(() => ({
  invoke: vi.fn(),
  response: { data: null as unknown, error: null as null | { code: string } },
  operations: [] as Array<[string, ...unknown[]]>,
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    functions: { invoke },
    from: (table: string) => {
      operations.push(["from", table]);
      const query = {
        select: (...args: unknown[]) => { operations.push(["select", ...args]); return query; },
        eq: (...args: unknown[]) => { operations.push(["eq", ...args]); return query; },
        in: (...args: unknown[]) => { operations.push(["in", ...args]); return query; },
        order: () => query,
        maybeSingle: () => query,
        upsert: (...args: unknown[]) => { operations.push(["upsert", ...args]); return query; },
        delete: () => { operations.push(["delete"]); return query; },
        then: (resolve: (value: typeof response) => void) => Promise.resolve(response).then(resolve),
      };
      return query;
    },
  },
}));
const gateway = createSupabaseAiProvidersGateway("user-1");

describe("Supabase AI provider gateway", () => {
  beforeEach(() => {
    response.data = null;
    response.error = null;
    invoke.mockReset();
    operations.length = 0;
  });

  it("getPreferences throws a coded Error on a failed read and normalizes preferred_auth_method", async () => {
    response.error = { code: "42501" };
    await expect(gateway.getPreferences()).rejects.toMatchObject({ message: "42501", code: "42501" });

    response.error = null;
    response.data = [
      {
        capability: "*",
        mode: "user_only",
        preferred_provider_code: "openai",
        preferred_model_id: "gpt-5",
        preferred_auth_method: null,
        allow_platform_fallback: false,
      },
      {
        capability: "chat",
        mode: "user_first",
        preferred_provider_code: "claude",
        preferred_model_id: "claude-sonnet-4-5",
        preferred_auth_method: "oauth",
        allow_platform_fallback: true,
      },
    ];
    const prefs = await gateway.getPreferences();
    expect(operations).toContainEqual([
      "select",
      "capability, mode, preferred_provider_code, preferred_model_id, preferred_auth_method, allow_platform_fallback, updated_at",
    ]);
    expect(prefs[0].preferred_auth_method).toBe("api_key");
    expect(prefs[1].preferred_auth_method).toBe("oauth");
  });

  it("lists models through the Edge Function, supporting all 7 providers and optional provider/authMethod", async () => {
    invoke.mockResolvedValueOnce({
      data: {
        ok: true,
        data: {
          models: [
            { id: "m2", model_id: "claude-sonnet-5", name: "Claude Sonnet 5", provider_code: "claude" },
            { id: "m1", model_id: "gpt-x", name: "A GPT", provider_code: "openai" },
            { id: "m4", model_id: "kimi-for-coding", name: "Kimi for Coding", provider_code: "moonshot" },
            { id: "m3", model_id: "other", name: "Other", provider_code: "xai" },
          ],
        },
      },
      error: null,
    });
    const models = await gateway.listModels();
    expect(invoke).toHaveBeenCalledWith("user-ai-providers", { body: { action: "list_models" }, timeout: 30_000 });
    expect(operations).toEqual([]);
    expect(models.map((m) => m.model_id)).toEqual(["gpt-x", "claude-sonnet-5", "kimi-for-coding"]);

    invoke.mockResolvedValueOnce({
      data: {
        ok: true,
        data: {
          models: [
            { id: "moonshot:kimi-for-coding", model_id: "kimi-for-coding", name: "Kimi for Coding", provider_code: "moonshot" },
          ],
        },
      },
      error: null,
    });
    const codingModels = await gateway.listModels("moonshot", "api_key");
    expect(invoke).toHaveBeenLastCalledWith("user-ai-providers", {
      body: { action: "list_models", provider_code: "moonshot", auth_method: "api_key" },
      timeout: 30_000,
    });
    expect(codingModels.map((m) => m.model_id)).toEqual(["kimi-for-coding"]);
  });

  it("listModels throws the envelope code on a failed catalog read", async () => {
    invoke.mockResolvedValue({ data: { ok: false, code: "STORE_FAILED" }, error: null });
    await expect(gateway.listModels()).rejects.toMatchObject({ message: "STORE_FAILED", code: "STORE_FAILED" });
  });

  it("forwards supports_tools from routingListPolicy when present", async () => {
    const supportsTools = {
      openai: { api_key: true, oauth: false },
      claude: { api_key: true, oauth: false },
      gemini: { api_key: true, oauth: false },
      openrouter: { api_key: true, oauth: true },
      moonshot: { api_key: false, oauth: false },
      zai: { api_key: false, oauth: false },
      minimax: { api_key: false, oauth: false },
    };
    invoke.mockResolvedValueOnce({
      data: { ok: true, data: { enabled: true, supports_tools: supportsTools } },
      error: null,
    });
    expect(await gateway.routingListPolicy?.()).toEqual({ enabled: true, supports_tools: supportsTools });
  });

  it("throws on both preference write and delete errors", async () => {
    response.error = { code: "42501" };
    await expect(gateway.upsertPreference({ capability: "chat", mode: "postora_only", preferred_provider_code: null, preferred_model_id: null, allow_platform_fallback: false })).rejects.toThrow("42501");
    await expect(gateway.deletePreference("chat")).rejects.toThrow("42501");
  });

  it.each(["AI_USER_KEY_INVALID", "AI_PROVIDER_UNREACHABLE", "AI_CONNECTION_REQUIRED"])("surfaces a failed function envelope with %s", async (code) => {
    invoke.mockResolvedValue({ data: { ok: false, code }, error: null });
    await expect(gateway.testKey("openai")).rejects.toMatchObject({ message: code, code });
  });

  it("maps a 429 HTTP response to a rate-limit code", async () => {
    invoke.mockResolvedValue({ data: null, error: { context: new Response("", { status: 429 }) } });
    await expect(gateway.testKey("openai")).rejects.toThrow("429");
  });

  it("throws on a transport error without reflecting raw error messages", async () => {
    invoke.mockResolvedValue({ data: null, error: new Error("request with a secret") });
    await expect(gateway.listKeys()).rejects.toThrow("AI_PROVIDERS_REQUEST_FAILED");
  });

  it("scopes writes to the user and writes preferred_auth_method", async () => {
    const pref = {
      capability: "chat",
      mode: "user_only",
      preferred_provider_code: "openai",
      preferred_model_id: "gpt-test",
      preferred_auth_method: "oauth",
      allow_platform_fallback: false,
    } as const;
    await gateway.upsertPreference(pref);
    expect(operations).toContainEqual([
      "upsert",
      { ...pref, user_id: "user-1" },
      { onConflict: "user_id,capability" },
    ]);
    operations.length = 0;
    await gateway.deletePreference("chat");
    expect(operations).toEqual([
      ["from", "user_ai_routing_preferences"],
      ["delete"],
      ["eq", "user_id", "user-1"],
      ["eq", "capability", "chat"],
    ]);
  });

  it("rejects invalid preferences including consent mismatch and gemini+oauth before writing", async () => {
    await expect(gateway.upsertPreference({
      capability: "*",
      mode: "user_first",
      preferred_provider_code: "openai",
      preferred_model_id: "gpt-test",
      allow_platform_fallback: false,
    })).rejects.toThrow("AI_ROUTING_PREFERENCE_INVALID");

    await expect(gateway.upsertPreference({
      capability: "*",
      mode: "user_only",
      preferred_provider_code: "gemini",
      preferred_model_id: "gemini-2.5-flash",
      preferred_auth_method: "oauth",
      allow_platform_fallback: false,
    })).rejects.toThrow("AI_ROUTING_PREFERENCE_INVALID");
    expect(operations).toEqual([]);
  });
});
