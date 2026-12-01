import { describe, expect, it } from "vitest";

import {
  canonicalIntentJson,
  fingerprintYoutubeSettings,
  normalizeStoredFingerprintCaptionSummary,
} from "./submissionFingerprint";

describe("the submission fingerprint", () => {
  it("treats a missing cover and a null cover as the same intent", () => {
    // A post submitted before the cover existed carries no key at all, and one
    // submitted now carries a null: both mean "no cover was chosen".
    expect(canonicalIntentJson(fingerprintYoutubeSettings({ instagram_cover_url: null })))
      .toBe(canonicalIntentJson(fingerprintYoutubeSettings({})));
  });

  it("keeps a chosen cover in the intent", () => {
    const cover = "https://cdn.example.com/cover.jpg";
    expect(fingerprintYoutubeSettings({ instagram_cover_url: cover })).toEqual({ instagram_cover_url: cover });
    expect(canonicalIntentJson(fingerprintYoutubeSettings({ instagram_cover_url: cover })))
      .not.toBe(canonicalIntentJson(fingerprintYoutubeSettings({})));
  });

  it("digests the caption instead of storing it", () => {
    const fingerprinted = fingerprintYoutubeSettings({
      youtube_caption: { language: "en", name: "Captions", format: "srt", content: "1\n00:00:00,000 --> 00:00:01,000\nHello" },
    });
    const caption = fingerprinted.youtube_caption as Record<string, unknown>;
    expect(caption.content).toBeUndefined();
    expect(String(caption.content_digest)).toContain("fnv1a64:");
  });

  it("matches a stored fingerprint whose caption was scrubbed on settlement", () => {
    const stored = canonicalIntentJson({
      youtube: { youtube_caption: { language: "en", name: "Captions", format: "srt", content_digest: "fnv1a64:abc:1", byte_length: 1 } },
    });
    const summary = normalizeStoredFingerprintCaptionSummary(stored);
    expect(summary).not.toBeNull();
    expect(String(summary)).toContain('"format":"srt"');
    expect(String(summary)).not.toContain("content_digest");
  });

  it("matches a scrubbed caption with no cover, however the cover is recorded", () => {
    // A submission made before the cover existed stores no cover key at all; one
    // made now stores a null. Both mean "no cover was chosen", so the settled
    // recovery comparison must not read them as different.
    const captionSummary = { language: "en", name: "Captions", format: "srt" };

    // The stored fingerprint: the caption carries its digest, never its content.
    const storedWith = (settings: Record<string, unknown>) =>
      canonicalIntentJson({
        platforms: ["youtube"],
        youtube: fingerprintYoutubeSettings({
          youtube_caption: { ...captionSummary, content_digest: "fnv1a64:abc:12", byte_length: 12 },
          ...settings,
        }),
      });

    // The settled envelope the composer compares against: the scrubbed caption's
    // summary, and the raw settings through the same normalization.
    const settledWith = (settings: Record<string, unknown>) =>
      canonicalIntentJson({
        platforms: ["youtube"],
        youtube: fingerprintYoutubeSettings({ youtube_caption: { ...captionSummary }, ...settings }),
      });

    // The retry's raw settings always carry the key; a null cover must match both
    // a stored null and a stored absence.
    const retry = { instagram_cover_url: null };
    expect(normalizeStoredFingerprintCaptionSummary(storedWith({}))).toBe(settledWith(retry));
    expect(normalizeStoredFingerprintCaptionSummary(storedWith(retry))).toBe(settledWith(retry));

    // A cover that WAS chosen stays part of the intent on both sides.
    const chosen = { instagram_cover_url: "https://cdn.example.com/cover.jpg" };
    expect(normalizeStoredFingerprintCaptionSummary(storedWith(chosen))).toBe(settledWith(chosen));
  });
});
