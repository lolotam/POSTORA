import { describe, expect, it } from "vitest";

import {
  allowsReelCover,
  coverImageFileName,
  publishesAsInstagramReel,
  reelCoverRejection,
  sniffCoverImageKind,
} from "../domain/coverPolicy";

const JPEG_HEADER = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF_HEADER = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);

describe("sniffCoverImageKind", () => {
  it("reads the image kind from the bytes, not from the name", () => {
    expect(sniffCoverImageKind(JPEG_HEADER)).toBe("jpeg");
    expect(sniffCoverImageKind(PNG_HEADER)).toBe("png");
    expect(sniffCoverImageKind(GIF_HEADER)).toBeNull();
    expect(sniffCoverImageKind(new Uint8Array([0x00]))).toBeNull();
  });

  it("gives the uploader the extension the bytes deserve", () => {
    expect(coverImageFileName("cover.png", "jpeg")).toBe("cover.jpg");
    expect(coverImageFileName("cover.jpg", "png")).toBe("cover.png");
    expect(coverImageFileName("cover", "png")).toBe("cover.png");
  });
});

describe("reelCoverRejection", () => {
  it("accepts a JPEG or a PNG of the right size", () => {
    expect(reelCoverRejection({ name: "cover.jpg", type: "image/jpeg", size: 1024 }, "jpeg")).toBeNull();
    expect(reelCoverRejection({ name: "cover.png", type: "image/png", size: 1024 }, "png")).toBeNull();
    // A file the browser mislabelled is judged by its bytes.
    expect(reelCoverRejection({ name: "cover.gif", type: "image/gif", size: 1024 }, "png")).toBeNull();
  });

  it("refuses anything that is not a JPEG or a PNG", () => {
    expect(reelCoverRejection({ name: "cover.gif", type: "image/gif", size: 1024 }, null)).toBe("type");
    expect(reelCoverRejection({ name: "cover.png", type: "image/png", size: 1024 }, null)).toBe("type");
  });

  it("refuses a cover over 8 MB and accepts one at the limit", () => {
    expect(reelCoverRejection({ name: "cover.jpg", type: "image/jpeg", size: 8 * 1024 * 1024 }, "jpeg")).toBeNull();
    expect(reelCoverRejection({ name: "cover.jpg", type: "image/jpeg", size: 8 * 1024 * 1024 + 1 }, "jpeg")).toBe("size");
  });
});

describe("the Reel rules", () => {
  const REEL_CASES: Array<{ label: string; kinds: string[]; isReel: boolean }> = [
    // A video first is a Reel, whatever follows it.
    { label: "a video first", kinds: ["video", "image"], isReel: true },
    // An image first is a carousel, even when a later file is a video.
    { label: "an image first and a video later", kinds: ["image", "video"], isReel: false },
    { label: "a single image", kinds: ["image"], isReel: false },
    { label: "a single GIF", kinds: ["gif"], isReel: false },
    { label: "no media at all", kinds: [], isReel: false },
  ];

  it.each(REEL_CASES)("publishes $label as a Reel: $isReel", ({ kinds, isReel }) => {
    expect(publishesAsInstagramReel(kinds)).toBe(isReel);
  });

  const COVER_CASES: Array<{ label: string; kinds: string[]; allowed: boolean }> = [
    { label: "a single video", kinds: ["video"], allowed: true },
    { label: "a video with another item", kinds: ["video", "image"], allowed: false },
    { label: "a single image", kinds: ["image"], allowed: false },
    { label: "no media at all", kinds: [], allowed: false },
  ];

  it.each(COVER_CASES)("allows a cover for $label: $allowed", ({ kinds, allowed }) => {
    expect(allowsReelCover(kinds)).toBe(allowed);
  });
});
