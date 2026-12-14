import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Trash2 } from "lucide-react";
import { Platform } from "@/lib/types";
import { cn } from "@/lib/utils";

interface ConnectedAccount {
  id: string;
  platform: Platform;
  platform_username?: string;
  platformUsername?: string;
  avatar_url?: string;
}

interface CreatePostHeaderProps {
  title?: string;
  onDiscardDraft?: () => void;
  hasDraft?: boolean;
  selectedPlatforms?: Platform[];
  connectedAccounts?: ConnectedAccount[];
  selectedAccountIds?: string[];
}

/** The sections of Postora the composer sits in. */
const SUB_NAV: string[] = ["/calendar", "/post", "/history", "/media", "/scheduled"];

/**
 * The header of the single-page composer.
 *
 * One page instead of three steps, so the header carries the summary of the
 * post instead of the step indicator, and the sections of Postora the
 * creator can jump to.
 */
export function CreatePostHeader({
  title,
  onDiscardDraft,
  hasDraft = false,
  selectedPlatforms = [],
  connectedAccounts = [],
  selectedAccountIds = [],
}: CreatePostHeaderProps) {
  const { t } = useTranslation("post");

  const displayTitle = title ?? t("composer.title", "Composer \u2014 Create New Post");

  const navLabel = (to: string): string => {
    switch (to) {
      case "/calendar":
        return t("composer.nav.calendar", "Calendar");
      case "/post":
        return t("composer.nav.composer", "Composer");
      case "/history":
        return t("composer.nav.history", "History");
      case "/media":
        return t("composer.nav.mediaLibrary", "Media Library");
      case "/scheduled":
        return t("composer.nav.scheduled", "Scheduled");
      default:
        return to;
    }
  };
  const uniquePlatforms = Array.from(new Set(selectedPlatforms));
  const selectedAccountCount = connectedAccounts.filter((account) =>
    selectedAccountIds.includes(account.id)
  ).length;

  return (
    <header className="rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-lg font-bold tracking-tight text-foreground sm:text-xl">
            {displayTitle}
          </h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t("composer.subtitle", "One workspace for your media, your copy, your platforms and your schedule.")}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <span
            data-testid="composer-header-summary"
            className="rounded-full border border-border bg-muted px-3 py-1 text-[11px] font-semibold text-foreground"
          >
            {t("composer.summary", "{{accounts}} accounts \u00b7 {{platforms}} platforms", {
              accounts: selectedAccountCount,
              platforms: uniquePlatforms.length,
            })}
          </span>
          {hasDraft && onDiscardDraft && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onDiscardDraft}
              className="gap-1.5 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
            >
              <Trash2 className="h-4 w-4" />
              {t("composer.discardDraft", "Discard Draft")}
            </Button>
          )}
        </div>
      </div>

      <nav aria-label={t("composer.nav.label", "Postora section navigation")} className="mt-3 flex items-center gap-1 overflow-x-auto border-t border-border pt-2">
        {SUB_NAV.map((target) => {
          const isActive = target === "/post";
          return (
            <Link
              key={target}
              to={target}
              aria-current={isActive ? "page" : undefined}
              className={cn(
                "whitespace-nowrap border-b-2 px-2.5 py-1 text-xs font-medium transition-colors",
                isActive
                  ? "border-foreground font-semibold text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {navLabel(target)}
            </Link>
          );
        })}
      </nav>
    </header>
  );
}