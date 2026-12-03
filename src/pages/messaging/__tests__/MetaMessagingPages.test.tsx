import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import FacebookMessaging from "../FacebookMessaging";
import InstagramMessaging from "../InstagramMessaging";

const initialAccounts = vi.hoisted(() => [
  { id: "fb-1", platform: "facebook", platform_username: "FB Page One", platform_user_id: "p-fb-1", avatar_url: null, is_active: true },
  { id: "fb-2", platform: "facebook", platform_username: "FB Page Two", platform_user_id: "p-fb-2", avatar_url: null, is_active: true },
  { id: "ig-1", platform: "instagram", platform_username: "IG Brand One", platform_user_id: "p-ig-1", avatar_url: null, is_active: true },
  { id: "ig-2", platform: "instagram", platform_username: "IG Brand Two", platform_user_id: "p-ig-2", avatar_url: null, is_active: true },
]);

const accountState = vi.hoisted(() => ({
  accounts: [] as typeof initialAccounts,
}));

const flagState = vi.hoisted(() => ({
  flags: {
    msgFacebook: true,
    msgInstagram: true,
    msgWhatsapp: false,
  },
  isLoading: false,
}));

const conversationsByAccount: Record<string, Array<{ id: string; participant_name: string }>> = {
  "fb-1": [{ id: "conv-fb1", participant_name: "Customer On Page 1" }],
  "fb-2": [{ id: "conv-fb2", participant_name: "Customer On Page 2" }],
};

const useMessagingAccountsSpy = vi.hoisted(() =>
  vi.fn(() => ({ accounts: accountState.accounts, isLoading: false })),
);
const useConversationsSpy = vi.hoisted(() =>
  vi.fn((accountId: string | null, _platform: string) => ({
    data: accountId ? (conversationsByAccount[accountId] ?? []) : [],
    isLoading: false,
    error: null,
  })),
);
const useAutomationHandlersSpy = vi.hoisted(() => vi.fn());
const saveForAccountSpy = vi.hoisted(() => vi.fn());
const renderSnapshots: Array<{
  source: "handler" | "inbox";
  handlerAccountId: string | null;
  inboxAccountId: string | null;
}> = [];
const renderCounters = {
  handlerAccountId: null as string | null,
  inboxAccountId: null as string | null,
};
const detailCalls: Array<{ conversationId: string | null; socialAccountId: string | null }> = [];

vi.mock("@/hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({ flags: flagState.flags, isLoading: flagState.isLoading }),
}));

vi.mock("@/hooks/useMessaging", () => ({
  useMessagingAccounts: useMessagingAccountsSpy,
  useConversations: (accountId: string | null, platform: string) => {
    renderCounters.inboxAccountId = accountId;
    renderSnapshots.push({
      source: "inbox",
      handlerAccountId: renderCounters.handlerAccountId,
      inboxAccountId: renderCounters.inboxAccountId,
    });
    return useConversationsSpy(accountId, platform);
  },
}));

vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({ data: accountState.accounts }),
}));

vi.mock("@/hooks/useAutomationHandlers", () => ({
  useAutomationHandlers: (accountId: string | null) => {
    renderCounters.handlerAccountId = accountId;
    renderSnapshots.push({
      source: "handler",
      handlerAccountId: renderCounters.handlerAccountId,
      inboxAccountId: renderCounters.inboxAccountId,
    });
    useAutomationHandlersSpy(accountId);
    return {
      handlers: accountId
        ? {
            social_account_id: accountId,
            platform: accountId.startsWith("ig") ? "instagram" : "facebook",
            automation_handler: "internal",
            comment_automation_handler: "off",
            media_understanding: "off",
          }
        : undefined,
      isLoading: false,
      save: {
        isPending: false,
        mutate: (patch: Record<string, unknown>) => saveForAccountSpy(accountId, patch),
      },
    };
  },
}));

vi.mock("@/hooks/useWhatsAppLabels", () => ({
  useWhatsAppLabels: () => ({ assignments: [] }),
}));

vi.mock("@/components/messaging/ConversationList", () => ({
  ConversationList: ({
    conversations,
    onSelect,
  }: {
    conversations: Array<{ id: string; participant_name: string }>;
    onSelect: (conversation: { id: string; participant_name: string }) => void;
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
vi.mock("@/components/messaging/ConversationDetail", () => ({
  ConversationDetail: (props: { conversation: { id: string } | null; socialAccountId: string | null }) => {
    const [draft, setDraft] = useState("");
    detailCalls.push({
      conversationId: props.conversation?.id ?? null,
      socialAccountId: props.socialAccountId,
    });
    return (
      <div data-testid="conversation-detail">
        {props.conversation ? `${props.socialAccountId}:${props.conversation.id}` : `${props.socialAccountId}:none`}
        {props.conversation && (
          <textarea
            aria-label="Message draft"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
        )}
      </div>
    );
  },
}));
vi.mock("@/components/messaging/WhatsAppSetup", () => ({ WhatsAppSetup: () => null }));
vi.mock("@/components/messaging/NewConversationDialog", () => ({ NewConversationDialog: () => null }));
vi.mock("@/components/messaging/ConversationLabels", () => ({ LabelFilter: () => null }));

function renderPage(platform: "facebook" | "instagram") {
  const path = `/messaging/${platform}`;
  const element = platform === "facebook" ? <FacebookMessaging /> : <InstagramMessaging />;
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={path} element={element} />
        <Route path="/dashboard" element={<div data-testid="dashboard" />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("Dedicated Meta messaging pages", () => {
  beforeEach(() => {
    accountState.accounts = [...initialAccounts];
    flagState.flags = { msgFacebook: true, msgInstagram: true, msgWhatsapp: false };
    flagState.isLoading = false;
    renderSnapshots.length = 0;
    renderCounters.handlerAccountId = null;
    renderCounters.inboxAccountId = null;
    detailCalls.length = 0;
    useMessagingAccountsSpy.mockClear();
    useConversationsSpy.mockClear();
    useAutomationHandlersSpy.mockClear();
    saveForAccountSpy.mockClear();
  });

  afterEach(async () => {
    cleanup();
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  });

  it.each<"facebook" | "instagram">(["facebook", "instagram"])(
    "waits while flags are loading on %s before mounting handler card or inbox, then redirects when disabled",
    (platform) => {
      const flagKey = platform === "facebook" ? "msgFacebook" : "msgInstagram";
      flagState.flags = { ...flagState.flags, [flagKey]: false };
      flagState.isLoading = true;

      const { rerender } = renderPage(platform);

      expect(screen.getByRole("status")).toBeInTheDocument();
      expect(screen.queryByTestId("dashboard")).not.toBeInTheDocument();
      expect(useMessagingAccountsSpy).not.toHaveBeenCalled();
      expect(useAutomationHandlersSpy).not.toHaveBeenCalled();

      flagState.isLoading = false;
      const path = `/messaging/${platform}`;
      const element = platform === "facebook" ? <FacebookMessaging /> : <InstagramMessaging />;
      rerender(
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path={path} element={element} />
            <Route path="/dashboard" element={<div data-testid="dashboard" />} />
          </Routes>
        </MemoryRouter>,
      );

      expect(screen.getByTestId("dashboard")).toBeInTheDocument();
      expect(useMessagingAccountsSpy).not.toHaveBeenCalled();
      expect(useAutomationHandlersSpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      platform: "facebook" as const,
      firstId: "fb-1",
      firstName: "FB Page One",
      secondId: "fb-2",
      secondName: "FB Page Two",
      agentHref: "/platforms/facebook/agent?surface=dms",
    },
    {
      platform: "instagram" as const,
      firstId: "ig-1",
      firstName: "IG Brand One",
      secondId: "ig-2",
      secondName: "IG Brand Two",
      agentHref: "/platforms/instagram/agent?surface=dms",
    },
  ])(
    "binds AutomationHandlerCard on $platform to the account selected in MessagingInbox",
    async ({ platform, firstId, firstName, secondId, secondName, agentHref }) => {
      renderPage(platform);

      expect(screen.getByRole("link", { name: /ai & automation settings/i })).toHaveAttribute("href", agentHref);
      // Controlled handler card must not render its own competing account switcher.
      expect(screen.queryByTestId("automation-account")).not.toBeInTheDocument();
      expect(useAutomationHandlersSpy).toHaveBeenLastCalledWith(firstId);

      // Switch account inside MessagingInbox's AccountSelector.
      const snapshotsBeforeSwitch = renderSnapshots.length;
      const inboxAccountTrigger = screen
        .getAllByRole("combobox")
        .find((el) => el.textContent?.includes(firstName));
      expect(inboxAccountTrigger).toBeDefined();

      fireEvent.keyDown(inboxAccountTrigger!, { key: "Enter" });
      fireEvent.click(await screen.findByRole("option", { name: new RegExp(secondName) }));

      // Controlled selection updates handler first and inbox second in the same render pass:
      // no inbox render may ever pair the new inbox account with the previous handler account.
      const switchSnapshots = renderSnapshots.slice(snapshotsBeforeSwitch);
      const inboxSnapshots = switchSnapshots.filter((snap) => snap.source === "inbox");
      expect(inboxSnapshots.length).toBeGreaterThan(0);
      expect(inboxSnapshots.every((snap) => snap.handlerAccountId === snap.inboxAccountId)).toBe(true);
      expect(switchSnapshots.some((snap) => snap.handlerAccountId === firstId && snap.inboxAccountId === secondId)).toBe(false);
      expect(inboxSnapshots.some((snap) => snap.handlerAccountId === secondId && snap.inboxAccountId === secondId)).toBe(true);
      expect(useAutomationHandlersSpy).toHaveBeenLastCalledWith(secondId);

      // Saving a handler setting targets the newly selected second account.
      fireEvent.keyDown(screen.getByTestId("messages-handler"), { key: "Enter" });
      fireEvent.click(await screen.findByRole("option", { name: "n8n Workflow" }));

      expect(saveForAccountSpy).toHaveBeenCalledWith(secondId, { automation_handler: "n8n" });
    },
  );

  it("clears an open chat, its draft, and handler target in the same render on fallback, and clears selection when the last account disappears (#582)", async () => {
    const { rerender } = renderPage("facebook");

    // Select second account fb-2 and open a conversation on it with an unsent draft
    const inboxAccountTrigger = screen
      .getAllByRole("combobox")
      .find((el) => el.textContent?.includes("FB Page One"));
    fireEvent.keyDown(inboxAccountTrigger!, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: /FB Page Two/ }));
    expect(useAutomationHandlersSpy).toHaveBeenLastCalledWith("fb-2");

    fireEvent.click(screen.getByRole("button", { name: "Customer On Page 2" }));
    expect(screen.getByTestId("conversation-detail")).toHaveTextContent("fb-2:conv-fb2");
    const draftInput = screen.getByLabelText("Message draft") as HTMLTextAreaElement;
    fireEvent.change(draftInput, { target: { value: "unsent draft for fb-2" } });
    expect(draftInput.value).toBe("unsent draft for fb-2");

    // Selecting fb-2 and opening its handler menu, then removing fb-2 must close the
    // stale menu (remounting AutomationHandlerCard) so it cannot save to fb-1.
    fireEvent.keyDown(screen.getByTestId("messages-handler"), { key: "Enter" });
    expect(await screen.findByRole("option", { name: "n8n Workflow" })).toBeInTheDocument();

    // Removing fb-2 while fb-1 remains must switch AutomationHandlerCard and MessagingInbox
    // in the same render, close the stale handler menu, clear the open chat, and unmount the draft.
    const detailCallsBeforeRemove = detailCalls.length;
    const snapshotsBeforeRemove = renderSnapshots.length;
    accountState.accounts = accountState.accounts.filter((a) => a.id !== "fb-2");
    rerender(
      <MemoryRouter initialEntries={["/messaging/facebook"]}>
        <Routes>
          <Route path="/messaging/facebook" element={<FacebookMessaging />} />
          <Route path="/dashboard" element={<div data-testid="dashboard" />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.queryByRole("option", { name: "n8n Workflow" })).not.toBeInTheDocument();
    expect(saveForAccountSpy).not.toHaveBeenCalled();

    const fallbackSnapshots = renderSnapshots.slice(snapshotsBeforeRemove);
    const fallbackHandlerSnapshots = fallbackSnapshots.filter((snap) => snap.source === "handler");
    const fallbackInboxSnapshots = fallbackSnapshots.filter((snap) => snap.source === "inbox");
    expect(fallbackHandlerSnapshots.length).toBeGreaterThan(0);
    expect(fallbackHandlerSnapshots.every((snap) => snap.handlerAccountId === "fb-1")).toBe(true);
    expect(fallbackInboxSnapshots.length).toBeGreaterThan(0);
    expect(
      fallbackInboxSnapshots.every((snap) => snap.handlerAccountId === "fb-1" && snap.inboxAccountId === "fb-1"),
    ).toBe(true);

    const detailCallsAfterRemove = detailCalls.slice(detailCallsBeforeRemove);
    expect(detailCallsAfterRemove.length).toBeGreaterThan(0);
    expect(detailCallsAfterRemove.some((call) => call.conversationId === "conv-fb2")).toBe(false);
    expect(detailCallsAfterRemove.every((call) => call.socialAccountId === "fb-1" && call.conversationId === null)).toBe(true);
    expect(screen.getByTestId("conversation-detail")).toHaveTextContent("fb-1:none");
    expect(useAutomationHandlersSpy).toHaveBeenLastCalledWith("fb-1");
    expect(useConversationsSpy).toHaveBeenLastCalledWith("fb-1", "MESSENGER");

    // Opening a chat on the remaining account starts with an empty composer (no stale draft).
    fireEvent.click(screen.getByRole("button", { name: "Customer On Page 1" }));
    expect(screen.getByTestId("conversation-detail")).toHaveTextContent("fb-1:conv-fb1");
    expect((screen.getByLabelText("Message draft") as HTMLTextAreaElement).value).toBe("");

    // Disconnecting the last remaining account clears both handler and inbox to null in the same render.
    const snapshotsBeforeLastRemove = renderSnapshots.length;
    accountState.accounts = accountState.accounts.filter((a) => a.platform !== "facebook");
    rerender(
      <MemoryRouter initialEntries={["/messaging/facebook"]}>
        <Routes>
          <Route path="/messaging/facebook" element={<FacebookMessaging />} />
          <Route path="/dashboard" element={<div data-testid="dashboard" />} />
        </Routes>
      </MemoryRouter>,
    );
    const lastRemoveSnapshots = renderSnapshots.slice(snapshotsBeforeLastRemove);
    const lastHandlerSnapshots = lastRemoveSnapshots.filter((snap) => snap.source === "handler");
    const lastInboxSnapshots = lastRemoveSnapshots.filter((snap) => snap.source === "inbox");
    expect(lastHandlerSnapshots.length).toBeGreaterThan(0);
    expect(lastHandlerSnapshots.every((snap) => snap.handlerAccountId === null)).toBe(true);
    expect(lastInboxSnapshots.length).toBeGreaterThan(0);
    expect(lastInboxSnapshots.every((snap) => snap.handlerAccountId === null && snap.inboxAccountId === null)).toBe(true);
    expect(useAutomationHandlersSpy).toHaveBeenLastCalledWith(null);
    expect(useConversationsSpy).toHaveBeenLastCalledWith(null, "MESSENGER");
    expect(screen.queryByTestId("conversation-list")).not.toBeInTheDocument();
  });

  it("pins the default account on first load so reordering or inserting accounts keeps the open chat and draft", () => {
    const { rerender } = renderPage("facebook");

    // Open a chat on the default account (fb-1) without touching the account selector.
    fireEvent.click(screen.getByRole("button", { name: "Customer On Page 1" }));
    expect(screen.getByTestId("conversation-detail")).toHaveTextContent("fb-1:conv-fb1");
    const draftInput = screen.getByLabelText("Message draft") as HTMLTextAreaElement;
    fireEvent.change(draftInput, { target: { value: "keep default draft" } });

    // A refresh inserts a new account ahead of fb-1 and reorders the list while fb-1 stays active.
    accountState.accounts = [
      { id: "fb-0", platform: "facebook", platform_user_id: "p-fb-0", platform_username: "FB Page Zero", avatar_url: null, is_active: true },
      initialAccounts[1],
      initialAccounts[0],
      initialAccounts[2],
      initialAccounts[3],
    ];
    rerender(
      <MemoryRouter initialEntries={["/messaging/facebook"]}>
        <Routes>
          <Route path="/messaging/facebook" element={<FacebookMessaging />} />
          <Route path="/dashboard" element={<div data-testid="dashboard" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(useAutomationHandlersSpy).toHaveBeenLastCalledWith("fb-1");
    expect(useConversationsSpy).toHaveBeenLastCalledWith("fb-1", "MESSENGER");
    expect(screen.getByTestId("conversation-detail")).toHaveTextContent("fb-1:conv-fb1");
    expect((screen.getByLabelText("Message draft") as HTMLTextAreaElement).value).toBe("keep default draft");
  });
});
