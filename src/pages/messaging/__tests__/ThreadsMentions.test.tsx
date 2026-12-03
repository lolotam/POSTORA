import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import ThreadsMentions from "../ThreadsMentions";

const flagState = vi.hoisted(() => ({
  flags: { msgThreads: true },
  isLoading: false,
}));

const useQueryMock = vi.hoisted(() =>
  vi.fn(() => ({
    data: [{ id: "th-1", platform_username: "threads_acc", avatar_url: null }],
    isLoading: false,
  })),
);

const useThreadsMentionsMock = vi.hoisted(() =>
  vi.fn(() => ({
    mentions: [],
    unreadCount: 0,
    lastSyncedAt: null,
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  })),
);

vi.mock("@/hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({
    flags: flagState.flags,
    isLoading: flagState.isLoading,
  }),
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ session: { user: { id: "user-1" } } }),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: useQueryMock,
}));

vi.mock("@/hooks/useThreadsMentions", () => ({
  useThreadsMentions: useThreadsMentionsMock,
  useRefreshThreadsMentions: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdateThreadsMentionStatus: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdateThreadsMentionMeta: () => ({ mutate: vi.fn(), isPending: false }),
  useReplyToThreadsMention: () => ({ mutate: vi.fn(), isPending: false }),
  useThreadsMentionsFilters: () => ({ filters: {}, setFilters: vi.fn(), reset: vi.fn(), applyFilters: (m: unknown[]) => m }),
  useAvailableLabels: () => [],
  useMentionsSessionPrimed: () => ({ primed: true, markPrimed: vi.fn() }),
}));

vi.mock("@/components/messaging/AutomationHandlerCard", () => ({
  AutomationHandlerCard: () => <div data-testid="automation-handler" />,
}));
vi.mock("@/components/messaging/threads/ThreadsMentionCard", () => ({ ThreadsMentionCard: () => null }));
vi.mock("@/components/messaging/threads/ThreadsMentionsFilters", () => ({ ThreadsMentionsFilters: () => null }));
vi.mock("@/components/messaging/threads/replies/ThreadsRepliesTab", () => ({
  ThreadsRepliesTab: ({ accountId }: { accountId: string | null }) => (
    <div data-testid="threads-replies-tab">{accountId}</div>
  ),
}));
vi.mock("@/components/messaging/threads/ThreadsAuthorAvatarContext", () => ({
  ThreadsAuthorAvatarProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

function LocationProbe() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <div data-testid="current-location">{`${pathname}${search}`}</div>
      <button type="button" onClick={() => navigate(-1)}>
        Browser Back
      </button>
    </>
  );
}

function resetState() {
  flagState.flags = { msgThreads: true };
  flagState.isLoading = false;
  useQueryMock.mockClear();
  useThreadsMentionsMock.mockClear();
}

function renderAtThreads(initialEntry = "/messaging/thread") {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <LocationProbe />
      <Routes>
        <Route path="/messaging/thread" element={<ThreadsMentions />} />
        <Route path="/dashboard" element={<div data-testid="dashboard" />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("ThreadsMentions", () => {
  beforeEach(resetState);
  afterEach(resetState);

  it("renders only the locked Threads view without a cross-platform switcher and links AI settings to /platforms/threads/agent", () => {
    renderAtThreads();

    expect(screen.queryByRole("tablist", { name: /mention channels/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /facebook|instagram|youtube/i })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /mentions/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /threads mentions/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /ai & automation settings/i })).toHaveAttribute(
      "href",
      "/platforms/threads/agent?surface=dms",
    );
  });

  it.each([
    { url: "/messaging/thread?tab=replies", expectedTab: "replies" as const },
    { url: "/messaging/thread?tab=unknown", expectedTab: "mentions" as const },
    { url: "/messaging/thread", expectedTab: "mentions" as const },
  ])("honours ?tab= on $url (expected active tab: $expectedTab)", ({ url, expectedTab }) => {
    renderAtThreads(url);

    const mentionsTab = screen.getByRole("tab", { name: /mentions/i });
    const repliesTab = screen.getByRole("tab", { name: /replies/i });
    expect(mentionsTab).toHaveAttribute("aria-selected", expectedTab === "mentions" ? "true" : "false");
    expect(repliesTab).toHaveAttribute("aria-selected", expectedTab === "replies" ? "true" : "false");
    if (expectedTab === "replies") {
      expect(screen.getByTestId("threads-replies-tab")).toHaveTextContent("th-1");
    } else {
      expect(screen.queryByTestId("threads-replies-tab")).not.toBeInTheDocument();
    }
  });

  it("pushes a history entry when switching tabs so Back returns to the previous tab", async () => {
    renderAtThreads("/messaging/thread?tab=replies");

    expect(screen.getByRole("tab", { name: /replies/i })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(screen.getByRole("tab", { name: /mentions/i }));

    expect(screen.getByRole("tab", { name: /mentions/i })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("current-location")).toHaveTextContent("/messaging/thread?tab=mentions");

    await userEvent.click(screen.getByRole("button", { name: "Browser Back" }));
    expect(screen.getByRole("tab", { name: /replies/i })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("current-location")).toHaveTextContent("/messaging/thread?tab=replies");
  });

  it("waits while flags load without running Threads queries, then redirects when msgThreads is off", () => {
    flagState.flags = { msgThreads: false };
    flagState.isLoading = true;

    const { rerender } = renderAtThreads();
    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.queryByTestId("dashboard")).not.toBeInTheDocument();
    expect(useQueryMock).not.toHaveBeenCalled();
    expect(useThreadsMentionsMock).not.toHaveBeenCalled();

    flagState.isLoading = false;
    rerender(
      <MemoryRouter initialEntries={["/messaging/thread"]}>
        <Routes>
          <Route path="/messaging/thread" element={<ThreadsMentions />} />
          <Route path="/dashboard" element={<div data-testid="dashboard" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("dashboard")).toBeInTheDocument();
    expect(useQueryMock).not.toHaveBeenCalled();
    expect(useThreadsMentionsMock).not.toHaveBeenCalled();
  });
});
