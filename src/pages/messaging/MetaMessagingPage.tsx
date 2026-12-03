import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Navigate, Link } from "react-router-dom";
import { ArrowRight, Camera, Facebook, Sparkles } from "lucide-react";
import { AutomationHandlerCard } from "@/components/messaging/AutomationHandlerCard";
import { MessagingInbox, type MessagingInboxPlatform } from "@/components/messaging/MessagingInbox";
import { Icon3D, GradientHeading, GradientRingCard, GradientDivider, Reveal } from "@/components/fx";
import { Button } from "@/components/ui/button";
import { useFeatureFlags } from "@/hooks/useFeatureFlags";

const PLATFORM_CONFIG: Record<
  MessagingInboxPlatform,
  {
    flagKey: "msgFacebook" | "msgInstagram";
    icon: typeof Facebook;
    variant: "sky" | "rose";
    headingPreset: "sky-violet" | "amber-rose-violet";
    buttonClassName: string;
    sparklesClassName: string;
    agentPath: string;
  }
> = {
  facebook: {
    flagKey: "msgFacebook",
    icon: Facebook,
    variant: "sky",
    headingPreset: "sky-violet",
    buttonClassName: "gap-2 border-border hover:bg-muted",
    sparklesClassName: "w-4 h-4 text-foreground",
    agentPath: "/platforms/facebook/agent?surface=dms",
  },
  instagram: {
    flagKey: "msgInstagram",
    icon: Camera,
    variant: "rose",
    headingPreset: "amber-rose-violet",
    buttonClassName: "gap-2 border-rose-500/30 hover:bg-rose-500/10",
    sparklesClassName: "w-4 h-4 text-rose-400",
    agentPath: "/platforms/instagram/agent?surface=dms",
  },
};

function getMetaInboxCopy(
  platform: MessagingInboxPlatform,
  t: (key: string, fallback: string) => string,
) {
  if (platform === "facebook") {
    return {
      title: t("facebook.title", "Facebook Messenger"),
      subtitle: t("facebook.subtitle", "Manage your Facebook Messenger conversations"),
      aiSettingsLabel: t("facebook.aiSettings", "AI & Automation Settings"),
    };
  }
  return {
    title: t("instagram.title", "Instagram DMs"),
    subtitle: t("instagram.subtitle", "Manage your Instagram Direct Messages"),
    aiSettingsLabel: t("instagram.aiSettings", "AI & Automation Settings"),
  };
}

/**
 * Shared locked inbox shell for dedicated Facebook and Instagram inbox routes.
 * Waits for feature flags before mounting data-fetching children and binds
 * AutomationHandlerCard to the inbox's currently selected account.
 */
export function MetaMessagingPage({ platform }: { platform: MessagingInboxPlatform }) {
  const { t } = useTranslation("inbox");
  const { flags, isLoading: flagsLoading } = useFeatureFlags();
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const config = PLATFORM_CONFIG[platform];

  if (flagsLoading) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <p role="status" className="text-sm text-muted-foreground">
          {t("common:loading", "Loading...")}
        </p>
      </div>
    );
  }

  if (!flags[config.flagKey]) {
    return <Navigate to="/dashboard" replace />;
  }

  const copy = getMetaInboxCopy(platform, t);

  return (
    <div className="w-full space-y-6">
      <Reveal>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="group flex items-center gap-4">
            <Icon3D icon={config.icon} variant={config.variant} size="md" />
            <div className="flex-1 min-w-0">
              <GradientHeading preset={config.headingPreset} size="lg" as="h1">
                {copy.title}
              </GradientHeading>
              <p className="text-sm text-muted-foreground mt-1">
                {copy.subtitle}
              </p>
            </div>
          </div>

          <Button asChild variant="outline" size="sm" className={config.buttonClassName}>
            <Link to={config.agentPath}>
              <Sparkles className={config.sparklesClassName} />
              <span>{copy.aiSettingsLabel}</span>
              <ArrowRight className="w-4 h-4" />
            </Link>
          </Button>
        </div>
      </Reveal>

      <GradientDivider tone={config.variant} />

      <Reveal delay={80}>
        <GradientRingCard
          variant={config.variant}
          padded={false}
          hoverLift={false}
          ringIntensity="subtle"
          innerClassName="space-y-4 p-4 md:p-5"
        >
          <AutomationHandlerCard platform={platform} accountId={selectedAccountId} surface="dms" />
          <MessagingInbox
            platform={platform}
            selectedAccountId={selectedAccountId}
            onAccountChange={setSelectedAccountId}
          />
        </GradientRingCard>
      </Reveal>
    </div>
  );
}
