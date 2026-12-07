import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { connectedKey, fakeGateway, model, queryWrapper } from "../tests/fixtures";
import { AiRoutingCard } from "./AiRoutingCard";
import { useAiProviderKeys } from "./useAiProviderKeys";
import type { AiProvidersGateway } from '../application/ports';

async function select(label: string, option: string) {
  fireEvent.keyDown(screen.getByRole("combobox", { name: label }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("option", { name: option }));
}
async function mount(gateway: AiProvidersGateway = fakeGateway()) {
  render(<AiRoutingCard gateway={gateway} userId="user-1" />, queryWrapper());
  await screen.findByRole("region", { name: "Global routing" });
  return gateway;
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
    expect(screen.getAllByRole("option").map(option => option.textContent)).toEqual(["OpenAI"]);
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    expect(screen.getByRole("button", { name: "Save routing" })).toBeDisabled();
    expect(gateway.upsertPreference).not.toHaveBeenCalled();
    expect(routingListPolicy).not.toHaveBeenCalled();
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
    const gateway = await mount();
    fireEvent.click(screen.getByRole("radio", { name: "Use my keys first, then POSTORA" }));
    await select("All provider", "OpenAI");
    await select("All model", "Test model");
    const save = screen.getByRole("button", { name: "Save routing" });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "If my key fails or is invalid, run the request on POSTORA's providers and quota instead." }));
    fireEvent.click(save);
    await waitFor(() => expect(gateway.upsertPreference).toHaveBeenCalledWith({ capability: "*", mode: "user_first", preferred_provider_code: "openai", preferred_model_id: model.model_id, allow_platform_fallback: true }));
  });
  it("hides consent for user_only and saves false", async () => {
    const gateway = await mount();
    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    await select("All provider", "OpenAI");
    await select("All model", "Test model");
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save routing" }));
    await waitFor(() => expect(gateway.upsertPreference).toHaveBeenCalledWith(expect.objectContaining({ mode: "user_only", allow_platform_fallback: false })));
  });
  it("offers only connected providers, excluding invalid and absent keys", async () => {
    const gateway = fakeGateway();
    gateway.listKeys.mockResolvedValue([connectedKey, { ...connectedKey, provider_code: "claude", status: "invalid" }]);
    await mount(gateway);
    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "All provider" }), { key: "Enter" });
    expect(await screen.findAllByRole("option")).toHaveLength(1);
    expect(screen.getByRole("option", { name: "OpenAI" })).toBeInTheDocument();
  });
  it("saves a Chat override and Follow global deletes only that capability", async () => {
    const gateway = await mount();
    fireEvent.click(screen.getByRole("button", { name: "Chat (captions & hashtags)" }));
    const chat = within(screen.getByRole("region", { name: "Chat (captions & hashtags)" }));
    fireEvent.click(chat.getByRole("radio", { name: "Use POSTORA providers" }));
    fireEvent.click(chat.getByRole("button", { name: "Save routing" }));
    await waitFor(() => expect(gateway.upsertPreference).toHaveBeenCalledExactlyOnceWith({ capability: "chat", mode: "postora_only", preferred_provider_code: null, preferred_model_id: null, allow_platform_fallback: false }));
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
    render(<AiRoutingCard gateway={gateway} userId="user-1" onUsesKeysChange={onUsesKeysChange} keysSlot={<div>Your AI keys slot</div>} />, queryWrapper());
    const global = await screen.findByRole("region", { name: "Global routing" });
    expect(onUsesKeysChange).toHaveBeenLastCalledWith(false);
    expect(within(global).queryByText("Your AI keys slot")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Use my keys first, then POSTORA" }));
    expect(onUsesKeysChange).toHaveBeenLastCalledWith(true);
    const slot = within(global).getByText("Your AI keys slot");
    const hint = within(global).getByText("Save an AI key to choose a provider and model.");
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
