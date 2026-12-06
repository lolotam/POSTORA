import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ImageGenerator } from "../ImageGenerator";

const mockState = vi.hoisted(() => ({
  invoke: vi.fn(),
  toast: vi.fn(),
  save: vi.fn(),
  access: {
    mode: "trial" as string | null,
    planSlug: "free",
    trial: { limit: 3, used: 1, remaining: 2 } as { limit: number; used: number; remaining: number } | null,
    window: null as null | {
      limitHour: number | null;
      limitDay: number | null;
      usedHour: number | null;
      usedDay: number | null;
      blockReason: string | null;
      retryAfterSeconds: number | null;
    },
    isTrialLocked: false,
    retryAt: null as Date | null,
    isLoading: false,
    refresh: vi.fn(),
  },
  source: {
    connected: true,
    saved: { imageSource: null as string | null, byoModelId: null as string | null },
    save: vi.fn(),
    loadError: false,
    isLoading: false,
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

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: "user-1" }, profile: { id: "user-1" } }),
}));

vi.mock("@/hooks/useAiImageAccess", () => ({
  useAiImageAccess: () => mockState.access,
}));

vi.mock("@/hooks/useAiImageSource", () => ({
  useAiImageSource: () => mockState.source,
}));

vi.mock("@/components/ai/ResolvedModelCards", () => ({
  ResolvedModelCards: () => null,
}));
vi.mock("@/hooks/useResolvedImageModels", () => ({
  useResolvedImageModels: () => ({ tiers: [], isLoading: false }),
}));
vi.mock("@/components/post/MediaLibraryPicker", () => ({
  MediaLibraryPicker: () => null,
}));
vi.mock("@/components/post/StockMediaPicker", () => ({
  StockMediaPicker: () => null,
}));
vi.mock("@/components/post/ReferencePresets", () => ({
  ReferencePresets: () => null,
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

function httpError(body: unknown, status: number): Error & { context: Response } {
  const error = new Error("Edge Function returned a non-2xx status code") as Error & { context: Response };
  error.context = new Response(JSON.stringify(body), { status });
  return error;
}

async function openGenerator() {
  render(<ImageGenerator onImageGenerated={vi.fn()} />);
  await userEvent.click(screen.getByRole("button", { name: /generate with ai/i }));
  return screen.findByRole("dialog");
}

async function generate() {
  await userEvent.type(screen.getByPlaceholderText(/professional product photo/i), "a cat");
  await userEvent.click(screen.getByRole("button", { name: /generate image/i }));
  await waitFor(() => expect(mockState.invoke).toHaveBeenCalled());
}

describe("ImageGenerator and the image source", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.access = {
      mode: "trial",
      planSlug: "free",
      trial: { limit: 3, used: 1, remaining: 2 },
      window: null,
      isTrialLocked: false,
      retryAt: null,
      isLoading: false,
      refresh: vi.fn(),
    };
    mockState.source = {
      connected: true,
      saved: { imageSource: null, byoModelId: null },
      save: mockState.save,
      loadError: false,
      isLoading: false,
      reload: vi.fn(),
    };
    mockState.invoke.mockImplementation(async (name: string) => {
      if (name === "higgsfield-oauth") {
        return { data: { models: [{ id: "model-1", name: "Model One" }] }, error: null };
      }
      return { data: { success: true, jobId: "job-1", status: "queued" }, error: null };
    });
  });

  it("hides the selector when no own account is connected", async () => {
    mockState.source = { ...mockState.source, connected: false };

    await openGenerator();

    expect(screen.queryByText(/image source/i)).not.toBeInTheDocument();
  });

  it("sends no source for the automatic routing", async () => {
    await openGenerator();
    await generate();

    const body = mockState.invoke.mock.calls.find((call) => call[0] === "generate-image")?.[1].body;
    expect(body.source).toBeUndefined();
    expect(body.model).toBeUndefined();
  });

  it("sends the saved source", async () => {
    mockState.source = { ...mockState.source, saved: { imageSource: "platform", byoModelId: null } };

    await openGenerator();
    await generate();

    const body = mockState.invoke.mock.calls.find((call) => call[0] === "generate-image")?.[1].body;
    expect(body.source).toBe("platform");
  });

  it("sends the own account with its model and hides the trial counter", async () => {
    mockState.source = { ...mockState.source, saved: { imageSource: "byo", byoModelId: "model-1" } };

    await openGenerator();
    await waitFor(() => expect(screen.getByText("Model One")).toBeInTheDocument());
    expect(screen.queryByText(/free images left/i)).not.toBeInTheDocument();

    await generate();

    const body = mockState.invoke.mock.calls.find((call) => call[0] === "generate-image")?.[1].body;
    expect(body.source).toBe("byo");
    expect(body.model).toBe("model-1");
  });

  it("disables Generate when the saved settings cannot be read", async () => {
    mockState.source = { ...mockState.source, loadError: true };

    await openGenerator();

    expect(await screen.findByText(/could not read your image source settings/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /generate image/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /^retry$/i })).toBeInTheDocument();
  });

  it("disables Generate until the saved source is resolved", async () => {
    // A user whose saved source is "byo" must not send a request without a
    // source: the server would route it through the plan admission and spend
    // the trial instead of the user's own account.
    mockState.source = { ...mockState.source, isLoading: true };

    await openGenerator();

    expect(screen.getByRole("button", { name: /generate image/i })).toBeDisabled();
  });

  it("sends no request while the saved source is still loading", async () => {
    mockState.source = { ...mockState.source, isLoading: true };

    await openGenerator();
    await userEvent.type(screen.getByPlaceholderText(/professional product photo/i), "a cat");
    // The button is disabled, so a click cannot slip a request through.
    await userEvent.click(screen.getByRole("button", { name: /generate image/i }));

    expect(mockState.invoke).not.toHaveBeenCalled();
  });

  it("a source pick in the generator does not overwrite the saved default", async () => {
    await openGenerator();
    const dialog = await screen.findByRole("dialog");
    // The source selector is the first one in the dialog.
    await userEvent.click(within(dialog).getAllByRole("combobox")[0]);
    await userEvent.click(await screen.findByRole("option", { name: /postora plan/i }));

    // The saved default belongs to the Settings card: a per-generation pick
    // must not rewrite it.
    expect(mockState.save).not.toHaveBeenCalled();

    await generate();
    const body = mockState.invoke.mock.calls.find((call) => call[0] === "generate-image")?.[1].body;
    expect(body.source).toBe("platform");
  });

  it("sends a new request id after the source changed", async () => {
    // The billing source is part of the request: the same prompt on another
    // account is another request, never a replay of the old one.
    await openGenerator();
    await userEvent.type(screen.getByPlaceholderText(/professional product photo/i), "a cat");
    await userEvent.click(screen.getByRole("button", { name: /generate image/i }));
    await waitFor(() => expect(mockState.invoke).toHaveBeenCalledTimes(1));

    const dialog = screen.getByRole("dialog");
    await userEvent.click(within(dialog).getAllByRole("combobox")[0]);
    await userEvent.click(await screen.findByRole("option", { name: /postora plan/i }));

    await userEvent.click(screen.getByRole("button", { name: /generate image/i }));
    await waitFor(() => expect(mockState.invoke).toHaveBeenCalledTimes(2));

    const bodies = mockState.invoke.mock.calls
      .filter((call) => call[0] === "generate-image")
      .map((call) => call[1].body);
    expect(bodies[1].source).toBe("platform");
    expect(bodies[1].request_id).not.toBe(bodies[0].request_id);
  });

  it("offers the settings when the own account is not connected", async () => {
    mockState.source = { ...mockState.source, saved: { imageSource: "byo", byoModelId: "model-1" } };
    mockState.invoke.mockImplementation(async (name: string) => {
      if (name === "generate-image") {
        return {
          data: null,
          error: httpError(
            { success: false, error_code: "ai_byo_not_connected", message: "No own account." },
            409,
          ),
        };
      }
      return { data: { models: [{ id: "model-1", name: "Model One" }] }, error: null };
    });

    await openGenerator();
    await generate();

    await waitFor(() => expect(mockState.toast).toHaveBeenCalled());
    const toastArg = mockState.toast.mock.calls[0][0];
    expect(toastArg.title).toMatch(/higgsfield account not connected/i);
    expect(toastArg.action).toBeTruthy();
    // The selector is not changed behind the user's back.
    expect(mockState.save).not.toHaveBeenCalled();
  });
});
