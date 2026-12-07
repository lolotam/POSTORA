import { useMemo } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderCode } from "../application/ports";
import { createSupabaseAiProvidersGateway } from "../infrastructure/supabaseAiProvidersGateway";
import { connectedKey, queryWrapper } from "../tests/fixtures";
import { ProviderRow } from "./AiProviderKeysCard";
import { useAiProviderKeys } from "./useAiProviderKeys";

const { invoke, toast } = vi.hoisted(() => ({ invoke: vi.fn(), toast: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { functions: { invoke } } }));
vi.mock("@/hooks/use-toast", () => ({ toast }));

function ProviderRowHarness({ provider = "openai", draftValue, onDraftChange }: {
  provider?: ProviderCode;
  draftValue?: string;
  onDraftChange?: (provider: ProviderCode, value: string) => void;
}) {
  const gateway = useMemo(() => createSupabaseAiProvidersGateway("user-1"), []);
  const keys = useAiProviderKeys(gateway, "user-1");
  const status = keys.data?.find(row => row.provider_code === provider);
  return <ProviderRow provider={provider} status={status} keys={keys} draftValue={draftValue} onDraftChange={onDraftChange} />;
}

describe("ProviderRow", () => {
  beforeEach(() => { invoke.mockReset(); toast.mockClear(); });
  function mount(props?: { provider?: ProviderCode; draftValue?: string; onDraftChange?: (provider: ProviderCode, value: string) => void }) {
    const context = queryWrapper();
    render(<ProviderRowHarness {...props} />, context);
    return context;
  }

  it("saves through the endpoint, clears the password, and keeps secrets out of both caches", async () => {
    let saved = false;
    const submittedValue = crypto.randomUUID().concat(connectedKey.key_hint ?? "1234");
    invoke.mockImplementation(async (_name, { body }) => {
      if (body.action === "save_key") { saved = true; return { data: { ok: true, data: { ...connectedKey, api_key: submittedValue } }, error: null }; }
      return { data: { ok: true, data: { keys: saved ? [connectedKey] : [] } }, error: null };
    });
    const { client } = mount();
    const row = within(await screen.findByRole("region", { name: "OpenAI" }));
    const input = row.getByLabelText("OpenAI API key");
    expect(row.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(input, { target: { value: submittedValue } });
    fireEvent.click(row.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(input).toHaveValue(""));
    expect(invoke).toHaveBeenCalledWith("user-ai-providers", { body: { action: "save_key", provider_code: "openai", api_key: submittedValue }, timeout: 30_000 });
    expect(await row.findByText("Connected · ends in ••••1234")).toBeInTheDocument();
    expect(screen.queryByText(submittedValue)).not.toBeInTheDocument();
    expect(JSON.stringify(client.getQueryCache().getAll().map(query => query.state))).not.toContain(submittedValue);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
  });

  it("shows an invalid-key toast without turning an unconnected row into a connection", async () => {
    invoke.mockImplementation(async (_name, { body }) => body.action === "list"
      ? { data: { ok: true, data: { keys: [] } }, error: null }
      : { data: null, error: { context: new Response(JSON.stringify({ ok: false, code: "AI_USER_KEY_INVALID" }), { status: 400 }) } });
    mount();
    const row = within(await screen.findByRole("region", { name: "OpenAI" }));
    fireEvent.change(row.getByLabelText("OpenAI API key"), { target: { value: crypto.randomUUID() } });
    fireEvent.click(row.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ description: "That API key is invalid. Check the key and try again.", variant: "destructive" })));
    expect(row.getByText("Not connected")).toBeInTheDocument();
  });

  it("requires a dialog confirmation before removing a connected key", async () => {
    invoke.mockResolvedValue({ data: { ok: true, data: { keys: [connectedKey] } }, error: null });
    mount();
    const row = within(await screen.findByRole("region", { name: "OpenAI" }));
    await row.findByText("Connected · ends in ••••1234");
    fireEvent.click(row.getByRole("button", { name: "Remove" }));
    expect(invoke).not.toHaveBeenCalledWith("user-ai-providers", { body: { action: "delete_key", provider_code: "openai" }, timeout: 30_000 });
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove key" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("user-ai-providers", { body: { action: "delete_key", provider_code: "openai" }, timeout: 30_000 }));
  });

  it("supports testing a connected key, renders invalid status, and notifies draft changes", async () => {
    invoke.mockResolvedValue({
      data: { ok: true, data: { keys: [{ ...connectedKey, status: "invalid" }] } },
      error: null,
    });
    const onDraftChange = vi.fn();
    mount({ draftValue: "sk-draft", onDraftChange });
    const row = within(await screen.findByRole("region", { name: "OpenAI" }));
    expect(await row.findByText("Invalid — reconnect")).toBeInTheDocument();
    expect(row.getByLabelText("OpenAI API key")).toHaveValue("sk-draft");
    expect(row.getByRole("button", { name: "Save" })).toBeEnabled();

    fireEvent.change(row.getByLabelText("OpenAI API key"), { target: { value: "sk-updated" } });
    expect(onDraftChange).toHaveBeenCalledWith("openai", "sk-updated");

    fireEvent.click(row.getByRole("button", { name: "Test" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("user-ai-providers", { body: { action: "test_key", provider_code: "openai" }, timeout: 30_000 }));
  });
});
