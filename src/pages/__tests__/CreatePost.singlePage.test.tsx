/**
 * The single-page composer.
 *
 * The composer is one page: the targets, the content, the caption workbench,
 * the live preview, the schedule and the publish actions are all visible at
 * once, and the platform settings open in a drawer instead of a step.
 */
import { Suspense, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ProcessingJobsProvider } from "@/contexts/ProcessingJobsContext";
import CreatePost from "../CreatePost";

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: "owner" }, profile: { preferred_timezone: "UTC", full_name: "Owner" } }),
}));
vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({
    data: [
      { id: "ig-account", platform: "instagram", platform_username: "ig_fixture", is_active: true },
      { id: "tt-account", platform: "tiktok", platform_username: "tt_fixture", is_active: true },
      { id: "yt-account", platform: "youtube", platform_username: "yt_fixture", is_active: true },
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

// The platform settings live in the drawer now. The test answers the
// compliance questions through the real handlers of the composer.
vi.mock("@/components/post/PlatformSettingsSection", () => ({
  PlatformSettingsSection: ({
    activeTab,
    onTiktokSettingsChange,
    onYoutubeSettingsChange,
  }: {
    activeTab?: string | null;
    onTiktokSettingsChange: (changes: Record<string, unknown>) => void;
    onYoutubeSettingsChange: (changes: Record<string, unknown>) => void;
  }) => (
    <div>
      <span data-testid="platform-settings-tab">{activeTab ?? ""}</span>
      <button
        type="button"
        onClick={() => onTiktokSettingsChange({ privacyLevel: "SELF_ONLY", consentAgreed: true })}
      >
        Answer TikTok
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
        return {
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
          }),
          update: () => ({ eq: () => ({ is: async () => ({ error: null }) }) }),
          insert: () => ({
            select: () => ({ single: async () => ({ data: { id: "post-1" }, error: null }) }),
          }),
        };
      }
      return { select: () => ({ in: async () => ({ data: [], error: null }) }) };
    },
    storage: { from: () => ({ getPublicUrl: (path: string) => ({ data: { publicUrl: path } }) }) },
    functions: { invoke: vi.fn().mockResolvedValue({ data: null, error: null }) },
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
});

describe("the single-page composer", () => {
  it("shows the media, the copy, the targets, the preview and the schedule at once", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    // The caption workbench is on the page, not behind a step.
    expect(screen.getByLabelText("Caption")).toBeInTheDocument();
    expect(screen.getByTestId("composer-caption-tab-master")).toBeInTheDocument();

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

  it("opens the platform settings of a platform in the drawer", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByText("tt_fixture"));
    await user.click(screen.getByTestId("composer-target-configure-tiktok"));

    await waitFor(() => expect(screen.getByTestId("platform-settings-tab")).toHaveTextContent("tiktok"));
  });

  it("asks for the compliance answers and drops the strip once they are given", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByText("tt_fixture"));
    await user.click(screen.getByText("yt_fixture"));

    // TikTok and YouTube still owe the composer an answer each.
    expect(screen.getByTestId("composer-compliance-bar")).toBeInTheDocument();

    await user.click(screen.getByTestId("composer-target-configure-tiktok"));
    await user.click(screen.getByRole("button", { name: "Answer TikTok" }));
    await user.click(screen.getByTestId("composer-drawer-tab-youtube"));
    await user.click(screen.getByRole("button", { name: "Answer YouTube" }));

    await waitFor(() =>
      expect(screen.queryByTestId("composer-compliance-bar")).not.toBeInTheDocument(),
    );
  });

  it("keeps the master copy and gives a platform its own copy", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByText("tt_fixture"));

    await user.type(screen.getByLabelText("Caption"), "Master copy");
    await user.click(screen.getByTestId("composer-caption-tab-tiktok"));
    await user.type(screen.getByLabelText("Caption"), "TikTok copy");

    // The override is the copy of TikTok now, and the master copy is intact.
    await user.click(screen.getByTestId("composer-caption-tab-master"));
    expect(screen.getByLabelText("Caption")).toHaveValue("Master copy");

    await user.click(screen.getByTestId("composer-caption-tab-tiktok"));
    expect(screen.getByLabelText("Caption")).toHaveValue("TikTok copy");

    // The preview shows the copy the previewed platform publishes.
    expect(screen.getByTestId("composer-preview-copy-source")).toHaveTextContent("platform copy");
  });

  it("does not offer the platforms that need media to a text-only post", async () => {
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });

    await user.click(screen.getByRole("button", { name: /Text/ }));

    expect(screen.getByTestId("composer-target-button-instagram")).toBeDisabled();
    expect(screen.getByTestId("composer-target-button-tiktok")).toBeDisabled();
    expect(screen.getByTestId("composer-target-button-youtube")).toBeDisabled();
  });
});