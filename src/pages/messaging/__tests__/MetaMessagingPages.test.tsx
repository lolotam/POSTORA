import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import FacebookMessaging from "../FacebookMessaging";
import InstagramMessaging from "../InstagramMessaging";

const messagingAccounts = vi.hoisted(() => [
  { id: "fb-1", platform: "facebook", platform_username: "FB Page One", platform_user_id: "p-fb-1", avatar_url: null, is_active: true },
  { id: "fb-2", platform: "facebook", platform_username: "FB Page Two", platform_user_id: "p-fb-2", avatar_url: null, is_active: true },
  { id: "ig-1", platform: "instagram", platform_username: "IG Brand One", platform_user_id: "p-ig-1", avatar_url: null, is_active: true },
  { id: "ig-2", platform: "instagram", platform_username: "IG Brand Two", platform_user_id: "p-ig-2", avatar_url: null, is_active: true },
]);

const flagState = vi.hoisted(() => ({
  flags: {
    msgFacebook: true,
    msgInstagram: true,
    msgWhatsapp: false,
  },
  isLoading: false,
}));

const useMessagingAccountsSpy = vi.hoisted(() =>
  vi.fn(() => ({ accounts: messagingAccounts, isLoading: false })),
);
const useAutomationHandlersSpy = vi.hoisted(() => vi.fn());
const saveForAccountSpy = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({ flags: flagState.flags, isLoading: flagState.isLoading }),
}));

vi.mock("@/hooks/useMessaging", () => ({
  useMessagingAccounts: useMessagingAccountsSpy,
  useConversations: () => ({ data: [], isLoading: false, error: null }),
}));

vi.mock("@/hooks/useSocialAccounts", () => ({
  useSocialAccounts: () => ({ data: messagingAccounts }),
}));

vi.mock("@/hooks/useAutomationHandlers", () => ({
  useAutomationHandlers: (accountId: string | null) => {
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
  ConversationList: () => <div data-testid="conversation-list" />,
}));
vi.mock("@/components/messaging/ConversationDetail", () => ({
  ConversationDetail: () => <div data-testid="conversation-detail" />,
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
    flagState.flags = { msgFacebook: true, msgInstagram: true, msgWhatsapp: false };
    flagState.isLoading = false;
    useMessagingAccountsSpy.mockClear();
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
      const inboxAccountTrigger = screen
        .getAllByRole("combobox")
        .find((el) => el.textContent?.includes(firstName));
      expect(inboxAccountTrigger).toBeDefined();

      fireEvent.keyDown(inboxAccountTrigger!, { key: "Enter" });
      fireEvent.click(await screen.findByRole("option", { name: new RegExp(secondName) }));

      expect(useAutomationHandlersSpy).toHaveBeenLastCalledWith(secondId);

      // Saving a handler setting targets the newly selected second account.
      fireEvent.keyDown(screen.getByTestId("messages-handler"), { key: "Enter" });
      fireEvent.click(await screen.findByRole("option", { name: "n8n Workflow" }));

      expect(saveForAccountSpy).toHaveBeenCalledWith(secondId, { automation_handler: "n8n" });
    },
  );
});
