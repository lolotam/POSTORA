import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { queryWrapper } from "../tests/fixtures";
import { AiProvidersPanel } from "./AiProvidersPanel";

const state = vi.hoisted(() => ({
  enabled: false,
  flagsLoading: false,
  roleLoading: false,
  preferences: [] as unknown[],
  preferencesError: null as { code: string } | null,
}));
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/useFeatureFlags", () => ({ useFeatureFlags: () => ({ flags: { byokProviders: state.enabled }, isLoading: state.flagsLoading }) }));
vi.mock("@/hooks/useUserRole", () => ({ useUserRole: () => ({ isAdmin: true, isLoading: state.roleLoading }) }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: { id: "user-1" } }) }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { functions: { invoke }, from: (table: string) => {
  const rows = table === "user_ai_routing_preferences" ? state.preferences : [];
  const error = table === "user_ai_routing_preferences" ? state.preferencesError : null;
  const query = {
    select: () => query,
    eq: () => query,
    in: () => query,
    order: () => Promise.resolve({ data: rows, error }),
    maybeSingle: () => Promise.resolve({ data: null, error: null }),
    then: (resolve: (value: unknown) => void) => Promise.resolve({ data: rows, error }).then(resolve),
  };
  return query;
} } }));

describe("AI providers panel gate", () => {
  beforeEach(() => {
    Object.assign(state, { enabled: false, flagsLoading: false, roleLoading: false, preferences: [], preferencesError: null });
    invoke.mockReset().mockImplementation(async (_fn: string, opts?: { body?: { action?: string } }) => {
      const action = opts?.body?.action;
      if (action === "list") return { data: { ok: true, data: { keys: [] } }, error: null };
      if (action === "list_models") return { data: { ok: true, data: { models: [] } }, error: null };
      return { data: { ok: true, data: {} }, error: null };
    });
  });

  it("renders nothing and performs no feature queries with the flag off", () => {
    const { container } = render(<AiProvidersPanel />, queryWrapper());
    expect(container).toBeEmptyDOMElement();
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each(["flagsLoading", "roleLoading"] as const)("shows a skeleton while %s even if enabled", field => {
    state.enabled = true;
    state[field] = true;
    render(<AiProvidersPanel />, queryWrapper());
    expect(screen.getByRole("status", { name: "Loading AI provider settings" })).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("renders routing first and hides connection controls when routing is Postora only", async () => {
    state.enabled = true;
    render(<AiProvidersPanel />, queryWrapper());
    await screen.findByRole("region", { name: "Global routing" });
    const routingTitle = screen.getByText("Routing");
    const waitlistTitle = screen.getByText("Connect ChatGPT / Codex subscription (beta waitlist)");
    expect(routingTitle.compareDocumentPosition(waitlistTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText("How would you like to connect?")).not.toBeInTheDocument();
    expect(screen.queryByRole("radiogroup", { name: "Connection method" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "All provider" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "OpenAI" })).not.toBeInTheDocument();
  });

  it("renders one inline connection type and provider flow inside Routing for user_first and user_only without a duplicate keys card", async () => {
    state.enabled = true;
    render(<AiProvidersPanel />, queryWrapper());
    await screen.findByRole("region", { name: "Global routing" });

    fireEvent.click(screen.getByRole("radio", { name: "Use my keys first, then POSTORA" }));
    expect(screen.getAllByText("How would you like to connect?")).toHaveLength(1);

    fireEvent.keyDown(screen.getByRole("combobox", { name: "All provider" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "OpenAI (Not connected)" }));
    expect(await screen.findByRole("region", { name: "OpenAI" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    expect(screen.getAllByText("How would you like to connect?")).toHaveLength(1);
    expect(screen.getByRole("region", { name: "OpenAI" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Chat (captions & hashtags)" }));
    const chat = within(screen.getByRole("region", { name: "Chat (captions & hashtags)" }));
    fireEvent.click(chat.getByRole("radio", { name: "Use only my keys" }));
    fireEvent.keyDown(chat.getByRole("combobox", { name: "Chat provider" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "OpenAI (Not connected)" }));
    expect(screen.getAllByText("How would you like to connect?")).toHaveLength(1);
    expect(screen.getAllByRole("region", { name: "OpenAI" })).toHaveLength(1);

    fireEvent.click(chat.getByRole("radio", { name: "Follow global" }));
    fireEvent.click(within(screen.getByRole("region", { name: "Global routing" })).getByRole("radio", { name: "Use POSTORA providers" }));
    expect(screen.queryByText("How would you like to connect?")).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "OpenAI" })).not.toBeInTheDocument();
  });

  it("shows inline connection controls and key row on initial load when persisted routing uses user keys", async () => {
    state.enabled = true;
    state.preferences = [
      {
        capability: "*",
        mode: "user_only",
        preferred_provider_code: "openai",
        preferred_model_id: "gpt-test",
        allow_platform_fallback: false,
      },
    ];
    render(<AiProvidersPanel />, queryWrapper());
    await screen.findByRole("region", { name: "Global routing" });
    expect(screen.getAllByText("How would you like to connect?")).toHaveLength(1);
    expect(screen.getByRole("region", { name: "OpenAI" })).toBeInTheDocument();
  });

  it("remembers API vs Auth choice when toggling routing modes", async () => {
    state.enabled = true;
    render(<AiProvidersPanel />, queryWrapper());
    await screen.findByRole("region", { name: "Global routing" });

    fireEvent.click(screen.getByRole("radio", { name: "Use my keys first, then POSTORA" }));
    fireEvent.click(screen.getByRole("radio", { name: "Auth" }));
    const signInRegion = screen.getByRole("region", { name: "Sign in with provider" });
    expect(within(signInRegion).getAllByText("Coming soon")).toHaveLength(4);

    fireEvent.click(screen.getByRole("radio", { name: "Use POSTORA providers" }));
    expect(screen.queryByRole("region", { name: "Sign in with provider" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    expect(screen.getByRole("radio", { name: "Auth" })).toBeChecked();
    expect(screen.getByRole("region", { name: "Sign in with provider" })).toBeInTheDocument();
  });

  it("keeps user key controls visible when preferences are user_only and list_models fails", async () => {
    state.enabled = true;
    state.preferences = [
      {
        capability: "*",
        mode: "user_only",
        preferred_provider_code: "openai",
        preferred_model_id: "gpt-test",
        allow_platform_fallback: false,
      },
    ];
    invoke.mockImplementation(async (_fn: string, opts?: { body?: { action?: string } }) => {
      const action = opts?.body?.action;
      if (action === "list") return { data: { ok: true, data: { keys: [] } }, error: null };
      if (action === "list_models") return { data: { ok: false, code: "MODELS_FAILED" }, error: null };
      return { data: { ok: true, data: {} }, error: null };
    });
    render(<AiProvidersPanel />, queryWrapper());
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load routing settings.");
    expect(screen.queryByRole("button", { name: "Save routing" })).not.toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "Connection method" })).toBeInTheDocument();
    const row = within(screen.getByRole("region", { name: "OpenAI" }));
    expect(row.getByLabelText("OpenAI API key")).toBeInTheDocument();
    expect(row.getByRole("button", { name: "Save" })).toBeInTheDocument();
    expect(screen.queryByText(/Managed by POSTORA administrator/i)).not.toBeInTheDocument();
  });

  it("keeps key controls reachable as a safe default without writable routing defaults on preferences error", async () => {
    state.enabled = true;
    state.preferencesError = { code: "PREFS_READ_FAILED" };
    render(<AiProvidersPanel />, queryWrapper());
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load routing settings.");
    expect(screen.queryByRole("button", { name: "Save routing" })).not.toBeInTheDocument();
    expect(screen.getByText("How would you like to connect?")).toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "Connection method" })).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Provider" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "OpenAI (Not connected)" }));
    const row = within(screen.getByRole("region", { name: "OpenAI" }));
    expect(row.getByLabelText("OpenAI API key")).toBeInTheDocument();
    expect(row.getByRole("button", { name: "Save" })).toBeInTheDocument();
  });

  it("preserves partially typed key when switching connection types or toggling routing modes", async () => {
    state.enabled = true;
    render(<AiProvidersPanel />, queryWrapper());
    await screen.findByRole("region", { name: "Global routing" });

    fireEvent.click(screen.getByRole("radio", { name: "Use my keys first, then POSTORA" }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "All provider" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "OpenAI (Not connected)" }));
    const openAiInput = within(await screen.findByRole("region", { name: "OpenAI" })).getByLabelText("OpenAI API key");
    fireEvent.change(openAiInput, { target: { value: "sk-draft-value" } });

    fireEvent.click(screen.getByRole("radio", { name: "Auth" }));
    fireEvent.click(screen.getByRole("radio", { name: "API" }));
    expect(within(await screen.findByRole("region", { name: "OpenAI" })).getByLabelText("OpenAI API key")).toHaveValue("sk-draft-value");

    fireEvent.click(screen.getByRole("radio", { name: "Use POSTORA providers" }));
    expect(screen.queryByRole("region", { name: "OpenAI" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    expect(within(await screen.findByRole("region", { name: "OpenAI" })).getByLabelText("OpenAI API key")).toHaveValue("sk-draft-value");
  });
});
