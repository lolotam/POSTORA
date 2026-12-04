import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { InstagramReelCoverField, type CoverUploadCoordinator } from "../ui/InstagramReelCoverField";

const translate = vi.hoisted(() => (
  key: string,
  fallback?: string | Record<string, unknown>,
) => (typeof fallback === "string" ? fallback : key));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: translate, i18n: { language: "en" } }),
}));

const { uploadReelCoverImage, readFileHeader } = vi.hoisted(() => ({
  uploadReelCoverImage: vi.fn(),
  readFileHeader: vi.fn(),
}));

vi.mock("../infrastructure/uploadReelCover", () => ({
  uploadReelCoverImage: (file: File, kind: string) => uploadReelCoverImage(file, kind),
  readFileHeader: (file: File) => readFileHeader(file),
}));

const JPEG_BYTES = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10];
const COVER = "https://cdn.example.com/cover.jpg";

function jpegFile(name = "cover.jpg"): File {
  return new File([new Uint8Array(JPEG_BYTES)], name, { type: "image/jpeg" });
}

function createTestCoordinator() {
  let op = 0;
  let uploading = false;
  const coordinator: CoverUploadCoordinator = {
    start: () => {
      op += 1;
      uploading = true;
      return op;
    },
    end: (operation: number) => {
      if (operation !== op) return false;
      uploading = false;
      return true;
    },
    invalidate: () => {
      op += 1;
      uploading = false;
    },
  };
  return {
    coordinator,
    isUploading: () => uploading,
  };
}

beforeEach(() => {
  uploadReelCoverImage.mockReset();
  readFileHeader.mockReset();
  readFileHeader.mockImplementation(async (file: File) =>
    new Uint8Array(await file.slice(0, 16).arrayBuffer()));
});

afterEach(cleanup);

describe("InstagramReelCoverField coordinator lifecycle", () => {
  it("preserves coverUploading across unmount until the in-flight upload resolves and commits the URL", async () => {
    let resolveUpload!: (url: string) => void;
    uploadReelCoverImage.mockImplementation(() => new Promise<string>((resolve) => { resolveUpload = resolve; }));
    const { coordinator, isUploading } = createTestCoordinator();
    const onCoverUrlChange = vi.fn();

    function StepShell() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setMounted(false)}>Next step</button>
          {mounted && (
            <InstagramReelCoverField
              coverUrl=""
              onCoverUrlChange={onCoverUrlChange}
              coordinator={coordinator}
            />
          )}
        </>
      );
    }

    render(<StepShell />);
    fireEvent.change(screen.getByLabelText("Cover Image (optional)"), {
      target: { files: [jpegFile()] },
    });
    await waitFor(() => expect(uploadReelCoverImage).toHaveBeenCalledTimes(1));
    expect(isUploading()).toBe(true);

    // Step 2 -> Step 3 unmounts the field without canceling the upload.
    fireEvent.click(screen.getByRole("button", { name: "Next step" }));
    expect(screen.queryByLabelText("Cover Image (optional)")).toBeNull();
    expect(isUploading()).toBe(true);

    resolveUpload(COVER);
    await waitFor(() => expect(onCoverUrlChange).toHaveBeenCalledWith(COVER));
    expect(isUploading()).toBe(false);
  });

  it("clears coverUploading without committing a URL if an unmounted in-flight upload fails", async () => {
    let rejectUpload!: (err: Error) => void;
    uploadReelCoverImage.mockImplementation(() => new Promise<string>((_, reject) => { rejectUpload = reject; }));
    const { coordinator, isUploading } = createTestCoordinator();
    const onCoverUrlChange = vi.fn();

    function StepShell() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setMounted(false)}>Next step</button>
          {mounted && (
            <InstagramReelCoverField
              coverUrl=""
              onCoverUrlChange={onCoverUrlChange}
              coordinator={coordinator}
            />
          )}
        </>
      );
    }

    render(<StepShell />);
    fireEvent.change(screen.getByLabelText("Cover Image (optional)"), {
      target: { files: [jpegFile()] },
    });
    await waitFor(() => expect(uploadReelCoverImage).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Next step" }));
    expect(isUploading()).toBe(true);

    rejectUpload(new Error("network failed"));
    await waitFor(() => expect(isUploading()).toBe(false));
    expect(onCoverUrlChange).not.toHaveBeenCalled();
  });

  it("re-enables the cover input when invalidated externally while mounted", async () => {
    let resolveUpload!: (url: string) => void;
    uploadReelCoverImage.mockImplementation(() => new Promise<string>((resolve) => { resolveUpload = resolve; }));
    const { coordinator, isUploading } = createTestCoordinator();
    const onCoverUrlChange = vi.fn();

    render(
      <InstagramReelCoverField
        coverUrl=""
        onCoverUrlChange={onCoverUrlChange}
        coordinator={coordinator}
      />,
    );

    const input = screen.getByLabelText("Cover Image (optional)");
    fireEvent.change(input, { target: { files: [jpegFile()] } });
    await waitFor(() => expect(input).toBeDisabled());
    expect(isUploading()).toBe(true);

    // External invalidation while the field stays mounted (e.g. video replaced).
    coordinator.invalidate?.();
    expect(isUploading()).toBe(false);

    resolveUpload(COVER);
    await waitFor(() => expect(input).not.toBeDisabled());
    expect(onCoverUrlChange).not.toHaveBeenCalled();
    expect(screen.queryByTestId("instagram-reel-cover-error")).toBeNull();
  });
});
