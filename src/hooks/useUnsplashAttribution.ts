import { useCallback, useEffect, useMemo, useRef } from "react";
import { Platform } from "@/lib/types";
import {
  UnsplashAttributionData,
  getRequiredAttribution,
  hasValidAttribution,
  appendAttribution,
  validateCaptionAttribution,
} from "@/lib/unsplashAttribution";
import { resolveComposerCaption } from "@/features/publishing/domain/composerReadiness";
import type { UploadedFile } from "@/hooks/usePostForm";

interface UseUnsplashAttributionOptions {
  files: UploadedFile[];
  caption: string;
  setCaption: (caption: string | ((prev: string) => string)) => void;
  /** If true, auto-appends attribution when Unsplash images are added */
  autoAppend?: boolean;
  /**
   * The platforms the post publishes to. Only the captions of these
   * recipients are credited and validated, so an unused master copy can
   * never block publishing.
   */
  selectedPlatforms?: Platform[];
  /**
   * The copy each platform publishes instead of the master copy, resolved
   * with the same rule the composer and the worker use.
   */
  copyOverrides?: Partial<Record<Platform, string>>;
  /** The synchronized writer for a platform's own copy. */
  setPlatformCaption?: (
    platform: Platform,
    value: string | ((prev: string) => string),
  ) => void;
}

interface UseUnsplashAttributionReturn {
  /** The required attribution data, if any Unsplash images are present */
  requiredAttribution: UnsplashAttributionData | null;
  /** Whether the effective caption of every selected platform has valid attribution */
  isAttributionValid: boolean;
  /** Validation error message, or null if valid */
  validationError: string | null;
  /** Manually append attribution to caption */
  addAttribution: () => void;
  /** Check if any Unsplash images are present */
  hasUnsplashImages: boolean;
  /**
   * Whether the effective caption of each selected platform carries the
   * credit: the per-editor status the workbench shows.
   */
  captionCreditStatus: Partial<Record<Platform, boolean>>;
  /** Whether the master copy itself carries the credit. */
  isMasterCaptionValid: boolean;
}

function isNotBlank(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Hook to manage Unsplash attribution requirements for post captions.
 *
 * When Unsplash images are selected, every caption a selected platform
 * publishes must carry the credit: the master copy for the platforms that
 * inherit it, and each distinct override on its own.
 * - Automatically appends the credit to each distinct caption in use (if
 *   autoAppend is true)
 * - Tracks credit per platform and aggregates it for submission
 * - Provides validation state for form submission
 */
export function useUnsplashAttribution({
  files,
  caption,
  setCaption,
  autoAppend = true,
  selectedPlatforms = [],
  copyOverrides = {},
  setPlatformCaption,
}: UseUnsplashAttributionOptions): UseUnsplashAttributionReturn {

  // Check for Unsplash images and get attribution data
  const requiredAttribution = useMemo(
    () => getRequiredAttribution(files),
    [files]
  );
  const photographerName = requiredAttribution?.photographerName ?? null;
  const hasUnsplashImages = requiredAttribution !== null;

  // The copy each selected platform publishes: its own, or the master copy.
  const effectiveCaptions = useMemo(() => {
    const captions: Partial<Record<Platform, string>> = {};
    for (const platform of selectedPlatforms) {
      captions[platform] = resolveComposerCaption(platform, caption, copyOverrides);
    }
    return captions;
  }, [selectedPlatforms, caption, copyOverrides]);

  // Per-editor status: the effective caption of each selected platform.
  const captionCreditStatus = useMemo(() => {
    const status: Partial<Record<Platform, boolean>> = {};
    if (!photographerName) return status;
    for (const platform of selectedPlatforms) {
      status[platform] = hasValidAttribution(effectiveCaptions[platform] ?? "", photographerName);
    }
    return status;
  }, [selectedPlatforms, effectiveCaptions, photographerName]);

  // The master editor reports the master copy itself.
  const isMasterCaptionValid = useMemo(
    () => !photographerName || hasValidAttribution(caption, photographerName),
    [caption, photographerName],
  );

  // Submission aggregates only the selected recipients: an unused
  // uncredited master cannot block publishing.
  const isAttributionValid = useMemo(() => {
    if (!photographerName) return true;
    if (selectedPlatforms.length === 0) return isMasterCaptionValid;
    return selectedPlatforms.every((platform) => captionCreditStatus[platform] !== false);
  }, [photographerName, selectedPlatforms, captionCreditStatus, isMasterCaptionValid]);

  // Get validation error message
  const validationError = useMemo(() => {
    if (isAttributionValid) return null;
    const firstInvalid = selectedPlatforms.find(
      (platform) => captionCreditStatus[platform] === false,
    );
    const checkedCaption = firstInvalid !== undefined ? effectiveCaptions[firstInvalid] : caption;
    return validateCaptionAttribution(checkedCaption ?? caption, files);
  }, [isAttributionValid, selectedPlatforms, captionCreditStatus, effectiveCaptions, caption, files]);

  // The latest state, so a delayed write reads what the composer holds when
  // it fires and never revives copy the creator replaced in the meantime.
  const latestStateRef = useRef({ caption, copyOverrides, selectedPlatforms });
  latestStateRef.current = { caption, copyOverrides, selectedPlatforms };

  // Function to manually add attribution
  const addAttribution = useCallback(() => {
    if (!requiredAttribution) return;
    const photographer = requiredAttribution.photographerName;
    setCaption(prev => appendAttribution(prev, photographer));
    for (const platform of latestStateRef.current.selectedPlatforms) {
      if (isNotBlank(latestStateRef.current.copyOverrides[platform])) {
        setPlatformCaption?.(platform, prev => appendAttribution(prev, photographer));
      }
    }
  }, [requiredAttribution, setCaption, setPlatformCaption]);

  // Auto-append attribution to each distinct caption in use when Unsplash
  // images are added. Only the appearance of a new photographer triggers it:
  // a later edit that removes the credit is validated, not silently undone.
  useEffect(() => {
    if (!autoAppend || !photographerName) return;
    const photographer = photographerName;

    // Only auto-append if attribution is missing
    const timer = setTimeout(() => {
      const { caption: master, copyOverrides: overrides, selectedPlatforms: selected } = latestStateRef.current;
      // The master is credited only when a selected platform inherits it.
      const masterInUse = selected.some(
        (platform) => !isNotBlank(overrides[platform]),
      );
      if (masterInUse) {
        setCaption(prev =>
          hasValidAttribution(prev, photographer) ? prev : appendAttribution(prev, photographer)
        );
      }
      for (const platform of selected) {
        if (!isNotBlank(overrides[platform])) continue;
        setPlatformCaption?.(platform, prev =>
          hasValidAttribution(prev, photographer) ? prev : appendAttribution(prev, photographer)
        );
      }
    }, 100);

    return () => clearTimeout(timer);
  }, [photographerName, autoAppend, setCaption, setPlatformCaption]);

  return {
    requiredAttribution,
    isAttributionValid,
    validationError,
    addAttribution,
    hasUnsplashImages,
    captionCreditStatus,
    isMasterCaptionValid,
  };
}
