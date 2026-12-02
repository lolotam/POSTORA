import { MemoryRouter } from "react-router-dom";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Setup from "@/pages/whatsapp/Setup";

const messagingState = vi.hoisted(() => ({
  isLoading: false,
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
    isError: false,
  }),
}));

vi.mock("@/components/messaging/WebhookManager", () => ({ WebhookManager: () => <div>Webhooks</div> }));
vi.mock("@/components/messaging/WhatsAppSetup", () => ({ WhatsAppSetup: () => <div>WhatsAppSetup</div> }));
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
  });

  it("targets the explicit ?account=<id> across Connect and Diagnostics when active", async () => {
    render(
      <MemoryRouter initialEntries={["/messaging/whatsapp/setup?account=acc-wa-1"]}>
        <Setup />
      </MemoryRouter>,
    );

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByTestId("bring-over-banner")).toHaveTextContent("acc-wa-1");

    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
    expect(await screen.findByTestId("wa-diagnostics")).toHaveTextContent("acc-wa-1");
  });

  it("shows a clear unavailable message instead of selecting another number when explicit ?account=<id> is missing or inactive", () => {
    render(
      <MemoryRouter initialEntries={["/messaging/whatsapp/setup?account=acc-disconnected"]}>
        <Setup />
      </MemoryRouter>,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      "The requested WhatsApp number is unavailable or no longer active.",
    );
    expect(screen.queryByTestId("bring-over-banner")).not.toBeInTheDocument();
    expect(screen.queryByTestId("wa-diagnostics")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View all WhatsApp setup" })).toHaveAttribute(
      "href",
      "/messaging/whatsapp/setup",
    );
  });

  it("uses default most-recent selection when no ?account= param is passed", async () => {
    render(
      <MemoryRouter initialEntries={["/messaging/whatsapp/setup"]}>
        <Setup />
      </MemoryRouter>,
    );

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByTestId("bring-over-banner")).toHaveTextContent("acc-wa-2");

    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
    expect(await screen.findByTestId("wa-diagnostics")).toHaveTextContent("acc-wa-1");
  });
});
