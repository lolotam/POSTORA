import {
  MEDIA_DECODED_BYTE_CAP,
  MEDIA_JSON_BODY_BYTE_CAP,
  MEDIA_TYPES,
  dedupeEligible,
  extensionOfName,
  isExcludedExtension,
  mediaTypeForMime,
  originalBasename,
  type MediaKind,
  type MediaTypeEntry,
} from "../_shared/mediaTypes.ts";
import { sniffMediaBytes } from "../_shared/base64Media.ts";
import { extensionForBytes, extensionForContentType } from "../_shared/openinary.ts";

export { MEDIA_DECODED_BYTE_CAP, MEDIA_JSON_BODY_BYTE_CAP };

const ACCEPTED_FILE_TYPES = new Set(["image", "video", "gif", "raw", "document", "audio"]);

export function isAdvertisedBodyTooLarge(contentLength: string | null, maxBytes = MEDIA_JSON_BODY_BYTE_CAP): boolean {
  const advertised = Number(contentLength || "");
  return Number.isFinite(advertised) && advertised > maxBytes;
}

export class BodyTooLargeError extends Error {
  constructor() {
    super("Upload body exceeds the 14 MB limit");
    this.name = "BodyTooLargeError";
  }
}

export interface ResolvedUpload {
  ext: string;
  entry: MediaTypeEntry;
  originalFilename: string;
}

export type UploadResolution =
  | { ok: true; upload: ResolvedUpload }
  | { ok: false; error: string; extension: string };

/** Read the JSON body, aborting once the byte cap is passed and before JSON.parse. */
export async function readJsonBodyCapped(req: Request, maxBytes = MEDIA_JSON_BODY_BYTE_CAP): Promise<unknown> {
  const reader = req.body?.getReader();
  if (!reader) {
    const text = await req.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) throw new BodyTooLargeError();
    return JSON.parse(text);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.byteLength) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* the cap already failed the request */ }
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(merged));
}

export function estimateBase64DecodedBytes(fileData: string): number {
  const payload = fileData.includes(",") ? fileData.split(",")[1] : fileData;
  const cleaned = payload.replace(/\s/g, "");
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

export function isAcceptedFileType(fileType: string): boolean {
  return ACCEPTED_FILE_TYPES.has(fileType);
}

function legacyExtension(fileType: string): string | null {
  if (fileType === "gif") return "gif";
  if (fileType === "video") return "mp4";
  if (fileType === "image") return "jpg";
  return null;
}

function entryForExtension(extension: string): MediaTypeEntry | null {
  if (!extension || isExcludedExtension(extension)) return null;
  return MEDIA_TYPES[extension] ?? null;
}

const GENERIC_HEIF_EXTENSIONS = new Set(["heif", "heic", "avif"]);

type SniffResolution =
  | { ok: true; upload: ResolvedUpload; ambiguousBrand?: boolean }
  | { ok: false; error: string; extension: string };

function resolveFromSniffedBytes(bytes?: Uint8Array | null): SniffResolution | null {
  if (!bytes) return null;
  const sniffedExt = extensionForBytes(bytes);
  if (sniffedExt) {
    const entry = entryForExtension(sniffedExt);
    if (entry) return { ok: true, upload: { ext: sniffedExt, entry, originalFilename: "" } };
  }
  const sniffedMedia = sniffMediaBytes(bytes);
  if (!sniffedMedia) return null;
  if (isExcludedExtension(sniffedMedia.extension)) {
    return {
      ok: false,
      extension: sniffedMedia.extension,
      error: `This file type is not allowed (.${sniffedMedia.extension})`,
    };
  }
  const entry = entryForExtension(sniffedMedia.extension);
  if (!entry) return null;
  return {
    ok: true,
    upload: { ext: sniffedMedia.extension, entry, originalFilename: "" },
    ambiguousBrand: sniffedMedia.ambiguousBrand,
  };
}

function resolveFromContentType(contentType?: string | null): ResolvedUpload | null {
  const fromHeader = extensionForContentType(contentType ?? null);
  const headerEntry = fromHeader ? entryForExtension(fromHeader) : null;
  if (headerEntry && fromHeader) {
    return { ext: fromHeader, entry: headerEntry, originalFilename: "" };
  }
  const fromMime = mediaTypeForMime(contentType);
  if (fromMime && !isExcludedExtension(fromMime.ext)) {
    return { ext: fromMime.ext, entry: fromMime.entry, originalFilename: "" };
  }
  return null;
}

function resolveGenericHeifExternal(
  byBytes: { ext: string; entry: MediaTypeEntry },
  originalFilename: string,
  contentType?: string | null,
): ResolvedUpload {
  const byHeader = resolveFromContentType(contentType);
  if (byHeader && GENERIC_HEIF_EXTENSIONS.has(byHeader.ext)) {
    return { ...byHeader, originalFilename };
  }
  const explicit = extensionOfName(originalFilename);
  if (explicit && GENERIC_HEIF_EXTENSIONS.has(explicit) && MEDIA_TYPES[explicit]) {
    return { ext: explicit, entry: MEDIA_TYPES[explicit], originalFilename };
  }
  return { ...byBytes, originalFilename };
}

/**
 * Classify an upload. For direct user uploads, an explicit extension wins.
 * For external URL ingestion (`isExternalUrl: true`), actual GET bytes and
 * GET Content-Type identifying a valid image/video take precedence over any
 * misleading URL path suffix or HEAD redirect hint.
 */
export function resolveUpload(input: {
  fileName: string;
  fileType: string;
  bytes?: Uint8Array | null;
  contentType?: string | null;
  isExternalUrl?: boolean;
}): UploadResolution {
  const originalFilename = originalBasename(input.fileName);

  if (input.isExternalUrl) {
    const byBytes = resolveFromSniffedBytes(input.bytes);
    if (byBytes) {
      if (!byBytes.ok) return byBytes;
      if (byBytes.ambiguousBrand) {
        return {
          ok: true,
          upload: resolveGenericHeifExternal(byBytes.upload, originalFilename, input.contentType),
        };
      }
      if (byBytes.upload.entry.kind === "image" || byBytes.upload.entry.kind === "video") {
        return { ok: true, upload: { ...byBytes.upload, originalFilename } };
      }
    }
    const byHeader = resolveFromContentType(input.contentType);
    if (byHeader && (byHeader.entry.kind === "image" || byHeader.entry.kind === "video")) {
      return { ok: true, upload: { ...byHeader, originalFilename } };
    }
  }

  const explicit = extensionOfName(originalFilename);
  if (explicit) {
    if (isExcludedExtension(explicit) || !MEDIA_TYPES[explicit]) {
      return { ok: false, extension: explicit, error: `This file type is not allowed (.${explicit})` };
    }
    return { ok: true, upload: { ext: explicit, entry: MEDIA_TYPES[explicit], originalFilename } };
  }

  const byBytes = resolveFromSniffedBytes(input.bytes);
  if (byBytes) {
    if (!byBytes.ok) return byBytes;
    if (byBytes.ambiguousBrand) {
      return {
        ok: true,
        upload: resolveGenericHeifExternal(byBytes.upload, originalFilename, input.contentType),
      };
    }
    return { ok: true, upload: { ...byBytes.upload, originalFilename } };
  }

  const byHeader = resolveFromContentType(input.contentType);
  if (byHeader) {
    return { ok: true, upload: { ...byHeader, originalFilename } };
  }

  const fallback = legacyExtension(input.fileType);
  const fallbackEntry = fallback ? MEDIA_TYPES[fallback] : null;
  if (fallback && fallbackEntry) {
    return { ok: true, upload: { ext: fallback, entry: fallbackEntry, originalFilename } };
  }

  return { ok: false, extension: "", error: "This file type is not allowed" };
}

export function limitProvidersForKind(kind: MediaKind, attempted: string[], required: string[]): { attempted: string[]; required: string[] } {
  if (kind === "image" || kind === "video") {
    return { attempted: [...attempted], required: [...required] };
  }
  return {
    attempted: attempted.filter((provider) => provider === "openinary"),
    required: required.filter((provider) => provider === "openinary"),
  };
}

export interface DuplicateMatchTarget {
  kind: MediaKind;
  size: number | null;
  mimeType: string;
  storedFileType?: string;
}

export interface DuplicateCandidate {
  id: string;
  file_size: number | null;
  file_type?: string | null;
  mime_type?: string | null;
}

export function matchingDuplicateId(
  target: DuplicateMatchTarget,
  candidates: DuplicateCandidate[],
): string | null {
  if (!dedupeEligible(target.kind) || target.size === null) return null;
  const expectedType = target.storedFileType ?? target.kind;
  const expectedMime = target.mimeType.trim().toLowerCase();
  return candidates.find((candidate) =>
    candidate.file_size === target.size &&
    candidate.file_type === expectedType &&
    typeof candidate.mime_type === "string" &&
    candidate.mime_type.trim().toLowerCase() === expectedMime
  )?.id ?? null;
}
