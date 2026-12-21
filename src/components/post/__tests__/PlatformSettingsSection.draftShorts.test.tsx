/**
 * The TikTok draft handler and the Shorts title preview of the platform
 * settings (issue #738, US1 and US3).
 *
 * A restored draft owns the master copy, even when it was saved empty. The
 * Shorts preview shows the same title the native publisher resolves: an
 * explicit title wins, otherwise the master caption is cut to 90 characters
 * and tagged, and a YouTube description override never becomes the title.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PlatformSettingsSection } from "../PlatformSettingsSection";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}));

// The settings panels are presentation; the test observes the handlers and
// the preview title the section computes.
vi.mock("@/components/post/settings", () => ({
  InstagramSettings: () => null,
  FacebookSettings: () => null,
  LinkedInSettings: () => null,
  TwitterSettings: () => null,
  PinterestSettings: () => null,
  TikTokSettings: ({
    hasDraft,
    onLoadDraft,
  }: {
    hasDraft: boolean;
    onLoadDraft: () => void;
  }) => (
    <div>
      <span data-testid="tiktok-has-draft">{String(hasDraft)}</span>
      <button type="button" data-testid="load-draft" onClick={onLoadDraft}>
        Load Draft
      </button>
    </div>
  ),
  YouTubeSettings: () => null,
  ThreadsSettings: () => null,
  BlueskySettings: () => null,
  RedditSettings: () => null,
}));

vi.mock("../YouTubeShortsPreview", () => ({
  YouTubeShortsPreview: ({ title, description }: { title: string; description: string }) => (
    <div>
      <span data-testid="shorts-preview-title">{title}</span>
      <span data-testid="shorts-preview-description">{description}</span>
    </div>
  ),
}));

function baseProps(overrides: Record<string, unknown> = {}) {
  return {
    uploadMethod: "local",
    files: [
      { previewUrl: "https://example.com/video", fileType: "video" as const },
    ],
    publishesAsReel: true,
    canHaveCover: true,
    caption: "Master caption",
    setCaption: vi.fn(),
    hasVideo: true,
    hasOnlyImages: false,
    selectedPlatforms: ["tiktok"] as const,
    selectedAccountIds: ["tt-1"],
    connectedAccounts: [
      {
        id: "tt-1",
        platform: "tiktok" as const,
        platform_username: "tt_fixture",
        platform_user_id: "1",
        avatar_url: null,
      },
    ],
    platformSettings: {
      hasTiktokDraft: true,
      loadTiktokDraft: vi.fn(() => null),
      tiktokCreatorInfo: null,
      loadingCreatorInfo: false,
    },
    tiktokSettingsState: { privacyLevel: "", title: "" },
    onTiktokSettingsChange: vi.fn(),
    youtubeSettingsState: {
      videoType: "short" as const,
      title: "",
      description: "",
    },
    onYoutubeSettingsChange: vi.fn(),
    youtubeThumbnails: {
      generateAutoThumbnails: () => {},
      generateAiThumbnail: () => {},
      downloadThumbnail: () => {},
    },
    musicCopyright: { isChecking: false, result: null, checkMusicCopyright: async () => null },
    isPosting: false,
    scheduleEnabled: false,
    toast: vi.fn(),
    supabase: {},
    ...overrides,
  } as unknown as Parameters<typeof PlatformSettingsSection>[0];
}

describe("the TikTok draft load handler", () => {
  it("restores a saved master caption, even when it was saved empty", () => {
    const setCaption = vi.fn();
    render(
      <PlatformSettingsSection
        {...baseProps({
          inlinePlatform: "tiktok",
          setCaption,
          platformSettings: {
            hasTiktokDraft: true,
            loadTiktokDraft: () => ({ caption: "", tiktokSettings: {} }),
            tiktokCreatorInfo: null,
            loadingCreatorInfo: false,
          },
        })}
      />,
    );

    fireEvent.click(screen.getByTestId("load-draft"));

    expect(setCaption).toHaveBeenCalledWith("");
  });

  it("restores the saved master text", () => {
    const setCaption = vi.fn();
    render(
      <PlatformSettingsSection
        {...baseProps({
          inlinePlatform: "tiktok",
          setCaption,
          platformSettings: {
            hasTiktokDraft: true,
            loadTiktokDraft: () => ({ caption: "Saved draft copy", tiktokSettings: {} }),
            tiktokCreatorInfo: null,
            loadingCreatorInfo: false,
          },
        })}
      />,
    );

    fireEvent.click(screen.getByTestId("load-draft"));

    expect(setCaption).toHaveBeenCalledWith("Saved draft copy");
  });

  it("ignores a malformed saved caption", () => {
    const setCaption = vi.fn();
    render(
      <PlatformSettingsSection
        {...baseProps({
          inlinePlatform: "tiktok",
          setCaption,
          platformSettings: {
            hasTiktokDraft: true,
            loadTiktokDraft: () => ({ caption: 42, tiktokSettings: {} }),
            tiktokCreatorInfo: null,
            loadingCreatorInfo: false,
          },
        })}
      />,
    );

    fireEvent.click(screen.getByTestId("load-draft"));

    expect(setCaption).not.toHaveBeenCalled();
  });
});

describe("the Shorts preview title", () => {
  function renderShorts(youtubeSettingsState: Record<string, unknown>, caption: string) {
    return render(
      <PlatformSettingsSection
        {...baseProps({
          inlinePlatform: "youtube",
          caption,
          selectedPlatforms: ["youtube"],
          selectedAccountIds: ["yt-1"],
          connectedAccounts: [
            {
              id: "yt-1",
              platform: "youtube",
              platform_username: "yt_fixture",
              platform_user_id: "2",
              avatar_url: null,
            },
          ],
          youtubeSettingsState,
        })}
      />,
    );
  }

  it("uses an explicit title and tags it for Shorts", () => {
    renderShorts({ videoType: "short", title: "My explicit title", description: "" }, "Master caption");
    expect(screen.getByTestId("shorts-preview-title")).toHaveTextContent("My explicit title #Shorts");
  });

  it("falls back to the master caption, cut to 90 characters, for a blank title", () => {
    renderShorts({ videoType: "short", title: "", description: "" }, "a".repeat(120));
    const title = screen.getByTestId("shorts-preview-title").textContent ?? "";
    expect(title).toBe("a".repeat(90) + " #Shorts");
    expect(title.length).toBe(98);
  });

  it("tags a short master caption once", () => {
    renderShorts({ videoType: "short", title: "", description: "" }, "Hello world");
    expect(screen.getByTestId("shorts-preview-title")).toHaveTextContent("Hello world #Shorts");
  });

  it("does not tag a caption that already carries #Shorts in any case", () => {
    renderShorts({ videoType: "short", title: "", description: "" }, "watch this #ShortS");
    expect(screen.getByTestId("shorts-preview-title")).toHaveTextContent("watch this #ShortS");
  });

  it("never turns a YouTube description override into the title", () => {
    renderShorts(
      { videoType: "short", title: "", description: "A custom description" },
      "Master caption",
    );
    const title = screen.getByTestId("shorts-preview-title").textContent ?? "";
    expect(title).toBe("Master caption #Shorts");
    expect(title).not.toContain("custom description");
    expect(screen.getByTestId("shorts-preview-description")).toHaveTextContent("A custom description");
  });

  it("resolves the native fallback when the title and the caption are both empty", () => {
    renderShorts({ videoType: "short", title: "", description: "" }, "");
    expect(screen.getByTestId("shorts-preview-title")).toHaveTextContent("New Video #Shorts");
  });

  it("trims the master before the Shorts cut, matching the saved caption", () => {
    // The publisher saves caption.trim(), so 90 published letters are 90
    // letters of trimmed text: leading whitespace must not consume the cut.
    renderShorts(
      { videoType: "short", title: "", description: "" },
      "   " + "a".repeat(90) + "trailing",
    );
    expect(screen.getByTestId("shorts-preview-title").textContent).toBe("a".repeat(90) + " #Shorts");
  });

  it("falls back to the native title when the master is whitespace only", () => {
    renderShorts({ videoType: "short", title: "", description: "" }, "   ");
    expect(screen.getByTestId("shorts-preview-title").textContent).toBe("New Video #Shorts");
  });

  it("keeps an ordinary video without a Shorts preview", () => {
    renderShorts({ videoType: "video", title: "", description: "" }, "Master caption");
    expect(screen.queryByTestId("shorts-preview-title")).not.toBeInTheDocument();
    expect(screen.queryByTestId("shorts-preview-description")).not.toBeInTheDocument();
  });
});
