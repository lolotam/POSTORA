/**
 * The single-page composer.
 *
 * The composer is one page: the targets, the content, the caption workbench,
 * the live preview, the schedule and the publish actions are all visible at
 * once, and the platform settings open in a drawer instead of a step.
 */
import { Suspense, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ProcessingJobsProvider } from "@/contexts/ProcessingJobsContext";
import CreatePost from "../CreatePost";

const postInsertSpy = vi.fn();

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: "owner" }, profile: { preferred_timezone: "UTC", full_name: "Owner" } }),
}));
vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({
    data: [
      { id: "ig-account", platform: "instagram", platform_username: "ig_fixture", is_active: true },
      { id: "tt-account", platform: "tiktok", platform_username: "tt_fixture", is_active: true },
      { id: "yt-account", platform: "youtube", platform_username: "yt_fixture", is_active: true },
      { id: "tw-account", platform: "twitter", platform_username: "tw_fixture", is_active: true },
      { id: "li-account", platform: "linkedin", platform_username: "li_fixture", is_active: true },
      { id: "pi-account", platform: "pinterest", platform_username: "pi_fixture", is_active: true },
      { id: "rd-account", platform: "reddit", platform_username: "rd_fixture", is_active: true },
      { id: "fb-account", platform: "facebook", platform_username: "fb_fixture", is_active: true },
      { id: "th-account", platform: "threads", platform_username: "th_fixture", is_active: true },
      { id: "bs-account", platform: "bluesky", platform_username: "bs_fixture", is_active: true },
    ],
    isLoading: false,
  }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/useFeatureFlags", () => ({ useFeatureFlags: () => ({ flags: {}, isLoading: false }) }));
vi.mock("@/hooks/useUserRole", () => ({ useUserRole: () => ({ isAdmin: false }) }));
vi.mock("@/hooks/useQuotas", () => ({
  useQuotas: () => ({ postQuota: null, canCreatePost: async () => ({ allowed: true }) }),
}));
vi.mock("@/contexts/PublishingContext", () => ({
  usePublishing: () => ({ trackPublishingPost: vi.fn(), clearPublishingPost: vi.fn() }),
}));
vi.mock("@/features/publishing/infrastructure/enqueuePostPublish", () => ({
  enqueuePostPublish: vi.fn().mockResolvedValue({ accepted: true }),
}));
vi.mock("@/features/media-upload", () => ({ useMediaUploadLimits: () => ({}), uploadLargeMedia: vi.fn() }));
vi.mock("@/components/layout/DashboardLayout", () => ({
  DashboardLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

// The caption workbench keeps the caption a plain field: the test drives the
// master copy and the per-platform overrides through it.
vi.mock("@/components/post/CaptionSection", () => ({
  CaptionSection: ({ caption, setCaption }: { caption: string; setCaption: (value: string) => void }) => (
    <label>Caption<textarea value={caption} onChange={(event) => setCaption(event.target.value)} /></label>
  ),
}));

// The platform settings render inline under the copy of their platform. The
// test answers the compliance questions through the real handlers of the
// composer.
vi.mock("@/components/post/PlatformSettingsSection", () => ({
  PlatformSettingsSection: ({
    inlinePlatform,
    platformSettings,
    setCaption,
    onTiktokSettingsChange,
    onYoutubeSettingsChange,
  }: {
    inlinePlatform?: string | null;
    platformSettings: { selectedPinterestBoard?: string; hasTiktokDraft?: boolean; loadTiktokDraft?: () => { caption: string; tiktokSettings: { title?: string } } | null };
    setCaption: (caption: string) => void;
    onTiktokSettingsChange: (changes: Record<string, unknown>) => void;
    onYoutubeSettingsChange: (changes: Record<string, unknown>) => void;
  }) => (
    <div>
      <span data-testid="platform-settings-tab">{inlinePlatform ?? ""}</span>
      <span data-testid="platform-settings-board">{platformSettings.selectedPinterestBoard ?? ""}</span>
      {platformSettings.hasTiktokDraft ? (
        <button
          type="button"
          data-testid="load-tiktok-draft"
        onClick={() => {
          // A mirror of the composer's load handler, not the handler itself:
          // loadTiktokDraft is the hook's real method, and the caption write
          // copies what PlatformSettingsSection's onLoadDraft does.
          const draft = platformSettings.loadTiktokDraft?.() ?? null;
          if (typeof draft?.caption === "string") setCaption(draft.caption);
        }}
        >
          Load TikTok Draft
        </button>
      ) : null}
      <button
        type="button"
        onClick={() => onTiktokSettingsChange({ privacyLevel: "SELF_ONLY", consentAgreed: true })}
      >
        Answer TikTok
      </button>
      <button
        type="button"
        onClick={() => onTiktokSettingsChange({ title: "Preview Dialog Title" })}
      >
        Edit TikTok Preview Title
      </button>
      <button
        type="button"
        onClick={() => onYoutubeSettingsChange({ madeForKids: false, containsSyntheticMedia: false })}
      >
        Answer YouTube
      </button>
    </div>
  ),
}));
vi.mock("@/components/post/SchedulingSection", () => ({
  SchedulingSection: ({ setScheduleEnabled, setScheduledAt }: {
    setScheduleEnabled: (enabled: boolean) => void;
    setScheduledAt: (date: Date) => void;
  }) => (
    <button type="button" onClick={() => {
      setScheduleEnabled(true);
      setScheduledAt(new Date("2027-01-02T03:04:00Z"));
    }}>
      Set schedule
    </button>
  ),
}));
vi.mock("@/components/post/MediaEditorDialogs", () => ({ MediaEditorDialogs: () => null }));
vi.mock("@/components/post/MediaSummaryBanner", () => ({ MediaSummaryBanner: () => null }));
vi.mock("@/components/post/TikTokForYouPreview", () => ({ TikTokForYouPreview: () => null }));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      if (table === "posts") {
        const selectQuery = {
          eq: () => selectQuery,
          maybeSingle: async () => ({ data: null, error: null }),
          single: async () => ({ data: null, error: null }),
        };
        return {
          select: () => selectQuery,
          update: () => ({ eq: () => ({ is: async () => ({ error: null }) }) }),
          insert: (payload: Record<string, unknown>) => {
            postInsertSpy(payload);
            return {
              select: () => ({ single: async () => ({ data: { id: "post-1", ...payload }, error: null }) }),
            };
          },
        };
      }
      return { select: () => ({ in: async () => ({ data: [], error: null }) }) };
    },
    storage: { from: () => ({ getPublicUrl: (path: string) => ({ data: { publicUrl: path } }) }) },
    functions: {
      // Pinterest asks the edge function for its boards before it can save a
      // pin, so the fixture answers with one board.
      invoke: vi.fn(async (name: string) =>
        name === "pinterest-boards"
          ? { data: { boards: [{ id: "board-1", name: "Fixture board" }] }, error: null }
          : { data: null, error: null },
      ),
    },
  },
}));

const i18n = createInstance();
await i18n.init({
  lng: "en",
  resources: {
    en: { post: {}, postmedia: {}, postpreview: {}, postsettings: {}, common: {} },
  },
  defaultNS: "post",
});

// userEvent installs its own clipboard stub, so the navigator has to be
// replaceable here; the shared setup makes the real one non-configurable.
Object.defineProperty(window, "navigator", {
  configurable: true,
  writable: true,
  value: { ...window.navigator, clipboard: { writeText: vi.fn(), readText: vi.fn() } },
});

function wrapper() {
  return ({ children }: { children: ReactNode }) => (
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>
        <ProcessingJobsProvider>
          <MemoryRouter initialEntries={["/post"]}>
            <Suspense fallback={null}>{children}</Suspense>
          </MemoryRouter>
        </ProcessingJobsProvider>
      </TooltipProvider>
    </I18nextProvider>
  );
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  postInsertSpy.mockClear();
});

function captionTabs() {
  return within(screen.getByRole("heading", { name: /CAPTION WORKBENCH/i }).closest("section")!);
}

// An Unsplash image reaches the composer through the restored draft, so the
// attribution rules run with real media instead of a mocked hook.
function seedComposerDraftWithUnsplash(masterCaption: string) {
  sessionStorage.setItem(
    "postora_post_draft",
    JSON.stringify({
      draftVersion: "draft-738",
      caption: masterCaption,
      selectedAccountIds: [],
      scheduledAt: null,
      scheduleEnabled: false,
      scheduleTimezone: "",
      uploadMethod: "local",
      fileMetadata: [
        {
          id: "unsplash-1",
          previewUrl: "https://images.unsplash.com/photo-738",
          fileType: "image",
          storagePath: "unsplash-1",
          uploaded: true,
          mediaSource: "unsplash",
          photographerName: "Ada Lovelace",
          photographerUrl: "https://unsplash.com/@ada",
          unsplashUrl: "https://unsplash.com/photos/738",
        },
      ],
      savedAt: Date.now(),
    }),
  );
}

// The automatic credit write is a delayed effect: let it settle before the
// test drives the composer, so the assertions see a steady state.
async function settlePendingAttribution() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
}

describe("the single-page composer", () => {
  it("shows the media, the copy, the targets, the preview and the schedule at once", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    // The caption workbench is on the page, not behind a step.
    expect(screen.getByLabelText("Caption")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Master Copy" })).toBeInTheDocument();

    // The source switch and the media area are on the page.
    expect(screen.getByRole("button", { name: /Upload/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /URL/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Text/ })).toBeInTheDocument();

    // The targets, the preview, the schedule and the actions are on the page.
    expect(screen.getByTestId("composer-target-button-instagram")).toBeInTheDocument();
    await user.click(screen.getByTestId("composer-target-button-instagram"));
    expect(screen.getByTestId("composer-preview-copy-source")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Set schedule" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Post Now" })).toBeInTheDocument();
    expect(screen.getByTestId("composer-readiness-dock")).toBeInTheDocument();

    // There is no step navigation left: no step can hide a section.
    expect(screen.queryByRole("button", { name: /Next:/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back" })).not.toBeInTheDocument();

    // Scheduling replaces the publish action with the schedule action.
    await user.click(screen.getByRole("button", { name: "Set schedule" }));
    expect(screen.getByRole("button", { name: "Schedule Post" })).toBeInTheDocument();
  });

  it("opens the copy and the settings of a platform in the caption workbench", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByText("tt_fixture"));
    await user.click(screen.getByTestId("composer-target-configure-tiktok"));

    await waitFor(() => expect(screen.getByTestId("platform-settings-tab")).toHaveTextContent("tiktok"));
    // The workbench shows the copy of the platform next to its settings.
    expect(screen.getByTestId("composer-caption-tab-tiktok")).toHaveAttribute("aria-pressed", "true");

    // The settings live in the tab of their platform, so there is no
    // slide-over any more.
    expect(screen.queryByTestId("composer-drawer-tab-tiktok")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("asks for the compliance answers and drops the strip once they are given", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByText("tt_fixture"));
    await user.click(screen.getByText("yt_fixture"));

    // TikTok and YouTube still owe the composer an answer each.
    expect(screen.getByTestId("composer-compliance-bar")).toBeInTheDocument();

    // The compliance strip opens the platform that owes an answer.
    await user.click(screen.getByRole("button", { name: "Complete settings" }));
    await user.click(screen.getByRole("button", { name: "Answer TikTok" }));
    await user.click(screen.getByTestId("composer-caption-tab-youtube"));
    await user.click(screen.getByRole("button", { name: "Answer YouTube" }));

    await waitFor(() =>
      expect(screen.queryByTestId("composer-compliance-bar")).not.toBeInTheDocument(),
    );
  });

  it("keeps the master copy and gives a platform its own copy", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByText("tt_fixture"));

    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Master copy" } });
    await user.click(captionTabs().getByRole("button", { name: /^TikTok(\s+•)?$/ }));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "TikTok copy" } });

    // The override is the copy of TikTok now, and the master copy is intact.
    await user.click(screen.getByRole("button", { name: "Master Copy" }));
    expect(screen.getByLabelText("Caption")).toHaveValue("Master copy");

    await user.click(captionTabs().getByRole("button", { name: /^TikTok(\s+•)?$/ }));
    expect(screen.getByLabelText("Caption")).toHaveValue("TikTok copy");

    // The preview shows the copy the previewed platform publishes.
    expect(screen.getByTestId("composer-preview-copy-source")).toHaveTextContent("platform copy");
  });

  it("does not offer the platforms that need media to a text-only post", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByText("tt_fixture"));
    expect(screen.getByTestId("composer-compliance-bar")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Text/ }));

    expect(screen.getByRole("button", { name: /Library/ })).toBeInTheDocument();
    expect(screen.getByTestId("composer-target-button-instagram")).toBeDisabled();
    expect(screen.getByTestId("composer-target-button-tiktok")).toBeDisabled();
    expect(screen.getByTestId("composer-target-button-youtube")).toBeDisabled();
    expect(screen.getByTestId("composer-target-button-tiktok")).toHaveAttribute("aria-pressed", "false");
    await waitFor(() =>
      expect(screen.queryByTestId("composer-compliance-bar")).not.toBeInTheDocument(),
    );
  });

  it("gives every platform its own copy and says when it still publishes the Master Copy", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByText("li_fixture"));
    await user.click(screen.getByText("pi_fixture"));
    await user.click(screen.getByText("rd_fixture"));

    for (const label of ["LinkedIn", "Pinterest", "Reddit"]) {
      await user.click(captionTabs().getByRole("button", { name: label }));

      // Every platform carries a copy of its own, and it starts as the master copy.
      expect(screen.getByLabelText("Caption")).toBeInTheDocument();
      expect(screen.getByTestId("composer-platform-copy-state")).toHaveTextContent("Using Master Copy");
      expect(screen.getByTestId("composer-platform-copy-from-master")).toBeInTheDocument();
    }
  });

  it("gates submit on effective per-platform character limits and lets short overrides rescue longer master copy", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByText("ig_fixture"));
    await user.click(screen.getByText("tw_fixture"));

    // An over-limit Twitter override disables submit even when the Master Copy is short.
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Short master" } });
    await user.click(captionTabs().getByRole("button", { name: /^X-Twitter(\s+•)?$/ }));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "x".repeat(281) } });
    expect(screen.getByRole("button", { name: "Post Now" })).toBeDisabled();

    // A short Twitter override rescues a 350-char Master Copy across Instagram + Twitter.
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Short X copy" } });
    await user.click(screen.getByRole("button", { name: "Master Copy" }));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "m".repeat(350) } });

    expect(screen.getByRole("button", { name: "Post Now" })).toBeEnabled();
  });

  it("reflects the selected Carousel format in the format bar", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    const carouselButton = screen.getByRole("button", { name: "Carousel" });
    expect(carouselButton).toHaveAttribute("aria-pressed", "false");
    await user.click(carouselButton);
    expect(carouselButton).toHaveAttribute("aria-pressed", "true");
  });

  it("submits the platform override in metadata when publishing a text-only post", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByRole("button", { name: /Text/ }));
    await user.click(screen.getByText("tw_fixture"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Master text" } });
    await user.click(captionTabs().getByRole("button", { name: /^X-Twitter(\s+•)?$/ }));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Twitter override text" } });

    await user.click(screen.getByRole("button", { name: "Post Now" }));

    await waitFor(() => expect(postInsertSpy).toHaveBeenCalledTimes(1));
    const inserted = postInsertSpy.mock.calls[0][0] as {
      caption: string;
      platforms: string[];
      metadata: Record<string, unknown>;
    };
    expect(inserted.caption).toBe("Master text");
    expect(inserted.platforms).toEqual(["twitter"]);
    expect(inserted.metadata.twitter_custom_title).toBe("Twitter override text");
  });

  it("normalizes whitespace-only overrides to null on submit", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByRole("button", { name: /Text/ }));
    await user.click(screen.getByText("tw_fixture"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Master text" } });
    await user.click(captionTabs().getByRole("button", { name: /^X-Twitter(\s+•)?$/ }));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "   " } });

    await user.click(screen.getByRole("button", { name: "Post Now" }));

    await waitFor(() => expect(postInsertSpy).toHaveBeenCalledTimes(1));
    const inserted = postInsertSpy.mock.calls[0][0] as {
      metadata: Record<string, unknown>;
    };
    expect(inserted.metadata.twitter_custom_title).toBeNull();
  });

  it("copies the master copy into a platform and resets it back to the master copy", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByText("li_fixture"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Master copy" } });

    await user.click(screen.getByTestId("composer-caption-tab-linkedin"));
    // The platform publishes the master copy until it is given one.
    expect(screen.getByTestId("composer-platform-copy-state")).toHaveTextContent("Using Master Copy");
    expect(screen.getByLabelText("Caption")).toHaveValue("");

    // Copying the master copy gives the platform a copy of its own.
    await user.click(screen.getByTestId("composer-platform-copy-from-master"));
    expect(screen.getByTestId("composer-platform-copy-state")).toHaveTextContent("Custom caption active");
    expect(screen.getByLabelText("Caption")).toHaveValue("Master copy");

    // Resetting it drops the copy of the platform, so the master copy is
    // published again.
    await user.click(screen.getByTestId("composer-platform-reset-copy"));
    expect(screen.getByTestId("composer-platform-copy-state")).toHaveTextContent("Using Master Copy");
    expect(screen.getByLabelText("Caption")).toHaveValue("");
  });

  it("gives every platform its own copy and serializes them into metadata.platform_captions", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    const platforms = [
      { fixture: "ig_fixture", platform: "instagram" },
      { fixture: "fb_fixture", platform: "facebook" },
      { fixture: "li_fixture", platform: "linkedin" },
      { fixture: "th_fixture", platform: "threads" },
      { fixture: "bs_fixture", platform: "bluesky" },
      { fixture: "pi_fixture", platform: "pinterest" },
      { fixture: "rd_fixture", platform: "reddit" },
      { fixture: "tt_fixture", platform: "tiktok" },
      { fixture: "tw_fixture", platform: "twitter" },
      { fixture: "yt_fixture", platform: "youtube" },
    ];

    for (const { fixture } of platforms) {
      await user.click(screen.getByText(fixture));
    }
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Master copy" } });

    // Every platform gets a copy of its own, written in its own tab.
    const expected: Record<string, string> = {};
    for (const { platform } of platforms) {
      await user.click(screen.getByTestId("composer-caption-tab-" + platform));
      const copy = `${platform} copy`;
      expected[platform] = copy;
      fireEvent.change(screen.getByLabelText("Caption"), { target: { value: copy } });
    }

    // The compliance answers the publisher needs are given in the tabs of
    // their own platforms.
    await user.click(screen.getByTestId("composer-caption-tab-tiktok"));
    await user.click(screen.getByRole("button", { name: "Answer TikTok" }));
    await user.click(screen.getByTestId("composer-caption-tab-youtube"));
    await user.click(screen.getByRole("button", { name: "Answer YouTube" }));
    // Pinterest publishes to a board, so one has to be chosen.
    await user.click(screen.getByTestId("composer-caption-tab-pinterest"));
    await waitFor(() =>
      expect(screen.getByTestId("platform-settings-board")).toHaveTextContent("board-1"),
    );

    await user.click(screen.getByRole("button", { name: "Post Now" }));

    await waitFor(() => expect(postInsertSpy).toHaveBeenCalledTimes(1));
    const inserted = postInsertSpy.mock.calls[0][0] as {
      caption: string;
      metadata: Record<string, unknown>;
    };
    expect(inserted.caption).toBe("Master copy");
    expect(inserted.metadata.platform_captions).toEqual(expected);
  });

  it("resets the active workbench tab back to Master Copy when that platform is deselected", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByText("tw_fixture"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Master copy" } });
    await user.click(screen.getByTestId("composer-caption-tab-twitter"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Twitter copy" } });

    await user.click(screen.getByTestId("composer-target-button-twitter"));

    expect(screen.getByTestId("composer-caption-tab-master")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("Caption")).toHaveValue("Master copy");
  });

  it("synchronizes TikTok preview title edits into metadata.platform_captions.tiktok", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByText("tt_fixture"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Master copy" } });
    await user.click(screen.getByTestId("composer-caption-tab-tiktok"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Stale TikTok copy" } });
    await user.click(screen.getByRole("button", { name: "Answer TikTok" }));
    await user.click(screen.getByRole("button", { name: "Edit TikTok Preview Title" }));

    expect(screen.getByLabelText("Caption")).toHaveValue("Preview Dialog Title");

    await user.click(screen.getByRole("button", { name: "Post Now" }));
    await waitFor(() => expect(postInsertSpy).toHaveBeenCalledTimes(1));
    const inserted = postInsertSpy.mock.calls[0][0] as { metadata: Record<string, unknown> };
    expect(inserted.metadata.platform_captions).toEqual({ tiktok: "Preview Dialog Title" });
    expect(inserted.metadata.tiktok_title).toBe("Preview Dialog Title");
  });

  it("allows a text-only post with a blank Master Copy when every selected platform has its own copy", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByRole("button", { name: /Text/ }));
    await user.click(screen.getByText("fb_fixture"));
    await user.click(screen.getByTestId("composer-caption-tab-facebook"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Facebook-only copy" } });

    await user.click(screen.getByRole("button", { name: "Post Now" }));

    await waitFor(() => expect(postInsertSpy).toHaveBeenCalledTimes(1));
    const inserted = postInsertSpy.mock.calls[0][0] as {
      caption: string | null;
      platforms: string[];
      metadata: Record<string, unknown>;
    };
    expect(inserted.caption).toBeNull();
    expect(inserted.platforms).toEqual(["facebook"]);
    expect(inserted.metadata.platform_captions).toEqual({ facebook: "Facebook-only copy" });
  });

  it("refuses a text-only post with a blank Master Copy when another selected platform still has no copy", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByRole("button", { name: /Text/ }));
    await user.click(screen.getByText("fb_fixture"));
    await user.click(screen.getByText("li_fixture"));
    await user.click(screen.getByTestId("composer-caption-tab-facebook"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Facebook-only copy" } });

    await user.click(screen.getByRole("button", { name: "Post Now" }));

    expect(postInsertSpy).not.toHaveBeenCalled();
  });

  it("restores a saved TikTok draft title into the outgoing override", async () => {
    localStorage.setItem(
      "tiktok_draft",
      JSON.stringify({
        caption: "Draft caption",
        platforms: ["tiktok"],
        tiktokSettings: { title: "Draft title" },
        savedAt: new Date().toISOString(),
      }),
    );
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByText("tt_fixture"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Master copy" } });
    await user.click(screen.getByTestId("composer-caption-tab-tiktok"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Stale TikTok copy" } });
    await user.click(screen.getByRole("button", { name: "Answer TikTok" }));
    await user.click(screen.getByTestId("load-tiktok-draft"));

    // The override of the open tab shows the restored title.
    expect(screen.getByLabelText("Caption")).toHaveValue("Draft title");

    // The saved master copy is restored as well.
    await user.click(screen.getByRole("button", { name: "Master Copy" }));
    expect(screen.getByLabelText("Caption")).toHaveValue("Draft caption");

    await user.click(screen.getByRole("button", { name: "Post Now" }));
    await waitFor(() => expect(postInsertSpy).toHaveBeenCalledTimes(1));
    const inserted = postInsertSpy.mock.calls[0][0] as { metadata: Record<string, unknown> };
    expect(inserted.metadata.platform_captions).toEqual({ tiktok: "Draft title" });
    expect(inserted.metadata.tiktok_title).toBe("Draft title");
  });

  it("clears the stale TikTok override when the draft saved an empty title", async () => {
    localStorage.setItem(
      "tiktok_draft",
      JSON.stringify({
        caption: "Draft caption",
        platforms: ["tiktok"],
        tiktokSettings: { title: "" },
        savedAt: new Date().toISOString(),
      }),
    );
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByText("tt_fixture"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Master copy" } });
    await user.click(screen.getByTestId("composer-caption-tab-tiktok"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Stale TikTok copy" } });
    await user.click(screen.getByRole("button", { name: "Answer TikTok" }));
    await user.click(screen.getByTestId("load-tiktok-draft"));

    // The stale override is gone: the tab edits an empty override again.
    expect(screen.getByLabelText("Caption")).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Master Copy" }));
    expect(screen.getByLabelText("Caption")).toHaveValue("Draft caption");

    await user.click(screen.getByRole("button", { name: "Post Now" }));
    await waitFor(() => expect(postInsertSpy).toHaveBeenCalledTimes(1));
    const inserted = postInsertSpy.mock.calls[0][0] as { metadata: Record<string, unknown> };
    expect(inserted.metadata.platform_captions ?? {}).not.toHaveProperty("tiktok");
    expect(inserted.metadata.tiktok_title).toBeNull();
  });

  it("restores a saved empty master caption as empty", async () => {
    localStorage.setItem(
      "tiktok_draft",
      JSON.stringify({
        caption: "",
        platforms: ["tiktok"],
        tiktokSettings: { title: "" },
        savedAt: new Date().toISOString(),
      }),
    );
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByText("tt_fixture"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Old text" } });

    // The old master copy is on screen before the load, so the assertion
    // after the load cannot pass on a tab whose override was already empty.
    expect(screen.getByLabelText("Caption")).toHaveValue("Old text");
    await user.click(screen.getByTestId("composer-caption-tab-tiktok"));
    await user.click(screen.getByTestId("load-tiktok-draft"));

    // The restored draft owns the copy: the master is empty again.
    await user.click(screen.getByRole("button", { name: "Master Copy" }));
    expect(screen.getByLabelText("Caption")).toHaveValue("");
  });

  it("blocks the post while a selected override lacks the Unsplash credit and lets the repair through", async () => {
    seedComposerDraftWithUnsplash("Master copy\n\n📷 Photo by Ada Lovelace on Unsplash");
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });
    await settlePendingAttribution();

    await user.click(screen.getByText("ig_fixture"));
    await user.click(screen.getByText("fb_fixture"));
    await user.click(screen.getByTestId("composer-caption-tab-instagram"));
    await settlePendingAttribution();

    // The creator starts typing after the selection has settled. A first
    // letter is an edit, never a new destination: no credit may be inserted
    // between the two fragments while the post stays blocked.
    await user.click(screen.getByLabelText("Caption"));
    await user.keyboard("C");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await user.keyboard("ustom IG copy");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });

    expect(screen.getByLabelText("Caption")).toHaveValue("Custom IG copy");
    expect(screen.getByRole("button", { name: "Post Now" })).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Caption"), {
      target: { value: "Custom IG copy\n\n📷 Photo by Ada Lovelace on Unsplash" },
    });

    expect(screen.getByRole("button", { name: "Post Now" })).toBeEnabled();
  });

  it("does not inject the credit while typing across a deselection", async () => {
    seedComposerDraftWithUnsplash("Master copy\n\n📷 Photo by Ada Lovelace on Unsplash");
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });
    await settlePendingAttribution();

    await user.click(screen.getByText("ig_fixture"));
    await user.click(screen.getByText("fb_fixture"));
    await user.click(screen.getByTestId("composer-caption-tab-instagram"));
    await settlePendingAttribution();

    await user.click(screen.getByLabelText("Caption"));
    await user.keyboard("C");
    // Deselecting Facebook is a selection change, never a reason to touch
    // the caption the creator started typing.
    await user.click(screen.getByTestId("composer-target-button-facebook"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });

    await user.click(screen.getByLabelText("Caption"));
    await user.keyboard("ustom IG copy");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });

    expect(screen.getByLabelText("Caption")).toHaveValue("Custom IG copy");
    expect(screen.getByRole("button", { name: "Post Now" })).toBeDisabled();

    // The creator's repair unblocks the post.
    fireEvent.change(screen.getByLabelText("Caption"), {
      target: { value: "Custom IG copy\n\n📷 Photo by Ada Lovelace on Unsplash" },
    });
    expect(screen.getByRole("button", { name: "Post Now" })).toBeEnabled();
  });

  it("does not touch a started override when a sibling joins the selection", async () => {
    seedComposerDraftWithUnsplash("Master copy\n\n📷 Photo by Ada Lovelace on Unsplash");
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });
    await settlePendingAttribution();

    await user.click(screen.getByText("ig_fixture"));
    await user.click(screen.getByTestId("composer-caption-tab-instagram"));
    await settlePendingAttribution();

    await user.click(screen.getByLabelText("Caption"));
    await user.keyboard("C");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });

    // The sibling inherits the credited master, so adding it owes nothing
    // the started override would be swept into.
    await user.click(screen.getByText("fb_fixture"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });

    await user.click(screen.getByTestId("composer-caption-tab-instagram"));
    await user.click(screen.getByLabelText("Caption"));
    await user.keyboard("ustom IG copy");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });

    expect(screen.getByLabelText("Caption")).toHaveValue("Custom IG copy");
    expect(screen.getByRole("button", { name: "Post Now" })).toBeDisabled();
  });

  it("does not credit the master a reset revived when a sibling leaves", async () => {
    seedComposerDraftWithUnsplash("Master copy");
    render(<CreatePost />, { wrapper: wrapper() });
    await settlePendingAttribution();

    // Both overrides are typed synchronously before the delayed write can
    // fire, so the write drops the master and the master is never
    // auto-credited.
    fireEvent.click(screen.getByText("ig_fixture"));
    fireEvent.click(screen.getByText("fb_fixture"));
    fireEvent.click(screen.getByTestId("composer-caption-tab-instagram"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "C" } });
    fireEvent.click(screen.getByTestId("composer-caption-tab-facebook"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "F" } });
    await settlePendingAttribution();

    // Resetting both overrides puts the uncredited master back in use.
    fireEvent.click(screen.getByTestId("composer-caption-tab-instagram"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("composer-caption-tab-facebook"));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "" } });
    expect(screen.getByRole("button", { name: "Post Now" })).toBeDisabled();

    // The deselection must not credit the master the reset revived.
    fireEvent.click(screen.getByTestId("composer-target-button-facebook"));
    await settlePendingAttribution();

    fireEvent.click(screen.getByRole("button", { name: "Master Copy" }));
    expect(screen.getByLabelText("Caption")).toHaveValue("Master copy");
    expect(screen.getByRole("button", { name: "Post Now" })).toBeDisabled();
  });

  it("lets a credited override selection publish an unused uncredited master copy", async () => {
    seedComposerDraftWithUnsplash("Master copy");
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });
    await settlePendingAttribution();

    await user.click(screen.getByText("ig_fixture"));
    await user.click(screen.getByText("fb_fixture"));
    await user.click(screen.getByTestId("composer-caption-tab-instagram"));
    fireEvent.change(screen.getByLabelText("Caption"), {
      target: { value: "Custom IG copy\n\n📷 Photo by Ada Lovelace on Unsplash" },
    });
    await user.click(screen.getByTestId("composer-caption-tab-facebook"));
    fireEvent.change(screen.getByLabelText("Caption"), {
      target: { value: "Custom FB copy\n\n📷 Photo by Ada Lovelace on Unsplash" },
    });

    // Whatever the delayed credit write did while the overrides were being
    // entered — including crediting the master both platforms inherited at
    // first — the master is made uncredited here, after both overrides hold
    // credited custom text. A text edit is never a new caption, so the
    // master stays exactly as written below.
    await user.click(screen.getByRole("button", { name: "Master Copy" }));
    fireEvent.change(screen.getByLabelText("Caption"), { target: { value: "Master copy" } });

    // The unused uncredited master cannot block an all-custom selection.
    expect(screen.getByLabelText("Caption")).toHaveValue("Master copy");
    expect(screen.getByRole("button", { name: "Post Now" })).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Post Now" }));
    await waitFor(() => expect(postInsertSpy).toHaveBeenCalledTimes(1));
    const inserted = postInsertSpy.mock.calls[0][0] as {
      caption: string | null;
      metadata: Record<string, unknown>;
    };
    expect(inserted.caption).toBe("Master copy");
    expect(inserted.metadata.platform_captions).toEqual({
      instagram: "Custom IG copy\n\n📷 Photo by Ada Lovelace on Unsplash",
      facebook: "Custom FB copy\n\n📷 Photo by Ada Lovelace on Unsplash",
    });
  });
});
