import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useConversations,
  useDeleteMessage,
  useMarkConversationRead,
  useMessages,
  useSendMedia,
  useSendMessage,
  useWhatsAppSendTemplate,
  type Conversation,
  type Message,
} from "@/hooks/useMessaging";

const realtimeSpies = vi.hoisted(() => ({
  calls: [] as Array<{ socialAccountId: string | null; queryKey: unknown }>,
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: { access_token: "jwt" } } }),
      refreshSession: vi.fn(),
    },
  },
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ session: { user: { id: "user-1" } } }),
}));

vi.mock("@/hooks/useRealtimeQueryInvalidation", () => ({
  useRealtimeQueryInvalidation: (params: { socialAccountId: string | null; queryKey: unknown }) => {
    realtimeSpies.calls.push({ socialAccountId: params.socialAccountId, queryKey: params.queryKey });
  },
}));

function makeMessage(id: string, body: string): Message {
  return {
    id,
    message: body,
    from: { name: "Sender", id: "sender-1" },
    to: [],
    created_time: "2026-12-01T00:00:00Z",
    attachments: [],
  };
}

function makeConversation(id: string, name: string, unread = 2): Conversation {
  return {
    id,
    participant_name: name,
    participant_id: `p-${id}`,
    participant_avatar: null,
    last_message: "hi",
    last_message_time: "2026-12-01T00:00:00Z",
    last_message_from: name,
    unread_count: unread,
    updated_time: "2026-12-01T00:00:00Z",
  };
}

function wrapperFor(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

describe("useMessaging account-scoped React Query cache (#588)", () => {
  let client: QueryClient;

  beforeEach(() => {
    realtimeSpies.calls = [];
    client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  });

  afterEach(() => {
    client.clear();
    vi.unstubAllGlobals();
  });

  it("keeps cached messages separate for two accounts sharing the same external conversation id", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        action?: string;
        social_account_id?: string;
        conversation_id?: string;
      };
      if (payload.social_account_id === "acct-1") {
        return new Response(JSON.stringify({ messages: [makeMessage("m-1", "Secret from Account 1")] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ messages: [makeMessage("m-2", "Hello from Account 2")] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const wrapper = wrapperFor(client);
    const { result, rerender } = renderHook(
      ({ accountId }: { accountId: string }) => useMessages("shared-conv-id", accountId),
      { initialProps: { accountId: "acct-1" }, wrapper },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.map((m) => m.message)).toEqual(["Secret from Account 1"]);

    rerender({ accountId: "acct-2" });

    // Must fetch acct-2's thread instead of returning acct-1's cached messages under the same conversation id.
    await waitFor(() => expect(result.current.data?.map((m) => m.message)).toEqual(["Hello from Account 2"]));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(client.getQueryData<Message[]>(["messaging-messages", "acct-1", "shared-conv-id"])?.map((m) => m.id)).toEqual([
      "m-1",
    ]);
    expect(client.getQueryData<Message[]>(["messaging-messages", "acct-2", "shared-conv-id"])?.map((m) => m.id)).toEqual([
      "m-2",
    ]);
    expect(realtimeSpies.calls).toContainEqual({
      socialAccountId: "acct-1",
      queryKey: ["messaging-messages", "acct-1", "shared-conv-id"],
    });
    expect(realtimeSpies.calls).toContainEqual({
      socialAccountId: "acct-2",
      queryKey: ["messaging-messages", "acct-2", "shared-conv-id"],
    });
  });

  it("keeps cached conversations separate for two accounts with the same conversation id", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as { social_account_id?: string };
      const conv =
        payload.social_account_id === "acct-1"
          ? makeConversation("shared-conv-id", "Account 1 Customer", 4)
          : makeConversation("shared-conv-id", "Account 2 Customer", 1);
      return new Response(JSON.stringify({ conversations: [conv] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }));

    const wrapper = wrapperFor(client);
    const { result, rerender } = renderHook(
      ({ accountId }: { accountId: string }) => useConversations(accountId, "MESSENGER"),
      { initialProps: { accountId: "acct-1" }, wrapper },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.map((c) => c.participant_name)).toEqual(["Account 1 Customer"]);

    rerender({ accountId: "acct-2" });
    await waitFor(() => expect(result.current.data?.map((c) => c.participant_name)).toEqual(["Account 2 Customer"]));

    expect(
      client.getQueryData<Conversation[]>(["messaging-conversations", "acct-1", "MESSENGER", ""])?.[0]?.participant_name,
    ).toBe("Account 1 Customer");
    expect(
      client.getQueryData<Conversation[]>(["messaging-conversations", "acct-2", "MESSENGER", ""])?.[0]?.participant_name,
    ).toBe("Account 2 Customer");
  });

  it("scopes mutation invalidations to the target social_account_id and leaves other accounts intact", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })));

    const acct1MessagesKey = ["messaging-messages", "acct-1", "shared-conv-id"];
    const acct2MessagesKey = ["messaging-messages", "acct-2", "shared-conv-id"];
    const acct1ConvsKey = ["messaging-conversations", "acct-1", "WHATSAPP", ""];
    const acct2ConvsKey = ["messaging-conversations", "acct-2", "WHATSAPP", ""];

    const resetCaches = () => {
      client.setQueryData(acct1MessagesKey, [makeMessage("m-1", "one")]);
      client.setQueryData(acct2MessagesKey, [makeMessage("m-2", "two")]);
      client.setQueryData(acct1ConvsKey, [makeConversation("shared-conv-id", "One", 3)]);
      client.setQueryData(acct2ConvsKey, [makeConversation("shared-conv-id", "Two", 5)]);
    };

    const wrapper = wrapperFor(client);
    const { result } = renderHook(() => ({
      send: useSendMessage(),
      sendTemplate: useWhatsAppSendTemplate(),
      sendMedia: useSendMedia(),
      del: useDeleteMessage(),
      markRead: useMarkConversationRead(),
    }), { wrapper });

    resetCaches();
    await act(async () => {
      await result.current.send.mutateAsync({
        socialAccountId: "acct-1",
        conversationId: "shared-conv-id",
        message: "hi",
      });
    });
    expect(client.getQueryState(acct1MessagesKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(acct1ConvsKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(acct2MessagesKey)?.isInvalidated).toBe(false);
    expect(client.getQueryState(acct2ConvsKey)?.isInvalidated).toBe(false);

    resetCaches();
    await act(async () => {
      await result.current.sendTemplate.mutateAsync({
        socialAccountId: "acct-1",
        recipientPhone: "+96550000001",
        templateName: "hello_world",
      });
    });
    expect(client.getQueryState(acct1ConvsKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(acct2ConvsKey)?.isInvalidated).toBe(false);

    resetCaches();
    await act(async () => {
      await result.current.sendMedia.mutateAsync({
        socialAccountId: "acct-1",
        recipientId: "p-1",
        mediaUrl: "https://example.com/a.jpg",
      });
    });
    expect(client.getQueryState(acct1MessagesKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(acct2MessagesKey)?.isInvalidated).toBe(false);

    resetCaches();
    await act(async () => {
      await result.current.del.mutateAsync({
        socialAccountId: "acct-1",
        messageId: "m-1",
      });
    });
    expect(client.getQueryState(acct1MessagesKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(acct2MessagesKey)?.isInvalidated).toBe(false);

    resetCaches();
    await act(async () => {
      await result.current.markRead.mutateAsync({
        socialAccountId: "acct-1",
        conversationId: "shared-conv-id",
      });
    });
    expect(client.getQueryState(acct1ConvsKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(acct2ConvsKey)?.isInvalidated).toBe(false);
    expect(client.getQueryData<Conversation[]>(acct2ConvsKey)?.[0]?.unread_count).toBe(5);
  });
});
