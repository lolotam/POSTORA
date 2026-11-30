/**
 * The rules the browser applies to a chosen Reel cover image.
 *
 * Meta takes the cover of a Reel as a JPEG or PNG of at most 8 MB. The limits
 * themselves live in the shared contract, so the browser and the worker agree
 * on them instead of each keeping a copy.
 */

import {
  REEL_COVER_ALLOWED_MIME_TYPES,
  REEL_COVER_MAX_BYTES,
} from "../../../../supabase/functions/_shared/instagramReelCover";
import { extensionOfName } from "@/lib/mediaTypes";

/** Why a chosen file cannot be a Reel cover. */
export type ReelCoverRejection = "type" | "size";

export interface ReelCoverCandidate {
  name: string;
  type: string;
  size: number;
}

/** The JPEG extensions a file without a MIME type may still have. */
const JPEG_EXTENSIONS = ["jpg", "jpeg"];

/**
 * The reason a file cannot be a Reel cover, or null when it can.
 *
 * A file the browser cannot type (no MIME type) is judged by its extension, so a
 * renamed JPEG is not refused for a reason the creator cannot see.
 */
export function reelCoverRejection(file: ReelCoverCandidate): ReelCoverRejection | null {
  const mime = file.type.split(";")[0].trim().toLowerCase();
  const extension = extensionOfName(file.name).toLowerCase();
  const allowed = mime
    ? (REEL_COVER_ALLOWED_MIME_TYPES as readonly string[]).includes(mime)
    : JPEG_EXTENSIONS.includes(extension) || extension === "png";
  if (!allowed) return "type";
  if (file.size > REEL_COVER_MAX_BYTES) return "size";
  return null;
}
