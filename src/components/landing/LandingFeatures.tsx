import { useRef } from "react";
import { useTranslation } from "react-i18next";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { useGSAP } from "@gsap/react";
import { Send, Bot, MessageSquare, Link2, BarChart3, Check } from "lucide-react";
import { Reveal, Icon3D, GradientHeading, GradientDivider, type GradientKey } from "@/components/fx";

gsap.registerPlugin(ScrollTrigger, useGSAP);

// Each card sticks a little lower than the one before it, so the stack shows a sliver of every
// earlier card. Keep in step with the scrub end below.
const STICK_TOP_REM = 6;
const STACK_STEP_PX = 18;

// Card tint per gradient key, for the large icon panel on the card.
const PANEL: Record<GradientKey, string> = {
  sky: "from-sky-500/15 to-cyan-400/10",
  emerald: "from-emerald-500/15 to-teal-400/10",
  violet: "from-violet-500/15 to-fuchsia-400/10",
  amber: "from-amber-500/15 to-orange-400/10",
  rose: "from-rose-500/15 to-pink-400/10",
  indigo: "from-indigo-500/15 to-blue-400/10",
  cyan: "from-cyan-500/15 to-sky-400/10",
};

interface Feature {
  key: "publish" | "agent" | "comments" | "workflow" | "analytics";
  icon: typeof Send;
  variant: GradientKey;
  title: string;
  points: [string, string, string];
}

export default function LandingFeatures() {
  const { t } = useTranslation("landing");
  const root = useRef<HTMLElement>(null);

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

  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add("(prefers-reduced-motion: no-preference)", () => {
        const cards = gsap.utils.toArray<HTMLElement>(".feat-card");
        cards.forEach((card, i) => {
          // Ticks land one after another as the card arrives.
          gsap.from(card.querySelectorAll(".feat-check"), {
            scale: 0,
            autoAlpha: 0,
            stagger: 0.12,
            duration: 0.35,
            ease: "back.out(2)",
            scrollTrigger: { trigger: card, start: "top 75%" },
          });

          const next = cards[i + 1];
          if (!next) return;
          // While the next card slides up over this one, this one shrinks back into the stack.
          gsap.to(card, {
            scale: 0.94,
            filter: "brightness(0.8)",
            ease: "none",
            scrollTrigger: {
              trigger: next,
              // Start once the next card is well into view, so a card is never dimmed while it is the
              // one being read.
              start: "top 60%",
              end: `top ${STICK_TOP_REM * 16 + (i + 1) * STACK_STEP_PX}px`,
              scrub: true,
            },
          });
        });
      });
      return () => mm.revert();
    },
    { scope: root },
  );

  return (
    <section ref={root} id="features" className="relative z-10 container mx-auto px-6 pt-24 pb-32 scroll-mt-20 md:pt-32">
      <Reveal className="max-w-2xl mx-auto text-center mb-12">
        <GradientHeading preset="sky-violet-pink">{t("features.heading", "Five tools in one subscription")}</GradientHeading>
        <p className="mt-4 text-muted-foreground text-base md:text-lg">
          {t("features.subheading", "From the first message a customer sends to the post that goes out on every platform.")}
        </p>
      </Reveal>

      <div className="mx-auto max-w-4xl space-y-8">
        {features.map((feature, i) => (
          <div
            key={feature.key}
            className="sticky"
            style={{ top: `calc(${STICK_TOP_REM}rem + ${i * STACK_STEP_PX}px)` }}
          >
            <article className="feat-card grid origin-top gap-6 rounded-3xl border border-border bg-card p-6 shadow-xl md:grid-cols-[1fr_200px] md:p-10">
              <div>
                <span className="text-sm font-semibold text-muted-foreground">{`0${i + 1} / 0${features.length}`}</span>
                <h3 className="mt-2 text-2xl font-bold tracking-tight md:text-3xl">{feature.title}</h3>
                <ul className="mt-4 space-y-3">
                  {feature.points.map((point) => (
                    <li key={point} className="flex items-start gap-3 text-sm leading-relaxed text-muted-foreground md:text-base">
                      <span className="feat-check mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-emerald-500/15">
                        <Check className="h-3.5 w-3.5 text-emerald-500" />
                      </span>
                      <span>{point}</span>
                    </li>
                  ))}
                </ul>
                {feature.key === "agent" && (
                  <p className="mt-4 text-sm leading-relaxed text-foreground/80">
                    {t(
                      "features.agent.connectors",
                      "You control tone, reply length and language, and connect it to your store and data: Salla, Zid, Shopify, WooCommerce, MyFatoorah, Google Sheets and your database.",
                    )}
                  </p>
                )}
              </div>
              <div className={`hidden items-center justify-center rounded-2xl bg-gradient-to-br md:flex ${PANEL[feature.variant]}`}>
                <div className="scale-150">
                  <Icon3D icon={feature.icon} variant={feature.variant} size="lg" />
                </div>
              </div>
            </article>
          </div>
        ))}
      </div>

      <GradientDivider className="mt-20" />
    </section>
  );
}
