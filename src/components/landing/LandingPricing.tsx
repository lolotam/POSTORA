import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Check, Zap, Sparkles, Building2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Reveal, GradientRingCard, Icon3D, GradientHeading, type GradientKey } from "@/components/fx";
import { useAuth } from "@/hooks/useAuth";
import { useSubscription } from "@/hooks/useSubscription";
import { PRO_FIRST_MONTH_PRICE_USD, PRO_REGULAR_MONTHLY_PRICE_LABEL } from "@/lib/stripePricing";

interface LandingPlan {
  id: "free" | "pro" | "business";
  name: string;
  price: string;
  description: string;
  features: string[];
  popular: boolean;
  cta: string;
  variant: GradientKey;
  icon: typeof Zap;
}

// Limits mirror the plans in Admin > Plans Builder (the same rows the in-app Pricing page reads).
// Keep them in step when a plan changes there.
function buildPricingPlans(t: TFunction<"landing">): LandingPlan[] {
  return [
    {
      id: "free",
      name: "Free",
      price: "$0",
      description: t("pricing.free.description", "For trying it out and small accounts"),
      features: [
        t("pricing.free.feature1", "3 connected accounts"),
        t("pricing.free.feature2", "2 social profiles"),
        t("pricing.free.feature3", "30 posts per month"),
        t("pricing.free.feature4", "Free image tools"),
        t("pricing.free.feature5", "API and n8n"),
      ],
      popular: false,
      cta: t("pricing.free.cta", "Start Free"),
      variant: "sky",
      icon: Zap,
    },
    {
      id: "pro",
      name: "Pro",
      price: `$${PRO_REGULAR_MONTHLY_PRICE_LABEL}`,
      description: t("pricing.pro.description", "For creators and businesses"),
      features: [
        t("pricing.pro.feature1", "30 connected accounts"),
        t("pricing.pro.feature2", "15 social profiles"),
        t("pricing.pro.feature3", "500 posts per month"),
        t("pricing.pro.feature4", "AI captions, hashtags and images"),
        t("pricing.pro.feature5", "Analytics dashboard"),
        t("pricing.pro.feature6", "Priority support"),
      ],
      popular: true,
      cta: t("pricing.pro.cta", "Get Pro"),
      variant: "violet",
      icon: Sparkles,
    },
    {
      id: "business",
      name: "Business",
      price: "$49.99",
      description: t("pricing.business.description", "For agencies and teams"),
      features: [
        t("pricing.business.feature1", "Unlimited accounts and profiles"),
        t("pricing.business.feature2", "Unlimited posts"),
        t("pricing.business.feature3", "Team members"),
        t("pricing.business.feature4", "White label"),
        t("pricing.business.feature5", "Advanced analytics and every AI feature"),
        t("pricing.business.feature6", "Dedicated support"),
      ],
      popular: false,
      cta: t("pricing.business.cta", "Get Business"),
      variant: "amber",
      icon: Building2,
    },
  ];
}

export type LandingOfferStatus = "eligible" | "ineligible" | "unknown";

export interface LandingPricingProps {
  offerStatus?: LandingOfferStatus;
}

export default function LandingPricing({ offerStatus: offerStatusProp }: LandingPricingProps = {}) {
  // One namespace per file: the i18n coverage check resolves every t() call in a file against a
  // single namespace, so the offer strings this card shares with billing are copied into landing.
  const { t } = useTranslation("landing");
  const pricingPlans = buildPricingPlans(t);
  const { user } = useAuth();
  const { firstMonthOfferEligible, isLoading: isSubscriptionLoading } = useSubscription({
    includeOfferEligibility: true,
  });

  const resolvedOfferStatus: LandingOfferStatus =
    offerStatusProp !== undefined
      ? offerStatusProp
      : user
        ? isSubscriptionLoading
          ? "ineligible"
          : firstMonthOfferEligible
            ? "eligible"
            : "ineligible"
        : "unknown";

  return (
    <section id="pricing" className="relative z-10 container mx-auto px-6 pb-32 scroll-mt-20">
      <Reveal className="text-center mb-16">
        <GradientHeading preset="sky-violet-pink">{t("pricing.heading", "Clear pricing")}</GradientHeading>
        <p className="mt-4 text-muted-foreground max-w-xl mx-auto">
          {t("pricing.subheading", "Start free and upgrade when you need to.")}
        </p>
      </Reveal>

      <div className="grid md:grid-cols-3 gap-6 max-w-5xl mx-auto">
        {pricingPlans.map((plan, index) => {
          const isProEligible = plan.id === "pro" && resolvedOfferStatus === "eligible";
          const isProUnknown = plan.id === "pro" && resolvedOfferStatus === "unknown";

          return (
            <Reveal key={plan.name} delay={index * 120}>
              <GradientRingCard
                variant={plan.variant}
                ringIntensity={plan.popular ? "strong" : "normal"}
                className={plan.popular ? "lg:-translate-y-2" : ""}
                innerClassName="flex flex-col p-6 md:p-7"
              >
                {plan.popular && (
                  <div className="absolute -top-3 left-1/2 -translate-x-1/2">
                    <span className="px-3 py-1 rounded-full text-white text-xs font-medium shadow-lg bg-neutral-900 dark:bg-neutral-800">
                      {t("pricing.mostPopular", "Most Popular")}
                    </span>
                  </div>
                )}

                <div className="flex items-center gap-3 mb-5">
                  <Icon3D icon={plan.icon} variant={plan.variant} size="md" />
                  <div>
                    <h3 className="text-xl font-bold tracking-tight">{plan.name}</h3>
                    <p className="text-xs text-muted-foreground">{plan.description}</p>
                  </div>
                </div>

                {isProEligible && (
                  <span className="inline-block mb-3 px-2 py-0.5 rounded-full bg-muted text-foreground text-xs font-semibold w-fit">
                    {t("pricing.landing.promoLabel", "🔥 Limited Offer — New Customers")}
                  </span>
                )}

                {isProEligible ? (
                  <div className="flex items-baseline gap-1.5 flex-wrap mb-6">
                    <span className="text-4xl font-bold tracking-tight">${PRO_FIRST_MONTH_PRICE_USD}</span>
                    <span className="text-muted-foreground text-sm">
                      {t("pricing.plan.firstMonthThen", "first month, then ${{price}}/month", {
                        price: PRO_REGULAR_MONTHLY_PRICE_LABEL,
                      })}
                    </span>
                  </div>
                ) : plan.id === "pro" ? (
                  <div className="mb-6 space-y-1">
                    <div className="flex items-baseline gap-1">
                      <span className="text-4xl font-bold tracking-tight">{plan.price}</span>
                      <span className="text-muted-foreground text-sm">
                        {t("pricing.plan.perMonth", "/month")}
                      </span>
                    </div>
                    {isProUnknown && (
                      <p className="text-xs font-medium text-primary">
                        {t("pricing.plan.newCustomersFirstMonth", "New customers: $5 first month")}
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="flex items-baseline gap-1 mb-6">
                    <span className="text-4xl font-bold tracking-tight">{plan.price}</span>
                    <span className="text-muted-foreground text-sm">
                      {plan.id === "free" ? t("pricing.forever", "forever") : t("pricing.plan.perMonth", "/month")}
                    </span>
                  </div>
                )}

                <ul className="space-y-3 mb-6 flex-1">
                  {plan.features.map((feature) => (
                    <li key={feature} className="flex items-center gap-2 text-sm">
                      <Check className="w-4 h-4 text-emerald-500 flex-shrink-0" />
                      <span>{feature}</span>
                    </li>
                  ))}
                </ul>

                <Link to="/auth?mode=signup" className="block">
                  <Button variant={plan.popular ? "gradient" : "outline"} className="w-full">
                    {plan.cta}
                  </Button>
                </Link>
              </GradientRingCard>
            </Reveal>
          );
        })}
      </div>

      <p className="mt-10 text-center text-sm text-muted-foreground max-w-2xl mx-auto">
        {t(
          "pricing.credits",
          "Need more AI? Extra credits start at $4.99 for 50. A caption costs 1 credit, an image costs 5.",
        )}
      </p>
    </section>
  );
}
