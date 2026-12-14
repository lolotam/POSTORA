/**
 * Readiness rules of the single-page composer.
 *
 * Pure domain logic: no React, no Supabase, no browser API. The composer
 * collects the state of the form, hands it here, and renders what comes back.
 * The rules themselves live here so the compliance strip, the readiness dock
 * and the platform pills cannot drift apart.
 *
 * The per-platform caption overrides reuse the fields the backend already
 * stores (see `usePlatformSettings.buildPostMetadata`): no new metadata key
 * and no Edge Function change is needed for a platform to carry its own copy.
 */
import type { Platform } from "@/lib/types";
import { MEDIA_REQUIRED_PLATFORMS, platformCharLimits } from "@/lib/platformConstants";
import {
  YOUTUBE_REQUIRED_DECLARATIONS,
  type YoutubeDeclarationKey,
} from "@/lib/youtubePublishSafety";

/** The metadata field that carries a platform's own copy. */
export type ComposerOverrideField =
  | "tiktokTitle"
  | "youtubeDescription"
  | "twitterCustomTitle"
  | "facebookReelDescription";

/** Why a platform does or does not carry its own copy. */
export type ComposerCopyReason =
  /** The platform has an override field in the post metadata. */
  | "hasOverrideField"
  /** Facebook is posting to the feed only, which publishes the master copy. */
  | "facebookFeedOnly"
  /** The platform has no override field at all and always publishes the master copy. */
  | "noOverrideField";

export interface ComposerCopyDescriptor {
  platform: Platform;
  /** The platform can hold its own copy. */
  overridable: boolean;
  /** The metadata field, when the platform has one. */
  field: ComposerOverrideField | null;
  /** The copy written for this platform right now. */
  value: string;
  reason: ComposerCopyReason;
}

export type ComposerComplianceCode =
  | "tiktok_privacy_level"
  | "tiktok_consent"
  | "youtube_made_for_kids"
  | "youtube_contains_synthetic_media"
  | "pinterest_board"
  | "reddit_subreddit"
  | "reddit_title";

export type ComposerWarningCode =
  /** TikTok cannot publish photos yet, so a photo-only post cannot target it. */
  | "tiktok_photo_only"
  /** A Composio-managed YouTube channel cannot publish through Postora yet. */
  | "youtube_composio_channel";

export interface ComposerPlatformReadiness {
  platform: Platform;
  /** Compliance answers the platform still needs. */
  missing: ComposerComplianceCode[];
  /** Non-blocking facts about the platform. */
  warnings: ComposerWarningCode[];
  /** Nothing is missing. */
  ready: boolean;
}

export type ComposerChecklistId =
  | "accounts"
  | "media"
  | "url"
  | "text"
  | "characterLimits"
  | "unsplashAttribution"
  | "tiktok"
  | "youtube"
  | "pinterest"
  | "reddit"
  | "schedule";

export interface ComposerChecklistItem {
  id: ComposerChecklistId;
  /** "ok" when the check passes, "warn" when the creator still has to act. */
  status: "ok" | "warn";
  /** The platform the check belongs to, when it belongs to one. */
  platform?: Platform;
  /** How many items are still missing. */
  missingCount: number;
}

export interface ComposerAccount {
  id: string;
  platform: Platform;
  /** "composio" for a channel Postora manages on the owner's behalf. */
  auth_provider?: string | null;
}

export interface ComposerReadinessInput {
  selectedPlatforms: Platform[];
  selectedAccountIds: string[];
  accounts: ComposerAccount[];
  uploadMethod: "local" | "url" | "text";
  /** Local files already picked. */
  fileCount: number;
  /** The media is images only, so TikTok cannot publish it. */
  hasOnlyImages: boolean;
  /** The shared caption every platform falls back to. */
  masterCaption: string;
  /** The length of the caption that is published. */
  captionLength: number;
  /** The tightest character limit of the selected platforms. */
  characterLimit: number | null;
  hasUnsplashImages: boolean;
  isAttributionValid: boolean;
  tiktok: {
    /** No default: the creator has to pick a privacy level. */
    privacyLevel: string | null;
    consentAgreed: boolean;
  };
  youtube: {
    /** null means the declaration was never answered. */
    madeForKids: boolean | null;
    containsSyntheticMedia: boolean | null;
  };
  pinterest: {
    boardId: string | null;
  };
  reddit: {
    subreddit: string | null;
    title: string | null;
  };
  scheduleEnabled: boolean;
  scheduledAt: Date | null;
  facebookPostTypes: readonly ("feed" | "story" | "reel")[];
  /** Twitter posting modes that lift the 280-char single-tweet limit. */
  twitter?: {
    threadMode?: boolean;
    postAsLongTweet?: boolean;
  };
  /** The copy written for a platform, when it has one. */
  copyOverrides: Partial<Record<Platform, string>>;
}

export interface ComposerReadiness {
  /** Readiness of every selected platform, in selection order. */
  platforms: ComposerPlatformReadiness[];
  /** Every missing compliance answer, flattened, platform by platform. */
  complianceItems: Array<{ platform: Platform; code: ComposerComplianceCode }>;
  /** Every non-blocking platform warning, flattened, platform by platform. */
  warnings: Array<{ platform: Platform; code: ComposerWarningCode }>;
  /** True when any selected platform's effective caption exceeds its limit. */
  hasCharacterLimitError: boolean;
  /** The platform the compliance strip opens first. */
  firstIncompletePlatform: Platform | null;
  /** The live checklist of the bottom dock. */
  checklist: ComposerChecklistItem[];
  /** The copy descriptor of every selected platform. */
  copyDescriptors: ComposerCopyDescriptor[];
  /** The copy a platform publishes: its own, or the master copy. */
  effectiveCaptions: Partial<Record<Platform, string>>;
  /**
   * The platforms the current source cannot carry.
   *
   * A text-only post has no media, so the platforms that require media are not
   * offered as targets at all.
   */
  ineligibleTargets: Platform[];
}

/**
 * The platforms that own a copy field in the post metadata.
 *
 * A platform that is missing here publishes the master copy, and the composer
 * says so instead of offering an editor that would never be published.
 */
const OVERRIDE_FIELDS: Partial<Record<Platform, ComposerOverrideField>> = {
  tiktok: "tiktokTitle",
  youtube: "youtubeDescription",
  twitter: "twitterCustomTitle",
};

/** The platforms that answer a compliance question of their own. */
const COMPLIANCE_PLATFORMS = ["tiktok", "youtube", "pinterest", "reddit"] as const;

function isBlank(value: string | null | undefined): boolean {
  return typeof value !== "string" || value.trim().length === 0;
}

/**
 * The copy descriptor of a platform.
 *
 * It is the single source of truth for the rule that decides whether a
 * platform can carry its own copy.
 */
export function composerCopyDescriptor(
  platform: Platform,
  facebookPostTypes: readonly ("feed" | "story" | "reel")[],
  value: string,
): ComposerCopyDescriptor {
  // Facebook publishes the feed caption from the master copy. The reel
  // description is a separate field, so it only exists when a reel is posted.
  if (platform === "facebook") {
    const publishesReel = facebookPostTypes.includes("reel");
    return {
      platform,
      overridable: publishesReel,
      field: publishesReel ? "facebookReelDescription" : null,
      value,
      reason: publishesReel ? "hasOverrideField" : "facebookFeedOnly",
    };
  }
  const field = OVERRIDE_FIELDS[platform];
  if (!field) {
    return {
      platform,
      overridable: false,
      field: null,
      value: "",
      reason: "noOverrideField",
    };
  }
  return {
    platform,
    overridable: true,
    field,
    value,
    reason: "hasOverrideField",
  };
}

/**
 * The copy a platform publishes.
 *
 * A platform with its own copy publishes that copy; a blank override falls
 * back to the master copy, so an empty override is never published as an
 * empty caption. A platform that owns no copy field always publishes the
 * master copy.
 */
export function resolveComposerCaption(
  platform: Platform,
  masterCaption: string,
  copyOverrides: Partial<Record<Platform, string>>,
  facebookPostTypes: readonly ("feed" | "story" | "reel")[] = ["feed"],
): string {
  const descriptor = composerCopyDescriptor(
    platform,
    facebookPostTypes,
    copyOverrides[platform] ?? "",
  );
  if (!descriptor.overridable || isBlank(descriptor.value)) return masterCaption;
  return descriptor.value;
}

function tiktokMissing(input: ComposerReadinessInput): ComposerComplianceCode[] {
  const missing: ComposerComplianceCode[] = [];
  if (isBlank(input.tiktok.privacyLevel)) missing.push("tiktok_privacy_level");
  if (!input.tiktok.consentAgreed) missing.push("tiktok_consent");
  return missing;
}

function youtubeMissing(input: ComposerReadinessInput): ComposerComplianceCode[] {
  // The same two declarations the worker enforces, with the same meaning:
  // null is an unanswered declaration, not a "no".
  const answers: Record<YoutubeDeclarationKey, boolean | null> = {
    youtube_made_for_kids: input.youtube.madeForKids,
    youtube_contains_synthetic_media: input.youtube.containsSyntheticMedia,
  };
  return YOUTUBE_REQUIRED_DECLARATIONS.filter(
    (key) => typeof answers[key] !== "boolean",
  );
}

function pinterestMissing(input: ComposerReadinessInput): ComposerComplianceCode[] {
  return isBlank(input.pinterest.boardId) ? ["pinterest_board"] : [];
}

function redditMissing(input: ComposerReadinessInput): ComposerComplianceCode[] {
  const missing: ComposerComplianceCode[] = [];
  if (isBlank(input.reddit.subreddit)) missing.push("reddit_subreddit");
  if (isBlank(input.reddit.title)) missing.push("reddit_title");
  return missing;
}

function missingCodesFor(
  platform: Platform,
  input: ComposerReadinessInput,
): ComposerComplianceCode[] {
  switch (platform) {
    case "tiktok":
      return tiktokMissing(input);
    case "youtube":
      return youtubeMissing(input);
    case "pinterest":
      return pinterestMissing(input);
    case "reddit":
      return redditMissing(input);
    default:
      return [];
  }
}

function warningsFor(
  platform: Platform,
  input: ComposerReadinessInput,
): ComposerWarningCode[] {
  if (platform === "tiktok" && input.hasOnlyImages) return ["tiktok_photo_only"];
  if (platform === "youtube" && usesComposioChannel(input)) {
    return ["youtube_composio_channel"];
  }
  return [];
}

/** A YouTube channel Postora manages on the owner's behalf cannot publish yet. */
function usesComposioChannel(input: ComposerReadinessInput): boolean {
  return input.accounts.some(
    (account) =>
      account.platform === "youtube" &&
      input.selectedAccountIds.includes(account.id) &&
      account.auth_provider === "composio",
  );
}

function readinessFor(
  platform: Platform,
  input: ComposerReadinessInput,
): ComposerPlatformReadiness {
  const missing = missingCodesFor(platform, input);
  return {
    platform,
    missing,
    warnings: warningsFor(platform, input),
    ready: missing.length === 0,
  };
}

function accountsCheck(input: ComposerReadinessInput): ComposerChecklistItem {
  const everyPlatformHasAnAccount =
    input.selectedPlatforms.length > 0 &&
    input.selectedAccountIds.length > 0 &&
    input.selectedPlatforms.every((platform) =>
      input.accounts.some(
        (account) =>
          account.platform === platform && input.selectedAccountIds.includes(account.id),
      ),
    );
  return {
    id: "accounts",
    status: everyPlatformHasAnAccount ? "ok" : "warn",
    missingCount: everyPlatformHasAnAccount ? 0 : 1,
  };
}

function mediaCheck(input: ComposerReadinessInput): ComposerChecklistItem {
  const id: ComposerChecklistId =
    input.uploadMethod === "text" ? "text" : input.uploadMethod === "url" ? "url" : "media";
  const ready = input.uploadMethod !== "local" || input.fileCount > 0;
  return { id, status: ready ? "ok" : "warn", missingCount: ready ? 0 : 1 };
}

function characterLimitCheck(overLimit: boolean): ComposerChecklistItem {
  return {
    id: "characterLimits",
    status: overLimit ? "warn" : "ok",
    missingCount: overLimit ? 1 : 0,
  };
}

function attributionCheck(input: ComposerReadinessInput): ComposerChecklistItem {
  const ready = !input.hasUnsplashImages || input.isAttributionValid;
  return {
    id: "unsplashAttribution",
    status: ready ? "ok" : "warn",
    missingCount: ready ? 0 : 1,
  };
}

function scheduleCheck(input: ComposerReadinessInput): ComposerChecklistItem {
  const ready = !input.scheduleEnabled || input.scheduledAt !== null;
  return { id: "schedule", status: ready ? "ok" : "warn", missingCount: ready ? 0 : 1 };
}

/** One checklist entry per selected platform that owes a compliance answer. */
function complianceChecks(
  input: ComposerReadinessInput,
  platforms: ComposerPlatformReadiness[],
): ComposerChecklistItem[] {
  return COMPLIANCE_PLATFORMS.filter((platform) =>
    input.selectedPlatforms.includes(platform),
  ).map((platform) => {
    const state = platforms.find((entry) => entry.platform === platform);
    const missingCount = state?.missing.length ?? 0;
    return {
      id: platform,
      status: missingCount === 0 ? "ok" : "warn",
      platform,
      missingCount,
    };
  });
}

function checklistFor(
  input: ComposerReadinessInput,
  platforms: ComposerPlatformReadiness[],
  hasCharacterLimitError: boolean,
): ComposerChecklistItem[] {
  return [
    accountsCheck(input),
    mediaCheck(input),
    characterLimitCheck(hasCharacterLimitError),
    attributionCheck(input),
    ...complianceChecks(input, platforms),
    scheduleCheck(input),
  ];
}

function complianceItemsFor(
  platforms: ComposerPlatformReadiness[],
): Array<{ platform: Platform; code: ComposerComplianceCode }> {
  return platforms.flatMap((entry) =>
    entry.missing.map((code) => ({ platform: entry.platform, code })),
  );
}

function warningsItemsFor(
  platforms: ComposerPlatformReadiness[],
): Array<{ platform: Platform; code: ComposerWarningCode }> {
  return platforms.flatMap((entry) =>
    entry.warnings.map((code) => ({ platform: entry.platform, code })),
  );
}

function hasAnyCharacterLimitError(
  input: ComposerReadinessInput,
  effectiveCaptions: Partial<Record<Platform, string>>,
): boolean {
  const twitterUnlimited = Boolean(input.twitter?.threadMode || input.twitter?.postAsLongTweet);
  let hasActiveOverride = false;
  for (const platform of input.selectedPlatforms) {
    if (platform === "twitter" && twitterUnlimited) continue;
    const effective = effectiveCaptions[platform] ?? input.masterCaption;
    if (effective.length > platformCharLimits[platform]) {
      return true;
    }
    if (effective !== input.masterCaption) {
      hasActiveOverride = true;
    }
  }
  if (hasActiveOverride || (twitterUnlimited && input.selectedPlatforms.includes("twitter"))) {
    return false;
  }
  return input.characterLimit !== null && input.captionLength > input.characterLimit;
}

function copyDescriptorsFor(
  input: ComposerReadinessInput,
): ComposerCopyDescriptor[] {
  return input.selectedPlatforms.map((platform) =>
    composerCopyDescriptor(
      platform,
      input.facebookPostTypes,
      input.copyOverrides[platform] ?? "",
    ),
  );
}

function effectiveCaptionsFor(input: ComposerReadinessInput): Partial<Record<Platform, string>> {
  const captions: Partial<Record<Platform, string>> = {};
  for (const platform of input.selectedPlatforms) {
    captions[platform] = resolveComposerCaption(
      platform,
      input.masterCaption,
      input.copyOverrides,
      input.facebookPostTypes,
    );
  }
  return captions;
}

/**
 * Computes everything the composer shows about readiness, compliance and the
 * per-platform copy.
 */
export function computeComposerReadiness(
  input: ComposerReadinessInput,
): ComposerReadiness {
  const platforms = input.selectedPlatforms.map((platform) =>
    readinessFor(platform, input),
  );
  const complianceItems = complianceItemsFor(platforms);
  const warnings = warningsItemsFor(platforms);
  const effectiveCaptions = effectiveCaptionsFor(input);
  const hasCharacterLimitError = hasAnyCharacterLimitError(input, effectiveCaptions);

  return {
    platforms,
    complianceItems,
    warnings,
    hasCharacterLimitError,
    firstIncompletePlatform:
      complianceItems.length > 0 ? complianceItems[0].platform : null,
    checklist: checklistFor(input, platforms, hasCharacterLimitError),
    copyDescriptors: copyDescriptorsFor(input),
    effectiveCaptions,
    ineligibleTargets:
      input.uploadMethod === "text" ? [...MEDIA_REQUIRED_PLATFORMS] : [],
  };
}
