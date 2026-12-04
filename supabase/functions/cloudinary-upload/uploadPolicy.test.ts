import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  BodyTooLargeError,
  estimateBase64DecodedBytes,
  isAdvertisedBodyTooLarge,
  limitProvidersForKind,
  matchingDuplicateId,
  readJsonBodyCapped,
  resolveUpload,
} from "./uploadPolicy.ts";
import { MEDIA_DECODED_BYTE_CAP, MEDIA_JSON_BODY_BYTE_CAP } from "../_shared/mediaTypes.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

Deno.test("an extensionless upload resolves from sniffed bytes", () => {
  const resolved = resolveUpload({ fileName: "app_favicon", fileType: "image", bytes: PNG });
  assertEquals(resolved.ok, true);
  if (resolved.ok) {
    assertEquals(resolved.upload.ext, "png");
    assertEquals(resolved.upload.entry.mime, "image/png");
    assertEquals(resolved.upload.entry.storedFileType, "image");
  }
});

Deno.test("an excluded or unsupported extension is rejected", () => {
  assertEquals(resolveUpload({ fileName: "virus.exe", fileType: "raw" }).ok, false);
  assertEquals(resolveUpload({ fileName: "page.html", fileType: "raw" }).ok, false);
  assertEquals(resolveUpload({ fileName: "clip.avi", fileType: "video" }).ok, false);
  const csv = resolveUpload({ fileName: "x.csv", fileType: "raw" });
  assertEquals(csv.ok && csv.upload.entry.storedFileType, "document");
  assertEquals(csv.ok && csv.upload.entry.mime, "text/csv");
  const gif = resolveUpload({ fileName: "a.GIF", fileType: "gif" });
  assertEquals(gif.ok && gif.upload.entry.storedFileType, "image");
  assertEquals(gif.ok && gif.upload.entry.mime, "image/gif");
});

Deno.test("a URL query is stripped before the file is classified", () => {
  const resolved = resolveUpload({ fileName: "https://cdn.example/files/تقرير.pdf?token=secret", fileType: "document" });
  assertEquals(resolved.ok, true);
  if (resolved.ok) {
    assertEquals(resolved.upload.ext, "pdf");
    assertEquals(resolved.upload.originalFilename, "تقرير.pdf");
  }
});

Deno.test("two same-size documents are not treated as one upload, and duplicates require matching file_type and mime_type", () => {
  const candidates = [
    { id: "a", file_size: 100, file_type: "image", mime_type: "image/png" },
    { id: "b", file_size: 100, file_type: "video", mime_type: "video/mp4" },
  ];
  assertEquals(matchingDuplicateId({ kind: "document", size: 100, mimeType: "application/pdf" }, candidates), null);
  assertEquals(matchingDuplicateId({ kind: "audio", size: 100, mimeType: "audio/mpeg" }, candidates), null);
  assertEquals(matchingDuplicateId({ kind: "archive", size: 100, mimeType: "application/zip" }, candidates), null);
  assertEquals(matchingDuplicateId({ kind: "image", size: 100, mimeType: "image/png" }, candidates), "a");
  assertEquals(matchingDuplicateId({ kind: "image", size: 100, mimeType: "image/jpeg" }, candidates), null);
  assertEquals(matchingDuplicateId({ kind: "video", size: 100, mimeType: "video/mp4" }, candidates), "b");
  assertEquals(matchingDuplicateId({ kind: "video", size: 100, mimeType: "video/quicktime" }, candidates), null);
});

Deno.test("documents are sent only to Openinary", () => {
  assertEquals(limitProvidersForKind("document", ["openinary", "cloudinary"], ["openinary", "cloudinary"]), {
    attempted: ["openinary"],
    required: ["openinary"],
  });
  assertEquals(limitProvidersForKind("image", ["openinary", "cloudinary"], ["cloudinary"]).attempted, ["openinary", "cloudinary"]);
});

Deno.test("an oversized body is rejected before JSON.parse", async () => {
  assertEquals(isAdvertisedBodyTooLarge(String(MEDIA_JSON_BODY_BYTE_CAP + 1)), true);
  assertEquals(isAdvertisedBodyTooLarge(String(MEDIA_JSON_BODY_BYTE_CAP)), false);
  const req = new Request("http://local/upload", {
    method: "POST",
    body: "{this is not json",
    headers: { "content-type": "application/json" },
  });
  await assertRejects(() => readJsonBodyCapped(req, 8), BodyTooLargeError);
  assertEquals(estimateBase64DecodedBytes("data:application/pdf;base64," + "A".repeat(20)), 15);
  assertEquals(MEDIA_DECODED_BYTE_CAP, 10 * 1024 * 1024);
});

Deno.test("dotted names without a real extension fall through to byte sniffing instead of being refused", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  for (const fileName of ["IMG_2026.09_bg-removed", "Screenshot 2026.09.28", "photo.v2_enhanced-sharpen"]) {
    const resolved = resolveUpload({ fileName, fileType: "image", bytes: png });
    assertEquals(resolved.ok, true, fileName);
    if (resolved.ok) assertEquals(resolved.upload.ext, "png", fileName);
  }
  const exe = resolveUpload({ fileName: "setup.exe", fileType: "raw" });
  assertEquals(exe.ok, false);
  const sevenZip = resolveUpload({ fileName: "backup.7z", fileType: "raw" });
  assertEquals(sevenZip.ok, true);
});

Deno.test("external URL ingestion prefers GET bytes and Content-Type over misleading URL suffixes or multi-dot stems", () => {
  const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

  const misleadingJpg = resolveUpload({
    fileName: "preview.jpg",
    fileType: "image",
    bytes: mp4Bytes,
    contentType: "video/mp4",
    isExternalUrl: true,
  });
  assertEquals(misleadingJpg.ok, true);
  if (misleadingJpg.ok) {
    assertEquals(misleadingJpg.upload.ext, "mp4");
    assertEquals(misleadingJpg.upload.entry.storedFileType, "video");
    assertEquals(misleadingJpg.upload.entry.mime, "video/mp4");
  }

  const headerOnlyMp4 = resolveUpload({
    fileName: "preview.jpg",
    fileType: "image",
    bytes: new Uint8Array(0),
    contentType: "video/mp4",
    isExternalUrl: true,
  });
  assertEquals(headerOnlyMp4.ok, true);
  if (headerOnlyMp4.ok) {
    assertEquals(headerOnlyMp4.upload.ext, "mp4");
    assertEquals(headerOnlyMp4.upload.entry.storedFileType, "video");
  }

  const multiDotBin = resolveUpload({
    fileName: "asset.v1.bin",
    fileType: "image",
    bytes: jpegBytes,
    contentType: "application/octet-stream",
    isExternalUrl: true,
  });
  assertEquals(multiDotBin.ok, true);
  if (multiDotBin.ok) {
    assertEquals(multiDotBin.upload.ext, "jpg");
    assertEquals(multiDotBin.upload.entry.storedFileType, "image");
  }

  // Direct non-URL uploads still reject misleading/unsupported explicit extensions.
  assertEquals(
    resolveUpload({ fileName: "asset.v1.bin", fileType: "image", bytes: jpegBytes }).ok,
    false,
  );
});

Deno.test("generic HEIF brands mif1/msf1 preserve compatible image/heif types instead of forcing .heic", () => {
  const mif1Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x69, 0x66, 0x31]);
  const msf1Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x73, 0x66, 0x31]);
  const heicBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);

  const byHeader = resolveUpload({
    fileName: "photo.jpg",
    fileType: "image",
    bytes: mif1Bytes,
    contentType: "image/heif",
    isExternalUrl: true,
  });
  assertEquals(byHeader.ok, true);
  if (byHeader.ok) {
    assertEquals(byHeader.upload.ext, "heif");
    assertEquals(byHeader.upload.entry.mime, "image/heif");
  }

  const byFilename = resolveUpload({
    fileName: "photo.heif",
    fileType: "image",
    bytes: msf1Bytes,
    contentType: "application/octet-stream",
    isExternalUrl: true,
  });
  assertEquals(byFilename.ok, true);
  if (byFilename.ok) {
    assertEquals(byFilename.upload.ext, "heif");
    assertEquals(byFilename.upload.entry.mime, "image/heif");
  }

  const heicSpecific = resolveUpload({
    fileName: "photo.heif",
    fileType: "image",
    bytes: heicBytes,
    contentType: "image/heif",
    isExternalUrl: true,
  });
  assertEquals(heicSpecific.ok, true);
  if (heicSpecific.ok) {
    assertEquals(heicSpecific.upload.ext, "heic");
    assertEquals(heicSpecific.upload.entry.mime, "image/heic");
  }

  const psdBytes = new Uint8Array([0x38, 0x42, 0x50, 0x53, 0x00, 0x01, 0x00, 0x00]);
  const psdResolved = resolveUpload({ fileName: "layered", fileType: "image", bytes: psdBytes });
  assertEquals(psdResolved.ok, true);
  if (psdResolved.ok) {
    assertEquals(psdResolved.upload.ext, "psd");
    assertEquals(psdResolved.upload.entry.mime, "image/vnd.adobe.photoshop");
  }
});
