import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Loader2, Check, Zap, Sparkles, Building2 } from "lucide-react";
import { SubscriptionPlan } from "@/hooks/useSubscriptionPlans";
import { FREE_TIER_FALLBACK } from "@/hooks/useQuotas";
import { GradientRingCard, Icon3D, type GradientKey } from "@/components/fx";
import { CouponInput } from "@/components/pricing/CouponInput";
import { planFeatureLabel } from "@/lib/planFeatureLabel";
import { PRO_FIRST_MONTH_PRICE_USD, PRO_REGULAR_MONTHLY_PRICE_LABEL } from "@/lib/stripePricing";

const planIcons: Record<string, typeof Zap> = {
  free: Zap,
  pro: Sparkles,
  business: Building2,
};

const planVariants: Record<string, GradientKey> = {
  free: "sky",
  pro: "violet",
  business: "amber",
};

interface PlanCardProps {
  plan: SubscriptionPlan;
  isYearly: boolean;
  isAdmin: boolean;
  planSlug: string | null;
  isSubscribed: boolean;
  loadingPlanId: string | null;
  firstMonthOfferApplies?: boolean;
  showNewCustomerOfferNote?: boolean;
  showCouponInput?: boolean;
  couponCode?: string;
  setCouponCode?: (code: string) => void;
  onSelect: (plan: SubscriptionPlan) => void;
}

export function PlanCard({
  plan,
  isYearly,
  isAdmin,
  planSlug,
  isSubscribed,
  loadingPlanId,
  firstMonthOfferApplies = false,
  showNewCustomerOfferNote = false,
  showCouponInput = false,
  couponCode = "",
  setCouponCode,
  onSelect,
}: PlanCardProps) {
  const { t } = useTranslation("billing");
  const isFreePlan = plan.slug === "free";
  const showFirstMonthOffer = Boolean(firstMonthOfferApplies && plan.slug === "pro" && !isYearly);
  const selectedPrice = isYearly ? plan.price_yearly : plan.price_monthly;
  const hasPaidPrice = selectedPrice !== null && selectedPrice !== undefined && selectedPrice > 0;

  const formatPrice = () => {
    if (isFreePlan) return t("pricing.plan.free", "Free");
    if (!hasPaidPrice) return t("pricing.plan.priceUnavailable", "—");
    return `$${selectedPrice.toFixed(2)}`;
  };

  const getPriceLabel = () => {
    if (isFreePlan) return t("pricing.plan.forever", "forever");
    if (!hasPaidPrice) return "";
    return isYearly ? t("pricing.plan.perYear", "/year") : t("pricing.plan.perMonth", "/month");
  };

  const getYearlySavings = () => {
    if (!plan.price_monthly || !plan.price_yearly) return null;
    const yearlyMonthly = plan.price_monthly * 12;
    const savings = yearlyMonthly - plan.price_yearly;
    if (savings <= 0) return null;
    return t("pricing.plan.savePercent", "Save {{percent}}%", {
      percent: Math.round((savings / yearlyMonthly) * 100),
    });
  };

  const variant = planVariants[plan.slug] ?? "sky";
  const Icon = planIcons[plan.slug] ?? Zap;

  return (
    <GradientRingCard
      variant={variant}
      ringIntensity={plan.is_popular ? "strong" : "normal"}
      className={plan.is_popular ? "lg:-translate-y-2" : ""}
      innerClassName="flex flex-col p-6 md:p-7"
    >
      {plan.is_popular && (
        <Badge className="absolute -top-3 start-1/2 -translate-x-1/2 text-white border-0 shadow-lg bg-neutral-900 dark:bg-neutral-800">
          {t("pricing.plan.mostPopular", "Most Popular")}
        </Badge>
      )}

      <div className="space-y-4">
        <div className="flex items-center gap-3">
          <Icon3D icon={Icon} variant={variant} size="md" />
          <div>
            <h3 className="text-xl font-bold tracking-tight">{plan.name}</h3>
            <p className="text-sm text-muted-foreground">
              {plan.profile_limit === -1
                ? t("pricing.plan.unlimitedProfiles", "Unlimited profiles")
                // NULL falls back through effective_user_quotas() to the
                // same free-tier default used everywhere else — never a
                // second hardcoded literal here.
                : t("pricing.plan.upToProfiles", "Up to {{count}} profiles", {
                    count: plan.profile_limit ?? FREE_TIER_FALLBACK.max_profiles,
                  })}
            </p>
          </div>
        </div>

        <div className="space-y-1">
          {showFirstMonthOffer ? (
            <div className="flex items-baseline gap-1.5 flex-wrap">
              <span className="text-4xl font-bold tracking-tight">${PRO_FIRST_MONTH_PRICE_USD}</span>
              <span className="text-muted-foreground text-sm">
                {t("pricing.plan.firstMonthThen", "first month, then ${{price}}/month", {
                  price: PRO_REGULAR_MONTHLY_PRICE_LABEL,
                })}
              </span>
            </div>
          ) : (
            <div className="flex items-baseline gap-1">
              <span className="text-4xl font-bold tracking-tight">{formatPrice()}</span>
              {getPriceLabel() && (
                <span className="text-muted-foreground">{getPriceLabel()}</span>
              )}
            </div>
          )}
          {showNewCustomerOfferNote && !showFirstMonthOffer && plan.slug === "pro" && !isYearly && (
            <p className="text-xs font-medium text-primary">
              {t("pricing.plan.newCustomersFirstMonth", "New customers: $5 first month")}
            </p>
          )}
          {isYearly && getYearlySavings() && (
            <Badge variant="secondary" className="bg-green-500/10 text-green-600 border-green-500/30">
              {getYearlySavings()}
            </Badge>
          )}
        </div>
      </div>

      <ul className="mt-6 space-y-3 flex-1">
        {plan.features.map((feature, index) => (
          <li key={index} className="flex items-start gap-2">
            <Check className="w-5 h-5 text-emerald-500 shrink-0 mt-0.5" />
            <span className="text-sm">{planFeatureLabel(feature, t)}</span>
          </li>
        ))}
      </ul>

      {isAdmin && plan.slug !== "free" && plan.slug !== planSlug ? (
        <div className="mt-6 space-y-2">
          <div className="w-full rounded-md border border-emerald-500/30 bg-emerald-500/5 px-3 py-2 text-center">
            <Badge variant="secondary" className="bg-emerald-500/10 text-emerald-600 border-emerald-500/30">
              {t("pricing.plan.adminFullAccess", "Admin — full access")}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground text-center">
            {t("pricing.plan.adminCheckoutHint", "To test checkout, sign in with a non-admin test account.")}
          </p>
          <p className="text-xs text-center">
            <a href="/admin/plans" className="text-primary hover:underline">
              {t("pricing.plan.managePlans", "Manage subscription plans")}
            </a>
          </p>
        </div>
      ) : (
        <div className="mt-6 space-y-3">
          {showCouponInput && plan.slug !== "free" && plan.slug !== planSlug && setCouponCode && (
            <div className="flex justify-center">
              <CouponInput couponCode={couponCode} setCouponCode={setCouponCode} />
            </div>
          )}
          <Button
            className="w-full"
            variant={plan.is_popular ? "default" : "outline"}
            onClick={() => onSelect(plan)}
            disabled={plan.slug === planSlug || loadingPlanId === plan.id}
          >
            {loadingPlanId === plan.id ? (
              <>
                <Loader2 className="w-4 h-4 me-2 animate-spin" />
                {t("pricing.plan.processing", "Processing...")}
              </>
            ) : plan.slug === planSlug ? (
              t("pricing.plan.currentPlan", "Current Plan")
            ) : plan.slug === "free" ? (
              isSubscribed
                ? t("pricing.plan.downgrade", "Downgrade")
                : t("pricing.plan.currentPlan", "Current Plan")
            ) : (
              t("pricing.plan.upgradeNow", "Upgrade Now")
            )}
          </Button>
        </div>
      )}
    </GradientRingCard>
  );
}
