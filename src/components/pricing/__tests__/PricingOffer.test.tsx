import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ReactNode } from "react";
import i18next from "@/i18n";
import Pricing from "@/pages/Pricing";
import LandingPricing from "@/components/landing/LandingPricing";
import { PlanCard } from "@/components/pricing/PlanCard";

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

const mockInvoke = vi.hoisted(() => vi.fn());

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
      invoke: mockInvoke,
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
  GradientRingCard: ({ children }: { children: ReactNode }) => (
    <div data-testid="plan-card">{children}</div>
  ),
  Icon3D: () => null,
}));

function cardFor(planName: string): HTMLElement {
  const card = screen
    .getAllByTestId("plan-card")
    .find((el) => within(el).queryByRole("heading", { name: planName }));
  if (!card) throw new Error(`Missing card for ${planName}`);
  return card;
}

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
    mockInvoke.mockReset();
    mockInvoke.mockResolvedValue({
      data: { url: "https://checkout.stripe.com/c/pay/cs_1", discount_applied: false },
      error: null,
    });
    vi.spyOn(window, "open").mockImplementation(() => ({
      location: { href: "" },
      focus: vi.fn(),
      close: vi.fn(),
    } as unknown as Window));
    mockAuthState.user = { id: "user-1", email: "user@example.com" };
    mockSubscriptionState.planSlug = "free";
    mockSubscriptionState.isSubscribed = false;
    mockSubscriptionState.firstMonthOfferEligible = true;
    mockSubscriptionState.promoRemainingSlots = 42;
    mockSubscriptionState.isLoading = false;
  });

  it("hides coupon input only on Pro monthly while keeping Business monthly coupons working (en & ar)", async () => {
    const { rerender } = render(
      <MemoryRouter>
        <Pricing />
      </MemoryRouter>,
    );

    const proCard = cardFor("Pro");
    const businessCard = cardFor("Business");

    expect(within(proCard).getByText(/first month, then \$19\.99\/month/i)).toBeInTheDocument();
    expect(within(proCard).queryByText("Have a promo code?")).not.toBeInTheDocument();
    expect(within(businessCard).getByText("Have a promo code?")).toBeInTheDocument();
    expect(screen.queryByText(/first 100/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/spots remaining/i)).not.toBeInTheDocument();

    // Enter and submit a coupon on Business monthly
    fireEvent.click(within(businessCard).getByText("Have a promo code?"));
    fireEvent.change(within(businessCard).getByPlaceholderText("Enter promo code"), {
      target: { value: "BIZ25" },
    });
    fireEvent.click(within(businessCard).getByRole("button", { name: "Upgrade Now" }));

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("stripe-checkout", {
        body: {
          plan_id: "plan-business",
          price_type: "monthly",
          coupon_code: "BIZ25",
          referral_code: undefined,
        },
      }),
    );

    // Toggling to Yearly reveals the coupon input on Pro as well
    fireEvent.click(screen.getByRole("switch"));
    expect(within(cardFor("Pro")).getByText("Have a promo code?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch"));
    expect(within(cardFor("Pro")).queryByText("Have a promo code?")).not.toBeInTheDocument();

    await act(async () => {
      await i18next.changeLanguage("ar");
    });
    rerender(
      <MemoryRouter>
        <Pricing />
      </MemoryRouter>,
    );
    expect(within(cardFor("Pro")).getByText(/لأول شهر، وبعدها \$19\.99\/شهر/)).toBeInTheDocument();
    expect(within(cardFor("Pro")).queryByText("عندك كود خصم؟")).not.toBeInTheDocument();
    expect(within(cardFor("Business")).getByPlaceholderText("اكتب كود الخصم")).toBeInTheDocument();
  });

  it("shows $19.99/month, hides promo banner, and shows coupon input on Pro when ineligible (en & ar)", async () => {
    mockSubscriptionState.firstMonthOfferEligible = false;
    mockSubscriptionState.promoRemainingSlots = 0;

    const { rerender } = render(
      <MemoryRouter>
        <Pricing />
      </MemoryRouter>,
    );

    const proCard = cardFor("Pro");
    expect(within(proCard).getByText("$19.99")).toBeInTheDocument();
    expect(within(proCard).queryByText(/first month, then/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Early Bird Offer/i)).not.toBeInTheDocument();
    expect(within(proCard).getByText("Have a promo code?")).toBeInTheDocument();

    await act(async () => {
      await i18next.changeLanguage("ar");
    });
    rerender(
      <MemoryRouter>
        <Pricing />
      </MemoryRouter>,
    );

    const proCardAr = cardFor("Pro");
    expect(within(proCardAr).getByText("$19.99")).toBeInTheDocument();
    expect(within(proCardAr).queryByText(/لأول شهر/)).not.toBeInTheDocument();
    expect(screen.queryByText(/عرض البداية/)).not.toBeInTheDocument();
    expect(within(proCardAr).getByText("عندك كود خصم؟")).toBeInTheDocument();
  });

  it("does not show slot count to logged-out visitors and shows softer new-customer line (en & ar)", async () => {
    mockAuthState.user = null;
    mockSubscriptionState.firstMonthOfferEligible = false;
    mockSubscriptionState.promoRemainingSlots = null;

    const { rerender } = render(
      <MemoryRouter>
        <Pricing />
      </MemoryRouter>,
    );

    const proCard = cardFor("Pro");
    expect(within(proCard).getByText("$19.99")).toBeInTheDocument();
    expect(within(proCard).getByText("/month")).toBeInTheDocument();
    expect(within(proCard).getByText("New customers: $5 first month")).toBeInTheDocument();
    expect(screen.queryByText(/spots remaining/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/100/)).not.toBeInTheDocument();

    await act(async () => {
      await i18next.changeLanguage("ar");
    });
    rerender(
      <MemoryRouter>
        <Pricing />
      </MemoryRouter>,
    );

    const proCardAr = cardFor("Pro");
    expect(within(proCardAr).getByText("$19.99")).toBeInTheDocument();
    expect(within(proCardAr).getByText("/شهر")).toBeInTheDocument();
    expect(within(proCardAr).getByText("للعملاء الجدد: $5 لأول شهر")).toBeInTheDocument();
    expect(screen.queryByText(/100/)).not.toBeInTheDocument();
  });

  it("LandingPricing renders eligible, unknown (logged out), and ineligible states cleanly (en & ar)", async () => {
    const { rerender } = render(
      <MemoryRouter>
        <LandingPricing offerStatus="eligible" />
      </MemoryRouter>,
    );

    expect(screen.getByText("$5")).toBeInTheDocument();
    expect(screen.getByText("first month, then $19.99/month")).toBeInTheDocument();
    expect(screen.queryByText(/100/)).not.toBeInTheDocument();

    await act(async () => {
      await i18next.changeLanguage("ar");
    });
    rerender(
      <MemoryRouter>
        <LandingPricing offerStatus="eligible" />
      </MemoryRouter>,
    );
    expect(screen.getByText("لأول شهر، وبعدها $19.99/شهر")).toBeInTheDocument();

    await act(async () => {
      await i18next.changeLanguage("en");
    });
    rerender(
      <MemoryRouter>
        <LandingPricing offerStatus="unknown" />
      </MemoryRouter>,
    );
    expect(within(cardFor("Pro")).getByText("$19.99")).toBeInTheDocument();
    expect(within(cardFor("Pro")).getByText("/month")).toBeInTheDocument();
    expect(screen.getByText("New customers: $5 first month")).toBeInTheDocument();
    expect(screen.queryByText(/100/)).not.toBeInTheDocument();

    await act(async () => {
      await i18next.changeLanguage("ar");
    });
    rerender(
      <MemoryRouter>
        <LandingPricing offerStatus="unknown" />
      </MemoryRouter>,
    );
    expect(screen.getByText("للعملاء الجدد: $5 لأول شهر")).toBeInTheDocument();

    await act(async () => {
      await i18next.changeLanguage("en");
    });
    rerender(
      <MemoryRouter>
        <LandingPricing offerStatus="ineligible" />
      </MemoryRouter>,
    );
    expect(within(cardFor("Pro")).getByText("$19.99")).toBeInTheDocument();
    expect(within(cardFor("Pro")).getByText("/month")).toBeInTheDocument();
    expect(screen.queryByText(/first month/i)).not.toBeInTheDocument();

    await act(async () => {
      await i18next.changeLanguage("ar");
    });
    rerender(
      <MemoryRouter>
        <LandingPricing offerStatus="ineligible" />
      </MemoryRouter>,
    );
    expect(within(cardFor("Pro")).getByText("$19.99")).toBeInTheDocument();
    expect(within(cardFor("Pro")).getByText("/شهر")).toBeInTheDocument();
    // Business keeps its regular monthly price; the first-month offer is Pro-only.
    expect(within(cardFor("Business")).getByText("$49.99")).toBeInTheDocument();
    expect(within(cardFor("Business")).queryByText(/لأول شهر/)).not.toBeInTheDocument();
  });

  it("never renders Free for a paid plan whose price is missing and uses shared $19.99 constant for Pro offer", () => {
    const proMissingPrice = { ...mockPlans[1], price_monthly: null };
    const { rerender } = render(
      <MemoryRouter>
        <PlanCard
          plan={proMissingPrice}
          isYearly={false}
          isAdmin={false}
          planSlug={null}
          isSubscribed={false}
          loadingPlanId={null}
          firstMonthOfferApplies={false}
          onSelect={vi.fn()}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByText("Free")).not.toBeInTheDocument();
    expect(screen.queryByText("forever")).not.toBeInTheDocument();
    expect(screen.getByText("—")).toBeInTheDocument();

    // Even if DB price_monthly is edited or missing, Pro first-month copy keeps canonical $19.99
    rerender(
      <MemoryRouter>
        <PlanCard
          plan={{ ...mockPlans[1], price_monthly: 99 }}
          isYearly={false}
          isAdmin={false}
          planSlug={null}
          isSubscribed={false}
          loadingPlanId={null}
          firstMonthOfferApplies={true}
          onSelect={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText("$5")).toBeInTheDocument();
    expect(screen.getByText("first month, then $19.99/month")).toBeInTheDocument();
  });
});
