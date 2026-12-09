/**
 * A refusal of the quota that reaches the composer.
 *
 * The database refuses the write and says why. The composer has to show the
 * owner the limit they reached: a sentence about a request that could not be
 * confirmed would send them to History for a post that will never publish.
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

const fixture = vi.hoisted(() => ({
  enqueue: vi.fn(),
  inserted: [] as Array<Record<string, unknown>>,
  stored: null as Record<string, unknown> | null,
  toasts: [] as string[],
  quotaAllowed: true,
  quotaCalls: 0,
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
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: (input: { title?: string; description?: string }) => fixture.toasts.push(`${input.title ?? ""} ${input.description ?? ""}`) }) }));
vi.mock("@/hooks/useFeatureFlags", () => ({ useFeatureFlags: () => ({ flags: {}, isLoading: false }) }));
vi.mock("@/hooks/useUserRole", () => ({ useUserRole: () => ({ isAdmin: false }) }));
vi.mock("@/hooks/useQuotas", () => ({
  useQuotas: () => ({
    // The browser asks for NO quota verdict any more: the hint is display
    // only, and the database refuses the write that crosses a limit.
    postQuota: null,
    canCreatePost: async () => {
      fixture.quotaCalls += 1;
      return { allowed: fixture.quotaAllowed };
    },
  }),
}));
vi.mock("@/contexts/PublishingContext", () => ({
  usePublishing: () => ({ trackPublishingPost: vi.fn(), clearPublishingPost: vi.fn() }),
}));
vi.mock("@/features/publishing/infrastructure/enqueuePostPublish", () => ({
  enqueuePostPublish: (input: unknown) => fixture.enqueue(input),
}));
vi.mock("@/features/media-upload", () => ({ useMediaUploadLimits: () => ({}), uploadLargeMedia: vi.fn() }));
vi.mock("@/components/layout/DashboardLayout", () => ({ DashboardLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock("@/components/post/CaptionSection", () => ({
  CaptionSection: ({ caption, setCaption }: { caption: string; setCaption: (value: string) => void }) => (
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
vi.mock("@/components/post/PlatformSettingsSection", () => ({ PlatformSettingsSection: () => null }));
vi.mock("@/components/post/MediaEditorDialogs", () => ({ MediaEditorDialogs: () => null }));
vi.mock("@/components/post/MediaSummaryBanner", () => ({ MediaSummaryBanner: () => null }));
vi.mock("@/components/post/TikTokForYouPreview", () => ({ TikTokForYouPreview: () => null }));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      if (table === "posts") {
        return {
          select: () => {
            const selection = (filters: Record<string, string> = {}): {
              eq: (column: string, value: string) => ReturnType<typeof selection>;
              maybeSingle: () => Promise<{ data: Record<string, unknown> | null; error: null }>;
            } => ({
              eq: (column: string, value: string) => selection({ ...filters, [column]: value }),
              maybeSingle: async () => {
                const row = fixture.stored;
                const matches = row && Object.entries(filters).every(([column, value]) => row[column] === value);
                return { data: matches ? row : null, error: null };
              },
            });
            return selection();
          },
          update: () => ({ eq: () => ({ is: async () => ({ error: null }) }) }),
          insert: (payload: Record<string, unknown>) => ({
            select: () => ({
              single: async () => {
                fixture.inserted.push(payload);
                if (!fixture.stored) {
                  fixture.stored = {
                    ...payload,
                    publish_requested_at: "2026-11-22T10:00:00.000Z",
                  };
                  return { data: fixture.stored, error: null };
                }
                return { data: null, error: { code: "23505", message: "duplicate key" } };
              },
            }),
          }),
        };
      }
      return { select: () => ({ in: async () => ({ data: [], error: null }) }) };
    },
    storage: { from: () => ({ getPublicUrl: (path: string) => ({ data: { publicUrl: path } }) }) },
    functions: { invoke: vi.fn().mockResolvedValue({ data: null, error: null }) },
  },
}));

Object.defineProperty(window, "navigator", {
  configurable: true,
  writable: true,
  value: { ...window.navigator, clipboard: { writeText: vi.fn(), readText: vi.fn() } },
});

const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { post: {}, postmedia: {} } }, defaultNS: "post" });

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

async function submit(user: ReturnType<typeof userEvent.setup>, caption: string) {
  await user.type(screen.getByLabelText("Caption"), caption);
  await user.click(screen.getByRole("button", { name: "Next: Select Platforms" }));
  await user.click(screen.getByRole("button", { name: "Choose account" }));
  await user.click(screen.getByRole("button", { name: "Next: Review & Schedule" }));
  await user.click(screen.getByRole("button", { name: "Post Now" }));
}

const QUOTA = {
  allowed: false,
  scope: "daily",
  plan_name: "Pro",
  daily: { limit: 30, used: 30, day: "2026-12-04" },
  monthly: { limit: 900, used: 412, month: "2026-12" },
  tiktok: [],
};

beforeEach(() => {
  sessionStorage.clear();
  fixture.enqueue.mockReset();
  fixture.inserted = [];
  fixture.stored = null;
  fixture.toasts = [];
  fixture.quotaAllowed = true;
  fixture.quotaCalls = 0;
});

describe("CreatePost refusal of the quota", () => {
  it("names the limit the owner reached instead of a request that could not be confirmed", async () => {
    fixture.enqueue.mockResolvedValue({
      accepted: false,
      reason: "quota_exceeded",
      quota: QUOTA,
      refusal: { code: "POST_QUOTA_DAILY_EXCEEDED", message: null, quota: QUOTA },
    });
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });
    await submit(user, "A post for today");

    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/Daily limit reached/i));
    // The owner is not sent to History for a post that will never publish.
    expect(fixture.toasts.join(" ")).not.toMatch(/Could not confirm/i);
  });

  it("names the TikTok cap of one account", async () => {
    const cap = {
      allowed: false,
      scope: "tiktok_daily",
      account_handle: "mybrand",
      limit: 10,
      used: 10,
      day: "2026-12-04",
      tiktok: [],
    };
    fixture.enqueue.mockResolvedValue({
      accepted: false,
      reason: "quota_exceeded",
      quota: cap,
      refusal: { code: "TIKTOK_DAILY_CAP_EXCEEDED", message: null, quota: cap },
    });
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });
    await submit(user, "A post for today");

    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/TikTok daily limit reached/i));
    expect(fixture.toasts.join(" ")).toMatch(/mybrand/);
  });

  it("keeps the sentence of an unconfirmed publish for a fault whose outcome is unknown", async () => {
    fixture.enqueue.mockResolvedValue({ accepted: false, reason: "error" });
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });
    await submit(user, "A post for today");

    // A lost acknowledgement is not a refusal: the post may still publish, so
    // the owner is told to look at History.
    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/Could not confirm/i));
  });
});
