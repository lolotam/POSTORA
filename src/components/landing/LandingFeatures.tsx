import { useTranslation } from "react-i18next";
import { Send, Bot, MessageSquare, Link2, BarChart3, Check } from "lucide-react";
import { Reveal, Icon3D, GradientRingCard, GradientHeading, GradientDivider, type GradientKey } from "@/components/fx";

interface Feature {
  key: "publish" | "agent" | "comments" | "workflow" | "analytics";
  icon: typeof Send;
  variant: GradientKey;
  title: string;
  points: [string, string, string];
}

export default function LandingFeatures() {
  const { t } = useTranslation("landing");

  const features: Feature[] = [
    {
      key: "publish",
      icon: Send,
      variant: "sky",
      title: t("features.publish.title", "Write once, publish everywhere"),
      points: [
        t("features.publish.point1", "One post to all your platforms in a click, now or scheduled."),
        t("features.publish.point2", "AI captions, hashtags and images, plus ready stock photos."),
        t("features.publish.point3", "A media library for all your files, and a calendar of everything scheduled."),
      ],
    },
    {
      key: "agent",
      icon: Bot,
      variant: "emerald",
      title: t("features.agent.title", "A team member who answers around the clock"),
      points: [
        t("features.agent.point1", "Answers on WhatsApp, Facebook, Instagram and Threads from one inbox."),
        t("features.agent.point2", "Replies from your own data: your files, products and prices. It never invents a price or a policy."),
        t("features.agent.point3", "Hands the conversation to a person when the customer asks, or when it does not know."),
      ],
    },
    {
      key: "comments",
      icon: MessageSquare,
      variant: "violet",
      title: t("features.comments.title", "No comment left behind"),
      points: [
        t("features.comments.point1", "Every Facebook, Instagram, Threads and YouTube comment on one screen."),
        t("features.comments.point2", "The agent replies automatically with your settings, or you reply yourself."),
        t("features.comments.point3", "Ready reply rules for repeated questions."),
      ],
    },
    {
      key: "workflow",
      icon: Link2,
      variant: "amber",
      title: t("features.workflow.title", "\"Comment a word and I'll send you the link\""),
      points: [
        t("features.workflow.point1", "Pick a keyword. Anyone who comments it under your post gets a public reply."),
        t("features.workflow.point2", "On Facebook and Instagram they also get one private message with your link."),
        t("features.workflow.point3", "Everyone who engages is added to your contact list, which you can export to CSV or Google Sheets."),
      ],
    },
    {
      key: "analytics",
      icon: BarChart3,
      variant: "sky",
      title: t("features.analytics.title", "Know what worked, for you and your competitors"),
      points: [
        t("features.analytics.point1", "Performance for your Facebook, Instagram, Threads, YouTube and TikTok accounts."),
        t("features.analytics.point2", "Track competitor accounts on Facebook, Instagram and Threads."),
        t("features.analytics.point3", "Coming soon: manage Meta ads inside Postora."),
      ],
    },
  ];

  return (
    <section id="features" className="relative z-10 container mx-auto px-6 pt-24 pb-32 scroll-mt-20 md:pt-32">
      <Reveal className="max-w-2xl mx-auto text-center mb-12">
        <GradientHeading preset="sky-violet-pink">{t("features.heading", "Five tools in one subscription")}</GradientHeading>
        <p className="mt-4 text-muted-foreground text-base md:text-lg">
          {t("features.subheading", "From the first message a customer sends to the post that goes out on every platform.")}
        </p>
      </Reveal>

      <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-6">
        {features.map((feature, i) => (
          <Reveal key={feature.key} delay={i * 100}>
            <GradientRingCard variant={feature.variant}>
              <Icon3D icon={feature.icon} variant={feature.variant} size="md" />
              <h3 className="mt-5 text-xl font-bold tracking-tight">{feature.title}</h3>
              <ul className="mt-3 space-y-2">
                {feature.points.map((point) => (
                  <li key={point} className="flex items-start gap-2 text-sm md:text-base text-muted-foreground leading-relaxed">
                    <Check className="w-4 h-4 mt-1 text-emerald-500 flex-shrink-0" />
                    <span>{point}</span>
                  </li>
                ))}
              </ul>
              {feature.key === "agent" && (
                <p className="mt-4 text-sm text-foreground/80 leading-relaxed">
                  {t(
                    "features.agent.connectors",
                    "You control tone, reply length and language, and connect it to your store and data: Salla, Zid, Shopify, WooCommerce, MyFatoorah, Google Sheets and your database.",
                  )}
                </p>
              )}
            </GradientRingCard>
          </Reveal>
        ))}
      </div>

      <GradientDivider className="mt-20" />
    </section>
  );
}
