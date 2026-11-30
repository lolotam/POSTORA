import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { InstagramSettings } from "../InstagramSettings";

const translate = vi.hoisted(() => (
  key: string,
  fallback?: string | Record<string, unknown>,
  options?: Record<string, unknown>,
) => {
  const template = typeof fallback === "string" ? fallback : key;
  const vars = typeof fallback === "string" ? options : fallback;
  if (!vars) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? ""));
});

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: translate, i18n: { language: "en" } }),
}));

vi.mock("@/hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({
    flags: {
      igPostType: true,
      igLocation: true,
      igFirstComment: true,
      igCollaborator: false,
      igAdvancedSettings: true,
    },
  }),
}));

// The collaborator field reads saved suggestions from the database, which this
// test has no reason to load.
vi.mock("../SavedSuggestionsInput", () => ({ SavedSuggestionsInput: () => null }));

const uploadReelCoverImage = vi.hoisted(() => vi.fn());
vi.mock("@/features/instagram-reel-cover/infrastructure/uploadReelCover", () => ({
  uploadReelCoverImage: (file: File) => uploadReelCoverImage(file),
}));

const COVER = "https://cdn.example.com/cover.jpg";
const NOTE = "The cover applies to the Reel only. The Story and Threads post use the video as is.";
const ERROR = "instagram-reel-cover-error";

type SettingsProps = React.ComponentProps<typeof InstagramSettings>;

function renderSettings(overrides: Partial<SettingsProps> = {}) {
  const onCoverUrlChange = vi.fn();

  function Harness() {
    const [coverUrl, setCoverUrl] = useState(overrides.coverUrl ?? "");
    return (
      <InstagramSettings
        postTypes={["reel"]}
        setPostTypes={vi.fn()}
        location=""
        setLocation={vi.fn()}
        firstComment=""
        setFirstComment={vi.fn()}
        collaborator=""
        setCollaborator={vi.fn()}
        hasVideo
        publishesAsReel
        {...overrides}
        coverUrl={coverUrl}
        setCoverUrl={(url) => {
          setCoverUrl(url);
          onCoverUrlChange(url);
        }}
      />
    );
  }

  render(<Harness />);
  return { onCoverUrlChange };
}

function imageFile(name: string, type: string, size: number): File {
  return new File([new Uint8Array(size)], name, { type });
}

beforeEach(() => {
  uploadReelCoverImage.mockReset();
  uploadReelCoverImage.mockResolvedValue(COVER);
});

afterEach(cleanup);

describe("the Instagram Reel cover", () => {
  const COVER_CASES: Array<{ label: string; overrides: Partial<SettingsProps>; offered: boolean }> = [
    { label: "a video published as a Reel", overrides: { publishesAsReel: true, postTypes: ["reel"] }, offered: true },
    // A video is published as a Reel even when the feed is the chosen destination.
    { label: "a video published to the feed", overrides: { publishesAsReel: true, postTypes: ["feed"] }, offered: true },
    { label: "an image post", overrides: { publishesAsReel: false, postTypes: ["feed"] }, offered: false },
    { label: "a carousel", overrides: { publishesAsReel: false, postTypes: ["feed", "story"] }, offered: false },
    // A Story-only post never reaches the Reel path, so it has no Reel to cover.
    { label: "a Story-only post", overrides: { publishesAsReel: true, postTypes: ["story"] }, offered: false },
  ];

  it.each(COVER_CASES)("offers the cover field for $label", ({ overrides, offered }) => {
    renderSettings(overrides);
    expect(screen.queryByLabelText("Cover Image (optional)") !== null).toBe(offered);
  });

  const NOTE_CASES: Array<{ label: string; overrides: Partial<SettingsProps>; noted: boolean }> = [
    { label: "the Story is on", overrides: { coverUrl: COVER, shareToStory: true }, noted: true },
    { label: "the Threads post is on", overrides: { coverUrl: COVER, shareToThreads: true }, noted: true },
    { label: "a Story is among the destinations", overrides: { coverUrl: COVER, postTypes: ["reel", "story"] }, noted: true },
    { label: "neither of them is on", overrides: { coverUrl: COVER }, noted: false },
    { label: "no cover was chosen", overrides: { shareToStory: true }, noted: false },
  ];

  it.each(NOTE_CASES)("says the cover is the Reel's alone when $label", ({ overrides, noted }) => {
    renderSettings(overrides);
    expect(screen.queryByText(NOTE) !== null).toBe(noted);
  });

  const REFUSAL_CASES = [
    {
      label: "an image that is not a JPEG or a PNG",
      file: imageFile("cover.gif", "image/gif", 1024),
      message: "The cover must be a JPEG or PNG image.",
    },
    {
      label: "a cover over 8 MB",
      file: imageFile("cover.png", "image/png", 8 * 1024 * 1024 + 1),
      message: "The cover must be 8 MB or smaller.",
    },
  ];

  it.each(REFUSAL_CASES)("refuses $label before it is uploaded", async ({ file, message }) => {
    const { onCoverUrlChange } = renderSettings();
    const input = screen.getByLabelText("Cover Image (optional)");

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(screen.getByTestId(ERROR)).toHaveTextContent(message));
    expect(uploadReelCoverImage).not.toHaveBeenCalled();
    expect(onCoverUrlChange).not.toHaveBeenCalled();
  });

  it("uploads a chosen cover and keeps the URL the post publishes with", async () => {
    const { onCoverUrlChange } = renderSettings();
    const input = screen.getByLabelText("Cover Image (optional)");

    fireEvent.change(input, { target: { files: [imageFile("cover.png", "image/png", 2048)] } });

    await waitFor(() => expect(onCoverUrlChange).toHaveBeenCalledWith(COVER));
    expect(screen.queryByTestId(ERROR)).toBeNull();
  });

  it("shows the translated reason when the cover cannot be uploaded and keeps the post without it", async () => {
    uploadReelCoverImage.mockRejectedValue(new Error("the storage provider refused the file"));
    const { onCoverUrlChange } = renderSettings();
    const input = screen.getByLabelText("Cover Image (optional)");

    fireEvent.change(input, { target: { files: [imageFile("cover.jpg", "image/jpeg", 2048)] } });

    await waitFor(() =>
      expect(screen.getByTestId(ERROR)).toHaveTextContent("The cover image could not be uploaded."),
    );
    // The provider's own words stay in the log, not in front of the creator.
    expect(screen.getByTestId(ERROR)).not.toHaveTextContent("the storage provider refused the file");
    expect(onCoverUrlChange).not.toHaveBeenCalled();
  });
});
