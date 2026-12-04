import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  describeBase64Failure,
  hasConfirmedVideoDataUrlBytes,
  hasConfirmedVideoTrackDataUrlBytes,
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
