// Turning whatever a client called "base64" into the one shape the uploader accepts.
//
// `uploadFileFromBase64` requires a full data URL. The MCP tool's own description promises
// "data URL or raw base64", and an LLM client handed a file has no reason to know the
// difference -- so raw payloads arrived and were rejected with a format error that read
// like the image was corrupt. Sniffing the type is what lets the documented contract be
// true instead of aspirational.

/** Longest prefix we decode for magic-number and container-header sniffing. */
const SNIFF_BYTES = 64;

export type MediaByteCategory = "image" | "video" | "audio" | "ogg";

export interface SniffedMediaSignature {
  mimeType: string;
  extension: string;
  category: MediaByteCategory;
  /** True when the container brand (e.g. ISO-BMFF mif1/msf1) spans multiple image subtypes. */
  ambiguousBrand?: boolean;
}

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

const DATA_URL = /^data:([^;,]+);base64,(.+)$/s;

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

function matches(bytes: Uint8Array, magic: (number | null)[], offset = 0): boolean {
  if (bytes.length < offset + magic.length) return false;
  return magic.every((byte, i) => byte === null || bytes[offset + i] === byte);
}

function isOggAudioOnlyStream(bytes: Uint8Array): boolean {
  if (bytes.length < 28 || !matches(bytes, [0x4f, 0x67, 0x67, 0x53])) return false;
  const payloadOffset = 27 + bytes[26];
  if (bytes.length < payloadOffset + 5) return false;
  return OGG_AUDIO_CODEC_MAGICS.some((magic) => matches(bytes, magic, payloadOffset));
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

/** Checks whether a declared MIME type is compatible with the sniffed magic bytes. */
export function isDeclaredMimeCompatibleWithBytes(
  declaredMime: string,
  bytes: Uint8Array | null,
): boolean {
  const bare = declaredMime.split(";")[0].trim().toLowerCase();
  const isImage = bare.startsWith("image/");
  const isVideo = bare.startsWith("video/");
  const isAudio = bare.startsWith("audio/");
  if (!isImage && !isVideo && !isAudio) return true;
  if (!bytes) return false;
  const sniffed = sniffMediaBytes(bytes);
  if (isImage) return sniffed?.category === "image";
  if (isVideo) {
    if (sniffed?.category === "video") return true;
    // OggS is a multi-purpose container: only video/ogg may declare it as video,
    // and explicit audio-only Ogg codecs are still refused.
    return bare === "video/ogg" && sniffed?.category === "ogg" && !isOggAudioOnlyStream(bytes);
  }
  const oggAudioMime = bare === "audio/ogg" || bare === "audio/opus" || bare === "audio/vorbis" || bare === "audio/x-ogg";
  return sniffed === null || sniffed.category === "audio" || (oggAudioMime && sniffed.category === "ogg");
}

/** Checks whether a normalized `data:` URL's declared MIME matches its magic bytes. */
export function isDataUrlMimeCompatible(dataUrl: string): boolean {
  const asDataUrl = DATA_URL.exec(dataUrl.trim());
  if (!asDataUrl) return false;
  const mime = asDataUrl[1].trim();
  const payload = asDataUrl[2].replace(/\s+/g, "");
  return isDeclaredMimeCompatibleWithBytes(mime, decodePrefix(payload));
}

/**
 * True only when a `data:` URL decodes to confirmed video magic bytes (`category === "video"`),
 * excluding ambiguous containers such as `OggS` without confirmed video-track evidence.
 */
export function hasConfirmedVideoDataUrlBytes(dataUrl: string): boolean {
  const asDataUrl = DATA_URL.exec(dataUrl.trim());
  if (!asDataUrl) return false;
  const bytes = decodePrefix(asDataUrl[2].replace(/\s+/g, ""));
  if (!bytes) return false;
  return sniffMediaBytes(bytes)?.category === "video";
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
 * A declared `data:` URL must have valid base64 bytes whose magic-number category agrees
 * with its declared `image/*` or `video/*` MIME type. A raw payload is sniffed, and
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
    const prefixBytes = decodePrefix(normalizedPayload);
    if (!isDeclaredMimeCompatibleWithBytes(mime, prefixBytes)) {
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
