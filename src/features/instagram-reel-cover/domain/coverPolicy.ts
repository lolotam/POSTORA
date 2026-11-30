/**
 * The rules the browser applies to a chosen Reel cover image.
 *
 * Meta takes the cover of a Reel as a JPEG or PNG of at most 8 MB. The limits
 * themselves live in the shared contract, so the browser and the worker agree
 * on them instead of each keeping a copy.
 *
 * The file type is read from the bytes, not from the name or the MIME type the
 * browser reports: the picker and the upload endpoint have to agree on what
 * the file is, or the cover is uploaded as one thing and published as another.
 */

import {
  isStoryOnlyInstagramPost,
  publishesAsReel,
  REEL_COVER_ALLOWED_MIME_TYPES,
  REEL_COVER_MAX_BYTES,
} from "../../../../supabase/functions/_shared/instagramReelCover";

/** Why a chosen file cannot be a Reel cover. */
export type ReelCoverRejection = "type" | "size";

/** The image formats Meta accepts for a cover, as the uploader names them. */
export type CoverImageKind = "jpeg" | "png";

export interface ReelCoverCandidate {
  name: string;
  type: string;
  size: number;
}

/** The file name the uploader sends, so the stored object carries the right extension. */
const COVER_FILE_EXTENSION: Record<CoverImageKind, string> = {
  jpeg: "jpg",
  png: "png",
};

/** The bytes every image header starts with. */
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startsWith(bytes: Uint8Array, signature: number[]): boolean {
  if (bytes.length < signature.length) return false;
  return signature.every((byte, index) => bytes[index] === byte);
}

/**
 * The image kind the bytes really are, or null when the file is neither a JPEG
 * nor a PNG.
 *
 * The name and the MIME type the browser reports are not trusted: a renamed
 * file is refused here rather than after it has been uploaded.
 */
export function sniffCoverImageKind(bytes: Uint8Array): CoverImageKind | null {
  if (startsWith(bytes, PNG_SIGNATURE)) return "png";
  if (startsWith(bytes, JPEG_SIGNATURE)) return "jpeg";
  return null;
}

/** The MIME type the uploader sends for a sniffed kind. */
export function coverImageMimeType(kind: CoverImageKind): string {
  return kind === "png" ? "image/png" : "image/jpeg";
}

/** The file name the uploader sends for a sniffed kind. */
export function coverImageFileName(originalName: string, kind: CoverImageKind): string {
  const base = originalName.replace(/\.[^.]*$/, "") || "cover";
  return `${base}.${COVER_FILE_EXTENSION[kind]}`;
}

/**
 * The reason a file cannot be a Reel cover, or null when it can.
 *
 * The type is the sniffed one, so a file the browser mislabelled is judged by
 * what it is.
 */
export function reelCoverRejection(
  file: ReelCoverCandidate,
  sniffedKind: CoverImageKind | null,
): ReelCoverRejection | null {
  if (!sniffedKind) return "type";
  if (!(REEL_COVER_ALLOWED_MIME_TYPES as readonly string[]).includes(coverImageMimeType(sniffedKind))) {
    return "type";
  }
  if (file.size > REEL_COVER_MAX_BYTES) return "size";
  return null;
}

/**
 * Whether the worker will publish the post as a Reel.
 *
 * The same question the worker asks, with the same answer: the first media
 * file decides, so a post that starts with an image is a carousel even when a
 * later file is a video.
 */
export function publishesAsInstagramReel(mediaKinds: readonly string[]): boolean {
  return publishesAsReel(mediaKinds[0]);
}

/**
 * Whether the post may carry a Reel cover.
 *
 * A cover is the picture of one video: a post with more media than that has no
 * single picture to cover, and the worker would publish only the first of them
 * as the Reel.
 */
export function allowsReelCover(mediaKinds: readonly string[]): boolean {
  return mediaKinds.length === 1 && mediaKinds[0] === "video";
}

export { isStoryOnlyInstagramPost };
