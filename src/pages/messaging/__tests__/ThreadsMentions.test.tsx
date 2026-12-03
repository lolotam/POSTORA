import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import ThreadsMentions from "../ThreadsMentions";

vi.mock("@/hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({
    flags: { msgThreads: true, youtubeComments: true, commentManager: true },
    isLoading: false,
  }),
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ session: { user: { id: "user-1" } } }),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    data: [{ id: "th-1", platform_username: "threads_acc", avatar_url: null }],
    isLoading: false,
  }),
}));

vi.mock("@/hooks/useThreadsMentions", () => ({
  useThreadsMentions: () => ({
    mentions: [],
    unreadCount: 0,
    lastSyncedAt: null,
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  }),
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
vi.mock("@/components/messaging/threads/replies/ThreadsRepliesTab", () => ({ ThreadsRepliesTab: () => null }));
vi.mock("@/components/messaging/threads/ThreadsAuthorAvatarContext", () => ({
  ThreadsAuthorAvatarProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

describe("ThreadsMentions", () => {
  it("hides the cross-platform switcher and links AI settings to /platforms/threads/agent when lockedPlatform is threads", () => {
    render(
      <MemoryRouter initialEntries={["/messaging/thread"]}>
        <ThreadsMentions lockedPlatform="threads" />
      </MemoryRouter>,
    );

    expect(screen.queryByRole("tablist", { name: /mention channels/i })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /threads mentions/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /ai & automation settings/i })).toHaveAttribute(
      "href",
      "/platforms/threads/agent?surface=dms",
    );
  });

  it("renders the cross-platform channel switcher when unlocked", () => {
    render(
      <MemoryRouter initialEntries={["/messaging/thread"]}>
        <ThreadsMentions />
      </MemoryRouter>,
    );

    expect(screen.getByRole("tablist", { name: /mention channels/i })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /facebook/i })).toBeInTheDocument();
  });
});
