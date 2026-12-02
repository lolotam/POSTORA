import { useTranslation } from "react-i18next";

/** Shared legal and documentation footer rendered by both the main shell and standalone pages. */
export function AppFooter({ constrained = false }: { constrained?: boolean }) {
  const { t } = useTranslation("nav");

  return (
    <footer className="border-t border-border">
      <div
        className={
          constrained
            ? "px-6 py-6 flex flex-col md:flex-row items-center justify-between gap-4 max-w-7xl mx-auto"
            : "px-6 py-6 flex flex-col md:flex-row items-center justify-between gap-4"
        }
      >
        <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2">
          <a href="https://postora.cloud/docs" target="_blank" rel="noopener noreferrer" className="text-sm text-muted-foreground hover:text-foreground transition-colors">
            {t("footer.documentation", "Documentation")}
          </a>
          <a href="https://postora.cloud/privacy" className="text-sm text-muted-foreground hover:text-foreground transition-colors">
            {t("footer.privacyPolicy", "Privacy Policy")}
          </a>
          <a href="https://postora.cloud/terms" className="text-sm text-muted-foreground hover:text-foreground transition-colors">
            {t("footer.termsOfService", "Terms of Service")}
          </a>
          <a href="https://postora.cloud/cookies" className="text-sm text-muted-foreground hover:text-foreground transition-colors">
            {t("footer.cookiePolicy", "Cookie Policy")}
          </a>
          <a href="https://postora.cloud/google-api-disclosure" className="text-sm text-muted-foreground hover:text-foreground transition-colors">
            {t("footer.googleApiDisclosure", "Google API Disclosure")}
          </a>
        </div>
        <p className="text-xs text-muted-foreground text-center">
          {t("footer.copyright", "© 2026 Postora. A product developed and operated by WALEED PROLIFE LLC. All rights reserved.")}
        </p>
      </div>
    </footer>
  );
}
