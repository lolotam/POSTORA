import {
  extensionOfName,
  mediaTypeForFileName,
  mediaTypeForMime,
  originalBasename,
  type MediaKind,
} from "../_shared/mediaTypes.ts";

export type RelayFileType = "image" | "video" | "gif" | "document" | "audio";

function relayFileType(kind: MediaKind, mime: string): RelayFileType {
  if (mime === "image/gif") return "gif";
  if (kind === "video") return "video";
  if (kind === "audio") return "audio";
  if (kind === "document" || kind === "archive") return "document";
  return "image";
}

function hasUrlPathBasename(rawName: string): boolean {
  if (!/^https?:\/\//i.test(rawName)) return true;
  try {
    return new URL(rawName).pathname.split("/").filter(Boolean).length > 0;
  } catch {
    return false;
  }
}

function stripControlChars(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    out += ch;
  }
  return out;
}

function sanitizeExtensionFreeStem(rawName: string): string | null {
  const trimmed = rawName.trim();
  if (!trimmed || !hasUrlPathBasename(trimmed)) return null;
  const base = originalBasename(trimmed);
  const explicit = extensionOfName(base);
  const withoutExt = explicit ? base.slice(0, -(explicit.length + 1)) : base;
  // Strip control characters and collapse dots so multi-dot extensionless URLs
  // (e.g. "asset.v1.bin" -> "asset_v1") never leak an unsupported extension to uploadPolicy.
  const cleaned = stripControlChars(withoutExt).replace(/\.+/g, "_").trim();
  if (!cleaned || !/[\p{L}\p{N}]/u.test(cleaned)) return null;
  return cleaned;
}

function deterministicFallbackId(rawName: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < rawName.length; i++) {
    hash ^= rawName.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `url_${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * Name the file the upload function will classify. A supported extension is
 * kept. Anything else is replaced from the content type (when
 * `synthesizeExtension` is true), or converted to a deterministic extension-free
 * basename/hash (when `synthesizeExtension` is false), so URL retries keep
 * identical `original_filename` values for deduplication while never leaking an
 * unsupported extension such as `.bin`.
 */
export function relayUploadTarget(
  sourceName: string,
  contentType?: string | null,
  idPart?: string,
  options: { synthesizeExtension?: boolean } = {},
): { fileName: string; fileType: RelayFileType } {
  const synthesizeExtension = options.synthesizeExtension ?? true;
  const trimmed = sourceName.trim();
  const base = trimmed ? originalBasename(trimmed) : "";
  const named = base ? mediaTypeForFileName(base) : null;
  const fromMime = mediaTypeForMime(contentType);
  if (named && (!synthesizeExtension || !fromMime || named.mime === fromMime.entry.mime)) {
    return { fileName: base, fileType: relayFileType(named.kind, named.mime) };
  }
  const fallbackId = idPart?.trim()
    ? idPart.trim().replace(/\.+/g, "_")
    : (trimmed ? deterministicFallbackId(trimmed) : "file");
  if (!synthesizeExtension) {
    const stem = sanitizeExtensionFreeStem(trimmed);
    return {
      fileName: stem ?? fallbackId,
      fileType: fromMime ? relayFileType(fromMime.entry.kind, fromMime.entry.mime) : "image",
    };
  }
  const explicit = extensionOfName(base);
  const stem = explicit ? base.slice(0, -(explicit.length + 1)) || fallbackId : (base || fallbackId);
  if (fromMime) {
    return {
      fileName: `${stem}.${fromMime.ext}`,
      fileType: relayFileType(fromMime.entry.kind, fromMime.entry.mime),
    };
  }
  return { fileName: stem, fileType: "image" };
}
