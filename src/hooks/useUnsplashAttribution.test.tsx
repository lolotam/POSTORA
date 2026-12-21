/**
 * Unsplash attribution across every selected caption (issue #738, US2).
 *
 * The credit belongs to each distinct caption a selected platform publishes,
 * not only to the master copy. An inherited caption follows the master, a
 * selected override carries its own credit, and an unused uncredited master
 * cannot block publishing.
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Platform } from "@/lib/types";
import { useUnsplashAttribution } from "./useUnsplashAttribution";
import type { UploadedFile } from "./usePostForm";

const CREDIT = "\n\n📷 Photo by Ada Lovelace on Unsplash";

type HookOptions = Parameters<typeof useUnsplashAttribution>[0];

function unsplashFile(): UploadedFile {
  return {
    id: "u1",
    previewUrl: "https://images.unsplash.com/photo-1",
    fileType: "image",
    uploaded: true,
    mediaSource: "unsplash",
    photographerName: "Ada Lovelace",
    photographerUrl: "https://unsplash.com/@ada",
    unsplashUrl: "https://unsplash.com/photos/1",
  } as unknown as UploadedFile;
}

interface HarnessState {
  master: string;
  overrides: Partial<Record<Platform, string>>;
  files: UploadedFile[];
  selectedPlatforms: Platform[];
  autoAppend: boolean;
}

/**
 * Drives the hook with plain mutable state, the way the composer does: a
 * write updates the state and re-renders the hook with it.
 */
function makeAttributionHarness(initial: {
  files: UploadedFile[];
  master: string;
  selectedPlatforms: Platform[];
  overrides?: Partial<Record<Platform, string>>;
  autoAppend?: boolean;
}) {
  const state: HarnessState = {
    master: initial.master,
    overrides: initial.overrides ? { ...initial.overrides } : {},
    files: initial.files,
    selectedPlatforms: initial.selectedPlatforms,
    autoAppend: initial.autoAppend ?? true,
  };

  type HookResult = ReturnType<typeof useUnsplashAttribution>;
  const viewRef: { current?: ReturnType<typeof renderHook<HookResult, HookOptions>> } = {};

  const setCaption = (update: string | ((prev: string) => string)) => {
    state.master = typeof update === "function" ? update(state.master) : update;
    viewRef.current!.rerender(props());
  };

  const setPlatformCaption = (platform: Platform, update: string | ((prev: string) => string)) => {
    const previous = state.overrides[platform] ?? "";
    const next = typeof update === "function" ? update(previous) : update;
    if (next.trim().length === 0) delete state.overrides[platform];
    else state.overrides[platform] = next;
    viewRef.current!.rerender(props());
  };

  function props(): HookOptions {
    return {
      files: state.files,
      caption: state.master,
      setCaption,
      selectedPlatforms: state.selectedPlatforms,
      copyOverrides: { ...state.overrides },
      setPlatformCaption,
      autoAppend: state.autoAppend,
    };
  }

  const view = renderHook((hookProps: HookOptions) => useUnsplashAttribution(hookProps), {
    initialProps: props(),
  });
  viewRef.current = view;

  return { view, state, setCaption, setPlatformCaption, rerender: () => view.rerender(props()) };
}

describe("credit status across the captions a selection publishes", () => {
  it("rejects an uncredited selected override next to a credited inherited sibling", () => {
    const harness = makeAttributionHarness({
      files: [unsplashFile()],
      master: "Master copy" + CREDIT,
      selectedPlatforms: ["instagram", "facebook"],
      overrides: { instagram: "Custom IG" },
    });

    expect(harness.view.result.current.captionCreditStatus).toEqual({ instagram: false, facebook: true });
    expect(harness.view.result.current.isAttributionValid).toBe(false);
    expect(harness.view.result.current.validationError).toContain("Ada Lovelace");
    expect(harness.view.result.current.isMasterCaptionValid).toBe(true);
  });

  it("rejects an uncredited inherited caption next to a credited selected override", () => {
    const harness = makeAttributionHarness({
      files: [unsplashFile()],
      master: "Master copy",
      selectedPlatforms: ["instagram", "facebook"],
      overrides: { instagram: "Custom IG" + CREDIT },
    });

    expect(harness.view.result.current.captionCreditStatus).toEqual({ instagram: true, facebook: false });
    expect(harness.view.result.current.isAttributionValid).toBe(false);
  });

  it("lets credited custom text on every selected platform pass an unused uncredited master", () => {
    const harness = makeAttributionHarness({
      files: [unsplashFile()],
      master: "Master copy",
      selectedPlatforms: ["instagram", "facebook"],
      overrides: {
        instagram: "Custom IG" + CREDIT,
        facebook: "Custom FB" + CREDIT,
      },
    });

    expect(harness.view.result.current.captionCreditStatus).toEqual({ instagram: true, facebook: true });
    expect(harness.view.result.current.isAttributionValid).toBe(true);
    expect(harness.view.result.current.validationError).toBeNull();
    expect(harness.view.result.current.isMasterCaptionValid).toBe(false);
  });

  it("keeps a reset override following the master again", () => {
    const harness = makeAttributionHarness({
      files: [unsplashFile()],
      master: "Master copy" + CREDIT,
      selectedPlatforms: ["instagram"],
      overrides: { instagram: "Custom IG" },
    });
    expect(harness.view.result.current.captionCreditStatus.instagram).toBe(false);

    act(() => harness.setPlatformCaption("instagram", ""));

    expect(harness.view.result.current.captionCreditStatus.instagram).toBe(true);
    expect(harness.view.result.current.isAttributionValid).toBe(true);
  });

  it("stops validating captions of platforms that are no longer selected", () => {
    const harness = makeAttributionHarness({
      files: [unsplashFile()],
      master: "Master copy" + CREDIT,
      selectedPlatforms: ["instagram"],
      overrides: { instagram: "Custom IG" },
    });
    expect(harness.view.result.current.isAttributionValid).toBe(false);

    act(() => {
      harness.state.selectedPlatforms = [];
      harness.rerender();
    });

    expect(harness.view.result.current.captionCreditStatus).toEqual({});
    expect(harness.view.result.current.isAttributionValid).toBe(true);
  });

  it("stays valid without Unsplash media", () => {
    const harness = makeAttributionHarness({
      files: [],
      master: "Plain copy",
      selectedPlatforms: ["instagram"],
    });

    expect(harness.view.result.current.hasUnsplashImages).toBe(false);
    expect(harness.view.result.current.isAttributionValid).toBe(true);
    expect(harness.view.result.current.validationError).toBeNull();
  });
});

describe("appending the missing credit to the captions in use", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("credits the shared master once when selected platforms inherit it", () => {
    const harness = makeAttributionHarness({
      files: [unsplashFile()],
      master: "Master copy",
      selectedPlatforms: ["instagram", "facebook"],
    });

    act(() => vi.advanceTimersByTime(150));

    expect(harness.state.master).toBe("Master copy" + CREDIT);
    expect(harness.view.result.current.isAttributionValid).toBe(true);
  });

  it("credits a selected override and never an unselected one or a credited master", () => {
    const harness = makeAttributionHarness({
      files: [unsplashFile()],
      master: "Master copy" + CREDIT,
      selectedPlatforms: ["instagram"],
      overrides: { instagram: "Custom IG", twitter: "Unselected X copy" },
    });

    act(() => vi.advanceTimersByTime(150));

    expect(harness.state.overrides.instagram).toBe("Custom IG" + CREDIT);
    expect(harness.state.overrides.twitter).toBe("Unselected X copy");
    expect(harness.state.master).toBe("Master copy" + CREDIT);
  });

  it("does not duplicate credit on repeated renders or an existing credit", () => {
    const harness = makeAttributionHarness({
      files: [unsplashFile()],
      master: "Master copy" + CREDIT,
      selectedPlatforms: ["instagram"],
    });

    act(() => vi.advanceTimersByTime(150));
    act(() => vi.advanceTimersByTime(500));
    act(() => harness.rerender());
    act(() => vi.advanceTimersByTime(500));

    expect(harness.state.master).toBe("Master copy" + CREDIT);
    expect((harness.state.master.match(/Photo by Ada Lovelace/g) ?? []).length).toBe(1);
  });

  it("never credits an unused uncredited master", () => {
    const harness = makeAttributionHarness({
      files: [unsplashFile()],
      master: "Master copy",
      selectedPlatforms: ["instagram"],
      overrides: { instagram: "Custom IG" },
    });

    act(() => vi.advanceTimersByTime(150));

    expect(harness.state.master).toBe("Master copy");
    expect(harness.state.overrides.instagram).toBe("Custom IG" + CREDIT);
  });

  it("does not clobber newer master text typed while the credit was pending", () => {
    const harness = makeAttributionHarness({
      files: [unsplashFile()],
      master: "First words",
      selectedPlatforms: ["instagram"],
    });

    act(() => harness.setCaption("Newer words"));
    act(() => vi.advanceTimersByTime(150));

    expect(harness.state.master.startsWith("Newer words")).toBe(true);
    expect(harness.view.result.current.isAttributionValid).toBe(true);
  });

  it("cancels the pending credit when the photo is removed", () => {
    const harness = makeAttributionHarness({
      files: [unsplashFile()],
      master: "Master copy",
      selectedPlatforms: ["instagram"],
    });

    act(() => {
      harness.state.files = [];
      harness.rerender();
    });
    act(() => vi.advanceTimersByTime(300));

    expect(harness.state.master).toBe("Master copy");
  });

  it("validates a later manual edit without forcing the credit back on each keystroke", () => {
    const harness = makeAttributionHarness({
      files: [unsplashFile()],
      master: "Master copy",
      selectedPlatforms: ["instagram"],
    });
    act(() => vi.advanceTimersByTime(150));
    expect(harness.view.result.current.isAttributionValid).toBe(true);

    act(() => harness.setCaption("Master copy"));
    act(() => vi.advanceTimersByTime(500));

    expect(harness.state.master).toBe("Master copy");
    expect(harness.view.result.current.isAttributionValid).toBe(false);
    expect(harness.view.result.current.validationError).toContain("Ada Lovelace");
  });

  it("does not append at all when auto-append is off", () => {
    const harness = makeAttributionHarness({
      files: [unsplashFile()],
      master: "Master copy",
      selectedPlatforms: ["instagram"],
      autoAppend: false,
    });

    act(() => vi.advanceTimersByTime(300));

    expect(harness.state.master).toBe("Master copy");
    expect(harness.view.result.current.isAttributionValid).toBe(false);
  });

  it("credits the captions in use when auto-append turns on", () => {
    const harness = makeAttributionHarness({
      files: [unsplashFile()],
      master: "Master copy",
      selectedPlatforms: ["instagram"],
      autoAppend: false,
    });
    act(() => vi.advanceTimersByTime(300));
    expect(harness.state.master).toBe("Master copy");

    act(() => {
      harness.state.autoAppend = true;
      harness.rerender();
    });
    act(() => vi.advanceTimersByTime(150));

    expect(harness.state.master).toBe("Master copy" + CREDIT);
    expect(harness.view.result.current.isAttributionValid).toBe(true);
  });
});
