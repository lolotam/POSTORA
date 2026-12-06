import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImageGenerator } from "../ImageGenerator";

const mockState = vi.hoisted(() => ({
  invoke: vi.fn(),
  toast: vi.fn(),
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
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { functions: { invoke: mockState.invoke } },
}));

// `handleAIError` calls the standalone `toast`, the component the hook one.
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

// The own account is not connected here, so no source is sent.
vi.mock("@/hooks/useAiImageSource", () => ({
  useAiImageSource: () => ({
    connected: false,
    account: null,
    saved: { imageSource: null, byoModelId: null },
    save: vi.fn(),
    loadError: false,
    isLoading: false,
    reload: vi.fn(),
  }),
}));

// The generator renders the resolved admin chain and the pickers; neither is
// under test here, so both are stubbed.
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

// The presets list needs a react-query client and is not part of this test.
vi.mock("@/components/post/ReferencePresets", () => ({
  ReferencePresets: () => null,
}));

// The screen copies its English text into the call as the fallback, so the
// translation is the fallback with its placeholders filled in.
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

/** What supabase-js throws for a non-2xx reply: a generic message, the Response on context. */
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

describe("ImageGenerator and the AI image access", () => {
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
    mockState.invoke.mockResolvedValue({ data: { success: true, jobId: "job-1", status: "queued" }, error: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows how many of the lifetime free images are left", async () => {
    await openGenerator();

    expect(await screen.findByText(/2 of 3 free images left/i)).toBeInTheDocument();
  });

  it("shows no limit at all for an admin", async () => {
    mockState.access = { ...mockState.access, mode: "admin", trial: null, window: null };

    await openGenerator();

    expect(screen.queryByText(/free images left/i)).not.toBeInTheDocument();
  });

  it("locks the form and offers the upgrade when the trial is spent", async () => {
    mockState.access = {
      ...mockState.access,
      trial: { limit: 3, used: 3, remaining: 0 },
      isTrialLocked: true,
    };

    await openGenerator();

    expect(await screen.findByText(/free ai images used up/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /upgrade to use/i })).toHaveAttribute("href", "/pricing");
    expect(screen.getByPlaceholderText(/professional product photo/i)).toBeDisabled();
    expect(screen.getByRole("button", { name: /free images used up/i })).toBeDisabled();
  });

  it("shows the retry time and no upgrade when the hourly window is closed", async () => {
    mockState.access = {
      ...mockState.access,
      mode: "paid",
      planSlug: "pro",
      trial: null,
      window: {
        limitHour: 10,
        limitDay: 20,
        usedHour: 10,
        usedDay: 12,
        blockReason: "hourly",
        retryAfterSeconds: 120,
      },
      retryAt: new Date(Date.now() + 120_000),
    };

    await openGenerator();

    expect(await screen.findByText(/hourly image generation limit/i)).toBeInTheDocument();
    expect(screen.getByText(/try again at/i)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /upgrade to use/i })).not.toBeInTheDocument();
  });

  it("shows the retry time and no upgrade when the daily window is closed", async () => {
    mockState.access = {
      ...mockState.access,
      mode: "paid",
      planSlug: "pro",
      trial: null,
      window: {
        limitHour: 10,
        limitDay: 20,
        usedHour: 4,
        usedDay: 20,
        blockReason: "daily",
        retryAfterSeconds: 600,
      },
      retryAt: new Date(Date.now() + 600_000),
    };

    await openGenerator();

    expect(await screen.findByText(/daily image generation limit/i)).toBeInTheDocument();
    expect(screen.getByText(/try again at/i)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /upgrade to use/i })).not.toBeInTheDocument();
  });

  it("switches to the locked state when the server answers 403 for the trial", async () => {
    mockState.invoke.mockResolvedValue({
      data: null,
      error: httpError(
        {
          success: false,
          error_code: "ai_image_trial_exhausted",
          message: "You have used all of your free AI images.",
          upgrade_url: "/pricing",
        },
        403,
      ),
    });
    // The server's own answer: the trial ran out between the last read and
    // the request.
    let spent = false;
    mockState.access.refresh = vi.fn(async () => {
      mockState.access = {
        ...mockState.access,
        trial: { limit: 3, used: spent ? 3 : 1, remaining: spent ? 0 : 2 },
        isTrialLocked: spent,
      };
    });

    await openGenerator();
    await userEvent.type(screen.getByPlaceholderText(/professional product photo/i), "a cat");
    spent = true;
    await userEvent.click(screen.getByRole("button", { name: /generate image/i }));

    await waitFor(() => expect(mockState.toast).toHaveBeenCalled());
    const toastArg = mockState.toast.mock.calls[0][0];
    expect(toastArg.description).toBe("You have used all of your free AI images.");
    expect(toastArg.action).toBeTruthy();

    // The screen is locked: the banner, the upgrade path and a Generate
    // button that cannot be pressed.
    expect(await screen.findByText(/free ai images used up/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /upgrade to use/i })).toHaveAttribute("href", "/pricing");
    expect(screen.getByRole("button", { name: /free images used up/i })).toBeDisabled();
    expect(screen.getByPlaceholderText(/professional product photo/i)).toBeDisabled();
  });

  it("lifts the lock when a fresh read says the trial is open again", async () => {
    let spent = false;
    mockState.access.refresh = vi.fn(async () => {
      mockState.access = {
        ...mockState.access,
        trial: spent ? { limit: 3, used: 3, remaining: 0 } : { limit: 3, used: 1, remaining: 2 },
        isTrialLocked: spent,
      };
    });
    mockState.invoke.mockResolvedValue({
      data: null,
      error: httpError(
        { success: false, error_code: "ai_image_trial_exhausted", message: "No free images left." },
        403,
      ),
    });

    await openGenerator();
    await userEvent.type(screen.getByPlaceholderText(/professional product photo/i), "a cat");
    spent = true;
    await userEvent.click(screen.getByRole("button", { name: /generate image/i }));
    expect(await screen.findByText(/free ai images used up/i)).toBeInTheDocument();

    // The trial is reset: the next read of the access says so.
    spent = false;
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: /generate with ai/i }));

    await waitFor(() => expect(screen.queryByText(/free ai images used up/i)).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: /generate image/i })).not.toBeDisabled();
  });

  it("reads the access again when the dialog opens", async () => {
    await openGenerator();

    await waitFor(() => expect(mockState.access.refresh).toHaveBeenCalled());
  });

  it("sends a request id with every attempt", async () => {
    await openGenerator();
    await userEvent.type(screen.getByPlaceholderText(/professional product photo/i), "a cat");
    await userEvent.click(screen.getByRole("button", { name: /generate image/i }));

    await waitFor(() => expect(mockState.invoke).toHaveBeenCalled());
    const body = mockState.invoke.mock.calls[0][1].body;
    expect(body.request_id).toBeTruthy();
    expect(String(body.request_id).length).toBeGreaterThanOrEqual(8);
  });

  it("sends the same request id again after a call that never reached the server", async () => {
    mockState.invoke.mockResolvedValueOnce({ data: null, error: new TypeError("Failed to fetch") });

    await openGenerator();
    await userEvent.type(screen.getByPlaceholderText(/professional product photo/i), "a cat");
    await userEvent.click(screen.getByRole("button", { name: /generate image/i }));
    await waitFor(() => expect(mockState.invoke).toHaveBeenCalledTimes(1));

    mockState.invoke.mockResolvedValue({ data: { success: true, jobId: "job-1" }, error: null });
    await userEvent.click(screen.getByRole("button", { name: /generate image/i }));
    await waitFor(() => expect(mockState.invoke).toHaveBeenCalledTimes(2));

    const first = mockState.invoke.mock.calls[0][1].body.request_id;
    const second = mockState.invoke.mock.calls[1][1].body.request_id;
    expect(second).toBe(first);
  });

  it("sends a new request id after the server answered", async () => {
    await openGenerator();
    await userEvent.type(screen.getByPlaceholderText(/professional product photo/i), "a cat");
    await userEvent.click(screen.getByRole("button", { name: /generate image/i }));
    await waitFor(() => expect(mockState.invoke).toHaveBeenCalledTimes(1));

    await userEvent.click(screen.getByRole("button", { name: /generate image/i }));
    await waitFor(() => expect(mockState.invoke).toHaveBeenCalledTimes(2));

    const first = mockState.invoke.mock.calls[0][1].body.request_id;
    const second = mockState.invoke.mock.calls[1][1].body.request_id;
    expect(second).not.toBe(first);
  });

  it("sends a new request id when the form changed", async () => {
    await openGenerator();
    const prompt = screen.getByPlaceholderText(/professional product photo/i);
    await userEvent.type(prompt, "a cat");
    await userEvent.click(screen.getByRole("button", { name: /generate image/i }));
    await waitFor(() => expect(mockState.invoke).toHaveBeenCalledTimes(1));

    await userEvent.type(prompt, " on a roof");
    await userEvent.click(screen.getByRole("button", { name: /generate image/i }));
    await waitFor(() => expect(mockState.invoke).toHaveBeenCalledTimes(2));

    const first = mockState.invoke.mock.calls[0][1].body.request_id;
    const second = mockState.invoke.mock.calls[1][1].body.request_id;
    expect(second).not.toBe(first);
  });
});
