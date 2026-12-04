import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { relayUploadTarget } from "./mediaRelay.ts";
import { resolveUpload } from "../cloudinary-upload/uploadPolicy.ts";
import { type DnsResolver, probeMediaUrl } from "../_shared/mediaUrlSecurity.ts";

Deno.test("the relay never invents .bin or another unknown suffix", () => {
  assertEquals(relayUploadTarget("https://cdn.example/files/photo.png?x=1").fileName, "photo.png");
  const sniffed = relayUploadTarget("https://cdn.example/download", "application/pdf");
  assertEquals(sniffed, { fileName: "download.pdf", fileType: "document" });
  const unknown = relayUploadTarget("payload.bin", "image/png");
  assertEquals(unknown.fileName, "payload.png");
  assertEquals(unknown.fileName.endsWith(".bin"), false);
  const bare = relayUploadTarget("clip.bin", null);
  assertEquals(bare.fileName.includes("."), false);
  assertEquals(relayUploadTarget("", "video/mp4", "abc").fileName, "abc.mp4");
});

Deno.test("extensionless URL whose HEAD reports image/jpeg and GET returns MP4 resolves as video", async () => {
  const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const publicDns: DnsResolver = (_host, rt) => Promise.resolve(rt === "A" ? ["93.184.216.34"] : []);
  const fetcher = (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "HEAD") {
      return Promise.resolve(new Response(null, { status: 200, headers: { "content-type": "image/jpeg" } }));
    }
    return Promise.resolve(new Response(mp4Bytes, { status: 200, headers: { "content-type": "video/mp4" } }));
  };

  const url = "https://cdn.example.com/media/opaque-asset";
  const probe = await probeMediaUrl(url, { resolveDns: publicDns, fetcher, enforceMaxBytes: false });
  assertEquals(probe.ok, true);
  if (!probe.ok) return;

  const target = relayUploadTarget(probe.finalUrl, probe.contentType, "id-1", { synthesizeExtension: false });
  assertEquals(target.fileName, "opaque-asset");

  const getRes = await fetcher(url, { method: "GET" });
  const bytes = new Uint8Array(await getRes.arrayBuffer());
  const resolved = resolveUpload({
    fileName: target.fileName,
    fileType: target.fileType,
    bytes,
    contentType: getRes.headers.get("content-type"),
    isExternalUrl: true,
  });
  assertEquals(resolved.ok, true);
  if (resolved.ok) {
    assertEquals(resolved.upload.ext, "mp4");
    assertEquals(resolved.upload.entry.storedFileType, "video");
    assertEquals(resolved.upload.entry.mime, "video/mp4");
  }
});

Deno.test("multi-dot and extensionless URLs produce deterministic extension-free names across retries", () => {
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const firstMultiDot = relayUploadTarget("https://cdn.example.com/asset.v1.bin", "application/octet-stream", "fallback-1", {
    synthesizeExtension: false,
  });
  const secondMultiDot = relayUploadTarget("https://cdn.example.com/asset.v1.bin", "application/octet-stream", "fallback-2", {
    synthesizeExtension: false,
  });
  assertEquals(firstMultiDot.fileName, "asset_v1");
  assertEquals(secondMultiDot.fileName, firstMultiDot.fileName);
  assertEquals(firstMultiDot.fileName.includes("."), false);

  const hero1 = relayUploadTarget("https://cdn.example.com/media/hero-banner", null, undefined, {
    synthesizeExtension: false,
  });
  const hero2 = relayUploadTarget("https://cdn.example.com/media/hero-banner", null, undefined, {
    synthesizeExtension: false,
  });
  assertEquals(hero1.fileName, "hero-banner");
  assertEquals(hero2.fileName, "hero-banner");

  const root1 = relayUploadTarget("https://cdn.example.com/", null, undefined, { synthesizeExtension: false });
  const root2 = relayUploadTarget("https://cdn.example.com/", null, undefined, { synthesizeExtension: false });
  const otherRoot = relayUploadTarget("https://other.example.com/", null, undefined, { synthesizeExtension: false });
  assertEquals(root1.fileName, root2.fileName);
  assertEquals(root1.fileName.includes("."), false);
  assertEquals(root1.fileName === otherRoot.fileName, false);

  const resolved = resolveUpload({
    fileName: firstMultiDot.fileName,
    fileType: firstMultiDot.fileType,
    bytes: jpegBytes,
    contentType: "image/jpeg",
    isExternalUrl: true,
  });
  assertEquals(resolved.ok, true);
  if (resolved.ok) {
    assertEquals(resolved.upload.ext, "jpg");
    assertEquals(resolved.upload.entry.storedFileType, "image");
  }
});
