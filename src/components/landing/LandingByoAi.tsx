import { useTranslation } from "react-i18next";
import { KeyRound } from "lucide-react";
import { Reveal, Icon3D, GradientRingCard, GradientHeading } from "@/components/fx";

export default function LandingByoAi() {
  const { t } = useTranslation("landing");

  return (
    <section className="relative z-10 container mx-auto px-6 pb-24">
      <Reveal className="max-w-3xl mx-auto">
        <GradientRingCard variant="violet" innerClassName="p-8 md:p-10 text-center">
          <div className="flex justify-center">
            <Icon3D icon={KeyRound} variant="violet" size="md" />
          </div>
          <GradientHeading preset="sky-violet-pink" className="mt-5">
            {t("byoAi.heading", "Have your own AI key? Use it here")}
          </GradientHeading>
          <p className="mt-4 text-muted-foreground text-base md:text-lg leading-relaxed">
            {t(
              "byoAi.body",
              "Add an API key from OpenAI, Anthropic, Google Gemini or OpenRouter, and use it for captions, hashtags and agent replies. You pay for the platform only, and AI usage is billed by your provider.",
            )}
          </p>
          <p className="mt-3 text-sm text-muted-foreground">
            {t(
              "byoAi.secondary",
              "You can also connect your Higgsfield account for image and video generation. Or use the AI credits included in your plan.",
            )}
          </p>
        </GradientRingCard>
      </Reveal>
    </section>
  );
}
