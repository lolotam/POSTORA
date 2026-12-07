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
      if (action === "routing_list_policy") return { data: { ok: true, data: { enabled: false } }, error: null };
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

  it("renders routing first and hides the keys section when routing is Postora only", async () => {
    state.enabled = true;
    render(<AiProvidersPanel />, queryWrapper());
    await screen.findByRole("region", { name: "Global routing" });
    const routingTitle = screen.getByText("Routing");
    const waitlistTitle = screen.getByText("Connect ChatGPT / Codex subscription (beta waitlist)");
    expect(routingTitle.compareDocumentPosition(waitlistTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText("Your AI keys")).not.toBeInTheDocument();
  });

  it("shows Your AI keys right under Routing for user_first and user_only, and hides it on postora_only", async () => {
    state.enabled = true;
    render(<AiProvidersPanel />, queryWrapper());
    await screen.findByRole("region", { name: "Global routing" });

    fireEvent.click(screen.getByRole("radio", { name: "Use my keys first, then POSTORA" }));
    const routingTitle = screen.getByText("Routing");
    const keysTitle = screen.getByText("Your AI keys");
    const waitlistTitle = screen.getByText("Connect ChatGPT / Codex subscription (beta waitlist)");
    expect(routingTitle.compareDocumentPosition(keysTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(keysTitle.compareDocumentPosition(waitlistTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /API keys/i }));
    expect(await screen.findByRole("region", { name: "OpenAI" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    expect(screen.getByText("Your AI keys")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Use POSTORA providers" }));
    expect(screen.queryByText("Your AI keys")).not.toBeInTheDocument();
  });

  it("shows Your AI keys on initial load when persisted routing uses user keys", async () => {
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
    expect(screen.getByText("Your AI keys")).toBeInTheDocument();
  });

  it("remembers API key vs Sign in choice when toggling routing modes", async () => {
    state.enabled = true;
    render(<AiProvidersPanel />, queryWrapper());
    await screen.findByRole("region", { name: "Global routing" });

    fireEvent.click(screen.getByRole("radio", { name: "Use my keys first, then POSTORA" }));
    fireEvent.click(screen.getByRole("radio", { name: /Sign in/i }));
    const signInRegion = screen.getByRole("region", { name: "Sign in with provider" });
    expect(within(signInRegion).getAllByText("Coming soon")).toHaveLength(4);

    fireEvent.click(screen.getByRole("radio", { name: "Use POSTORA providers" }));
    expect(screen.queryByText("Your AI keys")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    expect(screen.getByRole("radio", { name: /Sign in/i })).toBeChecked();
    expect(screen.getByRole("region", { name: "Sign in with provider" })).toBeInTheDocument();
  });

  it("ignores a failed list-policy read: routing still loads and Your AI keys shows for user_only", async () => {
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
      if (action === "list_models") return { data: { ok: true, data: { models: [] } }, error: null };
      if (action === "routing_list_policy") return { data: { ok: false, code: "POLICY_FAILED" }, error: null };
      return { data: { ok: true, data: {} }, error: null };
    });
    render(<AiProvidersPanel />, queryWrapper());
    const global = await screen.findByRole("region", { name: "Global routing" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(within(global).getByText("Your AI keys")).toBeInTheDocument();
  });

  it("shows Your AI keys as a safe default when loading preferences fails", async () => {
    state.enabled = true;
    state.preferencesError = { code: "PREFS_READ_FAILED" };
    render(<AiProvidersPanel />, queryWrapper());
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load routing settings.");
    expect(screen.getByText("Your AI keys")).toBeInTheDocument();
  });

  it("preserves expanded accordion and partially typed key when toggling routing modes", async () => {
    state.enabled = true;
    render(<AiProvidersPanel />, queryWrapper());
    await screen.findByRole("region", { name: "Global routing" });

    fireEvent.click(screen.getByRole("radio", { name: "Use my keys first, then POSTORA" }));
    fireEvent.click(screen.getByRole("button", { name: /API keys/i }));
    const openAiInput = within(await screen.findByRole("region", { name: "OpenAI" })).getByLabelText("OpenAI API key");
    fireEvent.change(openAiInput, { target: { value: "sk-draft-value" } });

    fireEvent.click(screen.getByRole("radio", { name: "Use POSTORA providers" }));
    expect(screen.queryByText("Your AI keys")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Use only my keys" }));
    expect(within(await screen.findByRole("region", { name: "OpenAI" })).getByLabelText("OpenAI API key")).toHaveValue("sk-draft-value");
  });
});
