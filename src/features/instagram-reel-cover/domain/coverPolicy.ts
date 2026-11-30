/**
 * The rules the browser applies to a chosen Reel cover image.
 *
 * Meta takes the cover of a Reel as a JPEG or PNG of at most 8 MB. The limits
 * themselves live in the shared contract, so the browser and the worker agree
 * on them instead of each keeping a copy.
 */

import {
  publishesAsReel,
  REEL_COVER_ALLOWED_MIME_TYPES,
  REEL_COVER_MAX_BYTES,
} from "../../../../supabase/functions/_shared/instagramReelCover";
import { extensionOfName, mediaTypeForMime } from "@/lib/mediaTypes";

/** Why a chosen file cannot be a Reel cover. */
export type ReelCoverRejection = "type" | "size";

export interface ReelCoverCandidate {
  name: string;
  type: string;
  size: number;
}

/** The extensions a cover image may have. */
const COVER_EXTENSIONS = ["jpg", "jpeg", "png"];

/**
 * Whether the file may be a Reel cover.
 *
 * A type the browser knows is judged by that type: `image/jpg` and
 * `image/pjpeg` are the JPEG under another name. A type it does not know is
 * judged by the extension, so a file the browser could not type is not refused
 * for a reason the creator cannot see.
 */
function isCoverImage(file: ReelCoverCandidate): boolean {
  const mime = file.type.split(";")[0].trim().toLowerCase();
  const typed = mediaTypeForMime(mime);
  if (typed) {
    return (REEL_COVER_ALLOWED_MIME_TYPES as readonly string[]).includes(typed.entry.mime);
  }
  return COVER_EXTENSIONS.includes(extensionOfName(file.name).toLowerCase());
}

/**
 * The reason a file cannot be a Reel cover, or null when it can.
 */
export function reelCoverRejection(file: ReelCoverCandidate): ReelCoverRejection | null {
  if (!isCoverImage(file)) return "type";
  if (file.size > REEL_COVER_MAX_BYTES) return "size";
  return null;
}

/**
 * Whether the worker will publish this post as a Reel.
 *
 * The same question the worker asks, with the same answer: the first media
 * file decides, so a post that starts with an image is a carousel even when a
 * later file is a video. The cover belongs to the Reel, so it is offered only
 * where a Reel will really be published.
 */
export function publishesAsInstagramReel(files: Array<{ fileType: string }>): boolean {
  const first = files[0];
  return publishesAsReel(first ? { file_type: first.fileType } : null);
}
