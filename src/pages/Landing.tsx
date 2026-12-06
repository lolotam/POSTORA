import { Link } from "react-router-dom";
import { useState, useEffect, lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { CookieConsent } from "@/components/CookieConsent";
import { ThemeToggle } from "@/components/ThemeToggle";
import { LanguageToggle } from "@/components/LanguageToggle";
import LandingHero from "@/components/landing/LandingHero";
import { PlatformIcon, getPlatformName } from "@/components/PlatformIcon";
import type { Platform } from "@/lib/types";

// Lazy-load below-fold sections
const LandingStory = lazy(() => import("@/components/landing/LandingStory"));
const LandingFeatures = lazy(() => import("@/components/landing/LandingFeatures"));
const LandingByoAi = lazy(() => import("@/components/landing/LandingByoAi"));
const LandingDevelopers = lazy(() => import("@/components/landing/LandingDevelopers"));
const LandingPricing = lazy(() => import("@/components/landing/LandingPricing"));
const LandingFAQ = lazy(() => import("@/components/landing/LandingFAQ"));
const LandingCTA = lazy(() => import("@/components/landing/LandingCTA"));

const SIGNUP_URL = "https://postora.cloud/auth?mode=signup";
const DOCS_URL = "https://postora.cloud/docs";

// Postora's own social accounts, shown as icons in the footer. An entry with an empty URL is not
// rendered, so a link appears only once its account is filled in here.
const SOCIAL_LINKS: { platform: Platform; url: string }[] = [
  { platform: "facebook", url: "https://www.facebook.com/profile.php?id=61570705767840" },
  { platform: "instagram", url: "https://www.instagram.com/postora.cloud/" },
  { platform: "threads", url: "" },
];

// Smooth scroll function
const scrollToSection = (e: React.MouseEvent<HTMLAnchorElement>, href: string) => {
  e.preventDefault();
  const element = document.querySelector(href);
  if (element) {
    element.scrollIntoView({ behavior: "smooth", block: "start" });
  }
};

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

  // overflow-x-clip, not overflow-hidden: a hidden overflow makes the wrapper a scroll container,
  // which stops the sticky feature cards from sticking.
  return (
    <div className="min-h-screen bg-background relative overflow-x-clip scroll-smooth">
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
        <LandingHero />

        {/* Below-fold lazy-loaded sections */}
        <Suspense fallback={null}>
          <LandingStory />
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
            <div className="flex items-center gap-4">
              <Logo size="sm" />
              {SOCIAL_LINKS.filter((s) => s.url).map((s) => (
                <a
                  key={s.platform}
                  href={s.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={getPlatformName(s.platform)}
                  className="flex h-9 w-9 items-center justify-center rounded-full border border-border transition-colors hover:bg-muted"
                >
                  <PlatformIcon platform={s.platform} size="sm" />
                </a>
              ))}
            </div>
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
