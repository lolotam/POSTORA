export interface ReelVideoRow {
  file_type?: unknown;
  mime_type?: unknown;
  metadata?: unknown;
  current_object_version?: unknown;
  storage_bucket?: unknown;
}

export function isVideoMimeType(mime: unknown): boolean {
  if (typeof mime !== "string") return false;
  const bare = mime.split(";")[0].trim().toLowerCase();
  return bare.startsWith("video/") && bare !== "video/ogg" && bare !== "video/x-ogg";
}

function hasVideoTrackEvidence(metadata: unknown): metadata is Record<string, unknown> {
  return metadata !== null && typeof metadata === "object" && !Array.isArray(metadata) &&
    ("video_track_confirmed" in metadata || "video_track_version" in metadata);
}

function currentVideoTrackEvidence(metadata: Record<string, unknown>, version: unknown): boolean | null {
  const evidenceVersion = metadata.video_track_version;
  return typeof metadata.video_track_confirmed === "boolean" &&
      typeof evidenceVersion === "number" && Number.isInteger(evidenceVersion) &&
      evidenceVersion > 0 && evidenceVersion === version
    ? metadata.video_track_confirmed
    : null;
}

export function renameVideoTrackMetadata(
  metadata: unknown,
  currentVersion: unknown,
  nextVersion: number,
): Record<string, unknown> | undefined {
  if (!hasVideoTrackEvidence(metadata)) return undefined;
  const confirmed = currentVideoTrackEvidence(metadata, currentVersion);
  if (confirmed !== null) {
    return { ...metadata, video_track_confirmed: confirmed, video_track_version: nextVersion };
  }
  // Removing both keys would turn stale evidence into an eligible legacy library row.
  const updated = { ...metadata, video_track_confirmed: null } as Record<string, unknown>;
  delete updated.video_track_version;
  return updated;
}

/** Only existing library IDs may predate track inspection. Explicit negatives never expire into eligibility. */
export function isReelVideo(row: ReelVideoRow, source: "library" | "url" | "verified-bytes"): boolean {
  const kind = typeof row.file_type === "string" ? row.file_type.trim().toLowerCase() : "";
  if (kind !== "video" && (kind || source !== "verified-bytes")) return false;
  if (row.mime_type && !isVideoMimeType(row.mime_type)) return false;
  if (hasVideoTrackEvidence(row.metadata)) {
    return (row.storage_bucket === "cloudinary" || row.storage_bucket === "openinary") &&
      currentVideoTrackEvidence(row.metadata, row.current_object_version) === true;
  }
  return source !== "url";
}
