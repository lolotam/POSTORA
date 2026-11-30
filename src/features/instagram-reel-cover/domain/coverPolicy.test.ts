import { describe, expect, it } from "vitest";

import { publishesAsInstagramReel, reelCoverRejection } from "../domain/coverPolicy";

describe("publishesAsInstagramReel", () => {
  const REEL_CASES: Array<{ label: string; files: Array<{ fileType: string }>; isReel: boolean }> = [
    // A video first is a Reel, whatever follows it.
    { label: "a video first", files: [{ fileType: "video" }, { fileType: "image" }], isReel: true },
    // An image first is a carousel, even when a later file is a video.
    { label: "an image first and a video later", files: [{ fileType: "image" }, { fileType: "video" }], isReel: false },
    { label: "a single image", files: [{ fileType: "image" }], isReel: false },
    { label: "a single GIF", files: [{ fileType: "gif" }], isReel: false },
    { label: "no media at all", files: [], isReel: false },
  ];

  it.each(REEL_CASES)("publishes $label as $isReel", ({ files, isReel }) => {
    expect(publishesAsInstagramReel(files)).toBe(isReel);
  });
});

describe("reelCoverRejection", () => {
  const ACCEPTED = [
    { label: "a JPEG", file: { name: "cover.jpg", type: "image/jpeg", size: 1024 } },
    { label: "a PNG", file: { name: "cover.png", type: "image/png", size: 1024 } },
    // The same JPEG under another name.
    { label: "a JPEG called image/jpg", file: { name: "cover.jpg", type: "image/jpg", size: 1024 } },
    { label: "a JPEG called image/pjpeg", file: { name: "cover.jpg", type: "image/pjpeg", size: 1024 } },
  ];

  it.each(ACCEPTED)("accepts $label", ({ file }) => {
    expect(reelCoverRejection(file)).toBeNull();
  });

  const REFUSED = [
    { label: "a GIF", file: { name: "cover.gif", type: "image/gif", size: 1024 } },
    { label: "a WebP", file: { name: "cover.webp", type: "image/webp", size: 1024 } },
    // A type the browser does not know: the extension decides.
    { label: "an unnamed GIF", file: { name: "cover.gif", type: "", size: 1024 } },
    { label: "an unnamed file that is really a GIF", file: { name: "cover.gif", type: "application/octet-stream", size: 1024 } },
  ];

  it.each(REFUSED)("refuses $label", ({ file }) => {
    expect(reelCoverRejection(file)).toBe("type");
  });

  it("accepts a file the browser could not type when its extension is a PNG", () => {
    expect(reelCoverRejection({ name: "cover.png", type: "", size: 1024 })).toBeNull();
    expect(reelCoverRejection({ name: "cover.png", type: "application/octet-stream", size: 1024 })).toBeNull();
  });

  it("refuses a cover over 8 MB and accepts one at the limit", () => {
    expect(reelCoverRejection({ name: "cover.jpg", type: "image/jpeg", size: 8 * 1024 * 1024 })).toBeNull();
    expect(reelCoverRejection({ name: "cover.jpg", type: "image/jpeg", size: 8 * 1024 * 1024 + 1 })).toBe("size");
  });
});
