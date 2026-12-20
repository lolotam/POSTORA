import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { usePostDelete } from "../usePostDelete";
import { usePostRetry } from "../usePostRetry";

// A toast identity that survives re-renders, like the real module-level
// `toast` function this hook's memoization is built on.
const mocks = vi.hoisted(() => ({ toast: vi.fn() }));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { from: vi.fn() },
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mocks.toast }),
}));

function renderHookWithQuery<T>(hook: () => T) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderHook(hook, {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children),
  });
}

describe("history action callback stability", () => {
  it("keeps usePostDelete selection callbacks across re-renders and toggles functionally", () => {
    const { result, rerender } = renderHookWithQuery(() => usePostDelete());
    const first = result.current;
    rerender();

    expect(result.current.togglePostSelection).toBe(first.togglePostSelection);
    expect(result.current.selectAllPosts).toBe(first.selectAllPosts);
    expect(result.current.deselectAllPosts).toBe(first.deselectAllPosts);

    // The functional update preserves the toggle behavior it replaced.
    act(() => result.current.togglePostSelection("p1"));
    expect(result.current.selectedPosts).toEqual(new Set(["p1"]));
    act(() => result.current.togglePostSelection("p1"));
    expect(result.current.selectedPosts.size).toBe(0);
  });

  it("keeps usePostRetry dialog and policy callbacks across re-renders", () => {
    const { result, rerender } = renderHookWithQuery(() => usePostRetry());
    const first = result.current;
    rerender();

    expect(result.current.isTikTokMediaError).toBe(first.isTikTokMediaError);
    expect(result.current.openRetryMediaDialog).toBe(first.openRetryMediaDialog);
    expect(result.current.handleRetryFailed).toBe(first.handleRetryFailed);
  });

  it("still flags a failed TikTok media result after the policy moved to module scope", () => {
    const { result } = renderHookWithQuery(() => usePostRetry());
    const post = {
      id: "post-1",
      platformResults: [
        { id: "r1", platform: "tiktok", status: "failed", error_message: "video dimensions out of range" },
      ],
    };
    expect(result.current.isTikTokMediaError(post)).toBe(true);
    // A post with no results matches nothing (undefined is falsy) — the
    // pre-existing loose return of this policy.
    expect(result.current.isTikTokMediaError({ id: "post-2" })).toBeFalsy();
  });
});
