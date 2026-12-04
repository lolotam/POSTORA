import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useDeleteMessage,
  useMarkConversationRead,
  useSendMessage,
  useWhatsAppSendTemplate,
} from "@/hooks/useMessaging";

const toastSpies = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: toastSpies,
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

const OPTED_OUT = "This customer has opted out of WhatsApp messages. Templates cannot be sent to them.";

function wrapperFor(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

describe("callMessagingApi error handling", () => {
  beforeEach(() => {
    toastSpies.success.mockReset();
    toastSpies.error.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("throws RECIPIENT_OPTED_OUT instead of resolving a success:false body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: OPTED_OUT,
      error_type: "RECIPIENT_OPTED_OUT",
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const { result } = renderHook(() => useWhatsAppSendTemplate(), { wrapper: wrapperFor(client) });

    await expect(result.current.mutateAsync({
      socialAccountId: "acct-1",
      recipientPhone: "+96550001111",
      templateName: "order_update",
    })).rejects.toMatchObject({ message: OPTED_OUT, errorType: "RECIPIENT_OPTED_OUT" });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: "Meta nested graph error",
      body: { success: false, data: { error: { message: "Unsupported delete request" } } },
      expectedError: "Unsupported delete request",
    },
    {
      label: "top-level error string",
      body: { success: false, error: "Meta rejected delete" },
      expectedError: "Meta rejected delete",
    },
    {
      label: "bare success:false",
      body: { success: false },
      expectedError: "Request failed",
    },
  ])("shows error toast and not Message deleted when delete_message returns 200 with $label", async ({
    body,
    expectedError,
  }) => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    client.setQueryData(["messaging-messages", "acct-1", "conv-1"], []);
    const { result } = renderHook(() => useDeleteMessage(), { wrapper: wrapperFor(client) });

    await expect(result.current.mutateAsync({
      socialAccountId: "acct-1",
      messageId: "mid-1",
    })).rejects.toThrow(expectedError);

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toastSpies.error).toHaveBeenCalledWith(expectedError);
    expect(toastSpies.success).not.toHaveBeenCalled();
    expect(client.getQueryState(["messaging-messages", "acct-1", "conv-1"])?.isInvalidated).toBe(false);
  });

  it("shows error toast and not Message deleted when delete_message returns 200 with malformed JSON", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response("not-json{", { status: 200, headers: { "Content-Type": "text/html" } }),
    ));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    client.setQueryData(["messaging-messages", "acct-1", "conv-1"], []);
    const { result } = renderHook(() => useDeleteMessage(), { wrapper: wrapperFor(client) });

    await expect(result.current.mutateAsync({
      socialAccountId: "acct-1",
      messageId: "mid-1",
    })).rejects.toThrow("Invalid response from messaging service");

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toastSpies.error).toHaveBeenCalledWith("Invalid response from messaging service");
    expect(toastSpies.success).not.toHaveBeenCalled();
    expect(client.getQueryState(["messaging-messages", "acct-1", "conv-1"])?.isInvalidated).toBe(false);
  });

  it("shows error toast and not Message sent when send_message returns 200 with success:false", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: false, error: "Recipient unavailable" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const { result } = renderHook(() => useSendMessage(), { wrapper: wrapperFor(client) });

    await expect(result.current.mutateAsync({
      socialAccountId: "acct-1",
      conversationId: "conv-1",
      message: "Hello",
    })).rejects.toThrow("Recipient unavailable");

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toastSpies.error).toHaveBeenCalledWith("Recipient unavailable");
    expect(toastSpies.success).not.toHaveBeenCalled();
  });

  it("rejects mark-read when messaging-api returns 200 with success:false", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: false, message: "Mark read failed" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const { result } = renderHook(() => useMarkConversationRead(), { wrapper: wrapperFor(client) });

    await expect(result.current.mutateAsync({
      socialAccountId: "acct-1",
      conversationId: "conv-1",
    })).rejects.toThrow("Mark read failed");

    await waitFor(() => expect(result.current.isError).toBe(true));
  });
});
