import { useTranslation } from "react-i18next";
import { Platform } from "@/lib/types";
import { cn } from "@/lib/utils";
import { getPlatformName } from "@/components/PlatformIcon";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";

interface PlatformSettingsDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The platform the drawer shows. */
  activePlatform: Platform | null;
  onPlatformChange: (platform: Platform) => void;
  /** The platforms the drawer can show. */
  platforms: Platform[];
  /** How many compliance answers each platform still misses. */
  missingByPlatform: Partial<Record<Platform, number>>;
  /** Disables drawer controls while a post is submitting. */
  disabled?: boolean;
  /** The platform settings of the composer. */
  children: React.ReactNode;
}

/**
 * The slide-over platform settings of the composer.
 *
 * The platform settings used to live at the bottom of a step. They now open
 * from the platform pill, the compliance strip or the readiness dock, so the
 * creator never scrolls past the copy to answer a compliance question.
 */
export function PlatformSettingsDrawer({
  open,
  onOpenChange,
  activePlatform,
  onPlatformChange,
  platforms,
  missingByPlatform,
  disabled = false,
  children,
}: PlatformSettingsDrawerProps) {
  const { t } = useTranslation("post");

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="end" className="flex w-full flex-col gap-4 overflow-y-auto bg-card p-5 sm:max-w-xl">
        <SheetHeader className="text-start">
          <SheetTitle className="text-base font-semibold text-foreground">
            {t("composer.drawer.title", "Platform Settings & Compliance")}
          </SheetTitle>
          <SheetDescription className="text-xs text-muted-foreground">
            {t("composer.drawer.description", "Answer the requirements of every platform you publish to.")}
          </SheetDescription>
        </SheetHeader>

        <fieldset disabled={disabled} className="contents">
          {platforms.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {platforms.map((platform) => {
                const missing = missingByPlatform[platform] ?? 0;
                const isActive = platform === activePlatform;
                return (
                  <button
                    key={platform}
                    type="button"
                    onClick={() => onPlatformChange(platform)}
                    aria-pressed={isActive}
                    data-testid={"composer-drawer-tab-" + platform}
                    className={cn(
                      "rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                      isActive
                        ? "border-foreground bg-primary text-primary-foreground"
                        : "border-border bg-card text-muted-foreground hover:border-input",
                    )}
                  >
                    {getPlatformName(platform)}
                    {missing > 0 ? " (" + missing + ")" : " ✓"}
                  </button>
                );
              })}
            </div>
          )}

          <div className="min-h-0 flex-1">{children}</div>
        </fieldset>
      </SheetContent>
    </Sheet>
  );
}