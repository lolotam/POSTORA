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
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: "owner" }, profile: { preferred_timezone: "UTC", full_name: "Owner" } }),
}));
vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({
    data: [{ id: "account", platform: "instagram", platform_username: "fixture", is_active: true }],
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
    <button type="button" onClick={() => onAccountToggle("account", "instagram")}>Choose account</button>
  ),
}));
vi.mock("@/components/post/SchedulingSection", () => ({ SchedulingSection: () => null }));
vi.mock("@/components/post/UploadMethodSelector", () => ({ UploadMethodSelector: () => null }));
vi.mock("@/components/post/MediaEditorDialogs", () => ({ MediaEditorDialogs: () => null }));
vi.mock("@/components/post/MediaSummaryBanner", () => ({ MediaSummaryBanner: () => null }));
vi.mock("@/components/post/TikTokForYouPreview", () => ({ TikTokForYouPreview: () => null }));

// The cover lives in the platform settings: the test drives it from here.
vi.mock("@/components/post/PlatformSettingsSection", () => ({
  PlatformSettingsSection: ({
    platformSettings,
    coverUploadCoordinator,
  }: {
    platformSettings: { instagramCoverUrl?: string };
    coverUploadCoordinator?: { start: () => number; end: (operation: number) => boolean };
  }) => (
    <>
      <div data-testid="cover-url">{platformSettings.instagramCoverUrl}</div>
      <button type="button" onClick={() => coverUploadCoordinator?.start()}>Start cover upload</button>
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
});
