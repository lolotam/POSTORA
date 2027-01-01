import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReactNode } from "react";
import { useQuotas } from "../useQuotas";
import { supabase } from "@/integrations/supabase/client";

// The count of the posts of a month comes from the DATABASE.
//
// `user_quotas.posts_this_month` counted the day of the CREATION in the zone
// of the BROWSER, and it is not written at all in reservation mode. The
// limit is measured against the day of the PUBLISH in the zone of the
// ACCOUNT, so the count the browser shows has to be the one the server
// counted. The column stays as the fallback for a hint that could not be
// read.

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

const LIVE_QUOTA = {
  allowed: false,
  mode: "reservation",
  scope: "daily",
  unlimited: false,
  plan_slug: "pro",
  plan_name: "Pro",
  limit_source: "plan",
  timezone: "Asia/Kuwait",
  timezone_source: "profile",
  requested: 1,
  daily: { limit: 30, used: 4, day: "2026-12-04", resets_at: "2026-12-04T21:00:00Z" },
  monthly: { limit: 900, used: 412, month: "2026-12", resets_at: "2026-12-31T21:00:00Z" },
  tiktok: [],
};

const LEGACY_ROW = {
  id: "quota-1",
  user_id: "user-1",
  max_profiles: null,
  max_social_accounts: null,
  max_posts_per_month: null,
  posts_this_month: 7,
  max_posts_per_day: null,
  posts_today: 3,
  daily_reset_date: "2026-12-04T00:00:00.000Z",
  quota_reset_date: "2026-12-01T00:00:00.000Z",
  media_uploads_today: 0,
  max_media_uploads_per_day: null,
  // Keep this read-only fixture out of the unrelated media reset write path.
  media_daily_reset_date: new Date(Date.now() + 86_400_000).toISOString(),
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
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

function stubRows() {
  (supabase.from as unknown as ReturnType<typeof vi.fn>).mockImplementation((table: string) =>
    makeQueryBuilder(Promise.resolve({
      data: table === "user_quotas" ? LEGACY_ROW : null,
      error: null,
    })),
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

describe("useQuotas() the usage counts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubRows();
  });

  it("counts the posts of the month as the server counted them", async () => {
    (supabase.rpc as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => ({
      data: LIVE_QUOTA,
      error: null,
    }));

    const { result } = renderHook(() => useQuotas("2026-12-04T10:00:00.000Z"), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.postQuota?.monthly?.used).toBe(412);
    });

    const counts = await result.current.getUsageCounts();

    // The live count of the server, not the legacy column of the row.
    expect(counts.postsUsed).toBe(412);
  });

  it("falls back to the legacy counter when the read of the server fails", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    (supabase.rpc as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => ({
      data: null,
      error: { message: "connection reset by peer" },
    }));

    const { result } = renderHook(() => useQuotas("2026-12-04T10:00:00.000Z"), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.isPostQuotaLoading).toBe(false);
    });

    const counts = await result.current.getUsageCounts();

    // The legacy column is the fallback for a hint that could not be read.
    expect(counts.postsUsed).toBe(7);

    consoleSpy.mockRestore();
  });
});
