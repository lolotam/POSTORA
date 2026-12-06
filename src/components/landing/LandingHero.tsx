import { useRef } from "react";
import { Trans, useTranslation } from "react-i18next";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { useGSAP } from "@gsap/react";
import { ArrowRight, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PlatformIcon, getPlatformName } from "@/components/PlatformIcon";
import type { Platform } from "@/lib/types";
import { HAND_PHONE_HEIGHT, HAND_PHONE_SRC, HAND_PHONE_WIDTH, SCREEN_BOX } from "./phoneFrame";

gsap.registerPlugin(ScrollTrigger, useGSAP);

const SIGNUP_URL = "https://postora.cloud/auth?mode=signup";
const DOCS_URL = "https://postora.cloud/docs";


// The nine publishing platforms, then WhatsApp, where Postora answers customers rather than publishes.
const PLATFORMS: Platform[] = ["instagram", "facebook", "tiktok", "twitter", "linkedin", "youtube", "pinterest", "threads", "bluesky", "whatsapp"];
const MARQUEE = [...PLATFORMS, ...PLATFORMS, ...PLATFORMS];

const linkClass = "underline hover:text-neutral-900 transition-colors";

export default function LandingHero() {
  const { t } = useTranslation("landing");
  const root = useRef<HTMLElement>(null);
  const typedRef = useRef<HTMLSpanElement>(null);

  const titleLine2 = t("hero.titleLine2", "Postora answers, sells, and publishes.");
  const description = t(
    "hero.description",
    "An AI agent answers your customers' messages and comments in Arabic and English, and turns a comment into a private message with your link. From the same place, you publish and schedule to all your platforms.",
  );

  // Bubbles around the phone, placed as % of the phone card.
  const bubbles = [
    { key: "b1", text: t("story.phone.comment1", "How much?"), pos: "start-[-6%] top-[14%]", tone: "bg-sky-500", letter: "S" },
    { key: "b2", text: t("hero.bubbles.want", "I want one!"), pos: "end-[-8%] top-[24%]", tone: "bg-rose-500", letter: "R" },
    { key: "b3", text: t("story.phone.comment3", "In stock?"), pos: "start-[-10%] top-[46%]", tone: "bg-amber-500", letter: "A" },
    { key: "b4", text: t("story.phone.comment2", "Price please?"), pos: "end-[-10%] top-[58%]", tone: "bg-emerald-500", letter: "M" },
    { key: "b5", text: t("hero.bubbles.delivery", "Do you deliver to Salmiya?"), pos: "start-[-4%] top-[74%]", tone: "bg-violet-500", letter: "F" },
  ];

  const notifications: { platform: Platform; title: string; body: string }[] = [
    { platform: "instagram", title: "Instagram", body: t("hero.notify.instagram", "12 new comments on your post") },
    { platform: "whatsapp", title: "WhatsApp", body: t("hero.notify.whatsapp", "Noura: how much is a quarter kilo?") },
    { platform: "facebook", title: "Facebook", body: t("hero.notify.facebook", "4 new messages") },
    { platform: "tiktok", title: "TikTok", body: t("hero.notify.tiktok", "\"price?\" and 30 more comments") },
  ];

  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add("(prefers-reduced-motion: no-preference)", () => {
        // Typing: reveal the gradient line one character at a time. Array.from keeps emoji and
        // surrogate pairs whole; Arabic re-shapes as it grows, the way it does when typed for real.
        const chars = Array.from(titleLine2);
        const typed = typedRef.current;
        const typing = { count: 0 };
        if (typed) typed.textContent = "";

        const intro = gsap.timeline({ defaults: { ease: "power3.out" } });
        intro
          .from(".hero-badge, .hero-line1", { autoAlpha: 0, y: 24, stagger: 0.1, duration: 0.6 })
          .set(".hero-caret", { autoAlpha: 1 })
          .to(typing, {
            count: chars.length,
            duration: Math.min(2.2, chars.length * 0.05),
            ease: "none",
            onUpdate: () => {
              if (typed) typed.textContent = chars.slice(0, Math.round(typing.count)).join("");
            },
          })
          .to(".hero-caret", { autoAlpha: 0, duration: 0.2, repeat: 3, yoyo: true, ease: "steps(1)" })
          .to(".hero-caret", { autoAlpha: 0, duration: 0.2 })
          .from(".hero-word", { autoAlpha: 0, y: 8, filter: "blur(6px)", stagger: 0.025, duration: 0.45 }, "<-0.6")
          .from(".hero-rest", { autoAlpha: 0, y: 16, stagger: 0.08, duration: 0.5 }, "-=0.3")
          .from(".hero-phone", { autoAlpha: 0, y: 40, scale: 0.96, duration: 0.9 }, 0.1)
          .from(".hero-notify", { autoAlpha: 0, y: -14, stagger: 0.18, duration: 0.5 }, 0.6)
          .from(".hero-bubble", { autoAlpha: 0, scale: 0.5, stagger: 0.12, duration: 0.6, ease: "back.out(1.8)" }, 0.8);

        // Gentle idle float; each bubble gets its own amplitude and pace so they never move in step.
        const floats = gsap.utils.toArray<HTMLElement>(".hero-bubble").map((el, i) =>
          gsap.to(el, {
            y: i % 2 === 0 ? -10 : 10,
            duration: 2.4 + i * 0.35,
            ease: "sine.inOut",
            repeat: -1,
            yoyo: true,
            delay: 1.6 + i * 0.1,
          }),
        );

        // Pause the float while the hero is off screen, so it does not keep a frame loop running.
        ScrollTrigger.create({
          trigger: root.current,
          start: "top bottom",
          end: "bottom top",
          onToggle: (self) => floats.forEach((tween) => (self.isActive ? tween.resume() : tween.pause())),
        });
      });
      return () => mm.revert();
    },
    // Re-run when the language switches so the typing restarts with the new line.
    { scope: root, dependencies: [titleLine2, description], revertOnUpdate: true },
  );

  return (
    <section
      ref={root}
      className="relative z-10 overflow-hidden bg-[#FBF6EE] text-neutral-900 [--foreground:220_5%_12%]"
    >
      {/* The hero is always light; it pins the light-theme foreground token for children that read it. */}
      <img
        src="/landing/hero-bg.webp"
        alt=""
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-70"
        width={1920}
        height={1080}
      />

      <div className="relative container mx-auto grid items-center gap-12 px-6 pt-16 pb-10 lg:grid-cols-2 lg:pt-24">
        <div className="hero-copy text-center lg:text-start">
          <div className="hero-badge inline-flex items-center gap-2 rounded-full border border-violet-200 bg-white/70 px-4 py-2">
            <Sparkles className="h-4 w-4 text-violet-600" />
            <span className="text-sm text-neutral-700">
              {t("hero.badge", "New: an AI agent for WhatsApp, Instagram and Facebook")}
            </span>
          </div>

          <h1 className="mt-6 text-4xl font-bold tracking-tight md:text-6xl">
            <span className="hero-line1 inline-block">{t("hero.titleLine1", "Your customers ask.")}</span>
            <br />
            <span className="sr-only">{titleLine2}</span>
            {/* Two copies in one grid cell: the invisible one holds the final size so nothing moves while
                the visible one is typed out. */}
            <span className="inline-grid text-start" aria-hidden="true">
              <span className="invisible [grid-area:1/1]">{titleLine2}</span>
              <span className="[grid-area:1/1]">
                <span ref={typedRef} className="bg-gradient-to-r from-violet-600 via-fuchsia-500 to-rose-500 bg-clip-text text-transparent">
                  {titleLine2}
                </span>
                <span className="hero-caret invisible ms-1 inline-block h-[0.85em] w-[3px] translate-y-[0.1em] rounded-full bg-fuchsia-500 opacity-0" />
              </span>
            </span>
          </h1>

          <p className="mx-auto mt-6 max-w-xl text-lg text-neutral-600 lg:mx-0">
            {description.split(" ").map((word, i) => (
              <span key={i} className="hero-word inline-block">
                {word}
                {"\u00a0"}
              </span>
            ))}
          </p>

          <div className="hero-rest mt-8 flex flex-col items-center gap-4 sm:flex-row sm:justify-center lg:justify-start">
            <a href={SIGNUP_URL}>
              <Button size="xl" className="group bg-gradient-to-r from-violet-600 to-fuchsia-500 text-white shadow-lg shadow-violet-500/25 hover:opacity-90">
                {t("hero.primaryCta", "Start Free")}
                <ArrowRight className="h-5 w-5 transition-transform group-hover:translate-x-1 rtl:rotate-180" />
              </Button>
            </a>
            <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
              <Button size="xl" variant="outline" className="border-neutral-300 bg-white/80 text-neutral-900 hover:bg-white hover:text-neutral-900">
                {t("hero.secondaryCta", "Read the docs")}
              </Button>
            </a>
          </div>

          <p className="hero-rest mt-4 text-sm text-neutral-600">{t("hero.noCard", "No credit card. The free plan is free forever.")}</p>

          <p className="hero-rest mt-6 max-w-xl text-xs text-neutral-500 lg:max-w-lg">
            <Trans
              t={t}
              i18nKey="hero.googleDisclosure"
              defaults="Postora integrates with Google APIs (YouTube Data API) to manage publishing on your channels, in full compliance with <policy>Google's privacy policies</policy> and <limited>Limited Use requirements</limited>."
              components={{
                policy: <a href="https://developers.google.com/terms/api-services-user-data-policy" target="_blank" rel="noopener noreferrer" className={linkClass} />,
                limited: <a href="https://postora.cloud/google-api-disclosure" className={linkClass} />,
              }}
            />
          </p>
          <p className="hero-rest mt-2 text-xs text-neutral-500">
            <Trans
              t={t}
              i18nKey="hero.terms"
              defaults="By signing up, you agree to our <terms>Terms</terms> and <privacy>Privacy Policy</privacy>."
              components={{
                terms: <a href="https://postora.cloud/terms" className={linkClass} />,
                privacy: <a href="https://postora.cloud/privacy" className={linkClass} />,
              }}
            />
          </p>
        </div>

        {/* Phone at 2 AM with notifications piling up and comments floating around it */}
        <div className="hero-phone relative mx-auto w-full max-w-[300px] sm:max-w-[360px]" dir="ltr">
          <div className="rounded-[2.5rem] bg-[#FCEFE1] shadow-2xl shadow-amber-900/10">
            <img
              src={HAND_PHONE_SRC}
              width={HAND_PHONE_WIDTH}
              height={HAND_PHONE_HEIGHT}
              alt=""
              aria-hidden="true"
              className="block h-auto w-full select-none rounded-[2.5rem]"
            />
          </div>

          <div
            className="absolute overflow-hidden rounded-[2.2rem] bg-gradient-to-b from-indigo-950 via-violet-900 to-fuchsia-900 text-white"
            style={SCREEN_BOX}
          >
            <div className="pt-8 text-center">
              <p className="text-[10px] opacity-70">{t("hero.lock.day", "Friday")}</p>
              <p className="text-4xl font-semibold tracking-tight">2:14</p>
            </div>
            <div className="mt-4 space-y-1.5 px-2">
              {notifications.map((n) => (
                <div key={n.title} className="hero-notify flex items-start gap-1.5 rounded-xl bg-white/15 p-1.5 backdrop-blur">
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-white">
                    <PlatformIcon platform={n.platform} size="xs" />
                  </span>
                  <span className="min-w-0 text-[9px] leading-tight">
                    <span className="block font-semibold">{n.title}</span>
                    <span className="block truncate opacity-85">{n.body}</span>
                  </span>
                </div>
              ))}
            </div>
          </div>

          {bubbles.map((b) => (
            <span
              key={b.key}
              className={`hero-bubble absolute ${b.pos} flex max-w-[60%] items-center gap-1.5 rounded-2xl rounded-bl-sm bg-white px-2.5 py-1.5 text-xs font-medium text-neutral-800 shadow-lg`}
              aria-hidden="true"
            >
              <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[9px] font-bold text-white ${b.tone}`}>{b.letter}</span>
              <span dir="auto" className="truncate">{b.text}</span>
            </span>
          ))}
        </div>
      </div>

      {/* Platform strip. Pinned to ltr so the scroll animation keeps its direction in Arabic. */}
      <div className="relative pb-10">
        <p className="mb-2 text-center text-sm font-medium text-neutral-800">
          {t("platforms.heading", "Publish to 9 platforms, and answer customers on WhatsApp")}
        </p>
        <div className="relative overflow-hidden py-4" dir="ltr">
          <div className="pointer-events-none absolute start-0 top-0 bottom-0 z-10 w-20 bg-gradient-to-r from-[#FBF6EE] to-transparent" />
          <div className="pointer-events-none absolute end-0 top-0 bottom-0 z-10 w-20 bg-gradient-to-l from-[#FBF6EE] to-transparent" />
          <div className="flex w-max animate-scroll-left gap-8">
            {MARQUEE.map((platform, index) => (
              <div key={`${platform}-${index}`} className="flex flex-shrink-0 flex-col items-center gap-2">
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-neutral-200 bg-white shadow-sm md:h-16 md:w-16">
                  <PlatformIcon platform={platform} size="lg" />
                </div>
                <span className="text-xs font-medium text-neutral-600">{getPlatformName(platform)}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
