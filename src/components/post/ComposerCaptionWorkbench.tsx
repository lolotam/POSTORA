import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { Platform } from "@/lib/types";
import { platformCharLimits } from "@/lib/platformConstants";
import { getPlatformName } from "@/components/PlatformIcon";
import type { UnsplashAttributionData } from "@/lib/unsplashAttribution";
import { CaptionSection } from "./CaptionSection";
import {
  PlatformSettingsSection,
  type PlatformSettingsSectionProps,
} from "./PlatformSettingsSection";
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
  /** The platform the live preview shows. */
  onPreviewPlatformChange?: (platform: Platform | null) => void;
  selectedPlatforms: Platform[];
  twitterUnlimited?: boolean;
  aiModel?: string;
  showSuccessToast: (title: string, description: string) => void;
  unsplashAttribution?: UnsplashAttributionData | null;
  /** Whether the master copy itself carries the credit. */
  masterAttributionValid?: boolean;
  /** Whether the effective caption of each selected platform carries the credit. */
  captionCreditStatus?: Partial<Record<Platform, boolean>>;
  /** The settings of the platform, shown under the copy of the platform. */
  platformSettingsProps?: PlatformSettingsSectionProps;
  isPosting?: boolean;
}

interface ComposerPlatformCaptionPanelProps {
  platform: Platform;
  /** The descriptor of the platform, null when it is not selected. */
  descriptor: ComposerCopyDescriptor | null;
  /** The platform carries a copy of its own right now. */
  hasOwnCopy: boolean;
  masterCaption: string;
  onOverrideChange: (platform: Platform, caption: string) => void;
  twitterUnlimited: boolean;
  aiModel?: string;
  showSuccessToast: (title: string, description: string) => void;
  unsplashAttribution?: UnsplashAttributionData | null;
  /** Whether the caption this platform publishes carries the credit. */
  isAttributionValid: boolean;
}

/**
 * The copy of one platform.
 *
 * The copy is written here, above the settings of the platform, so the two
 * never show different text.
 */
function ComposerPlatformCaptionPanel({
  platform,
  descriptor,
  hasOwnCopy,
  masterCaption,
  onOverrideChange,
  twitterUnlimited,
  aiModel,
  showSuccessToast,
  unsplashAttribution,
  isAttributionValid,
}: ComposerPlatformCaptionPanelProps) {
  const { t } = useTranslation("post");

  return (
    <section
      className="space-y-3 rounded-lg border border-border bg-muted/30 p-4"
      data-testid={"composer-platform-caption-" + platform}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-foreground">
            {t("composer.caption.platformCaptionTitle", "{{platform}} Caption", {
              platform: getPlatformName(platform),
            })}
          </h3>
          <span
            data-testid="composer-platform-copy-state"
            className={cn(
              "rounded-full border px-2 py-0.5 text-[10px] font-semibold",
              hasOwnCopy
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                : "border-border bg-card text-muted-foreground",
            )}
          >
            {hasOwnCopy
              ? t("composer.caption.customActive", "Custom caption active")
              : t("composer.caption.usingMaster", "Using Master Copy")}
          </span>
        </div>
        {hasOwnCopy ? (
          <button
            type="button"
            onClick={() => onOverrideChange(platform, "")}
            data-testid="composer-platform-reset-copy"
            className="rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-input"
          >
            {t("composer.caption.resetToMaster", "Reset to Master Copy")}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onOverrideChange(platform, masterCaption)}
            data-testid="composer-platform-copy-from-master"
            className="rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-input"
          >
            {t("composer.caption.copyFromMaster", "Copy from Master")}
          </button>
        )}
      </div>
      {descriptor ? (
        <CaptionSection
          caption={descriptor.value}
          setCaption={(caption) => onOverrideChange(platform, caption)}
          selectedPlatforms={[platform]}
          twitterUnlimited={platform === "twitter" && twitterUnlimited}
          aiModel={aiModel}
          showSuccessToast={showSuccessToast}
          unsplashAttribution={unsplashAttribution}
          isAttributionValid={isAttributionValid}
        />
      ) : null}
    </section>
  );
}

interface ComposerBudgetPillsProps {
  selectedPlatforms: Platform[];
  copyDescriptors: ComposerCopyDescriptor[];
  copyOverrides: Partial<Record<Platform, string>>;
  masterCaption: string;
  twitterUnlimited: boolean;
  onOpenPlatform: (platform: Platform) => void;
}

/**
 * The length of the copy of every platform against the limit of the platform.
 *
 * A pill opens the platform, so the creator can shorten the copy that is over
 * its limit.
 */
function ComposerBudgetPills({
  selectedPlatforms,
  copyDescriptors,
  copyOverrides,
  masterCaption,
  twitterUnlimited,
  onOpenPlatform,
}: ComposerBudgetPillsProps) {
  const { t } = useTranslation("post");

  const pills = useMemo(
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
          custom: Boolean(override && override.trim().length > 0),
          over: !(platform === "twitter" && twitterUnlimited) && text.length > limit,
        };
      }),
    [selectedPlatforms, copyDescriptors, copyOverrides, masterCaption, twitterUnlimited],
  );

  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-dashed border-border pt-3">
      <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
        {t("composer.caption.budgetTitle", "Per-platform budget")}
      </span>
      {pills.map((pill) => (
        <button
          key={pill.platform}
          type="button"
          onClick={() => onOpenPlatform(pill.platform)}
          data-testid={"composer-budget-" + pill.platform}
          className={cn(
            "rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold transition-colors hover:border-input",
            pill.over
              ? "border-destructive/50 bg-destructive/10 text-destructive"
              : "border-border bg-muted text-foreground",
          )}
        >
          {getPlatformName(pill.platform)}: {pill.length}/{pill.limit}
          {pill.custom ? " •" : ""}
        </button>
      ))}
    </div>
  );
}

/**
 * The caption workbench of the single-page composer.
 *
 * One shared caption, and an optional copy per platform. Every platform can
 * carry its own copy, so every platform has a tab: the copy of the platform,
 * and the settings of the platform, in one place.
 */
export function ComposerCaptionWorkbench({
  masterCaption,
  setMasterCaption,
  copyOverrides,
  onOverrideChange,
  copyDescriptors,
  activePlatform,
  onActivePlatformChange,
  onPreviewPlatformChange,
  selectedPlatforms,
  twitterUnlimited = false,
  aiModel,
  showSuccessToast,
  unsplashAttribution,
  masterAttributionValid = true,
  captionCreditStatus = {},
  platformSettingsProps,
  isPosting = false,
}: ComposerCaptionWorkbenchProps) {
  const { t } = useTranslation("post");

  const activeDescriptor = useMemo(
    () => copyDescriptors.find((descriptor) => descriptor.platform === activePlatform) ?? null,
    [copyDescriptors, activePlatform],
  );

  const isMaster = activePlatform === null;
  const effectiveCaption = useMemo(() => {
    if (isMaster) return masterCaption;
    const override = activePlatform ? copyOverrides[activePlatform] : undefined;
    return override && override.trim().length > 0 ? override : masterCaption;
  }, [isMaster, masterCaption, activePlatform, copyOverrides]);

  const hasOwnCopy = Boolean(
    activePlatform &&
    (copyOverrides[activePlatform] ?? "").trim().length > 0,
  );

  // Opening a platform shows its copy and its settings, and the preview of the
  // platform follows, so the two never show different copy.
  const openPlatform = (platform: Platform) => {
    onActivePlatformChange(platform);
    onPreviewPlatformChange?.(platform);
  };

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
              onClick={() => openPlatform(descriptor.platform)}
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
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            {t(
              "composer.caption.masterHint",
              "Every platform publishes this copy, unless it has a copy of its own.",
            )}
          </p>
          <CaptionSection
            caption={masterCaption}
            setCaption={setMasterCaption}
            selectedPlatforms={selectedPlatforms}
            twitterUnlimited={twitterUnlimited}
            aiModel={aiModel}
            showSuccessToast={showSuccessToast}
            unsplashAttribution={unsplashAttribution}
            isAttributionValid={masterAttributionValid}
          />
        </div>
      ) : (
        <div className="space-y-4">
          <ComposerPlatformCaptionPanel
            platform={activePlatform}
            descriptor={activeDescriptor}
            hasOwnCopy={hasOwnCopy}
            masterCaption={masterCaption}
            onOverrideChange={onOverrideChange}
            twitterUnlimited={twitterUnlimited}
            aiModel={aiModel}
            showSuccessToast={showSuccessToast}
            unsplashAttribution={unsplashAttribution}
            isAttributionValid={captionCreditStatus[activePlatform] ?? true}
          />

          {platformSettingsProps ? (
            <fieldset disabled={isPosting} className="contents">
              <PlatformSettingsSection
                {...platformSettingsProps}
                inlinePlatform={activePlatform}
                effectiveCaption={effectiveCaption}
              />
            </fieldset>
          ) : null}
        </div>
      )}

      <ComposerBudgetPills
        selectedPlatforms={selectedPlatforms}
        copyDescriptors={copyDescriptors}
        copyOverrides={copyOverrides}
        masterCaption={masterCaption}
        twitterUnlimited={twitterUnlimited}
        onOpenPlatform={openPlatform}
      />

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
