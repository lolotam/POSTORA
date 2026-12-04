import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReactNode } from "react";
import { useSubscription } from "../useSubscription";
import { supabase } from "@/integrations/supabase/client";

const mockedFrom = supabase.from as unknown as Mock;
const mockedInvoke = supabase.functions.invoke as unknown as Mock;

vi.mock("../useAuth", () => ({
  useAuth: () => ({
    user: { id: "user-1" },
    session: { access_token: "token-1" },
  }),
}));

vi.mock("../useUserRole", () => ({
  useUserRole: () => ({ isSubscriber: false, isAdmin: false }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    functions: { invoke: vi.fn() },
    from: vi.fn(),
  },
}));

function makeEmptySubChain() {
  const chain = {
    select: () => chain,
    eq: () => chain,
    in: () => chain,
    order: () => chain,
    limit: () => chain,
    maybeSingle: () => Promise.resolve({ data: null, error: null }),
  };
  return chain;
}

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchInterval: false } },
  });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

describe("useSubscription — plan_slug catalog fallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedFrom.mockImplementation(() => makeEmptySubChain());
  });

  it.each([
    { slug: "pro", expectedName: "Pro", expectedIsPro: true, expectedIsBusiness: false },
    { slug: "business", expectedName: "Business", expectedIsPro: true, expectedIsBusiness: true },
    { slug: "enterprise", expectedName: "Enterprise", expectedIsPro: false, expectedIsBusiness: false },
    { slug: "free", expectedName: "Free", expectedIsPro: false, expectedIsBusiness: false },
  ])(
    "resolves $slug from stripeData.plan_slug when price_id is absent from static PRICE_TO_PLAN",
    async ({ slug, expectedName, expectedIsPro, expectedIsBusiness }) => {
      mockedInvoke.mockResolvedValue({
        data: {
          subscribed: true,
          price_id: "price_unmapped_catalog_id",
          plan_slug: slug,
          subscription_end: "2027-01-01T00:00:00.000Z",
          cancel_at_period_end: false,
        },
        error: null,
      });

      const { result } = renderHook(() => useSubscription(), { wrapper: createWrapper() });
      await waitFor(() => expect(result.current.isLoading).toBe(false));

      expect(result.current.isSubscribed).toBe(true);
      expect(result.current.planSlug).toBe(slug);
      expect(result.current.planName).toBe(expectedName);
      expect(result.current.isPro).toBe(expectedIsPro);
      expect(result.current.isBusiness).toBe(expectedIsBusiness);
    },
  );

  it("prefers static PRICE_TO_PLAN over plan_slug and ignores unrecognized plan_slug values", async () => {
    mockedInvoke.mockResolvedValue({
      data: {
        subscribed: true,
        price_id: "price_1TMF1X07RNvknHFcCXqavjD7", // Business Monthly in PRICE_TO_PLAN
        plan_slug: "pro",
        subscription_end: "2027-01-01T00:00:00.000Z",
        cancel_at_period_end: false,
      },
      error: null,
    });

    const { result: mappedResult } = renderHook(() => useSubscription(), {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(mappedResult.current.isLoading).toBe(false));
    expect(mappedResult.current.planSlug).toBe("business");

    mockedInvoke.mockResolvedValue({
      data: {
        subscribed: true,
        price_id: "price_unknown",
        plan_slug: "bogus_tier",
        subscription_end: "2027-01-01T00:00:00.000Z",
        cancel_at_period_end: false,
      },
      error: null,
    });

    const { result: unknownResult } = renderHook(() => useSubscription(), {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(unknownResult.current.isLoading).toBe(false));
    expect(unknownResult.current.planSlug).toBe("free");
    expect(unknownResult.current.planName).toBe("Free");
  });
});
