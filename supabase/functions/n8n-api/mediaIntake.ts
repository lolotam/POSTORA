import {
  assertPublicMediaUrl,
  DEFAULT_MEDIA_PROBE_TIMEOUT_MS,
  type DnsResolver,
  INVALID_MEDIA_URL,
  MEDIA_URL_NOT_ALLOWED,
  MEDIA_URL_TIMEOUT,
  MEDIA_URL_TOO_LARGE,
  MediaUrlSecurityError,
  probeMediaUrl,
  type ProbeMediaUrlOptions,
  redactMediaUrlForDiagnostics,
  redactUrlsInMessage,
  validateMediaUrlDestination,
} from "../_shared/mediaUrlSecurity.ts";
import {
  describeBase64Failure,
  hasConfirmedVideoDataUrlBytes,
  isDataUrlMimeCompatible,
  normalizeBase64Media,
} from "../_shared/base64Media.ts";

export const FACEBOOK_REELS_MEDIA_REQUIRED = "FACEBOOK_REELS_MEDIA_REQUIRED";
const DATA_URL_MIME_RE = /^data:([^;,]+);base64,/i;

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
  const safeDisplay = redactMediaUrlForDiagnostics(trimmed).slice(0, 120);
  if (/\s/.test(trimmed)) {
    return {
      ok: false,
      errorCode: INVALID_MEDIA_URL,
      error: `Invalid media URL: "${safeDisplay}".`,
    };
  }
  try {
    new URL(trimmed);
  } catch {
    return {
      ok: false,
      errorCode: INVALID_MEDIA_URL,
      error: `Invalid media URL: "${safeDisplay}".`,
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

const CLOUDINARY_TRANSFORM_PATH_RE =
  /(\/(?:image|video|raw)\/(?:upload|fetch|private|authenticated)\/(?:v\d+\/)?)((?:[a-z]{1,4}_[^/?#,\s]+(?:,[a-z]{1,4}_[^/?#,\s]+)*)(?:\/[a-z]{1,4}_[^/?#,\s]+(?:,[a-z]{1,4}_[^/?#,\s]+)*)*)(\/)/gi;

function splitCommaSeparatedUrls(trimmed: string): string[] {
  const protectedCommas = new Set<number>();
  for (const match of trimmed.matchAll(CLOUDINARY_TRANSFORM_PATH_RE)) {
    const start = (match.index ?? 0) + match[1].length;
    const end = start + match[2].length;
    for (let i = start; i < end; i++) {
      if (trimmed[i] === ",") protectedCommas.add(i);
    }
  }
  const parts: string[] = [];
  let last = 0;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "," && !protectedCommas.has(i)) {
      parts.push(trimmed.slice(last, i).trim());
      last = i + 1;
    }
  }
  parts.push(trimmed.slice(last).trim());
  return parts;
}

function parseSingleUrlField(
  rawValue: unknown,
  options: { allowCommaSplit?: boolean } = {},
): StrictMediaUrlsResult {
  const allowCommaSplit = options.allowCommaSplit ?? true;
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
    return parseSingleUrlField(parsed, { allowCommaSplit: true });
  }

  // Never split a singular `media_url` or any URL carrying query parameters (`?`).
  if (!allowCommaSplit || trimmed.includes("?")) {
    return validateSingleMediaUrlEntry(trimmed);
  }

  const candidates = splitCommaSeparatedUrls(trimmed);
  if (candidates.some((candidate) => candidate.length === 0)) {
    return {
      ok: false,
      errorCode: INVALID_MEDIA_URL,
      error: "media_urls contains an empty entry.",
    };
  }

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
  const fields: Array<{ value: unknown; allowCommaSplit: boolean }> = [
    { value: mediaUrls, allowCommaSplit: true },
    { value: mediaUrl, allowCommaSplit: false },
  ];
  for (const field of fields) {
    if (field.value === undefined || field.value === null) continue;
    const parsed = parseSingleUrlField(field.value, { allowCommaSplit: field.allowCommaSplit });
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

export function extractDataUrlMime(dataUrl: string): string | null {
  const match = DATA_URL_MIME_RE.exec(dataUrl.trim());
  return match ? match[1].trim().toLowerCase() : null;
}

const AMBIGUOUS_CONTAINER_VIDEO_MIMES = new Set([
  "video/ogg",
  "video/x-ogg",
  "application/ogg",
]);

export function isVideoMimeType(mimeType: string | null | undefined): boolean {
  if (typeof mimeType !== "string") return false;
  const bare = mimeType.split(";")[0].trim().toLowerCase();
  return bare.startsWith("video/") && !AMBIGUOUS_CONTAINER_VIDEO_MIMES.has(bare);
}

export function isVideoMediaRow(row: { file_type?: unknown; mime_type?: unknown }): boolean {
  if (typeof row.file_type === "string" && row.file_type.trim() !== "") {
    return row.file_type.trim().toLowerCase() === "video";
  }
  return isVideoMimeType(typeof row.mime_type === "string" ? row.mime_type : null);
}

/**
 * True only when both declared MIME and decoded magic bytes confirm a real
 * video stream (never an ambiguous container such as `OggS`).
 */
export function isConfirmedBase64Video(
  dataUrl: string,
  mimeType: string | null | undefined,
): boolean {
  return isVideoMimeType(mimeType) && hasConfirmedVideoDataUrlBytes(dataUrl);
}

/**
 * Determines whether a newly uploaded `media_files` row is a video using its
 * persisted metadata, falling back to verified MIME / confirmed bytes
 * only when the row omits both `file_type` and `mime_type` (never URL extension).
 */
export function isUploadedMediaVideo(
  mediaFile: { file_type?: unknown; mime_type?: unknown },
  fallbackMime?: string | null,
  options?: { dataUrl?: string },
): boolean {
  if (isVideoMediaRow(mediaFile)) return true;
  const hasRowMetadata =
    (typeof mediaFile.file_type === "string" && mediaFile.file_type.trim() !== "") ||
    (typeof mediaFile.mime_type === "string" && mediaFile.mime_type.trim() !== "");
  if (hasRowMetadata) return false;
  if (options?.dataUrl) {
    return isConfirmedBase64Video(options.dataUrl, fallbackMime);
  }
  return isVideoMimeType(fallbackMime);
}

export interface ValidatedBase64MediaItem {
  dataUrl: string;
  mimeType: string | null;
  fileName?: string;
}

export type Base64BatchValidationResult =
  | { ok: true; items: ValidatedBase64MediaItem[] }
  | { ok: false; errors: Array<{ index: number; error: string }> };

/**
 * Normalizes and validates all base64 media items up front before any upload
 * starts so a malformed entry alongside valid media never creates orphan uploads.
 */
export function validateBase64MediaBatch(
  items: unknown[],
  names: unknown[] = [],
  mimeHint?: string,
): Base64BatchValidationResult {
  const validated: ValidatedBase64MediaItem[] = [];
  const errors: Array<{ index: number; error: string }> = [];

  for (let i = 0; i < items.length; i++) {
    const raw = items[i];
    const normalized = normalizeBase64Media(
      typeof raw === "string" ? raw : "",
      mimeHint,
    );
    if (!normalized.ok) {
      errors.push({ index: i, error: describeBase64Failure(normalized.reason) });
    } else if (!isDataUrlMimeCompatible(normalized.dataUrl)) {
      errors.push({ index: i, error: describeBase64Failure("mime_mismatch") });
    } else {
      validated.push({
        dataUrl: normalized.dataUrl,
        mimeType: extractDataUrlMime(normalized.dataUrl),
        fileName: typeof names[i] === "string" ? names[i] as string : undefined,
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, items: validated };
}

export interface ProbedMediaUrlItem {
  url: string;
  finalUrl: string;
  contentType: string | null;
}

export type MediaUrlProbeBatchResult =
  | { ok: true; probed: ProbedMediaUrlItem[] }
  | { ok: false; errorCode: string; errors: Array<{ index: number; url: string; error: string }> };

type SingleUrlProbeOutcome =
  | { ok: true; item: ProbedMediaUrlItem }
  | { ok: false; errorCode: string; error: string };

async function probeSingleMediaUrl(
  rawUrl: string,
  options: ProbeMediaUrlOptions,
): Promise<SingleUrlProbeOutcome> {
  try {
    const probe = await probeMediaUrl(rawUrl, { enforceMaxBytes: false, ...options });
    if (!probe.ok) {
      return {
        ok: false,
        errorCode: "MEDIA_UPLOAD_FAILED",
        error: redactUrlsInMessage(probe.error),
      };
    }
    return {
      ok: true,
      item: { url: rawUrl, finalUrl: probe.finalUrl, contentType: probe.contentType },
    };
  } catch (err: unknown) {
    if (err instanceof MediaUrlSecurityError) {
      return {
        ok: false,
        errorCode: err.code,
        error: redactUrlsInMessage(err.message),
      };
    }
    const message = err instanceof Error ? redactUrlsInMessage(err.message) : "network error";
    const safeUrl = redactMediaUrlForDiagnostics(rawUrl).substring(0, 100);
    return {
      ok: false,
      errorCode: "MEDIA_UPLOAD_FAILED",
      error: `Cannot reach URL: ${safeUrl} — ${message}`,
    };
  }
}

export type MediaUrlDestinationBatchResult =
  | { ok: true; urls: string[] }
  | { ok: false; errorCode: string; errors: Array<{ index: number; url: string; error: string }> };

/**
 * Validates syntax, scheme, credentials, and DNS resolution for every URL in a
 * batch without issuing HTTP HEAD/GET requests (preserving single-use URLs).
 */
export async function assertPublicMediaUrlsBatch(
  urls: string[],
  options: { resolveDns?: DnsResolver | null; timeoutMs?: number } = {},
): Promise<MediaUrlDestinationBatchResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_MEDIA_PROBE_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    try {
      await assertPublicMediaUrl(url, { resolveDns: options.resolveDns, deadline });
    } catch (err: unknown) {
      const errorCode = err instanceof MediaUrlSecurityError ? err.code : MEDIA_URL_NOT_ALLOWED;
      const error = err instanceof Error ? redactUrlsInMessage(err.message) : "Media URL is not allowed";
      return {
        ok: false,
        errorCode,
        errors: [{
          index: i,
          url: redactMediaUrlForDiagnostics(url),
          error,
        }],
      };
    }
  }
  return { ok: true, urls: [...urls] };
}

const PROBE_FAILURE_PRIORITY: Record<string, number> = {
  [MEDIA_URL_NOT_ALLOWED]: 4,
  [MEDIA_URL_TIMEOUT]: 3,
  [MEDIA_URL_TOO_LARGE]: 2,
  MEDIA_UPLOAD_FAILED: 1,
};

export function pickHigherPriorityFailureCode(current: string | null, next: string): string {
  if (!current) return next;
  const currentRank = PROBE_FAILURE_PRIORITY[current] ?? 0;
  const nextRank = PROBE_FAILURE_PRIORITY[next] ?? 0;
  return nextRank > currentRank ? next : current;
}

/**
 * Probes every URL in the batch before any upload begins so a late URL failure
 * never leaves earlier items committed in storage. Shares one batch deadline
 * and fails fast on SSRF or timeout errors.
 */
export async function probeMediaUrlBatch(
  urls: string[],
  options: ProbeMediaUrlOptions = {},
): Promise<MediaUrlProbeBatchResult> {
  const probed: ProbedMediaUrlItem[] = [];
  const errors: Array<{ index: number; url: string; error: string }> = [];
  let urlFailureCode: string | null = null;
  const batchTimeoutMs = options.timeoutMs ?? DEFAULT_MEDIA_PROBE_TIMEOUT_MS;
  const deadlineMs = Date.now() + batchTimeoutMs;

  for (let i = 0; i < urls.length; i++) {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      urlFailureCode = pickHigherPriorityFailureCode(urlFailureCode, MEDIA_URL_TIMEOUT);
      errors.push({
        index: i,
        url: redactMediaUrlForDiagnostics(urls[i]),
        error: "Media URL probe timed out",
      });
      break;
    }

    const outcome = await probeSingleMediaUrl(urls[i], {
      ...options,
      timeoutMs: remainingMs,
    });
    if (outcome.ok) {
      probed.push(outcome.item);
    } else {
      urlFailureCode = pickHigherPriorityFailureCode(urlFailureCode, outcome.errorCode);
      errors.push({
        index: i,
        url: redactMediaUrlForDiagnostics(urls[i]),
        error: outcome.error,
      });
      if (outcome.errorCode === MEDIA_URL_TIMEOUT || outcome.errorCode === MEDIA_URL_NOT_ALLOWED) {
        break;
      }
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errorCode: urlFailureCode ?? "MEDIA_UPLOAD_FAILED",
      errors,
    };
  }
  return { ok: true, probed };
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
    const uniqueIds = [...new Set(mediaFileIds.map((id) => id.trim().toLowerCase()))];
    const client = supabase as ReelMediaLookupClient;
    const { data, error } = await client
      .from("media_files")
      .select("id, file_type, mime_type")
      .eq("user_id", userId)
      .in("id", uniqueIds);

    if (error) {
      console.error("preflightFacebookReelMedia lookup failed:", error.message || error);
      return {
        ok: false,
        status: 500,
        errorCode: "INTERNAL_ERROR",
        error: "Failed to verify media files.",
      };
    }

    const rows = Array.isArray(data) ? data : [];
    const foundIds = new Set(rows.map((row) => String(row.id).trim().toLowerCase()));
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
