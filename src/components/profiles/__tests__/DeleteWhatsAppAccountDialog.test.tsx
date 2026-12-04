import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useWhatsAppSetupSummary } from "@/hooks/useWhatsAppSetupSummary";
import {
  DeleteWhatsAppAccountDialog,
  type DeleteWhatsAppAccountDialogProps,
} from "../DeleteWhatsAppAccountDialog";

const translate = vi.hoisted(() => (
  key: string,
  fallback?: string | Record<string, unknown>,
  options?: Record<string, unknown>,
) => {
  const template = typeof fallback === "string" ? fallback : key;
  const vars = typeof fallback === "string" ? options : fallback;
  if (!vars || typeof vars !== "object") return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? ""));
});

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: translate }) }));

vi.mock("@/hooks/useWhatsAppSetupSummary", () => ({
  useWhatsAppSetupSummary: vi.fn(),
}));

const mockSummaryData = {
  agent_config: 1,
  connectors: 0,
  connector_links: 0,
  store_bindings: 1,
  knowledge_sources: 5,
  test_cases: 0,
  waitlist: 0,
  templates: 0,
  partner_keys_primary: 0,
  partner_key_links: 0,
  partner_webhooks: 0,
  n8n_subscriptions: 0,
  scheduled_messages: 0,
  automation_handlers: [],
};

function summaryResult(
  data: typeof mockSummaryData | undefined,
  overrides: Partial<ReturnType<typeof useWhatsAppSetupSummary>> = {},
) {
  return {
    data,
    isLoading: false,
    isFetching: false,
    isError: false,
    fetchStatus: "idle",
    refetch: vi.fn(),
    ...overrides,
  } as unknown as ReturnType<typeof useWhatsAppSetupSummary>;
}

const sampleAccount = {
  id: "wa-acc-123",
  platform_username: "xsellpoint",
  platform_user_id: "96597950350",
};

const IN_USE_TEXT =
  "A record Postora has to keep still points at this account. Contact support to remove it.";
const NOT_ALLOWED_TEXT =
  "Only the person who connected this account can delete it, and they need the admin role in the workspace. Ask the workspace owner to make you an admin.";
const NOT_CONNECTOR_TEXT =
  "Only the person who connected this account can delete it.";
const REMOTE_LOGOUT_TEXT =
  "This number is still linked on your phone. Remove the linked device in WhatsApp on your phone, then delete the account again.";
const BUSY_TEXT =
  "This number is busy with another action right now. Wait a minute and try again.";
const INSTANCE_REMOVAL_TEXT =
  "This WhatsApp number's connection could not be removed. Try again in a minute.";
const CONNECTORS_DELETED_TEXT =
  "The connectors attached to this account (2) are deleted with it.";

function renderDialog(props: DeleteWhatsAppAccountDialogProps) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  const Wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  );

  const utils = render(<DeleteWhatsAppAccountDialog {...props} />, {
    wrapper: Wrapper,
  });

  return {
    ...utils,
    rerender: (nextProps: DeleteWhatsAppAccountDialogProps) =>
      utils.rerender(<DeleteWhatsAppAccountDialog {...nextProps} />),
  };
}

describe("DeleteWhatsAppAccountDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useWhatsAppSetupSummary).mockReturnValue(summaryResult(mockSummaryData));
  });

  it("renders nothing when account is null", () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn().mockResolvedValue(undefined);

    const { container } = renderDialog({
      account: null,
      onCancel,
      onConfirm,
    });

    expect(
      screen.queryByText(/This permanently deletes the account and its AI agent setup/i),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(container.textContent).toBe("");
  });

  it("renders warning, account name, summary lines, and WhatsApp page link when account is set", () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    vi.mocked(useWhatsAppSetupSummary).mockReturnValue(summaryResult({ ...mockSummaryData, connectors: 1 }));

    renderDialog({
      account: sampleAccount,
      onCancel,
      onConfirm,
    });

    expect(
      screen.getByText(/This permanently deletes the account and its AI agent setup/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/xsellpoint/i)).toBeInTheDocument();

    expect(screen.getByText("AI agent settings")).toBeInTheDocument();
    expect(screen.getByText("1 connector")).toBeInTheDocument();
    expect(screen.getByText("1 store webhook")).toBeInTheDocument();
    expect(screen.getByText("5 knowledge sources")).toBeInTheDocument();

    const link = screen.getByRole("link", {
      name: /Disconnect it on the WhatsApp page instead/i,
    });
    expect(link).toBeInTheDocument();
    expect(link).toHaveAttribute("href", "/messaging/whatsapp/setup");
  });

  it("calls onConfirm once with account id on confirm, and calls onCancel on cancel", async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn().mockResolvedValue(undefined);

    renderDialog({
      account: sampleAccount,
      onCancel,
      onConfirm,
    });

    const confirmBtn = screen.getByRole("button", { name: /delete account/i });
    fireEvent.click(confirmBtn);

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith("wa-acc-123");

    const cancelBtn = screen.getByRole("button", { name: /cancel/i });
    fireEvent.click(cancelBtn);

    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("shows the in-use text and stays open when onConfirm rejects with code blocked_by_records", async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn().mockRejectedValue({ code: "blocked_by_records" });

    renderDialog({
      account: sampleAccount,
      onCancel,
      onConfirm,
    });

    const confirmBtn = screen.getByRole("button", { name: /delete account/i });
    fireEvent.click(confirmBtn);

    expect(await screen.findByText(IN_USE_TEXT)).toBeInTheDocument();

    expect(
      screen.getByText(/This permanently deletes the account and its AI agent setup/i),
    ).toBeInTheDocument();
  });

  it.each([
    ["requires_admin", NOT_ALLOWED_TEXT],
    ["requires_connector", NOT_CONNECTOR_TEXT],
  ])(
    "shows who can delete the account and stays open when onConfirm rejects with code %s",
    async (code, expectedText) => {
      const onConfirm = vi.fn().mockRejectedValue({ code });

      renderDialog({
        account: sampleAccount,
        onCancel: vi.fn(),
        onConfirm,
      });

      fireEvent.click(screen.getByRole("button", { name: /delete account/i }));

      expect(await screen.findByText(expectedText)).toBeInTheDocument();
      expect(
        screen.getByText(/This permanently deletes the account and its AI agent setup/i),
      ).toBeInTheDocument();
    },
  );

  it("tells the user the phone session is still linked and stays open when onConfirm rejects with code remote_logout_unconfirmed", async () => {
    const onConfirm = vi.fn().mockRejectedValue({ code: "remote_logout_unconfirmed" });

    renderDialog({
      account: sampleAccount,
      onCancel: vi.fn(),
      onConfirm,
    });

    fireEvent.click(screen.getByRole("button", { name: /delete account/i }));

    expect(await screen.findByText(REMOTE_LOGOUT_TEXT)).toBeInTheDocument();
    expect(
      screen.getByText(/This permanently deletes the account and its AI agent setup/i),
    ).toBeInTheDocument();
  });

  it.each([
    ["account_busy", BUSY_TEXT],
    ["instance_removal_failed", INSTANCE_REMOVAL_TEXT],
  ])(
    "tells the owner why the delete was refused with %s and stays open, so the same delete can be retried",
    async (code, expectedText) => {
      // Nothing is wrong with the account in either case: another change to it is still
      // running, or the provider still holds its instance. The dialog stays open and the
      // same delete works a minute later.
      const onConfirm = vi.fn().mockRejectedValue({ code });

      renderDialog({
        account: sampleAccount,
        onCancel: vi.fn(),
        onConfirm,
      });

      fireEvent.click(screen.getByRole("button", { name: /delete account/i }));

      expect(await screen.findByText(expectedText)).toBeInTheDocument();
      expect(
        screen.getByText(/This permanently deletes the account and its AI agent setup/i),
      ).toBeInTheDocument();
    },
  );

  it("does not treat a raw 23503 as the in-use answer any more: only the server code counts", async () => {
    const onConfirm = vi.fn().mockRejectedValue({ code: "23503" });

    renderDialog({
      account: sampleAccount,
      onCancel: vi.fn(),
      onConfirm,
    });

    fireEvent.click(screen.getByRole("button", { name: /delete account/i }));

    expect(await screen.findByText("The account could not be deleted. Try again.")).toBeInTheDocument();
  });

  it("warns how many connectors go with the account and still deletes it", async () => {
    vi.mocked(useWhatsAppSetupSummary).mockReturnValue(summaryResult({ ...mockSummaryData, connectors: 2 }));
    const onConfirm = vi.fn().mockResolvedValue(undefined);

    renderDialog({
      account: sampleAccount,
      onCancel: vi.fn(),
      onConfirm,
    });

    fireEvent.click(screen.getByRole("button", { name: /delete account/i }));

    expect(screen.getByText(CONNECTORS_DELETED_TEXT)).toBeInTheDocument();
    expect(onConfirm).toHaveBeenCalledWith("wa-acc-123");
  });

  it("shows generic error text and stays open when onConfirm rejects with another error", async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn().mockRejectedValue(new Error("unexpected error"));

    renderDialog({
      account: sampleAccount,
      onCancel,
      onConfirm,
    });

    const confirmBtn = screen.getByRole("button", { name: /delete account/i });
    fireEvent.click(confirmBtn);

    expect(
      await screen.findByText("The account could not be deleted. Try again."),
    ).toBeInTheDocument();

    expect(
      screen.getByText(/This permanently deletes the account and its AI agent setup/i),
    ).toBeInTheDocument();
  });

  it("disables the confirm button while onConfirm is pending and ignores a second click", async () => {
    let finish: () => void = () => {};
    const pendingPromise = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const onConfirm = vi.fn().mockReturnValue(pendingPromise);

    renderDialog({
      account: sampleAccount,
      onCancel: vi.fn(),
      onConfirm,
    });

    const confirmBtn = screen.getByRole("button", { name: /delete account/i });
    expect(confirmBtn).not.toBeDisabled();

    fireEvent.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);

    expect(confirmBtn).toBeDisabled();

    fireEvent.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);

    finish();
  });

  it("disables the confirm button while setup summary is loading and does not call onConfirm on click", () => {
    vi.mocked(useWhatsAppSetupSummary).mockReturnValue(
      summaryResult(undefined, { isLoading: true, fetchStatus: "fetching" }),
    );

    const onConfirm = vi.fn().mockResolvedValue(undefined);

    renderDialog({
      account: sampleAccount,
      onCancel: vi.fn(),
      onConfirm,
    });

    const confirmBtn = screen.getByRole("button", { name: /delete account/i });
    expect(confirmBtn).toBeDisabled();

    fireEvent.click(confirmBtn);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("refetches the connector count exactly once when the dialog opens", () => {
    const refetch = vi.fn();
    vi.mocked(useWhatsAppSetupSummary).mockReturnValue(summaryResult(mockSummaryData, { refetch }));

    renderDialog({
      account: sampleAccount,
      onCancel: vi.fn(),
      onConfirm: vi.fn().mockResolvedValue(undefined),
    });

    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("disables the confirm button while the connector count is being refetched", () => {
    vi.mocked(useWhatsAppSetupSummary).mockReturnValue(
      summaryResult(mockSummaryData, { isFetching: true, fetchStatus: "fetching" }),
    );

    const onConfirm = vi.fn().mockResolvedValue(undefined);

    renderDialog({
      account: sampleAccount,
      onCancel: vi.fn(),
      onConfirm,
    });

    const confirmBtn = screen.getByRole("button", { name: /delete account/i });
    expect(confirmBtn).toBeDisabled();

    fireEvent.click(confirmBtn);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("disables confirm when opening refetch is paused with cached data, then enables once refetch completes", () => {
    vi.mocked(useWhatsAppSetupSummary).mockReturnValue(
      summaryResult(
        { ...mockSummaryData, connectors: 2 },
        { isFetching: false, isError: false, fetchStatus: "paused" },
      ),
    );

    const onConfirm = vi.fn().mockResolvedValue(undefined);

    const { rerender } = renderDialog({
      account: sampleAccount,
      onCancel: vi.fn(),
      onConfirm,
    });

    const confirmBtn = screen.getByRole("button", { name: /delete account/i });
    expect(confirmBtn).toBeDisabled();

    fireEvent.click(confirmBtn);
    expect(onConfirm).not.toHaveBeenCalled();

    vi.mocked(useWhatsAppSetupSummary).mockReturnValue(
      summaryResult(
        { ...mockSummaryData, connectors: 3 },
        { isFetching: false, isError: false, fetchStatus: "idle" },
      ),
    );
    rerender({
      account: sampleAccount,
      onCancel: vi.fn(),
      onConfirm,
    });

    expect(
      screen.getByText("The connectors attached to this account (3) are deleted with it."),
    ).toBeInTheDocument();
    const enabledBtn = screen.getByRole("button", { name: /delete account/i });
    expect(enabledBtn).not.toBeDisabled();

    fireEvent.click(enabledBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith("wa-acc-123");
  });

  it("disables confirm button and shows warning message when setup summary query fails", () => {
    vi.mocked(useWhatsAppSetupSummary).mockReturnValue(summaryResult(undefined, { isError: true }));

    const onConfirm = vi.fn().mockResolvedValue(undefined);

    renderDialog({
      account: sampleAccount,
      onCancel: vi.fn(),
      onConfirm,
    });

    const confirmBtn = screen.getByRole("button", { name: /delete account/i });
    expect(confirmBtn).toBeDisabled();

    expect(
      screen.getByText("We couldn't load what is attached to this account. Try again later."),
    ).toBeInTheDocument();

    fireEvent.click(confirmBtn);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("disables confirm when the refetch fails even though cached data is on screen", () => {
    // Cached data is still displayed, but the refetch that would prove it current
    // failed: the count the user reads is unproven, so nobody may confirm a delete
    // against it.
    vi.mocked(useWhatsAppSetupSummary).mockReturnValue(
      summaryResult(mockSummaryData, { isError: true }),
    );

    const onConfirm = vi.fn().mockResolvedValue(undefined);

    renderDialog({
      account: sampleAccount,
      onCancel: vi.fn(),
      onConfirm,
    });

    const confirmBtn = screen.getByRole("button", { name: /delete account/i });
    expect(confirmBtn).toBeDisabled();

    expect(
      screen.getByText("We couldn't load what is attached to this account. Try again later."),
    ).toBeInTheDocument();

    fireEvent.click(confirmBtn);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("clears error text when re-rendered with null account and then a different account", async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn().mockRejectedValue(new Error("unexpected error"));

    const { rerender } = renderDialog({
      account: sampleAccount,
      onCancel,
      onConfirm,
    });

    const confirmBtn = screen.getByRole("button", { name: /delete account/i });
    fireEvent.click(confirmBtn);

    expect(
      await screen.findByText("The account could not be deleted. Try again."),
    ).toBeInTheDocument();

    rerender({
      account: null,
      onCancel,
      onConfirm,
    });

    expect(
      screen.queryByText("The account could not be deleted. Try again."),
    ).not.toBeInTheDocument();

    rerender({
      account: {
        id: "wa-acc-999",
        platform_username: "otheraccount",
        platform_user_id: "96599999999",
      },
      onCancel,
      onConfirm,
    });

    expect(screen.getByText(/otheraccount/i)).toBeInTheDocument();
    expect(
      screen.queryByText("The account could not be deleted. Try again."),
    ).not.toBeInTheDocument();
  });
});
