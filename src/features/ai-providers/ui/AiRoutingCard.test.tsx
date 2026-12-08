import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { AiProvidersGateway, UserAiOAuthGateway } from "../application/ports";
import {
  connectedKey,
  defaultOAuthCapabilities,
  fakeGateway,
  fakeOAuthGateway,
  model,
  queryWrapper,
} from "../tests/fixtures";
import { AiRoutingCard } from "./AiRoutingCard";
import { useAiProviderKeys } from "./useAiProviderKeys";

async function select(label: string, option: string) {
  fireEvent.keyDown(screen.getByRole("combobox", { name: label }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("option", { name: option }));
}
async function mount(gateway: AiProvidersGateway = fakeGateway(), oauthGateway?: UserAiOAuthGateway) {
  render(<AiRoutingCard gateway={gateway} oauthGateway={oauthGateway} userId="user-1" />, queryWrapper());
  await screen.findByRole("region", { name: "Global routing" });
  return { gateway, oauthGateway };
}

describe("Routing", () => {
  afterEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("lists only connected providers, with no API/Auth headings or admin subscriptions, even when the list policy is on", async () => {
    const gateway = fakeGateway();
    const routingListPolicy = vi.fn(async () => ({ enabled: true }));
    await mount({ ...gateway, routingListPolicy });
    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "All provider" }), { key: "Enter" });
    await screen.findByRole("listbox");
    expect(screen.queryByRole("group", { name: "API" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Auth" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("option").map(option => option.textContent)).toEqual(["OpenAI — API key"]);
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    expect(screen.getByRole("button", { name: "Save routing" })).toBeDisabled();
    expect(gateway.upsertPreference).not.toHaveBeenCalled();
    expect(routingListPolicy).not.toHaveBeenCalled();
  });

  it("lists connected API keys and OAuth pairs, disables text-only in agent, and excludes reauth_required", async () => {
    const gateway = fakeGateway();
    gateway.listKeys.mockResolvedValue([
      connectedKey,
      { ...connectedKey, id: "k2", provider_code: "moonshot", status: "active" },
    ]);
    const oauthGateway = fakeOAuthGateway({
      enabled: true,
      providers: [
        {
          ...defaultOAuthCapabilities.providers[0], // openai-codex (text only)
          connection: {
            status: "connected",
            account_label: "alice@example.com",
            expires_at: null,
            connected_at: "2026-12-08T00:00:00Z",
          },
        },
        {
          ...defaultOAuthCapabilities.providers[1], // anthropic reauth_required
          connection: {
            status: "reauth_required",
            account_label: "bob@example.com",
            expires_at: null,
            connected_at: "2026-12-08T00:00:00Z",
          },
        },
        defaultOAuthCapabilities.providers[2],
        defaultOAuthCapabilities.providers[3],
        defaultOAuthCapabilities.providers[4],
        {
          ...defaultOAuthCapabilities.providers[5], // openrouter (supports tools)
          connection: {
            status: "connected",
            account_label: null,
            expires_at: null,
            connected_at: "2026-12-08T00:00:00Z",
          },
        },
      ],
    });
    oauthGateway.listModels.mockResolvedValue({
      source: "live",
      models: [
        { id: "openai:oauth:gpt-5.2-codex", model_id: "gpt-5.2-codex", name: "GPT 5.2 Codex", provider_code: "openai" },
      ],
    });

    await mount(gateway, oauthGateway);
    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "All provider" }), { key: "Enter" });
    await screen.findByRole("listbox");
    const globalOptions = screen.getAllByRole("option");
    expect(globalOptions.map(o => o.textContent)).toEqual([
      "OpenAI — API key",
      "Kimi Code (kimi.ai) — API key (Text only)",
      "OpenAI — ChatGPT subscription (Text only)",
      "Anthropic — Claude subscription (Needs sign-in again)",
      "OpenRouter — Sign in",
    ]);
    expect(screen.getByRole("option", { name: "Anthropic — Claude subscription (Needs sign-in again)" })).toHaveAttribute("aria-disabled", "true");

    // Pick OpenAI — ChatGPT subscription and save OAuth preference.
    fireEvent.click(screen.getByRole("option", { name: "OpenAI — ChatGPT subscription (Text only)" }));
    await waitFor(() => expect(oauthGateway.listModels).toHaveBeenCalledWith("openai-codex"));
    await select("All model", "GPT 5.2 Codex");
    fireEvent.click(screen.getByRole("button", { name: "Save routing" }));
    await waitFor(() =>
      expect(gateway.upsertPreference).toHaveBeenCalledWith({
        capability: "*",
        mode: "user_only",
        preferred_provider_code: "openai",
        preferred_model_id: "gpt-5.2-codex",
        preferred_auth_method: "oauth",
        allow_platform_fallback: false,
      }));

    // In Agent replies, text-only options are disabled while OpenAI API key and OpenRouter Sign in stay enabled.
    fireEvent.click(screen.getByRole("button", { name: "Agent replies" }));
    const agent = within(screen.getByRole("region", { name: "Agent replies" }));
    fireEvent.click(agent.getByRole("radio", { name: "Use only my keys" }));
    fireEvent.keyDown(agent.getByRole("combobox", { name: "Agent provider" }), { key: "Enter" });
    expect(await screen.findByRole("option", { name: "OpenAI — ChatGPT subscription (Text only)" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("option", { name: "Kimi Code (kimi.ai) — API key (Text only)" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("option", { name: "OpenRouter — Sign in" })).not.toHaveAttribute("aria-disabled", "true");
  });

  it("shows Your AI keys under the overrides when only a Chat override uses keys", async () => {
    const gateway = fakeGateway();
    gateway.listKeys.mockResolvedValue([]);
    gateway.getPreferences.mockResolvedValue([
      { capability: "chat", mode: "user_first", preferred_provider_code: null, preferred_model_id: null, allow_platform_fallback: true },
    ]);
    render(<AiRoutingCard gateway={gateway} userId="user-1" keysSlot={<div>Your AI keys slot</div>} />, queryWrapper());
    const global = await screen.findByRole("region", { name: "Global routing" });
    expect(within(global).queryByText("Your AI keys slot")).not.toBeInTheDocument();
    expect(screen.getAllByText("Your AI keys slot")).toHaveLength(1);
  });

  it("keeps Your AI keys reachable when the models read fails", async () => {
    const gateway = fakeGateway();
    gateway.listModels.mockRejectedValue(new Error("models failed"));
    gateway.getPreferences.mockResolvedValue([
      { capability: "*", mode: "user_only", preferred_provider_code: "openai", preferred_model_id: model.model_id, allow_platform_fallback: false },
    ]);
    render(<AiRoutingCard gateway={gateway} userId="user-1" keysSlot={<div>Your AI keys slot</div>} />, queryWrapper());
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load routing settings");
    expect(screen.getByText("Your AI keys slot")).toBeInTheDocument();
  });

  it("surfaces a failed OAuth capabilities read as an alert without hiding API key routing", async () => {
    const gateway = fakeGateway();
    const oauthGateway = fakeOAuthGateway();
    oauthGateway.capabilities.mockRejectedValue(new Error("status_read_failed"));
    await mount(gateway, oauthGateway);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load provider sign-in options.");
    expect(screen.getByRole("region", { name: "Global routing" })).toBeInTheDocument();
  });

  it("does not loop reads when the keys read keeps failing and the keys card retries on mount", async () => {
    const gateway = fakeGateway();
    gateway.listKeys.mockRejectedValue(new Error("keys failed"));
    gateway.getPreferences.mockResolvedValue([
      { capability: "*", mode: "user_only", preferred_provider_code: "openai", preferred_model_id: model.model_id, allow_platform_fallback: false },
    ]);
    function KeysProbe() {
      useAiProviderKeys(gateway, "user-1");
      return <div>Your AI keys slot</div>;
    }
    render(<AiRoutingCard gateway={gateway} userId="user-1" keysSlot={<KeysProbe />} />, queryWrapper());
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load routing settings");
    const calls = gateway.listKeys.mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(gateway.listKeys.mock.calls.length).toBeLessThanOrEqual(calls + 1);
    expect(screen.getByText("Your AI keys slot")).toBeInTheDocument();
  });

  it("requires fallback consent and saves true only for user_first", async () => {
    const { gateway } = await mount();
    fireEvent.click(screen.getByRole("radio", { name: "Use my keys first, then POSTORA" }));
    await select("All provider", "OpenAI — API key");
    await select("All model", "Test model");
    const save = screen.getByRole("button", { name: "Save routing" });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "If my key fails or is invalid, run the request on POSTORA's providers and quota instead." }));
    fireEvent.click(save);
    await waitFor(() =>
      expect(gateway.upsertPreference).toHaveBeenCalledWith({
        capability: "*",
        mode: "user_first",
        preferred_provider_code: "openai",
        preferred_model_id: model.model_id,
        preferred_auth_method: "api_key",
        allow_platform_fallback: true,
      }));
  });

  it("hides consent for user_only and saves false", async () => {
    const { gateway } = await mount();
    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    await select("All provider", "OpenAI — API key");
    await select("All model", "Test model");
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save routing" }));
    await waitFor(() =>
      expect(gateway.upsertPreference).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: "user_only",
          preferred_auth_method: "api_key",
          allow_platform_fallback: false,
        }),
      ));
  });

  it("offers only connected providers, excluding invalid and absent keys", async () => {
    const gateway = fakeGateway();
    gateway.listKeys.mockResolvedValue([connectedKey, { ...connectedKey, provider_code: "claude", status: "invalid" }]);
    await mount(gateway);
    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "All provider" }), { key: "Enter" });
    expect(await screen.findAllByRole("option")).toHaveLength(1);
    expect(screen.getByRole("option", { name: "OpenAI — API key" })).toBeInTheDocument();
  });

  it("saves a Chat override and Follow global deletes only that capability", async () => {
    const { gateway } = await mount();
    fireEvent.click(screen.getByRole("button", { name: "Chat (captions & hashtags)" }));
    const chat = within(screen.getByRole("region", { name: "Chat (captions & hashtags)" }));
    fireEvent.click(chat.getByRole("radio", { name: "Use POSTORA providers" }));
    fireEvent.click(chat.getByRole("button", { name: "Save routing" }));
    await waitFor(() =>
      expect(gateway.upsertPreference).toHaveBeenCalledExactlyOnceWith({
        capability: "chat",
        mode: "postora_only",
        preferred_provider_code: null,
        preferred_model_id: null,
        preferred_auth_method: "api_key",
        allow_platform_fallback: false,
      }));
    await waitFor(() => expect(chat.getByRole("button", { name: "Save routing" })).toBeEnabled());
    fireEvent.click(chat.getByRole("radio", { name: "Follow global" }));
    fireEvent.click(chat.getByRole("button", { name: "Save routing" }));
    await waitFor(() => expect(gateway.deletePreference).toHaveBeenCalledExactlyOnceWith("chat"));
    expect(gateway.upsertPreference).toHaveBeenCalledTimes(1);
  });

  it("does not render writable defaults after a failed preferences read", async () => {
    const gateway = fakeGateway();
    gateway.getPreferences.mockRejectedValue(new Error("read failed"));
    render(<AiRoutingCard gateway={gateway} userId="user-1" />, queryWrapper());
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load routing settings");
    expect(screen.queryByRole("button", { name: "Save routing" })).not.toBeInTheDocument();
  });

  it("notifies onUsesKeysChange, shows the keys slot above the pickers, and hides the pickers until a key is saved", async () => {
    const gateway = fakeGateway();
    gateway.listKeys.mockResolvedValue([]);
    const onUsesKeysChange = vi.fn();
    render(
      <AiRoutingCard gateway={gateway} userId="user-1" onUsesKeysChange={onUsesKeysChange} keysSlot={<div>Your AI keys slot</div>} />,
      queryWrapper(),
    );
    const global = await screen.findByRole("region", { name: "Global routing" });
    expect(onUsesKeysChange).toHaveBeenLastCalledWith(false);
    expect(within(global).queryByText("Your AI keys slot")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Use my keys first, then POSTORA" }));
    expect(onUsesKeysChange).toHaveBeenLastCalledWith(true);
    const slot = within(global).getByText("Your AI keys slot");
    const hint = within(global).getByText("Save an AI key or sign in with a provider to choose a provider and model.");
    expect(slot.compareDocumentPosition(hint) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(global).queryByRole("combobox")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    expect(onUsesKeysChange).toHaveBeenLastCalledWith(true);

    fireEvent.click(screen.getByRole("radio", { name: "Use POSTORA providers" }));
    expect(onUsesKeysChange).toHaveBeenLastCalledWith(false);
  });

  it("derives usesKeys from preferences when policy fails, hides while loading, and defaults to true on preferences error", async () => {
    const pendingGateway = fakeGateway();
    pendingGateway.getPreferences.mockImplementation(() => new Promise(() => {}));
    const onPending = vi.fn();
    render(<AiRoutingCard gateway={pendingGateway} userId="user-1" onUsesKeysChange={onPending} />, queryWrapper());
    expect(onPending).toHaveBeenLastCalledWith(false);

    const policyFailGateway = fakeGateway();
    policyFailGateway.getPreferences.mockResolvedValue([
      {
        capability: "*",
        mode: "user_only",
        preferred_provider_code: "openai",
        preferred_model_id: model.model_id,
        allow_platform_fallback: false,
      },
    ]);
    const onPolicyFail = vi.fn();
    const failingPolicy = vi.fn().mockRejectedValue(new Error("policy failed"));
    render(
      <AiRoutingCard
        gateway={{ ...policyFailGateway, routingListPolicy: failingPolicy }}
        userId="user-1"
        onUsesKeysChange={onPolicyFail}
      />,
      queryWrapper(),
    );
    await waitFor(() => expect(onPolicyFail).toHaveBeenLastCalledWith(true));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(failingPolicy).not.toHaveBeenCalled();

    const prefsFailGateway = fakeGateway();
    prefsFailGateway.getPreferences.mockRejectedValue(new Error("prefs failed"));
    const onPrefsFail = vi.fn();
    render(<AiRoutingCard gateway={prefsFailGateway} userId="user-1" onUsesKeysChange={onPrefsFail} />, queryWrapper());
    await waitFor(() => expect(onPrefsFail).toHaveBeenLastCalledWith(true));
  });

  it("uses translated human capability labels in aria-labels and id/htmlFor on radio items", async () => {
    await mount();
    expect(screen.getByRole("radiogroup", { name: "All routing mode" })).toBeInTheDocument();
    const userOnlyRadio = screen.getByRole("radio", { name: "Use only my keys" });
    expect(userOnlyRadio.id).toBeTruthy();
    expect(document.querySelector(`label[for="${userOnlyRadio.id}"]`)).toHaveTextContent("Use only my keys");

    fireEvent.click(userOnlyRadio);
    expect(screen.getByRole("combobox", { name: "All provider" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "All model" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Chat (captions & hashtags)" }));
    expect(screen.getByRole("radiogroup", { name: "Chat routing mode" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Agent replies" }));
    expect(screen.getByRole("radiogroup", { name: "Agent routing mode" })).toBeInTheDocument();

    await i18n.changeLanguage("ar");
    expect(screen.getByRole("radiogroup", { name: "وضع التوجيه لـ الكل" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "مزوّد الكل" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "موديل الكل" })).toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "وضع التوجيه لـ الدردشة" })).toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "وضع التوجيه لـ الوكيل" })).toBeInTheDocument();
  });
});
