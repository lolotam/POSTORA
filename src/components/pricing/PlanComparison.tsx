import { Check, Sparkles, ImagePlus, Hash } from "lucide-react";
import { useTranslation } from "react-i18next";
import { SubscriptionPlan } from "@/hooks/useSubscriptionPlans";
import { FREE_TIER_FALLBACK } from "@/hooks/useQuotas";

interface TierRateLimit {
  plan_slug: string;
  endpoint: string;
  max_requests_per_hour: number;
  max_requests_per_day: number;
}

interface PlanComparisonProps {
  plans: SubscriptionPlan[];
  tierLimits: TierRateLimit[];
}

export function PlanComparison({ plans, tierLimits }: PlanComparisonProps) {
  const { t } = useTranslation("billing");

  const getRateLimit = (planSlug: string, endpoint: string) =>
    tierLimits.find((t) => t.plan_slug === planSlug && t.endpoint === endpoint);

  const formatRateLimit = (limit: TierRateLimit | undefined) => {
    if (!limit) return "—";
    return t("pricing.planComparison.rate", {
      defaultValue: "{{hour}}/hr, {{day}}/day",
      hour: limit.max_requests_per_hour,
      day: limit.max_requests_per_day,
    });
  };

  const rows = [
    {
      label: t("pricing.planComparison.socialProfiles", "Social Profiles"),
      render: (plan: SubscriptionPlan) =>
        plan.profile_limit === -1
          ? t("pricing.planComparison.unlimited", "Unlimited")
          // NULL falls back through effective_user_quotas() to the same
          // free-tier default used everywhere else.
          : String(plan.profile_limit ?? FREE_TIER_FALLBACK.max_profiles),
    },
    { label: t("pricing.planComparison.scheduling", "Scheduling"), render: (plan: SubscriptionPlan) => plan.slug === "free" ? t("pricing.planComparison.basic", "Basic") : t("pricing.planComparison.unlimited", "Unlimited") },
    { label: t("pricing.planComparison.aiCaptionLabel", "AI Caption Generation"), icon: <Sparkles className="w-4 h-4" />, render: (plan: SubscriptionPlan) => formatRateLimit(getRateLimit(plan.slug, "generate-caption")) },
    {
      label: t("pricing.planComparison.aiImageLabel", "AI Image Generation"),
      icon: <ImagePlus className="w-4 h-4" />,
      render: (plan: SubscriptionPlan) =>
        // The Free plan gets a lifetime trial, not a window, so it is shown
        // as what it is instead of as a rate.
        plan.slug === "free"
          ? t("pricing.planComparison.aiImageFree", "3 free images (one-time)")
          : formatRateLimit(getRateLimit(plan.slug, "generate-image")),
    },
    { label: t("pricing.planComparison.aiHashtagLabel", "AI Hashtag Generation"), icon: <Hash className="w-4 h-4" />, render: (plan: SubscriptionPlan) => formatRateLimit(getRateLimit(plan.slug, "generate-hashtags")) },
    { label: t("pricing.planComparison.analytics", "Analytics"), render: (plan: SubscriptionPlan) => plan.slug === "free" ? <span className="text-muted-foreground">—</span> : <Check className="w-5 h-5 text-green-500 mx-auto" /> },
    { label: t("pricing.planComparison.apiAccess", "API Access"), render: (plan: SubscriptionPlan) => plan.slug === "business" ? <Check className="w-5 h-5 text-green-500 mx-auto" /> : <span className="text-muted-foreground">—</span> },
    { label: t("pricing.planComparison.support", "Support"), render: (plan: SubscriptionPlan) => plan.slug === "free" ? t("pricing.planComparison.standard", "Standard") : plan.slug === "pro" ? t("pricing.planComparison.priority", "Priority") : t("pricing.planComparison.dedicated", "Dedicated") },
  ];

  return (
    <div className="rounded-2xl border bg-card overflow-hidden">
      <div className="p-6 border-b">
        <h2 className="text-xl font-semibold">{t("pricing.planComparison.title", "Compare Plans")}</h2>
        <p className="text-sm text-muted-foreground">{t("pricing.planComparison.description", "See what's included in each plan")}</p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b bg-muted/50">
              <th className="text-start p-4 font-medium">{t("pricing.planComparison.feature", "Feature")}</th>
              {plans.map((plan) => (
                <th key={plan.id} className="text-center p-4 font-medium">{plan.name}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i} className={i < rows.length - 1 ? "border-b" : ""}>
                <td className="p-4 text-muted-foreground">
                  {row.icon ? (
                    <div className="flex items-center gap-2">{row.icon}{row.label}</div>
                  ) : row.label}
                </td>
                {plans.map((plan) => (
                  <td key={plan.id} className="text-center p-4 text-sm">{row.render(plan)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
