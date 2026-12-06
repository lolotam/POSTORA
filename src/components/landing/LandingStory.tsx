import { useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { useGSAP } from "@gsap/react";
import { Heart, MessageCircle, Send, Link2, UserPlus, Sparkles, Download, Bot } from "lucide-react";
import { PlatformIcon } from "@/components/PlatformIcon";
import type { Platform } from "@/lib/types";
import { HAND_PHONE_HEIGHT, HAND_PHONE_SRC, HAND_PHONE_WIDTH, SCREEN_BOX } from "./phoneFrame";

gsap.registerPlugin(ScrollTrigger, useGSAP);


// Desktop with motion allowed gets the pinned, scrubbed stage. It matches the Tailwind
// `motion-safe:lg:` variants that switch between the stage and the stacked list below.
const ANIMATED_QUERY = "(min-width: 1024px) and (prefers-reduced-motion: no-preference)";

const PUBLISH_PLATFORMS: Platform[] = ["instagram", "facebook", "tiktok", "twitter", "linkedin", "youtube", "pinterest", "threads", "bluesky"];

// Positions of the platform chips that fly out of the phone in the publish step, as % of the phone card.
const ORBIT: { x: string; y: string }[] = [
  { x: "4%", y: "10%" }, { x: "-6%", y: "32%" }, { x: "-6%", y: "56%" }, { x: "6%", y: "80%" },
  { x: "94%", y: "6%" }, { x: "104%", y: "26%" }, { x: "106%", y: "48%" }, { x: "102%", y: "70%" }, { x: "92%", y: "90%" },
];

// Bar heights of the illustrative analytics chart (share of the chart height).
const BARS = [38, 52, 44, 66, 58, 80, 92];

const SCREENS = [".story-post", ".story-dm", ".story-wa", ".story-crm", ".story-pub", ".story-ana"] as const;

type ScreenId = "post" | "postReply" | "dm" | "wa" | "crm" | "pub" | "ana";

interface StoryCopy {
  t: TFunction<"landing">;
  brand: string;
  steps: { title: string; body: string; screen: ScreenId }[];
  contacts: { name: string; platform: Platform; source: string; isNew: boolean }[];
}

function buildCopy(t: TFunction<"landing">): StoryCopy {
  return {
    t,
    brand: t("story.phone.brand", "Nakheel Roastery"),
    steps: [
      { screen: "post", title: t("story.step1.title", "120 comments asking \"how much?\""), body: t("story.step1.body", "And who is going to answer all of them?") },
      { screen: "postReply", title: t("story.step2.title", "One keyword. Postora does the rest."), body: t("story.step2.body", "Anyone who comments \"price\" gets a public reply under your post.") },
      { screen: "dm", title: t("story.step3.title", "And a private message with your link"), body: t("story.step3.body", "On Instagram and Facebook the customer gets your order link in their DMs, and lands in your contact list.") },
      { screen: "wa", title: t("story.step4.title", "2 AM? The agent answers."), body: t("story.step4.body", "It replies in Arabic from your store's own data, and hands the chat to your team when a customer needs a person.") },
      { screen: "crm", title: t("story.step5.title", "Every customer in one list"), body: t("story.step5.body", "Anyone who comments or messages you on any platform is saved automatically. Export them to CSV or Google Sheets.") },
      { screen: "pub", title: t("story.step6.title", "Write once, publish to 9 platforms"), body: t("story.step6.body", "One post, an AI caption, and it goes out to all your platforms now or on schedule.") },
      { screen: "ana", title: t("story.step7.title", "And see what worked"), body: t("story.step7.body", "Your accounts' performance, and competitor tracking on Facebook, Instagram and Threads.") },
    ],
    contacts: [
      { name: t("story.crm.row1", "Noura"), platform: "instagram", source: t("story.crm.sourceComment", "Comment"), isNew: true },
      { name: t("story.crm.row2", "Fahad"), platform: "whatsapp", source: t("story.crm.sourceMessage", "Message"), isNew: false },
      { name: t("story.crm.row3", "Maryam"), platform: "facebook", source: t("story.crm.sourceComment", "Comment"), isNew: false },
      { name: t("story.crm.row4", "Abdullah"), platform: "youtube", source: t("story.crm.sourceComment", "Comment"), isNew: false },
      { name: t("story.crm.row5", "Sara"), platform: "threads", source: t("story.crm.sourceMessage", "Message"), isNew: false },
    ],
  };
}

function Avatar({ letter, tone }: { letter: string; tone: string }) {
  return (
    <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[10px] font-bold text-white ${tone}`}>
      {letter}
    </span>
  );
}

function ScreenHeader({ title, tone = "bg-amber-100" }: { title: string; tone?: string }) {
  return (
    <div className="flex items-center gap-2 border-b border-neutral-100 px-3 pt-5 pb-2">
      <span className={`h-7 w-7 rounded-full ${tone}`} />
      <span className="font-semibold">{title}</span>
    </div>
  );
}

// The screens' inner markup. The story-* classes on children are animation hooks for the pinned
// stage only: its GSAP scope never reaches the copies rendered in the stacked list.

function PostScreen({ copy, withKeyword }: { copy: StoryCopy; withKeyword: boolean }) {
  const { t, brand } = copy;
  return (
    <>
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
        {withKeyword && (
          <>
            <p className="story-comment is-customer flex items-center gap-1.5 rounded-lg bg-violet-50 px-1.5 py-1 font-semibold text-violet-900">
              <img src="/landing/customer-avatar.webp" alt="" aria-hidden="true" className="h-6 w-6 rounded-full object-cover" decoding="async" />
              {t("story.phone.keyword", "price")}
            </p>
            <p className="story-reply ms-7 text-neutral-600">
              <span className="font-semibold text-neutral-800">{brand}</span> {t("story.phone.reply", "Sent you the details in DM ✉️")}
            </p>
          </>
        )}
      </div>
    </>
  );
}

function DmScreen({ copy }: { copy: StoryCopy }) {
  const { t, brand } = copy;
  return (
    <>
      <ScreenHeader title={brand} />
      <div className="flex-1 space-y-2 p-3">
        <div className="w-fit max-w-[85%] rounded-2xl bg-violet-600 px-3 py-2 text-white">
          {t("story.phone.dm", "Hi! Here is the order link with all our prices 👇")}
          <span className="mt-2 flex items-center gap-1.5 rounded-xl bg-white/15 px-2 py-1.5 font-semibold">
            <Link2 className="h-3.5 w-3.5" />
            {t("story.phone.link", "Order link")}
          </span>
        </div>
      </div>
    </>
  );
}

function WaScreen({ copy }: { copy: StoryCopy }) {
  const { t } = copy;
  return (
    <>
      <div className="flex items-center gap-2 bg-emerald-700 px-3 pt-5 pb-2 text-white">
        <img src="/landing/customer-avatar.webp" alt="" aria-hidden="true" className="h-7 w-7 rounded-full object-cover" decoding="async" />
        <div>
          <p className="font-semibold">{t("story.crm.row1", "Noura")}</p>
          <p className="text-[9px] opacity-80">{t("story.wa.time", "2:14 AM")}</p>
        </div>
      </div>
      <div className="flex-1 space-y-2 bg-[#F4EFE6] p-3">
        <p className="story-wa-msg w-fit max-w-[85%] rounded-2xl bg-white px-3 py-2 shadow-sm">
          {t("story.wa.question", "Do you have Ethiopian coffee? How much is a quarter kilo?")}
        </p>
        <div className="story-wa-msg ms-auto w-fit max-w-[85%] rounded-2xl bg-emerald-100 px-3 py-2 shadow-sm">
          <span className="mb-1 flex items-center gap-1 text-[9px] font-semibold text-emerald-800">
            <Bot className="h-3 w-3" />
            {t("story.wa.agentLabel", "Postora agent")}
          </span>
          {t("story.wa.answer", "Hi! Yes, it's in stock ✅ A quarter kilo is 3.500 KWD. Shall I send you the order link?")}
        </div>
        <p className="story-wa-msg w-fit max-w-[85%] rounded-2xl bg-white px-3 py-2 shadow-sm">
          {t("story.wa.followUp", "Yes please 🙏")}
        </p>
      </div>
    </>
  );
}

function CrmScreen({ copy }: { copy: StoryCopy }) {
  const { t, contacts } = copy;
  return (
    <>
      <ScreenHeader title={t("story.crm.title", "Audience & Contacts")} tone="bg-violet-100" />
      <div className="flex-1 space-y-1.5 p-3">
        {contacts.map((c) => (
          <div
            key={c.platform}
            className={`story-crm-row flex items-center gap-2 rounded-lg px-2 py-1.5 ${c.isNew ? "bg-emerald-50 ring-1 ring-emerald-300" : "bg-neutral-50"}`}
          >
            <PlatformIcon platform={c.platform} size="sm" />
            <span className="flex-1 font-semibold">{c.name}</span>
            <span className="text-[9px] text-neutral-500">{c.source}</span>
          </div>
        ))}
        <span className="story-crm-row mt-2 flex w-fit items-center gap-1.5 rounded-lg bg-neutral-900 px-2.5 py-1.5 text-white">
          <Download className="h-3 w-3" />
          {t("story.crm.export", "Export CSV")}
        </span>
      </div>
    </>
  );
}

function PubScreen({ copy }: { copy: StoryCopy }) {
  const { t } = copy;
  return (
    <>
      <ScreenHeader title={t("story.pub.title", "Create post")} tone="bg-sky-100" />
      <div className="space-y-2 p-3">
        <div className="flex gap-2">
          <img src="/landing/coffee-post.webp" alt="" aria-hidden="true" className="h-14 w-14 rounded-lg object-cover" decoding="async" />
          <p className="flex-1 rounded-lg bg-neutral-50 p-2 text-neutral-700">
            <span className="mb-1 flex items-center gap-1 text-[9px] font-semibold text-violet-700">
              <Sparkles className="h-3 w-3" />
              {t("story.pub.aiLabel", "AI caption")}
            </span>
            {t("story.phone.caption", "New Ethiopian roast is here ☕️")}
          </p>
        </div>
        <div className="grid grid-cols-3 gap-1.5">
          {PUBLISH_PLATFORMS.map((p) => (
            <span key={p} className="story-pub-toggle flex items-center justify-center rounded-lg bg-neutral-50 py-2 ring-1 ring-violet-200">
              <PlatformIcon platform={p} size="md" />
            </span>
          ))}
        </div>
        <span className="flex w-full items-center justify-center rounded-lg bg-violet-600 py-2 font-semibold text-white">
          {t("story.pub.publish", "Publish now")}
        </span>
      </div>
    </>
  );
}

function AnaScreen({ copy }: { copy: StoryCopy }) {
  const { t } = copy;
  return (
    <>
      <ScreenHeader title={t("story.ana.title", "Analytics")} tone="bg-emerald-100" />
      <div className="space-y-3 p-3">
        <div className="grid grid-cols-2 gap-2">
          <div className="story-kpi rounded-lg bg-neutral-50 p-2">
            <p className="text-[9px] text-neutral-500">{t("story.ana.reach", "Reach")}</p>
            <p className="text-base font-bold">+38%</p>
          </div>
          <div className="story-kpi rounded-lg bg-neutral-50 p-2">
            <p className="text-[9px] text-neutral-500">{t("story.ana.replies", "Replies sent")}</p>
            <p className="text-base font-bold">1,240</p>
          </div>
        </div>
        <div className="flex h-28 items-end gap-1.5 rounded-lg bg-neutral-50 p-2" dir="ltr">
          {BARS.map((h, i) => (
            <span key={i} className="story-bar flex-1 rounded-t bg-gradient-to-t from-violet-600 to-fuchsia-400" style={{ height: `${h}%` }} />
          ))}
        </div>
        <p className="text-center text-[9px] text-neutral-400">{t("story.ana.illustrative", "Illustrative example")}</p>
      </div>
    </>
  );
}

function ScreenContent({ id, copy }: { id: ScreenId; copy: StoryCopy }) {
  switch (id) {
    case "post": return <PostScreen copy={copy} withKeyword={false} />;
    case "postReply": return <PostScreen copy={copy} withKeyword />;
    case "dm": return <DmScreen copy={copy} />;
    case "wa": return <WaScreen copy={copy} />;
    case "crm": return <CrmScreen copy={copy} />;
    case "pub": return <PubScreen copy={copy} />;
    case "ana": return <AnaScreen copy={copy} />;
  }
}

function StoryBackdrop() {
  return (
    <img
      src="/landing/hero-bg.webp"
      width={1920}
      height={1080}
      alt=""
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-60"
      decoding="async"
    />
  );
}

/** A plain drawn phone for the stacked list, so each step shows its own screen without the hand photo. */
function StaticPhone({ dir, children }: { dir: "ltr" | "rtl"; children: ReactNode }) {
  return (
    <div className="relative mx-auto aspect-[9/16] w-[240px] overflow-hidden rounded-[2.2rem] border-[7px] border-neutral-900 bg-white shadow-xl" dir={dir}>
      <div className="absolute inset-0 flex flex-col text-[11px] leading-snug">{children}</div>
    </div>
  );
}

const STAGE_SCREENS: { id: ScreenId; className: string }[] = [
  { id: "postReply", className: "story-post" },
  { id: "dm", className: "story-dm" },
  { id: "wa", className: "story-wa" },
  { id: "crm", className: "story-crm" },
  { id: "pub", className: "story-pub" },
  { id: "ana", className: "story-ana" },
];

export default function LandingStory() {
  const { t, i18n } = useTranslation("landing");
  const stage = useRef<HTMLDivElement>(null);
  const copy = buildCopy(t);
  const dir = i18n.dir();

  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add(ANIMATED_QUERY, () => {
        gsap.set(".story-step:not(:first-child)", { autoAlpha: 0, y: 24 });
        gsap.set(".story-comment, .story-reply, .story-chip, .story-orbit", { autoAlpha: 0, y: 16 });
        gsap.set(SCREENS.slice(1).join(","), { autoAlpha: 0, yPercent: 8 });
        gsap.set(".story-wa-msg, .story-crm-row, .story-pub-toggle, .story-kpi", { autoAlpha: 0, y: 10 });
        gsap.set(".story-bar", { scaleY: 0, transformOrigin: "bottom" });
        // Centred on their anchor with xPercent/yPercent: GSAP owns these elements' transforms.
        gsap.set(".story-orbit", { xPercent: -50, yPercent: -50, scale: 0.4, left: "50%", top: "50%" });

        const tl = gsap.timeline({
          defaults: { ease: "power2.out" },
          scrollTrigger: {
            trigger: stage.current,
            start: "top top",
            end: "+=600%",
            pin: true,
            // The route transition wrapper keeps a transform on an ancestor, which turns position:fixed
            // into position:relative. Pinning with a transform works inside it.
            pinType: "transform",
            scrub: 0.6,
          },
        });

        // Cross-fades the story text and the phone screen from one step to the next.
        const goTo = (step: number, fromScreen: string | null, toScreen: string | null) => {
          const label = `step${step}`;
          tl.addLabel(label, "+=0.5")
            .to(`.story-step:nth-child(${step - 1})`, { autoAlpha: 0, y: -24, duration: 0.4 }, label)
            .to(`.story-step:nth-child(${step})`, { autoAlpha: 1, y: 0, duration: 0.4 }, `${label}+=0.2`);
          if (fromScreen && toScreen) {
            tl.to(fromScreen, { autoAlpha: 0, yPercent: -6, duration: 0.5 }, label)
              .to(toScreen, { autoAlpha: 1, yPercent: 0, duration: 0.5 }, `${label}+=0.2`);
          }
        };

        // 1. Comments pile up
        tl.to(".story-comment.is-crowd", { autoAlpha: 1, y: 0, stagger: 0.25, duration: 0.6 })
          .to(".story-chip-count", { autoAlpha: 1, y: 0, duration: 0.5 }, "<0.2");

        // 2. Keyword comment and public reply
        goTo(2, null, null);
        tl.to(".story-chip-count", { autoAlpha: 0, duration: 0.3 }, "step2")
          .to(".story-comment.is-customer", { autoAlpha: 1, y: 0, duration: 0.5 }, "step2+=0.2")
          .to(".story-reply", { autoAlpha: 1, y: 0, duration: 0.5 }, "+=0.2");

        // 3. Private message with the link
        goTo(3, ".story-post", ".story-dm");
        tl.to(".story-chip-contact", { autoAlpha: 1, y: 0, duration: 0.5 }, "+=0.1");

        // 4. AI agent answers on WhatsApp
        goTo(4, ".story-dm", ".story-wa");
        tl.to(".story-chip-contact", { autoAlpha: 0, duration: 0.3 }, "step4")
          .to(".story-wa-msg", { autoAlpha: 1, y: 0, stagger: 0.45, duration: 0.4 }, "step4+=0.3");

        // 5. Contact list
        goTo(5, ".story-wa", ".story-crm");
        tl.to(".story-crm-row", { autoAlpha: 1, y: 0, stagger: 0.15, duration: 0.35 }, "step5+=0.3");

        // 6. Publish to nine platforms
        goTo(6, ".story-crm", ".story-pub");
        tl.to(".story-pub-toggle", { autoAlpha: 1, y: 0, stagger: 0.08, duration: 0.3 }, "step6+=0.3")
          .to(".story-orbit", {
            autoAlpha: 1,
            y: 0,
            scale: 1,
            left: (i: number) => ORBIT[i].x,
            top: (i: number) => ORBIT[i].y,
            stagger: 0.06,
            duration: 0.6,
            ease: "back.out(1.6)",
          }, "<0.2");

        // 7. Analytics
        goTo(7, ".story-pub", ".story-ana");
        tl.to(".story-orbit", { autoAlpha: 0, scale: 0.6, duration: 0.4, stagger: 0.03 }, "step7")
          .to(".story-kpi", { autoAlpha: 1, y: 0, stagger: 0.15, duration: 0.4 }, "step7+=0.3")
          .to(".story-bar", { scaleY: 1, stagger: 0.08, duration: 0.5 }, "<0.1")
          .to({}, { duration: 0.8 });
      });
      return () => mm.revert();
    },
    // Rebuild on a language change: the copy re-renders, and the timeline must start from the
    // hidden state again instead of leaving every step visible.
    { scope: stage, dependencies: [i18n.language], revertOnUpdate: true },
  );

  return (
    <section id="story" className="relative z-10 text-neutral-900 [--foreground:220_5%_12%]">
      {/* The section is always light, so it pins the light-theme foreground token for children (e.g. the
          TikTok and Threads icons) that read it; otherwise they turn white in dark mode and vanish. */}

      {/* Pinned, scrubbed stage: desktop with motion allowed */}
      <div ref={stage} className="relative hidden h-screen overflow-hidden bg-[#FBF6EE] motion-safe:lg:block">
        <StoryBackdrop />

        <div className="relative container mx-auto grid h-full grid-cols-2 items-center gap-10 px-6">
          <div className="relative h-56">
            {copy.steps.map((step, i) => (
              <div key={step.screen} className="story-step absolute inset-0">
                <span className="text-sm font-semibold text-violet-700">{`0${i + 1}`}</span>
                <h2 className="mt-2 text-5xl font-bold tracking-tight">{step.title}</h2>
                <p className="mt-4 max-w-md text-lg text-neutral-600">{step.body}</p>
              </div>
            ))}
          </div>

          <div className="relative mx-auto w-full max-w-[420px] rounded-[2.5rem] bg-[#FCEFE1] shadow-2xl shadow-amber-900/10" dir="ltr">
            {/* The card colour matches the photo's own backdrop (#FCEFE1), so the photo reads as part of the card. */}
            <img
              src={HAND_PHONE_SRC}
              width={HAND_PHONE_WIDTH}
              height={HAND_PHONE_HEIGHT}
              alt=""
              aria-hidden="true"
              className="block h-auto w-full select-none rounded-[2.5rem]"
              decoding="async"
            />

            <div className="absolute overflow-hidden rounded-[2.2rem] bg-white" style={SCREEN_BOX} dir={dir}>
              {STAGE_SCREENS.map((s, i) => (
                <div
                  key={s.id}
                  className={`${s.className} absolute inset-0 flex flex-col bg-white text-[11px] leading-snug ${i > 0 ? "invisible opacity-0" : ""}`}
                >
                  <ScreenContent id={s.id} copy={copy} />
                </div>
              ))}
            </div>

            {/* Floating chips around the phone */}
            <span className="story-chip story-chip-count absolute -start-4 top-[18%] rounded-full bg-white px-3 py-1.5 text-sm font-semibold shadow-lg">
              💬 {t("story.chips.comments", "120 comments")}
            </span>
            <span className="story-chip story-chip-contact absolute -end-4 bottom-[20%] flex items-center gap-1.5 rounded-full bg-white px-3 py-1.5 text-sm font-semibold shadow-lg">
              <UserPlus className="h-4 w-4 text-emerald-600" />
              {t("story.chips.contact", "+1 new contact")}
            </span>
            {PUBLISH_PLATFORMS.map((p, i) => (
              <span
                key={p}
                className="story-orbit invisible absolute flex h-11 w-11 items-center justify-center rounded-2xl bg-white opacity-0 shadow-lg"
                style={{ left: ORBIT[i].x, top: ORBIT[i].y }}
                aria-hidden="true"
              >
                <PlatformIcon platform={p} size="md" />
              </span>
            ))}
          </div>
        </div>
      </div>

      {/* Stacked list: phones, tablets and reduced motion. Every step shows its own screen. */}
      <div className="relative overflow-hidden bg-[#FBF6EE] motion-safe:lg:hidden">
        <StoryBackdrop />
        <ol className="relative container mx-auto space-y-16 px-6 py-16">
          {copy.steps.map((step, i) => (
            <li key={step.screen} className="grid items-center gap-8 md:grid-cols-2">
              <div>
                <span className="text-sm font-semibold text-violet-700">{`0${i + 1}`}</span>
                <h2 className="mt-2 text-3xl font-bold tracking-tight md:text-4xl">{step.title}</h2>
                <p className="mt-3 text-base text-neutral-600 md:text-lg">{step.body}</p>
              </div>
              <StaticPhone dir={dir}>
                <ScreenContent id={step.screen} copy={copy} />
              </StaticPhone>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
