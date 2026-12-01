import { describe, expect, it } from "vitest";

import { effectiveMediaKinds, urlMediaEntries } from "./mediaIntake";

describe("urlMediaEntries", () => {
  it("takes the media of the chosen mode only", () => {
    expect(urlMediaEntries({ urlMediaType: "images", imageUrls: "https://a.test/1.jpg\nhttps://a.test/2.jpg", videoUrl: "https://a.test/v.mp4" }))
      .toEqual([
        { kind: "image", url: "https://a.test/1.jpg" },
        { kind: "image", url: "https://a.test/2.jpg" },
      ]);
    expect(urlMediaEntries({ urlMediaType: "video", imageUrls: "https://a.test/1.jpg", videoUrl: "https://a.test/v.mp4" }))
      .toEqual([{ kind: "video", url: "https://a.test/v.mp4" }]);
  });

  it("takes nothing when the chosen mode has no input", () => {
    expect(urlMediaEntries({ urlMediaType: "video", imageUrls: "https://a.test/1.jpg", videoUrl: "  " })).toEqual([]);
    expect(urlMediaEntries({ urlMediaType: "images", imageUrls: "  \n ", videoUrl: "https://a.test/v.mp4" })).toEqual([]);
  });
});

describe("effectiveMediaKinds", () => {
  it("counts the local files first and the URL media after them", () => {
    expect(effectiveMediaKinds({
      fileTypes: ["image"],
      uploadMethod: "url",
      urlMedia: { urlMediaType: "images", imageUrls: "https://a.test/2.jpg", videoUrl: "" },
    })).toEqual(["image", "image"]);
  });

  it("ignores the image URLs the submission ignores in video mode", () => {
    // The video URL is empty, so the submission sends the local video alone.
    expect(effectiveMediaKinds({
      fileTypes: ["video"],
      uploadMethod: "url",
      urlMedia: { urlMediaType: "video", imageUrls: "https://a.test/1.jpg", videoUrl: "" },
    })).toEqual(["video"]);
  });

  it("counts a video URL as the one video it is", () => {
    expect(effectiveMediaKinds({
      fileTypes: [],
      uploadMethod: "url",
      urlMedia: { urlMediaType: "video", imageUrls: "", videoUrl: "https://a.test/v.mp4" },
    })).toEqual(["video"]);
  });

  it("ignores the URL media outside URL mode", () => {
    expect(effectiveMediaKinds({
      fileTypes: ["video"],
      uploadMethod: "local",
      urlMedia: { urlMediaType: "video", imageUrls: "", videoUrl: "https://a.test/v.mp4" },
    })).toEqual(["video"]);
  });
});
