import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { Platform } from "@/lib/types";
import { getPlatformName } from "@/components/PlatformIcon";
import type { ComposerChecklistItem } from "@/features/publishing/domain/composerReadiness";

interface ComposerReadinessDockProps {
  checklist: ComposerChecklistItem[];
  /** The quota of the day looks full: a hint, never a refusal. */
  quotaLooksFull: boolean;
  onOpenPlatform: (platform: Platform) => void;
  onDiscard: () => void;
  /** The post is publishing, so the draft cannot be thrown away right now. */
  discardDisabled?: boolean;
  /** The publish actions of the composer. */
  actions: React.ReactNode;
}

/** The checks that live in the caption workbench, not in the dock. */
const NON_DOCK_CHECKS = new Set<ComposerChecklistItem["id"]>([
  "characterLimits",
  "unsplashAttribution",
]);

/**
 * The readiness and action dock under the composer.
 *
 * It never overlaps the two columns above it: it is the only place that
 * publishes, and the pills say what still blocks the post. A pill that is not
 * ready opens the settings drawer on its platform.
 */
export function ComposerReadinessDock({
  checklist,
  quotaLooksFull,
  onOpenPlatform,
  onDiscard,
  discardDisabled = false,
  actions,
}: ComposerReadinessDockProps) {
  const { t } = useTranslation("post");

  const pills = checklist.filter((item) => !NON_DOCK_CHECKS.has(item.id));

  const checklistLabel = (id: ComposerChecklistItem["id"]): string => {
    switch (id) {
      case "accounts":
        return t("composer.checklist.accounts", "accounts");
      case "media":
        return t("composer.checklist.media", "media");
      case "url":
        return t("composer.checklist.url", "URL media");
      case "text":
        return t("composer.checklist.text", "text only");
      case "schedule":
        return t("composer.checklist.schedule", "schedule");
      default:
        return id;
    }
  };

  return (
    <div
      data-testid="composer-readiness-dock"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 shadow-sm"
    >
      <div className="flex flex-wrap items-center gap-2">
        {pills.map((item) => {
          const label = item.platform
            ? getPlatformName(item.platform)
            : checklistLabel(item.id);
          const text = item.status === "ok"
            ? label
            : label + " (" + item.missingCount + ")";
          const interactive = item.status === "warn" && !!item.platform;
          const className = cn(
            "rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-colors",
            item.status === "ok"
              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : "border-amber-500/50 bg-amber-500/15 text-amber-700 dark:text-amber-300",
            interactive && "cursor-pointer hover:bg-amber-500/25",
          );

          if (!interactive || !item.platform) {
            return (
              <span key={item.id} data-testid={"composer-pill-" + item.id} className={className}>
                {(item.status === "ok" ? "✓ " : "⚠ ") + text}
              </span>
            );
          }

          return (
            <button
              key={item.id}
              type="button"
              data-testid={"composer-pill-" + item.id}
              className={className}
              onClick={() => onOpenPlatform(item.platform as Platform)}
            >
              {"⚠ " + text}
            </button>
          );
        })}
        <span
          data-testid="composer-pill-quota"
          className={cn(
            "rounded-full border px-2.5 py-0.5 text-[11px] font-semibold",
            quotaLooksFull
              ? "border-amber-500/50 bg-amber-500/15 text-amber-700 dark:text-amber-300"
              : "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
          )}
        >
          {(quotaLooksFull ? "⚠ " : "✓ ") + t("composer.checklist.quota", "Quota")}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={onDiscard}
          disabled={discardDisabled}
          className="rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-destructive/50 hover:text-destructive disabled:cursor-not-allowed disabled:opacity-60"
        >
          {t("composer.dock.discard", "Discard")}
        </button>
        {actions}
      </div>
    </div>
  );
}