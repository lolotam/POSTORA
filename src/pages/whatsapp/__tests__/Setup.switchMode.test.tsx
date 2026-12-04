import { Suspense } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  BrowserRouter,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
  createMemoryRouter,
  useLocation,
  useNavigate,
} from "react-router-dom";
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
const createSuspendGate = vi.hoisted(() => () => {
  let pending: Promise<void> | null = null;
  let resolvePending: (() => void) | null = null;
  return {
    arm() {
      pending = new Promise<void>((res) => {
        resolvePending = res;
      });
    },
    async release() {
      const current = pending;
      pending = null;
      const resolve = resolvePending;
      resolvePending = null;
      resolve?.();
      if (current) {
        await current;
      }
    },
    waitIfArmed() {
      if (pending) {
        throw pending;
      }
    },
  };
});

const diagnosticsGate = vi.hoisted(() => createSuspendGate());

vi.mock("@/components/messaging/WhatsAppDiagnostics", () => ({
  WhatsAppDiagnostics: ({ socialAccountId }: { socialAccountId: string }) => {
    diagnosticsGate.waitIfArmed();
    return <div data-testid="wa-diagnostics">{socialAccountId}</div>;
  },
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

  it("does not write history when disconnect settles while cross-route navigation is suspended in BrowserRouter", async () => {
    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockReturnValue(disconnectDeferred.promise);
    const destinationGate = createSuspendGate();
    destinationGate.arm();

    let committedDestinationLocation: {
      pathname: string;
      search: string;
      hash: string;
      state: unknown;
    } | null = null;

    function SuspendedDestination() {
      destinationGate.waitIfArmed();
      const loc = useLocation();
      committedDestinationLocation = {
        pathname: loc.pathname,
        search: loc.search,
        hash: loc.hash,
        state: loc.state,
      };
      return <div data-testid="suspended-destination">Destination</div>;
    }

    function ExternalNavControl() {
      const navigate = useNavigate();
      return (
        <button
          type="button"
          onClick={() =>
            navigate("/dashboard?account=acc-wa-1#dest", {
              state: { from: "banner" },
            })
          }
        >
          Go to suspended destination
        </button>
      );
    }

    window.history.replaceState(null, "", "/messaging/whatsapp/setup?account=acc-wa-1");

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    try {
      render(
        <QueryClientProvider client={client}>
          <BrowserRouter>
            <Suspense fallback={<div data-testid="route-fallback">Loading</div>}>
              <Routes>
                <Route
                  path="/messaging/whatsapp/setup"
                  element={
                    <>
                      <ExternalNavControl />
                      <Setup />
                    </>
                  }
                />
                <Route path="/dashboard" element={<SuspendedDestination />} />
              </Routes>
            </Suspense>
          </BrowserRouter>
        </QueryClientProvider>,
      );

      await startModeSwitchDisconnect();
      await userEvent.click(screen.getByRole("button", { name: "Go to suspended destination" }));

      // During React.startTransition + Suspense wait, Setup remains mounted/visible while history has already moved.
      expect(screen.getByRole("button", { name: "Switch to Coexistence" })).toBeInTheDocument();
      expect(screen.queryByTestId("suspended-destination")).not.toBeInTheDocument();
      expect(window.location.pathname).toBe("/dashboard");
      expect(window.location.search).toBe("?account=acc-wa-1");
      expect(window.location.hash).toBe("#dest");
      expect(window.history.state?.usr).toEqual({ from: "banner" });

      const replaceStateSpy = vi.spyOn(window.history, "replaceState");
      const pushStateSpy = vi.spyOn(window.history, "pushState");

      await act(async () => {
        disconnectDeferred.resolve({ data: { success: true }, error: null });
        await disconnectDeferred.promise;
      });

      expect(replaceStateSpy).not.toHaveBeenCalled();
      expect(pushStateSpy).not.toHaveBeenCalled();
      expect(window.location.pathname).toBe("/dashboard");
      expect(window.location.search).toBe("?account=acc-wa-1");
      expect(window.location.hash).toBe("#dest");
      expect(window.history.state?.usr).toEqual({ from: "banner" });

      await act(async () => {
        await destinationGate.release();
      });

      expect(await screen.findByTestId("suspended-destination")).toBeInTheDocument();
      expect(committedDestinationLocation).toEqual({
        pathname: "/dashboard",
        search: "?account=acc-wa-1",
        hash: "#dest",
        state: { from: "banner" },
      });
    } finally {
      vi.restoreAllMocks();
      await destinationGate.release();
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      window.history.replaceState(null, "", "/");
    }
  });

  it("strips ?account= via REPLACE and preserves tab, extra params, hash, and state during suspended tab switch in BrowserRouter", async () => {
    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockReturnValue(disconnectDeferred.promise);
    diagnosticsGate.arm();

    let committedLocation: {
      pathname: string;
      search: string;
      hash: string;
      state: unknown;
    } | null = null;

    function FullLocationObserver() {
      const loc = useLocation();
      committedLocation = {
        pathname: loc.pathname,
        search: loc.search,
        hash: loc.hash,
        state: loc.state,
      };
      return null;
    }

    window.history.replaceState(
      { usr: { stay: true }, key: "setup-initial", idx: 0 },
      "",
      "/messaging/whatsapp/setup?account=acc-wa-1&other=keep#h1",
    );
    const historyLengthBefore = window.history.length;

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    try {
      render(
        <QueryClientProvider client={client}>
          <BrowserRouter>
            <FullLocationObserver />
            <Suspense fallback={<div data-testid="tab-fallback">Loading</div>}>
              <Routes>
                <Route path="/messaging/whatsapp/setup" element={<Setup />} />
              </Routes>
            </Suspense>
          </BrowserRouter>
        </QueryClientProvider>,
      );

      await startModeSwitchDisconnect();
      await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));

      // While Diagnostics suspends inside Suspense, Setup remains mounted and URL moved to tab=diagnostics.
      expect(screen.getByTestId("tab-fallback")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Switch to Coexistence", hidden: true })).toBeInTheDocument();
      expect(screen.queryByTestId("wa-diagnostics")).not.toBeInTheDocument();
      const midParams = new URLSearchParams(window.location.search);
      expect(midParams.get("account")).toBe("acc-wa-1");
      expect(midParams.get("other")).toBe("keep");
      expect(midParams.get("tab")).toBe("diagnostics");
      expect(window.location.hash).toBe("#h1");
      expect(window.history.state?.usr).toEqual({ stay: true });

      const replaceStateSpy = vi.spyOn(window.history, "replaceState");
      const pushStateSpy = vi.spyOn(window.history, "pushState");

      messagingState.accounts = messagingState.accounts.filter((a) => a.id !== "acc-wa-1");
      await act(async () => {
        disconnectDeferred.resolve({ data: { success: true }, error: null });
        await disconnectDeferred.promise;
      });

      expect(replaceStateSpy).toHaveBeenCalled();
      expect(pushStateSpy).not.toHaveBeenCalled();
      expect(window.history.length).toBe(historyLengthBefore);

      const postParams = new URLSearchParams(window.location.search);
      expect(postParams.has("account")).toBe(false);
      expect(postParams.get("other")).toBe("keep");
      expect(postParams.get("tab")).toBe("diagnostics");
      expect(window.location.hash).toBe("#h1");
      expect(window.history.state?.usr).toEqual({ stay: true });

      await act(async () => {
        await diagnosticsGate.release();
      });

      expect(await screen.findByTestId("wa-diagnostics")).toBeInTheDocument();
      expect(committedLocation).toEqual({
        pathname: "/messaging/whatsapp/setup",
        search: "?other=keep&tab=diagnostics",
        hash: "#h1",
        state: { stay: true },
      });
    } finally {
      vi.restoreAllMocks();
      await diagnosticsGate.release();
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      window.history.replaceState(null, "", "/");
    }
  });

  it("skips history replace when Data Router navigation is actively loading so PUSH and loader are preserved", async () => {
    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    const loaderDeferred = makeDeferred<string>();
    invokeMock.mockReturnValue(disconnectDeferred.promise);

    function DataNavControl() {
      const navigate = useNavigate();
      return (
        <button
          type="button"
          onClick={() =>
            navigate("/dashboard?account=acc-wa-1#dest", {
              state: { from: "banner" },
            })
          }
        >
          Navigate to data route
        </button>
      );
    }

    const router = createMemoryRouter(
      [
        {
          path: "/messaging/whatsapp/setup",
          element: (
            <>
              <DataNavControl />
              <Setup />
            </>
          ),
        },
        {
          path: "/dashboard",
          loader: () => loaderDeferred.promise,
          element: <div data-testid="data-dashboard">Dashboard loaded</div>,
        },
      ],
      { initialEntries: ["/messaging/whatsapp/setup?account=acc-wa-1"] },
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    try {
      render(
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );

      await startModeSwitchDisconnect();
      await userEvent.click(screen.getByRole("button", { name: "Navigate to data route" }));

      expect(router.state.navigation.state).toBe("loading");

      await act(async () => {
        disconnectDeferred.resolve({ data: { success: true }, error: null });
        await disconnectDeferred.promise;
      });

      // Loader must remain in flight and not be cancelled by a stale replace.
      expect(router.state.navigation.state).toBe("loading");

      await act(async () => {
        loaderDeferred.resolve("ok");
        await loaderDeferred.promise;
      });

      expect(await screen.findByTestId("data-dashboard")).toBeInTheDocument();
      expect(router.state.historyAction).toBe("PUSH");
      expect(router.state.location.pathname).toBe("/dashboard");
      expect(router.state.location.search).toBe("?account=acc-wa-1");
      expect(router.state.location.hash).toBe("#dest");
      expect(router.state.location.state).toEqual({ from: "banner" });
    } finally {
      loaderDeferred.resolve("cleanup");
      disconnectDeferred.resolve({ data: { success: true }, error: null });
    }
  });
});
