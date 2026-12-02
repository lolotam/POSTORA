import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ArrowLeft } from "lucide-react";
import { Logo } from "@/components/Logo";
import { ThemeToggle } from "@/components/ThemeToggle";
import { LanguageToggle } from "@/components/LanguageToggle";
import { Button } from "@/components/ui/button";
import { AppFooter } from "@/components/layout/AppFooter";
import { useAuth } from "@/hooks/useAuth";

/**
 * Minimal standalone layout for public and out-of-shell pages (pricing, contact,
 * billing callbacks) that must not mount the navigation shell (`RailShell`).
 */
export function StandaloneLayout({ children }: { children: ReactNode }) {
  const { t } = useTranslation("nav");
  const { user } = useAuth();

  return (
    <div className="min-h-screen bg-background flex flex-col">
      <header className="sticky top-0 z-40 border-b border-border bg-background">
        <div className="flex h-14 items-center gap-3 px-4 md:px-6 max-w-7xl mx-auto">
          <Link to="/" className="flex items-center">
            <Logo size="sm" showText />
          </Link>
          <div className="ms-auto flex items-center gap-2">
            {user && (
              <Button variant="ghost" size="sm" asChild>
                <Link to="/dashboard" className="gap-1.5">
                  <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden="true" />
                  <span>{t("sidebar.dashboard", "Dashboard")}</span>
                </Link>
              </Button>
            )}
            <ThemeToggle />
            <LanguageToggle />
          </div>
        </div>
      </header>

      <main className="flex-1 p-4 md:p-6 lg:p-8 2xl:p-10 w-full max-w-7xl mx-auto">
        {children}
      </main>

      <AppFooter constrained />
    </div>
  );
}
