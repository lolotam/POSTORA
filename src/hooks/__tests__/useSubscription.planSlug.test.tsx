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
    { slug: "enterprise", expectedName: "Enterprise", expectedIsPro: true, expectedIsBusiness: true },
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

  it("prefers canonical server plan_slug over static PRICE_TO_PLAN when subscribed, and falls back safely", async () => {
    mockedInvoke.mockResolvedValue({
      data: {
        subscribed: true,
        price_id: "price_1TMF1X07RNvknHFcCXqavjD7", // Business Monthly in PRICE_TO_PLAN
        plan_slug: "enterprise",
        subscription_end: "2027-01-01T00:00:00.000Z",
        cancel_at_period_end: false,
      },
      error: null,
    });

    const { result: serverPlanResult } = renderHook(() => useSubscription(), {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(serverPlanResult.current.isLoading).toBe(false));
    expect(serverPlanResult.current.planSlug).toBe("enterprise");
    expect(serverPlanResult.current.isPro).toBe(true);
    expect(serverPlanResult.current.isBusiness).toBe(true);

    // Unrecognized plan_slug falls back to PRICE_TO_PLAN when price_id is mapped
    mockedInvoke.mockResolvedValue({
      data: {
        subscribed: true,
        price_id: "price_1TMF1X07RNvknHFcCXqavjD7",
        plan_slug: "bogus_tier",
        subscription_end: "2027-01-01T00:00:00.000Z",
        cancel_at_period_end: false,
      },
      error: null,
    });

    const { result: fallbackMappedResult } = renderHook(() => useSubscription(), {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(fallbackMappedResult.current.isLoading).toBe(false));
    expect(fallbackMappedResult.current.planSlug).toBe("business");

    // Unrecognized plan_slug with unmapped price_id resolves to free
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

  it("reads cancelAtPeriodEnd and subscriptionEnd from live stripeData without inheriting stale dbSubscription values", async () => {
    mockedFrom.mockImplementation((table: string) => {
      if (table === "user_subscriptions") {
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          order: () => chain,
          limit: () => chain,
          maybeSingle: () =>
            Promise.resolve({
              data: {
                id: "sub-db-stale",
                user_id: "user-1",
                plan_id: "plan-pro",
                status: "active",
                stripe_customer_id: "cus_db",
                stripe_subscription_id: "sub_db",
                current_period_start: "2026-11-01T00:00:00.000Z",
                current_period_end: "2026-12-01T00:00:00.000Z",
                cancel_at_period_end: true,
                created_at: "2026-11-01T00:00:00.000Z",
                updated_at: "2026-11-01T00:00:00.000Z",
              },
              error: null,
            }),
        };
        return chain;
      }
      if (table === "subscription_plans") {
        const chain = {
          select: () => chain,
          eq: () => chain,
          single: () =>
            Promise.resolve({
              data: {
                id: "plan-pro",
                name: "Pro",
                slug: "pro",
                price_monthly: 19.99,
                price_yearly: 199.99,
                profile_limit: 15,
                features: [],
              },
              error: null,
            }),
        };
        return chain;
      }
      throw new Error(`unexpected table ${table}`);
    });

    // Case 1: Live Stripe subscription has cancel_at_period_end: false and subscription_end: null
    // -> must NOT inherit cancel_at_period_end: true or current_period_end from stale dbSubscription
    mockedInvoke.mockResolvedValue({
      data: {
        subscribed: true,
        price_id: "price_1TMF1X07RNvknHFcCXqavjD7",
        plan_slug: "business",
        subscription_end: null,
        cancel_at_period_end: false,
      },
      error: null,
    });

    const { result: liveResult } = renderHook(() => useSubscription(), {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(liveResult.current.isLoading).toBe(false));
    expect(liveResult.current.isSubscribed).toBe(true);
    expect(liveResult.current.planSlug).toBe("business");
    expect(liveResult.current.cancelAtPeriodEnd).toBe(false);
    expect(liveResult.current.subscriptionEnd).toBeUndefined();

    // Case 2: Not subscribed via Stripe -> falls back to dbSubscription values
    mockedInvoke.mockResolvedValue({
      data: {
        subscribed: false,
        price_id: null,
        plan_slug: null,
        subscription_end: null,
        cancel_at_period_end: false,
      },
      error: null,
    });

    const { result: dbFallbackResult } = renderHook(() => useSubscription(), {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(dbFallbackResult.current.isLoading).toBe(false));
    expect(dbFallbackResult.current.isSubscribed).toBe(true);
    expect(dbFallbackResult.current.cancelAtPeriodEnd).toBe(true);
    expect(dbFallbackResult.current.subscriptionEnd).toBe("2026-12-01T00:00:00.000Z");
  });

  it("preserves stripeUnavailable: true when there is no local DB subscription row", async () => {
    mockedInvoke.mockResolvedValue({
      data: {
        subscribed: null,
        stripe_unavailable: true,
      },
      error: null,
    });

    const { result } = renderHook(() => useSubscription(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.stripeUnavailable).toBe(true);
    expect(result.current.subscription).toBeNull();
    expect(result.current.isSubscribed).toBe(false);
    expect(result.current.planSlug).toBe("free");
  });

  it("does not fall back to PRICE_TO_PLAN when stripeData.subscribed is false", async () => {
    mockedInvoke.mockResolvedValue({
      data: {
        subscribed: false,
        price_id: "price_1TMF1X07RNvknHFcCXqavjD7", // mapped Business Monthly
        plan_slug: "business",
        subscription_end: null,
        cancel_at_period_end: false,
      },
      error: null,
    });

    const { result } = renderHook(() => useSubscription(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.isSubscribed).toBe(false);
    expect(result.current.planSlug).toBe("free");
    expect(result.current.planName).toBe("Free");
    expect(result.current.isPro).toBe(false);
    expect(result.current.isBusiness).toBe(false);
  });

  it("treats stripeError.context.status === 401 as stripeAuthError even without text match", async () => {
    mockedInvoke.mockResolvedValue({
      data: null,
      error: {
        message: "Edge Function returned a non-2xx status code",
        context: { status: 401 },
      },
    });

    const { result } = renderHook(() => useSubscription(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.stripeAuthError).toBe(true);
    expect(result.current.stripeUnavailable).toBe(false);
  });

  it("maps legacy $5/mo promo price price_1TMF1a07RNvknHFcuZUDzZSb to pro when subscribed", async () => {
    mockedInvoke.mockResolvedValue({
      data: {
        subscribed: true,
        price_id: "price_1TMF1a07RNvknHFcuZUDzZSb",
        plan_slug: null,
        subscription_end: "2027-01-01T00:00:00.000Z",
        cancel_at_period_end: false,
      },
      error: null,
    });

    const { result } = renderHook(() => useSubscription(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.isSubscribed).toBe(true);
    expect(result.current.planSlug).toBe("pro");
    expect(result.current.planName).toBe("Pro");
    expect(result.current.isPro).toBe(true);
    expect(result.current.isBusiness).toBe(false);
  });
});
