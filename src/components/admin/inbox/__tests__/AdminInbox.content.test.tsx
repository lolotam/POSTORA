import { forwardRef } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InboxMessage } from "@/hooks/useAdminInbox";
import { AdminInbox } from "../AdminInbox";

const { invoke, refetch } = vi.hoisted(() => ({ invoke: vi.fn(), refetch: vi.fn() }));
let messages: InboxMessage[];

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    functions: { invoke },
    from: (table: string) => {
      if (table !== "email_drafts") throw new Error(`Unexpected table: ${table}`);
      return { select: async () => ({ count: 0, error: null }) };
    },
  },
}));

vi.mock("@/hooks/useAdminInbox", () => ({
  useAdminInbox: () => ({
    messages,
    unreadCount: 0,
    isLoading: false,
    isRefetching: false,
    refetch,
  }),
}));

vi.mock("sonner", () => ({ toast: { warning: vi.fn(), success: vi.fn(), error: vi.fn() } }));
vi.mock("../ComposeEmail", () => ({ ComposeEmail: forwardRef(() => null) }));
vi.mock("../DraftsManager", () => ({ DraftsManager: () => null }));
vi.mock("../ScheduledEmailsManager", () => ({ ScheduledEmailsManager: () => null }));
vi.mock("../TestEmailButton", () => ({ TestEmailButton: () => null }));

const providerId = "4ef9a417-02e9-4d39-ad75-9611e0fcc33c";
const recoveryReceipt = {
  data: {
    success: true,
    fetched: { body: true, bodyLength: 0, hasHtml: true, attachments: 0, attachments_failed: 0 },
  },
  error: null,
};

function email(number: number, overrides: Partial<InboxMessage> = {}): InboxMessage {
  return {
    id: `c92200ab-4bd0-414d-9e7a-${String(number).padStart(12, "0")}`,
    from_email: `sender-${number}@example.test`,
    to_email: "inbox@example.test",
    subject: `Conversation ${number}`,
    body: null,
    html_body: null,
    direction: "inbound",
    status: "received",
    is_read: true,
    admin_id: null,
    resend_id: providerId,
    reply_to_id: null,
    thread_id: null,
    message_type: "email",
    attachments: [],
    metadata: null,
    created_at: `2027-01-01T00:00:0${number}Z`,
    updated_at: `2027-01-01T00:00:0${number}Z`,
    ...overrides,
  };
}

function renderInbox(initialMessages: InboxMessage[]) {
  messages = initialMessages;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = () => (
    <QueryClientProvider client={queryClient}>
      <AdminInbox />
    </QueryClientProvider>
  );
  const { rerender } = render(view());
  return (freshMessages: InboxMessage[]) => {
    messages = freshMessages;
    rerender(view());
  };
}

function conversation(name: RegExp) {
  return screen.getByRole("button", { name });
}

function recoveryButton() {
  return screen.getByRole("button", { name: "Fetch content" });
}

function noRecoveryButton() {
  expect(screen.queryByRole("button", { name: "Fetch content" })).not.toBeInTheDocument();
}

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(recoveryReceipt);
  refetch.mockReset().mockImplementation(async () => ({ data: messages, error: null }));
});

describe("AdminInbox message content", () => {
  it("shows sanitized HTML-only text in the list and the collapsed message", () => {
    const subject = "HTML-only conversation";
    const html = (label: string) =>
      `<style>.hidden-marker { color: red }</style><p><strong>${label}</strong> &amp; text</p>` +
      `<img src="https://example.test/preview.png" alt="${label} image">`;
    renderInbox([
      email(1, { subject, thread_id: "html-thread", html_body: html("Older HTML") }),
      email(2, { subject, thread_id: "html-thread", html_body: html("Latest HTML") }),
    ]);

    const row = conversation(/HTML-only conversation/);
    expect(within(row).getByText("Latest HTML & text")).toBeInTheDocument();
    expect(row).not.toHaveTextContent("hidden-marker");
    expect(row.querySelector("img, style, strong")).toBeNull();

    fireEvent.click(row);
    const collapsed = screen.getByRole("button", { name: /sender-1@example\.test/, expanded: false });
    expect(within(collapsed).getByText("Older HTML & text")).toBeInTheDocument();
    expect(collapsed).not.toHaveTextContent("hidden-marker");
    expect(collapsed.querySelector("img, style, strong")).toBeNull();
    expect(screen.queryByRole("img", { name: "Older HTML image" })).not.toBeInTheDocument();
    noRecoveryButton();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("recovers only the clicked expanded message and renders fresh content without reopening", async () => {
    const missing = email(1, { subject: "Recovery conversation", thread_id: "recovery-thread" });
    const newer = email(2, { thread_id: "recovery-thread", body: "Newer reply already present" });
    const fresh = [{ ...missing, html_body: "<p>Recovered message body</p>" }, { ...newer }];
    const updateMessages = renderInbox([missing, newer]);
    refetch.mockResolvedValueOnce({ data: fresh, error: null });

    noRecoveryButton();
    fireEvent.click(conversation(/Recovery conversation/));
    noRecoveryButton();
    fireEvent.click(screen.getByRole("button", { name: /sender-1@example\.test/, expanded: false }));
    expect(invoke).not.toHaveBeenCalled();
    expect(refetch).not.toHaveBeenCalled();

    const search = screen.getByPlaceholderText("Search by sender, subject, or content...");
    fireEvent.change(search, { target: { value: "no matching conversation" } });
    expect(screen.queryByRole("button", { name: /Recovery conversation/ })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Recovery conversation" })).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(recoveryButton());
    });
    expect(invoke).toHaveBeenCalledExactlyOnceWith("fetch-email-content", { body: { messageId: missing.id } });
    expect(refetch).toHaveBeenCalledTimes(1);
    updateMessages(fresh);

    expect(screen.getByText("Recovered message body")).toBeVisible();
    noRecoveryButton();

    updateMessages([]);
    expect(screen.queryByRole("heading", { name: "Recovery conversation" })).not.toBeInTheDocument();
  });

  it("selects a filtered outbound reply separately from the standalone inbound original", () => {
    const original = email(1, { subject: "Inbound original", body: "Original inbound body" });
    const reply = email(2, {
      subject: "Outbound follow-up",
      body: "Outbound reply body",
      direction: "outbound",
      status: "sent",
      thread_id: original.id,
      reply_to_id: original.id,
    });
    renderInbox([original, reply]);

    const search = screen.getByPlaceholderText("Search by sender, subject, or content...");
    fireEvent.change(search, { target: { value: reply.subject } });
    expect(screen.queryByRole("button", { name: /Inbound original/ })).not.toBeInTheDocument();
    fireEvent.click(conversation(/Outbound follow-up/));

    expect(screen.getByRole("heading", { name: reply.subject })).toBeVisible();
    expect(screen.getByText("Outbound reply body", { selector: "pre" })).toBeVisible();
    expect(screen.queryByText("Original inbound body")).not.toBeInTheDocument();
    expect(screen.getByText("1 message", { exact: true })).toBeVisible();

    fireEvent.change(search, { target: { value: original.subject } });
    fireEvent.click(conversation(/Inbound original/));

    expect(screen.getByRole("heading", { name: original.subject })).toBeVisible();
    expect(screen.getByText("Original inbound body", { selector: "pre" })).toBeVisible();
    expect(screen.queryByText("Outbound reply body")).not.toBeInTheDocument();
  });

  it("warns when only some attachments are recovered and the message still has no body", async () => {
    const missing = email(1);
    renderInbox([missing]);
    invoke.mockResolvedValueOnce({
      data: {
        success: true,
        fetched: { body: false, bodyLength: 0, hasHtml: false, attachments: 1, attachments_failed: 1 },
      },
      error: null,
    });
    refetch.mockResolvedValueOnce({
      data: [{ ...missing, attachments: [{ id: "recovered", filename: "recovered.pdf" }] }],
      error: null,
    });
    vi.mocked(toast.warning).mockClear();

    fireEvent.click(conversation(/Conversation 1/));
    fireEvent.click(recoveryButton());

    await waitFor(() => {
      expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
        "Some attachments were recovered. Others failed, and no message body was available.",
      );
    });
    expect(invoke).toHaveBeenCalledExactlyOnceWith("fetch-email-content", { body: { messageId: missing.id } });
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["outbound email", { direction: "outbound" }],
    ["inbound email without a provider reference", { resend_id: null }],
    ["inbound non-email", { message_type: "contact" }],
  ] satisfies Array<[string, Partial<InboxMessage>]>)("does not offer recovery for %s", (_label, overrides) => {
    renderInbox([email(1, overrides)]);
    fireEvent.click(conversation(/Conversation 1/));

    expect(screen.getByRole("button", { expanded: true, name: /example\.test/ })).toBeInTheDocument();
    noRecoveryButton();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("keeps the newly selected conversation open after a late recovery result", async () => {
    let completeRefetch!: (result: { data: InboxMessage[]; error: null }) => void;
    const pending = new Promise<{ data: InboxMessage[]; error: null }>((resolve) => {
      completeRefetch = resolve;
    });
    const first = email(1);
    const second = email(2, { body: "Second thread body" });
    const updateMessages = renderInbox([first, second]);
    refetch.mockReturnValueOnce(pending);

    fireEvent.click(conversation(/Conversation 1/));
    await act(async () => {
      fireEvent.click(recoveryButton());
    });
    expect(refetch).toHaveBeenCalledTimes(1);
    fireEvent.click(conversation(/Conversation 2/));
    expect(screen.getByRole("heading", { name: "Conversation 2" })).toBeInTheDocument();

    const fresh = [{ ...first, html_body: "<p>Late recovered body</p>" }, { ...second }];
    await act(async () => {
      completeRefetch({ data: fresh, error: null });
      updateMessages(fresh);
    });

    expect(screen.getByRole("heading", { name: "Conversation 2" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Conversation 1" })).not.toBeInTheDocument();
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
