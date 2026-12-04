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

const { uploadReelCoverImage, readFileHeader } = vi.hoisted(() => ({
  uploadReelCoverImage: vi.fn(),
  readFileHeader: vi.fn(),
}));
vi.mock("@/features/instagram-reel-cover/infrastructure/uploadReelCover", () => ({
  uploadReelCoverImage: (file: File, kind: string) => uploadReelCoverImage(file, kind),
  readFileHeader: (file: File) => readFileHeader(file),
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
        canHaveCover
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

/** A file whose bytes say what it is: the picker reads the header, not the name. */
function imageFile(name: string, type: string, header: number[]): File {
  return new File([new Uint8Array(header)], name, { type });
}

const JPEG_BYTES = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10];
const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const GIF_BYTES = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];

beforeEach(() => {
  uploadReelCoverImage.mockReset();
  uploadReelCoverImage.mockResolvedValue(COVER);
  readFileHeader.mockReset();
  // The real reader hands the picker the file's own bytes, so the mock reads them too:
  // a JPEG that calls itself a PNG must still be refused.
  readFileHeader.mockImplementation(async (file: File) =>
    new Uint8Array(await file.slice(0, 16).arrayBuffer()));
});

afterEach(cleanup);

describe("the Instagram Reel cover", () => {
  const COVER_CASES: Array<{ label: string; overrides: Partial<SettingsProps>; offered: boolean }> = [
    { label: "a video published as a Reel", overrides: { publishesAsReel: true, canHaveCover: true, postTypes: ["reel"] }, offered: true },
    // A video is published as a Reel even when the feed is the chosen destination.
    { label: "a video published to the feed", overrides: { publishesAsReel: true, canHaveCover: true, postTypes: ["feed"] }, offered: true },
    { label: "an image post", overrides: { publishesAsReel: false, canHaveCover: false, postTypes: ["feed"] }, offered: false },
    { label: "a carousel", overrides: { publishesAsReel: false, canHaveCover: false, postTypes: ["feed", "story"] }, offered: false },
    // More than one video has no single picture to cover.
    { label: "a video with another item", overrides: { publishesAsReel: true, canHaveCover: false, postTypes: ["reel"] }, offered: false },
    // A Story-only post never reaches the Reel path, so it has no Reel to cover.
    { label: "a Story-only post", overrides: { publishesAsReel: true, canHaveCover: false, postTypes: ["story"] }, offered: false },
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

  it("replaces the frame selector while a cover image is set", () => {
    renderSettings({ coverUrl: COVER });
    expect(screen.getByText("The cover image replaces the chosen frame.")).toBeInTheDocument();
    expect(screen.queryByText("Choose which frame appears as the cover image")).toBeNull();
  });

  it("unlocks the frame selector and hides the note once the cover is no longer offered", () => {
    renderSettings({ coverUrl: COVER, canHaveCover: false, shareToStory: true });
    expect(screen.getByText("Choose which frame appears as the cover image")).toBeInTheDocument();
    expect(screen.queryByText("The cover image replaces the chosen frame.")).toBeNull();
    expect(screen.queryByText(NOTE)).toBeNull();
    expect(screen.getByRole("combobox")).not.toBeDisabled();
  });

  const REFUSAL_CASES = [
    {
      label: "an image that is not a JPEG or a PNG",
      file: imageFile("cover.gif", "image/gif", GIF_BYTES),
      message: "The cover must be a JPEG or PNG image.",
    },
    {
      label: "a JPEG that calls itself a PNG",
      file: imageFile("cover.png", "image/png", GIF_BYTES),
      message: "The cover must be a JPEG or PNG image.",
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

  it("refuses a cover over 8 MB", async () => {
    const { onCoverUrlChange } = renderSettings();
    const input = screen.getByLabelText("Cover Image (optional)");
    const oversized = new File([new Uint8Array([...JPEG_BYTES, ...new Array(8 * 1024 * 1024).fill(0)])], "cover.jpg", { type: "image/jpeg" });

    fireEvent.change(input, { target: { files: [oversized] } });

    await waitFor(() =>
      expect(screen.getByTestId(ERROR)).toHaveTextContent("The cover must be 8 MB or smaller."),
    );
    expect(uploadReelCoverImage).not.toHaveBeenCalled();
    expect(onCoverUrlChange).not.toHaveBeenCalled();
  });

  it("uploads a chosen cover and keeps the URL the post publishes with", async () => {
    const { onCoverUrlChange } = renderSettings();
    const input = screen.getByLabelText("Cover Image (optional)");

    fireEvent.change(input, { target: { files: [imageFile("cover.png", "image/png", PNG_BYTES)] } });

    await waitFor(() => expect(uploadReelCoverImage).toHaveBeenCalledTimes(1));
    // The bytes decide what is uploaded, so the endpoint and the picker agree.
    expect(uploadReelCoverImage.mock.calls[0][1]).toBe("png");
    await waitFor(() => expect(onCoverUrlChange).toHaveBeenCalledWith(COVER));
    expect(screen.queryByTestId(ERROR)).toBeNull();
  });

  it("shows the translated reason when the cover cannot be uploaded and keeps the post without it", async () => {
    uploadReelCoverImage.mockRejectedValue(new Error("the storage provider refused the file"));
    const { onCoverUrlChange } = renderSettings();
    const input = screen.getByLabelText("Cover Image (optional)");

    fireEvent.change(input, { target: { files: [imageFile("cover.jpg", "image/jpeg", JPEG_BYTES)] } });

    await waitFor(() =>
      expect(screen.getByTestId(ERROR)).toHaveTextContent("The cover image could not be uploaded."),
    );
    // The provider's own words stay in the log, not in front of the creator.
    expect(screen.getByTestId(ERROR)).not.toHaveTextContent("the storage provider refused the file");
    expect(onCoverUrlChange).not.toHaveBeenCalled();
  });

  it("clears a stale error when a retry upload starts and succeeds", async () => {
    const { onCoverUrlChange } = renderSettings();
    const input = screen.getByLabelText("Cover Image (optional)");

    fireEvent.change(input, { target: { files: [imageFile("cover.gif", "image/gif", GIF_BYTES)] } });
    await waitFor(() => expect(screen.getByTestId(ERROR)).toBeInTheDocument());

    fireEvent.change(input, { target: { files: [imageFile("cover.jpg", "image/jpeg", JPEG_BYTES)] } });
    await waitFor(() => expect(onCoverUrlChange).toHaveBeenCalledWith(COVER));
    expect(screen.queryByTestId(ERROR)).toBeNull();
  });

  it("disables the file input while uploading so the label cannot trigger a parallel upload", async () => {
    let resolveUpload!: (url: string) => void;
    uploadReelCoverImage.mockImplementation(() => new Promise<string>((resolve) => { resolveUpload = resolve; }));
    renderSettings();
    const input = screen.getByLabelText("Cover Image (optional)");

    fireEvent.change(input, { target: { files: [imageFile("cover.jpg", "image/jpeg", JPEG_BYTES)] } });
    await waitFor(() => expect(input).toBeDisabled());

    resolveUpload(COVER);
    await waitFor(() => expect(input).not.toBeDisabled());
  });

  it("invalidates a pending replacement upload when the cover is removed", async () => {
    let resolveUpload!: (url: string) => void;
    uploadReelCoverImage.mockImplementation(() => new Promise<string>((resolve) => { resolveUpload = resolve; }));
    const invalidate = vi.fn();
    let op = 0;
    const coordinator = {
      start: () => ++op,
      end: (id: number) => id === op,
      invalidate: () => { op += 1; invalidate(); },
    };
    const endSpy = vi.spyOn(coordinator, "end");
    const { onCoverUrlChange } = renderSettings({ coverUrl: COVER, coverUploadCoordinator: coordinator });
    const input = screen.getByLabelText("Cover Image (optional)");

    fireEvent.change(input, { target: { files: [imageFile("cover.jpg", "image/jpeg", JPEG_BYTES)] } });
    await waitFor(() => expect(uploadReelCoverImage).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Remove cover" }));
    expect(onCoverUrlChange).toHaveBeenLastCalledWith("");
    expect(invalidate).toHaveBeenCalledTimes(1);

    resolveUpload("https://cdn.example.com/stale-replacement.jpg");
    await waitFor(() => expect(endSpy).toHaveBeenCalledWith(1));
    await Promise.resolve();
    expect(endSpy).toHaveReturnedWith(false);
    expect(onCoverUrlChange).toHaveBeenCalledTimes(1);
  });

  it("invalidates a pending replacement upload when the cover field is hidden and reopened", async () => {
    let resolveUpload!: (url: string) => void;
    uploadReelCoverImage.mockImplementation(() => new Promise<string>((resolve) => { resolveUpload = resolve; }));
    const onCoverUrlChange = vi.fn();
    let op = 0;
    const coordinator = {
      start: () => ++op,
      end: (id: number) => id === op,
      invalidate: () => { op += 1; },
    };
    const endSpy = vi.spyOn(coordinator, "end");

    function ToggleHarness() {
      const [coverUrl, setCoverUrl] = useState(COVER);
      const [canHaveCover, setCanHaveCover] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setCanHaveCover((v) => !v)}>Toggle cover field</button>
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
            canHaveCover={canHaveCover}
            coverUploadCoordinator={coordinator}
            coverUrl={coverUrl}
            setCoverUrl={(url) => {
              setCoverUrl(url);
              onCoverUrlChange(url);
            }}
          />
        </>
      );
    }

    render(<ToggleHarness />);
    fireEvent.change(screen.getByLabelText("Cover Image (optional)"), {
      target: { files: [imageFile("cover.jpg", "image/jpeg", JPEG_BYTES)] },
    });
    await waitFor(() => expect(uploadReelCoverImage).toHaveBeenCalledTimes(1));

    // Hide the field, then reopen it: remounting must not let the old upload apply.
    fireEvent.click(screen.getByRole("button", { name: "Toggle cover field" }));
    expect(screen.queryByLabelText("Cover Image (optional)")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Toggle cover field" }));
    expect(screen.getByLabelText("Cover Image (optional)")).toBeInTheDocument();

    resolveUpload("https://cdn.example.com/stale-hidden.jpg");
    await waitFor(() => expect(endSpy).toHaveBeenCalledWith(1));
    await Promise.resolve();
    expect(endSpy).toHaveReturnedWith(false);
    expect(onCoverUrlChange).not.toHaveBeenCalled();
  });

  it("invalidates a pending upload when Remove cover is clicked after unmount and remount", async () => {
    let resolveUpload!: (url: string) => void;
    uploadReelCoverImage.mockImplementation(() => new Promise<string>((resolve) => { resolveUpload = resolve; }));
    const onCoverUrlChange = vi.fn();
    let op = 0;
    const coordinator = {
      start: () => ++op,
      end: (id: number) => id === op,
      invalidate: () => { op += 1; },
    };
    const endSpy = vi.spyOn(coordinator, "end");
    const invalidateSpy = vi.spyOn(coordinator, "invalidate");

    function StepShell() {
      const [coverUrl, setCoverUrl] = useState(COVER);
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setMounted((v) => !v)}>Toggle step</button>
          {mounted && (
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
              canHaveCover
              coverUploadCoordinator={coordinator}
              coverUrl={coverUrl}
              setCoverUrl={(url) => {
                setCoverUrl(url);
                onCoverUrlChange(url);
              }}
            />
          )}
        </>
      );
    }

    render(<StepShell />);
    fireEvent.change(screen.getByLabelText("Cover Image (optional)"), {
      target: { files: [imageFile("cover.jpg", "image/jpeg", JPEG_BYTES)] },
    });
    await waitFor(() => expect(uploadReelCoverImage).toHaveBeenCalledTimes(1));

    // Leave Step 2 and return to Step 2 so the remounted field has no local activeExternalOpRef.
    fireEvent.click(screen.getByRole("button", { name: "Toggle step" }));
    expect(screen.queryByLabelText("Cover Image (optional)")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Toggle step" }));

    fireEvent.click(screen.getByRole("button", { name: "Remove cover" }));
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(onCoverUrlChange).toHaveBeenLastCalledWith("");

    resolveUpload("https://cdn.example.com/stale-after-remount.jpg");
    await waitFor(() => expect(endSpy).toHaveBeenCalledWith(1));
    await Promise.resolve();
    expect(endSpy).toHaveReturnedWith(false);
    expect(onCoverUrlChange).toHaveBeenCalledTimes(1);
  });
});
