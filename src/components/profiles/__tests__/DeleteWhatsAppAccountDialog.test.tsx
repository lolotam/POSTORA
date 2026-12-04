import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

const rpcMock = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: rpcMock,
  },
}));

const actualSummaryHook = vi.hoisted(() => ({
  current: undefined as typeof useWhatsAppSetupSummary | undefined,
}));
vi.mock("@/hooks/useWhatsAppSetupSummary", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useWhatsAppSetupSummary")>();
  actualSummaryHook.current = actual.useWhatsAppSetupSummary;
  return {
    useWhatsAppSetupSummary: vi.fn(),
  };
});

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
  const isError = overrides.isError ?? false;
  return {
    data,
    isLoading: false,
    isFetching: false,
    isError,
    isSuccess: data != null && !isError,
    fetchStatus: "idle",
    refetch: vi.fn().mockResolvedValue({ isError: false }),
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

function renderDialog(
  props: DeleteWhatsAppAccountDialogProps,
  queryDefaults?: { staleTime?: number },
) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, ...queryDefaults },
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
    client,
    rerender: (nextProps: DeleteWhatsAppAccountDialogProps) =>
      utils.rerender(<DeleteWhatsAppAccountDialog {...nextProps} />),
  };
}

/**
 * The confirm button once the active opening's summary query has succeeded.
 */
async function enabledConfirmButton() {
  const button = screen.getByRole("button", { name: /delete account/i });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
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

    const confirmBtn = await enabledConfirmButton();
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

    const confirmBtn = await enabledConfirmButton();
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

      fireEvent.click(await enabledConfirmButton());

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

    fireEvent.click(await enabledConfirmButton());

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

      fireEvent.click(await enabledConfirmButton());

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

    fireEvent.click(await enabledConfirmButton());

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

    fireEvent.click(await enabledConfirmButton());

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

    const confirmBtn = await enabledConfirmButton();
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

    const confirmBtn = await enabledConfirmButton();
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

  it("requests a positive openingKey when opened without calling refetch manually", () => {
    const refetch = vi.fn().mockResolvedValue({ isError: false });
    vi.mocked(useWhatsAppSetupSummary).mockReturnValue(summaryResult(mockSummaryData, { refetch }));

    const { rerender } = renderDialog({
      account: null,
      onCancel: vi.fn(),
      onConfirm: vi.fn().mockResolvedValue(undefined),
    });

    expect(useWhatsAppSetupSummary).toHaveBeenLastCalledWith(null, 0);

    rerender({
      account: sampleAccount,
      onCancel: vi.fn(),
      onConfirm: vi.fn().mockResolvedValue(undefined),
    });

    const lastCall = vi.mocked(useWhatsAppSetupSummary).mock.calls.at(-1);
    expect(lastCall?.[0]).toBe(sampleAccount.id);
    expect(lastCall?.[1]).toBeGreaterThan(0);
    expect(refetch).not.toHaveBeenCalled();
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

  it("disables confirm when a subsequent refetch is paused with cached data after opening settles, then enables once refetch completes", async () => {
    vi.mocked(useWhatsAppSetupSummary).mockReturnValue(
      summaryResult(
        { ...mockSummaryData, connectors: 2 },
        { isFetching: false, isError: false, fetchStatus: "idle" },
      ),
    );

    const onConfirm = vi.fn().mockResolvedValue(undefined);

    const { rerender } = renderDialog({
      account: sampleAccount,
      onCancel: vi.fn(),
      onConfirm,
    });

    await enabledConfirmButton();

    vi.mocked(useWhatsAppSetupSummary).mockReturnValue(
      summaryResult(
        { ...mockSummaryData, connectors: 2 },
        { isFetching: false, isError: false, fetchStatus: "paused" },
      ),
    );
    rerender({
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
    const enabledBtn = await enabledConfirmButton();
    expect(enabledBtn).not.toBeDisabled();

    fireEvent.click(enabledBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith("wa-acc-123");
  });

  it("allocates a strictly greater openingKey when reopening the same account", () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn().mockResolvedValue(undefined);

    vi.mocked(useWhatsAppSetupSummary).mockReturnValue(summaryResult(mockSummaryData));

    const { rerender } = renderDialog({
      account: sampleAccount,
      onCancel,
      onConfirm,
    });

    const firstKey = vi.mocked(useWhatsAppSetupSummary).mock.calls.at(-1)?.[1];
    expect(firstKey).toBeGreaterThan(0);

    // Rerendering with a fresh object for the same open account keeps the same openingKey.
    rerender({
      account: { ...sampleAccount },
      onCancel,
      onConfirm,
    });
    expect(vi.mocked(useWhatsAppSetupSummary).mock.calls.at(-1)?.[1]).toBe(firstKey);

    // Closing passes null, and reopening allocates a new monotonically increasing key.
    rerender({ account: null, onCancel, onConfirm });
    expect(vi.mocked(useWhatsAppSetupSummary).mock.calls.at(-1)?.[0]).toBeNull();

    vi.mocked(useWhatsAppSetupSummary).mockReturnValue(
      summaryResult(undefined, { isLoading: true, fetchStatus: "fetching" }),
    );
    rerender({ account: sampleAccount, onCancel, onConfirm });

    const secondCall = vi.mocked(useWhatsAppSetupSummary).mock.calls.at(-1);
    expect(secondCall?.[0]).toBe(sampleAccount.id);
    expect(secondCall?.[1]).toBeGreaterThan(firstKey!);
    expect(screen.getByRole("button", { name: /delete account/i })).toBeDisabled();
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

    const confirmBtn = await enabledConfirmButton();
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

  it("isolates free-text account names with bidi overrides from the LTR-isolated identifier", () => {
    const bidiName = "\u202EEvil Name";
    renderDialog({
      account: {
        id: "wa-acc-bidi",
        platform_username: bidiName,
        platform_user_id: "96597950350",
      },
      onCancel: vi.fn(),
      onConfirm: vi.fn().mockResolvedValue(undefined),
    });

    const dialog = screen.getByRole("alertdialog");
    const nameEl = dialog.querySelector("bdi");
    const idEl = dialog.querySelector('[dir="ltr"]');

    expect(nameEl).not.toBeNull();
    expect(nameEl?.textContent).toBe(bidiName);
    expect(idEl).not.toBeNull();
    expect(idEl?.textContent).toBe("96597950350");
    expect((idEl as HTMLElement).style.unicodeBidi).toBe("isolate");
    expect(nameEl?.contains(idEl)).toBe(false);
    expect(idEl?.contains(nameEl)).toBe(false);
  });
});

describe("DeleteWhatsAppAccountDialog with real QueryClient", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useWhatsAppSetupSummary).mockImplementation(actualSummaryHook.current!);
  });

  it("recovers when initial opening RPC fails and a recovery refetch succeeds before observer notifications flush", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: null, error: { message: "temporary RPC failure" } })
      .mockResolvedValueOnce({
        data: { ...mockSummaryData, connectors: 4, knowledge_sources: 7 },
        error: null,
      });

    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const { client } = renderDialog({
      account: sampleAccount,
      onCancel: vi.fn(),
      onConfirm,
    });

    expect(
      await screen.findByText("We couldn't load what is attached to this account. Try again later."),
    ).toBeInTheDocument();
    const deleteBtn = screen.getByRole("button", { name: /delete account/i });
    expect(deleteBtn).toBeDisabled();

    // Trigger recovery refetch and let it settle before notifyManager's setTimeout(0)
    // observer flush runs, skipping any intermediate fetching render.
    await act(async () => {
      await client.refetchQueries({ queryKey: ["whatsapp-setup-summary"] });
    });

    await waitFor(() => expect(deleteBtn).toBeEnabled());
    expect(
      screen.queryByText("We couldn't load what is attached to this account. Try again later."),
    ).not.toBeInTheDocument();
    expect(screen.getByText("4 connector")).toBeInTheDocument();
    expect(screen.getByText("7 knowledge sources")).toBeInTheDocument();
    expect(
      screen.getByText("The connectors attached to this account (4) are deleted with it."),
    ).toBeInTheDocument();

    fireEvent.click(deleteBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith("wa-acc-123");
  });

  it("isolates reopened openings with an empty cache so an earlier opening resolving late cannot enable Delete", async () => {
    const pendingRpcs: Array<{
      resolve: (value: { data: typeof mockSummaryData | null; error: unknown }) => void;
    }> = [];
    rpcMock.mockImplementation(
      () =>
        new Promise<{ data: typeof mockSummaryData | null; error: unknown }>((resolve) => {
          pendingRpcs.push({ resolve });
        }),
    );

    const onCancel = vi.fn();
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const { rerender } = renderDialog(
      { account: sampleAccount, onCancel, onConfirm },
      { staleTime: 5 * 60 * 1000 },
    );

    await waitFor(() => expect(rpcMock).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: /delete account/i })).toBeDisabled();

    // Close and reopen the same account while Opening A's RPC is still pending.
    rerender({ account: null, onCancel, onConfirm });
    rerender({ account: sampleAccount, onCancel, onConfirm });

    await waitFor(() => expect(rpcMock).toHaveBeenCalledTimes(2));
    const reopenedDeleteBtn = screen.getByRole("button", { name: /delete account/i });
    expect(reopenedDeleteBtn).toBeDisabled();

    // Resolve Opening A first; Opening B must remain disabled without showing Opening A's counts.
    await act(async () => {
      pendingRpcs[0].resolve({
        data: { ...mockSummaryData, connectors: 1, knowledge_sources: 2 },
        error: null,
      });
      await Promise.resolve();
    });

    expect(reopenedDeleteBtn).toBeDisabled();
    expect(screen.queryByText("1 connector")).not.toBeInTheDocument();
    expect(screen.queryByText("2 knowledge sources")).not.toBeInTheDocument();
    fireEvent.click(reopenedDeleteBtn);
    expect(onConfirm).not.toHaveBeenCalled();

    // Resolve Opening B; Delete enables with Opening B's counts.
    await act(async () => {
      pendingRpcs[1].resolve({
        data: { ...mockSummaryData, connectors: 3, knowledge_sources: 8 },
        error: null,
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(reopenedDeleteBtn).toBeEnabled());
    expect(screen.getByText("3 connector")).toBeInTheDocument();
    expect(screen.getByText("8 knowledge sources")).toBeInTheDocument();
    expect(
      screen.getByText("The connectors attached to this account (3) are deleted with it."),
    ).toBeInTheDocument();

    fireEvent.click(reopenedDeleteBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith("wa-acc-123");
  });

  it("allocates a fresh openingKey across dialog unmount and remount with the same QueryClient", async () => {
    let resolveSecondRpc!: (value: { data: typeof mockSummaryData | null; error: unknown }) => void;
    const secondRpcPromise = new Promise<{ data: typeof mockSummaryData | null; error: unknown }>((resolve) => {
      resolveSecondRpc = resolve;
    });

    rpcMock
      .mockResolvedValueOnce({
        data: { ...mockSummaryData, connectors: 1, knowledge_sources: 2 },
        error: null,
      })
      .mockReturnValueOnce(secondRpcPromise);

    const sharedClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: 5 * 60 * 1000 },
        mutations: { retry: false },
      },
    });
    const onConfirm = vi.fn().mockResolvedValue(undefined);

    const firstMount = render(
      <QueryClientProvider client={sharedClient}>
        <MemoryRouter>
          <DeleteWhatsAppAccountDialog
            account={sampleAccount}
            onCancel={vi.fn()}
            onConfirm={onConfirm}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /delete account/i })).toBeEnabled());
    expect(screen.getByText("1 connector")).toBeInTheDocument();
    firstMount.unmount();

    // Remount for the same accountId within the 5-minute staleTime on the same QueryClient.
    render(
      <QueryClientProvider client={sharedClient}>
        <MemoryRouter>
          <DeleteWhatsAppAccountDialog
            account={sampleAccount}
            onCancel={vi.fn()}
            onConfirm={onConfirm}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(rpcMock).toHaveBeenCalledTimes(2));
    const remountedDeleteBtn = screen.getByRole("button", { name: /delete account/i });
    expect(remountedDeleteBtn).toBeDisabled();
    expect(screen.queryByText("1 connector")).not.toBeInTheDocument();
    fireEvent.click(remountedDeleteBtn);
    expect(onConfirm).not.toHaveBeenCalled();

    await act(async () => {
      resolveSecondRpc({
        data: { ...mockSummaryData, connectors: 4, knowledge_sources: 9 },
        error: null,
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(remountedDeleteBtn).toBeEnabled());
    expect(screen.getByText("4 connector")).toBeInTheDocument();
    expect(screen.getByText("9 knowledge sources")).toBeInTheDocument();
  });
});
