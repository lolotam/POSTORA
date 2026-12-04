import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Setup from "@/pages/whatsapp/Setup";
import type { MessagingAccount } from "@/hooks/useMessaging";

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

vi.mock("@/i18n", () => ({}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: translate }),
  Trans: ({ children }: { children: React.ReactNode }) => children,
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ toast: toastSpy }));

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    functions: { invoke: invokeMock },
  },
}));

const messagingState = vi.hoisted(() => ({
  accounts: [] as MessagingAccount[],
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
}));

vi.mock("@/hooks/useMessaging", () => ({
  useMessagingAccounts: () => ({
    accounts: messagingState.accounts,
    isLoading: messagingState.isLoading,
    isError: messagingState.isError,
    refetch: messagingState.refetch,
  }),
}));

vi.mock("@/hooks/useReconnectableWhatsApp", () => ({
  useReconnectableWhatsApp: () => ({ data: [], isLoading: false }),
}));
vi.mock("@/hooks/useReconnectableQrAccounts", () => ({
  useReconnectableQrAccounts: () => ({ data: [], isLoading: false, isError: false, refetch: vi.fn() }),
}));
vi.mock("@/hooks/useDeleteDisconnectedWhatsApp", () => ({
  DELETE_ACCOUNT_BUSY: "account_busy",
  DELETE_BLOCKED_BY_RECORDS: "blocked_by_records",
  DELETE_INSTANCE_REMOVAL_FAILED: "instance_removal_failed",
  DELETE_REQUIRES_ADMIN: "requires_admin",
  DELETE_REQUIRES_CONNECTOR: "requires_connector",
  DELETE_REMOTE_LOGOUT_UNCONFIRMED: "remote_logout_unconfirmed",
  useDeleteDisconnectedWhatsApp: () => ({ mutate: vi.fn(), isPending: false, variables: undefined }),
}));
vi.mock("@/hooks/useUserRole", () => ({ useUserRole: () => ({ isAdmin: false }) }));
vi.mock("@/hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({ flags: { waCloudApiEnabled: true, waEvolutionQrEnabled: true } }),
}));
vi.mock("@/hooks/useWhatsAppTpStatus", () => ({
  useWhatsAppTpStatus: () => ({ status: "approved", isLoading: false }),
}));
vi.mock("@/hooks/useWhatsAppSetupSummary", () => ({
  useWhatsAppSetupSummary: () => ({ data: null, isLoading: false }),
}));
vi.mock("@/components/messaging/WebhookManager", () => ({
  WebhookManager: () => <div data-testid="webhooks-manager">Webhooks</div>,
}));
vi.mock("@/components/messaging/WhatsAppDiagnostics", () => ({
  WhatsAppDiagnostics: ({ socialAccountId }: { socialAccountId: string }) => (
    <div data-testid="wa-diagnostics">{socialAccountId}</div>
  ),
}));
vi.mock("@/components/messaging/BringOverSetupBanner", () => ({ BringOverSetupBanner: () => null }));
vi.mock("@/components/dashboard/UndeliveredStoreOrdersBanner", () => ({ UndeliveredStoreOrdersBanner: () => null }));
vi.mock("@/components/whatsapp/WhatsAppPageHeader", () => ({
  WhatsAppPageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function LocationObserver({ onChange }: { onChange: (loc: { pathname: string; search: string }) => void }) {
  const location = useLocation();
  onChange({ pathname: location.pathname, search: location.search });
  return null;
}

function NavControls() {
  const navigate = useNavigate();
  return (
    <div>
      <button type="button" onClick={() => navigate("/messaging/whatsapp/setup?account=acc-wa-2")}>
        Switch account param
      </button>
      <button type="button" onClick={() => navigate("/dashboard")}>
        Leave setup
      </button>
    </div>
  );
}

function renderSetupFlow(initialEntry: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  let currentLocation = { pathname: "", search: "" };

  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <LocationObserver
          onChange={(loc) => {
            currentLocation = loc;
          }}
        />
        <Routes>
          <Route
            path="/messaging/whatsapp/setup"
            element={
              <>
                <NavControls />
                <Setup />
              </>
            }
          />
          <Route path="/dashboard" element={<div>Dashboard</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  return {
    ...view,
    getLocation: () => currentLocation,
  };
}

async function startModeSwitchDisconnect() {
  await userEvent.click(screen.getByRole("button", { name: "Switch to Coexistence" }));
  const dialog = await screen.findByRole("alertdialog");
  await userEvent.click(within(dialog).getByRole("button", { name: "Disconnect & continue" }));
}

describe("WhatsApp Setup mode-switch disconnect cleanup (Issue #570 Item #5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    messagingState.isLoading = false;
    messagingState.isError = false;
    messagingState.accounts = [
      {
        id: "acc-wa-1",
        platform: "whatsapp",
        platform_user_id: "wa-phone-1",
        platform_username: "Cloud Line",
        avatar_url: null,
        connection_mode: "cloud_api",
        connected_at: "2026-02-01T00:00:00Z",
      },
      {
        id: "acc-wa-2",
        platform: "whatsapp",
        platform_user_id: "wa-phone-2",
        platform_username: "Coex Line",
        avatar_url: null,
        connection_mode: "coexistence",
        connected_at: "2026-03-01T00:00:00Z",
      },
    ];
  });

  it.each([
    { tabLabel: "Diagnostics", tabParam: "diagnostics", tabContentTestId: "wa-diagnostics" },
    { tabLabel: "Webhooks", tabParam: "webhooks", tabContentTestId: "webhooks-manager" },
  ])(
    "clears ?account= and preserves $tabParam tab when user switches to $tabLabel before disconnect resolves",
    async ({ tabLabel, tabParam, tabContentTestId }) => {
      const deferred = makeDeferred<{ data: { success: boolean }; error: null }>();
      invokeMock.mockReturnValue(deferred.promise);

      const { getLocation } = renderSetupFlow("/messaging/whatsapp/setup?account=acc-wa-1");

      await startModeSwitchDisconnect();
      expect(invokeMock).toHaveBeenCalledWith("whatsapp-oauth", {
        body: { action: "disconnect", social_account_id: "acc-wa-1" },
      });

      // Switch tab BEFORE disconnect resolves — Connect tab (WhatsAppSetup) unmounts.
      await userEvent.click(screen.getByRole("tab", { name: tabLabel }));
      expect(screen.queryByRole("button", { name: "Switch to Coexistence" })).not.toBeInTheDocument();
      expect(screen.getByTestId(tabContentTestId)).toBeInTheDocument();
      expect(new URLSearchParams(getLocation().search).get("account")).toBe("acc-wa-1");
      expect(new URLSearchParams(getLocation().search).get("tab")).toBe(tabParam);

      // Disconnect completes while on the other tab; simulate account removal on refetch.
      messagingState.accounts = messagingState.accounts.filter((a) => a.id !== "acc-wa-1");
      await act(async () => {
        deferred.resolve({ data: { success: true }, error: null });
        await deferred.promise;
      });

      await waitFor(() => {
        const params = new URLSearchParams(getLocation().search);
        expect(params.has("account")).toBe(false);
        expect(params.get("tab")).toBe(tabParam);
      });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByTestId(tabContentTestId)).toBeInTheDocument();

      // Returning to Connect shows the remaining setup without stranding the page.
      await userEvent.click(screen.getByRole("tab", { name: "Connect" }));
      expect(screen.getByText("Coex Line")).toBeInTheDocument();
    },
  );

  it("does not clear ?account= if it changed to a different account before disconnect resolved", async () => {
    const deferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockReturnValue(deferred.promise);

    const { getLocation } = renderSetupFlow("/messaging/whatsapp/setup?account=acc-wa-1");
    await startModeSwitchDisconnect();

    await userEvent.click(screen.getByRole("button", { name: "Switch account param" }));
    expect(new URLSearchParams(getLocation().search).get("account")).toBe("acc-wa-2");

    await act(async () => {
      deferred.resolve({ data: { success: true }, error: null });
      await deferred.promise;
    });

    expect(new URLSearchParams(getLocation().search).get("account")).toBe("acc-wa-2");
    expect(screen.getByText("Coex Line")).toBeInTheDocument();
  });

  it("does not mutate the URL after navigating completely away from Setup", async () => {
    const deferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockReturnValue(deferred.promise);

    const { getLocation } = renderSetupFlow("/messaging/whatsapp/setup?account=acc-wa-1");
    await startModeSwitchDisconnect();

    await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
    expect(screen.getByText("Dashboard")).toBeInTheDocument();
    expect(getLocation()).toEqual({ pathname: "/dashboard", search: "" });

    await act(async () => {
      deferred.resolve({ data: { success: true }, error: null });
      await deferred.promise;
    });

    expect(getLocation()).toEqual({ pathname: "/dashboard", search: "" });
  });

  it("keeps ?account= intact when mode-switch disconnect fails", async () => {
    const deferred = makeDeferred<{ data: null; error: { message: string } }>();
    invokeMock.mockReturnValue(deferred.promise);

    const { getLocation } = renderSetupFlow("/messaging/whatsapp/setup?account=acc-wa-1");
    await startModeSwitchDisconnect();
    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));

    await act(async () => {
      deferred.resolve({ data: null, error: { message: "Network failure" } });
      await deferred.promise;
    });

    const params = new URLSearchParams(getLocation().search);
    expect(params.get("account")).toBe("acc-wa-1");
    expect(params.get("tab")).toBe("diagnostics");
    expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: "Disconnect failed" }));
  });
});
