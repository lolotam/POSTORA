import { type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ProcessingJobsProvider } from "@/contexts/ProcessingJobsContext";
import CreatePost from "../CreatePost";

const fixture = vi.hoisted(() => ({
  enqueue: vi.fn(),
  invoke: vi.fn(),
  track: vi.fn(),
  clearTracking: vi.fn(),
  inserts: [] as Array<Record<string, unknown>>,
  post: null as Record<string, unknown> | null,
  mediaRows: [] as Array<Record<string, unknown>>,
  accounts: [{ id: "account", platform: "instagram", platform_username: "fixture", is_active: true }] as Array<Record<string, unknown>>,
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: "owner" }, profile: { preferred_timezone: "UTC", full_name: "Owner" } }),
}));
vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({
    data: fixture.accounts,
    isLoading: false,
  }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/useFeatureFlags", () => ({ useFeatureFlags: () => ({ flags: {}, isLoading: false }) }));
vi.mock("@/hooks/useUserRole", () => ({ useUserRole: () => ({ isAdmin: false }) }));
vi.mock("@/hooks/useQuotas", () => ({ useQuotas: () => ({ canCreatePost: async () => ({ allowed: true }) }) }));
vi.mock("@/contexts/PublishingContext", () => ({
  usePublishing: () => ({ trackPublishingPost: fixture.track, clearPublishingPost: fixture.clearTracking }),
}));
vi.mock("@/features/publishing/infrastructure/enqueuePostPublish", () => ({
  enqueuePostPublish: (input: unknown) => fixture.enqueue(input),
}));
vi.mock("@/features/media-upload", () => ({ useMediaUploadLimits: () => ({}), uploadLargeMedia: vi.fn() }));
vi.mock("@/components/layout/DashboardLayout", () => ({ DashboardLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock("@/components/post/CaptionSection", () => ({
  CaptionSection: ({ caption, setCaption }: { caption: string; setCaption: (caption: string) => void }) => (
    <label>Caption<textarea value={caption} onChange={(event) => setCaption(event.target.value)} /></label>
  ),
}));
vi.mock("@/components/post/AccountSelectionSidebar", () => ({
  AccountSelectionSidebar: ({ onAccountToggle }: { onAccountToggle: (id: string, platform: string) => void }) => (
    <>
      <button type="button" onClick={() => onAccountToggle("account", "instagram")}>Choose account</button>
      <button type="button" onClick={() => onAccountToggle("fb-account", "facebook")}>Choose Facebook account</button>
    </>
  ),
}));
vi.mock("@/components/post/SchedulingSection", () => ({ SchedulingSection: () => null }));
vi.mock("@/components/post/UploadMethodSelector", () => ({
  UploadMethodSelector: ({
    setFiles,
    setUploadMethod,
  }: {
    setFiles: React.Dispatch<React.SetStateAction<Array<Record<string, unknown>>>>;
    setUploadMethod?: (method: "local" | "url" | "text") => void;
  }) => (
    <>
      <button
        type="button"
        onClick={() =>
          setFiles([{
            id: "video-a",
            file: new File([], "a.mp4"),
            previewUrl: "https://cdn.example.com/a.mp4",
            fileType: "video",
            uploadProgress: 100,
            uploaded: true,
            storagePath: "media-a",
            cloudinaryUrl: "https://cdn.example.com/a.mp4",
          }])
        }
      >
        Select Video A
      </button>
      <button
        type="button"
        onClick={() =>
          setFiles([{
            id: "video-b",
            file: new File([], "b.mp4"),
            previewUrl: "https://cdn.example.com/b.mp4",
            fileType: "video",
            uploadProgress: 100,
            uploaded: true,
            storagePath: "media-b",
            cloudinaryUrl: "https://cdn.example.com/b.mp4",
          }])
        }
      >
        Select Video B
      </button>
      <button type="button" onClick={() => setUploadMethod?.("url")}>
        Switch to URL method
      </button>
    </>
  ),
}));
vi.mock("@/components/post/MediaEditorDialogs", () => ({ MediaEditorDialogs: () => null }));
vi.mock("@/components/post/MediaSummaryBanner", () => ({ MediaSummaryBanner: () => null }));
vi.mock("@/components/post/TikTokForYouPreview", () => ({ TikTokForYouPreview: () => null }));

// The cover lives in the platform settings: the test drives it from here.
let lastCoverOp = 0;
let lastEndResult: boolean | null = null;
vi.mock("@/components/post/PlatformSettingsSection", () => ({
  PlatformSettingsSection: ({
    platformSettings,
    coverUploadCoordinator,
  }: {
    platformSettings: { instagramCoverUrl?: string; setInstagramCoverUrl?: (url: string) => void };
    coverUploadCoordinator?: { start: () => number; end: (operation: number) => boolean; invalidate?: () => void };
  }) => (
    <>
      <div data-testid="cover-url">{platformSettings.instagramCoverUrl}</div>
      <div data-testid="last-end">{lastEndResult === null ? "" : String(lastEndResult)}</div>
      <button type="button" onClick={() => { lastCoverOp = coverUploadCoordinator?.start() ?? 0; }}>Start cover upload</button>
      <button type="button" onClick={() => coverUploadCoordinator?.invalidate?.()}>Invalidate cover upload</button>
      <button type="button" onClick={() => { lastEndResult = coverUploadCoordinator?.end(lastCoverOp) ?? null; }}>Finish stale cover upload</button>
      <button type="button" onClick={() => platformSettings.setInstagramCoverUrl?.("https://cdn.example.com/cover.jpg")}>Set cover URL</button>
    </>
  ),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      if (table === "media_files") {
        return { select: () => ({ in: async () => ({ data: fixture.mediaRows, error: null }) }) };
      }
      if (table === "posts") {
        return {
          select: () => {
            const chain: Record<string, unknown> = {
              eq: () => chain,
              single: async () => ({ data: fixture.post, error: fixture.post ? null : { message: "not found" } }),
              maybeSingle: async () => ({ data: fixture.post, error: null }),
            };
            return chain;
          },
          insert: (payload: Record<string, unknown>) => ({
            select: () => ({
              single: async () => {
                fixture.inserts.push(payload);
                return { data: { ...payload, id: `new-post-${fixture.inserts.length}` }, error: null };
              },
            }),
          }),
          update: () => ({ eq: () => ({ select: () => ({ single: async () => ({ data: null, error: null }) }) }) }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
    storage: { from: () => ({ getPublicUrl: (path: string) => ({ data: { publicUrl: path } }) }) },
    functions: { invoke: fixture.invoke },
  },
}));

const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { post: {}, postmedia: {} } }, defaultNS: "post" });

Object.defineProperty(window, "navigator", {
  configurable: true,
  writable: true,
  value: { ...window.navigator, clipboard: { writeText: vi.fn(), readText: vi.fn() } },
});

function wrapper(initialEntry: string) {
  return ({ children }: { children: ReactNode }) => (
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>
        <ProcessingJobsProvider>
          <MemoryRouter initialEntries={[initialEntry]}>{children}</MemoryRouter>
        </ProcessingJobsProvider>
      </TooltipProvider>
    </I18nextProvider>
  );
}

async function chooseAccount(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Next: Select Platforms" }));
  await user.click(screen.getByRole("button", { name: "Choose account" }));
}

beforeEach(() => {
  sessionStorage.clear();
  fixture.inserts = [];
  fixture.post = null;
  fixture.mediaRows = [];
  fixture.accounts = [{ id: "account", platform: "instagram", platform_username: "fixture", is_active: true }];
  fixture.enqueue.mockReset().mockResolvedValue({ accepted: true });
  fixture.invoke.mockReset();
  fixture.track.mockClear();
  fixture.clearTracking.mockClear();
});

describe("the Reel cover in the composer", () => {
  it("refuses to publish while the cover image is still uploading", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper("/post") });
    await user.type(screen.getByLabelText("Caption"), "Cover in flight");
    await chooseAccount(user);

    await user.click(screen.getByRole("button", { name: "Start cover upload" }));
    await user.click(screen.getByRole("button", { name: "Next: Review & Schedule" }));
    await user.click(screen.getByRole("button", { name: "Post Now" }));

    // The submission is refused before anything is saved: the cover would
    // otherwise be lost.
    await waitFor(() => expect(fixture.inserts).toHaveLength(0));
    expect(fixture.enqueue).not.toHaveBeenCalled();
  });

  it("keeps the cover of the scheduled post being edited", async () => {
    fixture.post = {
      id: "post-1",
      caption: "Scheduled reel",
      media_file_ids: [],
      metadata: { selected_account_ids: ["account"], instagram_cover_url: "https://cdn.example.com/cover.jpg" },
    };
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper("/post?edit=post-1") });

    // The cover belongs to the post being edited, so it survives the switch.
    await waitFor(() => expect(screen.getByDisplayValue("Scheduled reel")).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Next: Select Platforms" }));
    await waitFor(() =>
      expect(screen.getByTestId("cover-url")).toHaveTextContent("https://cdn.example.com/cover.jpg"),
    );
  });

  it("restores the cover of a saved intent before the retry compares it", async () => {
    sessionStorage.setItem("youtube-stage3-intent:owner:new", JSON.stringify({
      youtubeSettings: { instagram_cover_url: "https://cdn.example.com/cover.jpg" },
    }));
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper("/post") });

    await chooseAccount(user);
    await waitFor(() =>
      expect(screen.getByTestId("cover-url")).toHaveTextContent("https://cdn.example.com/cover.jpg"),
    );
  });

  it("invalidating a pending cover upload unblocks publishing and rejects a late completion", async () => {
    const user = userEvent.setup();
    lastCoverOp = 0;
    lastEndResult = null;
    render(<CreatePost />, { wrapper: wrapper("/post") });
    await user.type(screen.getByLabelText("Caption"), "Cover invalidated");
    await chooseAccount(user);

    await user.click(screen.getByRole("button", { name: "Start cover upload" }));
    await user.click(screen.getByRole("button", { name: "Invalidate cover upload" }));
    await user.click(screen.getByRole("button", { name: "Finish stale cover upload" }));
    expect(lastEndResult).toBe(false);

    await user.click(screen.getByRole("button", { name: "Next: Review & Schedule" }));
    await user.click(screen.getByRole("button", { name: "Post Now" }));
    await waitFor(() => expect(fixture.inserts).toHaveLength(1));
  });

  it("clears the cover when the single video is replaced with a different video", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper("/post") });
    await user.click(screen.getByRole("button", { name: "Select Video A" }));
    await chooseAccount(user);

    await user.click(screen.getByRole("button", { name: "Set cover URL" }));
    expect(screen.getByTestId("cover-url")).toHaveTextContent("https://cdn.example.com/cover.jpg");

    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(screen.getByRole("button", { name: "Select Video B" }));
    await user.click(screen.getByRole("button", { name: "Next: Select Platforms" }));

    await waitFor(() => expect(screen.getByTestId("cover-url")).toHaveTextContent(""));
  });

  it("keeps the cover of a scheduled video post when loaded for editing", async () => {
    fixture.mediaRows = [{
      id: "mf-video-1",
      file_type: "video",
      file_path: "videos/reel.mp4",
      storage_bucket: "media",
    }];
    fixture.post = {
      id: "post-video-1",
      caption: "Scheduled video reel",
      media_file_ids: ["mf-video-1"],
      metadata: { selected_account_ids: ["account"], instagram_cover_url: "https://cdn.example.com/cover.jpg" },
    };
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper("/post?edit=post-video-1") });

    await waitFor(() => expect(screen.getByDisplayValue("Scheduled video reel")).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Next: Select Platforms" }));
    await waitFor(() =>
      expect(screen.getByTestId("cover-url")).toHaveTextContent("https://cdn.example.com/cover.jpg"),
    );
  });

  it("clears the cover and invalidates pending uploads when a URL image makes canHaveCover false", async () => {
    const user = userEvent.setup();
    lastCoverOp = 0;
    lastEndResult = null;
    render(<CreatePost />, { wrapper: wrapper("/post") });
    await user.click(screen.getByRole("button", { name: "Select Video A" }));
    await chooseAccount(user);

    await user.click(screen.getByRole("button", { name: "Start cover upload" }));
    await user.click(screen.getByRole("button", { name: "Set cover URL" }));
    expect(screen.getByTestId("cover-url")).toHaveTextContent("https://cdn.example.com/cover.jpg");

    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(screen.getByRole("button", { name: "Switch to URL method" }));
    const imageUrlsInput = screen.getByPlaceholderText(/Enter image URLs/i);
    await user.type(imageUrlsInput, "https://cdn.example.com/extra.jpg");

    await user.click(screen.getByRole("button", { name: "Next: Select Platforms" }));
    await waitFor(() => expect(screen.getByTestId("cover-url")).toHaveTextContent(""));

    await user.click(screen.getByRole("button", { name: "Finish stale cover upload" }));
    expect(lastEndResult).toBe(false);
  });

  it("invalidates the pending upload when Instagram is deselected while Step 2 -> Step 3 -> Step 2 preserves it", async () => {
    const user = userEvent.setup();
    lastCoverOp = 0;
    lastEndResult = null;
    render(<CreatePost />, { wrapper: wrapper("/post") });
    await user.type(screen.getByLabelText("Caption"), "Account deselection vs step navigation");
    await user.click(screen.getByRole("button", { name: "Select Video A" }));
    await chooseAccount(user);

    await user.click(screen.getByRole("button", { name: "Start cover upload" }));

    // Ordinary Step 2 -> Step 3 -> Step 2 navigation must keep the in-flight upload alive.
    await user.click(screen.getByRole("button", { name: "Next: Review & Schedule" }));
    await user.click(screen.getByRole("button", { name: "Post Now" }));
    await waitFor(() => expect(fixture.inserts).toHaveLength(0));

    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(screen.getByRole("button", { name: "Finish stale cover upload" }));
    expect(lastEndResult).toBe(true);

    // Now start another cover upload and deselect the last Instagram account on Step 2:
    // the composer invalidates it directly even though InstagramSettings unmounts.
    lastEndResult = null;
    await user.click(screen.getByRole("button", { name: "Start cover upload" }));
    await user.click(screen.getByRole("button", { name: "Choose account" }));
    await user.click(screen.getByRole("button", { name: "Choose account" }));

    await user.click(screen.getByRole("button", { name: "Finish stale cover upload" }));
    expect(lastEndResult).toBe(false);

    await user.click(screen.getByRole("button", { name: "Next: Review & Schedule" }));
    await user.click(screen.getByRole("button", { name: "Post Now" }));
    await waitFor(() => expect(fixture.inserts).toHaveLength(1));
  });

  it("invalidates the pending cover upload when the last matching connected Instagram account is lost", async () => {
    const user = userEvent.setup();
    lastCoverOp = 0;
    lastEndResult = null;
    fixture.accounts = [
      { id: "account", platform: "instagram", platform_username: "fixture", is_active: true },
      { id: "fb-account", platform: "facebook", platform_username: "fb-fixture", is_active: true },
    ];
    const { rerender } = render(<CreatePost />, { wrapper: wrapper("/post") });
    await user.type(screen.getByLabelText("Caption"), "Last Instagram account removed");
    await user.click(screen.getByRole("button", { name: "Select Video A" }));
    await chooseAccount(user);
    await user.click(screen.getByRole("button", { name: "Choose Facebook account" }));

    await user.click(screen.getByRole("button", { name: "Start cover upload" }));

    // Removing the last matching connected Instagram account must invalidate the
    // coordinator immediately using the connected-account + selected-ID predicate.
    fixture.accounts = [
      { id: "fb-account", platform: "facebook", platform_username: "fb-fixture", is_active: true },
    ];
    rerender(<CreatePost />);

    await user.click(screen.getByRole("button", { name: "Finish stale cover upload" }));
    expect(lastEndResult).toBe(false);

    await user.click(screen.getByRole("button", { name: "Next: Review & Schedule" }));
    await user.click(screen.getByRole("button", { name: "Post Now" }));
    await waitFor(() => expect(fixture.inserts).toHaveLength(1));
  });
});
