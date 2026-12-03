import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import type { Conversation, MessagingAccount } from "@/hooks/useMessaging";
import { MessagingInbox } from "../MessagingInbox";

const WA_ACC_1 = "11111111-1111-4111-8111-111111111111";
const WA_ACC_2 = "22222222-2222-4222-8222-222222222222";
const WA_CHAT_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WA_CHAT_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const state = vi.hoisted(() => ({
  accounts: [] as MessagingAccount[],
  accountsLoading: false,
  conversationsByAccount: {} as Record<string, Conversation[]>,
}));

vi.mock("@/hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({
    flags: { msgFacebook: true, msgInstagram: true, msgWhatsapp: true },
    isLoading: false,
  }),
}));

vi.mock("@/hooks/useMessaging", () => ({
  useMessagingAccounts: () => ({
    accounts: state.accounts,
    isLoading: state.accountsLoading,
  }),
  useConversations: (accountId: string | null) => ({
    data: accountId ? (state.conversationsByAccount[accountId] ?? []) : [],
    isLoading: false,
    error: null,
  }),
}));

vi.mock("@/hooks/useWhatsAppLabels", () => ({
  useWhatsAppLabels: () => ({ assignments: [] }),
}));

vi.mock("../ConversationList", () => ({
  ConversationList: ({
    conversations,
    onSelect,
  }: {
    conversations: Conversation[];
    onSelect: (conversation: Conversation) => void;
  }) => (
    <div data-testid="conversation-list">
      {conversations.map((conversation) => (
        <button key={conversation.id} type="button" onClick={() => onSelect(conversation)}>
          {conversation.participant_name}
        </button>
      ))}
    </div>
  ),
}));

vi.mock("../ConversationDetail", () => ({
  ConversationDetail: ({
    conversation,
    socialAccountId,
  }: {
    conversation: Conversation | null;
    socialAccountId: string;
  }) => (
    <div data-testid="conversation-detail">
      {conversation ? `${socialAccountId}:${conversation.id}` : `${socialAccountId}:none`}
    </div>
  ),
}));

vi.mock("../WhatsAppSetup", () => ({ WhatsAppSetup: () => null }));
vi.mock("../NewConversationDialog", () => ({ NewConversationDialog: () => null }));
vi.mock("../ConversationLabels", () => ({ LabelFilter: () => null }));

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <div data-testid="location-probe">{`${pathname}${search}`}</div>;
}

function makeConversation(id: string, name: string, cacheId?: string): Conversation {
  return {
    id,
    cache_id: cacheId,
    participant_name: name,
    participant_id: `p-${id}`,
    participant_avatar: null,
    last_message: "hi",
    last_message_time: "2026-12-01T00:00:00Z",
    last_message_from: name,
    unread_count: 0,
    updated_time: "2026-12-01T00:00:00Z",
  };
}

describe("MessagingInbox account fallback and transient refetch behavior", () => {
  beforeEach(() => {
    state.accounts = [];
    state.accountsLoading = false;
    state.conversationsByAccount = {};
  });

  afterEach(async () => {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  });

  it("keeps the open chat during a transient refetch blip and clears it only when the account is gone after settling", async () => {
    state.accounts = [
      { id: "fb-1", platform: "facebook", platform_user_id: "p1", platform_username: "Page 1", avatar_url: null },
      { id: "fb-2", platform: "facebook", platform_user_id: "p2", platform_username: "Page 2", avatar_url: null },
    ];
    state.conversationsByAccount = {
      "fb-1": [makeConversation("conv-1", "Alice")],
      "fb-2": [makeConversation("conv-2", "Bob")],
    };

    const { rerender } = render(
      <MemoryRouter initialEntries={["/messaging/facebook"]}>
        <MessagingInbox platform="facebook" />
      </MemoryRouter>,
    );

    const combo = screen.getByRole("combobox");
    fireEvent.keyDown(combo, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: /Page 2/ }));
    fireEvent.click(screen.getByRole("button", { name: "Bob" }));
    expect(screen.getByTestId("conversation-detail")).toHaveTextContent("fb-2:conv-2");

    // Transient refetch blip: query is loading with an empty/partial account list for one render.
    state.accountsLoading = true;
    state.accounts = [];
    rerender(
      <MemoryRouter initialEntries={["/messaging/facebook"]}>
        <MessagingInbox platform="facebook" />
      </MemoryRouter>,
    );

    // Query settles with fb-2 still connected: the open chat must survive.
    state.accountsLoading = false;
    state.accounts = [
      { id: "fb-1", platform: "facebook", platform_user_id: "p1", platform_username: "Page 1", avatar_url: null },
      { id: "fb-2", platform: "facebook", platform_user_id: "p2", platform_username: "Page 2", avatar_url: null },
    ];
    rerender(
      <MemoryRouter initialEntries={["/messaging/facebook"]}>
        <MessagingInbox platform="facebook" />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("conversation-detail")).toHaveTextContent("fb-2:conv-2");

    // Now the query settles with fb-2 truly removed: chat clears and falls back to fb-1.
    state.accounts = [
      { id: "fb-1", platform: "facebook", platform_user_id: "p1", platform_username: "Page 1", avatar_url: null },
    ];
    rerender(
      <MemoryRouter initialEntries={["/messaging/facebook"]}>
        <MessagingInbox platform="facebook" />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("conversation-detail")).toHaveTextContent("fb-1:none");
  });

  it("rewrites WhatsApp URL params via selectConversation(null) when the selected account disappears", async () => {
    state.accounts = [
      { id: WA_ACC_1, platform: "whatsapp", platform_user_id: "9651", platform_username: "WA One", avatar_url: null },
      { id: WA_ACC_2, platform: "whatsapp", platform_user_id: "9652", platform_username: "WA Two", avatar_url: null },
    ];
    state.conversationsByAccount = {
      [WA_ACC_1]: [makeConversation("wa_1", "Client 1", WA_CHAT_1)],
      [WA_ACC_2]: [makeConversation("wa_2", "Client 2", WA_CHAT_2)],
    };

    const { rerender } = render(
      <MemoryRouter initialEntries={["/messaging?platform=whatsapp"]}>
        <LocationProbe />
        <Routes>
          <Route path="/messaging" element={<MessagingInbox />} />
        </Routes>
      </MemoryRouter>,
    );

    await userEvent.click(screen.getByRole("tab", { name: /whatsapp/i }));

    const combo = screen.getByRole("combobox");
    fireEvent.keyDown(combo, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: /WA Two/ }));
    fireEvent.click(screen.getByRole("button", { name: "Client 2" }));
    expect(screen.getByTestId("location-probe").textContent).toContain(`account=${WA_ACC_2}`);
    expect(screen.getByTestId("location-probe").textContent).toContain(`chat=${WA_CHAT_2}`);

    // Remove WA_ACC_2 while WA_ACC_1 remains: stale chat param must be dropped and account updated.
    state.accounts = [
      { id: WA_ACC_1, platform: "whatsapp", platform_user_id: "9651", platform_username: "WA One", avatar_url: null },
    ];
    rerender(
      <MemoryRouter initialEntries={["/messaging?platform=whatsapp"]}>
        <LocationProbe />
        <Routes>
          <Route path="/messaging" element={<MessagingInbox />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("location-probe").textContent).toContain(`account=${WA_ACC_1}`);
    expect(screen.getByTestId("location-probe").textContent).not.toContain("chat=");

    // Remove the last remaining WhatsApp account: both account and chat params must be absent.
    state.accounts = [];
    rerender(
      <MemoryRouter initialEntries={["/messaging?platform=whatsapp"]}>
        <LocationProbe />
        <Routes>
          <Route path="/messaging" element={<MessagingInbox />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("location-probe").textContent).not.toContain("account=");
    expect(screen.getByTestId("location-probe").textContent).not.toContain("chat=");
  });

  it("clears the stored conversation on controlled account switches so switching back does not reopen it", () => {
    state.accounts = [
      { id: "fb-1", platform: "facebook", platform_user_id: "p1", platform_username: "Page 1", avatar_url: null },
      { id: "fb-2", platform: "facebook", platform_user_id: "p2", platform_username: "Page 2", avatar_url: null },
    ];
    state.conversationsByAccount = {
      "fb-1": [makeConversation("conv-1", "Alice")],
      "fb-2": [makeConversation("conv-2", "Bob")],
    };

    const { rerender } = render(
      <MemoryRouter initialEntries={["/messaging/facebook"]}>
        <MessagingInbox platform="facebook" selectedAccountId="fb-1" onAccountChange={vi.fn()} />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Alice" }));
    expect(screen.getByTestId("conversation-detail")).toHaveTextContent("fb-1:conv-1");

    // Host switches controlled account A -> B while both accounts remain connected.
    rerender(
      <MemoryRouter initialEntries={["/messaging/facebook"]}>
        <MessagingInbox platform="facebook" selectedAccountId="fb-2" onAccountChange={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("conversation-detail")).toHaveTextContent("fb-2:none");

    // Switching back to A must NOT resurrect the stale conversation from before the switch.
    rerender(
      <MemoryRouter initialEntries={["/messaging/facebook"]}>
        <MessagingInbox platform="facebook" selectedAccountId="fb-1" onAccountChange={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("conversation-detail")).toHaveTextContent("fb-1:none");
  });

  it("preserves an incoming WhatsApp ?chat= deep link across initial account selection until conversations load", async () => {
    state.accounts = [
      { id: WA_ACC_1, platform: "whatsapp", platform_user_id: "9651", platform_username: "WA One", avatar_url: null },
    ];
    state.conversationsByAccount = {
      [WA_ACC_1]: [],
    };

    const { rerender } = render(
      <MemoryRouter initialEntries={[`/messaging?platform=whatsapp&chat=${WA_CHAT_1}`]}>
        <LocationProbe />
        <Routes>
          <Route path="/messaging" element={<MessagingInbox />} />
        </Routes>
      </MemoryRouter>,
    );

    await userEvent.click(screen.getByRole("tab", { name: /whatsapp/i }));
    // Initial account selection has run, but conversations are still empty: ?chat= must survive.
    expect(screen.getByTestId("location-probe").textContent).toContain(`chat=${WA_CHAT_1}`);
    expect(screen.getByTestId("conversation-detail")).toHaveTextContent(`${WA_ACC_1}:none`);

    // Conversations finish loading: deep-linked chat opens automatically.
    state.conversationsByAccount = {
      [WA_ACC_1]: [makeConversation("wa_1", "Client 1", WA_CHAT_1)],
    };
    rerender(
      <MemoryRouter initialEntries={[`/messaging?platform=whatsapp&chat=${WA_CHAT_1}`]}>
        <LocationProbe />
        <Routes>
          <Route path="/messaging" element={<MessagingInbox />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("conversation-detail")).toHaveTextContent(`${WA_ACC_1}:wa_1`);
  });
});
