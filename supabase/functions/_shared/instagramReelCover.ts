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
