import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDebouncedCallback } from "@/hooks/shared/useDebounce";

describe("useDebouncedCallback", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("invokes the callback only after the delay and cancels pending timers via .cancel()", () => {
    const fn = vi.fn();
    const { result, rerender } = renderHook(
      ({ delay }) => useDebouncedCallback(fn, delay),
      { initialProps: { delay: 5000 } },
    );

    const firstRef = result.current;
    act(() => {
      result.current("a");
      vi.advanceTimersByTime(3000);
      result.current.cancel();
      vi.advanceTimersByTime(5000);
    });
    expect(fn).not.toHaveBeenCalled();

    rerender({ delay: 5000 });
    expect(result.current).toBe(firstRef);

    act(() => {
      result.current("b");
      vi.advanceTimersByTime(4999);
    });
    expect(fn).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith("b");
  });

  it("cancels a pending timer when the delay changes before it fires", () => {
    const fn = vi.fn();
    const { result, rerender } = renderHook(
      ({ delay }) => useDebouncedCallback(fn, delay),
      { initialProps: { delay: 10000 } },
    );

    act(() => {
      result.current("stale");
      vi.advanceTimersByTime(4000);
    });
    rerender({ delay: 5000 });

    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(fn).not.toHaveBeenCalled();
  });
});
