/**
 * Canonical TikTok publishing option parser and creator-capability gate.
 *
 * Shared by `n8n-api` (at post creation/scheduling) and `process-post` (at
 * publish dispatch) so both boundaries enforce the exact same mapping and
 * fail-closed creator_info rules with zero version opt-in.
 */

import type { PlatformMetadata, TikTokPostMode, TikTokPrivacyLevel } from "./platforms/metadata.ts";
import type { TikTokCreatorCapabilities } from "./tiktokPublishPolicy.ts";

export const TIKTOK_PRIVACY_VALUES = [
  "PUBLIC_TO_EVERYONE",
  "MUTUAL_FOLLOW_FRIENDS",
  "FOLLOWER_OF_CREATOR",
  "SELF_ONLY",
] as const;

export const TIKTOK_POST_MODES = ["DIRECT_POST"] as const;

const PRIVACY_SET = new Set<string>(TIKTOK_PRIVACY_VALUES);
const POST_MODE_SET = new Set<string>(TIKTOK_POST_MODES);

export interface ResolvedTikTokPublishOptions {
  readonly explicitPrivacy?: TikTokPrivacyLevel;
  readonly privacyLevel: TikTokPrivacyLevel;
  readonly allowComment?: boolean;
  readonly allowDuet?: boolean;
  readonly allowStitch?: boolean;
  readonly hasExplicitInteractionFlag: boolean;
  readonly requiresCreatorInfoCheck: boolean;
  readonly metadata: Pick<
    PlatformMetadata,
    | "tiktok_privacy_level"
    | "tiktok_creator_info_required"
    | "tiktok_post_mode"
    | "tiktok_allow_comment"
    | "tiktok_allow_duet"
    | "tiktok_allow_stitch"
    | "tiktok_disclose_content"
    | "tiktok_your_brand"
    | "tiktok_branded_content"
    | "tiktok_ai_generated"
    | "tiktok_title"
  >;
}

export type TikTokOptionResolution =
  | { ok: true; value: ResolvedTikTokPublishOptions }
  | { ok: false; errorCode: "INVALID_TIKTOK_OPTION"; message: string };

export type TikTokCapabilityCheck =
  | { ok: true }
  | {
    ok: false;
    errorCode:
      | "TIKTOK_CREATOR_INFO_UNAVAILABLE"
      | "TIKTOK_OPTION_NOT_ALLOWED"
      | "TIKTOK_POSTING_BLOCKED";
    message: string;
    details?: Record<string, unknown>;
  };

function readOptionalBoolean(
  values: Record<string, unknown>,
  keys: readonly { key: string; invert?: boolean }[],
): { ok: true; value: boolean | undefined } | { ok: false; message: string } {
  let seenField: string | undefined;
  let seenValue: boolean | undefined;
  for (const { key, invert } of keys) {
    const raw = values[key];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== "boolean") return { ok: false, message: `${key} must be a boolean` };
    const normalized = invert ? !raw : raw;
    if (seenValue !== undefined && seenValue !== normalized) {
      return {
        ok: false,
        message: `Conflicting values provided for ${seenField} and ${key}.`,
      };
    }
    if (seenValue === undefined) {
      seenField = key;
      seenValue = normalized;
    }
  }
  return { ok: true, value: seenValue };
}

/**
 * Resolves all TikTok publishing options from a public create-post request body.
 * Intentionally ignores any `tiktok_options_version` field: C1 applies globally.
 */
export function resolveTikTokPublishOptions(
  source: object | null | undefined,
): TikTokOptionResolution {
  const values = (source ?? {}) as Record<string, unknown>;

  let explicitPrivacy: TikTokPrivacyLevel | undefined;
  const rawPrimaryPrivacy = values.tiktok_privacy;
  const rawAliasPrivacy = values.tiktok_privacy_level;
  if (rawPrimaryPrivacy !== undefined && rawPrimaryPrivacy !== null) {
    if (typeof rawPrimaryPrivacy !== "string" || !PRIVACY_SET.has(rawPrimaryPrivacy)) {
      return {
        ok: false,
        errorCode: "INVALID_TIKTOK_OPTION",
        message: `tiktok_privacy must be one of: ${TIKTOK_PRIVACY_VALUES.join(", ")}`,
      };
    }
    explicitPrivacy = rawPrimaryPrivacy as TikTokPrivacyLevel;
  }
  if (rawAliasPrivacy !== undefined && rawAliasPrivacy !== null) {
    if (typeof rawAliasPrivacy !== "string" || !PRIVACY_SET.has(rawAliasPrivacy)) {
      return {
        ok: false,
        errorCode: "INVALID_TIKTOK_OPTION",
        message: `tiktok_privacy_level must be one of: ${TIKTOK_PRIVACY_VALUES.join(", ")}`,
      };
    }
    if (explicitPrivacy !== undefined && explicitPrivacy !== rawAliasPrivacy) {
      return {
        ok: false,
        errorCode: "INVALID_TIKTOK_OPTION",
        message: "Conflicting values provided for tiktok_privacy and tiktok_privacy_level.",
      };
    }
    if (explicitPrivacy === undefined) {
      explicitPrivacy = rawAliasPrivacy as TikTokPrivacyLevel;
    }
  }

  let postMode: TikTokPostMode | undefined;
  if (values.tiktok_post_mode !== undefined && values.tiktok_post_mode !== null) {
    if (values.tiktok_post_mode === "MEDIA_UPLOAD") {
      return {
        ok: false,
        errorCode: "INVALID_TIKTOK_OPTION",
        message: "TikTok draft upload (MEDIA_UPLOAD) is not supported; omit tiktok_post_mode or use DIRECT_POST.",
      };
    }
    if (typeof values.tiktok_post_mode !== "string" || !POST_MODE_SET.has(values.tiktok_post_mode)) {
      return {
        ok: false,
        errorCode: "INVALID_TIKTOK_OPTION",
        message: `tiktok_post_mode must be one of: ${TIKTOK_POST_MODES.join(", ")}`,
      };
    }
    postMode = values.tiktok_post_mode as TikTokPostMode;
  }

  const boolSpecs = {
    allowComment: [
      { key: "tiktok_allow_comments" },
      { key: "tiktok_allow_comment" },
      { key: "tiktok_disable_comment", invert: true },
    ],
    allowDuet: [
      { key: "tiktok_allow_duet" },
      { key: "tiktok_disable_duet", invert: true },
    ],
    allowStitch: [
      { key: "tiktok_allow_stitch" },
      { key: "tiktok_disable_stitch", invert: true },
    ],
    discloseContent: [
      { key: "tiktok_disclose_content" },
      { key: "tiktok_disclosure_content" },
    ],
    yourBrand: [
      { key: "tiktok_your_brand" },
      { key: "tiktok_brand_organic_toggle" },
    ],
    brandedContent: [
      { key: "tiktok_branded_content" },
      { key: "tiktok_brand_content" },
      { key: "tiktok_brand_content_toggle" },
    ],
    aiGenerated: [{ key: "tiktok_ai_generated" }],
  } as const;

  const resolvedBools = {} as Record<keyof typeof boolSpecs, boolean | undefined>;
  for (const [field, keys] of Object.entries(boolSpecs) as Array<[keyof typeof boolSpecs, readonly { key: string; invert?: boolean }[]]>) {
    const res = readOptionalBoolean(values, keys);
    if (!res.ok) {
      return { ok: false, errorCode: "INVALID_TIKTOK_OPTION", message: res.message };
    }
    resolvedBools[field] = res.value;
  }
  const {
    allowComment,
    allowDuet,
    allowStitch,
    discloseContent,
    yourBrand,
    brandedContent,
    aiGenerated,
  } = resolvedBools;

  let title: string | undefined;
  if (values.tiktok_title !== undefined && values.tiktok_title !== null) {
    if (typeof values.tiktok_title !== "string") {
      return { ok: false, errorCode: "INVALID_TIKTOK_OPTION", message: "tiktok_title must be a string" };
    }
    title = values.tiktok_title;
  }

  const privacyLevel: TikTokPrivacyLevel = explicitPrivacy ?? "SELF_ONLY";
  const hasExplicitDisclosure = discloseContent === true;
  const anyBrandFlag = yourBrand === true || brandedContent === true;
  if (hasExplicitDisclosure && !anyBrandFlag) {
    return {
      ok: false,
      errorCode: "INVALID_TIKTOK_OPTION",
      message: "TikTok disclosure requires tiktok_your_brand or tiktok_branded_content to be true.",
    };
  }
  if (discloseContent === false && anyBrandFlag) {
    return {
      ok: false,
      errorCode: "INVALID_TIKTOK_OPTION",
      message: "Cannot enable brand disclosure flags when tiktok_disclose_content is false.",
    };
  }
  if (brandedContent === true && privacyLevel === "SELF_ONLY") {
    return {
      ok: false,
      errorCode: "INVALID_TIKTOK_OPTION",
      message: "TikTok branded content cannot be published with SELF_ONLY privacy.",
    };
  }

  const effectiveDisclose = discloseContent !== undefined
    ? discloseContent
    : (anyBrandFlag ? true : undefined);

  const hasExplicitInteractionFlag =
    allowComment !== undefined ||
    allowDuet !== undefined ||
    allowStitch !== undefined;
  const hasExplicitDisclosureFlag =
    discloseContent !== undefined ||
    yourBrand !== undefined ||
    brandedContent !== undefined;

  const requiresCreatorInfoCheck =
    explicitPrivacy !== undefined || hasExplicitInteractionFlag || hasExplicitDisclosureFlag;

  return {
    ok: true,
    value: {
      explicitPrivacy,
      privacyLevel,
      allowComment,
      allowDuet,
      allowStitch,
      hasExplicitInteractionFlag,
      requiresCreatorInfoCheck,
      metadata: {
        tiktok_privacy_level: privacyLevel,
        tiktok_creator_info_required: requiresCreatorInfoCheck,
        ...(postMode !== undefined ? { tiktok_post_mode: postMode } : {}),
        ...(allowComment !== undefined ? { tiktok_allow_comment: allowComment } : {}),
        ...(allowDuet !== undefined ? { tiktok_allow_duet: allowDuet } : {}),
        ...(allowStitch !== undefined ? { tiktok_allow_stitch: allowStitch } : {}),
        ...(effectiveDisclose !== undefined ? { tiktok_disclose_content: effectiveDisclose } : {}),
        ...(yourBrand !== undefined ? { tiktok_your_brand: yourBrand } : {}),
        ...(brandedContent !== undefined ? { tiktok_branded_content: brandedContent } : {}),
        ...(aiGenerated !== undefined ? { tiktok_ai_generated: aiGenerated } : {}),
        ...(title !== undefined ? { tiktok_title: title } : {}),
      },
    },
  };
}

/**
 * Validates requested TikTok privacy and interaction flags against the live
 * TikTok `creator_info` capabilities. Fails closed when options are missing.
 */
export function validateTikTokCreatorCapabilities(
  requested: {
    privacyLevel: string;
    allowComment?: boolean;
    allowDuet?: boolean;
    allowStitch?: boolean;
  },
  capabilities: TikTokCreatorCapabilities,
  interactionFlagsKnown?: { comment: boolean; duet: boolean; stitch: boolean },
): TikTokCapabilityCheck {
  if (capabilities.postingBlocked) {
    return {
      ok: false,
      errorCode: "TIKTOK_POSTING_BLOCKED",
      message: "TikTok is blocking new posts from this account.",
    };
  }
  if (capabilities.privacyLevelOptions.length === 0) {
    return {
      ok: false,
      errorCode: "TIKTOK_CREATOR_INFO_UNAVAILABLE",
      message: "TikTok creator_info returned no allowed privacy options.",
    };
  }
  if (!capabilities.privacyLevelOptions.includes(requested.privacyLevel)) {
    return {
      ok: false,
      errorCode: "TIKTOK_OPTION_NOT_ALLOWED",
      message: `TikTok privacy level "${requested.privacyLevel}" is not allowed for this account.`,
      details: {
        requested_privacy: requested.privacyLevel,
        allowed_privacy_options: [...capabilities.privacyLevelOptions],
      },
    };
  }
  if (requested.allowComment === true) {
    if (interactionFlagsKnown?.comment === false) {
      return {
        ok: false,
        errorCode: "TIKTOK_CREATOR_INFO_UNAVAILABLE",
        message: "TikTok creator_info did not report whether comments are allowed.",
        details: { missing_capability: "comment_disabled" },
      };
    }
    if (capabilities.commentDisabled) {
      return {
        ok: false,
        errorCode: "TIKTOK_OPTION_NOT_ALLOWED",
        message: "TikTok comments are disabled for this creator account.",
        details: { disallowed_option: "tiktok_allow_comments" },
      };
    }
  }
  if (requested.allowDuet === true) {
    if (interactionFlagsKnown?.duet === false) {
      return {
        ok: false,
        errorCode: "TIKTOK_CREATOR_INFO_UNAVAILABLE",
        message: "TikTok creator_info did not report whether duet is allowed.",
        details: { missing_capability: "duet_disabled" },
      };
    }
    if (capabilities.duetDisabled) {
      return {
        ok: false,
        errorCode: "TIKTOK_OPTION_NOT_ALLOWED",
        message: "TikTok duet is disabled for this creator account.",
        details: { disallowed_option: "tiktok_allow_duet" },
      };
    }
  }
  if (requested.allowStitch === true) {
    if (interactionFlagsKnown?.stitch === false) {
      return {
        ok: false,
        errorCode: "TIKTOK_CREATOR_INFO_UNAVAILABLE",
        message: "TikTok creator_info did not report whether stitch is allowed.",
        details: { missing_capability: "stitch_disabled" },
      };
    }
    if (capabilities.stitchDisabled) {
      return {
        ok: false,
        errorCode: "TIKTOK_OPTION_NOT_ALLOWED",
        message: "TikTok stitch is disabled for this creator account.",
        details: { disallowed_option: "tiktok_allow_stitch" },
      };
    }
  }
  return { ok: true };
}
