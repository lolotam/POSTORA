import { useTranslation } from "react-i18next";
import "@/i18n";
import { ArrowLeft, MessageCircle } from "lucide-react";
import { Link, Navigate, Outlet } from "react-router-dom";
import { WhatsAppCoexistenceSetupBanner } from "@/components/messaging/WhatsAppCoexistenceSetupBanner";
import { cn } from "@/lib/utils";
import { useFeatureFlags } from "@/hooks/useFeatureFlags";
import { useShellLayoutOptions } from "@/components/layout/shellChromeHooks";
import { WhatsAppChromeProvider, useWhatsAppChrome } from "./WhatsAppChromeContext";
import { WhatsAppWorkspaceProvider } from "./WhatsAppWorkspaceProvider";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";

function WhatsAppLayoutContent() {
  const { t } = useTranslation("whatsapp");
  const { flags, isLoading } = useFeatureFlags();
  const { compact, immersive } = useWhatsAppChrome();

  // Wait for flags to settle before rendering the outlet so child redirects (such as
  // /messaging/whatsapp/webhooks or ai-agent) never navigate before the msgWhatsapp gate runs.
  if (isLoading) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <p role="status" className="text-sm text-muted-foreground">
          {t("common:loading", "Loading...")}
        </p>
      </div>
    );
  }

  if (!flags.msgWhatsapp) {
    return <Navigate to="/dashboard" replace />;
  }

  return (
    <WhatsAppWorkspaceProvider>
      {/* Viewport height MINUS the shell top bar and phone bottom bar, derived from
          the shell CSS variables so the chat composer stays visible above the bottom bar
          at 390x844 and fills the remaining height at tablet and desktop widths. */}
      <div className="flex h-[calc(100vh-var(--shell-topbar-h,3.5rem)-var(--shell-bottombar-h,0px))] supports-[height:100dvh]:h-[calc(100dvh-var(--shell-topbar-h,3.5rem)-var(--shell-bottombar-h,0px))] flex-col overflow-hidden bg-background text-foreground">
        <header className="z-40 shrink-0 border-b border-[#25D366]/20 bg-[#075E54] text-white shadow-sm">
          <div
            className={cn(
              "flex flex-col px-4 transition-all duration-200 motion-reduce:transition-none sm:px-6 lg:flex-row lg:items-center lg:justify-between",
              compact ? "gap-1.5 py-1.5" : "gap-3 py-2.5",
            )}
          >
            <div className="flex items-center gap-3">
              <div
                className={cn(
                  "flex items-center justify-center rounded-full bg-white/10 ring-1 ring-white/20 transition-all duration-200 motion-reduce:transition-none",
                  compact ? "h-7 w-7" : "h-9 w-9",
                )}
              >
                <MessageCircle className={cn("transition-all duration-200 motion-reduce:transition-none", compact ? "h-4 w-4" : "h-5 w-5")} />
              </div>
              <div>
                <h1 className={cn("font-semibold leading-tight transition-all duration-200 motion-reduce:transition-none", compact ? "text-base" : "text-lg")}>
                  {t("header.title", "WhatsApp Business")}
                </h1>
                <p
                  className={cn(
                    "hidden overflow-hidden text-xs text-white/75 transition-all duration-200 motion-reduce:transition-none sm:block",
                    compact ? "max-h-0 opacity-0" : "max-h-6 opacity-100",
                  )}
                >
                  {t("header.subtitle", "Conversations, automation, commerce, and diagnostics")}
                </p>
              </div>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <WorkspaceSwitcher />
              <Link
                to="/messaging"
                className="inline-flex w-fit items-center gap-1.5 rounded-lg bg-white/10 px-2.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
              >
                <ArrowLeft className="h-3.5 w-3.5 rtl:rotate-180" aria-hidden="true" />
                {t("header.allInboxes", "All Inboxes")}
              </Link>
            </div>
          </div>
        </header>

        <div className="flex min-h-0 flex-1">
          <div
            data-testid="whatsapp-content-pane"
            className={cn(
              "wa-app min-h-0 min-w-0 flex-1",
              immersive
                ? "overflow-hidden"
                : "overflow-y-auto bg-gradient-to-b from-[#DCF8C6]/25 via-background to-background dark:from-[#075E54]/25",
            )}
          >
            <div className={cn(immersive ? "flex h-full min-h-0 flex-col" : "space-y-6 px-4 py-6 sm:px-6 lg:px-8")}>
              {!immersive && <WhatsAppCoexistenceSetupBanner />}
              <Outlet />
            </div>
          </div>
        </div>
      </div>
    </WhatsAppWorkspaceProvider>
  );
}

export default function WhatsAppLayout() {
  useShellLayoutOptions({ noPadding: true, hideFooter: true });

  return (
    <WhatsAppChromeProvider>
      <WhatsAppLayoutContent />
    </WhatsAppChromeProvider>
  );
}
