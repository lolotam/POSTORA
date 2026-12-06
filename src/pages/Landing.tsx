import { Link } from "react-router-dom";
import { useState, useEffect, lazy, Suspense } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { PlatformIcon, getPlatformName } from "@/components/PlatformIcon";
import { Platform } from "@/lib/types";
import { CookieConsent } from "@/components/CookieConsent";
import { ThemeToggle } from "@/components/ThemeToggle";
import { LanguageToggle } from "@/components/LanguageToggle";
import { ArrowRight, Sparkles } from "lucide-react";

// Lazy-load below-fold sections
const LandingDashboardMockup = lazy(() => import("@/components/landing/LandingDashboardMockup"));
const LandingFeatures = lazy(() => import("@/components/landing/LandingFeatures"));
const LandingByoAi = lazy(() => import("@/components/landing/LandingByoAi"));
const LandingDevelopers = lazy(() => import("@/components/landing/LandingDevelopers"));
const LandingPricing = lazy(() => import("@/components/landing/LandingPricing"));
const LandingFAQ = lazy(() => import("@/components/landing/LandingFAQ"));
const LandingCTA = lazy(() => import("@/components/landing/LandingCTA"));

const SIGNUP_URL = "https://postora.cloud/auth?mode=signup";
const DOCS_URL = "https://postora.cloud/docs";

// Smooth scroll function
const scrollToSection = (e: React.MouseEvent<HTMLAnchorElement>, href: string) => {
  e.preventDefault();
  const element = document.querySelector(href);
  if (element) {
    element.scrollIntoView({ behavior: "smooth", block: "start" });
  }
};

// The nine publishing platforms. WhatsApp is listed last because Postora answers
// customers there rather than publishing to it.
const platforms: Platform[] = ["instagram", "facebook", "tiktok", "twitter", "linkedin", "youtube", "pinterest", "threads", "bluesky", "whatsapp"];

// Vibrant particle colors for hero background
const particleColors = [
  "bg-neutral-900 dark:bg-neutral-800", "bg-neutral-900 dark:bg-neutral-800", "bg-blue-500", "bg-cyan-500", "bg-emerald-500",
  "bg-yellow-500", "bg-orange-500", "bg-rose-500", "bg-neutral-900 dark:bg-neutral-800", "bg-teal-500",
];

// Floating particles for hero background — CSS-only
const FloatingParticles = () => {
  const particles = Array.from({ length: 40 }, (_, i) => ({
    id: i,
    size: Math.random() * 6 + 3,
    x: Math.random() * 100,
    y: Math.random() * 100,
    duration: Math.random() * 20 + 15,
    delay: Math.random() * 5,
    color: particleColors[i % particleColors.length],
  }));

  return (
    <div className="absolute inset-0 overflow-hidden pointer-events-none">
      {particles.map((particle) => (
        <div
          key={particle.id}
          className={`absolute rounded-full ${particle.color} animate-float`}
          style={{
            width: particle.size,
            height: particle.size,
            left: `${particle.x}%`,
            top: `${particle.y}%`,
            boxShadow: `0 0 ${particle.size * 2}px currentColor`,
            animationDuration: `${particle.duration}s`,
            animationDelay: `${particle.delay}s`,
          }}
        />
      ))}
    </div>
  );
};

// Duplicate for infinite scroll
const duplicatedPlatforms = [...platforms, ...platforms, ...platforms];

const linkClass = "underline hover:text-foreground transition-colors";

export default function Landing() {
  const { t } = useTranslation("landing");
  const [isScrolled, setIsScrolled] = useState(false);

  const navItems = [
    { label: t("nav.features", "Features"), href: "#features" },
    { label: t("nav.pricing", "Pricing"), href: "#pricing" },
    { label: t("nav.faq", "FAQ"), href: "#faq" },
  ];

  // Track scroll position for sticky header
  useEffect(() => {
    const handleScroll = () => {
      setIsScrolled(window.scrollY > 50);
    };
    window.addEventListener("scroll", handleScroll);
    return () => window.removeEventListener("scroll", handleScroll);
  }, []);

  return (
    <div className="min-h-screen bg-background relative overflow-hidden scroll-smooth">
      {/* Background Effects */}
      <div className="absolute inset-0 overflow-hidden pointer-events-none">
        <div className="absolute bottom-0 left-1/2 -translate-x-1/2 w-full h-1/2 bg-accent" />
        <FloatingParticles />
      </div>

      {/* Sticky Header */}
      <header
        className={`fixed top-0 start-0 end-0 z-50 border-b transition-all duration-300 ${isScrolled
          ? "border-border bg-background h-14"
          : "border-border/50 bg-background h-16"
          }`}
      >
        <div className="container mx-auto px-4 sm:px-6 h-full flex items-center justify-between gap-2 transition-all duration-300">
          <div className={`transition-transform duration-200 ${isScrolled ? "scale-90" : "scale-100"}`}>
            <Logo />
          </div>

          {/* Navigation Links */}
          <nav className="hidden md:flex items-center gap-6">
            {navItems.map((item) => (
              <a
                key={item.href}
                href={item.href}
                onClick={(e) => scrollToSection(e, item.href)}
                className="text-sm font-medium text-muted-foreground hover:text-foreground transition-colors"
              >
                {item.label}
              </a>
            ))}
            <a href={DOCS_URL} target="_blank" rel="noopener noreferrer" className="text-sm font-medium text-muted-foreground hover:text-foreground transition-colors">
              {t("nav.docs", "Docs")}
            </a>
            <a href="https://postora.cloud/privacy" className="text-sm font-medium text-muted-foreground hover:text-foreground transition-colors">
              {t("nav.privacy", "Privacy")}
            </a>
          </nav>

          <div className="flex items-center gap-1 sm:gap-3 shrink-0">
            <LanguageToggle />
            <ThemeToggle />
            <Link to="/auth">
              <Button variant="ghost" size={isScrolled ? "sm" : "default"}>{t("nav.signIn", "Sign In")}</Button>
            </Link>
            <a href={SIGNUP_URL}>
              <Button variant="gradient" size={isScrolled ? "sm" : "default"}>{t("nav.startFree", "Start Free")}</Button>
            </a>
          </div>
        </div>
      </header>

      {/* Spacer for fixed header */}
      <div className="h-16" />

      {/* Main Content */}
      <main>
        {/* Hero Section */}
        <section className="relative z-10 container mx-auto px-6 pt-20 pb-16 text-center">
          <div className="max-w-4xl mx-auto">
            <div
              className="inline-flex items-center gap-2 px-4 py-2 rounded-full border border-border bg-secondary/50 mb-8 animate-fade-in"
            >
              <Sparkles className="w-4 h-4 text-primary" />
              <span className="text-sm text-muted-foreground">
                {t("hero.badge", "New: an AI agent for WhatsApp, Instagram and Facebook")}
              </span>
            </div>

            <h1
              className="text-5xl md:text-7xl font-bold tracking-tight mb-6 animate-fade-in"
              style={{ animationDelay: "0.1s" }}
            >
              {t("hero.titleLine1", "Your customers ask.")}
              <br />
              <span className="gradient-text">{t("hero.titleLine2", "Postora answers, sells, and publishes.")}</span>
            </h1>

            <p
              className="text-xl text-muted-foreground max-w-2xl mx-auto mb-4 animate-fade-in"
              style={{ animationDelay: "0.2s" }}
            >
              {t(
                "hero.description",
                "An AI agent answers your customers' messages and comments in Arabic and English, and turns a comment into a private message with your link. From the same place, you publish and schedule to all your platforms.",
              )}
            </p>

            <p
              className="text-sm text-muted-foreground/70 max-w-2xl mx-auto mb-10 animate-fade-in"
              style={{ animationDelay: "0.25s" }}
            >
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

            <div
              className="flex flex-col sm:flex-row items-center justify-center gap-4 mb-4 animate-fade-in"
              style={{ animationDelay: "0.3s" }}
            >
              <a href={SIGNUP_URL}>
                <Button size="xl" variant="gradient" className="group">
                  {t("hero.primaryCta", "Start Free")}
                  <ArrowRight className="w-5 h-5 group-hover:translate-x-1 transition-transform rtl:rotate-180" />
                </Button>
              </a>
              <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
                <Button size="xl" variant="outline">
                  {t("hero.secondaryCta", "Read the docs")}
                </Button>
              </a>
            </div>

            <p
              className="text-sm text-muted-foreground mb-12 animate-fade-in"
              style={{ animationDelay: "0.32s" }}
            >
              {t("hero.noCard", "No credit card. The free plan is free forever.")}
            </p>

            <p
              className="text-xs text-muted-foreground animate-fade-in"
              style={{ animationDelay: "0.35s" }}
            >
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

            <p
              className="mt-10 text-sm font-medium text-foreground animate-fade-in"
              style={{ animationDelay: "0.38s" }}
            >
              {t("platforms.heading", "Publish to 9 platforms, and answer customers on WhatsApp")}
            </p>

            {/* Platform Icons Carousel - CSS Auto Scrolling. Pinned to ltr so the scroll animation keeps its direction in Arabic. */}
            <div
              className="relative overflow-hidden py-4 animate-fade-in"
              style={{ animationDelay: "0.4s" }}
              dir="ltr"
            >
              {/* Gradient masks for smooth edges */}
              <div className="absolute start-0 top-0 bottom-0 w-20 bg-gradient-to-r from-background to-transparent z-10 pointer-events-none" />
              <div className="absolute end-0 top-0 bottom-0 w-20 bg-gradient-to-l from-background to-transparent z-10 pointer-events-none" />

              <div className="flex gap-8 animate-scroll-left w-max">
                {duplicatedPlatforms.map((platform, index) => (
                  <div
                    key={`${platform}-${index}`}
                    className="flex flex-col items-center gap-3 flex-shrink-0 transition-transform duration-300 hover:scale-110 hover:-translate-y-1"
                  >
                    <div className="w-16 h-16 md:w-20 md:h-20 rounded-2xl bg-secondary/80 flex items-center justify-center border border-border/50 shadow-lg hover:shadow-xl hover:border-primary/30 transition-all duration-300">
                      <PlatformIcon platform={platform} size="xl" />
                    </div>
                    <span className="text-sm font-medium text-muted-foreground">
                      {getPlatformName(platform)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* Below-fold lazy-loaded sections */}
        <Suspense fallback={null}>
          <LandingDashboardMockup />
          <LandingFeatures />
          <LandingByoAi />
          <LandingDevelopers />
          <LandingPricing />
          <LandingFAQ />
          <LandingCTA />
        </Suspense>
      </main>

      {/* Footer */}
      <footer className="relative z-10 border-t border-border bg-card/50">
        <div className="container mx-auto px-6 py-8">
          <div className="flex flex-col md:flex-row items-center justify-between gap-6">
            <Logo size="sm" />
            <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-2">
              <a href={DOCS_URL} target="_blank" rel="noopener noreferrer" className="text-sm text-muted-foreground hover:text-foreground transition-colors">
                {t("footer.docs", "Documentation")}
              </a>
              <a href="https://postora.cloud/privacy" className="text-sm text-muted-foreground hover:text-foreground transition-colors">
                {t("footer.privacy", "Privacy Policy")}
              </a>
              <a href="https://postora.cloud/terms" className="text-sm text-muted-foreground hover:text-foreground transition-colors">
                {t("footer.terms", "Terms of Service")}
              </a>
              <a href="https://postora.cloud/cookies" className="text-sm text-muted-foreground hover:text-foreground transition-colors">
                {t("footer.cookies", "Cookie Policy")}
              </a>
              <a href="https://postora.cloud/google-api-disclosure" className="text-sm text-muted-foreground hover:text-foreground transition-colors">
                {t("footer.googleDisclosure", "Google API Disclosure")}
              </a>
            </div>
            <p className="text-sm text-muted-foreground">
              {t("footer.rights", "© 2026 Postora. A product developed and operated by WALEED PROLIFE LLC. All rights reserved.")}
            </p>
          </div>
        </div>
      </footer>

      {/* Cookie Consent Banner */}
      <CookieConsent />
    </div>
  );
}
