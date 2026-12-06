import { useTranslation } from "react-i18next";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Reveal, GradientHeading } from "@/components/fx";

export default function LandingFAQ() {
  const { t } = useTranslation("landing");

  const faqItems = [
    {
      question: t("faq.q1", "Which platforms are supported?"),
      answer: t("faq.a1", "Publishing to Instagram, Facebook, TikTok, X, LinkedIn, YouTube, Pinterest, Threads and Bluesky. Agent replies on WhatsApp, Facebook, Instagram, Threads and YouTube comments."),
    },
    {
      question: t("faq.q2", "Does the agent reply in Arabic?"),
      answer: t("faq.a2", "Yes. It detects the customer's language and replies in Arabic or English, in the tone you set."),
    },
    {
      question: t("faq.q3", "Can the agent give a wrong answer?"),
      answer: t("faq.a3", "The agent answers only from your data. If it cannot find the answer, it says it will check with the team and hands the conversation to you. These two limits cannot be turned off."),
    },
    {
      question: t("faq.q4", "How do I connect WhatsApp?"),
      answer: t("faq.a4", "Three ways: Coexistence (keep the WhatsApp Business app on your phone), Cloud API (full automation and templates), or QR (link your current number by scanning a code)."),
    },
    {
      question: t("faq.q5", "Does comment-to-message work everywhere?"),
      answer: t("faq.a5", "The public reply works on Facebook, Instagram, Threads and YouTube. The private message works on Facebook and Instagram."),
    },
    {
      question: t("faq.q6", "How does the free plan work?"),
      answer: t("faq.a6", "Free forever: 3 accounts, 2 profiles and 30 posts a month. No card needed."),
    },
    {
      question: t("faq.q7", "Can I use my own AI key?"),
      answer: t("faq.a7", "Yes. Add an OpenAI, Anthropic, Google Gemini or OpenRouter key under Settings, Integrations & Connectors, and choose when your key is used and when Postora credits are used."),
    },
    {
      question: t("faq.q8", "Can I cancel anytime?"),
      answer: t("faq.a8", "Yes, from Settings. Your plan stays active until the end of the paid period."),
    },
    {
      question: t("faq.q9", "Is my data secure?"),
      answer: t("faq.a9", "Platforms connect through official OAuth, and we never store your passwords. You can enable two-factor authentication on your account."),
    },
  ];

  return (
    <section id="faq" className="relative z-10 container mx-auto px-6 pb-32 scroll-mt-20">
      <Reveal className="text-center mb-16">
        <GradientHeading preset="emerald-cyan-sky">{t("faq.heading", "Frequently Asked Questions")}</GradientHeading>
        <p className="mt-4 text-muted-foreground max-w-xl mx-auto">
          {t("faq.subheading", "Can't find your answer? Contact our support team.")}
        </p>
      </Reveal>

      <div className="max-w-3xl mx-auto">
        <Accordion type="single" collapsible className="space-y-4">
          {faqItems.map((item, index) => (
            <Reveal key={index} delay={index * 60}>
              <AccordionItem
                value={`item-${index}`}
                className="group relative border border-border/60 rounded-2xl px-6 bg-card shadow-sm transition-all duration-300 hover:-translate-y-0.5 hover:shadow-lg hover:border-cyan-400/40"
              >
                <AccordionTrigger className="text-start hover:no-underline py-5">
                  <span className="font-medium">{item.question}</span>
                </AccordionTrigger>
                <AccordionContent className="text-muted-foreground pb-5">
                  {item.answer}
                </AccordionContent>
              </AccordionItem>
            </Reveal>
          ))}
        </Accordion>
      </div>
    </section>
  );
}
