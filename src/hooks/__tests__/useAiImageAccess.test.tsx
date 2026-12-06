import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAiImageAccess } from "../useAiImageAccess";

const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { rpc: rpcMock },
}));

const PAID_ROW = {
  mode: "paid",
  plan_slug: "pro",
  trial_limit: null,
  trial_used: null,
  trial_remaining: null,
  limit_hour: 10,
  limit_day: 20,
  used_hour: 3,
  used_day: 5,
  block_reason: null,
  retry_after_seconds: null,
};

const TRIAL_ROW = {
  mode: "trial",
  plan_slug: "free",
  trial_limit: 3,
  trial_used: 1,
  trial_remaining: 2,
  limit_hour: 3,
  limit_day: 6,
  used_hour: 1,
  used_day: 1,
  block_reason: null,
  retry_after_seconds: null,
};

const ADMIN_ROW = {
  mode: "admin",
  plan_slug: "admin",
  trial_limit: null,
  trial_used: null,
  trial_remaining: null,
  limit_hour: null,
  limit_day: null,
  used_hour: null,
  used_day: null,
  block_reason: null,
  retry_after_seconds: null,
};

describe("useAiImageAccess", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("reads the plan, the windows and the trial from the one RPC", async () => {
    rpcMock.mockResolvedValue({ data: [PAID_ROW], error: null });

    const { result } = renderHook(() => useAiImageAccess());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(rpcMock).toHaveBeenCalledExactlyOnceWith("get_my_ai_image_access");
    expect(result.current.mode).toBe("paid");
    expect(result.current.planSlug).toBe("pro");
    expect(result.current.window).toMatchObject({ limitHour: 10, limitDay: 20, usedHour: 3, usedDay: 5 });
    expect(result.current.trial).toBeNull();
    expect(result.current.isTrialLocked).toBe(false);
    expect(result.current.retryAt).toBeNull();
  });

  it("counts the remaining lifetime trial images", async () => {
    rpcMock.mockResolvedValue({ data: [TRIAL_ROW], error: null });

    const { result } = renderHook(() => useAiImageAccess());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.trial).toEqual({ limit: 3, used: 1, remaining: 2 });
    expect(result.current.isTrialLocked).toBe(false);
  });

  it("locks the trial once it is spent", async () => {
    rpcMock.mockResolvedValue({
      data: [{ ...TRIAL_ROW, trial_used: 3, trial_remaining: 0 }],
      error: null,
    });

    const { result } = renderHook(() => useAiImageAccess());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.isTrialLocked).toBe(true);
  });

  it("gives an admin no window and no trial", async () => {
    rpcMock.mockResolvedValue({ data: [ADMIN_ROW], error: null });

    const { result } = renderHook(() => useAiImageAccess());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.mode).toBe("admin");
    expect(result.current.trial).toBeNull();
    expect(result.current.isTrialLocked).toBe(false);
    expect(result.current.window?.limitHour).toBeNull();
  });

  it("reports when the closed window opens again", async () => {
    rpcMock.mockResolvedValue({
      data: [{ ...PAID_ROW, block_reason: "hourly", retry_after_seconds: 120 }],
      error: null,
    });

    const { result } = renderHook(() => useAiImageAccess());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.window?.blockReason).toBe("hourly");
    expect(result.current.retryAt).toBeInstanceOf(Date);
    expect(result.current.retryAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("locks nothing when the read fails: the server decides", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: "statement timeout" } });

    const { result } = renderHook(() => useAiImageAccess());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.isTrialLocked).toBe(false);
    expect(result.current.mode).toBeNull();
    expect(result.current.window).toBeNull();
  });

  it("locks nothing when there is no row", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    const { result } = renderHook(() => useAiImageAccess());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.isTrialLocked).toBe(false);
    expect(result.current.mode).toBeNull();
  });

  it("re-reads the access when the closed window opens again", async () => {
    // The button stays disabled until the window opens, and the dialog does
    // not remount the hook, so the read has to happen on a timer.
    vi.useFakeTimers();
    try {
      rpcMock.mockResolvedValue({
        data: [{ ...PAID_ROW, block_reason: "hourly", retry_after_seconds: 120 }],
        error: null,
      });

      const { result } = renderHook(() => useAiImageAccess());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(rpcMock).toHaveBeenCalledTimes(1);
      expect(result.current.window?.blockReason).toBe("hourly");

      // The window opens: the next read finds it open.
      rpcMock.mockResolvedValue({ data: [PAID_ROW], error: null });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(121_000);
      });

      expect(rpcMock).toHaveBeenCalledTimes(2);
      expect(result.current.window?.blockReason).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-reads the access on refresh", async () => {
    rpcMock.mockResolvedValue({ data: [PAID_ROW], error: null });

    const { result } = renderHook(() => useAiImageAccess());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    rpcMock.mockResolvedValue({
      data: [{ ...TRIAL_ROW, trial_used: 3, trial_remaining: 0 }],
      error: null,
    });
    await act(() => result.current.refresh());

    expect(rpcMock).toHaveBeenCalledTimes(2);
    expect(result.current.isTrialLocked).toBe(true);
  });
});
