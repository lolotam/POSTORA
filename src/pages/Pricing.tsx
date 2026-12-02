import { useState, useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation, Trans } from "react-i18next";
import { StandaloneLayout } from "@/components/layout/StandaloneLayout";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Loader2 } from "lucide-react";
import { useSubscriptionPlans, SubscriptionPlan } from "@/hooks/useSubscriptionPlans";
import { useSubscription } from "@/hooks/useSubscription";
import { useAuth } from "@/hooks/useAuth";
import { useUserRole } from "@/hooks/useUserRole";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/integrations/supabase/client";
import { PlanCard } from "@/components/pricing/PlanCard";
import { PlanComparison } from "@/components/pricing/PlanComparison";
import { AiCreditsSection } from "@/components/pricing/AiCreditsSection";
import { PromotionBanner } from "@/components/pricing/PromotionBanner";
import { GradientHeading, Reveal, GradientDivider } from "@/components/fx";

interface TierRateLimit {
  plan_slug: string;
  endpoint: string;
  max_requests_per_hour: number;
  max_requests_per_day: number;
}

export default function Pricing() {
  const { t } = useTranslation("billing");
  const [isYearly, setIsYearly] = useState(false);
  const [loadingPlanId, setLoadingPlanId] = useState<string | null>(null);
  const [couponCodes, setCouponCodes] = useState<Record<string, string>>({});
  const [tierLimits, setTierLimits] = useState<TierRateLimit[]>([]);
  const { data: plans = [], isLoading } = useSubscriptionPlans();
  const { user } = useAuth();
  const { isAdmin } = useUserRole();
  const {
    planSlug,
    isSubscribed,
    firstMonthOfferEligible,
    promoRemainingSlots,
    isLoading: isSubscriptionLoading,
  } = useSubscription({ includeOfferEligibility: true });
  const { toast } = useToast();
  const navigate = useNavigate();

  const isSignedInEligible = Boolean(user && firstMonthOfferEligible);
  const isEligibilityUnknown = !user;
  const proMonthlyOfferApplies = !isYearly && isSignedInEligible;
  const showPromoBanner = Boolean(
    user && firstMonthOfferEligible && typeof promoRemainingSlots === "number" && promoRemainingSlots > 0,
  );

  useEffect(() => {
    async function fetchTierLimits() {
      const { data } = await supabase
        .from("tier_rate_limits")
        .select("plan_slug, endpoint, max_requests_per_hour, max_requests_per_day")
        .eq("is_active", true);
      if (data) setTierLimits(data);
    }
    fetchTierLimits();
  }, []);

  const handleSelectPlan = async (plan: SubscriptionPlan) => {
    if (!user) { navigate("/auth"); return; }
    if (plan.slug === "free") return;
    if (plan.slug === planSlug) {
      toast({ title: t("pricing.toast.alreadyTitle", "Already subscribed"), description: t("pricing.toast.alreadyDesc", "You're already on the {{name}} plan.", { name: plan.name }) });
      return;
    }

    setLoadingPlanId(plan.id);
    const checkoutWindow = window.open("about:blank", "_blank");

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) throw new Error(t("pricing.errors.pleaseLogIn", "Please log in to subscribe"));

      const referralCode = localStorage.getItem("referral_code");
      const ignoreCouponForOffer = plan.slug === "pro" && proMonthlyOfferApplies;
      const planCouponCode = (couponCodes[plan.id] ?? "").trim();
      const response = await supabase.functions.invoke("stripe-checkout", {
        body: {
          plan_id: plan.id,
          price_type: isYearly ? "yearly" : "monthly",
          coupon_code: ignoreCouponForOffer ? undefined : planCouponCode || undefined,
          referral_code: referralCode || undefined,
        },
      });

      if (response.error) throw new Error(response.error.message || t("pricing.errors.createCheckout", "Failed to create checkout session"));

      if (response.data?.discount_applied) {
        toast({
          title: t("pricing.toast.couponApplied", "Coupon applied!"),
          description: response.data.discount_percent
            ? t("pricing.toast.percentDiscount", "{{percent}}% discount applied", { percent: response.data.discount_percent })
            : t("pricing.toast.amountDiscount", "${{amount}} discount applied", { amount: response.data.discount_amount }),
        });
      }

      const { url } = response.data;
      if (!url) throw new Error(t("pricing.errors.noCheckoutUrl", "No checkout URL returned"));

      if (checkoutWindow) { checkoutWindow.location.href = url; checkoutWindow.focus(); }
      else { window.location.href = url; }
    } catch (error) {
      if (checkoutWindow) checkoutWindow.close();
      console.error("Checkout error:", error);
      toast({ title: t("pricing.toast.checkoutFailed", "Checkout failed"), description: error instanceof Error ? error.message : t("pricing.toast.startCheckoutFailed", "Failed to start checkout"), variant: "destructive" });
    } finally {
      setLoadingPlanId(null);
    }
  };

  if (isLoading || (user && isSubscriptionLoading)) {
    return (
      <StandaloneLayout>
        <div className="flex items-center justify-center py-24">
          <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
        </div>
      </StandaloneLayout>
    );
  }

  return (
    <StandaloneLayout>
      <div className="max-w-6xl mx-auto space-y-12">
        {/* Hero Section */}
        <section className="relative overflow-hidden rounded-3xl py-12 md:py-16 px-6 text-center">
          <Reveal>
            <Badge variant="secondary" className="mb-4">{t("pricing.header.badge", "Pricing")}</Badge>
            <GradientHeading as="h1" preset="sky-violet-pink" size="2xl">
              {t("pricing.header.title", "Choose Your Plan")}
            </GradientHeading>
            <p className="mt-4 text-lg text-muted-foreground max-w-2xl mx-auto">
              {t("pricing.header.subtitle", "Start for free, upgrade when you're ready. All plans include our core features.")}
            </p>
          </Reveal>

          <div className="flex items-center justify-center gap-4 pt-6 relative">
            <Label htmlFor="billing-toggle" className={!isYearly ? "font-semibold" : "text-muted-foreground"}>{t("pricing.billing.monthly", "Monthly")}</Label>
            <Switch id="billing-toggle" checked={isYearly} onCheckedChange={setIsYearly} />
            <div className="flex items-center gap-2">
              <Label htmlFor="billing-toggle" className={isYearly ? "font-semibold" : "text-muted-foreground"}>{t("pricing.billing.yearly", "Yearly")}</Label>
              <Badge variant="default" className="bg-green-500/10 text-green-600 border-green-500/30">{t("pricing.billing.saveUpTo", "Save up to 17%")}</Badge>
            </div>
          </div>
        </section>

        {/* Promotion Banner — only shown when logged-in user eligibility & live remaining slots are verified */}
        <PromotionBanner
          isActive={showPromoBanner}
          remainingSlots={promoRemainingSlots ?? 0}
        />

        <GradientDivider tone="violet" />

        {/* Pricing Cards */}
        <div className="grid md:grid-cols-3 gap-6">
          {plans.map((plan, i) => (
            <Reveal key={plan.id} delay={i * 120}>
              <PlanCard
                plan={plan}
                isYearly={isYearly}
                isAdmin={isAdmin}
                planSlug={planSlug}
                isSubscribed={isSubscribed}
                loadingPlanId={loadingPlanId}
                firstMonthOfferApplies={proMonthlyOfferApplies && plan.slug === "pro"}
                showNewCustomerOfferNote={isEligibilityUnknown && !isYearly && plan.slug === "pro"}
                showCouponInput={plan.slug !== "free" && !(proMonthlyOfferApplies && plan.slug === "pro")}
                couponCode={couponCodes[plan.id] ?? ""}
                setCouponCode={(code) => setCouponCodes((prev) => ({ ...prev, [plan.id]: code }))}
                onSelect={handleSelectPlan}
              />
            </Reveal>
          ))}
        </div>

        <PlanComparison plans={plans} tierLimits={tierLimits} />
        <AiCreditsSection />

        <div className="text-center py-8">
          <p className="text-muted-foreground">
            <Trans
              ns="billing"
              i18nKey="pricing.footer.questions"
              defaults="Have questions? <docs>Check our documentation</docs> or <support>contact support</support>"
              components={{
                docs: <a href="https://postora.cloud/docs" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline" />,
                support: <a href="mailto:support@postora.cloud" className="text-primary hover:underline" />,
              }}
            />
          </p>
        </div>
      </div>
    </StandaloneLayout>
  );
}
