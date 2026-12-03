import {
  INVALID_MEDIA_URL,
  validateMediaUrlDestination,
} from "../_shared/mediaUrlSecurity.ts";

export const FACEBOOK_REELS_MEDIA_REQUIRED = "FACEBOOK_REELS_MEDIA_REQUIRED";

export type StrictMediaUrlsResult =
  | { ok: true; urls: string[] }
  | { ok: false; errorCode: string; error: string };

export interface MediaFileSummary {
  id: string;
  file_type?: string | null;
  mime_type?: string | null;
}

export type ReelPreflightResult =
  | { ok: true; hasVideoFromIds: boolean }
  | {
    ok: false;
    status: 400 | 500;
    errorCode: string;
    error: string;
    details?: Record<string, unknown>;
  };

function validateSingleMediaUrlEntry(rawEntry: unknown): StrictMediaUrlsResult {
  if (typeof rawEntry !== "string" || rawEntry.trim().length === 0) {
    return {
      ok: false,
      errorCode: INVALID_MEDIA_URL,
      error: "media_urls entries must be non-empty URL strings.",
    };
  }
  const trimmed = rawEntry.trim();
  if (/\s/.test(trimmed)) {
    return {
      ok: false,
      errorCode: INVALID_MEDIA_URL,
      error: `Invalid media URL: "${trimmed.slice(0, 120)}".`,
    };
  }
  try {
    new URL(trimmed);
  } catch {
    return {
      ok: false,
      errorCode: INVALID_MEDIA_URL,
      error: `Invalid media URL: "${trimmed.slice(0, 120)}".`,
    };
  }
  const destCheck = validateMediaUrlDestination(trimmed);
  if (!destCheck.ok) {
    return {
      ok: false,
      errorCode: destCheck.code,
      error: destCheck.error,
    };
  }
  return { ok: true, urls: [trimmed] };
}

function parseSingleUrlField(rawValue: unknown): StrictMediaUrlsResult {
  if (Array.isArray(rawValue)) {
    const urls: string[] = [];
    for (const entry of rawValue) {
      const checked = validateSingleMediaUrlEntry(entry);
      if (!checked.ok) return checked;
      urls.push(...checked.urls);
    }
    return { ok: true, urls };
  }

  if (typeof rawValue !== "string") {
    return {
      ok: false,
      errorCode: INVALID_MEDIA_URL,
      error: "media_urls must be a URL string or array of URL strings.",
    };
  }

  const trimmed = rawValue.trim();
  if (!trimmed) {
    return {
      ok: false,
      errorCode: INVALID_MEDIA_URL,
      error: "media_urls must not be empty.",
    };
  }

  if (trimmed.startsWith("[")) {
    if (!trimmed.endsWith("]")) {
      return {
        ok: false,
        errorCode: INVALID_MEDIA_URL,
        error: "media_urls JSON array string is malformed.",
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {
        ok: false,
        errorCode: INVALID_MEDIA_URL,
        error: "media_urls JSON array string is invalid.",
      };
    }
    if (!Array.isArray(parsed)) {
      return {
        ok: false,
        errorCode: INVALID_MEDIA_URL,
        error: "media_urls JSON value must be an array.",
      };
    }
    return parseSingleUrlField(parsed);
  }

  if (
    trimmed.startsWith(",") ||
    /,\s*,\s*(?=[a-z][a-z0-9+.-]*:\/\/)/i.test(trimmed) ||
    (!trimmed.includes("?") && /,\s*$/.test(trimmed))
  ) {
    return {
      ok: false,
      errorCode: INVALID_MEDIA_URL,
      error: "media_urls contains an empty entry.",
    };
  }

  const candidates = trimmed.split(/\s*,\s*(?=[a-z][a-z0-9+.-]*:\/\/)/i);
  const urls: string[] = [];
  for (const candidate of candidates) {
    const checked = validateSingleMediaUrlEntry(candidate);
    if (!checked.ok) return checked;
    urls.push(...checked.urls);
  }
  return { ok: true, urls };
}

/**
 * Strictly parses `media_urls` and `media_url` without silently dropping
 * malformed entries, non-string scalars, or falsy non-null values.
 */
export function parseStrictMediaUrls(
  mediaUrls: unknown,
  mediaUrl: unknown,
): StrictMediaUrlsResult {
  const urls: string[] = [];
  for (const field of [mediaUrls, mediaUrl]) {
    if (field === undefined || field === null) continue;
    const parsed = parseSingleUrlField(field);
    if (!parsed.ok) return parsed;
    urls.push(...parsed.urls);
  }
  return { ok: true, urls };
}

/**
 * Normalizes `media_base64` while keeping falsy scalars (`false`, `0`, `""`)
 * and malformed array items so downstream validation rejects them with 400.
 */
export function parseStrictMediaBase64(mediaBase64: unknown): unknown[] {
  if (mediaBase64 === undefined || mediaBase64 === null) return [];
  return Array.isArray(mediaBase64) ? mediaBase64 : [mediaBase64];
}

function parseSurfaceTokens(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string").map((v) => v.trim());
  }
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.filter((v): v is string => typeof v === "string").map((v) => v.trim());
      }
    } catch {
      return [trimmed];
    }
  }
  return [trimmed];
}

/** True when the request targets Facebook Reels via `facebook_post_type` or `facebook_media_type`. */
export function isFacebookReelRequest(
  platforms: string[],
  body: Record<string, unknown>,
): boolean {
  if (!platforms.includes("facebook")) return false;
  const postTypes = parseSurfaceTokens(body.facebook_post_type).map((t) => t.toLowerCase());
  const mediaTypes = parseSurfaceTokens(body.facebook_media_type);
  return postTypes.includes("reel") || mediaTypes.includes("REELS");
}

export function isVideoMediaRow(row: { file_type?: unknown; mime_type?: unknown }): boolean {
  if (row.file_type === "video") return true;
  return typeof row.mime_type === "string" &&
    row.mime_type.trim().toLowerCase().startsWith("video/");
}

export interface ReelMediaLookupClient {
  from(table: string): {
    select(columns: string): {
      eq(column: string, value: unknown): {
        in(
          column: string,
          values: string[],
        ): Promise<{ data: MediaFileSummary[] | null; error: { message?: string } | null }>;
      };
    };
  };
}

/**
 * Verifies that a Facebook Reel has media, that every supplied `media_file_ids`
 * entry exists and is owned by `userId`, and that at least one video is
 * attached (unless URL/base64 uploads are still pending verification).
 */
export async function preflightFacebookReelMedia(
  supabase: unknown,
  userId: string,
  options: { mediaFileIds: string[]; hasPendingUrls: boolean; hasPendingBase64: boolean },
): Promise<ReelPreflightResult> {
  const { mediaFileIds, hasPendingUrls, hasPendingBase64 } = options;
  if (mediaFileIds.length === 0 && !hasPendingUrls && !hasPendingBase64) {
    return {
      ok: false,
      status: 400,
      errorCode: FACEBOOK_REELS_MEDIA_REQUIRED,
      error: "Facebook Reels require at least one attached video.",
    };
  }

  let hasVideoFromIds = false;
  if (mediaFileIds.length > 0) {
    const uniqueIds = [...new Set(mediaFileIds)];
    const client = supabase as ReelMediaLookupClient;
    const { data, error } = await client
      .from("media_files")
      .select("id, file_type, mime_type")
      .eq("user_id", userId)
      .in("id", uniqueIds);

    if (error) {
      return {
        ok: false,
        status: 500,
        errorCode: "INTERNAL_ERROR",
        error: "Failed to verify media files.",
      };
    }

    const rows = Array.isArray(data) ? data : [];
    const foundIds = new Set(rows.map((row) => row.id));
    const missingIds = uniqueIds.filter((id) => !foundIds.has(id));
    if (missingIds.length > 0) {
      return {
        ok: false,
        status: 400,
        errorCode: FACEBOOK_REELS_MEDIA_REQUIRED,
        error: "One or more media_file_ids do not exist or are not owned by the authenticated user.",
        details: { missing_media_file_ids: missingIds },
      };
    }

    hasVideoFromIds = rows.some(isVideoMediaRow);
    if (!hasVideoFromIds && !hasPendingUrls && !hasPendingBase64) {
      return {
        ok: false,
        status: 400,
        errorCode: FACEBOOK_REELS_MEDIA_REQUIRED,
        error: "Facebook Reels require at least one video file; image-only media is not supported.",
      };
    }
  }

  return { ok: true, hasVideoFromIds };
}
