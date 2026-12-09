import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReactNode } from "react";
import { useQuotas } from "../useQuotas";
import { supabase } from "@/integrations/supabase/client";

// The capacity of the day the post would publish on is a HINT, and a hint only.
//
// The browser asks the server what it counted (post_quota_status) and shows
// it. It never decides: a failed read shows nothing, and the write itself is
// the only thing that may refuse. A browser that counted the day itself would
// answer on the clock and in the zone of the screen, and the two would
// disagree with the server at the edges of a day.

vi.mock("../useAuth", () => ({
  useAuth: () => ({ user: { id: "user-1" } }),
}));

vi.mock("../useUserRole", () => ({
  useUserRole: () => ({ isAdmin: false }),
}));

vi.mock("../useSubscription", () => ({
  useSubscription: () => ({ planSlug: "free", isSubscribed: false, isLoading: false }),
}));

vi.mock("../use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: vi.fn(),
    rpc: vi.fn(),
  },
}));

const FULL_DAY = {
  allowed: false,
  mode: "reservation",
  scope: "daily",
  plan_slug: "pro",
  plan_name: "Pro",
  limit_source: "plan",
  timezone: "Asia/Kuwait",
  requested: 1,
  daily: { limit: 30, used: 30, day: "2026-12-04", resets_at: "2026-12-04T21:00:00Z" },
  monthly: { limit: 900, used: 412, month: "2026-12", resets_at: "2026-12-31T21:00:00Z" },
  tiktok: [],
};

function makeQueryBuilder(resultPromise: Promise<{ data: unknown; error: unknown }>) {
  const builder = {
    select: () => builder,
    eq: () => builder,
    gte: () => builder,
    order: () => builder,
    in: () => builder,
    maybeSingle: () => resultPromise,
    single: () => resultPromise,
    then: (
      onFulfilled: (value: { data: unknown; error: unknown }) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => resultPromise.then(onFulfilled, onRejected),
  };
  return builder;
}

function stubQuotaRow() {
  (supabase.from as unknown as ReturnType<typeof vi.fn>).mockImplementation(() =>
    makeQueryBuilder(Promise.resolve({ data: null, error: null })),
  );
}

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

describe("useQuotas() the post quota hint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubQuotaRow();
  });

  it("shows the capacity the server counted, for the day the post would publish on", async () => {
    (supabase.rpc as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => ({
      data: FULL_DAY,
      error: null,
    }));

    const { result } = renderHook(() => useQuotas("2026-12-04T10:00:00.000Z"), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.postQuota?.daily?.limit).toBe(30);
    });

    // The numbers are the ones the server sent, and the day is the day of
    // the account, not the day of the browser.
    expect(result.current.postQuota?.daily?.used).toBe(30);
    expect(result.current.postQuota?.daily?.day).toBe("2026-12-04");
    expect(result.current.postQuota?.timezone).toBe("Asia/Kuwait");

    // The server is asked about the moment the post would publish at.
    expect(supabase.rpc).toHaveBeenCalledWith("post_quota_status", {
      p_publish_at: "2026-12-04T10:00:00.000Z",
      p_exclude_post_id: null,
    });
  });

  it("keeps the unlimited plan of the server as it is", async () => {
    // The Business plan is unlimited: the server sends limit -1 for it. The
    // browser does not turn that -1 into a limit of its own, so the notice of
    // a full day stays quiet.
    (supabase.rpc as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => ({
      data: { ...FULL_DAY, unlimited: true, daily: { ...FULL_DAY.daily, limit: -1 } },
      error: null,
    }));

    const { result } = renderHook(() => useQuotas("2026-12-04T10:00:00.000Z"), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.postQuota?.unlimited).toBe(true);
    });

    expect(result.current.postQuota?.daily?.limit).toBe(-1);
  });

  it("shows nothing when the read fails, and refuses nothing either", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    (supabase.rpc as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => ({
      data: null,
      error: { message: "connection reset by peer" },
    }));

    const { result } = renderHook(() => useQuotas(), { wrapper: createWrapper() });

    await waitFor(() => {
      expect(result.current.isPostQuotaLoading).toBe(false);
    });

    // A hint that is wrong is worse than no hint.
    expect(result.current.postQuota).toBeNull();

    // And the browser still decides nothing about the write.
    await expect(result.current.canCreatePost()).resolves.toEqual({ allowed: true });

    consoleSpy.mockRestore();
  });
});
