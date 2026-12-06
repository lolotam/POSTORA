import { useTranslation } from "react-i18next";
import { Workflow, Code2, Bot, ShoppingCart, ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Reveal, Icon3D, GradientRingCard, GradientHeading, GradientDivider, type GradientKey } from "@/components/fx";

interface Tool {
  key: string;
  icon: typeof Workflow;
  variant: GradientKey;
  title: string;
  body: string;
}

export default function LandingDevelopers() {
  const { t } = useTranslation("landing");

  const tools: Tool[] = [
    { key: "n8n", icon: Workflow, variant: "emerald", title: "n8n", body: t("developers.n8n", "An official node for publishing, and a webhook for incoming messages and comments.") },
    { key: "api", icon: Code2, variant: "sky", title: "API", body: t("developers.api", "One request publishes to every platform.") },
    { key: "mcp", icon: Bot, variant: "violet", title: "MCP", body: t("developers.mcp", "Let Claude, ChatGPT or Cursor publish from your account.") },
    {
      key: "ecommerce",
      icon: ShoppingCart,
      variant: "amber",
      title: t("developers.ecommerceTitle", "WhatsApp for stores"),
      body: t("developers.ecommerce", "Order confirmation, shipping and abandoned-cart messages from Shopify and WooCommerce."),
    },
  ];

  return (
    <section className="relative z-10 container mx-auto px-6 pb-32">
      <Reveal className="text-center mb-12">
        <GradientHeading preset="emerald-cyan-sky">{t("developers.heading", "Run Postora from your own tools")}</GradientHeading>
      </Reveal>

      <div className="grid md:grid-cols-2 lg:grid-cols-4 gap-6">
        {tools.map((tool, i) => (
          <Reveal key={tool.key} delay={i * 100}>
            <GradientRingCard variant={tool.variant}>
              <Icon3D icon={tool.icon} variant={tool.variant} size="md" />
              <h3 className="mt-5 text-xl font-bold tracking-tight">{tool.title}</h3>
              <p className="mt-2 text-sm md:text-base text-muted-foreground leading-relaxed">{tool.body}</p>
            </GradientRingCard>
          </Reveal>
        ))}
      </div>

      <Reveal className="mt-10 text-center">
        <a href="https://postora.cloud/docs" target="_blank" rel="noopener noreferrer">
          <Button variant="outline" size="lg">
            {t("developers.cta", "Read the docs")}
            <ArrowRight className="w-4 h-4 ms-2 rtl:rotate-180" />
          </Button>
        </a>
      </Reveal>

      <GradientDivider className="mt-20" />
    </section>
  );
}
