import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ReactNode } from "react";
import i18next from "@/i18n";
import Pricing from "@/pages/Pricing";
import LandingPricing from "@/components/landing/LandingPricing";

const mockAuthState = vi.hoisted(() => ({
  user: { id: "user-1", email: "user@example.com" } as { id: string; email: string } | null,
}));

const mockSubscriptionState = vi.hoisted(() => ({
  planSlug: "free",
  isSubscribed: false,
  firstMonthOfferEligible: true,
  promoRemainingSlots: 42 as number | null,
  isLoading: false,
}));

const mockPlans = vi.hoisted(() => [
  {
    id: "plan-free",
    name: "Free",
    slug: "free",
    price_monthly: 0,
    price_yearly: 0,
    features: ["2 Social Profiles"],
    profile_limit: 2,
    is_popular: false,
    is_active: true,
    sort_order: 1,
    created_at: "",
    updated_at: "",
  },
  {
    id: "plan-pro",
    name: "Pro",
    slug: "pro",
    price_monthly: 19.99,
    price_yearly: 199.99,
    features: ["10 Social Profiles"],
    profile_limit: 10,
    is_popular: true,
    is_active: true,
    sort_order: 2,
    created_at: "",
    updated_at: "",
  },
  {
    id: "plan-business",
    name: "Business",
    slug: "business",
    price_monthly: 49.99,
    price_yearly: 499.99,
    features: ["Unlimited Profiles"],
    profile_limit: -1,
    is_popular: false,
    is_active: true,
    sort_order: 3,
    created_at: "",
    updated_at: "",
  },
]);

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: mockAuthState.user }),
}));

vi.mock("@/hooks/useUserRole", () => ({
  useUserRole: () => ({ isAdmin: false }),
}));

vi.mock("@/hooks/useSubscriptionPlans", () => ({
  useSubscriptionPlans: () => ({ data: mockPlans, isLoading: false }),
}));

vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => mockSubscriptionState,
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => ({
      select: () => ({
        eq: () => Promise.resolve({ data: [], error: null }),
      }),
    }),
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: { access_token: "tok" } } }),
    },
    functions: {
      invoke: vi.fn(),
    },
  },
}));

vi.mock("@/components/layout/StandaloneLayout", () => ({
  StandaloneLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/pricing/PlanComparison", () => ({
  PlanComparison: () => null,
}));

vi.mock("@/components/pricing/AiCreditsSection", () => ({
  AiCreditsSection: () => null,
}));

vi.mock("@/components/fx", () => ({
  GradientHeading: ({ children }: { children: ReactNode }) => <h1>{children}</h1>,
  Reveal: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  GradientDivider: () => <hr />,
  GradientRingCard: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Icon3D: () => null,
}));

describe("Stripe Phase B pricing UI", () => {
  beforeAll(async () => {
    if (!i18next.isInitialized) {
      await new Promise((resolve) => i18next.on("initialized", resolve));
    }
  });

  afterAll(async () => {
    await i18next.changeLanguage("en");
  });

  beforeEach(async () => {
    await i18next.changeLanguage("en");
    localStorage.removeItem("promo_banner_dismissed");
    mockAuthState.user = { id: "user-1", email: "user@example.com" };
    mockSubscriptionState.planSlug = "free";
    mockSubscriptionState.isSubscribed = false;
    mockSubscriptionState.firstMonthOfferEligible = true;
    mockSubscriptionState.promoRemainingSlots = 42;
    mockSubscriptionState.isLoading = false;
  });

  it("shows first-month offer and hides coupon input when eligible on Pricing page (en & ar)", async () => {
    const { rerender } = render(
      <MemoryRouter>
        <Pricing />
      </MemoryRouter>,
    );

    expect(screen.getAllByText(/first month, then \$19\.99\/month/i).length).toBeGreaterThan(0);
    expect(screen.queryByText("Have a promo code?")).not.toBeInTheDocument();

    // Toggling to Yearly reveals the coupon input since the first-month offer only applies monthly
    fireEvent.click(screen.getByRole("switch"));
    expect(screen.getByText("Have a promo code?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch"));
    expect(screen.queryByText("Have a promo code?")).not.toBeInTheDocument();

    await act(async () => {
      await i18next.changeLanguage("ar");
    });
    rerender(
      <MemoryRouter>
        <Pricing />
      </MemoryRouter>,
    );
    expect(screen.getAllByText(/لأول شهر، وبعدها \$19\.99\/شهر/).length).toBeGreaterThan(0);
    expect(screen.queryByText("عندك كود خصم؟")).not.toBeInTheDocument();
  });

  it("shows $19.99/month, hides promo banner, and shows coupon input when ineligible (en & ar)", async () => {
    mockSubscriptionState.firstMonthOfferEligible = false;
    mockSubscriptionState.promoRemainingSlots = 0;

    const { rerender } = render(
      <MemoryRouter>
        <Pricing />
      </MemoryRouter>,
    );

    expect(screen.getByText("$19.99")).toBeInTheDocument();
    expect(screen.queryByText(/first month, then/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Early Bird Offer/i)).not.toBeInTheDocument();
    expect(screen.getByText("Have a promo code?")).toBeInTheDocument();

    await act(async () => {
      await i18next.changeLanguage("ar");
    });
    rerender(
      <MemoryRouter>
        <Pricing />
      </MemoryRouter>,
    );

    expect(screen.getByText("$19.99")).toBeInTheDocument();
    expect(screen.queryByText(/لأول شهر/)).not.toBeInTheDocument();
    expect(screen.queryByText(/عرض البداية/)).not.toBeInTheDocument();
    expect(screen.getByText("عندك كود خصم؟")).toBeInTheDocument();
  });

  it("LandingPricing shows first-month offer when eligible and $19.99/month when ineligible (en & ar)", async () => {
    const { rerender } = render(
      <MemoryRouter>
        <LandingPricing firstMonthOfferApplies={true} />
      </MemoryRouter>,
    );

    expect(screen.getByText("$5")).toBeInTheDocument();
    expect(screen.getByText("first month, then $19.99/month")).toBeInTheDocument();
    expect(screen.queryByText("$19")).not.toBeInTheDocument();

    await act(async () => {
      await i18next.changeLanguage("ar");
    });
    rerender(
      <MemoryRouter>
        <LandingPricing firstMonthOfferApplies={true} />
      </MemoryRouter>,
    );
    expect(screen.getByText("لأول شهر، وبعدها $19.99/شهر")).toBeInTheDocument();

    await act(async () => {
      await i18next.changeLanguage("en");
    });
    rerender(
      <MemoryRouter>
        <LandingPricing firstMonthOfferApplies={false} />
      </MemoryRouter>,
    );
    expect(screen.getByText("$19.99")).toBeInTheDocument();
    expect(screen.getByText("/month")).toBeInTheDocument();
    expect(screen.queryByText(/first month, then/i)).not.toBeInTheDocument();

    await act(async () => {
      await i18next.changeLanguage("ar");
    });
    rerender(
      <MemoryRouter>
        <LandingPricing firstMonthOfferApplies={false} />
      </MemoryRouter>,
    );
    expect(screen.getByText("$19.99")).toBeInTheDocument();
    expect(screen.getByText("/شهر")).toBeInTheDocument();
    // Business plan stays untouched
    expect(screen.getByText("$49")).toBeInTheDocument();
  });
});
