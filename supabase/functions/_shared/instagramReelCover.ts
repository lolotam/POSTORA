/**
 * The cover of an Instagram Reel, in one contract for the browser and the worker.
 *
 * The browser picks the image, uploads it through the media upload path and stores
 * the public URL in the post metadata. The worker reads that URL back and sends it
 * on the Reel container only: a Story container and a Threads post never carry a
 * cover, because the cover belongs to the Reel.
 *
 * A missing or unusable cover is never a failure. The Reel is published without it.
 */

/** Meta's limit for a Reel cover image. */
export const REEL_COVER_MAX_BYTES = 8 * 1024 * 1024;

/** Meta accepts only these image formats for a Reel cover. */
export const REEL_COVER_ALLOWED_MIME_TYPES = ["image/jpeg", "image/png"] as const;

/** The metadata key the cover URL travels in. */
const REEL_COVER_METADATA_KEY = "instagram_cover_url";

/**
 * The cover URL the worker may send, or null when there is none to send.
 *
 * Only a public https URL can be fetched by Meta, so anything else is treated as
 * no cover at all: the Reel is published without it rather than failing.
 */
export function resolveReelCoverUrl(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  const raw = (metadata as Record<string, unknown>)[REEL_COVER_METADATA_KEY];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (!url.hostname) return null;
  // A URL with credentials would put a secret in the request body. Refuse it.
  if (url.username || url.password) return null;
  return trimmed;
}

/**
 * The kind of a media file: what the worker publishes it as.
 *
 * A row without a file type is judged by its MIME type, the same way the worker
 * has always judged it.
 */
export function mediaKind(file: { file_type?: string | null; mime_type?: string | null } | null | undefined): string {
  if (!file) return "image";
  return file.file_type || (file.mime_type?.startsWith("video/") ? "video" : "image");
}

/**
 * Whether the post is published as a Reel.
 *
 * Meta publishes a video as a Reel, and the worker decides by the FIRST media
 * file: a post whose first file is an image is published as an image or a
 * carousel, even when a later file is a video. The cover belongs to the Reel,
 * so it is offered only where a Reel will really be published.
 *
 * The browser asks the same question with the same function, so the two cannot
 * drift apart.
 */
export function publishesAsReel(firstMediaKind: string | null | undefined): boolean {
  return firstMediaKind === "video";
}

/**
 * Whether the post goes to the Story and nowhere else.
 *
 * A Story-only post returns before the Reel path, so it has no Reel and no
 * Reel cover.
 */
export function isStoryOnlyInstagramPost(postTypes: readonly string[] | null | undefined): boolean {
  if (!Array.isArray(postTypes) || postTypes.length !== 1) return false;
  return postTypes[0] === "story";
}
