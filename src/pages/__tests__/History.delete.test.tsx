import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformPost, Post } from "@/hooks/usePosts";
import History from "@/pages/History";

const boundary = vi.hoisted(() => ({
  user: { id: "owner-a" },
  from: vi.fn(),
  invoke: vi.fn(),
  storage: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: boundary.from,
    functions: { invoke: boundary.invoke },
    storage: { from: boundary.storage },
    auth: { getUser: async () => ({ data: { user: boundary.user }, error: null }) },
  },
}));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: boundary.user }) }));
vi.mock("@/contexts/PublishingContext", () => ({ usePublishing: () => ({ publishingPosts: [] }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: boundary.toast }) }));
vi.mock("@/hooks/useFeatureFlags", () => ({ useFeatureFlags: () => ({ flags: {} }) }));
vi.mock("@/components/history/PublishingStatusIndicator", () => ({ PublishingStatusIndicator: () => null }));

const LOCAL = "Delete from History only";
const REMOTE = "Delete from Threads";
const OWNER = "owner-a";
const ACCOUNT = "threads-account";
const RATE_LIMITED = { data: { ok: false, reason: "rate_limited" }, error: null };
const i18n = createInstance();
type User = typeof userEvent;
type Filter = { column: string; op: string; value: unknown };
type Deletion = { table: string; filters: Filter[]; returning: string | undefined; returnedIds: string[] };
type ThreadTarget = {
  post_id: string;
  platform_post_row_id: string;
  thread_id: string;
  social_account_id: string;
};

function post(id: string, override: Partial<Post> = {}): Post {
  return {
    id,
    user_id: OWNER,
    caption: `Fixture ${id}`,
    platforms: ["threads"],
    media_file_ids: [`media-${id}`],
    status: "completed",
    scheduled_at: null,
    posted_at: null,
    created_at: "2026-12-01T10:00:00Z",
    ...override,
  };
}

function platformResult(postId: string, id = `row-${postId}`, override: Partial<PlatformPost> = {}): PlatformPost {
  return {
    id,
    post_id: postId,
    platform: "threads",
    social_account_id: ACCOUNT,
    platform_post_id: `thread-${postId}`,
    platform_post_url: null,
    status: "success",
    error_message: null,
    posted_at: null,
    ...override,
  };
}

function successfulDelete(threadId: string) {
  return { data: { ok: true, deleted: true, thread_id: threadId }, error: null };
}

function expectedTarget(postId: string, rowId = `row-${postId}`): ThreadTarget {
  return { post_id: postId, platform_post_row_id: rowId, thread_id: `thread-${postId}`, social_account_id: ACCOUNT };
}

function expectThreadsCall(index: number, target: ThreadTarget) {
  expect(boundary.invoke).toHaveBeenNthCalledWith(index, "threads-delete-post", expect.objectContaining({
    body: { history_target: target },
  }));
}

function activeModal() {
  return [...screen.queryAllByRole("dialog"), ...screen.queryAllByRole("alertdialog")].at(-1);
}

function modal() {
  const element = activeModal();
  expect(element).toBeDefined();
  return within(element!);
}

async function openRowAction(user: User, id: string, action: "delete" | "view-details") {
  const checkbox = await screen.findByRole("checkbox", { name: `Select post ${id}` });
  const row = checkbox.closest("tr");
  expect(row).not.toBeNull();
  await user.click(within(row!).getByTestId("post-menu"));
  await user.click(await screen.findByTestId(`post-menu-${action}`));
  await waitFor(() => expect(activeModal()).toBeDefined());
}

async function openBulk(user: User, ids: string[]) {
  for (const id of ids) await user.click(await screen.findByRole("checkbox", { name: `Select post ${id}` }));
  await user.click(screen.getByTestId("bulk-delete-btn"));
}

async function openThreadsConfirmation(user: User) {
  await user.click(modal().getByRole("button", { name: REMOTE }));
  expect(boundary.invoke).not.toHaveBeenCalled();
  return waitFor(() => {
    expect(modal().getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(activeModal()).toHaveTextContent(/Threads/i);
    expect(modal().queryByRole("button", { name: LOCAL })).not.toBeInTheDocument();
    return modal().getByRole("button", { name: /^(?:Delete from Threads|Confirm(?: Threads deletion)?|Delete)$/i });
  });
}

function matches(row: Record<string, unknown>, { column, op, value }: Filter) {
  switch (op) {
    case "eq": return row[column] === value;
    case "neq": return row[column] !== value;
    case "in": return Array.isArray(value) && value.includes(row[column]);
    case "not.eq": return row[column] !== value;
    default: throw new Error(`Unsupported fixture filter: ${op}`);
  }
}

function renderHistory() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = () => (
    <I18nextProvider i18n={i18n}>
      <MemoryRouter>
        <QueryClientProvider client={client}><History /></QueryClientProvider>
      </MemoryRouter>
    </I18nextProvider>
  );
  const view = render(page());
  return { ...view, rerenderPage: () => view.rerender(page()) };
}

function tick(ms: number) {
  return act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

describe("History deletion boundaries", () => {
  let posts: Post[];
  let results: PlatformPost[];
  let deletions: Deletion[];

  beforeEach(async () => {
    vi.resetAllMocks();
    if (!i18n.isInitialized) await i18n.init({ lng: "en", fallbackLng: "en", resources: { en: {} } });
    boundary.user = { id: OWNER };
    boundary.invoke.mockResolvedValue(successfulDelete("thread-a"));
    vi.spyOn(window, "confirm").mockReturnValue(false);
    posts = [post("a"), post("b"), post("other-owner", { user_id: "owner-b" })];
    results = [platformResult("a"), platformResult("b")];
    deletions = [];

    boundary.from.mockImplementation((table: string) => {
      let deleting = false;
      let returning: string | undefined;
      let single = false;
      const filters: Filter[] = [];
      const add = (column: string, op: string, value: unknown) => {
        filters.push({ column, op, value });
        return query;
      };
      const query = {
        select: (columns: string) => { returning = columns; return query; },
        delete: () => { deleting = true; return query; },
        eq: (column: string, value: unknown) => add(column, "eq", value),
        neq: (column: string, value: unknown) => add(column, "neq", value),
        in: (column: string, value: unknown) => add(column, "in", value),
        not: (column: string, op: string, value: unknown) => add(column, `not.${op}`, value),
        filter: add,
        match: (values: Record<string, unknown>) => {
          for (const [column, value] of Object.entries(values)) add(column, "eq", value);
          return query;
        },
        order: () => query,
        limit: () => query,
        maybeSingle: () => { single = true; return query; },
        then: (resolve: (value: { data: unknown; error: null }) => unknown) => {
          const rows = table === "posts" ? posts : table === "platform_posts" ? results : [];
          const matched = rows.filter(row => filters.every(filter => matches({ ...row }, filter)));
          if (deleting) {
            const returnedIds = matched.map(row => row.id);
            deletions.push({ table, filters: [...filters], returning, returnedIds });
            if (table === "posts") posts = posts.filter(row => !returnedIds.includes(row.id));
            return Promise.resolve(resolve({ data: returning ? matched.map(({ id }) => ({ id })) : null, error: null }));
          }
          return Promise.resolve(resolve({ data: single ? matched[0] ?? null : matched, error: null }));
        },
      };
      return query;
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function expectLocalDelete(confirmed: string[], removed: string[]) {
    expect(deletions).toHaveLength(1);
    const [request] = deletions;
    expect(request.table).toBe("posts");
    expect(request.returning?.split(/\s*,\s*/)).toContain("id");
    expect(request.returnedIds.slice().sort()).toEqual(removed.slice().sort());
    const { filters } = request;
    expect(filters).toContainEqual({ column: "user_id", op: "eq", value: OWNER });
    const idScope = filters.find(filter => filter.column === "id");
    expect(idScope?.op).toMatch(/^(eq|in)$/);
    expect([idScope?.value].flat().sort()).toEqual(confirmed.slice().sort());
    expect(filters.some(filter => filter.column === "status" && !matches({ status: "processing" }, filter))).toBe(true);
    expect(boundary.storage).not.toHaveBeenCalled();
    expect(boundary.invoke).not.toHaveBeenCalled();
    expect(boundary.from).not.toHaveBeenCalledWith("media_files");
    expect(window.confirm).not.toHaveBeenCalled();
  }

  it("reopens on local-only after cancelling, including keyboard activation", async () => {
    const user = userEvent;
    renderHistory();
    await openRowAction(user, "a", "delete");
    await user.click(modal().getByRole("button", { name: "Cancel" }));
    expect(deletions).toEqual([]);
    expect(boundary.invoke).not.toHaveBeenCalled();

    await openRowAction(user, "a", "delete");
    expect(modal().getByRole("button", { name: REMOTE })).not.toHaveFocus();
    modal().getByRole("button", { name: LOCAL }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(deletions).toHaveLength(1));
    expectLocalDelete(["a"], ["a"]);
    await waitFor(() => expect(screen.queryByRole("checkbox", { name: "Select post a" })).not.toBeInTheDocument());
    expect(screen.getByRole("checkbox", { name: "Select post b" })).toBeInTheDocument();
  });

  it("keeps the filtered-out selection without marking the visible post selected", async () => {
    const user = userEvent;
    renderHistory();
    await user.click(await screen.findByRole("checkbox", { name: "Select post a" }));
    await user.type(screen.getByPlaceholderText("Search posts..."), "Fixture b");
    await waitFor(() => expect(screen.queryByRole("checkbox", { name: "Select post a" })).not.toBeInTheDocument());

    expect.soft(screen.queryByRole("button", { name: "Select All (1)" })).toBeVisible();
    expect.soft(screen.getByRole("checkbox", { name: /^Select all$/ })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("checkbox", { name: "Select post b" })).not.toBeChecked();
    await user.click(screen.getByTestId("bulk-delete-btn"));
    expect.soft(modal().queryByText("Fixture a", { exact: true })).toBeVisible();
    expect.soft(modal().queryByText("a", { exact: true })).toBeVisible();
    expect(modal().queryByText("Fixture b", { exact: true })).not.toBeInTheDocument();
    expect(modal().queryByText("b", { exact: true })).not.toBeInTheDocument();
    await user.click(modal().getByRole("button", { name: "Cancel" }));

    expect(deletions).toEqual([]);
    expect(boundary.invoke).not.toHaveBeenCalled();
    expect(boundary.storage).not.toHaveBeenCalled();
  });

  it("preserves checked rows across History pages", async () => {
    const user = userEvent;
    posts.splice(1, 0, ...Array.from({ length: 9 }, (_, index) => post(`filler-${index}`)));
    renderHistory();
    await user.click(await screen.findByRole("checkbox", { name: "Select post a" }));
    await user.click(screen.getByLabelText("Go to next page"));
    expect(screen.queryByRole("checkbox", { name: "Select post a" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Select post b" }));
    await user.click(screen.getByLabelText("Go to previous page"));
    expect(screen.getByRole("checkbox", { name: "Select post a" })).toBeChecked();
    await user.click(screen.getByLabelText("Go to next page"));
    expect(screen.getByRole("checkbox", { name: "Select post b" })).toBeChecked();
  });

  it("bulk local deletion counts only returned IDs when a selected post starts processing", async () => {
    const user = userEvent;
    posts[0] = post("a", { status: "scheduled", scheduled_at: "2027-06-01T10:00:00Z" });
    renderHistory();
    await openBulk(user, ["a", "b"]);
    const submit = modal().getByRole("button", { name: LOCAL });
    posts[1] = { ...posts[1], status: "processing" };
    await user.click(submit);
    await waitFor(() => expect(deletions).toHaveLength(1));
    expectLocalDelete(["a", "b"], ["a"]);
    await waitFor(() => expect(screen.queryByRole("checkbox", { name: "Select post a" })).not.toBeInTheDocument());
    expect(screen.getByRole("checkbox", { name: "Select post b" })).toBeInTheDocument();
    const feedback = [screen.queryByRole("status")?.textContent, ...boundary.toast.mock.calls.map(([message]) =>
      `${message.title ?? ""} ${message.description ?? ""}`)].join(" ");
    expect(feedback).toMatch(/\b1\b/);
    expect(feedback).toMatch(/not (?:deleted|removed)|skipped|processing|missing|denied|unavailable/i);
  });

  it("does not submit a bulk selection confirmed under a different owner scope", async () => {
    const user = userEvent;
    const view = renderHistory();
    await openBulk(user, ["a", "b"]);
    expect(modal().getByRole("button", { name: LOCAL })).toBeEnabled();
    boundary.user = { id: "owner-b" };
    view.rerenderPage();
    const stale = activeModal() && modal().queryByRole("button", { name: LOCAL });
    if (stale) await user.click(stale);
    expect(deletions).toEqual([]);
    expect(boundary.invoke).not.toHaveBeenCalled();
  });

  it("details requires confirmation and sends only the exact Threads target without deleting History", async () => {
    const user = userEvent;
    renderHistory();
    await openRowAction(user, "a", "view-details");
    await openThreadsConfirmation(user);
    await user.click(modal().getByRole("button", { name: "Cancel" }));
    expect(deletions).toEqual([]);
    expect(boundary.invoke).not.toHaveBeenCalled();
    const confirm = await openThreadsConfirmation(user);
    await user.click(confirm);
    await waitFor(() => expect(boundary.invoke).toHaveBeenCalledTimes(1));
    expectThreadsCall(1, expectedTarget("a"));
    expect(deletions).toEqual([]);
    expect(boundary.storage).not.toHaveBeenCalled();
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it.each([
    { scenario: "an ambiguous reply", reply: { data: {}, error: null }, failed: 0, unconfirmed: 1 },
    { scenario: "a mismatched thread_id", reply: successfulDelete("thread-b"), failed: 0, unconfirmed: 1 },
    { scenario: "a permission refusal", reply: { data: { ok: false, reason: "missing_scope" }, error: null }, failed: 1, unconfirmed: 0 },
  ])("reports $scenario without retrying or falling back to local deletion", async ({ reply, failed, unconfirmed }) => {
    const user = userEvent;
    boundary.invoke.mockResolvedValue(reply);
    renderHistory();
    await openRowAction(user, "a", "delete");
    const confirm = await openThreadsConfirmation(user);
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(confirm); });
    await tick(8_000);

    expect(boundary.invoke).toHaveBeenCalledTimes(1);
    expectThreadsCall(1, expectedTarget("a"));
    expect(boundary.toast).toHaveBeenCalledWith(expect.objectContaining({
      title: `Threads: 0 deleted, ${failed} failed, ${unconfirmed} unconfirmed, 0 not started.`,
    }));
    expect(deletions).toEqual([]);
    expect(boundary.storage).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: "Select post a" })).toBeVisible();
  });

  it("bulk Threads deletion deduplicates targets and retries only the throttled target at 2s and 4s", async () => {
    const user = userEvent;
    results.push(
      platformResult("a", "row-a-duplicate"),
      platformResult("a", "row-other-platform", { platform: "instagram" }),
      platformResult("a", "row-failed", { status: "failed", platform_post_id: "thread-failed" }),
    );
    boundary.invoke.mockImplementationOnce(async (_name, options) => successfulDelete(options.body.history_target.thread_id));
    boundary.invoke.mockResolvedValue(RATE_LIMITED);
    renderHistory();
    await openBulk(user, ["a", "b"]);
    const confirm = await openThreadsConfirmation(user);
    expect(activeModal()).toHaveTextContent(/\b2\b/);
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(confirm); });
    await tick(0);
    expect(boundary.invoke).toHaveBeenCalledTimes(2);
    const [first, throttled] = boundary.invoke.mock.calls.map(([, options]) => options.body.history_target as ThreadTarget);
    expect([first.post_id, throttled.post_id].sort()).toEqual(["a", "b"]);
    for (const [index, target] of [first, throttled].entries()) {
      const rowId = target.post_id === "a" && target.platform_post_row_id === "row-a-duplicate" ? "row-a-duplicate" : undefined;
      expectThreadsCall(index + 1, expectedTarget(target.post_id, rowId));
    }
    await tick(1_999);
    expect(boundary.invoke).toHaveBeenCalledTimes(2);
    await tick(1);
    expectThreadsCall(3, throttled);
    await tick(3_999);
    expect(boundary.invoke).toHaveBeenCalledTimes(3);
    await tick(1);
    expectThreadsCall(4, throttled);
    await tick(8_000);
    expect(boundary.invoke).toHaveBeenCalledTimes(4);
    expect(deletions).toEqual([]);
    expect(boundary.storage).not.toHaveBeenCalled();
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it("unmount stops a waiting Threads retry and the next target", async () => {
    const user = userEvent;
    boundary.invoke.mockResolvedValue(RATE_LIMITED);
    const view = renderHistory();
    await openBulk(user, ["a", "b"]);
    const confirm = await openThreadsConfirmation(user);
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(confirm); });
    await tick(0);
    expect(boundary.invoke).toHaveBeenCalledTimes(1);
    view.unmount();
    await tick(120_000);
    expect(boundary.invoke).toHaveBeenCalledTimes(1);
    expect(deletions).toEqual([]);
    expect(window.confirm).not.toHaveBeenCalled();
  });
});
