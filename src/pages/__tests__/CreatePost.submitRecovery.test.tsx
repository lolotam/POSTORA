/**
 * Lost-acknowledgement recovery through the real CreatePost entrypoint.
 *
 * The fake backend commits the insert and then loses the response; the client
 * sees a 23505 on its retry and must read back its OWN row by the stable id,
 * verify owner and immutable intent, and enqueue exactly once. A changed draft
 * must be refused instead of silently reusing the original submission.
 */
import { Suspense, useEffect, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ProcessingJobsProvider } from "@/contexts/ProcessingJobsContext";
import { canonicalIntentJson, fingerprintYoutubeSettings } from "@/features/publishing/domain/submissionFingerprint";
import CreatePost from "../CreatePost";

type PostRow = Record<string, unknown>;
type PostFilter = { column: string; operator: "eq" | "is"; value: string | null };

const fixture = vi.hoisted(() => ({
  enqueue: vi.fn(),
  invoke: vi.fn(),
  inserted: [] as PostRow[],
  updated: [] as PostFilter[][],
  stored: null as PostRow | null,
  media: [] as PostRow[],
  postReadError: null as { message: string } | null,
  beforePostUpdate: null as (() => void) | null,
  afterPostUpdate: null as ((written: PostRow, compete: (patch: PostRow) => PostRow | null) => void) | null,
  toasts: [] as string[],
  quotaAllowed: true,
  quotaCalls: 0,
  captureInsert: null as null | ((payload: Record<string, unknown>) => void),
  forceDuplicate: false,
  acknowledgeInsert: false,
  location: { pathname: "", search: "" },
  structuredWarn: vi.fn(),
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
vi.mock("@/hooks/use-toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-toast")>();
  const toast: typeof actual.toast = (input) => {
    fixture.toasts.push(`${input.title ?? ""} ${input.description ?? ""}`);
    return actual.toast(input);
  };
  return { ...actual, toast, useToast: () => ({ ...actual.useToast(), toast }) };
});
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
// The structured log sink is a factory mock, so @sentry/react never loads in
// tests and no real telemetry can leave. The real helper still runs against it.
vi.mock("@/lib/sentry", () => ({
  Sentry: { logger: { warn: (...args: unknown[]) => fixture.structuredWarn(...args) } },
}));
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
        const query = (payload: PostRow | null, returning: boolean, filters: PostFilter[] = []) => {
          const matchingRow = () => {
            const row = fixture.stored;
            return row && filters.every(({ column, operator, value }) =>
              operator === "is" ? row[column] === null : value !== null && row[column] === value,
            ) ? row : null;
          };
          const update = (patch: PostRow) => {
            const row = matchingRow();
            if (!row) return null;
            fixture.stored = { ...row, ...patch };
            if (typeof patch.publish_requested_at === "string" && patch.publish_requested_at !== row.publish_requested_at) {
              fixture.stored.publish_requested_at = "2026-11-22T10:01:00.000Z";
            }
            return structuredClone(fixture.stored);
          };
          const run = async (cardinality: "many" | "maybe" | "one") => {
            if (payload) {
              fixture.updated.push(filters);
              fixture.beforePostUpdate?.();
            } else if (fixture.postReadError) {
              return { data: null, error: fixture.postReadError };
            }
            const result = payload ? update(payload) : structuredClone(matchingRow());
            if (payload && result) fixture.afterPostUpdate?.(result, update);
            if (cardinality === "one" && !result) {
              return { data: null, error: { code: "PGRST116", message: "Expected one row, got zero" } };
            }
            return {
              data: !returning ? null : cardinality === "many" ? (result ? [result] : []) : result,
              error: null,
            };
          };
          return {
            eq: (column: string, value: string) => query(payload, returning, [...filters, { column, operator: "eq", value }]),
            is: (column: string, value: null) => query(payload, returning, [...filters, { column, operator: "is", value }]),
            select: () => query(payload, true, filters),
            maybeSingle: () => run("maybe"),
            single: () => run("one"),
            then: (resolve: (result: Awaited<ReturnType<typeof run>>) => unknown, reject: (error: unknown) => unknown) =>
              run("many").then(resolve, reject),
          };
        };
        return {
          // The pre-flight owner-scoped lookup and the duplicate-key readback
          // both use this chain; the owner filter is part of the query.
          select: () => query(null, true),
          update: (payload: PostRow) => query(payload, false),
          insert: (payload: Record<string, unknown>) => ({
            select: () => ({
              single: async () => {
                fixture.inserted.push(payload);
                if (fixture.captureInsert) fixture.captureInsert(payload);
                if (fixture.forceDuplicate) {
                  return { data: null, error: { code: "23505", message: "duplicate key" } };
                }
                // First attempt commits but its acknowledgement is lost.
                if (!fixture.stored) {
                  // The database trigger pins an immediate post's acceptance
                  // stamp at insert; the browser payload never carries it.
                  fixture.stored = {
                    ...payload,
                    publish_requested_at: "2026-11-22T10:00:00.000Z",
                  };
                  if (fixture.acknowledgeInsert) return { data: fixture.stored, error: null };
                  return { data: null, error: { message: "network lost" } };
                }
                // The reload retries the same deliberate submission and the
                // database correctly reports the existing primary key.
                return { data: null, error: { code: "23505", message: "duplicate key" } };
              },
            }),
          }),
        };
      }
      return {
        select: () => ({
          in: async (column: string, values: string[]) => ({
            data: table === "media_files" ? fixture.media.filter((row) => values.includes(String(row[column]))) : [],
            error: null,
          }),
        }),
      };
    },
    storage: { from: () => ({ getPublicUrl: (path: string) => ({ data: { publicUrl: path } }) }) },
    functions: { invoke: fixture.invoke },
  },
}));

Object.defineProperty(window, "navigator", {
  configurable: true,
  writable: true,
  value: { ...window.navigator, clipboard: { writeText: vi.fn(), readText: vi.fn() } },
});

const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { post: {}, postmedia: {} } }, defaultNS: "post" });

/** Records where the router is, so a move of the composer can be seen. */
function LocationProbe() {
  const location = useLocation();
  useEffect(() => {
    fixture.location = { pathname: location.pathname, search: location.search };
  }, [location.pathname, location.search]);
  return null;
}

function wrapper() {
  return ({ children }: { children: ReactNode }) => (
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>
        <ProcessingJobsProvider>
          <MemoryRouter initialEntries={["/post"]}>
            <LocationProbe />
            <Suspense fallback={null}>{children}</Suspense>
          </MemoryRouter>
        </ProcessingJobsProvider>
      </TooltipProvider>
    </I18nextProvider>
  );
}

async function submit(user: ReturnType<typeof userEvent.setup>, caption: string) {
  await user.type(screen.getByLabelText("Caption"), caption);  await user.click(screen.getByRole("button", { name: "Choose account" }));  await user.click(screen.getByRole("button", { name: "Post Now" }));
}

beforeEach(() => {
  sessionStorage.clear();
  fixture.enqueue.mockReset().mockResolvedValue({ accepted: true });
  fixture.invoke.mockReset().mockResolvedValue({ data: null, error: null });
  fixture.inserted = [];
  fixture.updated = [];
  fixture.stored = null;
  fixture.media = [];
  fixture.postReadError = null;
  fixture.beforePostUpdate = null;
  fixture.afterPostUpdate = null;
  fixture.toasts = [];
  fixture.quotaAllowed = true;
  fixture.quotaCalls = 0;
  fixture.captureInsert = null;
  fixture.forceDuplicate = false;
  fixture.acknowledgeInsert = false;
  fixture.location = { pathname: "/post", search: "" };
  fixture.structuredWarn.mockReset();
});

describe("CreatePost lost acknowledgement recovery", () => {
  it("recovers the committed post and enqueues exactly once after a lost ACK and reload", async () => {
    const user = userEvent.setup();
    const first = render(<CreatePost />, { wrapper: wrapper() });
    await submit(user, "Original intent");
    await waitFor(() => expect(fixture.inserted).toHaveLength(1));
    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/network lost|failed/i));
    const id = fixture.inserted[0].id;
    // Reload: the composer draft is cleared but the stable submit id survives.
    first.unmount();
    sessionStorage.removeItem("postora_post_draft");

    const second = render(<CreatePost />, { wrapper: wrapper() });
    await submit(user, "Original intent");
    // The server stamp written with the first insert is the acceptance. On
    // reload the row is recovered and NOT enqueued again: the worker owns it.
    expect(fixture.enqueue).not.toHaveBeenCalled();
    // The retry is an INSERT attempt against the same primary key; exactly one
    // post row exists and every attempt carried the same stable identity.
    expect(fixture.inserted.every((payload) => payload.id === id)).toBe(true);
    expect(fixture.stored?.id).toBe(id);
    expect(fixture.stored?.publish_requested_at).toBeTruthy();
    second.unmount();
  });

  it("recovers a completed post with quota consumed and no second enqueue", async () => {
    const user = userEvent.setup();
    const first = render(<CreatePost />, { wrapper: wrapper() });
    await submit(user, "Original intent");
    await waitFor(() => expect(fixture.inserted).toHaveLength(1));
    first.unmount();
    sessionStorage.removeItem("postora_post_draft");

    // The first attempt consumed the quota and its upload already completed.
    fixture.quotaAllowed = false;
    fixture.stored = { ...fixture.stored!, status: "completed" };
    const second = render(<CreatePost />, { wrapper: wrapper() });
    await submit(user, "Original intent");
    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/Already submitted/i));
    // The browser asks for no quota verdict and enqueues nothing: a completed
    // post is not new-intent work, and the quota of it is the server's.
    expect(fixture.quotaCalls).toBe(0);
    expect(fixture.enqueue).not.toHaveBeenCalled();
    second.unmount();
  });

  it("a duplicate-key readback feeds the same acceptance state as the preflight lookup", async () => {
    // A foreign row already owns the generated id. The insert returns 23505,
    // the readback recovers OUR matching row, and the accepted stamp must stop
    // a second enqueue. Before the shared recovery path, recoveredPost stayed
    // null here and a duplicate HTTP enqueue was still sent.
    // The row appears only when the insert commits; its metadata carries the
    // exact fingerprint the real submit computes so the readback accepts it.
    fixture.forceDuplicate = true;
    fixture.captureInsert = (payload) => {
      fixture.stored = {
        id: String(payload.id),
        user_id: "owner",
        status: "pending",
        publish_requested_at: "2026-11-22T10:00:00.000Z",
        metadata: payload.metadata,
      };
    };
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });
    await submit(user, "Exact same intent");
    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/network lost|already submitted/i));
    expect(fixture.enqueue).not.toHaveBeenCalled();
  });

  it("does not enqueue again when the server stamp exists but the worker has not started", async () => {
    const user = userEvent.setup();
    const first = render(<CreatePost />, { wrapper: wrapper() });
    await submit(user, "Original intent");
    await waitFor(() => expect(fixture.inserted).toHaveLength(1));
    first.unmount();
    sessionStorage.removeItem("postora_post_draft");

    // The row was accepted at insert; the enqueue acknowledgement was lost and
    // the worker has not claimed it yet. The server stamp alone must fence a
    // second enqueue.
    fixture.stored = { ...fixture.stored!, status: "pending" };
    const second = render(<CreatePost />, { wrapper: wrapper() });
    await submit(user, "Original intent");
    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/Already submitted/i));
    expect(fixture.enqueue).not.toHaveBeenCalled();
    // The browser asks for no quota verdict: the stamp of the server is the
    // acceptance, and the quota of the day is the server's business.
    expect(fixture.quotaCalls).toBe(0);
    second.unmount();
  });

  it("preserves a newer submission when an earlier acknowledgement arrives", async () => {
    fixture.acknowledgeInsert = true;
    let acknowledge: () => void = () => { throw new Error("No publish request to acknowledge"); };
    fixture.enqueue.mockImplementationOnce(() => new Promise((resolve) => {
      acknowledge = () => { resolve({ accepted: true }); };
    }));

    const first = render(<CreatePost />, { wrapper: wrapper() });
    await submit(userEvent.setup(), "Original intent");
    await waitFor(() => expect(fixture.enqueue).toHaveBeenCalledTimes(1));
    first.unmount();

    const submitKey = "youtube-stage3-submit:owner:new";
    const intentKey = "youtube-stage3-intent:owner:new";
    const newSubmitId = crypto.randomUUID();
    const newIntent = JSON.stringify({ fingerprint: "replacement intent" });
    sessionStorage.setItem(submitKey, newSubmitId);
    sessionStorage.setItem(intentKey, newIntent);

    acknowledge();
    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/Submitted, publishing/i));
    expect(sessionStorage.getItem(submitKey)).toBe(newSubmitId);
    expect(sessionStorage.getItem(intentKey)).toBe(newIntent);
  });

  it("refuses to reuse the submission when the reloaded draft intent changed", async () => {
    const user = userEvent.setup();
    const first = render(<CreatePost />, { wrapper: wrapper() });
    await submit(user, "Original intent");
    await waitFor(() => expect(fixture.inserted).toHaveLength(1));
    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/network lost|failed/i));
    first.unmount();
    sessionStorage.removeItem("postora_post_draft");

    const second = render(<CreatePost />, { wrapper: wrapper() });
    await submit(user, "A different intent");
    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/failed|conflict|Post error/i));
    expect(fixture.enqueue).not.toHaveBeenCalled();
    second.unmount();
  });
});

describe("CreatePost refusal of the quota keeps the draft", () => {
  it("opens the persisted row in edit mode instead of the unconfirmed screen", async () => {
    // A refusal of the quota is a DECISION: the post will never publish on its
    // own. The owner is put on the row that was written, so the next submit
    // updates it and can move it to a day that still has capacity.
    const QUOTA = {
      allowed: false,
      scope: "daily",
      plan_name: "Pro",
      daily: { limit: 30, used: 30, day: "2026-12-09" },
      monthly: { limit: 900, used: 412, month: "2026-12" },
      tiktok: [],
    };
    fixture.enqueue.mockResolvedValue({
      accepted: false,
      reason: "quota_exceeded",
      quota: QUOTA,
      refusal: { code: "POST_QUOTA_DAILY_EXCEEDED", message: null, quota: QUOTA },
    });
    // The insert is acknowledged, so the submit reaches the publish request
    // and the refusal of the server is what the composer has to answer.
    fixture.acknowledgeInsert = true;
    const user = userEvent.setup();
    render(<><Toaster /><CreatePost /></>, { wrapper: wrapper() });
    await submit(user, "A post for today ");

    // The owner reads the limit they reached.
    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/Daily limit reached/i));

    // The composer moves onto the row it wrote, in edit mode.
    await waitFor(() => expect(fixture.inserted).toHaveLength(1));
    const postId = String(fixture.inserted[0].id);
    await waitFor(() => expect(fixture.location.search).toBe(`?edit=${postId}`));
    expect(fixture.location.pathname).toBe("/post");

    // The local draft keeps the trailing space; only the persisted caption is trimmed.
    await waitFor(() => expect(screen.getByLabelText("Caption")).toHaveValue("A post for today"));
    expect(fixture.stored).toMatchObject({ id: postId, caption: "A post for today" });
    expect(fixture.inserted).toHaveLength(1);
    expect(fixture.updated).toHaveLength(0);
    expect(fixture.enqueue).toHaveBeenCalledExactlyOnceWith({ postId, mode: "publish_now" });

    // The draft is NOT cleared: the caption of the owner is still there.
    expect(sessionStorage.getItem("postora_post_draft")).toBeTruthy();

    // The owner is NOT sent to the "could not be confirmed" screen, and NOT
    // sent to History for a post that will never publish.
    expect(fixture.toasts.join(" ")).not.toMatch(/Could not confirm/i);
    expect(screen.queryByText(/could not be confirmed/i)).toBeNull();
    expect(screen.queryByText("Post saved")).toBeNull();
    expect(screen.getByText(/Daily limit reached/i, { selector: '[role="status"][data-state="open"] *' })).toBeVisible();
  });
});

describe("CreatePost recovery of a submission an older client accepted", () => {
  // The state an older browser left behind: it accepted a credited master and
  // a PLAIN Instagram override (allowed before the strict per-caption credit
  // policy), the insert committed with the server stamp, and the response was
  // lost. The draft, the stable submit id and the immutable intent snapshot
  // survive the reload.
  const MASTER = "Master copy\n\n📷 Photo by Ada on Unsplash";
  const IG_PLAIN = "IG copy";
  const IG_CREDITED = `${IG_PLAIN}\n\n📷 Photo by Ada on Unsplash`;
  const SUBMIT_KEY = "youtube-stage3-submit:owner:new";
  const INTENT_KEY = "youtube-stage3-intent:owner:new";
  const TRANSPORT_MARKERS = ["submit_id", "submit_fingerprint", "schedule_timezone"];

  const legacyDraft = () => JSON.stringify({
    draftVersion: "old",
    caption: MASTER,
    selectedAccountIds: ["account"],
    scheduledAt: null,
    scheduleEnabled: false,
    scheduleTimezone: "",
    uploadMethod: "local",
    fileMetadata: [{
      id: "u1",
      previewUrl: "https://images.unsplash.com/photo-738",
      fileType: "image",
      storagePath: "u1",
      uploaded: true,
      mediaSource: "unsplash",
      photographerName: "Ada",
    }],
    savedAt: Date.now(),
  });

  /**
   * Commits a real submission through the page (the only way to obtain the
   * exact persisted intent shape and its fingerprint), then rewrites the
   * persisted copy the way an older client left it: the Instagram override
   * carries no credit. The fingerprint over that legacy intent is computed
   * with the same domain helpers the composer compares with.
   */
  async function seedLegacyAcceptedSubmission() {
    sessionStorage.setItem("postora_post_draft", legacyDraft());
    const user = userEvent.setup();
    const first = render(<CreatePost />, { wrapper: wrapper() });
    await user.click(screen.getByTestId("composer-caption-tab-instagram"));
    await user.type(screen.getByLabelText("Caption"), IG_CREDITED);
    await user.click(screen.getByRole("button", { name: "Post Now" }));
    await waitFor(() => expect(fixture.inserted).toHaveLength(1));
    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/network lost|failed/i));
    first.unmount();

    const submitId = String(fixture.inserted[0].id);
    const legacyMetadata = JSON.parse(JSON.stringify(fixture.inserted[0].metadata)) as Record<string, unknown>;
    const legacyIntent = JSON.parse(JSON.stringify(fixture.inserted[0].metadata)) as Record<string, unknown>;
    // The older client accepted the override without a credit; the new client
    // would have appended one. Rewrite BOTH the row's intent and the snapshot
    // so the reload faces the persisted text the original submission carried.
    legacyMetadata.platform_captions = { instagram: IG_PLAIN };
    legacyIntent.platform_captions = { instagram: IG_PLAIN };
    for (const marker of TRANSPORT_MARKERS) delete legacyIntent[marker];
    const legacyFingerprint = canonicalIntentJson({
      platforms: ["instagram"],
      accountIds: ["account"],
      localMediaIds: ["u1"],
      intake: { uploadMethod: "local", urlMediaType: "images", imageUrls: "", videoUrl: "" },
      caption: MASTER.trim(),
      scheduledAt: null,
      // The blank draft zone hydrates from the profile, exactly as both the
      // original submit and the reload resolve it.
      scheduleTimezone: "UTC",
      youtube: fingerprintYoutubeSettings(legacyIntent),
    });

    sessionStorage.setItem(SUBMIT_KEY, submitId);
    sessionStorage.setItem(INTENT_KEY, JSON.stringify({
      fingerprint: legacyFingerprint,
      youtubeSettings: legacyIntent,
      scheduleRequested: false,
      intake: { uploadMethod: "local", urlMediaType: "images", imageUrls: "", videoUrl: "" },
    }));
    sessionStorage.setItem("postora_post_draft", legacyDraft());
    fixture.stored = {
      ...fixture.inserted[0],
      id: submitId,
      user_id: "owner",
      status: "pending",
      publish_requested_at: "2026-11-22T10:00:00.000Z",
      metadata: {
        ...legacyMetadata,
        submit_id: submitId,
        submit_fingerprint: legacyFingerprint,
        schedule_timezone: null,
      },
    };
    fixture.media = [{
      id: "u1",
      user_id: "owner",
      file_path: "owner/unsplash.jpg",
      file_type: "image",
      storage_bucket: "media",
    }];
    fixture.toasts = [];
    fixture.enqueue.mockClear();
    fixture.invoke.mockClear();
    fixture.inserted = [];
    return { submitId };
  }

  /** Lets any automatic rewrite a pre-fix client performs run to completion. */
  const settleReload = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 250)); });

  it("returns the accepted receipt without rewriting the restored plain override", async () => {
    const { submitId } = await seedLegacyAcceptedSubmission();

    const second = render(<CreatePost />, { wrapper: wrapper() });
    await settleReload();

    // The restored text is the accepted intent, exactly as persisted: the
    // current credit policy never appended to it.
    const user = userEvent.setup();
    await user.click(screen.getByTestId("composer-caption-tab-instagram"));
    expect(screen.getByLabelText("Caption")).toHaveValue(IG_PLAIN);

    // The receipt stays reachable although the restored text fails the
    // current credit rules: the button is not blocked before the comparison.
    const postNow = screen.getByRole("button", { name: "Post Now" });
    expect(postNow).not.toBeDisabled();
    await user.click(postNow);

    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/Already submitted/i));
    // Exactly the original insert: no second row, no second enqueue, and the
    // recovered row is the one the first browser committed.
    expect(fixture.inserted).toHaveLength(0);
    expect(fixture.enqueue).not.toHaveBeenCalled();
    // An accepted receipt is not a refusal: nothing is recorded.
    expect(fixture.structuredWarn).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Repair this post" })).not.toBeInTheDocument();
    expect(fixture.stored?.id).toBe(submitId);
    expect(fixture.stored?.publish_requested_at).toBeTruthy();
    second.unmount();
  });

  it("refuses a changed intent with the invalid credit instead of reusing the row", async () => {
    await seedLegacyAcceptedSubmission();

    const second = render(<CreatePost />, { wrapper: wrapper() });
    await settleReload();
    const user = userEvent.setup();
    await user.click(screen.getByTestId("composer-caption-tab-instagram"));
    await user.type(screen.getByLabelText("Caption"), " changed");
    await user.click(screen.getByRole("button", { name: "Post Now" }));

    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/Submission changed/i));
    expect(screen.queryByRole("button", { name: "Repair this post" })).not.toBeInTheDocument();
    expect(fixture.inserted).toHaveLength(0);
    expect(fixture.enqueue).not.toHaveBeenCalled();
    // The conflict refusal happens before any recovered row is accepted; the
    // changed intent is the owner's decision, not a diagnostic event.
    expect(fixture.structuredWarn).not.toHaveBeenCalled();
    second.unmount();
  });

  it("inserts nothing when only the storage keys survive without a server row", async () => {
    const { submitId } = await seedLegacyAcceptedSubmission();
    // A storage key pair alone never proves acceptance: with no row behind
    // it, the retry is a NEW submission and must pass fresh validation —
    // which the restored uncredited text cannot.
    fixture.stored = null;

    const second = render(<CreatePost />, { wrapper: wrapper() });
    await settleReload();
    const postNow = screen.getByRole("button", { name: "Post Now" });
    expect(postNow).not.toBeDisabled();
    await userEvent.setup().click(postNow);

    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/Attribution required/i));    expect(fixture.inserted).toHaveLength(0);
    expect(fixture.enqueue).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(SUBMIT_KEY)).toBe(submitId);
    // With no row behind the storage keys there is nothing recovered and
    // nothing refused: fresh validation answers alone.
    expect(fixture.structuredWarn).not.toHaveBeenCalled();
    second.unmount();
  });

  it("records one structured warning when the unstamped recovery is refused for attribution", async () => {
    const { submitId } = await seedLegacyAcceptedSubmission();
    // The row the older client committed was never stamped: recovery sees a
    // pending, UNACCEPTED submission and must refuse instead of enqueueing.
    fixture.stored = { ...fixture.stored!, publish_requested_at: null };

    const second = render(<CreatePost />, { wrapper: wrapper() });
    await settleReload();
    const user = userEvent.setup();
    await user.click(screen.getByTestId("composer-caption-tab-instagram"));
    const postNow = screen.getByRole("button", { name: "Post Now" });
    expect(postNow).not.toBeDisabled();
    await user.click(postNow);

    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/Attribution required/i));
    expect(fixture.enqueue).not.toHaveBeenCalled();
    expect(fixture.inserted).toHaveLength(0);
    // Exactly one structured record, and ONLY the fixed event, the fixed
    // reason and the server-verified row id: no caption, photographer, URL,
    // fingerprint, account detail or raw error may join it.
    await waitFor(() => expect(fixture.structuredWarn).toHaveBeenCalledTimes(1));
    expect(fixture.structuredWarn).toHaveBeenCalledWith(
      "composer.recovered_submission_refused",
      { reason: "attribution_required", post_id: submitId },
    );
    const [, attributes] = fixture.structuredWarn.mock.calls[0] as [string, Record<string, unknown>];
    expect(Object.keys(attributes).sort()).toEqual(["post_id", "reason"]);
    second.unmount();
  });

  it("keeps the same refusal when the structured log sink throws", async () => {
    const { submitId } = await seedLegacyAcceptedSubmission();
    const originalIntent = sessionStorage.getItem(INTENT_KEY);
    expect(originalIntent).not.toBeNull();
    fixture.stored = { ...fixture.stored!, publish_requested_at: null };
    fixture.structuredWarn.mockImplementation(() => {
      throw new Error("log sink unavailable");
    });

    const second = render(<CreatePost />, { wrapper: wrapper() });
    await settleReload();
    const user = userEvent.setup();
    await user.click(screen.getByTestId("composer-caption-tab-instagram"));
    await user.click(screen.getByRole("button", { name: "Post Now" }));

    // The broken sink must not turn the refusal into a crash, a "Post failed"
    // toast or a publish: the same toast fires and the row stays untouched.
    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/Attribution required/i));
    expect(fixture.toasts.join(" ")).not.toMatch(/Post failed/i);
    expect(fixture.structuredWarn).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(SUBMIT_KEY)).toBe(submitId);
    expect(sessionStorage.getItem(INTENT_KEY)).toBe(originalIntent);
    expect(fixture.enqueue).not.toHaveBeenCalled();
    expect(fixture.inserted).toHaveLength(0);
    expect(fixture.updated).toHaveLength(0);
    expect(fixture.stored?.id).toBe(submitId);
    second.unmount();
  });

  async function openUnstampedRepair() {
    const { submitId } = await seedLegacyAcceptedSubmission();
    const originalIntent = sessionStorage.getItem(INTENT_KEY);
    expect(originalIntent).not.toBeNull();
    fixture.stored = { ...fixture.stored!, publish_requested_at: null };
    const originalRow = fixture.stored;
    const user = userEvent.setup();
    render(<CreatePost />, { wrapper: wrapper() });
    await user.click(screen.getByTestId("composer-caption-tab-instagram"));
    await user.click(screen.getByRole("button", { name: "Post Now" }));
    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/Attribution required/i));

    const repair = await screen.findByRole("button", { name: "Repair this post" });
    expect(sessionStorage.getItem(SUBMIT_KEY)).toBe(submitId);
    expect(sessionStorage.getItem(INTENT_KEY)).toBe(originalIntent);
    expect(fixture.structuredWarn).toHaveBeenCalledTimes(1);
    expect(fixture.stored).toEqual(originalRow);
    expect(fixture.updated).toHaveLength(0);
    expect(fixture.inserted).toHaveLength(0);
    expect(fixture.enqueue).not.toHaveBeenCalled();

    await user.click(repair);
    await user.click(await screen.findByTestId("composer-caption-tab-instagram"));
    expect(screen.getByLabelText("Caption")).toHaveValue(IG_PLAIN);
    expect(fixture.updated).toHaveLength(0);
    expect(fixture.inserted).toHaveLength(0);
    expect(fixture.enqueue).not.toHaveBeenCalled();
    return { user, submitId, originalRow };
  }

  function expectRepairRefusal(submitId: string, reason: "repair_conflict" | "repair_read_failed") {
    expect(fixture.structuredWarn.mock.calls).toEqual([
      ["composer.recovered_submission_refused", { reason: "attribution_required", post_id: submitId }],
      ["composer.recovered_submission_refused", { reason, post_id: submitId }],
    ]);
    expect(fixture.structuredWarn.mock.results[1]?.value).toBe(0);
  }

  it("repairs and accepts the same saved post atomically before a competing repair can overwrite it", async () => {
    const { user, submitId, originalRow } = await openUnstampedRepair();
    await user.click(screen.getByRole("button", { name: "Post Now" }));
    expect(fixture.updated).toHaveLength(0);
    expect(fixture.inserted).toHaveLength(0);
    expect(fixture.enqueue).not.toHaveBeenCalled();

    let stampAtRepairCommit: unknown;
    let competingWriteMatched: boolean | undefined;
    fixture.afterPostUpdate = (written, compete) => {
      stampAtRepairCommit = written.publish_requested_at;
      // Both tabs read the old intent. The stale tab writes before the first tab gets its UPDATE response.
      competingWriteMatched = compete({
        caption: `Competing repair: ${MASTER}`,
        publish_requested_at: "2026-11-22T10:02:00.000Z",
      }) !== null;
    };
    expect(originalRow.publish_requested_at).toBeNull();
    let rowAtEnqueue: PostRow | null = null;
    fixture.enqueue.mockImplementationOnce(async () => {
      rowAtEnqueue = fixture.stored;
      return { accepted: true };
    });
    await user.clear(screen.getByLabelText("Caption"));
    await user.type(screen.getByLabelText("Caption"), IG_CREDITED);
    expect(fixture.enqueue).not.toHaveBeenCalled();
    expect(fixture.updated).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Post Now" }));

    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/Submitted, publishing/i));
    expect(fixture.updated).toHaveLength(1);
    expect(fixture.inserted).toHaveLength(0);
    expect(fixture.invoke).not.toHaveBeenCalledWith("cloudinary-upload", expect.anything());
    expect(fixture.enqueue).toHaveBeenCalledExactlyOnceWith({ postId: submitId, mode: "publish_now" });
    expect.soft(stampAtRepairCommit).toBe("2026-11-22T10:01:00.000Z");
    expect.soft(competingWriteMatched).toBe(false);
    expect(rowAtEnqueue).toMatchObject({
      id: submitId,
      caption: MASTER,
      media_file_ids: ["u1"],
      metadata: { platform_captions: { instagram: IG_CREDITED } },
      publish_requested_at: stampAtRepairCommit,
    });
  });

  it("does not overwrite or enqueue when another tab accepts between the repair read and write", async () => {
    const { user, submitId, originalRow } = await openUnstampedRepair();
    await user.clear(screen.getByLabelText("Caption"));
    await user.type(screen.getByLabelText("Caption"), IG_CREDITED);
    const acceptedRow = { ...originalRow, publish_requested_at: "2026-11-22T10:01:00.000Z" };
    fixture.beforePostUpdate = () => {
      fixture.stored = acceptedRow;
      fixture.beforePostUpdate = null;
    };
    fixture.toasts = [];
    fixture.structuredWarn.mockImplementationOnce(() => fixture.toasts.length);
    await user.click(screen.getByRole("button", { name: "Post Now" }));

    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/History/i));
    expect(fixture.updated).toHaveLength(1);
    expect(fixture.updated[0]).toEqual(expect.arrayContaining([
      { column: "id", operator: "eq", value: submitId },
      { column: "user_id", operator: "eq", value: "owner" },
      { column: "status", operator: "eq", value: "pending" },
      { column: "publish_requested_at", operator: "is", value: null },
    ]));
    expect(fixture.stored).toEqual(acceptedRow);
    expect(fixture.enqueue).not.toHaveBeenCalled();
    expect(fixture.inserted).toHaveLength(0);
    expectRepairRefusal(submitId, "repair_conflict");
  });

  it.each(["unreadable", "foreign"])("directs to History without writing when the repair row becomes %s", async (state) => {
    const { user, submitId, originalRow } = await openUnstampedRepair();
    await user.clear(screen.getByLabelText("Caption"));
    await user.type(screen.getByLabelText("Caption"), IG_CREDITED);
    const expectedRow = state === "foreign" ? { ...originalRow, user_id: "another-owner" } : originalRow;
    fixture.stored = expectedRow;
    if (state === "unreadable") fixture.postReadError = { message: "read failed" };
    fixture.toasts = [];
    fixture.structuredWarn.mockImplementationOnce(() => fixture.toasts.length);
    await user.click(screen.getByRole("button", { name: "Post Now" }));

    await waitFor(() => expect(fixture.toasts.join(" ")).toMatch(/History/i));
    expect(fixture.updated).toHaveLength(0);
    expect(fixture.inserted).toHaveLength(0);
    expect(fixture.enqueue).not.toHaveBeenCalled();
    expect(fixture.stored).toEqual(expectedRow);
    expectRepairRefusal(submitId, state === "unreadable" ? "repair_read_failed" : "repair_conflict");
  });
});
