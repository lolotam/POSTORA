export interface ReelVideoRow {
  file_type?: unknown;
  mime_type?: unknown;
  metadata?: unknown;
  current_object_version?: unknown;
}

export function isVideoMimeType(mime: unknown): boolean {
  if (typeof mime !== "string") return false;
  const bare = mime.split(";")[0].trim().toLowerCase();
  return bare.startsWith("video/") && bare !== "video/ogg" && bare !== "video/x-ogg";
}

/** Only existing library IDs may predate track inspection. Explicit negatives never expire into eligibility. */
export function isReelVideo(row: ReelVideoRow, source: "library" | "url" | "verified-bytes"): boolean {
  const kind = typeof row.file_type === "string" ? row.file_type.trim().toLowerCase() : "";
  if (kind !== "video" && (kind || source !== "verified-bytes")) return false;
  if (row.mime_type && !isVideoMimeType(row.mime_type)) return false;
  const meta = row.metadata;
  if (meta && typeof meta === "object" && ("video_track_confirmed" in meta || "video_track_version" in meta)) {
    return "video_track_confirmed" in meta && meta.video_track_confirmed === true &&
      "video_track_version" in meta && typeof meta.video_track_version === "number" &&
      meta.video_track_version > 0 && meta.video_track_version === row.current_object_version;
  }
  return source !== "url";
}
