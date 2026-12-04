// Turning whatever a client called "base64" into the one shape the uploader accepts.
//
// `uploadFileFromBase64` requires a full data URL. The MCP tool's own description promises
// "data URL or raw base64", and an LLM client handed a file has no reason to know the
// difference -- so raw payloads arrived and were rejected with a format error that read
// like the image was corrupt. Sniffing the type is what lets the documented contract be
// true instead of aspirational.

/** Longest prefix we decode for magic-number and container-header sniffing. */
const SNIFF_BYTES = 64;
/** Bounded ceiling when decoding a base64 payload to inspect container track tables. */
const MAX_CONTAINER_INSPECT_BASE64_CHARS = 20 * 1024 * 1024;
const MAX_CONTAINER_ELEMENTS = 4096;
const MAX_CONTAINER_DEPTH = 12;

export type MediaByteCategory = "image" | "video" | "audio" | "ogg";

export interface SniffedMediaSignature {
  mimeType: string;
  extension: string;
  category: MediaByteCategory;
  /** True when the container brand (e.g. ISO-BMFF mif1/msf1) spans multiple image subtypes. */
  ambiguousBrand?: boolean;
}

export type ContainerTrackInspection = "video" | "no_video" | "unknown";

interface Signature {
  mimeType: string;
  extension: string;
  category: MediaByteCategory;
  /** Bytes that must match, or null for a byte at that offset we do not constrain. */
  magic: (number | null)[];
  offset?: number;
}

// Image, video, and container signatures used across base64 intake and URL byte sniffing.
const SIGNATURES: Signature[] = [
  { mimeType: "image/png", extension: "png", category: "image", magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { mimeType: "image/jpeg", extension: "jpg", category: "image", magic: [0xff, 0xd8, 0xff] },
  { mimeType: "image/gif", extension: "gif", category: "image", magic: [0x47, 0x49, 0x46, 0x38] },
  { mimeType: "image/vnd.adobe.photoshop", extension: "psd", category: "image", magic: [0x38, 0x42, 0x50, 0x53] },
  // RIFF....WEBP -- the four size bytes in between are the payload length, not a constant.
  {
    mimeType: "image/webp",
    extension: "webp",
    category: "image",
    magic: [0x52, 0x49, 0x46, 0x46, null, null, null, null, 0x57, 0x45, 0x42, 0x50],
  },
  // RIFF....WAVE -- audio WAV container, kept distinct from WEBP and AVI.
  {
    mimeType: "audio/wav",
    extension: "wav",
    category: "audio",
    magic: [0x52, 0x49, 0x46, 0x46, null, null, null, null, 0x57, 0x41, 0x56, 0x45],
  },
  // RIFF....AVI  -- checked so disguised AVI blobs are caught as video rather than image.
  {
    mimeType: "video/x-msvideo",
    extension: "avi",
    category: "video",
    magic: [0x52, 0x49, 0x46, 0x46, null, null, null, null, 0x41, 0x56, 0x49, 0x20],
  },
  { mimeType: "video/webm", extension: "webm", category: "video", magic: [0x1a, 0x45, 0xdf, 0xa3] },
  { mimeType: "audio/mpeg", extension: "mp3", category: "audio", magic: [0x49, 0x44, 0x33] },
  { mimeType: "audio/ogg", extension: "ogg", category: "ogg", magic: [0x4f, 0x67, 0x67, 0x53] },
];

const FTYP_MAGIC = [0x66, 0x74, 0x79, 0x70];
const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx"]);
const HEIF_GENERIC_BRANDS = new Set(["mif1", "msf1"]);
const AVIF_BRANDS = new Set(["avif", "avis"]);
const AUDIO_MP4_BRANDS = new Set(["M4A ", "M4B ", "M4P "]);
const OGG_AUDIO_CODEC_MAGICS: number[][] = [
  [0x01, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73], // \x01vorbis
  [0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], // OpusHead
  [0x7f, 0x46, 0x4c, 0x41, 0x43], // \x7fFLAC
  [0x53, 0x70, 0x65, 0x65, 0x78, 0x20, 0x20, 0x20], // Speex   
];

const MIME_ALIASES: Readonly<Record<string, string>> = {
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
  "image/x-png": "image/png",
  "image/x-webp": "image/webp",
  "image/x-photoshop": "image/vnd.adobe.photoshop",
  "image/photoshop": "image/vnd.adobe.photoshop",
  "image/psd": "image/vnd.adobe.photoshop",
  "video/x-msvideo": "video/x-msvideo",
  "video/avi": "video/x-msvideo",
  "video/msvideo": "video/x-msvideo",
  "video/x-matroska": "video/x-matroska",
  "video/matroska": "video/x-matroska",
  "video/x-m4v": "video/mp4",
  "audio/mp3": "audio/mpeg",
  "audio/mpeg3": "audio/mpeg",
  "audio/x-mpeg": "audio/mpeg",
  "audio/x-mp3": "audio/mpeg",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/vnd.wave": "audio/wav",
  "audio/x-m4a": "audio/mp4",
  "audio/m4a": "audio/mp4",
  "audio/x-ogg": "audio/ogg",
  "audio/x-matroska": "audio/x-matroska",
  "audio/matroska": "audio/x-matroska",
};

const OGG_AUDIO_MIMES = new Set(["audio/ogg", "audio/opus", "audio/vorbis"]);
const GENERIC_HEIF_MIMES = new Set(["image/heif", "image/heic", "image/avif"]);
const DATA_URL = /^data:([^;,]+);base64,(.+)$/s;

function canonicalizeMime(rawMime: string): string {
  const bare = rawMime.split(";")[0].trim().toLowerCase();
  return MIME_ALIASES[bare] ?? bare;
}

/**
 * Decodes the WHOLE payload, not just the sniffing prefix.
 *
 * `data:image/png;base64,%%%%` has a valid header and a non-empty body, so a header-only
 * check calls it good and the garbage travels to Cloudinary, which fails with a message
 * about its own internals rather than about the caller's input. Failing here says what is
 * actually wrong, and the payloads are single media files rather than anything where
 * decoding twice is a cost worth avoiding.
 */
function isDecodableBase64(payload: string): boolean {
  try {
    atob(payload);
    return true;
  } catch {
    return false;
  }
}

function decodePrefix(payload: string): Uint8Array | null {
  // 4 base64 chars carry 3 bytes, so this is the smallest slice covering SNIFF_BYTES.
  const head = payload.slice(0, Math.ceil(SNIFF_BYTES / 3) * 4);
  try {
    const binary = atob(head);
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function decodePayloadBytes(payload: string): Uint8Array | null {
  if (payload.length > MAX_CONTAINER_INSPECT_BASE64_CHARS) return null;
  try {
    const binary = atob(payload);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function matches(bytes: Uint8Array, magic: (number | null)[], offset = 0): boolean {
  if (bytes.length < offset + magic.length) return false;
  return magic.every((byte, i) => byte === null || bytes[offset + i] === byte);
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[offset + i]);
  }
  return out;
}

function isOggAudioOnlyStream(bytes: Uint8Array): boolean {
  if (bytes.length < 28 || !matches(bytes, [0x4f, 0x67, 0x67, 0x53])) return false;
  const payloadOffset = 27 + bytes[26];
  if (bytes.length < payloadOffset + 5) return false;
  return OGG_AUDIO_CODEC_MAGICS.some((magic) => matches(bytes, magic, payloadOffset));
}

function readEbmlVintWidth(firstByte: number, maxWidth: number): number {
  if (firstByte === 0) return 0;
  for (let i = 0; i < maxWidth; i++) {
    if ((firstByte & (0x80 >> i)) !== 0) return i + 1;
  }
  return 0;
}

function readEbmlElementId(
  bytes: Uint8Array,
  offset: number,
  end: number,
): { id: number; nextOffset: number } | null {
  if (offset >= end) return null;
  const width = readEbmlVintWidth(bytes[offset], 4);
  if (!width || offset + width > end) return null;
  let id = 0;
  for (let i = 0; i < width; i++) {
    id = id * 256 + bytes[offset + i];
  }
  return { id, nextOffset: offset + width };
}

function readEbmlDataSize(
  bytes: Uint8Array,
  offset: number,
  end: number,
): { size: number | null; nextOffset: number } | null {
  if (offset >= end) return null;
  const width = readEbmlVintWidth(bytes[offset], 8);
  if (!width || offset + width > end) return null;
  const firstMask = (1 << (8 - width)) - 1;
  const firstVal = bytes[offset] & firstMask;
  let allOnes = firstVal === firstMask;
  let size = firstVal;
  for (let i = 1; i < width; i++) {
    const b = bytes[offset + i];
    if (b !== 0xff) allOnes = false;
    size = size * 256 + b;
    if (!Number.isSafeInteger(size)) return null;
  }
  return { size: allOnes ? null : size, nextOffset: offset + width };
}

function readEbmlDocType(bytes: Uint8Array): string | null {
  if (!matches(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return null;
  const headerId = readEbmlElementId(bytes, 0, bytes.length);
  const headerSize = headerId ? readEbmlDataSize(bytes, headerId.nextOffset, bytes.length) : null;
  if (!headerSize) return null;
  const headerEnd = headerSize.size === null
    ? bytes.length
    : Math.min(bytes.length, headerSize.nextOffset + headerSize.size);
  let pos = headerSize.nextOffset;
  let count = 0;
  while (pos < headerEnd && count++ < 64) {
    const id = readEbmlElementId(bytes, pos, headerEnd);
    if (!id) break;
    const sz = readEbmlDataSize(bytes, id.nextOffset, headerEnd);
    if (!sz || sz.size === null) break;
    const dataEnd = Math.min(headerEnd, sz.nextOffset + sz.size);
    if (id.id === 0x4282 && dataEnd > sz.nextOffset) {
      return readAscii(bytes, sz.nextOffset, dataEnd - sz.nextOffset).replace(/\0+$/, "").toLowerCase();
    }
    pos = dataEnd;
  }
  return null;
}

function inspectEbmlTracks(
  bytes: Uint8Array,
  start: number,
  end: number,
  state: { sawTracks: boolean; sawVideo: boolean; budget: number },
  depth: number,
): void {
  if (depth > MAX_CONTAINER_DEPTH || state.sawVideo) return;
  let pos = start;
  while (pos < end && state.budget > 0 && !state.sawVideo) {
    state.budget--;
    const id = readEbmlElementId(bytes, pos, end);
    if (!id) break;
    const sz = readEbmlDataSize(bytes, id.nextOffset, end);
    if (!sz) break;
    const elemEnd = sz.size === null ? end : Math.min(end, sz.nextOffset + sz.size);
    if (id.id === 0x18538067 || id.id === 0x1654ae6b || id.id === 0xae) {
      if (id.id === 0x1654ae6b) state.sawTracks = true;
      inspectEbmlTracks(bytes, sz.nextOffset, elemEnd, state, depth + 1);
    } else if (id.id === 0x83 && depth > 0 && elemEnd > sz.nextOffset) {
      let trackType = 0;
      for (let i = sz.nextOffset; i < elemEnd; i++) {
        trackType = trackType * 256 + bytes[i];
      }
      if (trackType === 1) {
        state.sawVideo = true;
        return;
      }
    }
    if (sz.size === null || elemEnd <= pos) break;
    pos = elemEnd;
  }
}

function inspectIsoBmffTracks(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
  state: { sawMoov: boolean; sawVideo: boolean; budget: number },
  depth: number,
): void {
  if (depth > MAX_CONTAINER_DEPTH || state.sawVideo) return;
  let pos = start;
  while (pos + 8 <= end && state.budget > 0 && !state.sawVideo) {
    state.budget--;
    const size32 = view.getUint32(pos, false);
    const type = readAscii(bytes, pos + 4, 4);
    let headerSize = 8;
    let boxSize: number;
    if (size32 === 0) {
      boxSize = end - pos;
    } else if (size32 === 1) {
      if (pos + 16 > end) break;
      const large = Number(view.getBigUint64(pos + 8, false));
      if (!Number.isSafeInteger(large) || large < 16) break;
      headerSize = 16;
      boxSize = large;
    } else if (size32 < 8) {
      break;
    } else {
      boxSize = size32;
    }

    const boxEnd = Math.min(end, pos + boxSize);
    const payloadStart = pos + headerSize;
    if (boxEnd <= pos || payloadStart > boxEnd) break;

    if (type === "moov" || type === "trak" || type === "mdia") {
      if (type === "moov") state.sawMoov = true;
      inspectIsoBmffTracks(bytes, view, payloadStart, boxEnd, state, depth + 1);
    } else if (type === "hdlr" && payloadStart + 12 <= boxEnd) {
      // FullBox (4 bytes version/flags) + pre_defined (4 bytes) + handler_type (4 bytes).
      const handlerType = readAscii(bytes, payloadStart + 8, 4);
      if (handlerType === "vide") {
        state.sawVideo = true;
        return;
      }
    }
    pos = boxEnd;
  }
}

function inspectRiffAviTracks(bytes: Uint8Array): ContainerTrackInspection {
  if (bytes.length < 12) return "unknown";
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sawHdrl = false;
  let sawVideo = false;
  let budget = MAX_CONTAINER_ELEMENTS;

  const walkList = (start: number, end: number, depth: number) => {
    if (depth > MAX_CONTAINER_DEPTH || sawVideo) return;
    let pos = start;
    while (pos + 8 <= end && budget > 0 && !sawVideo) {
      budget--;
      const id = readAscii(bytes, pos, 4);
      const size = view.getUint32(pos + 4, true);
      const payloadStart = pos + 8;
      const chunkEnd = Math.min(end, payloadStart + size);
      if (id === "LIST" && payloadStart + 4 <= chunkEnd) {
        const listType = readAscii(bytes, payloadStart, 4);
        if (listType === "hdrl") sawHdrl = true;
        if (listType === "hdrl" || listType === "strl") {
          walkList(payloadStart + 4, chunkEnd, depth + 1);
        }
      } else if (id === "strh" && payloadStart + 4 <= chunkEnd) {
        if (readAscii(bytes, payloadStart, 4) === "vids") {
          sawVideo = true;
          return;
        }
      }
      const paddedNext = payloadStart + size + (size & 1);
      if (paddedNext <= pos) break;
      pos = paddedNext;
    }
  };

  walkList(12, bytes.length, 0);
  if (sawVideo) return "video";
  return sawHdrl ? "no_video" : "unknown";
}

/**
 * Inspects container track metadata within `bytes` using a bounded parser for
 * ISO-BMFF (MP4/MOV), EBML (WebM/Matroska), and RIFF AVI containers.
 */
export function inspectVideoContainerTrack(bytes: Uint8Array): ContainerTrackInspection {
  const sniffed = sniffMediaBytes(bytes);
  if (!sniffed || sniffed.category !== "video") return "no_video";

  if (matches(bytes, FTYP_MAGIC, 4)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const state = { sawMoov: false, sawVideo: false, budget: MAX_CONTAINER_ELEMENTS };
    inspectIsoBmffTracks(bytes, view, 0, bytes.length, state, 0);
    if (state.sawVideo) return "video";
    return state.sawMoov ? "no_video" : "unknown";
  }

  if (matches(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
    const state = { sawTracks: false, sawVideo: false, budget: MAX_CONTAINER_ELEMENTS };
    inspectEbmlTracks(bytes, 0, bytes.length, state, 0);
    if (state.sawVideo) return "video";
    return state.sawTracks ? "no_video" : "unknown";
  }

  if (sniffed.mimeType === "video/x-msvideo") {
    return inspectRiffAviTracks(bytes);
  }

  return "unknown";
}

/**
 * True only when `bytes` contain a parsed video track in a supported video container.
 */
export function hasConfirmedVideoTrack(bytes: Uint8Array): boolean {
  return inspectVideoContainerTrack(bytes) === "video";
}

/** Sniffs image/video/container magic bytes from a raw byte prefix. */
export function sniffMediaBytes(bytes: Uint8Array): SniffedMediaSignature | null {
  for (const signature of SIGNATURES) {
    if (matches(bytes, signature.magic, signature.offset ?? 0)) {
      return {
        mimeType: signature.mimeType,
        extension: signature.extension,
        category: signature.category,
      };
    }
  }
  if (matches(bytes, FTYP_MAGIC, 4)) {
    const brand = bytes.length >= 12 ? String.fromCharCode(...bytes.slice(8, 12)) : "";
    if (HEIC_BRANDS.has(brand)) return { mimeType: "image/heic", extension: "heic", category: "image" };
    if (HEIF_GENERIC_BRANDS.has(brand)) {
      return { mimeType: "image/heif", extension: "heif", category: "image", ambiguousBrand: true };
    }
    if (AVIF_BRANDS.has(brand)) return { mimeType: "image/avif", extension: "avif", category: "image" };
    if (AUDIO_MP4_BRANDS.has(brand)) return { mimeType: "audio/mp4", extension: "m4a", category: "audio" };
    if (brand === "qt  ") return { mimeType: "video/quicktime", extension: "mov", category: "video" };
    return { mimeType: "video/mp4", extension: "mp4", category: "video" };
  }
  return null;
}

function isCompatibleImageMime(canonical: string, sniffed: SniffedMediaSignature): boolean {
  if (sniffed.category !== "image") return false;
  if (sniffed.ambiguousBrand) return GENERIC_HEIF_MIMES.has(canonical);
  if (sniffed.mimeType === "image/heic") {
    return canonical === "image/heic" || canonical === "image/heif" || canonical === "image/heic-sequence";
  }
  return canonical === sniffed.mimeType;
}

function isCompatibleVideoMime(
  canonical: string,
  sniffed: SniffedMediaSignature,
  bytes: Uint8Array,
): boolean {
  if (sniffed.category === "ogg") {
    return canonical === "video/ogg" && !isOggAudioOnlyStream(bytes);
  }
  if (sniffed.category !== "video") return false;
  if (inspectVideoContainerTrack(bytes) === "no_video") return false;

  if (sniffed.mimeType === "video/webm") {
    const docType = readEbmlDocType(bytes);
    if (docType === "webm") return canonical === "video/webm";
    if (docType === "matroska") return canonical === "video/x-matroska";
    return canonical === "video/webm" || canonical === "video/x-matroska";
  }

  if (sniffed.mimeType === "video/mp4" && matches(bytes, FTYP_MAGIC, 4) && bytes.length >= 12) {
    const brand = readAscii(bytes, 8, 4);
    if (brand.startsWith("3gp")) return canonical === "video/3gpp" || canonical === "video/mp4";
    if (brand.startsWith("3g2")) return canonical === "video/3gpp2" || canonical === "video/mp4";
  }

  return canonical === sniffed.mimeType;
}

function isCompatibleAudioMime(
  canonical: string,
  sniffed: SniffedMediaSignature | null,
  bytes: Uint8Array,
): boolean {
  if (!sniffed) return true;
  if (sniffed.category === "ogg") return OGG_AUDIO_MIMES.has(canonical);
  if (sniffed.mimeType === "video/webm") {
    const docType = readEbmlDocType(bytes);
    if (docType === "webm") return canonical === "audio/webm";
    if (docType === "matroska") return canonical === "audio/x-matroska";
    return canonical === "audio/webm" || canonical === "audio/x-matroska";
  }
  if (sniffed.category !== "audio") return false;
  if (sniffed.mimeType === "audio/mp4") {
    return canonical === "audio/mp4" || canonical === "audio/aac";
  }
  return canonical === sniffed.mimeType;
}

/** Checks whether a declared MIME type is compatible with the sniffed magic bytes. */
export function isDeclaredMimeCompatibleWithBytes(
  declaredMime: string,
  bytes: Uint8Array | null,
): boolean {
  const canonical = canonicalizeMime(declaredMime);
  const isImage = canonical.startsWith("image/");
  const isVideo = canonical.startsWith("video/");
  const isAudio = canonical.startsWith("audio/");
  if (!isImage && !isVideo && !isAudio) return true;
  if (!bytes) return false;
  const sniffed = sniffMediaBytes(bytes);
  if (isImage) return sniffed !== null && isCompatibleImageMime(canonical, sniffed);
  if (isVideo) return sniffed !== null && isCompatibleVideoMime(canonical, sniffed, bytes);
  return isCompatibleAudioMime(canonical, sniffed, bytes);
}

/** Checks whether a normalized `data:` URL's declared MIME matches its magic bytes. */
export function isDataUrlMimeCompatible(dataUrl: string): boolean {
  const asDataUrl = DATA_URL.exec(dataUrl.trim());
  if (!asDataUrl) return false;
  const mime = asDataUrl[1].trim();
  const payload = asDataUrl[2].replace(/\s+/g, "");
  return isDeclaredMimeCompatibleWithBytes(mime, decodePayloadBytes(payload) ?? decodePrefix(payload));
}

/**
 * True only when a `data:` URL decodes to a confirmed video container whose parsed
 * track table contains an actual video track (`vide` in ISO-BMFF, `TrackType=1` in WebM/MKV,
 * or `vids` in AVI). Rejects audio-only and header-only containers alike.
 */
export function hasConfirmedVideoTrackDataUrlBytes(dataUrl: string): boolean {
  const asDataUrl = DATA_URL.exec(dataUrl.trim());
  if (!asDataUrl) return false;
  const bytes = decodePayloadBytes(asDataUrl[2].replace(/\s+/g, ""));
  if (!bytes) return false;
  return hasConfirmedVideoTrack(bytes);
}

/**
 * Checks whether a `data:` URL carries video bytes, rejecting non-video containers
 * (`OggS`) and containers whose track table has only audio/non-video tracks.
 * (Header-only truncated MP4 stubs without any `moov` box remain accepted here for
 * backward compatibility with existing callers; new callers should prefer
 * `hasConfirmedVideoTrackDataUrlBytes`.)
 */
export function hasConfirmedVideoDataUrlBytes(dataUrl: string): boolean {
  const asDataUrl = DATA_URL.exec(dataUrl.trim());
  if (!asDataUrl) return false;
  const bytes = decodePayloadBytes(asDataUrl[2].replace(/\s+/g, ""));
  if (!bytes) return false;
  if (sniffMediaBytes(bytes)?.category !== "video") return false;
  return inspectVideoContainerTrack(bytes) !== "no_video";
}

/** The media type a raw base64 payload actually is, or null when we do not recognise it. */
export function sniffBase64MimeType(payload: string): string | null {
  const bytes = decodePrefix(payload);
  if (!bytes) return null;
  return sniffMediaBytes(bytes)?.mimeType ?? null;
}

export type Base64MediaFailure = "empty" | "unrecognised_type" | "undecodable" | "mime_mismatch";

export type Base64MediaOutcome =
  | { ok: true; dataUrl: string }
  | { ok: false; reason: Base64MediaFailure };

/**
 * Normalises one client-supplied media payload to a data URL.
 *
 * A declared `data:` URL must have valid base64 bytes whose canonical MIME type
 * matches its sniffed signature/container. A raw payload is sniffed, and
 * `mimeHint` is consulted only when sniffing fails.
 */
export function normalizeBase64Media(
  payload: string | null | undefined,
  mimeHint?: string | null,
): Base64MediaOutcome {
  const trimmed = (payload ?? "").trim();
  if (!trimmed) return { ok: false, reason: "empty" };

  const asDataUrl = DATA_URL.exec(trimmed);
  if (asDataUrl) {
    const mime = asDataUrl[1].trim();
    const normalizedPayload = asDataUrl[2].replace(/\s+/g, "");
    if (!isDecodableBase64(normalizedPayload)) {
      return { ok: false, reason: "undecodable" };
    }
    const decodedBytes = decodePayloadBytes(normalizedPayload) ?? decodePrefix(normalizedPayload);
    if (!isDeclaredMimeCompatibleWithBytes(mime, decodedBytes)) {
      return { ok: false, reason: "mime_mismatch" };
    }
    return { ok: true, dataUrl: `data:${mime};base64,${normalizedPayload}` };
  }

  // A client that sent a data: prefix we could not parse meant to send a data URL; do not
  // silently reinterpret the whole string as a base64 payload.
  if (trimmed.startsWith("data:")) return { ok: false, reason: "unrecognised_type" };

  const stripped = trimmed.replace(/\s+/g, "");
  if (!isDecodableBase64(stripped)) return { ok: false, reason: "undecodable" };

  const mimeType = sniffBase64MimeType(stripped) ?? (mimeHint?.trim() || null);
  if (!mimeType) return { ok: false, reason: "unrecognised_type" };

  return { ok: true, dataUrl: `data:${mimeType};base64,${stripped}` };
}

/** What to tell the caller, in their terms, when normalisation refuses a payload. */
export function describeBase64Failure(reason: Base64MediaFailure): string {
  if (reason === "empty") return "Media payload was empty.";
  if (reason === "undecodable") return "Media payload is not valid base64.";
  if (reason === "mime_mismatch") return "Declared media type does not match the payload bytes.";
  return "Could not determine the media type. Send a data URL (data:image/png;base64,...) " +
    "or pass mime_type alongside the raw base64.";
}
