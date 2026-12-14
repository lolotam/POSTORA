import { useTranslation } from "react-i18next";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getPlatformName } from "@/components/PlatformIcon";
import { Platform } from "@/lib/types";
import type {
  ComposerComplianceCode,
  ComposerWarningCode,
} from "@/features/publishing/domain/composerReadiness";

interface ComposerComplianceBarProps {
  /** Every missing compliance answer, platform by platform. */
  items: Array<{ platform: Platform; code: ComposerComplianceCode }>;
  /** Non-blocking platform warnings to surface alongside compliance items. */
  warnings?: Array<{ platform: Platform; code: ComposerWarningCode }>;
  /** The platform the drawer opens on. */
  firstIncompletePlatform: Platform | null;
  onOpenPlatform: (platform: Platform) => void;
}

/**
 * The actionable strip of the composer.
 *
 * It only appears when a platform still misses a compliance answer or carries a
 * warning, and it says which platform and which item, so the creator never has
 * to hunt for the field. The button opens the settings drawer on the first
 * incomplete platform.
 */
export function ComposerComplianceBar({
  items,
  warnings = [],
  firstIncompletePlatform,
  onOpenPlatform,
}: ComposerComplianceBarProps) {
  const { t } = useTranslation("post");

  if (items.length === 0 && warnings.length === 0) return null;

  // Every missing answer has its own label, so the strip says which answer
  // the creator still owes instead of only naming the platform.
  const labelOf = (code: ComposerComplianceCode): string => {
    switch (code) {
      case "tiktok_privacy_level":
        return t("composer.compliance.tiktok.privacyLevel", "Privacy Level");
      case "tiktok_consent":
        return t("composer.compliance.tiktok.consent", "consent");
      case "youtube_made_for_kids":
        return t("composer.compliance.youtube.madeForKids", "Made-for-Kids");
      case "youtube_contains_synthetic_media":
        return t("composer.compliance.youtube.syntheticMedia", "Synthetic Media");
      case "pinterest_board":
        return t("composer.compliance.pinterest.board", "Board");
      case "reddit_subreddit":
        return t("composer.compliance.reddit.subreddit", "Subreddit");
      case "reddit_title":
        return t("composer.compliance.reddit.title", "Title");
    }
  };

  const warningLabelOf = (code: ComposerWarningCode): string => {
    switch (code) {
      case "tiktok_photo_only":
        return t(
          "composer.warnings.tiktokPhotoOnly",
          "Videos only (photo-only posts cannot publish to TikTok)",
        );
      case "youtube_composio_channel":
        return t(
          "composer.warnings.youtubeComposio",
          "Composio-managed channel cannot publish directly yet",
        );
    }
  };

  const summary = Array.from(new Set(items.map((item) => item.platform))).map((platform) => {
    const labels = items
      .filter((item) => item.platform === platform)
      .map((item) => labelOf(item.code));
    return getPlatformName(platform) + ": " + labels.join(", ");
  });

  const warningSummary = Array.from(new Set(warnings.map((item) => item.platform))).map((platform) => {
    const labels = warnings
      .filter((item) => item.platform === platform)
      .map((item) => warningLabelOf(item.code));
    return getPlatformName(platform) + ": " + labels.join(", ");
  });

  const allParts = [...summary, ...warningSummary];

  return (
    <div
      role="status"
      data-testid="composer-compliance-bar"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-400/40 bg-amber-500/10 px-4 py-3"
    >
      <div className="flex items-start gap-2 text-sm text-amber-800 dark:text-amber-200">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <p className="font-medium">
          <span className="font-semibold">{t("composer.compliance.actionNeeded", "Action needed")}</span>
          {" — "}
          {allParts.join(" · ")}
        </p>
      </div>
      {items.length > 0 && firstIncompletePlatform ? (
        <Button
          type="button"
          size="sm"
          className="gap-1.5"
          onClick={() => onOpenPlatform(firstIncompletePlatform)}
        >
          {t("composer.compliance.completeInDrawer", "Complete in Drawer")}
        </Button>
      ) : null}
    </div>
  );
}