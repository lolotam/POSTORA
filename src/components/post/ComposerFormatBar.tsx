import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";

export type ComposerFormat = "post" | "reel" | "story" | "carousel";

interface ComposerFormatBarProps {
  value: ComposerFormat;
  onChange: (format: ComposerFormat) => void;
  disabled?: boolean;
}

/**
 * The quick format switch of the composer.
 *
 * It writes the post types of the platforms that have them, so the creator
 * does not have to open three settings panels to turn a post into a reel.
 */
export function ComposerFormatBar({ value, onChange, disabled = false }: ComposerFormatBarProps) {
  const { t } = useTranslation("post");

  const formats: Array<{ id: ComposerFormat; label: string }> = [
    { id: "post", label: t("composer.format.post", "Post") },
    { id: "reel", label: t("composer.format.reel", "Reel / Short") },
    { id: "story", label: t("composer.format.story", "Story") },
    { id: "carousel", label: t("composer.format.carousel", "Carousel") },
  ];

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
        {t("composer.format.label", "Format")}
      </span>
      {formats.map((format) => (
        <button
          key={format.id}
          type="button"
          disabled={disabled}
          aria-pressed={value === format.id}
          data-testid={"composer-format-" + format.id}
          onClick={() => onChange(format.id)}
          className={cn(
            "rounded-md border px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed",
            value === format.id
              ? "border-foreground bg-primary text-primary-foreground"
              : "border-border bg-card text-muted-foreground hover:border-input",
          )}
        >
          {format.label}
        </button>
      ))}
    </div>
  );
}