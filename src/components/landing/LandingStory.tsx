import { useRef } from "react";
import { useTranslation } from "react-i18next";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { useGSAP } from "@gsap/react";
import { Heart, MessageCircle, Send, Link2, UserPlus } from "lucide-react";

gsap.registerPlugin(ScrollTrigger, useGSAP);

// Screen rectangle of the phone inside /landing/hand-phone.webp, as a share of the image.
// Measured on the generated image; change both together if the image is replaced.
const SCREEN_BOX = { left: "26.3%", top: "9.1%", width: "48.4%", height: "78.1%" };

// Desktop with motion allowed pins the phone and scrubs the story. Everything else gets the static
// layout: all three steps stacked and the post showing the keyword comment and its reply.
const ANIMATED_QUERY = "(min-width: 1024px) and (prefers-reduced-motion: no-preference)";

function Avatar({ letter, tone }: { letter: string; tone: string }) {
  return (
    <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[10px] font-bold text-white ${tone}`}>
      {letter}
    </span>
  );
}

export default function LandingStory() {
  const { t, i18n } = useTranslation("landing");
  const container = useRef<HTMLElement>(null);

  const brand = t("story.phone.brand", "Nakheel Roastery");
  const steps = [
    { title: t("story.step1.title", "120 comments asking \"how much?\""), body: t("story.step1.body", "And who is going to answer all of them?") },
    { title: t("story.step2.title", "One keyword. Postora does the rest."), body: t("story.step2.body", "Anyone who comments \"price\" gets a public reply under your post.") },
    { title: t("story.step3.title", "And a private message with your link"), body: t("story.step3.body", "On Instagram and Facebook the customer gets your order link in their DMs, and lands in your contact list.") },
  ];

  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add(ANIMATED_QUERY, () => {
        gsap.set(".story-step:not(:first-child)", { autoAlpha: 0, y: 24 });
        gsap.set(".story-comment, .story-reply, .story-chip", { autoAlpha: 0, y: 16 });
        gsap.set(".story-dm", { autoAlpha: 0, yPercent: 8 });

        const tl = gsap.timeline({
          defaults: { ease: "power2.out" },
          scrollTrigger: {
            trigger: ".story-stage",
            start: "top top",
            end: "+=220%",
            pin: true,
            // The route transition wrapper keeps a transform on an ancestor, which turns position:fixed
            // into position:relative. Pinning with a transform works inside it.
            pinType: "transform",
            scrub: 0.6,
          },
        });

        tl.to(".story-comment.is-crowd", { autoAlpha: 1, y: 0, stagger: 0.25, duration: 0.6 })
          .to(".story-chip-count", { autoAlpha: 1, y: 0, duration: 0.5 }, "<0.2")
          .addLabel("step2", "+=0.4")
          .to(".story-step:nth-child(1)", { autoAlpha: 0, y: -24, duration: 0.4 }, "step2")
          .to(".story-step:nth-child(2)", { autoAlpha: 1, y: 0, duration: 0.4 }, "step2+=0.2")
          .to(".story-chip-count", { autoAlpha: 0, duration: 0.3 }, "step2")
          .to(".story-comment.is-customer", { autoAlpha: 1, y: 0, duration: 0.5 }, "step2+=0.2")
          .to(".story-reply", { autoAlpha: 1, y: 0, duration: 0.5 }, "+=0.2")
          .addLabel("step3", "+=0.5")
          .to(".story-step:nth-child(2)", { autoAlpha: 0, y: -24, duration: 0.4 }, "step3")
          .to(".story-step:nth-child(3)", { autoAlpha: 1, y: 0, duration: 0.4 }, "step3+=0.2")
          .to(".story-post", { autoAlpha: 0, yPercent: -6, duration: 0.5 }, "step3")
          .to(".story-dm", { autoAlpha: 1, yPercent: 0, duration: 0.5 }, "step3+=0.2")
          .to(".story-chip-contact", { autoAlpha: 1, y: 0, duration: 0.5 }, "+=0.1")
          .to({}, { duration: 0.6 });
      });
      return () => mm.revert();
    },
    { scope: container },
  );

  return (
    <section ref={container} id="story" className="relative z-10">
      <div className="story-stage relative overflow-hidden bg-[#FBF6EE] text-neutral-900 lg:h-screen">
        <img
          src="/landing/hero-bg.webp"
          alt=""
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-60"
          decoding="async"
        />

        <div className="relative container mx-auto grid items-center gap-10 px-6 py-16 lg:h-full lg:grid-cols-2 lg:py-0">
          {/* Story text: stacked on small screens, cross-faded in place on desktop */}
          <div className="relative space-y-8 motion-safe:lg:h-56 motion-safe:lg:space-y-0">
            {steps.map((step, i) => (
              <div key={step.title} className="story-step motion-safe:lg:absolute motion-safe:lg:inset-0">
                <span className="text-sm font-semibold text-violet-700">{`0${i + 1}`}</span>
                <h2 className="mt-2 text-3xl font-bold tracking-tight md:text-5xl">{step.title}</h2>
                <p className="mt-4 max-w-md text-lg text-neutral-600">{step.body}</p>
              </div>
            ))}
          </div>

          {/* Phone */}
          <div className="relative mx-auto w-full max-w-[420px] rounded-[2.5rem] bg-[#FCEFE1] shadow-2xl shadow-amber-900/10" dir="ltr">
            {/* The card colour matches the photo's own backdrop (#FCEFE1), so the photo reads as part of the card. */}
            <img src="/landing/hand-phone.webp" alt="" aria-hidden="true" className="block w-full select-none rounded-[2.5rem]" decoding="async" />

            <div
              className="absolute overflow-hidden rounded-[2.2rem] bg-white"
              style={SCREEN_BOX}
              dir={i18n.dir()}
            >
              {/* Instagram-style post */}
              <div className="story-post absolute inset-0 flex flex-col text-[11px] leading-snug">
                <div className="flex items-center gap-2 px-3 pt-5 pb-2">
                  <span className="h-7 w-7 rounded-full bg-gradient-to-tr from-amber-500 via-rose-500 to-violet-600 p-[2px]">
                    <span className="block h-full w-full rounded-full bg-amber-100" />
                  </span>
                  <span className="font-semibold">{brand}</span>
                </div>
                <img src="/landing/coffee-post.webp" alt="" aria-hidden="true" className="aspect-[4/3] w-full object-cover" decoding="async" />
                <div className="flex items-center gap-3 px-3 py-2 text-neutral-800">
                  <Heart className="h-4 w-4" />
                  <MessageCircle className="h-4 w-4" />
                  <Send className="h-4 w-4" />
                </div>
                <p className="px-3 text-neutral-700">
                  <span className="font-semibold">{brand}</span> {t("story.phone.caption", "New Ethiopian roast is here ☕️")}
                </p>
                <div className="mt-2 space-y-1.5 px-3">
                  <p className="story-comment is-crowd flex items-center gap-1.5"><Avatar letter="S" tone="bg-sky-500" />{t("story.phone.comment1", "How much?")}</p>
                  <p className="story-comment is-crowd flex items-center gap-1.5"><Avatar letter="M" tone="bg-emerald-500" />{t("story.phone.comment2", "Price please?")}</p>
                  <p className="story-comment is-crowd flex items-center gap-1.5"><Avatar letter="A" tone="bg-amber-500" />{t("story.phone.comment3", "In stock?")}</p>
                  <p className="story-comment is-customer flex items-center gap-1.5 rounded-lg bg-violet-50 px-1.5 py-1 font-semibold text-violet-900">
                    <img src="/landing/customer-avatar.webp" alt="" aria-hidden="true" className="h-6 w-6 rounded-full object-cover" decoding="async" />
                    {t("story.phone.keyword", "price")}
                  </p>
                  <p className="story-reply ms-7 text-neutral-600">
                    <span className="font-semibold text-neutral-800">{brand}</span> {t("story.phone.reply", "Sent you the details in DM ✉️")}
                  </p>
                </div>
              </div>

              {/* Direct message */}
              <div className="story-dm invisible absolute inset-0 flex flex-col bg-white opacity-0 text-[11px] leading-snug">
                <div className="flex items-center gap-2 border-b border-neutral-100 px-3 pt-5 pb-2">
                  <span className="h-7 w-7 rounded-full bg-amber-100" />
                  <span className="font-semibold">{brand}</span>
                </div>
                <div className="flex-1 space-y-2 p-3">
                  <div className="w-fit max-w-[85%] rounded-2xl bg-violet-600 px-3 py-2 text-white">
                    {t("story.phone.dm", "Hi! Here is the order link with all our prices 👇")}
                    <span className="mt-2 flex items-center gap-1.5 rounded-xl bg-white/15 px-2 py-1.5 font-semibold">
                      <Link2 className="h-3.5 w-3.5" />
                      {t("story.phone.link", "Order link")}
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* Floating chips around the phone */}
            <span className="story-chip story-chip-count absolute -start-4 top-[18%] rounded-full bg-white px-3 py-1.5 text-sm font-semibold shadow-lg">
              💬 {t("story.chips.comments", "120 comments")}
            </span>
            <span className="story-chip story-chip-contact absolute -end-4 bottom-[20%] flex items-center gap-1.5 rounded-full bg-white px-3 py-1.5 text-sm font-semibold shadow-lg">
              <UserPlus className="h-4 w-4 text-emerald-600" />
              {t("story.chips.contact", "+1 new contact")}
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
