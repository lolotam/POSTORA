import { useState, useEffect } from "react";
import { useTranslation, Trans } from "react-i18next";
import { motion, AnimatePresence } from "framer-motion";
import { X, Flame, Clock } from "lucide-react";
import { Badge } from "@/components/ui/badge";

interface PromotionBannerProps {
  remainingSlots?: number;
  isActive?: boolean;
}

export function PromotionBanner({ remainingSlots = 100, isActive = true }: PromotionBannerProps) {
  const { t } = useTranslation("billing");
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const wasDismissed = localStorage.getItem("promo_banner_dismissed");
    if (wasDismissed) setDismissed(true);
  }, []);

  const handleDismiss = () => {
    setDismissed(true);
    localStorage.setItem("promo_banner_dismissed", "true");
  };

  if (dismissed || !isActive || remainingSlots <= 0) return null;

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0, y: -20 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -20 }}
        className="relative overflow-hidden rounded-2xl border border-primary/30 p-6 mb-8 bg-primary/10"
      >
        <button
          onClick={handleDismiss}
          className="absolute top-3 end-3 text-muted-foreground hover:text-foreground transition-colors"
        >
          <X className="w-4 h-4" />
        </button>

        <div className="flex flex-col md:flex-row items-center gap-4">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 rounded-full bg-primary/20 flex items-center justify-center">
              <Flame className="w-6 h-6 text-primary" />
            </div>
            <div>
              <div className="flex items-center gap-2 mb-1">
                <h3 className="text-lg font-bold">{t("pricing.promo.title", "🔥 Early Bird Offer")}</h3>
                <Badge variant="default" className="bg-primary text-primary-foreground">
                  {t("pricing.promo.badge", "Limited")}
                </Badge>
              </div>
              <p className="text-sm text-muted-foreground">
                <Trans
                  ns="billing"
                  i18nKey="pricing.promo.description"
                  defaults="Get Pro for <firstMonth>$5 first month, then $19.99/month</firstMonth> (or <yearly>$99.99/yr</yearly>) — available for the first 100 new users only!"
                  components={{
                    firstMonth: <span className="text-primary font-bold" />,
                    yearly: <span className="text-primary font-bold" />,
                  }}
                />
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 md:ms-auto shrink-0">
            <Clock className="w-4 h-4 text-muted-foreground" />
            <span className="text-sm font-medium">
              <Trans
                ns="billing"
                i18nKey="pricing.promo.spotsRemaining"
                defaults="<count>{{count}}</count> spots remaining"
                values={{ count: remainingSlots }}
                components={{ count: <span className="text-primary font-bold" /> }}
              />
            </span>
          </div>
        </div>
      </motion.div>
    </AnimatePresence>
  );
}
