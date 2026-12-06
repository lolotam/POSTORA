import { useTranslation } from "react-i18next";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Reveal, GradientHeading } from "@/components/fx";

export default function LandingCTA() {
  const { t } = useTranslation("landing");

  return (
    <section className="relative z-10 container mx-auto px-6 pb-20">
      <div className="group relative rounded-3xl overflow-hidden">
        <div className="relative rounded-3xl border border-border/60 bg-card overflow-hidden">
          <div className="relative p-12 md:p-20 text-center">
            <Reveal>
              <GradientHeading preset="sky-violet-pink" size="xl">
                {t("cta.heading", "Ready to let Postora answer and publish for you?")}
              </GradientHeading>
            </Reveal>
            <Reveal delay={240}>
              <a href="https://postora.cloud/auth?mode=signup" className="inline-block mt-8">
                <Button size="lg" variant="gradient">
                  {t("cta.button", "Start Free")}
                  <ArrowRight className="w-4 h-4 ms-2 rtl:rotate-180" />
                </Button>
              </a>
            </Reveal>
          </div>
        </div>
      </div>
    </section>
  );
}
