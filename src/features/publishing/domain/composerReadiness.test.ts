import { describe, expect, it } from "vitest";
import {
  computeComposerReadiness,
  readPlatformCaptions,
  resolveComposerCaption,
  resolvePlatformCopyOverrides,
  type ComposerReadinessInput,
} from "./composerReadiness";

const baseInput = (overrides: Partial<ComposerReadinessInput> = {}): ComposerReadinessInput => ({
  selectedPlatforms: [],
  selectedAccountIds: [],
  accounts: [],
  uploadMethod: "local",
  fileCount: 0,
  hasOnlyImages: false,
  masterCaption: "",
  captionLength: 0,
  characterLimit: null,
  hasUnsplashImages: false,
  isAttributionValid: true,
  tiktok: { privacyLevel: null, consentAgreed: false },
  youtube: { madeForKids: null, containsSyntheticMedia: null },
  pinterest: { boardId: null },
  reddit: { subreddit: null, title: null },
  scheduleEnabled: false,
  scheduledAt: null,
  copyOverrides: {},
  ...overrides,
});

const instagramAccount = { id: "ig-1", platform: "instagram" as const };
const tiktokAccount = { id: "tt-1", platform: "tiktok" as const };
const youtubeAccount = { id: "yt-1", platform: "youtube" as const };

describe("the readiness of the composer", () => {
  it("asks TikTok for a privacy level and a consent it cannot default", () => {
    const readiness = computeComposerReadiness(baseInput({
      selectedPlatforms: ["tiktok"],
      selectedAccountIds: ["tt-1"],
      accounts: [tiktokAccount],
    }));

    const tiktok = readiness.platforms.find((entry) => entry.platform === "tiktok");
    expect(tiktok?.missing).toEqual(["tiktok_privacy_level", "tiktok_consent"]);
    expect(readiness.firstIncompletePlatform).toBe("tiktok");
  });

  it("accepts a TikTok privacy level and a consent", () => {
    const readiness = computeComposerReadiness(baseInput({
      selectedPlatforms: ["tiktok"],
      selectedAccountIds: ["tt-1"],
      accounts: [tiktokAccount],
      tiktok: { privacyLevel: "SELF_ONLY", consentAgreed: true },
    }));

    expect(readiness.complianceItems).toHaveLength(0);
    expect(readiness.firstIncompletePlatform).toBeNull();
  });

  it("warns that TikTok cannot publish a photo-only post", () => {
    const readiness = computeComposerReadiness(baseInput({
      selectedPlatforms: ["tiktok"],
      selectedAccountIds: ["tt-1"],
      accounts: [tiktokAccount],
      hasOnlyImages: true,
      fileCount: 2,
      tiktok: { privacyLevel: "SELF_ONLY", consentAgreed: true },
    }));

    const tiktok = readiness.platforms.find((entry) => entry.platform === "tiktok");
    expect(tiktok?.warnings).toEqual(["tiktok_photo_only"]);
    expect(readiness.warnings).toEqual([{ platform: "tiktok", code: "tiktok_photo_only" }]);
    expect(tiktok?.missing).toEqual([]);
  });

  it("asks YouTube for the two declarations the worker enforces", () => {
    const readiness = computeComposerReadiness(baseInput({
      selectedPlatforms: ["youtube"],
      selectedAccountIds: ["yt-1"],
      accounts: [youtubeAccount],
    }));

    const youtube = readiness.platforms.find((entry) => entry.platform === "youtube");
    expect(youtube?.missing).toEqual([
      "youtube_made_for_kids",
      "youtube_contains_synthetic_media",
    ]);
  });

  it("treats an unanswered YouTube declaration as missing and an answered one as given", () => {
    const readiness = computeComposerReadiness(baseInput({
      selectedPlatforms: ["youtube"],
      selectedAccountIds: ["yt-1"],
      accounts: [youtubeAccount],
      youtube: { madeForKids: false, containsSyntheticMedia: true },
    }));

    const youtube = readiness.platforms.find((entry) => entry.platform === "youtube");
    expect(youtube?.missing).toEqual([]);
    expect(youtube?.ready).toBe(true);
  });

  it("warns that a Composio-managed YouTube channel cannot publish yet", () => {
    const readiness = computeComposerReadiness(baseInput({
      selectedPlatforms: ["youtube"],
      selectedAccountIds: ["yt-1"],
      accounts: [{ ...youtubeAccount, auth_provider: "composio" }],
      youtube: { madeForKids: false, containsSyntheticMedia: false },
    }));

    const youtube = readiness.platforms.find((entry) => entry.platform === "youtube");
    expect(youtube?.warnings).toEqual(["youtube_composio_channel"]);
    expect(readiness.warnings).toEqual([{ platform: "youtube", code: "youtube_composio_channel" }]);
    expect(youtube?.missing).toEqual([]);
  });

  it("asks Pinterest for a board and Reddit for a subreddit and a title", () => {
    const readiness = computeComposerReadiness(baseInput({
      selectedPlatforms: ["pinterest", "reddit"],
      selectedAccountIds: ["pi-1", "rd-1"],
      accounts: [
        { id: "pi-1", platform: "pinterest" },
        { id: "rd-1", platform: "reddit" },
      ],
    }));

    expect(readiness.platforms.find((entry) => entry.platform === "pinterest")?.missing)
      .toEqual(["pinterest_board"]);
    expect(readiness.platforms.find((entry) => entry.platform === "reddit")?.missing)
      .toEqual(["reddit_subreddit", "reddit_title"]);
  });

  it("lists the checks of the dock", () => {
    const readiness = computeComposerReadiness(baseInput({
      selectedPlatforms: ["instagram", "tiktok"],
      selectedAccountIds: ["ig-1"],
      accounts: [instagramAccount, tiktokAccount],
      fileCount: 0,
      uploadMethod: "local",
      captionLength: 10,
      characterLimit: 280,
      scheduleEnabled: true,
      scheduledAt: null,
    }));

    const byId = new Map(readiness.checklist.map((item) => [item.id, item]));
    expect(byId.get("accounts")?.status).toBe("warn");
    expect(byId.get("media")?.status).toBe("warn");
    expect(byId.get("characterLimits")?.status).toBe("ok");
    expect(byId.get("tiktok")?.status).toBe("warn");
    expect(byId.get("schedule")?.status).toBe("warn");
    expect(byId.get("unsplashAttribution")?.status).toBe("ok");
  });

  it("marks account readiness incomplete when no target is selected", () => {
    const readiness = computeComposerReadiness(baseInput({
      selectedPlatforms: [],
      selectedAccountIds: [],
      accounts: [instagramAccount],
    }));

    const accounts = readiness.checklist.find((item) => item.id === "accounts");
    expect(accounts?.status).toBe("warn");
    expect(accounts?.missingCount).toBe(1);
  });

  it("refuses the caption that is longer than the tightest limit", () => {
    const readiness = computeComposerReadiness(baseInput({
      selectedPlatforms: ["twitter"],
      selectedAccountIds: ["tw-1"],
      accounts: [{ id: "tw-1", platform: "twitter" }],
      captionLength: 300,
      characterLimit: 280,
    }));

    const limits = readiness.checklist.find((item) => item.id === "characterLimits");
    expect(limits?.status).toBe("warn");
  });

  it("reports an Unsplash image without a valid attribution", () => {
    const readiness = computeComposerReadiness(baseInput({
      selectedPlatforms: ["instagram"],
      selectedAccountIds: ["ig-1"],
      accounts: [instagramAccount],
      hasUnsplashImages: true,
      isAttributionValid: false,
    }));

    const attribution = readiness.checklist.find((item) => item.id === "unsplashAttribution");
    expect(attribution?.status).toBe("warn");
  });

  it("does not offer the platforms that need media to a text-only post", () => {
    const readiness = computeComposerReadiness(baseInput({
      uploadMethod: "text",
      selectedPlatforms: ["instagram", "twitter"],
      selectedAccountIds: ["ig-1", "tw-1"],
      accounts: [instagramAccount, { id: "tw-1", platform: "twitter" }],
    }));

    expect(readiness.ineligibleTargets).toEqual(["instagram", "tiktok", "pinterest", "youtube"]);
  });

  it("keeps every platform eligible when the post carries media", () => {
    const readiness = computeComposerReadiness(baseInput({ uploadMethod: "local" }));
    expect(readiness.ineligibleTargets).toEqual([]);
  });
});

describe("the copy of a platform", () => {
  it("publishes its own copy when it has one", () => {
    const readiness = computeComposerReadiness(baseInput({
      selectedPlatforms: ["tiktok", "youtube"],
      selectedAccountIds: ["tt-1", "yt-1"],
      accounts: [tiktokAccount, youtubeAccount],
      masterCaption: "Master copy",
      copyOverrides: { tiktok: "TikTok copy", youtube: "YouTube copy" },
    }));

    expect(readiness.effectiveCaptions.tiktok).toBe("TikTok copy");
    expect(readiness.effectiveCaptions.youtube).toBe("YouTube copy");
  });

  it("falls back to the master copy when the override is empty", () => {
    const readiness = computeComposerReadiness(baseInput({
      selectedPlatforms: ["tiktok"],
      selectedAccountIds: ["tt-1"],
      accounts: [tiktokAccount],
      masterCaption: "Master copy",
      copyOverrides: { tiktok: "   " },
    }));

    expect(readiness.effectiveCaptions.tiktok).toBe("Master copy");
  });

  it("lets every platform carry its own copy", () => {
    const readiness = computeComposerReadiness(baseInput({
      selectedPlatforms: ["tiktok", "youtube", "twitter", "facebook", "linkedin", "pinterest", "reddit", "instagram"],
      selectedAccountIds: ["a"],
      accounts: [{ id: "a", platform: "instagram" }],
      masterCaption: "Master copy",
      copyOverrides: {
        linkedin: "LinkedIn override",
        pinterest: "Pin copy",
        reddit: "Reddit copy",
        instagram: "Instagram copy",
      },
    }));

    const byPlatform = new Map(readiness.copyDescriptors.map((entry) => [entry.platform, entry]));
    expect(byPlatform.get("tiktok")?.field).toBe("tiktokTitle");
    expect(byPlatform.get("youtube")?.field).toBe("youtubeDescription");
    expect(byPlatform.get("twitter")?.field).toBe("twitterCustomTitle");
    expect(byPlatform.get("facebook")?.field).toBe("facebookReelDescription");
    expect(byPlatform.get("linkedin")?.field).toBe("linkedinDescription");
    // Every platform can carry its own copy, and none of them refuses one.
    for (const descriptor of readiness.copyDescriptors) {
      expect(descriptor.overridable).toBe(true);
      expect(descriptor.reason).toBe("hasOverrideField");
    }
    expect(readiness.effectiveCaptions.linkedin).toBe("LinkedIn override");
    expect(readiness.effectiveCaptions.pinterest).toBe("Pin copy");
    expect(readiness.effectiveCaptions.reddit).toBe("Reddit copy");
    expect(readiness.effectiveCaptions.instagram).toBe("Instagram copy");
  });

  it("checks character limits against each platform's effective caption", () => {
    const overOverride = computeComposerReadiness(baseInput({
      selectedPlatforms: ["twitter"],
      selectedAccountIds: ["tw-1"],
      accounts: [{ id: "tw-1", platform: "twitter" }],
      masterCaption: "Short master",
      captionLength: 12,
      characterLimit: 280,
      copyOverrides: { twitter: "x".repeat(281) },
    }));
    expect(overOverride.hasCharacterLimitError).toBe(true);
    expect(overOverride.checklist.find((item) => item.id === "characterLimits")?.status).toBe("warn");

    const rescuedMaster = computeComposerReadiness(baseInput({
      selectedPlatforms: ["instagram", "twitter"],
      selectedAccountIds: ["ig-1", "tw-1"],
      accounts: [instagramAccount, { id: "tw-1", platform: "twitter" }],
      masterCaption: "m".repeat(350),
      captionLength: 350,
      characterLimit: 280,
      copyOverrides: { twitter: "Short X copy" },
    }));
    expect(rescuedMaster.hasCharacterLimitError).toBe(false);
    expect(rescuedMaster.checklist.find((item) => item.id === "characterLimits")?.status).toBe("ok");
  });

  it("allows long Twitter copy in thread mode or long-tweet mode while enforcing other platforms", () => {
    const threadOverride = computeComposerReadiness(baseInput({
      selectedPlatforms: ["twitter"],
      selectedAccountIds: ["tw-1"],
      accounts: [{ id: "tw-1", platform: "twitter" }],
      masterCaption: "Short master",
      captionLength: 12,
      characterLimit: 280,
      twitter: { threadMode: true, postAsLongTweet: false },
      copyOverrides: { twitter: "t".repeat(400) },
    }));
    expect(threadOverride.hasCharacterLimitError).toBe(false);
    expect(threadOverride.checklist.find((item) => item.id === "characterLimits")?.status).toBe("ok");

    const threadMaster = computeComposerReadiness(baseInput({
      selectedPlatforms: ["twitter"],
      selectedAccountIds: ["tw-1"],
      accounts: [{ id: "tw-1", platform: "twitter" }],
      masterCaption: "t".repeat(400),
      captionLength: 400,
      characterLimit: 280,
      twitter: { threadMode: true, postAsLongTweet: false },
    }));
    expect(threadMaster.hasCharacterLimitError).toBe(false);
    expect(threadMaster.checklist.find((item) => item.id === "characterLimits")?.status).toBe("ok");

    const longTweetOverride = computeComposerReadiness(baseInput({
      selectedPlatforms: ["twitter"],
      selectedAccountIds: ["tw-1"],
      accounts: [{ id: "tw-1", platform: "twitter" }],
      masterCaption: "Short master",
      captionLength: 12,
      characterLimit: 280,
      twitter: { threadMode: false, postAsLongTweet: true },
      copyOverrides: { twitter: "l".repeat(400) },
    }));
    expect(longTweetOverride.hasCharacterLimitError).toBe(false);

    const blueskyStillEnforced = computeComposerReadiness(baseInput({
      selectedPlatforms: ["twitter", "bluesky"],
      selectedAccountIds: ["tw-1", "bs-1"],
      accounts: [
        { id: "tw-1", platform: "twitter" },
        { id: "bs-1", platform: "bluesky" },
      ],
      masterCaption: "m".repeat(350),
      captionLength: 350,
      characterLimit: 280,
      twitter: { threadMode: true, postAsLongTweet: false },
    }));
    expect(blueskyStillEnforced.hasCharacterLimitError).toBe(true);
  });

  it("gives Facebook a reel description only when a reel is published and prefers it over platform copy on reels", () => {
    const feed = resolvePlatformCopyOverrides(
      {},
      { facebook: "Reel description" },
      ["feed"],
    );
    const feedBoth = resolvePlatformCopyOverrides(
      { facebook: "Facebook copy" },
      { facebook: "Reel description" },
      ["feed"],
    );
    const reel = resolvePlatformCopyOverrides(
      {},
      { facebook: "Reel description" },
      ["reel"],
    );
    const reelBoth = resolvePlatformCopyOverrides(
      { facebook: "Facebook copy" },
      { facebook: "Reel description" },
      ["reel"],
    );

    expect(feed.facebook).toBeUndefined();
    expect(feedBoth.facebook).toBe("Facebook copy");
    expect(reel.facebook).toBe("Reel description");
    expect(reelBoth.facebook).toBe("Reel description");
  });

  it("prefers the copy written for the platform over its legacy field", () => {
    const overrides = resolvePlatformCopyOverrides(
      { youtube: "YouTube copy" },
      { youtube: "YouTube description" },
      ["feed"],
    );
    expect(overrides.youtube).toBe("YouTube copy");
  });

  it("falls back to the legacy field of the platform", () => {
    const overrides = resolvePlatformCopyOverrides(
      {},
      { tiktok: "TikTok title", youtube: "YouTube description", twitter: "X title" },
      ["feed"],
    );
    expect(overrides.tiktok).toBe("TikTok title");
    expect(overrides.youtube).toBe("YouTube description");
    expect(overrides.twitter).toBe("X title");
  });

  it("ignores a blank copy of a platform", () => {
    const overrides = resolvePlatformCopyOverrides(
      { tiktok: "   " },
      { tiktok: "TikTok title" },
      ["feed"],
    );
    expect(overrides.tiktok).toBe("TikTok title");
  });

  it("reads the copy of every platform out of a stored metadata", () => {
    expect(readPlatformCaptions({
      platform_captions: { instagram: "Instagram copy", tiktok: "  ", twitter: 42 },
    })).toEqual({ instagram: "Instagram copy" });
    expect(readPlatformCaptions({})).toEqual({});
    expect(readPlatformCaptions(null)).toEqual({});
    expect(readPlatformCaptions({ platform_captions: "nope" })).toEqual({});
  });

  it("resolves a caption from the master copy and the overrides", () => {
    expect(resolveComposerCaption("tiktok", "Master", { tiktok: "Own" })).toBe("Own");
    expect(resolveComposerCaption("tiktok", "Master", {})).toBe("Master");
    expect(resolveComposerCaption("instagram", "Master", { instagram: "Own" })).toBe("Own");
  });

  it("reports everyTargetHasCopy from effective per-platform captions when master copy is blank", () => {
    const singleTargetWithOwnCopy = computeComposerReadiness(baseInput({
      uploadMethod: "text",
      selectedPlatforms: ["facebook"],
      selectedAccountIds: ["fb-1"],
      accounts: [{ id: "fb-1", platform: "facebook" }],
      masterCaption: "",
      captionLength: 0,
      copyOverrides: { facebook: "Facebook-only copy" },
    }));
    expect(singleTargetWithOwnCopy.everyTargetHasCopy).toBe(true);

    const multiTargetAllCovered = computeComposerReadiness(baseInput({
      uploadMethod: "text",
      selectedPlatforms: ["facebook", "linkedin"],
      selectedAccountIds: ["fb-1", "li-1"],
      accounts: [
        { id: "fb-1", platform: "facebook" },
        { id: "li-1", platform: "linkedin" },
      ],
      masterCaption: "   ",
      captionLength: 3,
      copyOverrides: { facebook: "FB copy", linkedin: "LI copy" },
    }));
    expect(multiTargetAllCovered.everyTargetHasCopy).toBe(true);

    const multiTargetMissingOne = computeComposerReadiness(baseInput({
      uploadMethod: "text",
      selectedPlatforms: ["facebook", "linkedin"],
      selectedAccountIds: ["fb-1", "li-1"],
      accounts: [
        { id: "fb-1", platform: "facebook" },
        { id: "li-1", platform: "linkedin" },
      ],
      masterCaption: "",
      captionLength: 0,
      copyOverrides: { facebook: "FB copy", linkedin: "   " },
    }));
    expect(multiTargetMissingOne.everyTargetHasCopy).toBe(false);
  });
});