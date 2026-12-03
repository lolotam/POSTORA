import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation, Message } from "@/hooks/useMessaging";
import { ConversationDetail } from "../ConversationDetail";

const toastSpies = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));

const messagesState = vi.hoisted(() => ({
  messages: [] as Message[],
}));

vi.mock("sonner", () => ({
  toast: toastSpies,
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: vi.fn(async () => ({ data: { session: { access_token: "fake-value" } } })),
      refreshSession: vi.fn(async () => ({ data: { session: null } })),
    },
  },
}));

vi.mock("@/hooks/useMessaging", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useMessaging")>();
  return {
    ...actual,
    useMessages: () => ({ data: messagesState.messages, isLoading: false }),
  };
});

vi.mock("../QuickReplyPicker", () => ({
  QuickReplyPicker: () => null,
  SlashCommandSuggestions: () => null,
}));
vi.mock("../InteractiveMessageBuilder", () => ({ InteractiveMessageBuilder: () => null }));
vi.mock("../AiConversationModeSelect", () => ({ AiConversationModeSelect: () => null }));
vi.mock("../MessageBubble", () => ({
  MessageBubble: ({ message, onDelete }: { message: Message; onDelete?: (id: string) => void }) => (
    <button type="button" onClick={() => onDelete?.(message.id)}>
      Delete {message.id}
    </button>
  ),
}));

function makeConversation(id: string, name: string): Conversation {
  return {
    id,
    participant_name: name,
    participant_id: `p-${id}`,
    participant_avatar: null,
    last_message: "",
    last_message_time: "2026-12-01T00:00:00Z",
    last_message_from: name,
    unread_count: 0,
    updated_time: "2026-12-01T00:00:00Z",
  };
}

describe("ConversationDetail unmount lifecycle", () => {
  beforeEach(() => {
    messagesState.messages = [];
    toastSpies.success.mockReset();
    toastSpies.error.mockReset();
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("revokes attachment preview object URLs when ConversationDetail unmounts on keyed switch", () => {
    const createObjectURL = vi.fn(() => "blob:preview-1");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const conv1 = makeConversation("conv-1", "Alice");
    const conv2 = makeConversation("conv-2", "Bob");

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <ConversationDetail key="acc-1:conv-1" conversation={conv1} socialAccountId="acc-1" pageId="page-1" />
      </QueryClientProvider>,
    );

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["img"], "photo.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [file] } });
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    rerender(
      <QueryClientProvider client={qc}>
        <ConversationDetail key="acc-1:conv-2" conversation={conv2} socialAccountId="acc-1" pageId="page-1" />
      </QueryClientProvider>,
    );

    expect(revokeObjectURL).toHaveBeenCalledWith("blob:preview-1");
  });

  it("still shows error toast if a pending send fails after switching chats unmounts the composer", async () => {
    let resolveFetch!: (response: Response) => void;
    const pendingFetch = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
    vi.stubGlobal("fetch", vi.fn(() => pendingFetch));

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const conv1 = makeConversation("conv-1", "Alice");
    const conv2 = makeConversation("conv-2", "Bob");

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <ConversationDetail key="acc-1:conv-1" conversation={conv1} socialAccountId="acc-1" pageId="page-1" />
      </QueryClientProvider>,
    );

    const textarea = screen.getByPlaceholderText(/type a message/i);
    fireEvent.change(textarea, { target: { value: "Hello Alice" } });
    const buttons = screen.getAllByRole("button");
    fireEvent.click(buttons[buttons.length - 1]);

    // Switch to another chat before the network call settles, unmounting conv-1's ConversationDetail.
    rerender(
      <QueryClientProvider client={qc}>
        <ConversationDetail key="acc-1:conv-2" conversation={conv2} socialAccountId="acc-1" pageId="page-1" />
      </QueryClientProvider>,
    );

    // Resolve with a non-retryable 400 error so callMessagingApi surfaces it immediately without retry backoff.
    resolveFetch(
      new Response(JSON.stringify({ error: "Meta API rejected send" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await waitFor(
      () => {
        expect(toastSpies.error).toHaveBeenCalledWith("Meta API rejected send");
      },
      { timeout: 3000 },
    );
  });

  it("still shows error toast if a pending delete fails after switching chats unmounts the composer", async () => {
    let resolveFetch!: (response: Response) => void;
    const pendingFetch = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
    vi.stubGlobal("fetch", vi.fn(() => pendingFetch));

    messagesState.messages = [
      {
        id: "msg-1",
        message: "Hello",
        from: { name: "Page", id: "page-1" },
        to: [],
        created_time: "2026-12-01T00:00:00Z",
        attachments: [],
      },
    ];

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const conv1 = makeConversation("conv-1", "Alice");
    const conv2 = makeConversation("conv-2", "Bob");

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <ConversationDetail key="acc-1:conv-1" conversation={conv1} socialAccountId="acc-1" pageId="page-1" />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Delete msg-1" }));

    // Switch to another chat before the delete settles, unmounting conv-1's ConversationDetail.
    rerender(
      <QueryClientProvider client={qc}>
        <ConversationDetail key="acc-1:conv-2" conversation={conv2} socialAccountId="acc-1" pageId="page-1" />
      </QueryClientProvider>,
    );

    resolveFetch(
      new Response(JSON.stringify({ error: "Meta API rejected delete" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await waitFor(
      () => {
        expect(toastSpies.error).toHaveBeenCalledWith("Meta API rejected delete");
      },
      { timeout: 3000 },
    );
  });
});
