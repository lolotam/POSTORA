import { useRef } from "react";
import { useTranslation } from "react-i18next";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { useGSAP } from "@gsap/react";
import { Workflow, Code2, Bot, ShoppingCart, ArrowRight, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Reveal, Icon3D, GradientHeading, GradientDivider, type GradientKey } from "@/components/fx";

gsap.registerPlugin(ScrollTrigger, useGSAP);

interface Tool {
  key: string;
  icon: typeof Workflow;
  variant: GradientKey;
  title: string;
  body: string;
  /** Card position on the desktop board, as Tailwind classes. */
  place: string;
  /** Header illustration (generated with Higgsfield), served from public/landing. */
  image: string;
}

// Curves from the central Postora node (50,50) to each card's inner edge, in a 100x100 box
// stretched over the board. Order matches the tools array.
const PATHS = [
  "M50 50 C 40 50, 38 22, 30 22",
  "M50 50 C 60 50, 62 22, 70 22",
  "M50 50 C 40 50, 38 78, 30 78",
  "M50 50 C 60 50, 62 78, 70 78",
];

export default function LandingDevelopers() {
  const { t, i18n } = useTranslation("landing");
  const root = useRef<HTMLElement>(null);

  const tools: Tool[] = [
    { key: "n8n", icon: Workflow, variant: "emerald", title: "n8n", body: t("developers.n8n", "An official node for publishing, and a webhook for incoming messages and comments."), place: "left-0 top-0", image: "/landing/dev-n8n.webp" },
    { key: "api", icon: Code2, variant: "sky", title: "API", body: t("developers.api", "One request publishes to every platform."), place: "right-0 top-0", image: "/landing/dev-api.webp" },
    { key: "mcp", icon: Bot, variant: "violet", title: "MCP", body: t("developers.mcp", "Let Claude, ChatGPT or Cursor publish from your account."), place: "left-0 bottom-0", image: "/landing/dev-mcp.webp" },
    {
      key: "ecommerce",
      icon: ShoppingCart,
      variant: "amber",
      title: t("developers.ecommerceTitle", "WhatsApp for stores"),
      body: t("developers.ecommerce", "Order confirmation, shipping and abandoned-cart messages from Shopify and WooCommerce."),
      place: "right-0 bottom-0",
      image: "/landing/dev-store.webp",
    },
  ];

  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add("(min-width: 768px) and (prefers-reduced-motion: no-preference)", () => {
        gsap.set(".dev-line", { strokeDashoffset: 1 });
        gsap.set(".dev-flow", { autoAlpha: 0 });
        gsap.set(".dev-card", { autoAlpha: 0, y: 24 });

        gsap.timeline({
          scrollTrigger: { trigger: ".dev-board", start: "top 75%", end: "center 55%", scrub: 0.6 },
        })
          .from(".dev-hub", { scale: 0.6, autoAlpha: 0, duration: 0.4, ease: "back.out(1.6)" })
          .to(".dev-line", { strokeDashoffset: 0, duration: 0.8, stagger: 0.15, ease: "none" })
          .to(".dev-card", { autoAlpha: 1, y: 0, duration: 0.4, stagger: 0.15 }, "<0.3")
          .to(".dev-flow", { autoAlpha: 1, duration: 0.3 });
      });
      mm.add("(max-width: 767px) and (prefers-reduced-motion: no-preference)", () => {
        // Phones: the wire runs down the side, growing with the scroll, and each card lights its dot.
        gsap.from(".dev-rail", {
          scaleY: 0,
          transformOrigin: "top",
          ease: "none",
          scrollTrigger: { trigger: ".dev-board", start: "top 70%", end: "bottom 60%", scrub: 0.6 },
        });
        gsap.utils.toArray<HTMLElement>(".dev-card").forEach((card) => {
          gsap.timeline({ scrollTrigger: { trigger: card, start: "top 75%" } })
            .from(card.querySelector(".dev-dot"), { scale: 0, duration: 0.3, ease: "back.out(2)" })
            .from(card, { autoAlpha: 0, x: 24, duration: 0.5 }, "<");
        });
      });
      return () => mm.revert();
    },
    { scope: root },
  );

  return (
    <section ref={root} className="relative z-10 container mx-auto px-6 pb-32">
      <Reveal className="mb-12 text-center">
        <GradientHeading preset="emerald-cyan-sky">{t("developers.heading", "Run Postora from your own tools")}</GradientHeading>
      </Reveal>

      {/* Tablet and desktop: a board with Postora in the middle wired to each tool.
          Phones: Postora on top, then the tools down a wire on the side. */}
      <div className="dev-board relative mx-auto max-w-5xl md:h-[780px] lg:h-[720px]" dir="ltr">
        <svg
          className="pointer-events-none absolute inset-0 hidden h-full w-full md:block"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id="dev-line-gradient" x1="0" x2="1">
              <stop offset="0%" stopColor="#8b5cf6" />
              <stop offset="100%" stopColor="#d946ef" />
            </linearGradient>
          </defs>
          {PATHS.map((d) => (
            <g key={d}>
              <path
                className="dev-line"
                d={d}
                pathLength={1}
                fill="none"
                stroke="url(#dev-line-gradient)"
                strokeWidth={2}
                strokeDasharray="1"
                vectorEffect="non-scaling-stroke"
              />
              {/* Packets travelling along the wire */}
              <path
                className="dev-flow animate-[dev-flow_2.4s_linear_infinite] motion-reduce:hidden"
                d={d}
                pathLength={1}
                fill="none"
                stroke="#f0abfc"
                strokeWidth={4}
                strokeLinecap="round"
                strokeDasharray="0.04 0.21"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          ))}
        </svg>
        <style>{"@keyframes dev-flow { to { stroke-dashoffset: -0.25; } }"}</style>

        {/* Outer box centres with a CSS transform; GSAP scales the inner one, so they never fight. */}
        <div className="absolute left-1/2 top-1/2 hidden -translate-x-1/2 -translate-y-1/2 md:block">
          <div className="dev-hub flex h-24 w-24 items-center justify-center rounded-3xl bg-gradient-to-br from-violet-600 to-fuchsia-500 text-white shadow-2xl shadow-violet-500/30">
            <Send className="h-10 w-10" />
          </div>
        </div>

        {/* Phone hub and wire */}
        <div className="mb-6 flex justify-start md:hidden">
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-violet-600 to-fuchsia-500 text-white shadow-xl shadow-violet-500/30">
            <Send className="h-6 w-6" />
          </div>
        </div>
        <span className="dev-rail absolute left-7 top-14 bottom-0 w-0.5 rounded-full bg-gradient-to-b from-violet-600 to-fuchsia-400 md:hidden" aria-hidden="true" />

        {/* The board stays ltr so the wire and dots line up; each card follows the page language.
            md:static matters: from md up the cards are positioned against the board, not this wrapper,
            which has no height of its own once its children are absolute. */}
        <div className="relative grid gap-6 pl-14 md:static md:block md:pl-0">
          {tools.map((tool) => (
            <div
              key={tool.key}
              dir={i18n.dir()}
              className={`dev-card relative overflow-visible rounded-2xl border border-border bg-card shadow-lg md:absolute md:w-[31%] ${tool.place}`}
            >
              <span className="dev-dot absolute -left-[2.15rem] top-8 h-3.5 w-3.5 rounded-full border-2 border-background bg-fuchsia-500 md:hidden" aria-hidden="true" />
              <img
                src={tool.image}
                alt=""
                aria-hidden="true"
                className="aspect-video w-full rounded-t-2xl object-cover"
                loading="lazy"
                decoding="async"
              />
              <div className="p-5 lg:p-6">
                <div className="flex items-center gap-3">
                  <Icon3D icon={tool.icon} variant={tool.variant} size="sm" />
                  <h3 className="text-xl font-bold tracking-tight">{tool.title}</h3>
                </div>
                <p className="mt-3 text-sm leading-relaxed text-muted-foreground lg:text-base">{tool.body}</p>
              </div>
            </div>
          ))}
        </div>
      </div>

      <Reveal className="mt-10 text-center">
        <a href="https://postora.cloud/docs" target="_blank" rel="noopener noreferrer">
          <Button variant="outline" size="lg">
            {t("developers.cta", "Read the docs")}
            <ArrowRight className="ms-2 h-4 w-4 rtl:rotate-180" />
          </Button>
        </a>
      </Reveal>

      <GradientDivider className="mt-20" />
    </section>
  );
}
