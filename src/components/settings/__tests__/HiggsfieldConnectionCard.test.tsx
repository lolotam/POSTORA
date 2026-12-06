import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HiggsfieldConnectionCard } from "../HiggsfieldConnectionCard";

const mockState = vi.hoisted(() => ({
  invoke: vi.fn(),
  toast: vi.fn(),
  save: vi.fn(),
  reload: vi.fn(),
  source: {
    connected: true,
    account: "owner@example.com" as string | null,
    saved: { imageSource: null as string | null, byoModelId: null as string | null },
    save: vi.fn(),
    loadError: false,
    reload: vi.fn(),
  },
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { functions: { invoke: mockState.invoke } },
}));

vi.mock("@/hooks/use-toast", () => ({
  toast: mockState.toast,
  useToast: () => ({ toast: mockState.toast }),
}));

vi.mock("@/hooks/useAiImageSource", () => ({
  useAiImageSource: () => ({
    connected: mockState.source.connected,
    account: mockState.source.account,
    saved: mockState.source.saved,
    save: mockState.source.save,
    loadError: mockState.source.loadError,
    reload: mockState.source.reload,
  }),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string, vars?: Record<string, unknown>) => {
      const template = typeof fallback === "string" ? fallback : key;
      if (!vars) return template;
      return Object.entries(vars).reduce(
        (acc, [name, value]) => acc.replace(new RegExp(`\\{\\{${name}\\}\\}`, "g"), String(value)),
        template,
      );
    },
  }),
}));

describe("HiggsfieldConnectionCard and the default image source", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.source.connected = true;
    mockState.source.account = "owner@example.com";
    mockState.source.saved = { imageSource: null, byoModelId: null };
    mockState.invoke.mockResolvedValue({ data: { success: true }, error: null });
  });

  it("offers the default source only when an account is connected", () => {
    render(<HiggsfieldConnectionCard />);

    expect(screen.getByText(/default image source/i)).toBeInTheDocument();
    expect(screen.getAllByRole("radio")).toHaveLength(3);
  });

  it("hides the default source when no account is connected", () => {
    mockState.source.connected = false;

    render(<HiggsfieldConnectionCard />);

    expect(screen.queryByText(/default image source/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
  });

  it("marks the saved default", () => {
    mockState.source.saved = { imageSource: "byo", byoModelId: "model-1" };

    render(<HiggsfieldConnectionCard />);

    expect(screen.getByRole("radio", { name: /my own higgsfield account/i })).toBeChecked();
  });

  it("saves the chosen default", async () => {
    render(<HiggsfieldConnectionCard />);

    await userEvent.click(screen.getByRole("radio", { name: /postora plan/i }));

    await waitFor(() => expect(mockState.source.save).toHaveBeenCalledWith({ imageSource: "platform" }));
  });

  it("removes the saved default when the choice goes back to automatic", async () => {
    mockState.source.saved = { imageSource: "byo", byoModelId: "model-1" };

    render(<HiggsfieldConnectionCard />);

    await userEvent.click(screen.getByRole("radio", { name: /automatic/i }));

    await waitFor(() => expect(mockState.source.save).toHaveBeenCalledWith({ imageSource: null }));
  });

  it("deletes the saved default when the account is disconnected", async () => {
    render(<HiggsfieldConnectionCard />);

    await userEvent.click(screen.getByRole("button", { name: /disconnect/i }));

    await waitFor(() => expect(mockState.invoke).toHaveBeenCalledWith("higgsfield-oauth", { body: { action: "disconnect", scope_kind: "user" } }));
    await waitFor(() => expect(mockState.source.save).toHaveBeenCalledWith({ imageSource: null }));
  });
});
