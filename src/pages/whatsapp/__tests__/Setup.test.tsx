import { MemoryRouter, useNavigate } from "react-router-dom";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Setup from "@/pages/whatsapp/Setup";

const messagingState = vi.hoisted(() => ({
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
  accounts: [
    {
      id: "acc-wa-1",
      platform: "whatsapp",
      platform_user_id: "wa-phone-1",
      platform_username: "Main Number",
      connected_at: "2026-02-01T00:00:00Z",
    },
    {
      id: "acc-wa-2",
      platform: "whatsapp",
      platform_user_id: "wa-phone-2",
      platform_username: "Other Brand Number",
      connected_at: "2026-03-01T00:00:00Z",
    },
  ],
}));

vi.mock("@/hooks/useMessaging", () => ({
  useMessagingAccounts: () => ({
    accounts: messagingState.accounts,
    isLoading: messagingState.isLoading,
    isError: messagingState.isError,
    refetch: messagingState.refetch,
  }),
}));

vi.mock("@/hooks/useWhatsAppConnect", () => ({
  useWhatsAppDisconnect: () => ({
    mutateAsync: vi.fn().mockResolvedValue({ success: true }),
    isPending: false,
  }),
}));

vi.mock("@/components/messaging/WebhookManager", () => ({ WebhookManager: () => <div>Webhooks</div> }));
vi.mock("@/components/messaging/WhatsAppSetup", async () => {
  const React = await import("react");
  return {
    WhatsAppSetup: ({
      connectedAccounts,
      focusedAccountId,
      onSwitchDisconnect,
    }: {
      connectedAccounts: Array<{ id: string }>;
      focusedAccountId?: string | null;
      onSwitchDisconnect?: (accountId: string) => void;
    }) => {
      const [dialogOpen, setDialogOpen] = React.useState(false);
      return (
        <div data-testid="wa-setup">
          <span>{`${focusedAccountId ?? "all"}:${connectedAccounts.map((a) => a.id).join(",")}`}</span>
          <button type="button" onClick={() => setDialogOpen(true)}>
            Open confirmation
          </button>
          {dialogOpen && <span>Confirmation open</span>}
          {onSwitchDisconnect && (
            <button
              type="button"
              onClick={() => onSwitchDisconnect(focusedAccountId ?? connectedAccounts[0]?.id ?? "")}
            >
              Finish switch disconnect
            </button>
          )}
        </div>
      );
    },
  };
});
vi.mock("@/components/dashboard/UndeliveredStoreOrdersBanner", () => ({ UndeliveredStoreOrdersBanner: () => null }));
vi.mock("@/components/whatsapp/WhatsAppPageHeader", () => ({
  WhatsAppPageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock("@/components/messaging/BringOverSetupBanner", () => ({
  BringOverSetupBanner: ({ activeAccount }: { activeAccount: { id: string } }) => (
    <div data-testid="bring-over-banner">{activeAccount.id}</div>
  ),
}));
vi.mock("@/components/messaging/WhatsAppDiagnostics", () => ({
  WhatsAppDiagnostics: ({ socialAccountId }: { socialAccountId: string }) => (
    <div data-testid="wa-diagnostics">{socialAccountId}</div>
  ),
}));

describe("WhatsApp Setup ?account= targeting", () => {
  beforeEach(() => {
    messagingState.isLoading = false;
    messagingState.isError = false;
    messagingState.refetch.mockReset();
  });

  it("targets the explicit ?account=<id> across Connect and Diagnostics when active", async () => {
    render(
      <MemoryRouter initialEntries={["/messaging/whatsapp/setup?account=acc-wa-1"]}>
        <Setup />
      </MemoryRouter>,
    );

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByTestId("bring-over-banner")).toHaveTextContent("acc-wa-1");
    expect(screen.getByTestId("wa-setup")).toHaveTextContent("acc-wa-1:acc-wa-1");

    await userEvent.click(screen.getByRole("tab", { name: "Webhooks" }));
    expect(screen.getByText("Webhooks apply to your whole WhatsApp workspace.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Clear account filter" })).toHaveAttribute(
      "href",
      "/messaging/whatsapp/setup?tab=webhooks",
    );

    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
    expect(await screen.findByTestId("wa-diagnostics")).toHaveTextContent("acc-wa-1");

    // Switching mode clears ?account= on disconnect so the number stays accessible in reconnect list
    await userEvent.click(screen.getByRole("tab", { name: "Connect" }));
    await userEvent.click(screen.getByRole("button", { name: "Finish switch disconnect" }));
    await waitFor(() => {
      expect(screen.getByTestId("wa-setup")).toHaveTextContent("all:acc-wa-1,acc-wa-2");
    });
  });

  it.each(["acc-disconnected", "", "   "])(
    "shows unavailable recovery card without falling back for invalid ?account=%s",
    (paramValue) => {
      render(
        <MemoryRouter initialEntries={[`/messaging/whatsapp/setup?account=${encodeURIComponent(paramValue)}`]}>
          <Setup />
        </MemoryRouter>,
      );

      expect(screen.getByRole("alert")).toHaveTextContent(
        "The requested WhatsApp number is unavailable or no longer active.",
      );
      expect(screen.queryByTestId("bring-over-banner")).not.toBeInTheDocument();
      expect(screen.queryByTestId("wa-setup")).not.toBeInTheDocument();
      expect(screen.queryByTestId("wa-diagnostics")).not.toBeInTheDocument();
      expect(screen.getByRole("link", { name: "View all WhatsApp setup" })).toHaveAttribute(
        "href",
        "/messaging/whatsapp/setup",
      );
    },
  );

  it("shows loading state and retryable error state before mounting Setup tabs when ?account= is explicit", async () => {
    messagingState.isLoading = true;
    const { rerender } = render(
      <MemoryRouter initialEntries={["/messaging/whatsapp/setup?account=acc-wa-1"]}>
        <Setup />
      </MemoryRouter>,
    );

    expect(screen.getByRole("status")).toHaveTextContent("Loading WhatsApp account...");
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();

    messagingState.isLoading = false;
    messagingState.isError = true;
    rerender(
      <MemoryRouter initialEntries={["/messaging/whatsapp/setup?account=acc-wa-1"]}>
        <Setup />
      </MemoryRouter>,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not verify the requested WhatsApp number. Please try again.",
    );
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(messagingState.refetch).toHaveBeenCalledTimes(1);
  });

  it("uses default most-recent selection when no ?account= param is passed", async () => {
    render(
      <MemoryRouter initialEntries={["/messaging/whatsapp/setup"]}>
        <Setup />
      </MemoryRouter>,
    );

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByTestId("bring-over-banner")).toHaveTextContent("acc-wa-2");
    expect(screen.getByTestId("wa-setup")).toHaveTextContent("all:acc-wa-1,acc-wa-2");

    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
    expect(await screen.findByTestId("wa-diagnostics")).toHaveTextContent("acc-wa-1");
  });

  it("remounts WhatsAppSetup when ?account= changes between numbers so stale dialog state resets", async () => {
    function AccountSwitcher() {
      const navigate = useNavigate();
      return (
        <button type="button" onClick={() => navigate("/messaging/whatsapp/setup?account=acc-wa-2")}>
          Switch to second number
        </button>
      );
    }

    render(
      <MemoryRouter initialEntries={["/messaging/whatsapp/setup?account=acc-wa-1"]}>
        <AccountSwitcher />
        <Setup />
      </MemoryRouter>,
    );

    expect(screen.getByTestId("wa-setup")).toHaveTextContent("acc-wa-1:acc-wa-1");
    await userEvent.click(screen.getByRole("button", { name: "Open confirmation" }));
    expect(screen.getByText("Confirmation open")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Switch to second number" }));
    expect(screen.getByTestId("wa-setup")).toHaveTextContent("acc-wa-2:acc-wa-2");
    expect(screen.queryByText("Confirmation open")).not.toBeInTheDocument();
  });
});
