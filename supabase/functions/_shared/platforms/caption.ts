/**
 * The caption a platform publishes.
 *
 * A post carries one master copy and, optionally, one copy per platform. This
 * module is the single place that decides which copy a platform publishes, so
 * the Edge Functions and the composer cannot drift apart.
 *
 * Pure and dependency-free: no imports, no I/O, no framework.
 */

import type { PlatformCaptionKey, PlatformMetadata } from "./metadata.ts";

/** The platform a caption is resolved for. */
export type CaptionPlatform = PlatformCaptionKey;

export interface ResolvePlatformCaptionOptions {
  /**
   * Which Facebook surface publishes.
   *
   * A Reel has its own description field, so it wins over the platform copy.
   */
  facebookMediaKind?: "feed" | "reel";
}

/**
 * Reads the legacy metadata field that also carries a platform's own copy.
 *
 * These fields existed before every platform had its own caption slot. The
 * worker still reads them, so a post that only carries the legacy field keeps
 * publishing it.
 */
type LegacyCopyReader = (
  metadata: PlatformMetadata | null | undefined,
) => string | null | undefined;

/** The legacy field of every platform that has one. */
const LEGACY_COPY: Partial<Record<CaptionPlatform, LegacyCopyReader>> = {
  linkedin: (metadata) => metadata?.linkedin_description,
  tiktok: (metadata) => metadata?.tiktok_title,
  twitter: (metadata) => metadata?.twitter_custom_title,
  youtube: (metadata) => metadata?.youtube_description,
};

/**
 * A value only counts as copy when it is a string with something in it.
 *
 * A blank, whitespace-only or wrongly typed value is ignored, so the fallback
 * chain always ends at the master copy instead of publishing nothing.
 */
function usableCaption(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.trim().length > 0 ? value : null;
}

/** The copy the creator wrote for one platform, when there is one. */
function platformCaption(
  metadata: PlatformMetadata | null | undefined,
  platform: CaptionPlatform,
): string | null {
  const captions = metadata?.platform_captions;
  if (!captions) return null;
  return usableCaption(captions[platform]);
}

/** The first of the candidates that counts as copy. */
function firstCopy(...candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    const usable = usableCaption(candidate);
    if (usable !== null) return usable;
  }
  return null;
}

/**
 * The caption a platform publishes.
 *
 * The precedence is:
 *   1. the copy the creator wrote for this platform,
 *   2. the platform's own legacy field, when the platform has one,
 *   3. the master copy of the post.
 *
 * Every step is skipped when its value is blank, so a post never publishes an
 * empty caption because a field was cleared.
 */
export function resolvePlatformCaption(
  platform: CaptionPlatform,
  masterCaption: string | null | undefined,
  metadata: PlatformMetadata | null | undefined,
  options: ResolvePlatformCaptionOptions = {},
): string {
  const master = typeof masterCaption === "string" ? masterCaption : "";
  // A Facebook Reel has its own description field, which wins over the copy
  // written for Facebook.
  const reelDescription =
    platform === "facebook" && options.facebookMediaKind === "reel"
      ? metadata?.facebook_reel_description
      : null;

  return firstCopy(
    reelDescription,
    platformCaption(metadata, platform),
    LEGACY_COPY[platform]?.(metadata),
  ) ?? master;
}
