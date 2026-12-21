/**
 * The composer caption fixes for the first Neon review round of #738.
 *
 * The regressions wire the real settings hook and the real attribution hook
 * the way CreatePost does, then inspect the serialized metadata and the
 * worker's own caption resolver, so a composer state can never disagree with
 * what a platform publishes.
 *
 * GR-001/P1: the synchronized caption writer must keep the creator's words.
 * A legacy-only, map-only or synchronized copy gains the credit exactly once
 * and never becomes a credit-only shadow of an existing caption.
 * GR-005: the Facebook feed and the Reel are distinct surfaces with distinct
 * texts, credited and validated separately.
 * GR-002/GR-004/GR-006: a caption is credited when it first enters use, a
 * same-batch reset wins over a stale write, the manual append follows the
 * same target policy as the automatic one, and recreated callbacks never
 * bring a removed credit back.
 */
import { act, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Platform } from "@/lib/types";
import { usePlatformSettings } from "./usePlatformSettings";
import { useUnsplashAttribution } from "./useUnsplashAttribution";
import { resolvePlatformCopyOverrides } from "@/features/publishing/domain/composerReadiness";
import { resolvePlatformCaption } from "../../supabase/functions/_shared/platforms/caption";
import type { UploadedFile } from "./usePostForm";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const CREDIT = "\n\n📷 Photo by Ada Lovelace on Unsplash";

function photographerFile(name: string, id: string): UploadedFile {
  return {
    id,
    previewUrl: "https://images.unsplash.com/photo-1",
    fileType: "image",
    uploaded: true,
    mediaSource: "unsplash",
    photographerName: name,
    photographerUrl: `https://unsplash.com/@${name.toLowerCase().replace(/\s+/g, "-")}`,
    unsplashUrl: "https://unsplash.com/photos/1",
  } as unknown as UploadedFile;
}

function unsplashFile(): UploadedFile {
  return photographerFile("Ada Lovelace", "u1");
}

type Settings = ReturnType<typeof usePlatformSettings>;
type Attribution = ReturnType<typeof useUnsplashAttribution>;
type Metadata = Parameters<typeof resolvePlatformCaption>[2];

interface Exposed {
  settings: Settings;
  attribution: Attribution;
  caption: string;
  copyOverrides: Partial<Record<Platform, string>>;
  replaceMaster: (value: string) => void;
  setSelectedPlatforms: (platforms: Platform[]) => void;
  setFacebookPostTypes: (types: ("feed" | "story" | "reel")[]) => void;
  setFiles: (files: UploadedFile[]) => void;
}

const exposed = {} as Exposed;

interface FixtureProps {
  files: UploadedFile[];
  initialMaster: string;
  initialSelected: Platform[];
  facebookPostTypes?: ("feed" | "story" | "reel")[];
  autoAppend?: boolean;
  freshSetters?: boolean;
}

/**
 * The composer wiring in miniature: the copy overrides are resolved from the
 * platform copy map and the legacy fields exactly as CreatePost resolves
 * them, and the attribution hook receives the Facebook surfaces.
 */
function ComposerFixture(props: FixtureProps) {
  const [caption, setCaption] = useState(props.initialMaster);
  const [selectedPlatforms, setSelectedPlatforms] = useState(props.initialSelected);
  const [files, setFiles] = useState(props.files);
  const [facebookPostTypes, setFacebookPostTypes] = useState<("feed" | "story" | "reel")[]>(
    props.facebookPostTypes ?? ["feed", "reel"],
  );
  const settings = usePlatformSettings("user-1", ["acc-1"], selectedPlatforms, false);

  const copyOverrides = resolvePlatformCopyOverrides(
    settings.platformCaptions,
    {
      tiktok: settings.tiktokTitle,
      youtube: settings.youtubeDescription,
      twitter: settings.twitterCustomTitle,
      linkedin: settings.linkedinDescription,
      facebook: settings.facebookReelDescription,
    },
    facebookPostTypes,
  );

  // A caller whose setters are recreated on every render, the way a reviewer
  // would stress the effect dependencies.
  const unstableSetCaption = (update: string | ((prev: string) => string)) => setCaption(update);
  const unstableSetPlatformCaption: typeof settings.setPlatformCaption = (platform, value, options) =>
    settings.setPlatformCaption(platform, value, options);

  const attribution = useUnsplashAttribution({
    files,
    caption,
    setCaption: props.freshSetters ? unstableSetCaption : setCaption,
    autoAppend: props.autoAppend ?? true,
    selectedPlatforms,
    copyOverrides,
    setPlatformCaption: props.freshSetters ? unstableSetPlatformCaption : settings.setPlatformCaption,
    facebookSurfaces: {
      feedSelected: facebookPostTypes.includes("feed"),
      reelSelected: facebookPostTypes.includes("reel"),
      feedOwnText: settings.platformCaptions.facebook ?? "",
      reelDescription: settings.facebookReelDescription,
    },
  });

  exposed.settings = settings;
  exposed.attribution = attribution;
  exposed.caption = caption;
  exposed.copyOverrides = copyOverrides;
  exposed.replaceMaster = (value: string) => setCaption(value);
  exposed.setSelectedPlatforms = setSelectedPlatforms;
  exposed.setFacebookPostTypes = setFacebookPostTypes;
  exposed.setFiles = setFiles;
  return null;
}

function mountFixture(props: FixtureProps) {
  return render(<ComposerFixture {...props} />);
}

function metadataOf(): Record<string, unknown> {
  return exposed.settings.buildPostMetadata() as unknown as Record<string, unknown>;
}

function workerCaption(
  platform: Parameters<typeof resolvePlatformCaption>[0],
  master: string,
  metadata: Record<string, unknown>,
  options?: Parameters<typeof resolvePlatformCaption>[3],
): string {
  return resolvePlatformCaption(platform, master, metadata as Metadata, options);
}

function creditCount(text: string): number {
  return (text.match(/Photo by Ada Lovelace/g) ?? []).length;
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the synchronized caption writer keeps the creator's words", () => {
  it("preserves legacy-only TikTok copy when the credit timer runs", () => {
    mountFixture({ files: [unsplashFile()], initialMaster: "Master copy", initialSelected: ["tiktok"] });
    act(() => vi.advanceTimersByTime(150));
    expect(exposed.caption).toBe("Master copy" + CREDIT);

    // The divergence the review reproduced: the legacy field holds the words,
    // the platform copy map holds nothing.
    act(() => exposed.settings.setTiktokTitle("Legacy text"));
    act(() => vi.advanceTimersByTime(150));

    const expected = "Legacy text" + CREDIT;
    expect(exposed.settings.platformCaptions.tiktok).toBe(expected);
    expect(exposed.settings.tiktokTitle).toBe(expected);

    const metadata = metadataOf();
    expect(metadata.platform_captions).toEqual({ tiktok: expected });
    expect(metadata.tiktok_title).toBe(expected);
    const published = workerCaption("tiktok", exposed.caption, metadata);
    expect(published).toBe(expected);
    expect(creditCount(published)).toBe(1);
  });

  it("preserves map-only LinkedIn copy when the credit timer runs", () => {
    mountFixture({ files: [unsplashFile()], initialMaster: "Master copy", initialSelected: ["linkedin"] });
    act(() => vi.advanceTimersByTime(150));

    // The restore paths write the platform copy map without the legacy field.
    act(() => exposed.settings.replacePlatformCaptions({ linkedin: "Map text" }));
    act(() => vi.advanceTimersByTime(150));

    const expected = "Map text" + CREDIT;
    expect(exposed.settings.platformCaptions.linkedin).toBe(expected);
    expect(exposed.settings.linkedinDescription).toBe(expected);

    const metadata = metadataOf();
    expect(metadata.linkedin_description).toBe(expected);
    expect(creditCount(workerCaption("linkedin", exposed.caption, metadata))).toBe(1);
  });

  it("credits a map-only Facebook copy without creating a credit-only Reel description", () => {
    mountFixture({ files: [unsplashFile()], initialMaster: "Master copy", initialSelected: ["facebook"] });
    act(() => vi.advanceTimersByTime(150));

    act(() => exposed.settings.replacePlatformCaptions({ facebook: "FB map caption" }));
    act(() => vi.advanceTimersByTime(150));

    const expected = "FB map caption" + CREDIT;
    // The Reel description never becomes a credit-only shadow of the map copy.
    expect(exposed.settings.facebookReelDescription).toBe("");
    expect(exposed.settings.platformCaptions.facebook).toBe(expected);

    const metadata = metadataOf();
    expect(metadata.platform_captions).toEqual({ facebook: expected });
    expect(metadata.facebook_reel_description).toBeNull();
    // The worker's two Facebook resolutions: the feed publishes the map copy,
    // and the Reel falls through the blank description to the same copy.
    expect(workerCaption("facebook", exposed.caption, metadata, { facebookMediaKind: "feed" })).toBe(expected);
    expect(workerCaption("facebook", exposed.caption, metadata, { facebookMediaKind: "reel" })).toBe(expected);
  });

  it("credits the Reel description and the inherited feed text as distinct captions", () => {
    mountFixture({ files: [unsplashFile()], initialMaster: "Master copy", initialSelected: ["facebook"] });
    act(() => vi.advanceTimersByTime(150));

    // Only a Reel description exists: the feed inherits the master copy.
    act(() => exposed.settings.setFacebookReelDescription("Reel desc"));
    act(() => vi.advanceTimersByTime(150));

    const reel = "Reel desc" + CREDIT;
    const feed = "Master copy" + CREDIT;
    // The feed keeps inheriting the master copy: no credit-only feed override.
    expect(exposed.settings.platformCaptions.facebook).toBeUndefined();
    expect(exposed.settings.facebookReelDescription).toBe(reel);
    expect(exposed.caption).toBe(feed);

    const metadata = metadataOf();
    expect(metadata.facebook_reel_description).toBe(reel);
    expect((metadata.platform_captions as Record<string, string> | null)?.facebook).toBeUndefined();
    expect(workerCaption("facebook", exposed.caption, metadata, { facebookMediaKind: "feed" })).toBe(feed);
    expect(workerCaption("facebook", exposed.caption, metadata, { facebookMediaKind: "reel" })).toBe(reel);
  });

  it("leaves the Reel description untouched when only the feed is selected", () => {
    mountFixture({
      files: [unsplashFile()],
      initialMaster: "Master copy",
      initialSelected: ["facebook"],
      facebookPostTypes: ["feed"],
    });
    act(() => exposed.settings.setFacebookReelDescription("Old reel desc"));
    act(() => vi.advanceTimersByTime(150));

    expect(exposed.caption).toBe("Master copy" + CREDIT);
    expect(exposed.settings.facebookReelDescription).toBe("Old reel desc");
    expect(exposed.attribution.isAttributionValid).toBe(true);
  });

  it("keeps the feed surface invalid while its inherited master lacks the credit", () => {
    mountFixture({
      files: [unsplashFile()],
      initialMaster: "Master copy",
      initialSelected: ["facebook"],
      autoAppend: false,
    });
    // A Reel description that already carries the credit must not mask the
    // uncredited feed text the composer would publish.
    act(() => exposed.settings.setFacebookReelDescription("Reel desc" + CREDIT));

    expect(exposed.attribution.captionCreditStatus.facebook).toBe(false);
    expect(exposed.attribution.isAttributionValid).toBe(false);
    expect(exposed.attribution.validationError).toContain("Ada Lovelace");

    act(() => exposed.settings.setPlatformCaption("facebook", "Master copy" + CREDIT));
    expect(exposed.attribution.isAttributionValid).toBe(true);
  });
});

describe("the captions a credit is owed to", () => {
  it("credits the master when a destination is selected after the media", () => {
    mountFixture({ files: [unsplashFile()], initialMaster: "Master copy", initialSelected: [] });
    act(() => vi.advanceTimersByTime(300));
    expect(exposed.caption).toBe("Master copy");

    act(() => exposed.setSelectedPlatforms(["instagram"]));
    act(() => vi.advanceTimersByTime(150));

    expect(exposed.caption).toBe("Master copy" + CREDIT);
    expect(exposed.attribution.isAttributionValid).toBe(true);
  });

  it("credits the master when an inheriting platform joins an all-custom selection", () => {
    mountFixture({
      files: [unsplashFile()],
      initialMaster: "Master copy",
      initialSelected: ["instagram", "facebook"],
    });
    act(() => exposed.settings.setPlatformCaption("instagram", "Custom IG" + CREDIT));
    act(() => exposed.settings.setPlatformCaption("facebook", "Custom FB" + CREDIT));
    act(() => vi.advanceTimersByTime(150));

    expect(exposed.caption).toBe("Master copy");
    expect(exposed.attribution.isAttributionValid).toBe(true);

    act(() => exposed.setSelectedPlatforms(["instagram", "facebook", "tiktok"]));
    act(() => vi.advanceTimersByTime(150));

    expect(exposed.caption).toBe("Master copy" + CREDIT);
    expect(exposed.attribution.isAttributionValid).toBe(true);
  });

  it("credits a pre-existing override when its platform enters the post", () => {
    mountFixture({ files: [unsplashFile()], initialMaster: "Master copy" + CREDIT, initialSelected: ["instagram"] });
    act(() => vi.advanceTimersByTime(150));

    // The override was written while its platform was not in the post.
    act(() => exposed.settings.setPlatformCaption("twitter", "X copy"));
    act(() => vi.advanceTimersByTime(150));
    expect(exposed.settings.platformCaptions.twitter).toBe("X copy");

    act(() => exposed.setSelectedPlatforms(["instagram", "twitter"]));
    act(() => vi.advanceTimersByTime(150));

    expect(exposed.settings.platformCaptions.twitter).toBe("X copy" + CREDIT);
    expect(exposed.attribution.captionCreditStatus.twitter).toBe(true);
  });

  it("does not revive a reset override when the manual append follows in the same batch", () => {
    mountFixture({
      files: [unsplashFile()],
      initialMaster: "Master copy" + CREDIT,
      initialSelected: ["tiktok"],
    });
    act(() => exposed.settings.setPlatformCaption("tiktok", "Custom TT"));
    act(() => vi.advanceTimersByTime(150));
    expect(exposed.settings.platformCaptions.tiktok).toBe("Custom TT" + CREDIT);

    act(() => {
      exposed.settings.setPlatformCaption("tiktok", "");
      exposed.attribution.addAttribution();
    });
    act(() => vi.advanceTimersByTime(300));

    expect(exposed.settings.platformCaptions.tiktok).toBeUndefined();
    expect(exposed.settings.tiktokTitle).toBe("");
    const metadata = metadataOf();
    expect((metadata.platform_captions as Record<string, string> | null)?.tiktok).toBeUndefined();
    expect(metadata.tiktok_title).toBeNull();
    expect(exposed.attribution.isAttributionValid).toBe(true);
  });

  it("lets the manual append follow the same targets as the automatic one", () => {
    mountFixture({
      files: [unsplashFile()],
      initialMaster: "Master copy",
      initialSelected: ["instagram", "facebook"],
      autoAppend: false,
    });
    act(() => exposed.settings.setPlatformCaption("instagram", "Custom IG"));
    act(() => exposed.settings.setPlatformCaption("facebook", "Custom FB"));

    act(() => exposed.attribution.addAttribution());

    expect(exposed.settings.platformCaptions.instagram).toBe("Custom IG" + CREDIT);
    expect(exposed.settings.platformCaptions.facebook).toBe("Custom FB" + CREDIT);
    // An all-custom selection never changes the unused master copy.
    expect(exposed.caption).toBe("Master copy");
  });

  it("does not restore a manually removed credit when the setters are recreated", () => {
    mountFixture({
      files: [unsplashFile()],
      initialMaster: "Master copy",
      initialSelected: ["instagram"],
      freshSetters: true,
    });
    act(() => vi.advanceTimersByTime(150));
    expect(exposed.caption).toBe("Master copy" + CREDIT);

    act(() => exposed.replaceMaster("Master copy"));
    act(() => vi.advanceTimersByTime(300));

    expect(exposed.caption).toBe("Master copy");
    expect(exposed.attribution.isAttributionValid).toBe(false);
  });
});

describe("replacing a photographer keeps the creator's words (OR-1)", () => {
  it("rewrites an override credit without deleting the line the creator added under it", () => {
    mountFixture({
      files: [photographerFile("Otto", "u-otto")],
      initialMaster: "legacy words",
      initialSelected: ["tiktok"],
    });
    act(() => vi.advanceTimersByTime(150));
    expect(exposed.caption).toBe("legacy words\n\n📷 Photo by Otto on Unsplash");

    // The creator gives TikTok its own copy, the credit follows it onto the
    // override, and the creator adds their own line under the credit. Then
    // the required photographer changes to Ada.
    act(() => exposed.settings.setPlatformCaption("tiktok", "legacy words"));
    act(() => vi.advanceTimersByTime(150));
    expect(exposed.settings.platformCaptions.tiktok).toBe(
      "legacy words\n\n📷 Photo by Otto on Unsplash",
    );

    act(() =>
      exposed.settings.setPlatformCaption(
        "tiktok",
        (prev) => prev + "\nBook by Friday #weekend",
      ),
    );
    act(() => exposed.setFiles([unsplashFile()]));
    act(() => vi.advanceTimersByTime(150));

    const expected =
      "legacy words\nBook by Friday #weekend\n\n📷 Photo by Ada Lovelace on Unsplash";
    expect(exposed.settings.platformCaptions.tiktok).toBe(expected);
    expect(exposed.settings.tiktokTitle).toBe(expected);

    const metadata = metadataOf();
    const published = workerCaption("tiktok", exposed.caption, metadata);
    expect(published).toBe(expected);
    expect(published).toContain("Book by Friday #weekend");
    expect((published.match(/Photo by Otto/g) ?? []).length).toBe(0);
    expect(creditCount(published)).toBe(1);
  });
});

describe("the Facebook copy a Reel publishes (OR-2)", () => {
  it("credits the Facebook copy a Reel inherits when only the Reel is selected", () => {
    mountFixture({
      files: [unsplashFile()],
      initialMaster: "Master copy",
      initialSelected: ["facebook"],
      facebookPostTypes: ["reel"],
    });
    // The Reel has no description of its own; the Facebook copy is what the
    // worker's Reel resolution falls through to.
    act(() => exposed.settings.replacePlatformCaptions({ facebook: "Just feed" }));
    act(() => vi.advanceTimersByTime(150));

    const expected = "Just feed" + CREDIT;
    expect(exposed.settings.platformCaptions.facebook).toBe(expected);
    // The inheritance is preserved: no Reel-specific value is created.
    expect(exposed.settings.facebookReelDescription).toBe("");
    expect(exposed.caption).toBe("Master copy");
    expect(exposed.attribution.isAttributionValid).toBe(true);

    const metadata = metadataOf();
    expect(metadata.facebook_reel_description).toBeNull();
    const published = workerCaption("facebook", exposed.caption, metadata, {
      facebookMediaKind: "reel",
    });
    expect(published).toBe(expected);
    expect(creditCount(published)).toBe(1);
  });

  it("manual crediting reaches the Facebook copy a Reel inherits too", () => {
    mountFixture({
      files: [unsplashFile()],
      initialMaster: "Master copy",
      initialSelected: ["facebook"],
      facebookPostTypes: ["reel"],
      autoAppend: false,
    });
    act(() => exposed.settings.replacePlatformCaptions({ facebook: "Just feed" }));

    expect(exposed.attribution.isAttributionValid).toBe(false);
    act(() => exposed.attribution.addAttribution());

    const expected = "Just feed" + CREDIT;
    expect(exposed.settings.platformCaptions.facebook).toBe(expected);
    expect(exposed.settings.facebookReelDescription).toBe("");
    expect(exposed.attribution.isAttributionValid).toBe(true);
  });

  it("credits the shared copy once when the feed and the Reel both publish it", () => {
    mountFixture({
      files: [unsplashFile()],
      initialMaster: "Master copy",
      initialSelected: ["facebook"],
      facebookPostTypes: ["feed", "reel"],
    });
    act(() => exposed.settings.replacePlatformCaptions({ facebook: "Shared copy" }));
    act(() => vi.advanceTimersByTime(150));

    const expected = "Shared copy" + CREDIT;
    expect(exposed.settings.platformCaptions.facebook).toBe(expected);
    expect(exposed.settings.facebookReelDescription).toBe("");
    expect(exposed.caption).toBe("Master copy");

    const metadata = metadataOf();
    expect(metadata.facebook_reel_description).toBeNull();
    expect(creditCount(workerCaption("facebook", exposed.caption, metadata, { facebookMediaKind: "feed" }))).toBe(1);
    expect(creditCount(workerCaption("facebook", exposed.caption, metadata, { facebookMediaKind: "reel" }))).toBe(1);
    expect(exposed.attribution.isAttributionValid).toBe(true);
  });

  it("keeps the Reel inheriting the master when neither surface has its own text", () => {
    mountFixture({
      files: [unsplashFile()],
      initialMaster: "Master copy",
      initialSelected: ["facebook"],
      facebookPostTypes: ["reel"],
    });
    act(() => vi.advanceTimersByTime(150));

    const expected = "Master copy" + CREDIT;
    expect(exposed.caption).toBe(expected);
    expect(exposed.settings.platformCaptions.facebook).toBeUndefined();
    expect(exposed.settings.facebookReelDescription).toBe("");

    const metadata = metadataOf();
    expect(metadata.facebook_reel_description).toBeNull();
    expect(
      (metadata.platform_captions as Record<string, string> | null)?.facebook,
    ).toBeUndefined();
    expect(workerCaption("facebook", exposed.caption, metadata, { facebookMediaKind: "reel" })).toBe(expected);
    expect(exposed.attribution.isAttributionValid).toBe(true);
  });
});
