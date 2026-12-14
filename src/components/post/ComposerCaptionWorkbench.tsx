import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { Platform } from "@/lib/types";
import { platformCharLimits } from "@/lib/platformConstants";
import { getPlatformName } from "@/components/PlatformIcon";
import type { UnsplashAttributionData } from "@/lib/unsplashAttribution";
import { CaptionSection } from "./CaptionSection";
import type { ComposerCopyDescriptor } from "@/features/publishing/domain/composerReadiness";

interface ComposerCaptionWorkbenchProps {
  masterCaption: string;
  setMasterCaption: (caption: string) => void;
  copyOverrides: Partial<Record<Platform, string>>;
  onOverrideChange: (platform: Platform, caption: string) => void;
  /** The descriptor of every selected platform, master included. */
  copyDescriptors: ComposerCopyDescriptor[];
  /** The platform whose copy is being edited, null for the master copy. */
  activePlatform: Platform | null;
  onActivePlatformChange: (platform: Platform | null) => void;
  selectedPlatforms: Platform[];
  twitterUnlimited?: boolean;
  aiModel?: string;
  showSuccessToast: (title: string, description: string) => void;
  unsplashAttribution?: UnsplashAttributionData | null;
  isAttributionValid?: boolean;
}

/**
 * The caption workbench of the single-page composer.
 *
 * One shared caption, and an optional copy per platform. A platform that owns
 * a copy field in the post metadata gets an override tab; a platform that does
 * not says so plainly instead of offering an editor whose text would never be
 * published.
 */
export function ComposerCaptionWorkbench({
  masterCaption,
  setMasterCaption,
  copyOverrides,
  onOverrideChange,
  copyDescriptors,
  activePlatform,
  onActivePlatformChange,
  selectedPlatforms,
  twitterUnlimited = false,
  aiModel,
  showSuccessToast,
  unsplashAttribution,
  isAttributionValid = true,
}: ComposerCaptionWorkbenchProps) {
  const { t } = useTranslation("post");

  const activeDescriptor = useMemo(
    () => copyDescriptors.find((descriptor) => descriptor.platform === activePlatform) ?? null,
    [copyDescriptors, activePlatform],
  );

  const isMaster = activePlatform === null;
  const effectiveCaption = useMemo(() => {
    if (isMaster) return masterCaption;
    const override = activeDescriptor?.overridable && activePlatform
      ? copyOverrides[activePlatform]
      : undefined;
    return override && override.trim().length > 0 ? override : masterCaption;
  }, [isMaster, masterCaption, activeDescriptor, activePlatform, copyOverrides]);

  const budgetPills = useMemo(
    () =>
      selectedPlatforms.map((platform) => {
        const descriptor = copyDescriptors.find((entry) => entry.platform === platform);
        const override = descriptor?.overridable ? copyOverrides[platform] : undefined;
        const text = override && override.trim().length > 0 ? override : masterCaption;
        const limit = platformCharLimits[platform];
        return {
          platform,
          length: text.length,
          limit,
          over: !(platform === "twitter" && twitterUnlimited) && text.length > limit,
        };
      }),
    [selectedPlatforms, copyDescriptors, copyOverrides, masterCaption, twitterUnlimited],
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 border-b border-border pb-2">
        <button
          type="button"
          onClick={() => onActivePlatformChange(null)}
          aria-pressed={isMaster}
          data-testid="composer-caption-tab-master"
          className={cn(
            "rounded-md border px-3 py-1.5 text-xs font-medium transition-colors",
            isMaster
              ? "border-foreground bg-muted font-semibold text-foreground"
              : "border-border bg-card text-muted-foreground hover:border-input",
          )}
        >
          {t("composer.caption.masterCopy", "Master Copy")}
        </button>
        {copyDescriptors.map((descriptor) => {
          const isActive = descriptor.platform === activePlatform;
          const isOverridden = descriptor.overridable && descriptor.value.trim().length > 0;
          return (
            <button
              key={descriptor.platform}
              type="button"
              onClick={() => onActivePlatformChange(descriptor.platform)}
              aria-pressed={isActive}
              data-testid={"composer-caption-tab-" + descriptor.platform}
              className={cn(
                "rounded-md border px-3 py-1.5 text-xs font-medium transition-colors",
                isActive
                  ? "border-foreground bg-muted font-semibold text-foreground"
                  : "border-border bg-card text-muted-foreground hover:border-input",
              )}
            >
              {getPlatformName(descriptor.platform)}
              {isOverridden ? <span aria-hidden="true"> •</span> : null}
            </button>
          );
        })}
      </div>

      {isMaster ? (
        <CaptionSection
          caption={masterCaption}
          setCaption={setMasterCaption}
          selectedPlatforms={selectedPlatforms}
          aiModel={aiModel}
          showSuccessToast={showSuccessToast}
          unsplashAttribution={unsplashAttribution}
          isAttributionValid={isAttributionValid}
        />
      ) : activeDescriptor && activeDescriptor.overridable ? (
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            {t("composer.caption.overrideHint", "Leave this empty to publish the Master Copy.")}
          </p>
          <CaptionSection
            caption={activeDescriptor.value}
            setCaption={(caption) => onOverrideChange(activeDescriptor.platform, caption)}
            selectedPlatforms={[activeDescriptor.platform]}
            aiModel={aiModel}
            showSuccessToast={showSuccessToast}
            unsplashAttribution={null}
            isAttributionValid={isAttributionValid}
          />
        </div>
      ) : (
        <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-4">
          <p className="text-xs font-medium text-foreground">
            {activeDescriptor?.reason === "facebookFeedOnly"
              ? t("composer.caption.inheritsFacebook", "Facebook publishes the Master Copy unless a Reel is selected.")
              : t("composer.caption.inheritsMaster", "This platform publishes the Master Copy.")}
          </p>
          <p className="whitespace-pre-wrap text-sm text-muted-foreground">{masterCaption}</p>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 border-t border-dashed border-border pt-3">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          {t("composer.caption.budgetTitle", "Per-platform budget")}
        </span>
        {budgetPills.map((pill) => (
          <span
            key={pill.platform}
            data-testid={"composer-budget-" + pill.platform}
            className={cn(
              "rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold",
              pill.over
                ? "border-destructive/50 bg-destructive/10 text-destructive"
                : "border-border bg-muted text-foreground",
            )}
          >
            {getPlatformName(pill.platform)}: {pill.length}/{pill.limit}
          </span>
        ))}
      </div>

      <p className="text-[11px] text-muted-foreground">
        {isMaster
          ? t("composer.caption.masterSummary", "Effective caption: {{caption}}", {
              caption: effectiveCaption.length > 0 ? effectiveCaption : t("composer.caption.empty", "(empty)"),
            })
          : t("composer.caption.overrideSummary", "Effective caption for {{platform}}: {{caption}}", {
              platform: activePlatform ? getPlatformName(activePlatform) : "",
              caption: effectiveCaption.length > 0 ? effectiveCaption : t("composer.caption.empty", "(empty)"),
            })}
      </p>
    </div>
  );
}