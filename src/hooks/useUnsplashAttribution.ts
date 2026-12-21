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

/**
 * The two Facebook surfaces of a post, resolved separately.
 *
 * The feed publishes the Facebook copy or the master copy; a Reel publishes
 * its dedicated description first, then the Facebook copy, then the master
 * copy — the same rule the worker resolves with.
 */
interface FacebookSurfacesInput {
  feedSelected: boolean;
  reelSelected: boolean;
  /** The copy written for Facebook (metadata.platform_captions.facebook). */
  feedOwnText: string;
  /** The dedicated Reel description (metadata.facebook_reel_description). */
  reelDescription: string;
}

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
    options?: { surface?: "own" | "legacy" },
  ) => void;
  /**
   * The Facebook surfaces, when Facebook is a target. Passed, the Facebook
   * feed and the Reel are credited and validated as the two distinct captions
   * they publish; omitted, Facebook behaves like every other platform.
   */
  facebookSurfaces?: FacebookSurfacesInput;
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

/** One distinct caption a credit can be owed to. */
interface CreditTarget {
  /** The identity of the caption's source, stable across text edits. */
  key: string;
  /** The field the caption lives in, null for the master copy. */
  platform: Platform | null;
  /** The Facebook surface the caption lives in, when it has two. */
  surface?: "own" | "legacy";
}

/** Everything the crediting decisions read, kept fresh in a ref. */
interface AttributionState {
  caption: string;
  copyOverrides: Partial<Record<Platform, string>>;
  selectedPlatforms: Platform[];
  facebookSurfaces?: FacebookSurfacesInput;
  autoAppend: boolean;
  photographerName: string | null;
}

/**
 * The destinations of a selection, compared structurally: which platforms are
 * selected and which Facebook surfaces are on. The captions' text is
 * deliberately absent — an edit is never a selection change.
 */
interface SelectionShape {
  platforms: Platform[];
  feedSelected: boolean;
  reelSelected: boolean;
}

function selectionShapeOf(state: AttributionState): SelectionShape {
  return {
    platforms: state.selectedPlatforms,
    feedSelected: state.facebookSurfaces?.feedSelected ?? false,
    reelSelected: state.facebookSurfaces?.reelSelected ?? false,
  };
}

/** The same set of destinations, in any order. */
function isSameSelection(a: SelectionShape, b: SelectionShape): boolean {
  if (a.feedSelected !== b.feedSelected || a.reelSelected !== b.reelSelected) return false;
  if (a.platforms.length !== b.platforms.length) return false;
  const present = new Set(b.platforms);
  return a.platforms.every((platform) => present.has(platform));
}

/** The credit targets a selection holds, resolved against the current text. */
function targetsOfSelection(state: AttributionState, shape: SelectionShape): Set<string> {
  return new Set(
    computeCreditTargets({
      ...state,
      selectedPlatforms: shape.platforms,
      facebookSurfaces: state.facebookSurfaces
        ? { ...state.facebookSurfaces, feedSelected: shape.feedSelected, reelSelected: shape.reelSelected }
        : undefined,
    }).map((target) => target.key),
  );
}

/**
 * The distinct captions the current selection publishes.
 *
 * The master copy is owed a credit when a selected platform inherits it, and
 * every selected platform's own copy is owed one on its own. A Facebook Reel
 * with a blank description publishes the Facebook copy, so that copy is owed
 * the Reel's credit without becoming a Reel-specific value. A platform that
 * is not selected is owed nothing and receives nothing.
 */
function computeCreditTargets(state: AttributionState): CreditTarget[] {
  const targets: CreditTarget[] = [];
  const pushedKeys = new Set<string>();
  const push = (target: CreditTarget) => {
    // One caption in use is owed one credit: when two Facebook surfaces
    // publish the same source, a single target serves them both.
    if (pushedKeys.has(target.key)) return;
    pushedKeys.add(target.key);
    targets.push(target);
  };
  const surfaces = state.facebookSurfaces;
  const inheritsMaster = (platform: Platform): boolean => {
    if (platform === "facebook" && surfaces) {
      if (surfaces.feedSelected && !isNotBlank(surfaces.feedOwnText)) return true;
      if (
        surfaces.reelSelected &&
        !isNotBlank(surfaces.reelDescription) &&
        !isNotBlank(surfaces.feedOwnText)
      ) {
        return true;
      }
      return false;
    }
    return !isNotBlank(state.copyOverrides[platform]);
  };
  if (state.selectedPlatforms.some(inheritsMaster)) {
    push({ key: "master", platform: null });
  }
  for (const platform of state.selectedPlatforms) {
    if (platform === "facebook" && surfaces) {
      if (surfaces.feedSelected && isNotBlank(surfaces.feedOwnText)) {
        push({ key: "feed:facebook", platform: "facebook", surface: "own" });
      }
      if (surfaces.reelSelected && isNotBlank(surfaces.reelDescription)) {
        push({ key: "reel:facebook", platform: "facebook", surface: "legacy" });
      } else if (surfaces.reelSelected && isNotBlank(surfaces.feedOwnText)) {
        // A blank Reel description falls through to the Facebook copy, the
        // same source the worker resolves the Reel to. Credit that copy for
        // the Reel instead of creating a Reel-specific value for an
        // inheritance the publish resolves on its own.
        push({ key: "feed:facebook", platform: "facebook", surface: "own" });
      }
      continue;
    }
    if (isNotBlank(state.copyOverrides[platform])) {
      push({ key: `override:${platform}`, platform });
    }
  }
  return targets;
}

/** One Facebook surface's published text and whether it carries the credit. */
interface FacebookSurfaceView {
  key: "feed:facebook" | "reel:facebook";
  text: string;
  valid: boolean;
}

function facebookSurfaceViews(
  caption: string,
  photographerName: string | null,
  surfaces: FacebookSurfacesInput | undefined,
): FacebookSurfaceView[] {
  if (!surfaces || !photographerName) return [];
  const views: FacebookSurfaceView[] = [];
  if (surfaces.feedSelected) {
    const text = isNotBlank(surfaces.feedOwnText) ? surfaces.feedOwnText : caption;
    views.push({ key: "feed:facebook", text, valid: hasValidAttribution(text, photographerName) });
  }
  if (surfaces.reelSelected) {
    const text = isNotBlank(surfaces.reelDescription)
      ? surfaces.reelDescription
      : isNotBlank(surfaces.feedOwnText)
        ? surfaces.feedOwnText
        : caption;
    views.push({ key: "reel:facebook", text, valid: hasValidAttribution(text, photographerName) });
  }
  return views;
}

/**
 * Hook to manage Unsplash attribution requirements for post captions.
 *
 * When Unsplash images are selected, every caption a selected platform
 * publishes must carry the credit: the master copy for the platforms that
 * inherit it, each distinct override on its own, and the two Facebook
 * surfaces separately. The credit is appended when a caption first enters
 * use (if autoAppend is true), never a second time: a later edit that
 * removes it is validated, not silently undone.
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
  facebookSurfaces,
}: UseUnsplashAttributionOptions): UseUnsplashAttributionReturn {

  // Check for Unsplash images and get attribution data
  const requiredAttribution = useMemo(
    () => getRequiredAttribution(files),
    [files]
  );
  const photographerName = requiredAttribution?.photographerName ?? null;
  const hasUnsplashImages = requiredAttribution !== null;

  // The latest state, so a delayed write reads what the composer holds when
  // it fires and never revives copy the creator replaced in the meantime.
  const stateRef = useRef<AttributionState>({
    caption,
    copyOverrides,
    selectedPlatforms,
    facebookSurfaces,
    autoAppend,
    photographerName,
  });
  stateRef.current = { caption, copyOverrides, selectedPlatforms, facebookSurfaces, autoAppend, photographerName };

  // The setters, kept out of the effect dependencies: recreated callbacks
  // must not trigger new writes.
  const settersRef = useRef({ setCaption, setPlatformCaption });
  settersRef.current = { setCaption, setPlatformCaption };

  // The captions already credited for the current photographer. A caption is
  // credited when it first enters use; one that was credited and left use —
  // through a reset, a deselection or a manual edit — is never written again.
  const creditedKeysRef = useRef<Set<string>>(new Set());
  // The captions a recognized transition put in use that have not been
  // written yet. A delayed write may touch only these keys, so an override
  // the creator types in the meantime is never swept up by it.
  const pendingKeysRef = useRef<Set<string>>(new Set());
  // The inputs a credit write may follow: a new photographer, auto-append
  // turning on, and a new selection of destinations or Facebook surfaces.
  // The selection is kept structurally, so a transition can queue only what
  // the newly added destinations bring into use. The caption text is
  // deliberately absent: an edit is never a transition.
  const lastPhotographerRef = useRef<string | null>(null);
  const lastAutoAppendRef = useRef(false);
  const lastSelectionRef = useRef<SelectionShape | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const writeCreditFor = useCallback((target: CreditTarget, photographer: string) => {
    const { setCaption: writeMaster, setPlatformCaption: writeOverride } = settersRef.current;
    if (!target.platform) {
      // The master copy is credited even when it is blank: a post whose only
      // text is the credit line still attributes the photograph.
      writeMaster((prev) =>
        hasValidAttribution(prev, photographer) ? prev : appendAttribution(prev, photographer),
      );
      return;
    }
    // A field target is credited only while it holds words: appending to a
    // cleared slot would create a credit-only shadow of the caption the
    // platform inherits instead.
    const creditField = (prev: string) => {
      if (prev.trim().length === 0) return prev;
      return hasValidAttribution(prev, photographer) ? prev : appendAttribution(prev, photographer);
    };
    writeOverride?.(target.platform, creditField, target.surface ? { surface: target.surface } : undefined);
  }, []);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  // The delayed write fires once. It reads the composer's current state,
  // serves only the captions still in use and still owed a credit, and reads
  // their latest text through the functional setters — a caption that left
  // use before it fired is dropped, never written.
  const flushPendingCredits = useCallback(() => {
    timerRef.current = null;
    const current = stateRef.current;
    if (!current.autoAppend || !current.photographerName) return;
    const targets = new Map(
      computeCreditTargets(current).map((target) => [target.key, target]),
    );
    for (const key of [...pendingKeysRef.current]) {
      pendingKeysRef.current.delete(key);
      const target = targets.get(key);
      if (!target) continue;
      writeCreditFor(target, current.photographerName);
      creditedKeysRef.current.add(key);
    }
  }, [writeCreditFor]);

  // One timer for the whole pending batch. An unrelated render never moves
  // it: equivalent recreated inputs cannot postpone the write.
  const ensureTimer = useCallback(() => {
    if (pendingKeysRef.current.size === 0 || timerRef.current !== null) return;
    timerRef.current = setTimeout(flushPendingCredits, 100);
  }, [flushPendingCredits]);

  // Stop the pending write when the hook unmounts. A StrictMode replay
  // re-arms it, because the transition effect below runs again and the owed
  // captions are still pending.
  useEffect(() => clearTimer, [clearTimer]);

  // The two Facebook surfaces, resolved the way the worker resolves them.
  const surfaceViews = useMemo(
    () => facebookSurfaceViews(caption, photographerName, facebookSurfaces),
    [caption, photographerName, facebookSurfaces],
  );

  // Per-editor status: the effective caption of each selected platform. With
  // Facebook surfaces, the Facebook editor reports both of its surfaces.
  const captionCreditStatus = useMemo(() => {
    const status: Partial<Record<Platform, boolean>> = {};
    if (!photographerName) return status;
    for (const platform of selectedPlatforms) {
      if (platform === "facebook" && facebookSurfaces) {
        // A selection that publishes neither surface (a Story-only post)
        // publishes no caption, so it owes no credit.
        status[platform] = surfaceViews.length === 0
          ? true
          : surfaceViews.every((view) => view.valid);
        continue;
      }
      status[platform] = hasValidAttribution(
        resolveComposerCaption(platform, caption, copyOverrides),
        photographerName,
      );
    }
    return status;
  }, [selectedPlatforms, caption, copyOverrides, photographerName, facebookSurfaces, surfaceViews]);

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
    for (const platform of selectedPlatforms) {
      if (platform === "facebook" && facebookSurfaces) {
        const failing = surfaceViews.find((view) => !view.valid);
        if (failing) return validateCaptionAttribution(failing.text, files);
        continue;
      }
      if (captionCreditStatus[platform] === false) {
        return validateCaptionAttribution(
          resolveComposerCaption(platform, caption, copyOverrides),
          files,
        );
      }
    }
    return validateCaptionAttribution(caption, files);
  }, [isAttributionValid, selectedPlatforms, captionCreditStatus, surfaceViews, facebookSurfaces, caption, copyOverrides, files]);

  // Function to manually add attribution
  const addAttribution = useCallback(() => {
    const state = stateRef.current;
    if (!state.photographerName) return;
    // The same targets the automatic write serves: the captions in use, and
    // never an unused master copy or an unselected override. They count as
    // credited, so no later transition rewrites a credit the creator may
    // remove again.
    for (const target of computeCreditTargets(state)) {
      writeCreditFor(target, state.photographerName);
      creditedKeysRef.current.add(target.key);
      pendingKeysRef.current.delete(target.key);
    }
  }, [writeCreditFor]);

  // Auto-append the credit to each distinct caption when it first enters use.
  // The effect reads every changing input through refs and has no dependency
  // array, so it runs on every render — but only a recognized transition
  // owes a credit: a new photographer, auto-append turning on, or a newly
  // selected destination or Facebook surface. An edit alone is never a new
  // caption, a recreated setter never brings a removed credit back, and an
  // unrelated render never postpones the pending write. A selection change
  // queues only what the newly added destinations bring into use: a caption
  // that was already in use immediately before the transition — an override
  // the creator typed, a master a reset revived, a feed copy a joining Reel
  // shares — keeps its text, and a pure removal or reorder queues nothing.
  useEffect(() => {
    const state = stateRef.current;
    if (!state.autoAppend || !state.photographerName) {
      // The requirement is gone: forget what was credited and drop any
      // pending write, so a photo added later starts fresh.
      if (
        lastPhotographerRef.current !== null ||
        lastSelectionRef.current !== null ||
        creditedKeysRef.current.size > 0 ||
        pendingKeysRef.current.size > 0 ||
        timerRef.current !== null
      ) {
        clearTimer();
        lastPhotographerRef.current = null;
        lastAutoAppendRef.current = false;
        lastSelectionRef.current = null;
        creditedKeysRef.current = new Set();
        pendingKeysRef.current = new Set();
      }
      return;
    }
    const isNewPhotographer = lastPhotographerRef.current !== state.photographerName;
    const isAutoAppendOn = !lastAutoAppendRef.current;
    const previousSelection = lastSelectionRef.current;
    const currentSelection = selectionShapeOf(state);
    const isSelectionChange =
      previousSelection === null || !isSameSelection(previousSelection, currentSelection);
    if (!isNewPhotographer && !isAutoAppendOn && !isSelectionChange) {
      // A text edit or an unrelated render: nothing new is owed, and the
      // armed write keeps its time.
      ensureTimer();
      return;
    }
    lastPhotographerRef.current = state.photographerName;
    lastAutoAppendRef.current = true;
    lastSelectionRef.current = currentSelection;
    if (isNewPhotographer) {
      // A new requirement re-credits every caption in use, replacing the
      // stale credit of the previous photographer.
      creditedKeysRef.current = new Set();
      pendingKeysRef.current = new Set();
    }
    let owedTargets: CreditTarget[];
    if (isNewPhotographer || isAutoAppendOn || previousSelection === null) {
      // A new photographer or a newly enabled auto-append applies to every
      // source in use. The first settled render has no prior selection to
      // compare against, so it is one of these too.
      owedTargets = computeCreditTargets(state);
    } else {
      // A selection-only transition queues the sources the newly added
      // destinations or surfaces bring into use, compared with the sources
      // the prior selection held under the current text.
      const priorKeys = targetsOfSelection(state, previousSelection);
      owedTargets = computeCreditTargets(state).filter((target) => !priorKeys.has(target.key));
    }
    for (const target of owedTargets) {
      if (creditedKeysRef.current.has(target.key)) continue;
      pendingKeysRef.current.add(target.key);
    }
    ensureTimer();
  });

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
