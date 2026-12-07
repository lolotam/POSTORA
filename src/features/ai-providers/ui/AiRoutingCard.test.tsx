import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import { connectedKey, fakeGateway, model, queryWrapper } from "../tests/fixtures";
import { AiRoutingCard } from "./AiRoutingCard";
import type { AiProvidersGateway, KeyStatus } from "../application/ports";

async function select(label: string, option: string | RegExp) {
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
  it("shows connection type choice for user_only and user_first, and hides it for postora_only", async () => {
    await mount();
    expect(screen.queryByRole("radiogroup", { name: "Connection method" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    expect(screen.getByText("How would you like to connect?")).toBeInTheDocument();
    const methodGroup = screen.getByRole("radiogroup", { name: "Connection method" });
    expect(within(methodGroup).getByRole("radio", { name: "API" })).toBeChecked();
    expect(within(methodGroup).getByRole("radio", { name: "Auth" })).not.toBeChecked();

    fireEvent.click(screen.getByRole("radio", { name: "Use my keys first, then POSTORA" }));
    expect(screen.getByRole("radiogroup", { name: "Connection method" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Use POSTORA providers" }));
    expect(screen.queryByRole("radiogroup", { name: "Connection method" })).not.toBeInTheDocument();
  });

  it("lists all 4 API providers as selectable with no key saved and never shows admin subscriptions", async () => {
    const gateway = fakeGateway();
    gateway.listKeys.mockResolvedValue([]);
    await mount(gateway);
    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    expect(screen.getByText("Choose a provider to connect an API key and select a model.")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("combobox", { name: "All provider" }), { key: "Enter" });

    const options = await screen.findAllByRole("option");
    expect(options).toHaveLength(4);
    for (const label of [
      "OpenAI (Not connected)",
      "Anthropic (Not connected)",
      "Google Gemini (Not connected)",
      "OpenRouter (Not connected)",
    ]) {
      const option = screen.getByRole("option", { name: label });
      expect(option).not.toHaveAttribute("data-disabled");
    }
    expect(screen.queryByText(/Managed by POSTORA administrator/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Claude subscription/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/OpenAI Codex subscription/i)).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
  });

  it("shows connected, invalid, and not-connected hints in API provider options and keeps model disabled until active", async () => {
    const gateway = fakeGateway();
    gateway.listKeys.mockResolvedValue([connectedKey, { ...connectedKey, provider_code: "claude", status: "invalid" }]);
    await mount(gateway);
    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "All provider" }), { key: "Enter" });

    expect(await screen.findByRole("option", { name: "OpenAI (Connected)" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Anthropic (Invalid)" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Google Gemini (Not connected)" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "OpenRouter (Not connected)" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("option", { name: "Anthropic (Invalid)" }));
    const invalidRow = screen.getByRole("region", { name: "Anthropic" });
    expect(within(invalidRow).getByText("Invalid — reconnect")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "All model" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save routing" })).toBeDisabled();
  });

  it("choosing an API provider shows its key row inline and enables the model dropdown after saving a key", async () => {
    let savedKeys: KeyStatus[] = [];
    const gateway = fakeGateway();
    gateway.listKeys.mockImplementation(async () => savedKeys);
    gateway.saveKey.mockImplementation(async provider => {
      const next: KeyStatus = { ...connectedKey, provider_code: provider };
      savedKeys = [next];
      return next;
    });
    await mount(gateway);
    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    expect(screen.queryByRole("region", { name: "OpenAI" })).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "All model" })).toBeDisabled();

    await select("All provider", "OpenAI (Not connected)");
    const row = screen.getByRole("region", { name: "OpenAI" });
    expect(within(row).getByText("Not connected")).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "All model" })).toBeDisabled();

    fireEvent.change(within(row).getByLabelText("OpenAI API key"), { target: { value: "sk-user-key-1234" } });
    fireEvent.click(within(row).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.getByRole("combobox", { name: "All model" })).toBeEnabled());
    expect(within(row).getByText("Connected · ends in ••••1234")).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Test" })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Remove" })).toBeInTheDocument();

    await select("All model", "Test model");
    fireEvent.click(screen.getByRole("button", { name: "Save routing" }));
    await waitFor(() => expect(gateway.upsertPreference).toHaveBeenCalledWith({
      capability: "*",
      mode: "user_only",
      preferred_provider_code: "openai",
      preferred_model_id: model.model_id,
      allow_platform_fallback: false,
    }));
  });

  it("Auth lists user-level providers as disabled coming soon without admin subscriptions and shows disabled Sign in buttons", async () => {
    const gateway = fakeGateway();
    await mount(gateway);
    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    fireEvent.click(screen.getByRole("radio", { name: "Auth" }));

    expect(screen.getByRole("combobox", { name: "All model" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save routing" })).toBeDisabled();

    fireEvent.keyDown(screen.getByRole("combobox", { name: "All provider" }), { key: "Enter" });
    const options = await screen.findAllByRole("option");
    expect(options).toHaveLength(4);
    for (const label of [
      "OpenAI (Coming soon)",
      "Anthropic (Coming soon)",
      "Google Gemini (Coming soon)",
      "OpenRouter (Coming soon)",
    ]) {
      expect(screen.getByRole("option", { name: label })).toHaveAttribute("data-disabled");
    }
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });

    const signInRegion = screen.getByRole("region", { name: "Sign in with provider" });
    expect(within(signInRegion).getByText("Signing in with your own provider account or subscription is coming soon. Use an API key to connect right now.")).toBeInTheDocument();
    const buttons = within(signInRegion).getAllByRole("button", { name: "Sign in" });
    expect(buttons).toHaveLength(4);
    for (const button of buttons) expect(button).toBeDisabled();
    expect(within(signInRegion).getAllByText("Coming soon")).toHaveLength(4);
    expect(screen.queryByText(/Managed by POSTORA administrator/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Claude subscription/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/OpenAI Codex subscription/i)).not.toBeInTheDocument();
    expect(gateway.upsertPreference).not.toHaveBeenCalled();
  });

  it("requires fallback consent and saves true only for user_first", async () => {
    const gateway = await mount();
    fireEvent.click(screen.getByRole("radio", { name: "Use my keys first, then POSTORA" }));
    await select("All provider", /OpenAI/);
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
    await select("All provider", /OpenAI/);
    await select("All model", "Test model");
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save routing" }));
    await waitFor(() => expect(gateway.upsertPreference).toHaveBeenCalledWith(expect.objectContaining({ mode: "user_only", allow_platform_fallback: false })));
  });
  it("saves a Chat override with inline provider flow and Follow global deletes only that capability", async () => {
    const gateway = await mount();
    fireEvent.click(screen.getByRole("button", { name: "Chat (captions & hashtags)" }));
    const chat = within(screen.getByRole("region", { name: "Chat (captions & hashtags)" }));
    fireEvent.click(chat.getByRole("radio", { name: "Use only my keys" }));
    expect(screen.getByRole("radiogroup", { name: "Connection method" })).toBeInTheDocument();
    fireEvent.keyDown(chat.getByRole("combobox", { name: "Chat provider" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "OpenAI (Connected)" }));
    expect(screen.getByRole("region", { name: "OpenAI" })).toBeInTheDocument();

    fireEvent.click(chat.getByRole("radio", { name: "Use POSTORA providers" }));
    fireEvent.click(chat.getByRole("button", { name: "Save routing" }));
    await waitFor(() => expect(gateway.upsertPreference).toHaveBeenCalledExactlyOnceWith({ capability: "chat", mode: "postora_only", preferred_provider_code: null, preferred_model_id: null, allow_platform_fallback: false }));
    await waitFor(() => expect(chat.getByRole("button", { name: "Save routing" })).toBeEnabled());
    fireEvent.click(chat.getByRole("radio", { name: "Follow global" }));
    fireEvent.click(chat.getByRole("button", { name: "Save routing" }));
    await waitFor(() => expect(gateway.deletePreference).toHaveBeenCalledExactlyOnceWith("chat"));
    expect(gateway.upsertPreference).toHaveBeenCalledTimes(1);
  });
  it("renders one shared connection method and key row even when multiple capabilities use keys", async () => {
    await mount();
    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    await select("All provider", "OpenAI (Connected)");

    fireEvent.click(screen.getByRole("button", { name: "Chat (captions & hashtags)" }));
    const chat = within(screen.getByRole("region", { name: "Chat (captions & hashtags)" }));
    fireEvent.click(chat.getByRole("radio", { name: "Use only my keys" }));
    fireEvent.keyDown(chat.getByRole("combobox", { name: "Chat provider" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "OpenAI (Connected)" }));

    expect(screen.getAllByText("How would you like to connect?")).toHaveLength(1);
    expect(screen.getAllByRole("radiogroup", { name: "Connection method" })).toHaveLength(1);
    expect(screen.getAllByRole("region", { name: "OpenAI" })).toHaveLength(1);
  });
  it("keeps key controls reachable as a safe default without writable routing defaults on preferences error", async () => {
    const gateway = fakeGateway();
    gateway.listKeys.mockResolvedValue([]);
    gateway.getPreferences.mockRejectedValue(new Error("read failed"));
    render(<AiRoutingCard gateway={gateway} userId="user-1" />, queryWrapper());
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load routing settings");
    expect(screen.queryByRole("button", { name: "Save routing" })).not.toBeInTheDocument();

    expect(screen.getByText("How would you like to connect?")).toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "Connection method" })).toBeInTheDocument();
    await select("Provider", "OpenAI (Not connected)");
    const row = within(screen.getByRole("region", { name: "OpenAI" }));
    expect(row.getByLabelText("OpenAI API key")).toBeInTheDocument();
    expect(row.getByRole("button", { name: "Save" })).toBeInTheDocument();
  });
  it("keeps user key controls visible when preferences are user_only and listModels fails", async () => {
    const gateway = fakeGateway();
    gateway.listKeys.mockResolvedValue([]);
    gateway.getPreferences.mockResolvedValue([
      {
        capability: "*",
        mode: "user_only",
        preferred_provider_code: "openai",
        preferred_model_id: model.model_id,
        allow_platform_fallback: false,
      },
    ]);
    gateway.listModels.mockRejectedValue(new Error("models failed"));
    render(<AiRoutingCard gateway={gateway} userId="user-1" />, queryWrapper());
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load routing settings");
    expect(screen.queryByRole("button", { name: "Save routing" })).not.toBeInTheDocument();

    expect(screen.getByRole("radiogroup", { name: "Connection method" })).toBeInTheDocument();
    const row = within(screen.getByRole("region", { name: "OpenAI" }));
    expect(row.getByLabelText("OpenAI API key")).toBeInTheDocument();
    expect(row.getByRole("button", { name: "Save" })).toBeInTheDocument();
  });

  it("uses translated human capability labels in aria-labels and id/htmlFor on radio items", async () => {
    await mount();
    expect(screen.getByRole("radiogroup", { name: "All routing mode" })).toBeInTheDocument();
    const userOnlyRadio = screen.getByRole("radio", { name: "Use only my keys" });
    expect(userOnlyRadio.id).toBeTruthy();
    expect(document.querySelector(`label[for="${userOnlyRadio.id}"]`)).toHaveTextContent("Use only my keys");

    fireEvent.click(userOnlyRadio);
    const apiRadio = screen.getByRole("radio", { name: "API" });
    const authRadio = screen.getByRole("radio", { name: "Auth" });
    expect(apiRadio.id).toBeTruthy();
    expect(authRadio.id).toBeTruthy();
    expect(document.querySelector(`label[for="${apiRadio.id}"]`)).toHaveTextContent("API");
    expect(document.querySelector(`label[for="${authRadio.id}"]`)).toHaveTextContent("Auth");
    expect(screen.getByRole("combobox", { name: "All provider" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "All model" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Chat (captions & hashtags)" }));
    expect(screen.getByRole("radiogroup", { name: "Chat routing mode" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Agent replies" }));
    expect(screen.getByRole("radiogroup", { name: "Agent routing mode" })).toBeInTheDocument();

    await i18n.changeLanguage("ar");
    expect(screen.getByRole("radiogroup", { name: "وضع التوجيه لـ الكل" })).toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "طريقة الربط" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "API" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "المصادقة" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "مزوّد الكل" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "موديل الكل" })).toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "وضع التوجيه لـ الدردشة" })).toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "وضع التوجيه لـ الوكيل" })).toBeInTheDocument();
  });
});
