import { useTranslation } from "react-i18next";
import { Platform } from "@/lib/types";
import { getPlatformName } from "@/components/PlatformIcon";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PostPreview, type PlatformIdentityMap, type PreviewMediaFile } from "./PostPreview";

interface ComposerPreviewCardProps {
  selectedPlatforms: Platform[];
  /** The platform the preview shows. */
  previewPlatform: Platform | null;
  onPreviewPlatformChange: (platform: Platform) => void;
  /** The caption the previewed platform publishes. */
  caption: string;
  /** True when the caption is the platform's own copy, not the master copy. */
  isOverride: boolean;
  mediaFiles: PreviewMediaFile[];
  username?: string | null;
  platformIdentities?: PlatformIdentityMap;
}

/**
 * The live preview of the right rail.
 *
 * It shows one platform at a time and publishes the copy that platform will
 * actually send: its own override when it has one, the master copy otherwise.
 */
export function ComposerPreviewCard({
  selectedPlatforms,
  previewPlatform,
  onPreviewPlatformChange,
  caption,
  isOverride,
  mediaFiles,
  username,
  platformIdentities,
}: ComposerPreviewCardProps) {
  const { t } = useTranslation("post");

  if (selectedPlatforms.length === 0) {
    return (
      <section className="rounded-xl border border-border bg-card p-4">
        <h3 className="text-xs font-bold uppercase tracking-wide text-muted-foreground">
          {t("composer.preview.title", "PREVIEW")}
        </h3>
        <p className="mt-2 text-xs text-muted-foreground">
          {t("composer.preview.empty", "Choose a platform to see its preview.")}
        </p>
      </section>
    );
  }

  const platform = previewPlatform && selectedPlatforms.includes(previewPlatform)
    ? previewPlatform
    : selectedPlatforms[0];

  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-bold uppercase tracking-wide text-muted-foreground">
          {t("composer.preview.title", "PREVIEW")}
        </h3>
        <Select value={platform} onValueChange={(value) => onPreviewPlatformChange(value as Platform)}>
          <SelectTrigger className="h-8 w-auto min-w-[140px] text-xs" aria-label={t("composer.preview.select", "Preview platform")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {selectedPlatforms.map((entry) => (
              <SelectItem key={entry} value={entry} className="text-xs">
                {getPlatformName(entry)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <p className="mt-2 text-[11px] text-muted-foreground" data-testid="composer-preview-copy-source">
        {isOverride
          ? t("composer.preview.overrideSource", "Showing the platform copy")
          : t("composer.preview.masterSource", "Showing the Master Copy")}
      </p>
      <div className="mt-3">
        <PostPreview
          key={platform}
          caption={caption}
          mediaFiles={mediaFiles}
          selectedPlatforms={[platform]}
          username={username ?? undefined}
          platformIdentities={platformIdentities}
        />
      </div>
    </section>
  );
}