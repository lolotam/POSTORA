import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAiImageSource } from "../useAiImageSource";

const mockState = vi.hoisted(() => ({
  invoke: vi.fn(),
  maybeSingle: vi.fn(),
  upsert: vi.fn(),
  eq: vi.fn(),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    functions: { invoke: mockState.invoke },
    from: () => ({
      select: () => ({ maybeSingle: mockState.maybeSingle }),
      upsert: mockState.upsert,
      delete: () => ({ eq: mockState.eq }),
    }),
  },
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: "user-1" } }),
}));

describe("useAiImageSource", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.invoke.mockResolvedValue({
      data: { connected: true, user: { connected: true, account_email: "owner@example.com" } },
      error: null,
    });
    mockState.maybeSingle.mockResolvedValue({ data: null, error: null });
    mockState.upsert.mockResolvedValue({ error: null });
    mockState.eq.mockResolvedValue({ error: null });
  });

  it("reads the saved row and the connection", async () => {
    mockState.maybeSingle.mockResolvedValue({
      data: { image_source: "byo", byo_model_id: "model-1" },
      error: null,
    });

    const { result } = renderHook(() => useAiImageSource());

    await waitFor(() => expect(result.current.connected).toBe(true));
    expect(result.current.account).toBe("owner@example.com");
    expect(result.current.saved.imageSource).toBe("byo");
    expect(result.current.saved.byoModelId).toBe("model-1");
    expect(result.current.loadError).toBe(false);
  });

  it("is loading until the saved row is resolved", async () => {
    let release: (value: { data: unknown; error: unknown }) => void = () => {};
    mockState.maybeSingle.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    const { result } = renderHook(() => useAiImageSource());

    // The saved row is still in flight: the generator must not submit yet.
    expect(result.current.isLoading).toBe(true);

    release({ data: { image_source: "byo", byo_model_id: "model-1" }, error: null });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.saved.imageSource).toBe("byo");
  });

  it("stops loading when the saved row cannot be read", async () => {
    mockState.maybeSingle.mockResolvedValue({ data: null, error: { message: "denied" } });

    const { result } = renderHook(() => useAiImageSource());

    await waitFor(() => expect(result.current.loadError).toBe(true));
    expect(result.current.isLoading).toBe(false);
  });

  it("treats a missing row as the automatic routing", async () => {
    const { result } = renderHook(() => useAiImageSource());

    await waitFor(() => expect(result.current.loadError).toBe(false));
    expect(result.current.saved.imageSource).toBeNull();
    expect(result.current.saved.byoModelId).toBeNull();
  });

  it("reports a load error when the saved row cannot be read", async () => {
    mockState.maybeSingle.mockResolvedValue({ data: null, error: { message: "denied" } });

    const { result } = renderHook(() => useAiImageSource());

    await waitFor(() => expect(result.current.loadError).toBe(true));
  });

  it("treats a failed connection check as no connection", async () => {
    mockState.invoke.mockRejectedValue(new Error("offline"));

    const { result } = renderHook(() => useAiImageSource());

    await waitFor(() => expect(result.current.connected).toBe(false));
    expect(result.current.loadError).toBe(false);
  });

  it("saves the chosen source with its own model", async () => {
    const { result } = renderHook(() => useAiImageSource());
    await waitFor(() => expect(result.current.loadError).toBe(false));

    const saved = await result.current.save({ imageSource: "byo", byoModelId: "model-2" });

    expect(saved).toBe(true);
    expect(mockState.upsert).toHaveBeenCalledWith(
      { user_id: "user-1", image_source: "byo", byo_model_id: "model-2" },
      { onConflict: "user_id" },
    );
    await waitFor(() => expect(result.current.saved.imageSource).toBe("byo"));
  });

  it("removes the row when the choice goes back to automatic", async () => {
    const { result } = renderHook(() => useAiImageSource());
    await waitFor(() => expect(result.current.loadError).toBe(false));

    const saved = await result.current.save({ imageSource: null });

    expect(saved).toBe(true);
    expect(mockState.eq).toHaveBeenCalledWith("user_id", "user-1");
    expect(mockState.upsert).not.toHaveBeenCalled();
  });

  it("keeps the row when the save fails", async () => {
    mockState.upsert.mockResolvedValue({ error: { message: "denied" } });

    const { result } = renderHook(() => useAiImageSource());
    await waitFor(() => expect(result.current.loadError).toBe(false));

    const saved = await result.current.save({ imageSource: "platform" });

    expect(saved).toBe(false);
    expect(result.current.saved.imageSource).toBeNull();
  });
});
