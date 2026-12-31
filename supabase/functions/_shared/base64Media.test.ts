import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  describeBase64Failure,
  hasConfirmedVideoDataUrlBytes,
  hasConfirmedVideoTrackDataUrlBytes,
  inspectVideoContainerTrack,
  isDataUrlMimeCompatible,
  normalizeBase64Media,
  sniffBase64MimeType,
  sniffMediaBytes,
} from "./base64Media.ts";

// Real 1x1 payloads, so the magic numbers under test are the ones a client actually sends.
const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const GIF_1X1 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const JPEG_HEAD = "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAA==";

Deno.test("sniffs the formats a social post actually carries", () => {
  assertEquals(sniffBase64MimeType(PNG_1X1), "image/png");
  assertEquals(sniffBase64MimeType(GIF_1X1), "image/gif");
  assertEquals(sniffBase64MimeType(JPEG_HEAD), "image/jpeg");
});

// RIFF carries a four-byte length between the magic and the WEBP tag, so a signature that
// required those bytes to be constant would reject every real file.
Deno.test("sniffs webp across the variable length field", () => {
  const riff = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x24, 0x01, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ]);
  const payload = btoa(String.fromCharCode(...riff));
  assertEquals(sniffBase64MimeType(payload), "image/webp");
});

Deno.test("sniffs mp4 from ftyp at offset four", () => {
  const mp4 = new Uint8Array([
    0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
  ]);
  const payload = btoa(String.fromCharCode(...mp4));
  assertEquals(sniffBase64MimeType(payload), "video/mp4");
});

Deno.test("returns null rather than guessing an unknown payload", () => {
  assertEquals(sniffBase64MimeType(btoa("just some text")), null);
});

Deno.test("passes an existing data URL through untouched", () => {
  const dataUrl = `data:image/png;base64,${PNG_1X1}`;
  assertEquals(normalizeBase64Media(dataUrl), { ok: true, dataUrl });
});

Deno.test("canonicalizes multiline data URLs by stripping whitespace from the payload", () => {
  const wrapped = `data:image/png;base64,${PNG_1X1.slice(0, 20)}\n  ${PNG_1X1.slice(20)}`;
  assertEquals(normalizeBase64Media(wrapped), {
    ok: true,
    dataUrl: `data:image/png;base64,${PNG_1X1}`,
  });
});

// The bug this module exists for: the MCP tool promises "data URL or raw base64", and a
// raw payload was rejected with a format error that read like a corrupt image.
Deno.test("promotes raw base64 to a data URL by sniffing it", () => {
  assertEquals(normalizeBase64Media(PNG_1X1), {
    ok: true,
    dataUrl: `data:image/png;base64,${PNG_1X1}`,
  });
});

Deno.test("falls back to the caller's mime_type only when sniffing fails", () => {
  const opaque = btoa("not a format we know");
  assertEquals(normalizeBase64Media(opaque, "image/heic"), {
    ok: true,
    dataUrl: `data:image/heic;base64,${opaque}`,
  });
});

// The bytes outrank the hint: a client that mislabels a PNG should still get a PNG.
Deno.test("prefers the sniffed type over a wrong hint", () => {
  const outcome = normalizeBase64Media(PNG_1X1, "video/mp4");
  assertEquals(outcome, { ok: true, dataUrl: `data:image/png;base64,${PNG_1X1}` });
});

Deno.test("strips whitespace a client wrapped the payload in", () => {
  const wrapped = `${PNG_1X1.slice(0, 20)}\n  ${PNG_1X1.slice(20)}`;
  assertEquals(normalizeBase64Media(wrapped), {
    ok: true,
    dataUrl: `data:image/png;base64,${PNG_1X1}`,
  });
});

Deno.test("refuses an empty payload", () => {
  assertEquals(normalizeBase64Media(""), { ok: false, reason: "empty" });
  assertEquals(normalizeBase64Media("   "), { ok: false, reason: "empty" });
  assertEquals(normalizeBase64Media(null), { ok: false, reason: "empty" });
});

Deno.test("refuses an unrecognised payload with no hint", () => {
  assertEquals(normalizeBase64Media(btoa("mystery bytes")), {
    ok: false,
    reason: "unrecognised_type",
  });
});

// A malformed data: prefix means the client intended a data URL. Reinterpreting the whole
// string as raw base64 would upload the header as image bytes.
Deno.test("refuses a malformed data URL instead of re-reading it as raw base64", () => {
  assertEquals(normalizeBase64Media("data:image/png,notbase64"), {
    ok: false,
    reason: "unrecognised_type",
  });
});

// CodeRabbit, PR #41: a valid header plus a non-empty body passed without the body ever
// being decoded, so garbage reached Cloudinary and failed there with a message about its
// internals rather than about the caller's input.
Deno.test("refuses a data URL whose body is not base64", () => {
  assertEquals(normalizeBase64Media("data:image/png;base64,%%%%"), {
    ok: false,
    reason: "undecodable",
  });
});

Deno.test("refuses raw garbage even when a mime hint is supplied", () => {
  assertEquals(normalizeBase64Media("%%%not base64%%%", "image/png"), {
    ok: false,
    reason: "undecodable",
  });
});

Deno.test("failure text tells the caller what to send instead", () => {
  assertEquals(describeBase64Failure("empty"), "Media payload was empty.");
  assertEquals(describeBase64Failure("undecodable"), "Media payload is not valid base64.");
  assertEquals(describeBase64Failure("mime_mismatch"), "Declared media type does not match the payload bytes.");
  assertEquals(
    describeBase64Failure("unrecognised_type").includes("mime_type"),
    true,
  );
});

Deno.test("rejects declared image/video data URLs whose magic bytes do not match their category", () => {
  const mp4 = btoa(String.fromCharCode(0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d));
  const mov = btoa(String.fromCharCode(0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20));
  const webm = btoa(String.fromCharCode(0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81));
  const ogg = btoa("OggS\x00\x02\x00\x00");

  assertEquals(normalizeBase64Media(`data:video/mp4;base64,${PNG_1X1}`), {
    ok: false,
    reason: "mime_mismatch",
  });
  assertEquals(normalizeBase64Media(`data:image/png;base64,${mp4}`), {
    ok: false,
    reason: "mime_mismatch",
  });
  assertEquals(normalizeBase64Media("data:video/mp4;base64,AAAA"), {
    ok: false,
    reason: "mime_mismatch",
  });
  assertEquals(normalizeBase64Media(`data:image/png;base64,${btoa("not an image")}`), {
    ok: false,
    reason: "mime_mismatch",
  });

  assertEquals(normalizeBase64Media(`data:video/quicktime;base64,${mov}`).ok, true);
  assertEquals(normalizeBase64Media(`data:video/webm;base64,${webm}`).ok, true);
  assertEquals(normalizeBase64Media(`data:video/ogg;base64,${ogg}`).ok, true);
  // OggS container must not satisfy non-Ogg video MIMEs or explicit audio-only Ogg codecs.
  assertEquals(normalizeBase64Media(`data:video/mp4;base64,${ogg}`), {
    ok: false,
    reason: "mime_mismatch",
  });
  const oggVorbis = btoa(
    "OggS\x00\x02" + "\x00".repeat(20) + "\x01\x1e" + "\x01vorbis",
  );
  assertEquals(normalizeBase64Media(`data:video/ogg;base64,${oggVorbis}`), {
    ok: false,
    reason: "mime_mismatch",
  });
  assertEquals(hasConfirmedVideoDataUrlBytes(`data:video/ogg;base64,${ogg}`), false);
  assertEquals(hasConfirmedVideoDataUrlBytes(`data:video/mp4;base64,${mp4}`), true);
});

Deno.test("sniffs Photoshop PSD as image/vnd.adobe.photoshop and distinguishes generic HEIF brands from HEIC", () => {
  const psdBytes = new Uint8Array([0x38, 0x42, 0x50, 0x53, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const psdB64 = btoa(String.fromCharCode(...psdBytes));
  assertEquals(sniffBase64MimeType(psdB64), "image/vnd.adobe.photoshop");
  assertEquals(normalizeBase64Media(`data:image/vnd.adobe.photoshop;base64,${psdB64}`), {
    ok: true,
    dataUrl: `data:image/vnd.adobe.photoshop;base64,${psdB64}`,
  });
  assertEquals(normalizeBase64Media(psdB64, "image/vnd.adobe.photoshop"), {
    ok: true,
    dataUrl: `data:image/vnd.adobe.photoshop;base64,${psdB64}`,
  });
  assertEquals(normalizeBase64Media(`data:video/mp4;base64,${psdB64}`), {
    ok: false,
    reason: "mime_mismatch",
  });

  const mif1Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x69, 0x66, 0x31]);
  const heicBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);
  assertEquals(sniffMediaBytes(mif1Bytes), {
    mimeType: "image/heif",
    extension: "heif",
    category: "image",
    ambiguousBrand: true,
  });
  assertEquals(sniffMediaBytes(heicBytes), {
    mimeType: "image/heic",
    extension: "heic",
    category: "image",
  });
});

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function asciiBytes(text: string): Uint8Array {
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

function isoBox(type: string, payload: Uint8Array): Uint8Array {
  const size = 8 + payload.length;
  const header = new Uint8Array([
    (size >>> 24) & 0xff,
    (size >>> 16) & 0xff,
    (size >>> 8) & 0xff,
    size & 0xff,
    ...asciiBytes(type),
  ]);
  return concatBytes(header, payload);
}

function buildIsoMp4WithTracks(handlers: string[]): Uint8Array {
  const ftyp = isoBox("ftyp", concatBytes(asciiBytes("isom"), new Uint8Array([0, 0, 2, 0]), asciiBytes("isom")));
  const traks = handlers.map((handler) => {
    const hdlr = isoBox("hdlr", concatBytes(new Uint8Array(8), asciiBytes(handler), new Uint8Array(4)));
    return isoBox("trak", isoBox("mdia", hdlr));
  });
  const moov = isoBox("moov", concatBytes(...traks));
  return concatBytes(ftyp, moov);
}

function buildWebmWithTracks(docType: string, trackTypes: number[]): Uint8Array {
  const docBytes = asciiBytes(docType);
  const docTypeElem = new Uint8Array([0x42, 0x82, 0x80 | docBytes.length, ...docBytes]);
  const ebml = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x80 | docTypeElem.length, ...docTypeElem]);
  const trackEntries = trackTypes.map((t) => new Uint8Array([0xae, 0x83, 0x83, 0x81, t]));
  const tracksBody = concatBytes(...trackEntries);
  const tracks = new Uint8Array([0x16, 0x54, 0xae, 0x6b, 0x80 | tracksBody.length, ...tracksBody]);
  const segment = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x80 | tracks.length, ...tracks]);
  return concatBytes(ebml, segment);
}

function toB64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

Deno.test("container track inspection rejects audio-only MP4/WebM and header-only blobs while accepting real video tracks", () => {
  const mp4VideoB64 = toB64(buildIsoMp4WithTracks(["soun", "vide"]));
  const mp4AudioOnlyB64 = toB64(buildIsoMp4WithTracks(["soun"]));
  const webmVideoB64 = toB64(buildWebmWithTracks("webm", [2, 1]));
  const webmAudioOnlyB64 = toB64(buildWebmWithTracks("webm", [2]));
  const headerOnlyMp4 = btoa(String.fromCharCode(0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d));
  const headerOnlyWebm = btoa(String.fromCharCode(0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81));

  assertEquals(hasConfirmedVideoTrackDataUrlBytes(`data:video/mp4;base64,${mp4VideoB64}`), true);
  assertEquals(hasConfirmedVideoTrackDataUrlBytes(`data:video/webm;base64,${webmVideoB64}`), true);
  assertEquals(hasConfirmedVideoDataUrlBytes(`data:video/mp4;base64,${mp4VideoB64}`), true);
  assertEquals(hasConfirmedVideoDataUrlBytes(`data:video/webm;base64,${webmVideoB64}`), true);

  assertEquals(hasConfirmedVideoTrackDataUrlBytes(`data:video/mp4;base64,${mp4AudioOnlyB64}`), false);
  assertEquals(hasConfirmedVideoTrackDataUrlBytes(`data:video/webm;base64,${webmAudioOnlyB64}`), false);
  assertEquals(hasConfirmedVideoDataUrlBytes(`data:video/mp4;base64,${mp4AudioOnlyB64}`), false);
  assertEquals(hasConfirmedVideoDataUrlBytes(`data:video/webm;base64,${webmAudioOnlyB64}`), false);

  assertEquals(hasConfirmedVideoTrackDataUrlBytes(`data:video/mp4;base64,${headerOnlyMp4}`), false);
  assertEquals(hasConfirmedVideoTrackDataUrlBytes(`data:video/webm;base64,${headerOnlyWebm}`), false);

  assertEquals(normalizeBase64Media(`data:video/mp4;base64,${mp4AudioOnlyB64}`), {
    ok: false,
    reason: "mime_mismatch",
  });
  assertEquals(normalizeBase64Media(`data:video/webm;base64,${webmAudioOnlyB64}`), {
    ok: false,
    reason: "mime_mismatch",
  });
});

Deno.test("MIME validation rejects contradictory subtypes while honoring canonical aliases and ambiguous containers", () => {
  const webmVideoB64 = toB64(buildWebmWithTracks("webm", [1]));
  const mkvVideoB64 = toB64(buildWebmWithTracks("matroska", [1]));
  const wavB64 = toB64(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]));
  const mp3B64 = toB64(new Uint8Array([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 0]));

  assertEquals(normalizeBase64Media(`data:image/jpeg;base64,${PNG_1X1}`), {
    ok: false,
    reason: "mime_mismatch",
  });
  assertEquals(normalizeBase64Media(`data:image/png;base64,${JPEG_HEAD}`), {
    ok: false,
    reason: "mime_mismatch",
  });
  assertEquals(normalizeBase64Media(`data:video/mp4;base64,${webmVideoB64}`), {
    ok: false,
    reason: "mime_mismatch",
  });
  assertEquals(normalizeBase64Media(`data:video/webm;base64,${mkvVideoB64}`), {
    ok: false,
    reason: "mime_mismatch",
  });
  assertEquals(normalizeBase64Media(`data:audio/mpeg;base64,${wavB64}`), {
    ok: false,
    reason: "mime_mismatch",
  });

  // Known aliases still match their canonical signature.
  assertEquals(normalizeBase64Media(`data:image/jpg;base64,${JPEG_HEAD}`).ok, true);
  assertEquals(normalizeBase64Media(`data:audio/mp3;base64,${mp3B64}`).ok, true);
  assertEquals(normalizeBase64Media(`data:audio/x-wav;base64,${wavB64}`).ok, true);
  assertEquals(normalizeBase64Media(`data:video/x-matroska;base64,${mkvVideoB64}`).ok, true);
});

function uint32le(value: number): Uint8Array {
  return new Uint8Array([
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  ]);
}

function riffChunk(id: string, payload: Uint8Array): Uint8Array {
  return concatBytes(asciiBytes(id), uint32le(payload.length), payload);
}

function riffList(listType: string, payload: Uint8Array): Uint8Array {
  return riffChunk("LIST", concatBytes(asciiBytes(listType), payload));
}

/** RIFF 'AVI ' -> LIST 'hdrl' -> LIST 'strl' -> strh with the given stream type. */
function buildAvi(streamType: string, hdrlSizeOverride?: number): Uint8Array {
  const strh = riffChunk("strh", asciiBytes(streamType));
  const strl = riffList("strl", strh);
  const hdrl = hdrlSizeOverride === undefined
    ? riffList("hdrl", strl)
    : concatBytes(asciiBytes("LIST"), uint32le(hdrlSizeOverride), asciiBytes("hdrl"), strl);
  return concatBytes(asciiBytes("RIFF"), uint32le(4 + hdrl.length), asciiBytes("AVI "), hdrl);
}

function buildWebmWithCluster(docType: string, trackTypes: number[]): Uint8Array {
  const docBytes = asciiBytes(docType);
  const docTypeElem = new Uint8Array([0x42, 0x82, 0x80 | docBytes.length, ...docBytes]);
  const ebml = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x80 | docTypeElem.length, ...docTypeElem]);
  const trackEntries = trackTypes.map((t) => new Uint8Array([0xae, 0x83, 0x83, 0x81, t]));
  const tracksBody = concatBytes(...trackEntries);
  const tracks = new Uint8Array([0x16, 0x54, 0xae, 0x6b, 0x80 | tracksBody.length, ...tracksBody]);
  const cluster = new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x81, 0x00]);
  const segmentBody = concatBytes(tracks, cluster);
  const segment = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x80 | segmentBody.length, ...segmentBody]);
  return concatBytes(ebml, segment);
}

Deno.test("a truncated moov or hdrl answers unknown, never a proven audio-only container", () => {
  const completeAudioOnly = buildIsoMp4WithTracks(["soun"]);
  assertEquals(inspectVideoContainerTrack(completeAudioOnly), "no_video");

  const truncated = completeAudioOnly.slice(0, completeAudioOnly.length - 6);
  assertEquals(inspectVideoContainerTrack(truncated), "unknown");
  assertEquals(inspectVideoContainerTrack(truncated, { isPrefix: true }), "unknown");

  // A header-only stub has no track table at all, so it stays unknown rather than
  // becoming a rejection (backward compatible with existing callers).
  const headerOnly = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  assertEquals(inspectVideoContainerTrack(headerOnly), "unknown");
});

Deno.test("RIFF AVI requires root -> hdrl -> strl -> strh and a complete hdrl", () => {
  assertEquals(inspectVideoContainerTrack(buildAvi("vids")), "video");
  assertEquals(inspectVideoContainerTrack(buildAvi("auds")), "no_video");

  // An hdrl that overruns the buffer was never read to its end.
  const strlLength = riffList("strl", riffChunk("strh", asciiBytes("auds"))).length;
  assertEquals(inspectVideoContainerTrack(buildAvi("auds", strlLength + 4 + 64)), "unknown");
});

Deno.test("EBML settles the track table on a clean Segment end or a following Cluster", () => {
  const audioOnlyComplete = buildWebmWithTracks("webm", [2]);
  assertEquals(inspectVideoContainerTrack(audioOnlyComplete), "no_video");

  // A streamed prefix cannot prove the Segment ended, so it stays unknown.
  assertEquals(inspectVideoContainerTrack(audioOnlyComplete, { isPrefix: true }), "unknown");

  // A Cluster after Tracks settles the table even in a prefix.
  const withCluster = buildWebmWithCluster("webm", [2]);
  assertEquals(inspectVideoContainerTrack(withCluster), "no_video");
  assertEquals(inspectVideoContainerTrack(withCluster, { isPrefix: true }), "no_video");

  assertEquals(inspectVideoContainerTrack(buildWebmWithCluster("webm", [1])), "video");
});

Deno.test("EBML Segment completion cannot settle Tracks from another Segment", () => {
  const audioOnly = buildWebmWithTracks("webm", [2]);
  const segmentOffset = 5 + (audioOnly[4] & 0x7f);
  const segmentId = audioOnly.subarray(segmentOffset, segmentOffset + 4);
  const tracks = audioOnly.subarray(segmentOffset + 5);
  assertEquals(
    inspectVideoContainerTrack(concatBytes(
      audioOnly.subarray(0, segmentOffset),
      segmentId,
      Uint8Array.of(0x80),
      segmentId,
      Uint8Array.of(0xff),
      tracks,
    )),
    "unknown",
  );
});

Deno.test("EBML Segment Cluster evidence cannot settle Tracks from another Segment", () => {
  const audioOnly = buildWebmWithTracks("webm", [2]);
  const segmentOffset = 5 + (audioOnly[4] & 0x7f);
  const segmentId = audioOnly.subarray(segmentOffset, segmentOffset + 4);
  const clusterOnly = Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0x81, 0x00);
  const prefix = concatBytes(audioOnly, segmentId, Uint8Array.of(0xff), clusterOnly);
  assertEquals(inspectVideoContainerTrack(prefix, { isPrefix: true }), "unknown");
  assertEquals(inspectVideoContainerTrack(prefix, { isPrefix: false }), "unknown");
});

for (const isPrefix of [false, true]) {
  Deno.test(`EBML Segment rejects a Cluster beyond its declared end (isPrefix=${isPrefix})`, () => {
    const bytes = buildWebmWithCluster("webm", [2]);
    bytes[bytes.length - 2] = 0x82;
    const input = isPrefix ? bytes.subarray(0, bytes.length - 1) : bytes;
    assertEquals(inspectVideoContainerTrack(input, { isPrefix }), "unknown");
  });
}

Deno.test("the EBML unknown-size sentinel is recognised instead of aborting the walk", () => {
  const docBytes = asciiBytes("webm");
  const docTypeElem = new Uint8Array([0x42, 0x82, 0x80 | docBytes.length, ...docBytes]);
  const ebml = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x80 | docTypeElem.length, ...docTypeElem]);
  const trackEntry = new Uint8Array([0xae, 0x83, 0x83, 0x81, 0x01]);
  const tracks = new Uint8Array([0x16, 0x54, 0xae, 0x6b, 0x80 | trackEntry.length, ...trackEntry]);
  // 01 FF FF FF FF FF FF FF = 2^56 - 1, the EBML "unknown size" sentinel.
  const segmentHeader = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  assertEquals(inspectVideoContainerTrack(concatBytes(ebml, segmentHeader, tracks)), "video");
});

Deno.test("a track handler outside its mandatory parent chain cannot spoof a video track", () => {
  const ftyp = isoBox("ftyp", concatBytes(asciiBytes("isom"), new Uint8Array([0, 0, 2, 0]), asciiBytes("isom")));
  const hdlr = isoBox("hdlr", concatBytes(new Uint8Array(8), asciiBytes("vide"), new Uint8Array(4)));
  // `hdlr` directly under `moov` (no trak/mdia) is not a track handler.
  const spoof = concatBytes(ftyp, isoBox("moov", hdlr));
  assertEquals(inspectVideoContainerTrack(spoof), "no_video");
});

Deno.test("an exhausted element budget answers unknown", () => {
  const ftyp = isoBox("ftyp", concatBytes(asciiBytes("isom"), new Uint8Array([0, 0, 2, 0]), asciiBytes("isom")));
  const moov = isoBox(
    "moov",
    isoBox("trak", isoBox("mdia", isoBox("hdlr", concatBytes(new Uint8Array(8), asciiBytes("soun"), new Uint8Array(4))))),
  );
  const filler = Array.from({ length: 5000 }, () => isoBox("free", new Uint8Array(0)));
  assertEquals(inspectVideoContainerTrack(concatBytes(ftyp, ...filler, moov)), "unknown");
});

Deno.test("raw base64 never promotes an audio-only container to video/*", () => {
  const audioOnly = toB64(buildIsoMp4WithTracks(["soun"]));
  assertEquals(normalizeBase64Media(audioOnly), { ok: false, reason: "mime_mismatch" });

  // A declared hint the bytes genuinely satisfy may stand.
  const hinted = normalizeBase64Media(audioOnly, "audio/mp4");
  assertEquals(hinted.ok, true);
  if (hinted.ok) assertEquals(hinted.dataUrl, `data:audio/mp4;base64,${audioOnly}`);
});

Deno.test("WebM and ISO-BMFF audio declarations require a proven absence of video tracks", () => {
  const webmVideo = toB64(buildWebmWithTracks("webm", [1]));
  const webmAudio = toB64(buildWebmWithTracks("webm", [2]));
  assertEquals(normalizeBase64Media(`data:audio/webm;base64,${webmVideo}`), {
    ok: false,
    reason: "mime_mismatch",
  });
  assertEquals(normalizeBase64Media(`data:audio/webm;base64,${webmAudio}`).ok, true);

  // ffmpeg writes audio-only .m4a with an `isom` brand, which sniffs as video/mp4.
  const mp4AudioOnly = toB64(buildIsoMp4WithTracks(["soun"]));
  assertEquals(normalizeBase64Media(`data:audio/mp4;base64,${mp4AudioOnly}`).ok, true);
  assertEquals(normalizeBase64Media(`data:audio/aac;base64,${mp4AudioOnly}`).ok, true);
  assertEquals(normalizeBase64Media(`data:video/mp4;base64,${mp4AudioOnly}`), {
    ok: false,
    reason: "mime_mismatch",
  });

  const mp4Video = toB64(buildIsoMp4WithTracks(["vide"]));
  assertEquals(normalizeBase64Media(`data:audio/mp4;base64,${mp4Video}`), {
    ok: false,
    reason: "mime_mismatch",
  });
});

Deno.test("a video container too large to inspect fails closed instead of bypassing track validation", () => {
  const header = toB64(new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]));
  const payload = header + "A".repeat(20 * 1024 * 1024 + 64);
  assertEquals(payload.length > 20 * 1024 * 1024, true);
  assertEquals(normalizeBase64Media(`data:video/mp4;base64,${payload}`), {
    ok: false,
    reason: "mime_mismatch",
  });
  assertEquals(normalizeBase64Media(payload), { ok: false, reason: "mime_mismatch" });
  assertEquals(isDataUrlMimeCompatible(`data:video/mp4;base64,${payload}`), false);
});

Deno.test("EBML unknown-size Segment and prefix-truncated Cluster still settle a complete audio-only Tracks table", () => {
  const docBytes = asciiBytes("webm");
  const docTypeElem = new Uint8Array([0x42, 0x82, 0x80 | docBytes.length, ...docBytes]);
  const ebml = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x80 | docTypeElem.length, ...docTypeElem]);
  const audioEntry = new Uint8Array([0xae, 0x83, 0x83, 0x81, 0x02]);
  const tracks = new Uint8Array([0x16, 0x54, 0xae, 0x6b, 0x80 | audioEntry.length, ...audioEntry]);
  const unknownSizeSegment = new Uint8Array([
    0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
  ]);
  const cluster = new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x81, 0x00]);

  // Unknown-size Segment + complete audio-only Tracks + Cluster -> proven no_video
  const unknownSegWithCluster = concatBytes(ebml, unknownSizeSegment, tracks, cluster);
  assertEquals(inspectVideoContainerTrack(unknownSegWithCluster), "no_video");
  assertEquals(inspectVideoContainerTrack(unknownSegWithCluster, { isPrefix: true }), "no_video");
  const unknownSegB64 = toB64(unknownSegWithCluster);
  assertEquals(normalizeBase64Media(unknownSegB64), { ok: false, reason: "mime_mismatch" });
  assertEquals(normalizeBase64Media(`data:video/webm;base64,${unknownSegB64}`), {
    ok: false,
    reason: "mime_mismatch",
  });

  // 4096-byte prefix of finite Segment truncated inside Cluster after complete Tracks -> no_video
  const largeClusterHeader = new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x4f, 0xff]);
  const largeSegmentHeader = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x50, 0x0f]);
  const prefix4k = new Uint8Array(4096);
  const head = concatBytes(ebml, largeSegmentHeader, tracks, largeClusterHeader);
  prefix4k.set(head, 0);
  assertEquals(inspectVideoContainerTrack(prefix4k, { isPrefix: true }), "no_video");

  // Unknown-size Segment with complete audio-only Tracks but NO Cluster yet -> unknown
  const unknownSegNoCluster = concatBytes(ebml, unknownSizeSegment, tracks);
  assertEquals(inspectVideoContainerTrack(unknownSegNoCluster), "unknown");

  // Unknown-size Segment whose Tracks itself is truncated -> unknown
  const truncatedTracks = new Uint8Array([0x16, 0x54, 0xae, 0x6b, 0x9f, 0xae, 0x83, 0x83, 0x81, 0x02]);
  assertEquals(
    inspectVideoContainerTrack(concatBytes(ebml, unknownSizeSegment, truncatedTracks)),
    "unknown",
  );
});
