/**
 * The TikTok draft restore (issue #738, US1).
 *
 * A saved draft must restore its title through the same synchronized writer
 * the composer edits with, so the platform copy map, the legacy metadata
 * field and the publisher resolver all agree. An explicitly empty or
 * whitespace saved title clears the prior override, and a malformed title is
 * never treated as valid copy.
 */
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePlatformSettings } from "./usePlatformSettings";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const DRAFT_KEY = "tiktok_draft";

function savedDraft(title: unknown, caption: string) {
  localStorage.setItem(
    DRAFT_KEY,
    JSON.stringify({
      caption,
      platforms: ["tiktok"],
      tiktokSettings: { title },
      savedAt: new Date().toISOString(),
    }),
  );
}

describe("restoring a TikTok draft keeps every copy field in step", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("writes a saved title into the platform copy map and the legacy field", () => {
    const { result } = renderHook(() => usePlatformSettings("user-1", ["tt-1"], ["tiktok"], false));
    act(() => result.current.setPlatformCaption("tiktok", "stale"));
    savedDraft("draft", "Draft caption");

    act(() => result.current.loadTiktokDraft());

    expect(result.current.tiktokTitle).toBe("draft");
    expect(result.current.platformCaptions.tiktok).toBe("draft");
  });

  it("clears the prior override when the saved title is empty", () => {
    const { result } = renderHook(() => usePlatformSettings("user-1", ["tt-1"], ["tiktok"], false));
    act(() => result.current.setPlatformCaption("tiktok", "stale"));
    savedDraft("", "Draft caption");

    act(() => result.current.loadTiktokDraft());

    expect(result.current.tiktokTitle).toBe("");
    expect(result.current.platformCaptions.tiktok).toBeUndefined();
  });

  it("clears the prior override when the saved title is whitespace", () => {
    const { result } = renderHook(() => usePlatformSettings("user-1", ["tt-1"], ["tiktok"], false));
    act(() => result.current.setPlatformCaption("tiktok", "stale"));
    savedDraft("   ", "Draft caption");

    act(() => result.current.loadTiktokDraft());

    // The override is gone, so the master copy wins again; the legacy field
    // mirrors the synchronized write and serializes as null. The field is
    // exactly empty — the difference GR-008 fixed — not merely blank.
    expect(result.current.platformCaptions.tiktok).toBeUndefined();
    expect(result.current.tiktokTitle).toBe("");
  });

  it("never treats a malformed saved title as valid copy", () => {
    const { result } = renderHook(() => usePlatformSettings("user-1", ["tt-1"], ["tiktok"], false));
    act(() => result.current.setPlatformCaption("tiktok", "kept override"));
    savedDraft(42, "Draft caption");

    act(() => result.current.loadTiktokDraft());

    expect(result.current.tiktokTitle).toBe("kept override");
    expect(result.current.platformCaptions.tiktok).toBe("kept override");
  });

  it("keeps the overrides of other platforms intact", () => {
    const { result } = renderHook(() => usePlatformSettings("user-1", ["tt-1"], ["tiktok", "twitter"], false));
    act(() => result.current.setPlatformCaption("tiktok", "stale"));
    act(() => result.current.setPlatformCaption("twitter", "X copy"));
    savedDraft("draft", "Draft caption");

    act(() => result.current.loadTiktokDraft());

    expect(result.current.platformCaptions.twitter).toBe("X copy");
    expect(result.current.platformCaptions.tiktok).toBe("draft");
  });

  it("keeps the existing draft lifecycle: the draft is consumed once", () => {
    const { result } = renderHook(() => usePlatformSettings("user-1", ["tt-1"], ["tiktok"], false));
    savedDraft("draft", "Draft caption");

    act(() => result.current.loadTiktokDraft());

    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(result.current.hasTiktokDraft).toBe(false);
    expect(result.current.loadTiktokDraft()).toBeNull();
  });
});
