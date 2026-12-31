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

/**
 * Decodes the WHOLE payload once (not just the sniffing prefix), up to the inspection
 * ceiling. `data:image/png;base64,%%%%` has a valid header and a non-empty body, so a
 * header-only check calls it good and the garbage travels to Cloudinary; failing here
 * says what is actually wrong about the caller's input.
 */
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
  let size = BigInt(firstVal);
  for (let i = 1; i < width; i++) {
    const b = bytes[offset + i];
    if (b !== 0xff) allOnes = false;
    size = size * 256n + BigInt(b);
  }
  // The unknown-size sentinel (`01 FF FF FF FF FF FF FF` = 2^56 - 1) is a legal EBML
  // value and must be recognised before any safe-integer range check rejects it.
  if (allOnes) return { size: null, nextOffset: offset + width };
  if (size > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return { size: Number(size), nextOffset: offset + width };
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

interface EbmlInspectState {
  sawVideo: boolean;
  /** Some Segment's complete track table was read before any Cluster of that Segment. */
  sawCompleteTracks: boolean;
  /** Every Segment read its own complete Tracks table and reached its own clean end or a Cluster. */
  allSegmentsSettled: boolean;
  incomplete: boolean;
  budget: number;
}

/** Evidence gathered inside one root Segment; never shared with another Segment. */
interface EbmlSegmentState {
  sawCompleteTracks: boolean;
  sawCluster: boolean;
}

type EbmlParent = "root" | "segment" | "tracks" | "trackEntry";

function walkEbmlTracks(
  bytes: Uint8Array,
  start: number,
  end: number,
  parent: EbmlParent,
  state: EbmlInspectState,
  depth: number,
  isPrefix: boolean,
  segment: EbmlSegmentState | null,
  segmentDeclaredEnd: number | null,
): void {
  if (state.sawVideo) return;
  if (depth > MAX_CONTAINER_DEPTH) {
    state.incomplete = true;
    return;
  }
  let pos = start;
  while (pos < end) {
    if (state.sawVideo) return;
    if (state.budget <= 0) {
      state.incomplete = true;
      return;
    }
    state.budget--;
    const id = readEbmlElementId(bytes, pos, end);
    if (!id) {
      state.incomplete = true;
      return;
    }
    const sz = readEbmlDataSize(bytes, id.nextOffset, end);
    if (!sz) {
      state.incomplete = true;
      return;
    }
    const declaredEnd = sz.size === null ? null : sz.nextOffset + sz.size;
    const complete = declaredEnd !== null && declaredEnd <= end;
    // Never clamp for validity: a truncated element may still reveal an early video
    // track, but `incomplete` already forbids the "no_video" verdict.
    const elemEnd = complete ? (declaredEnd as number) : end;
    if (elemEnd <= pos) {
      state.incomplete = true;
      return;
    }

    const isRootSegment = parent === "root" && id.id === 0x18538067;
    const isSegmentCluster = parent === "segment" && id.id === 0x1f43b675 && segment !== null;
    if (isSegmentCluster && segment !== null) {
      // The finite Segment's declared end is known even when the buffer is only a
      // prefix; a Cluster running past it overflows the Segment and is not a prefix cut.
      if (declaredEnd !== null && segmentDeclaredEnd !== null && declaredEnd > segmentDeclaredEnd) {
        state.incomplete = true;
        return;
      }
      segment.sawCluster = true;
      // WebM track declarations precede Cluster, so an unknown-length or prefix-cut
      // Cluster does not invalidate an already-complete Tracks table of this Segment.
      if (segment.sawCompleteTracks && !state.incomplete) return;
      if (!complete) {
        state.incomplete = true;
        return;
      }
      pos = elemEnd;
      continue;
    }

    // Root Segment may be unknown-size or extend past a streamed prefix; its children
    // determine whether the Tracks table itself was read cleanly.
    if (!isRootSegment && !complete) state.incomplete = true;

    if (isRootSegment) {
      const segDeclaredEnd = declaredEnd;
      const segChildrenEnd = segDeclaredEnd === null ? end : Math.min(end, segDeclaredEnd);
      const seg: EbmlSegmentState = { sawCompleteTracks: false, sawCluster: false };
      const before = state.incomplete;
      walkEbmlTracks(
        bytes,
        sz.nextOffset,
        segChildrenEnd,
        "segment",
        state,
        depth + 1,
        isPrefix,
        seg,
        segDeclaredEnd,
      );
      if (seg.sawCompleteTracks) state.sawCompleteTracks = true;
      const segmentSettled = seg.sawCluster ||
        (!isPrefix && segDeclaredEnd !== null && segDeclaredEnd <= end && state.incomplete === before);
      // Each Segment must prove its own complete Tracks table and its own settlement;
      // a Tracks-less or unsettled Segment keeps the whole file from answering no_video.
      if (!seg.sawCompleteTracks || !segmentSettled) state.allSegmentsSettled = false;
      if (segDeclaredEnd === null || !complete) return;
    } else if (parent === "segment" && id.id === 0x1654ae6b && segment !== null) {
      const before = state.incomplete;
      const settled = !segment.sawCluster;
      walkEbmlTracks(
        bytes,
        sz.nextOffset,
        elemEnd,
        "tracks",
        state,
        depth + 1,
        isPrefix,
        segment,
        segmentDeclaredEnd,
      );
      if (settled && complete && state.incomplete === before) segment.sawCompleteTracks = true;
    } else if (parent === "tracks" && id.id === 0xae) {
      walkEbmlTracks(
        bytes,
        sz.nextOffset,
        elemEnd,
        "trackEntry",
        state,
        depth + 1,
        isPrefix,
        segment,
        segmentDeclaredEnd,
      );
    } else if (parent === "trackEntry" && id.id === 0x83) {
      if (sz.size === null || sz.size < 1 || sz.size > 8 || sz.nextOffset + sz.size > end) {
        state.incomplete = true;
      } else {
        let trackType = 0;
        for (let i = sz.nextOffset; i < sz.nextOffset + sz.size; i++) {
          trackType = trackType * 256 + bytes[i];
        }
        if (trackType === 1) {
          state.sawVideo = true;
          return;
        }
      }
    }

    if (declaredEnd === null) {
      state.incomplete = true;
      return;
    }
    pos = elemEnd;
  }
}

interface IsoInspectState {
  sawVideo: boolean;
  sawCompleteMoov: boolean;
  incomplete: boolean;
  budget: number;
}

type IsoParent = "root" | "moov" | "trak" | "mdia";

function walkIsoBmffTracks(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
  parent: IsoParent,
  state: IsoInspectState,
  depth: number,
  isPrefix: boolean,
): void {
  if (state.sawVideo) return;
  if (depth > MAX_CONTAINER_DEPTH) {
    state.incomplete = true;
    return;
  }
  let pos = start;
  while (pos < end) {
    if (state.sawVideo) return;
    if (state.budget <= 0) {
      state.incomplete = true;
      return;
    }
    if (pos + 8 > end) {
      // Trailing bytes that cannot hold a box header: the table was not read to its end.
      state.incomplete = true;
      return;
    }
    state.budget--;
    const size32 = view.getUint32(pos, false);
    const type = readAscii(bytes, pos + 4, 4);
    let headerSize = 8;
    let declaredEnd: number;
    let complete: boolean;
    if (size32 === 0) {
      // "extends to the end of the parent": only trustworthy for a complete root-level box.
      declaredEnd = end;
      complete = parent === "root" && !isPrefix;
    } else if (size32 === 1) {
      if (pos + 16 > end) {
        state.incomplete = true;
        return;
      }
      const large = Number(view.getBigUint64(pos + 8, false));
      if (!Number.isSafeInteger(large) || large < 16) {
        state.incomplete = true;
        return;
      }
      headerSize = 16;
      declaredEnd = pos + large;
      complete = declaredEnd <= end;
    } else if (size32 < 8) {
      state.incomplete = true;
      return;
    } else {
      declaredEnd = pos + size32;
      complete = declaredEnd <= end;
    }
    if (!complete) state.incomplete = true;
    const payloadStart = pos + headerSize;
    // No clamping for validity; a truncated box still gets scanned for an early `vide`.
    const boxEnd = complete ? declaredEnd : end;
    if (payloadStart > boxEnd) {
      state.incomplete = true;
      return;
    }

    if (type === "moov" && parent === "root") {
      const before = state.incomplete;
      walkIsoBmffTracks(bytes, view, payloadStart, boxEnd, "moov", state, depth + 1, isPrefix);
      if (complete && state.incomplete === before) state.sawCompleteMoov = true;
    } else if (type === "trak" && parent === "moov") {
      walkIsoBmffTracks(bytes, view, payloadStart, boxEnd, "trak", state, depth + 1, isPrefix);
    } else if (type === "mdia" && parent === "trak") {
      walkIsoBmffTracks(bytes, view, payloadStart, boxEnd, "mdia", state, depth + 1, isPrefix);
    } else if (type === "hdlr" && parent === "mdia") {
      // FullBox (version/flags) + pre_defined + handler_type, all inside `mdia`.
      if (complete && payloadStart + 12 <= boxEnd) {
        const handlerType = readAscii(bytes, payloadStart + 8, 4);
        if (handlerType === "vide") {
          state.sawVideo = true;
          return;
        }
      } else {
        state.incomplete = true;
      }
    }

    if (boxEnd <= pos) {
      state.incomplete = true;
      return;
    }
    pos = boxEnd;
  }
}

interface RiffInspectState {
  sawVideo: boolean;
  sawHdrl: boolean;
  incomplete: boolean;
  budget: number;
}

type RiffParent = "root" | "hdrl" | "strl";

function walkRiffAviChunks(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
  parent: RiffParent,
  state: RiffInspectState,
  depth: number,
): void {
  if (state.sawVideo) return;
  if (depth > MAX_CONTAINER_DEPTH) {
    state.incomplete = true;
    return;
  }
  let pos = start;
  while (pos < end) {
    if (state.sawVideo) return;
    if (state.budget <= 0) {
      state.incomplete = true;
      return;
    }
    if (pos + 8 > end) {
      state.incomplete = true;
      return;
    }
    state.budget--;
    const id = readAscii(bytes, pos, 4);
    const size = view.getUint32(pos + 4, true);
    const payloadStart = pos + 8;
    const declaredEnd = payloadStart + size;
    const complete = declaredEnd <= end;
    if (!complete) state.incomplete = true;
    const chunkEnd = complete ? declaredEnd : end;

    if (id === "LIST" && payloadStart + 4 <= chunkEnd) {
      const listType = readAscii(bytes, payloadStart, 4);
      if (parent === "root" && listType === "hdrl") {
        state.sawHdrl = true;
        walkRiffAviChunks(bytes, view, payloadStart + 4, chunkEnd, "hdrl", state, depth + 1);
      } else if (parent === "hdrl" && listType === "strl") {
        walkRiffAviChunks(bytes, view, payloadStart + 4, chunkEnd, "strl", state, depth + 1);
      }
    } else if (id === "strh" && parent === "strl") {
      if (complete && size >= 4 && payloadStart + 4 <= chunkEnd) {
        if (readAscii(bytes, payloadStart, 4) === "vids") {
          state.sawVideo = true;
          return;
        }
      } else {
        state.incomplete = true;
      }
    }

    const paddedNext = payloadStart + size + (size & 1);
    if (paddedNext > end) {
      // Only the final word-alignment pad may legitimately be missing at the very end.
      if (paddedNext === end + 1 && complete) {
        pos = end;
        continue;
      }
      state.incomplete = true;
      return;
    }
    if (paddedNext <= pos) {
      state.incomplete = true;
      return;
    }
    pos = paddedNext;
  }
}

function inspectRiffAviTracks(bytes: Uint8Array): ContainerTrackInspection {
  if (bytes.length < 12) return "unknown";
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffDeclaredEnd = 8 + view.getUint32(4, true);
  const state: RiffInspectState = {
    sawVideo: false,
    sawHdrl: false,
    incomplete: false,
    budget: MAX_CONTAINER_ELEMENTS,
  };
  if (riffDeclaredEnd > bytes.length) state.incomplete = true;
  const end = Math.min(bytes.length, riffDeclaredEnd);
  if (end < 12) return "unknown";
  walkRiffAviChunks(bytes, view, 12, end, "root", state, 0);
  if (state.sawVideo) return "video";
  return state.sawHdrl && !state.incomplete ? "no_video" : "unknown";
}

/**
 * Inspects container track metadata within `bytes` using a bounded, parent-aware parser
 * for ISO-BMFF (MP4/MOV), EBML (WebM/Matroska), and RIFF AVI containers.
 *
 * `"no_video"` is returned ONLY when the whole track table was read cleanly: no truncated
 * box/element, no trailing bytes, and no depth or element-budget exhaustion. Anything
 * cut short answers `"unknown"`, so a `4096`-byte prefix of a streamed >10 MB video is
 * never mistaken for an audio-only file.
 *
 * @param options.isPrefix true when `bytes` are only the head of a larger stream.
 */
export function inspectVideoContainerTrack(
  bytes: Uint8Array,
  options?: { isPrefix?: boolean },
): ContainerTrackInspection {
  const isPrefix = options?.isPrefix === true;
  const sniffed = sniffMediaBytes(bytes);
  if (!sniffed || sniffed.category !== "video") return "no_video";

  if (matches(bytes, FTYP_MAGIC, 4)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const state: IsoInspectState = {
      sawVideo: false,
      sawCompleteMoov: false,
      incomplete: false,
      budget: MAX_CONTAINER_ELEMENTS,
    };
    walkIsoBmffTracks(bytes, view, 0, bytes.length, "root", state, 0, isPrefix);
    if (state.sawVideo) return "video";
    return state.sawCompleteMoov && !state.incomplete ? "no_video" : "unknown";
  }

  if (matches(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
    const state: EbmlInspectState = {
      sawVideo: false,
      sawCompleteTracks: false,
      allSegmentsSettled: true,
      incomplete: false,
      budget: MAX_CONTAINER_ELEMENTS,
    };
    walkEbmlTracks(bytes, 0, bytes.length, "root", state, 0, isPrefix, null, null);
    if (state.sawVideo) return "video";
    return state.sawCompleteTracks && state.allSegmentsSettled && !state.incomplete
      ? "no_video"
      : "unknown";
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
    // A WebM/Matroska file whose track table has a video track is never audio, whatever
    // its DocType says.
    if (inspectVideoContainerTrack(bytes) === "video") return false;
    const docType = readEbmlDocType(bytes);
    if (docType === "webm") return canonical === "audio/webm";
    if (docType === "matroska") return canonical === "audio/x-matroska";
    return canonical === "audio/webm" || canonical === "audio/x-matroska";
  }
  if (sniffed.mimeType === "video/mp4" && matches(bytes, FTYP_MAGIC, 4)) {
    // ffmpeg writes audio-only `.m4a` with an `isom` major brand, so it sniffs as
    // video/mp4. Accept it as audio only once the track table proves there is no video.
    if (canonical !== "audio/mp4" && canonical !== "audio/aac") return false;
    return inspectVideoContainerTrack(bytes) === "no_video";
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

/**
 * Base64 syntax and padding check that allocates nothing, for payloads too large to
 * decode just to prove they are decodable.
 */
function isSyntacticallyBase64(payload: string): boolean {
  if (payload.length === 0 || payload.length % 4 !== 0) return false;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(payload);
}

/** True when a payload too large to inspect must not be promoted to a video container. */
function looksLikeUninspectableVideo(payload: string, declaredMime?: string | null): boolean {
  if (declaredMime && canonicalizeMime(declaredMime).startsWith("video/")) return true;
  const prefix = decodePrefix(payload);
  if (!prefix) return false;
  return sniffMediaBytes(prefix)?.category === "video";
}

/** Checks whether a normalized `data:` URL's declared MIME matches its magic bytes. */
export function isDataUrlMimeCompatible(dataUrl: string): boolean {
  const asDataUrl = DATA_URL.exec(dataUrl.trim());
  if (!asDataUrl) return false;
  const mime = asDataUrl[1].trim();
  const payload = asDataUrl[2].replace(/\s+/g, "");
  if (payload.length > MAX_CONTAINER_INSPECT_BASE64_CHARS) {
    // Fail closed: an oversized video container can never have its track table checked.
    if (!isSyntacticallyBase64(payload)) return false;
    if (looksLikeUninspectableVideo(payload, mime)) return false;
    return isDeclaredMimeCompatibleWithBytes(mime, decodePrefix(payload));
  }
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
 * `mimeHint` is consulted only when sniffing fails. Each payload is decoded once;
 * an audio-only container is never promoted to `video/*`.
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
    const oversized = normalizedPayload.length > MAX_CONTAINER_INSPECT_BASE64_CHARS;
    const decodedBytes = oversized ? null : decodePayloadBytes(normalizedPayload);
    if (oversized ? !isSyntacticallyBase64(normalizedPayload) : !decodedBytes) {
      return { ok: false, reason: "undecodable" };
    }
    // Oversized payloads cannot have their container track table inspected, so a
    // video declaration or container signature must fail rather than bypass validation.
    if (oversized && looksLikeUninspectableVideo(normalizedPayload, mime)) {
      return { ok: false, reason: "mime_mismatch" };
    }
    if (!isDeclaredMimeCompatibleWithBytes(mime, decodedBytes ?? decodePrefix(normalizedPayload))) {
      return { ok: false, reason: "mime_mismatch" };
    }
    return { ok: true, dataUrl: `data:${mime};base64,${normalizedPayload}` };
  }

  // A client that sent a data: prefix we could not parse meant to send a data URL; do not
  // silently reinterpret the whole string as a base64 payload.
  if (trimmed.startsWith("data:")) return { ok: false, reason: "unrecognised_type" };

  const stripped = trimmed.replace(/\s+/g, "");
  const oversized = stripped.length > MAX_CONTAINER_INSPECT_BASE64_CHARS;
  const decodedBytes = oversized ? null : decodePayloadBytes(stripped);
  if (oversized ? !isSyntacticallyBase64(stripped) : !decodedBytes) {
    return { ok: false, reason: "undecodable" };
  }
  if (oversized && looksLikeUninspectableVideo(stripped, mimeHint)) {
    return { ok: false, reason: "mime_mismatch" };
  }

  const sniffBytes = decodedBytes ?? decodePrefix(stripped);
  const sniffed = sniffBytes ? sniffMediaBytes(sniffBytes) : null;

  if (sniffed?.category === "video") {
    // An audio-only container must not be promoted to video/*. Only a declared hint
    // that is genuinely compatible with the bytes (audio/webm, audio/mp4) may stand.
    if (!decodedBytes || inspectVideoContainerTrack(decodedBytes) === "no_video") {
      const hinted = mimeHint?.trim();
      if (hinted && isDeclaredMimeCompatibleWithBytes(hinted, sniffBytes)) {
        return { ok: true, dataUrl: `data:${hinted};base64,${stripped}` };
      }
      return { ok: false, reason: "mime_mismatch" };
    }
  }

  const mimeType = sniffed?.mimeType ?? (mimeHint?.trim() || null);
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
