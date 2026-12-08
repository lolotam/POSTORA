import { Profiler, Suspense } from "react";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  BrowserRouter,
  Link,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
  createMemoryRouter,
  useBlocker,
  useLocation,
  useNavigate,
} from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Setup from "@/pages/whatsapp/Setup";
import {
  beginSetupUserScope,
  handleSetupAuthStateChange,
  readActiveSetupUserScope,
  readPendingProvisionedOnboarding,
  readSetupSessionEpoch,
  resetSetupQrReconnectStoreForTests,
  storePendingProvisionedOnboarding,
  verifyLiveSession,
} from "@/pages/whatsapp/setupQrReconnectStore";
import { QR_ONBOARDING_TIMEOUT_MS, QR_RECONNECT_TIMEOUT_MS } from "@/components/messaging/WhatsAppSetup";
import { LIVE_SESSION_READ_TIMEOUT_MS } from "@/lib/whatsappAuthSession";
import type { MessagingAccount } from "@/hooks/useMessaging";
import { socialAccountsQueryKey } from "@/hooks/useSocialAccounts";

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

// A stand-in for a session token. It is short on purpose: a long, token-shaped fixture
// is what a secret scanner reads as a leaked credential.
const fakeJwt = "jwt-1";
// The header the request is expected to carry, built at runtime so no literal
// credential-shaped string ends up in the test source.
const fakeAuthorization = ["Bearer", fakeJwt].join(" ");

/**
 * A JWT whose payload carries a Supabase session id.
 *
 * It is built at runtime, so no credential-shaped literal ends up in the test source.
 */
function fakeJwtWithSessionId(userId: string, sessionId: string): string {
  const payload = btoa(JSON.stringify({ sub: userId, session_id: sessionId }));
  return ["header", payload, "signature"].join(".");
}

const invokeMock = vi.hoisted(() => vi.fn());
const accountRead = vi.hoisted(() => ({
  data: null as { id: string; is_active: boolean | null } | null,
  error: null as { message: string } | null,
  resolveNext: null as
    | (() => Promise<{
        data: { id: string; is_active: boolean | null } | null;
        error: { message: string } | null;
      }>)
    | null,
}));
/** The session an auth event carries. It exposes the Supabase session id when it has one. */
type AuthEventSession = { user: { id: string }; session_id?: string } | null;
const authStateListeners = vi.hoisted(
  () => new Set<(event: string, session: AuthEventSession) => void>(),
);
// The user the live Supabase session belongs to. It is tracked separately from the
// messaging user so a test can switch the session while Setup still renders the old
// user (the owner left the route and signed in as somebody else in place).
type LiveSessionAnswer = {
  data: {
    session: { user: { id: string }; access_token?: string; session_id?: string } | null;
    user: { id: string } | null;
  };
  error: { message: string } | null;
};
const liveSessionState = vi.hoisted(() => ({
  userId: "user-1" as string | null,
  // The access token of the live session, when the client exposes one.
  accessToken: null as string | null,
  // The Supabase session id of the live session, when the client exposes one.
  sessionId: null as string | null,
  // The failure of the session read, when the client cannot answer it at all. A read
  // that failed is not a proof that the session is gone.
  readError: null as { message: string } | null,
  // How many session reads happened, so a test can assert how often it was verified.
  reads: 0,
  // Holds the next session read pending, so a test can end the session while it waits.
  holdRead: false,
  hold: null as null | {
    promise: Promise<LiveSessionAnswer>;
    resolve: (value: LiveSessionAnswer) => void;
  },
}));
function liveSessionAnswer(
  userId: string | null,
  accessToken: string | null = null,
  sessionId: string | null = null,
  error: { message: string } | null = null,
): LiveSessionAnswer {
  return {
    data: {
      session: userId
        ? {
            user: { id: userId },
            ...(accessToken ? { access_token: accessToken } : {}),
            ...(sessionId ? { session_id: sessionId } : {}),
          }
        : null,
      user: userId ? { id: userId } : null,
    },
    error,
  };
}
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    functions: { invoke: invokeMock },
    from: vi.fn(() => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      abortSignal: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(() =>
        accountRead.resolveNext
          ? accountRead.resolveNext()
          : Promise.resolve({ data: accountRead.data, error: accountRead.error }),
      ),
      order: vi.fn().mockResolvedValue({ data: [], error: null }),
    })),
    auth: {
      onAuthStateChange: vi.fn((cb: (event: string, session: AuthEventSession) => void) => {
        authStateListeners.add(cb);
        return {
          data: {
            subscription: {
              unsubscribe: vi.fn(() => {
                authStateListeners.delete(cb);
              }),
            },
          },
        };
      }),
      getSession: vi.fn(() => {
        liveSessionState.reads += 1;
        if (liveSessionState.holdRead && liveSessionState.hold) {
          return liveSessionState.hold.promise;
        }
        return Promise.resolve(
          liveSessionAnswer(
            liveSessionState.userId,
            liveSessionState.accessToken,
            liveSessionState.sessionId,
            liveSessionState.readError,
          ),
        );
      }),
    },
  },
}));

function emitAuthStateChange(event: string, session: AuthEventSession) {
  for (const listener of authStateListeners) {
    listener(event, session);
  }
}

// The authenticated owner the Connect tab renders for. It is the scope every
// owner-scoped read is made for.
const authOwner = vi.hoisted(() => ({ id: "user-1" as string | null }));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    user: authOwner.id ? { id: authOwner.id } : null,
    session: null,
    profile: null,
    isLoading: false,
  }),
}));

type TestMessagingAccount = MessagingAccount & { is_active?: boolean };

const messagingState = vi.hoisted(() => ({
  userId: "user-1" as string | undefined,
  accounts: [] as TestMessagingAccount[],
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
  fetchAccounts: null as (() => Promise<TestMessagingAccount[]>) | null,
}));

vi.mock("@/hooks/useMessaging", async () => {
  const { useQuery } = await import("@tanstack/react-query");
  const { socialAccountsQueryKey: buildKey } = await import("@/hooks/useSocialAccounts");
  return {
    useMessagingAccounts: () => {
      const fetchAccounts = messagingState.fetchAccounts;
      const accountsQueryKey = buildKey(messagingState.userId);
      const query = useQuery<TestMessagingAccount[]>({
        queryKey: accountsQueryKey,
        queryFn: () => (fetchAccounts ? fetchAccounts() : Promise.resolve(messagingState.accounts)),
        enabled: Boolean(fetchAccounts),
      });
      if (fetchAccounts) {
        const accounts = (query.data ?? []).filter(
          (a) =>
            (a.platform === "facebook" || a.platform === "instagram" || a.platform === "whatsapp") &&
            a.is_active !== false,
        ) as MessagingAccount[];
        return {
          accounts,
          isLoading: query.isLoading,
          isError: query.isError,
          refetch: query.refetch,
          accountsQueryKey,
        };
      }
      return {
        accounts: messagingState.accounts,
        isLoading: messagingState.isLoading,
        isError: messagingState.isError,
        refetch: messagingState.refetch,
        accountsQueryKey,
      };
    },
  };
});

const launchSignupMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/whatsappEmbeddedSignup", () => ({
  launchWhatsAppSignup: launchSignupMock,
  clearWhatsAppSignupConfigCache: vi.fn(),
}));

type ReconnectableRow = {
  id: string;
  platform_user_id: string;
  platform_username: string | null;
  connection_mode: string | null;
  updated_at: string;
};

const reconnectableState = vi.hoisted(() => ({
  meta: [] as ReconnectableRow[],
  qr: [] as ReconnectableRow[],
  fetchQr: null as (() => Promise<ReconnectableRow[]>) | null,
}));

// Backed by real TanStack Query under the real query keys, so a 5-minute staleTime caches an
// empty list exactly the way production does and only an explicit invalidation refreshes it.
vi.mock("@/hooks/useReconnectableWhatsApp", async () => {
  const { useQuery } = await import("@tanstack/react-query");
  return {
    useReconnectableWhatsApp: () =>
      useQuery({
        queryKey: ["whatsapp-reconnectable", messagingState.userId],
        queryFn: () => Promise.resolve(reconnectableState.meta),
      }),
  };
});
vi.mock("@/hooks/useReconnectableQrAccounts", async () => {
  const { useQuery } = await import("@tanstack/react-query");
  return {
    useReconnectableQrAccounts: () =>
      useQuery({
        queryKey: ["whatsapp-reconnectable-qr", messagingState.userId],
        queryFn: () =>
          reconnectableState.fetchQr
            ? reconnectableState.fetchQr()
            : Promise.resolve(reconnectableState.qr),
      }),
  };
});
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

/**
 * The owner and the owner-scoped read are shared by every suite in this file.
 *
 * They are reset before every test, whatever the previous test left behind, so a suite
 * that does not care about the owner cannot inherit another suite's owner, and a
 * pending read cannot answer a later test.
 */
beforeEach(() => {
  authOwner.id = "user-1";
  accountRead.data = null;
  accountRead.error = null;
  accountRead.resolveNext = null;
});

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

function DashboardDestination() {
  const navigate = useNavigate();
  return (
    <div>
      <div>Dashboard</div>
      <button type="button" onClick={() => navigate("/messaging/whatsapp/setup")}>
        Return to setup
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
          <Route path="/dashboard" element={<DashboardDestination />} />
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
    messagingState.userId = "user-1";
    messagingState.isError = false;
    messagingState.fetchAccounts = null;
    reconnectableState.meta = [];
    reconnectableState.qr = [];
    reconnectableState.fetchQr = null;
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

/**
 * Blocks only the tab click that still carries `?account=`. The deferred cleanup write drops
 * `?account=`, so it must be allowed through or the test would be measuring the blocker.
 */
function NavigationBlocker() {
  const blocker = useBlocker(({ nextLocation }) => {
    const params = new URLSearchParams(nextLocation.search);
    return params.get("tab") === "diagnostics" && params.has("account");
  });

  return (
    <div>
      <span data-testid="blocker-state">{blocker.state}</span>
      {blocker.state === "blocked" && (
        <>
          <button type="button" onClick={() => blocker.reset()}>
            Cancel navigation
          </button>
          <button type="button" onClick={() => blocker.proceed()}>
            Proceed with navigation
          </button>
        </>
      )}
    </div>
  );
}

async function renderDataRouterSetup(options: {
  initialEntry: string;
  loader?: (args: { request: Request }) => unknown;
  controls?: React.ReactNode;
  staleTime?: number;
  onSetupCommit?: () => void;
}) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: options.staleTime ?? 0 },
      mutations: { retry: false },
    },
  });

  const setupNode = options.onSetupCommit ? (
    <Profiler id="setup" onRender={() => options.onSetupCommit?.()}>
      <Setup />
    </Profiler>
  ) : (
    <Setup />
  );

  const router = createMemoryRouter(
    [
      {
        path: "/messaging/whatsapp/setup",
        loader: options.loader,
        element: (
          <>
            {options.controls}
            {setupNode}
          </>
        ),
      },
      { path: "/dashboard", element: <div data-testid="data-dashboard">Dashboard</div> },
    ],
    { initialEntries: [options.initialEntry] },
  );

  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  // A route loader makes RouterProvider render nothing until the initial load settles and commits.
  await waitFor(() => {
    expect(router.state.initialized).toBe(true);
    expect(view.container.firstChild).not.toBeNull();
  });

  return { ...view, router, client };
}

describe("WhatsApp Setup disconnect cleanup under a Data Router (Issue #570 Items #5 and #7)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    messagingState.isLoading = false;
    messagingState.userId = "user-1";
    messagingState.isError = false;
    messagingState.fetchAccounts = null;
    reconnectableState.meta = [];
    reconnectableState.qr = [];
    reconnectableState.fetchQr = null;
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

  it("defers ?account= cleanup until a same-page loader settles, without flashing the unavailable card", async () => {
    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    const tabLoaderDeferred = makeDeferred<null>();
    invokeMock.mockReturnValue(disconnectDeferred.promise);

    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      loader: ({ request }) => {
        const params = new URL(request.url).searchParams;
        return params.get("tab") === "diagnostics" && params.has("account")
          ? tabLoaderDeferred.promise
          : null;
      },
    });

    await startModeSwitchDisconnect();
    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));

    expect(router.state.navigation.state).toBe("loading");
    expect(router.state.navigation.location?.search).toBe("?account=acc-wa-1&tab=diagnostics");

    // The disconnect settles while the tab loader is still running, and the refetch has
    // already dropped the row.
    messagingState.accounts = messagingState.accounts.filter((a) => a.id !== "acc-wa-1");
    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    // The in-flight loader is not cancelled, nothing is written, and the destructive
    // unavailable-account card never flashes.
    expect(router.state.navigation.state).toBe("loading");
    expect(router.state.location.search).toBe("?account=acc-wa-1");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // The remaining number must not be silently targeted while the cleanup waits.
    expect(screen.queryByText("Coex Line")).not.toBeInTheDocument();

    await act(async () => {
      tabLoaderDeferred.resolve(null);
      await tabLoaderDeferred.promise;
    });

    await waitFor(() => {
      expect(router.state.navigation.state).toBe("idle");
      expect(router.state.location.search).toBe("?tab=diagnostics");
    });
    expect(router.state.historyAction).toBe("REPLACE");
    expect(screen.getByTestId("wa-diagnostics")).toHaveTextContent("acc-wa-2");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    tabLoaderDeferred.resolve(null);
  });

  it("keeps the latest tab click while a same-page loader is still in flight", async () => {
    const pendingLoaders: Array<(value: null) => void> = [];

    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      loader: ({ request }) => {
        const params = new URL(request.url).searchParams;
        if (!params.has("tab")) return null;
        return new Promise<null>((resolve) => {
          pendingLoaders.push(resolve);
        });
      },
    });

    await userEvent.click(screen.getByRole("tab", { name: "Webhooks" }));
    expect(router.state.navigation.state).toBe("loading");
    expect(router.state.navigation.location?.search).toBe("?account=acc-wa-1&tab=webhooks");

    // The second click must supersede the first instead of being dropped.
    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
    expect(router.state.navigation.location?.search).toBe("?account=acc-wa-1&tab=diagnostics");

    await act(async () => {
      pendingLoaders.splice(0).forEach((resolve) => resolve(null));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(router.state.navigation.state).toBe("idle");
      expect(router.state.location.search).toBe("?account=acc-wa-1&tab=diagnostics");
    });
    expect(screen.getByTestId("wa-diagnostics")).toHaveTextContent("acc-wa-1");
  });

  it("waits out a blocked navigation and cleans ?account= once the blocker is cancelled", async () => {
    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockReturnValue(disconnectDeferred.promise);

    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: <NavigationBlocker />,
    });

    await startModeSwitchDisconnect();
    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));

    expect(screen.getByTestId("blocker-state")).toHaveTextContent("blocked");
    expect(router.state.navigation.state).toBe("idle");

    messagingState.accounts = messagingState.accounts.filter((a) => a.id !== "acc-wa-1");
    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    // A replace under a blocker would reset it and throw away the user's answer.
    expect(router.state.location.search).toBe("?account=acc-wa-1");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Cancel navigation" }));

    await waitFor(() => {
      expect(router.state.location.search).toBe("");
    });
    expect(screen.getByTestId("blocker-state")).toHaveTextContent("unblocked");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("waits out a proceeding blocker and cleans ?account= after the navigation commits", async () => {
    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    const tabLoaderDeferred = makeDeferred<null>();
    invokeMock.mockReturnValue(disconnectDeferred.promise);

    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: <NavigationBlocker />,
      loader: ({ request }) => {
        const params = new URL(request.url).searchParams;
        return params.has("tab") ? tabLoaderDeferred.promise : null;
      },
    });

    await startModeSwitchDisconnect();
    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
    expect(screen.getByTestId("blocker-state")).toHaveTextContent("blocked");

    await userEvent.click(screen.getByRole("button", { name: "Proceed with navigation" }));
    expect(screen.getByTestId("blocker-state")).toHaveTextContent("proceeding");
    expect(router.state.navigation.state).toBe("loading");

    messagingState.accounts = messagingState.accounts.filter((a) => a.id !== "acc-wa-1");
    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    expect(router.state.location.search).toBe("?account=acc-wa-1");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await act(async () => {
      tabLoaderDeferred.resolve(null);
      await tabLoaderDeferred.promise;
    });

    await waitFor(() => {
      expect(router.state.navigation.state).toBe("idle");
      expect(router.state.location.search).toBe("?tab=diagnostics");
    });
    expect(screen.getByTestId("wa-diagnostics")).toHaveTextContent("acc-wa-2");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    tabLoaderDeferred.resolve(null);
  });

  it("drops the queued cleanup when ?account= moves to another number while a loader is in flight", async () => {
    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    const tabLoaderDeferred = makeDeferred<null>();
    invokeMock.mockReturnValue(disconnectDeferred.promise);

    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: <NavControls />,
      loader: ({ request }) => {
        const params = new URL(request.url).searchParams;
        return params.has("tab") ? tabLoaderDeferred.promise : null;
      },
    });

    await startModeSwitchDisconnect();
    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
    expect(router.state.navigation.state).toBe("loading");

    // A different number is requested before the disconnect settles.
    await userEvent.click(screen.getByRole("button", { name: "Switch account param" }));

    await waitFor(() => {
      expect(router.state.navigation.state).toBe("idle");
      expect(router.state.location.search).toBe("?account=acc-wa-2");
    });

    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    expect(router.state.location.search).toBe("?account=acc-wa-2");
    expect(screen.getByText("Coex Line")).toBeInTheDocument();

    tabLoaderDeferred.resolve(null);
  });

  it("drops the queued cleanup when the router leaves Setup during the disconnect", async () => {
    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockReturnValue(disconnectDeferred.promise);

    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: <NavControls />,
    });

    await startModeSwitchDisconnect();
    await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
    expect(await screen.findByTestId("data-dashboard")).toBeInTheDocument();

    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    expect(router.state.location.pathname).toBe("/dashboard");
    expect(router.state.location.search).toBe("");
    expect(router.state.historyAction).toBe("PUSH");
  });

  it("refreshes both Previously connected lists despite the warm 5-minute cache, and drops the Meta row on connect", async () => {
    messagingState.accounts = [messagingState.accounts[0]];
    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockReturnValue(disconnectDeferred.promise);

    const { router, client } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      staleTime: 5 * 60 * 1000,
    });

    // Both lists fetch once and cache an empty result as fresh for five minutes.
    await waitFor(() => {
      expect(client.getQueryState(["whatsapp-reconnectable", "user-1"])?.status).toBe("success");
      expect(client.getQueryState(["whatsapp-reconnectable-qr", "user-1"])?.status).toBe("success");
    });
    expect(screen.queryByTestId("reconnectable-account")).not.toBeInTheDocument();

    await startModeSwitchDisconnect();
    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));

    // The server moves the row into both reconnectable lists and out of the active list.
    reconnectableState.meta = [
      {
        id: "acc-wa-1",
        platform_user_id: "wa-phone-1",
        platform_username: "Cloud Line",
        connection_mode: "cloud_api",
        updated_at: "2026-04-01T00:00:00Z",
      },
    ];
    reconnectableState.qr = [
      {
        id: "acc-wa-3",
        platform_user_id: "wa-phone-3",
        platform_username: "QR Line",
        connection_mode: "evolution_qr",
        updated_at: "2026-04-01T00:00:00Z",
      },
    ];
    messagingState.accounts = [];

    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    await waitFor(() => {
      expect(router.state.location.search).toBe("?tab=diagnostics");
    });

    await userEvent.click(screen.getByRole("tab", { name: "Connect" }));

    // A warm cache alone would have kept the empty result for five more minutes.
    expect(await screen.findByText("Previously connected")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getAllByTestId("reconnectable-account")).toHaveLength(2);
    });
    expect(screen.getByText("Cloud Line")).toBeInTheDocument();
    expect(screen.getByText("QR Line")).toBeInTheDocument();

    // Step 3 reactivates the Meta row, so it has to leave the Meta list again.
    reconnectableState.meta = [];
    launchSignupMock.mockResolvedValue({ code: "test-code", mode: "coexistence" });
    invokeMock.mockResolvedValue({ data: {}, error: null });

    await userEvent.click(screen.getByRole("button", { name: "Connect with Coexistence" }));

    await waitFor(() => {
      expect(screen.getAllByTestId("reconnectable-account")).toHaveLength(1);
    });
    expect(screen.queryByText("Cloud Line")).not.toBeInTheDocument();
    expect(screen.getByText("QR Line")).toBeInTheDocument();
  });
});

const cleanupBlockState = vi.hoisted(() => ({
  cleanupAttempts: [] as string[],
  blockCleanup: true,
}));

/**
 * Persistent cleanup blocker: keeps returning `cleanupBlockState.blockCleanup` across
 * `blocker.reset()`, so tests can verify both persistent-blocker cancellation and proceeding.
 */
function CleanupBlocker() {
  const blocker = useBlocker(({ nextLocation }) => {
    const params = new URLSearchParams(nextLocation.search);
    if (params.has("account")) return false;
    cleanupBlockState.cleanupAttempts.push(nextLocation.search);
    return cleanupBlockState.blockCleanup;
  });

  return (
    <div>
      <span data-testid="cleanup-blocker-state">{blocker.state}</span>
      {blocker.state === "blocked" && (
        <>
          <button type="button" onClick={() => blocker.reset()}>
            Cancel cleanup navigation
          </button>
          <button type="button" onClick={() => blocker.proceed()}>
            Proceed with cleanup navigation
          </button>
        </>
      )}
    </div>
  );
}

function ExternalAccountLink() {
  return <Link to="/messaging/whatsapp/setup?account=acc-wa-2">Open second number</Link>;
}

/**
 * A PUSH to the URL Setup is already on. It creates a new history entry with a new location
 * key while keeping `?account=`, so a queued cleanup still matches the committed filter.
 */
function SameUrlPush() {
  const navigate = useNavigate();
  return (
    <button
      type="button"
      onClick={() => navigate("/messaging/whatsapp/setup?account=acc-wa-1")}
    >
      Reload scoped setup
    </button>
  );
}

describe("WhatsApp Setup round-3 P2 follow-ups (Issue #614)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    messagingState.isLoading = false;
    messagingState.userId = "user-1";
    messagingState.isError = false;
    messagingState.fetchAccounts = null;
    reconnectableState.meta = [];
    reconnectableState.qr = [];
    reconnectableState.fetchQr = null;
    cleanupBlockState.cleanupAttempts = [];
    cleanupBlockState.blockCleanup = true;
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

  it("cleans ?account= without waiting on slow QR refetch and records zero transient unavailable-account alerts", async () => {
    let socialFetchCount = 0;
    messagingState.fetchAccounts = async () => {
      socialFetchCount += 1;
      return socialFetchCount === 1
        ? [
            {
              id: "acc-wa-1",
              platform: "whatsapp",
              platform_user_id: "wa-phone-1",
              platform_username: "Cloud Line",
              avatar_url: null,
              connection_mode: "cloud_api",
              connected_at: "2026-02-01T00:00:00Z",
              is_active: true,
            },
          ]
        : [];
    };

    const qrRefetchDeferred = makeDeferred<ReconnectableRow[]>();
    let qrFetchCount = 0;
    reconnectableState.fetchQr = () => {
      qrFetchCount += 1;
      return qrFetchCount === 1 ? Promise.resolve([]) : qrRefetchDeferred.promise;
    };

    let alertCountDuringCommits = 0;
    const { router, client } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      onSetupCommit: () => {
        if (document.querySelector('[role="alert"]')) {
          alertCountDuringCommits += 1;
        }
      },
    });

    await waitFor(() => {
      expect(screen.getByText("Cloud Line")).toBeInTheDocument();
      expect(client.getQueryState(["whatsapp-reconnectable-qr", "user-1"])?.status).toBe("success");
    });

    invokeMock.mockResolvedValue({ data: { success: true }, error: null });
    await startModeSwitchDisconnect();

    await waitFor(() => {
      expect(new URLSearchParams(router.state.location.search).has("account")).toBe(false);
    });
    expect(client.getQueryState(["whatsapp-reconnectable-qr", "user-1"])?.fetchStatus).toBe("fetching");
    expect(alertCountDuringCommits).toBe(0);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("Cloud Line")).not.toBeInTheDocument();

    await act(async () => {
      qrRefetchDeferred.resolve([
        {
          id: "acc-wa-1",
          platform_user_id: "wa-phone-1",
          platform_username: "Cloud Line",
          connection_mode: "evolution_qr",
          updated_at: "2026-04-01T00:00:00Z",
        },
      ]);
      await qrRefetchDeferred.promise;
    });

    await waitFor(() => {
      expect(screen.getAllByTestId("reconnectable-account")).toHaveLength(1);
    });
    expect(within(screen.getByTestId("reconnectable-account")).getByText("Cloud Line")).toBeInTheDocument();
    expect(alertCountDuringCommits).toBe(0);
  });

  it("does not re-trigger a persistent blocker when blocker.reset() cancels cleanup", async () => {
    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockReturnValue(disconnectDeferred.promise);

    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: <CleanupBlocker />,
    });

    await startModeSwitchDisconnect();

    messagingState.accounts = messagingState.accounts.filter((a) => a.id !== "acc-wa-1");
    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    // The blocker cancels the cleanup replace itself, so ?account= is still committed.
    await waitFor(() => {
      expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");
    });
    expect(cleanupBlockState.cleanupAttempts).toEqual([""]);
    expect(router.state.location.search).toBe("?account=acc-wa-1");

    await userEvent.click(screen.getByRole("button", { name: "Cancel cleanup navigation" }));

    await act(async () => {
      await Promise.resolve();
    });
    expect(cleanupBlockState.cleanupAttempts).toEqual([""]);
    expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("unblocked");
    expect(router.state.location.search).toBe("?account=acc-wa-1");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("commits ?account= cleanup in 1 attempt when blocker.proceed() allows the blocked replace", async () => {
    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockReturnValue(disconnectDeferred.promise);

    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: <CleanupBlocker />,
    });

    await startModeSwitchDisconnect();

    messagingState.accounts = messagingState.accounts.filter((a) => a.id !== "acc-wa-1");
    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    await waitFor(() => {
      expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");
    });
    expect(cleanupBlockState.cleanupAttempts).toEqual([""]);

    await userEvent.click(screen.getByRole("button", { name: "Proceed with cleanup navigation" }));

    await waitFor(() => {
      expect(router.state.location.search).toBe("");
    });
    expect(cleanupBlockState.cleanupAttempts).toEqual([""]);
    expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("unblocked");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps WhatsAppSetup scoped after blocker.reset(), then folds cleanup into an explicit tab click once allowed", async () => {
    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockReturnValue(disconnectDeferred.promise);
    // Unrelated numbers sit in both reconnect lists, each with a reconnect and a permanent
    // delete control that an unscoped render would expose for the whole pending window.
    reconnectableState.meta = [
      {
        id: "acc-wa-2",
        platform_user_id: "wa-phone-2",
        platform_username: "Coex Line",
        connection_mode: "coexistence",
        updated_at: "2026-04-01T00:00:00Z",
      },
    ];
    reconnectableState.qr = [
      {
        id: "acc-wa-3",
        platform_user_id: "wa-phone-3",
        platform_username: "QR Line",
        connection_mode: "evolution_qr",
        updated_at: "2026-04-01T00:00:00Z",
      },
    ];

    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: <CleanupBlocker />,
    });

    await startModeSwitchDisconnect();

    messagingState.accounts = messagingState.accounts.filter((a) => a.id !== "acc-wa-1");
    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    await waitFor(() => {
      expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");
    });

    // ?account= is still in the committed URL, so no unrelated number may be targeted.
    expect(router.state.location.search).toBe("?account=acc-wa-1");
    expect(screen.queryAllByTestId("reconnectable-account")).toHaveLength(0);
    expect(screen.queryByText("Coex Line")).not.toBeInTheDocument();
    expect(screen.queryByText("QR Line")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Cancel cleanup navigation" }));

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("unblocked");
    expect(router.state.location.search).toBe("?account=acc-wa-1");
    expect(screen.queryAllByTestId("reconnectable-account")).toHaveLength(0);
    expect(screen.queryByText("Coex Line")).not.toBeInTheDocument();
    expect(screen.queryByText("QR Line")).not.toBeInTheDocument();

    // Once navigation is allowed, clicking Diagnostics folds cleanup into 1 write.
    cleanupBlockState.blockCleanup = false;
    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));

    await waitFor(() => {
      expect(router.state.location.search).toBe("?tab=diagnostics");
    });
    expect(cleanupBlockState.cleanupAttempts).toEqual(["", "?tab=diagnostics"]);

    await userEvent.click(screen.getByRole("tab", { name: "Connect" }));
    await waitFor(() => {
      expect(screen.getAllByTestId("reconnectable-account")).toHaveLength(2);
    });
    const reconnectRows = screen.getAllByTestId("reconnectable-account");
    expect(within(reconnectRows[0]).getByText("Coex Line")).toBeInTheDocument();
    expect(within(reconnectRows[1]).getByText("QR Line")).toBeInTheDocument();
  });

  it("does not turn an external account PUSH into a REPLACE when a tab is clicked while it loads", async () => {
    const loaderDeferred = makeDeferred<null>();

    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: <ExternalAccountLink />,
      loader: ({ request }) => {
        const params = new URL(request.url).searchParams;
        return params.get("account") === "acc-wa-2" ? loaderDeferred.promise : null;
      },
    });

    const commits: Array<{ action: string; search: string }> = [];
    const unsubscribe = router.subscribe((state) => {
      if (state.navigation.state !== "idle") return;
      commits.push({ action: state.historyAction, search: state.location.search });
    });

    await userEvent.click(screen.getByRole("link", { name: "Open second number" }));
    expect(router.state.navigation.state).toBe("loading");
    expect(router.state.navigation.location?.search).toBe("?account=acc-wa-2");

    // The tab click arrives while that external PUSH is still loading.
    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));

    // Nothing was written over it: the pending location is still the external one, the
    // committed URL has not moved, and no account-B entry has been committed yet.
    expect(router.state.navigation.state).toBe("loading");
    expect(router.state.navigation.location?.search).toBe("?account=acc-wa-2");
    expect(router.state.location.search).toBe("?account=acc-wa-1");
    expect(commits.filter((commit) => commit.search.includes("acc-wa-2"))).toHaveLength(0);

    await act(async () => {
      loaderDeferred.resolve(null);
      await loaderDeferred.promise;
    });

    // The external navigation commits as a PUSH, keeping its own history entry...
    await waitFor(() => {
      expect(commits).toContainEqual({ action: "PUSH", search: "?account=acc-wa-2" });
    });

    // ...and the deferred tab click is applied on top of it once it settled.
    await waitFor(() => {
      expect(router.state.location.search).toBe("?account=acc-wa-2&tab=diagnostics");
    });

    unsubscribe();
  });

  it("distinguishes an external PUSH to the exact same URL from a pending tab REPLACE by location key", async () => {
    const webhookLoaders: Array<ReturnType<typeof makeDeferred<null>>> = [];

    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: (
        <Link to="/messaging/whatsapp/setup?account=acc-wa-1&tab=webhooks">
          External same-URL link
        </Link>
      ),
      loader: ({ request }) => {
        const params = new URL(request.url).searchParams;
        if (params.get("tab") !== "webhooks") return null;
        const deferred = makeDeferred<null>();
        webhookLoaders.push(deferred);
        return deferred.promise;
      },
    });

    const commits: Array<{ action: string; search: string; key: string }> = [];
    const unsubscribe = router.subscribe((state) => {
      if (state.navigation.state !== "idle") return;
      commits.push({
        action: state.historyAction,
        search: state.location.search,
        key: state.location.key,
      });
    });

    await userEvent.click(screen.getByRole("tab", { name: "Webhooks" }));
    expect(router.state.navigation.state).toBe("loading");
    const tabReplaceKey = router.state.navigation.location?.key;
    expect(tabReplaceKey).toBeTruthy();

    // External PUSH targets the exact same URL as the pending tab REPLACE.
    await userEvent.click(screen.getByRole("link", { name: "External same-URL link" }));
    expect(router.state.navigation.state).toBe("loading");
    expect(router.state.navigation.location?.search).toBe("?account=acc-wa-1&tab=webhooks");
    const externalPushKey = router.state.navigation.location?.key;
    expect(externalPushKey).toBeTruthy();
    expect(externalPushKey).not.toBe(tabReplaceKey);

    // Clicking Diagnostics must queue behind the external PUSH rather than overwriting its key.
    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
    expect(router.state.navigation.state).toBe("loading");
    expect(router.state.navigation.location?.key).toBe(externalPushKey);
    expect(router.state.navigation.location?.search).toBe("?account=acc-wa-1&tab=webhooks");

    await act(async () => {
      webhookLoaders.splice(0).forEach((d) => d.resolve(null));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(commits).toContainEqual({
        action: "PUSH",
        search: "?account=acc-wa-1&tab=webhooks",
        key: externalPushKey,
      });
    });
    await waitFor(() => {
      expect(router.state.navigation.state).toBe("idle");
      expect(router.state.location.search).toBe("?account=acc-wa-1&tab=diagnostics");
    });
    expect(router.state.historyAction).toBe("REPLACE");
    expect(commits.at(-1)).toMatchObject({
      action: "REPLACE",
      search: "?account=acc-wa-1&tab=diagnostics",
    });

    unsubscribe();
  });

  it("keeps a queued tab click when a second external navigation starts before Setup's microtask runs", async () => {
    messagingState.accounts.push({
      id: "acc-wa-3",
      platform: "whatsapp",
      platform_user_id: "wa-phone-3",
      platform_username: "Third Line",
      avatar_url: null,
      connection_mode: "cloud_api",
      connected_at: "2026-04-01T00:00:00Z",
    });

    const firstLoader = makeDeferred<null>();
    const secondLoader = makeDeferred<null>();

    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: (
        <Link to="/messaging/whatsapp/setup?account=acc-wa-2&filter=unread">
          Open second number
        </Link>
      ),
      loader: ({ request }) => {
        const account = new URL(request.url).searchParams.get("account");
        if (account === "acc-wa-2") return firstLoader.promise;
        if (account === "acc-wa-3") return secondLoader.promise;
        return null;
      },
    });

    let startedSecondNav = false;
    let secondNavKey: string | undefined;
    let diagnosticsCommits = 0;
    const unsubscribe = router.subscribe((state) => {
      if (state.navigation.state !== "idle") return;
      if (new URLSearchParams(state.location.search).get("tab") === "diagnostics") {
        diagnosticsCommits += 1;
      }
      if (!startedSecondNav && state.location.search === "?account=acc-wa-2&filter=unread") {
        startedSecondNav = true;
        void router.navigate("/messaging/whatsapp/setup?account=acc-wa-3&other=keep");
        secondNavKey = router.state.navigation.location?.key;
      }
    });

    await userEvent.click(screen.getByRole("link", { name: "Open second number" }));
    expect(router.state.navigation.state).toBe("loading");

    // Queues Diagnostics while the first external navigation is pending.
    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));

    await act(async () => {
      firstLoader.resolve(null);
      await firstLoader.promise;
    });

    // The subscriber started the second external navigation before Setup's microtask ran, so
    // Diagnostics must stay queued without overwriting the second navigation's key.
    expect(startedSecondNav).toBe(true);
    expect(secondNavKey).toBeTruthy();
    expect(router.state.navigation.state).toBe("loading");
    expect(router.state.navigation.location?.key).toBe(secondNavKey);
    expect(router.state.navigation.location?.search).toBe("?account=acc-wa-3&other=keep");
    expect(diagnosticsCommits).toBe(0);

    await act(async () => {
      secondLoader.resolve(null);
      await secondLoader.promise;
    });

    await waitFor(() => {
      expect(router.state.navigation.state).toBe("idle");
      expect(router.state.location.search).toBe("?account=acc-wa-3&other=keep&tab=diagnostics");
    });
    expect(diagnosticsCommits).toBe(1);
    expect(screen.getByTestId("wa-diagnostics")).toHaveTextContent("acc-wa-3");

    unsubscribe();
  });
});

describe("WhatsApp Setup follow-ups (Issue #633)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invokeMock.mockReset();
    accountRead.data = null;
    accountRead.error = null;
    accountRead.resolveNext = null;
    authOwner.id = "user-1";
    messagingState.isLoading = false;
    messagingState.userId = "user-1";
    messagingState.isError = false;
    messagingState.fetchAccounts = null;
    reconnectableState.meta = [];
    reconnectableState.qr = [];
    reconnectableState.fetchQr = null;
    cleanupBlockState.cleanupAttempts = [];
    cleanupBlockState.blockCleanup = true;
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

  it("defers discarding queued disconnect cleanup from unfiltered setup while navigation to ?account= is loading", async () => {
    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    const accountLoaderDeferred = makeDeferred<null>();
    invokeMock.mockReturnValue(disconnectDeferred.promise);

    let alertCountDuringCommits = 0;
    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup",
      controls: (
        <Link to="/messaging/whatsapp/setup?account=acc-wa-1">
          Open Cloud Line
        </Link>
      ),
      loader: ({ request }) => {
        const params = new URL(request.url).searchParams;
        return params.get("account") === "acc-wa-1" ? accountLoaderDeferred.promise : null;
      },
      onSetupCommit: () => {
        if (document.querySelector('[role="alert"]')) {
          alertCountDuringCommits += 1;
        }
      },
    });

    // External navigation to ?account=acc-wa-1 is in flight; committed URL is still unfiltered.
    await userEvent.click(await screen.findByRole("link", { name: "Open Cloud Line" }));
    expect(router.state.navigation.state).toBe("loading");
    expect(router.state.navigation.location?.search).toBe("?account=acc-wa-1");
    expect(router.state.location.search).toBe("");

    await startModeSwitchDisconnect();

    messagingState.accounts = messagingState.accounts.filter((a) => a.id !== "acc-wa-1");
    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    // The in-flight navigation must not be cancelled, and queued cleanup must survive until commit.
    expect(router.state.navigation.state).toBe("loading");
    expect(router.state.navigation.location?.search).toBe("?account=acc-wa-1");

    await act(async () => {
      accountLoaderDeferred.resolve(null);
      await accountLoaderDeferred.promise;
    });

    await waitFor(() => {
      expect(router.state.navigation.state).toBe("idle");
      expect(new URLSearchParams(router.state.location.search).has("account")).toBe(false);
    });
    expect(alertCountDuringCommits).toBe(0);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Coex Line")).toBeInTheDocument();
  });

  it("clears disconnect markers when a scoped account is reactivated after a blocker canceled cleanup", async () => {
    const cloudLineAccount: TestMessagingAccount = {
      id: "acc-wa-1",
      platform: "whatsapp",
      platform_user_id: "wa-phone-1",
      platform_username: "Cloud Line",
      avatar_url: null,
      connection_mode: "cloud_api",
      connected_at: "2026-02-01T00:00:00Z",
      is_active: true,
    };
    const coexLineAccount: TestMessagingAccount = {
      id: "acc-wa-2",
      platform: "whatsapp",
      platform_user_id: "wa-phone-2",
      platform_username: "Coex Line",
      avatar_url: null,
      connection_mode: "coexistence",
      connected_at: "2026-03-01T00:00:00Z",
      is_active: true,
    };

    let serverAccounts: TestMessagingAccount[] = [cloudLineAccount, coexLineAccount];
    messagingState.fetchAccounts = async () => [...serverAccounts];

    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    const reconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "disconnect") return disconnectDeferred.promise;
      if (action === "reconnect") return reconnectDeferred.promise;
      return Promise.resolve({ data: {}, error: null });
    });

    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: <CleanupBlocker />,
    });

    expect(await screen.findByText("Cloud Line")).toBeInTheDocument();
    await startModeSwitchDisconnect();

    serverAccounts = [coexLineAccount];
    reconnectableState.meta = [
      {
        id: "acc-wa-1",
        platform_user_id: "wa-phone-1",
        platform_username: "Cloud Line",
        connection_mode: "cloud_api",
        updated_at: "2026-04-01T00:00:00Z",
      },
    ];

    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    await waitFor(() => {
      expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");
    });

    await userEvent.click(screen.getByRole("button", { name: "Cancel cleanup navigation" }));
    expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("unblocked");
    expect(router.state.location.search).toBe("?account=acc-wa-1");

    // Scoped Previously Connected row is visible while active controls stay hidden.
    const reconnectRow = await screen.findByTestId("reconnectable-account");
    expect(within(reconnectRow).getByText("Cloud Line")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Switch to Coexistence" })).not.toBeInTheDocument();

    // Immediately reactivate the same account without leaving or changing ?account=acc-wa-1.
    serverAccounts = [cloudLineAccount, coexLineAccount];
    reconnectableState.meta = [];
    await userEvent.click(within(reconnectRow).getByRole("button", { name: "Reconnect" }));

    await act(async () => {
      reconnectDeferred.resolve({ data: { success: true }, error: null });
      await reconnectDeferred.promise;
    });

    // Active controls for acc-wa-1 return immediately while keeping ?account=acc-wa-1.
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Switch to Coexistence" })).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
    expect(screen.queryByTestId("reconnectable-account")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(router.state.location.search).toBe("?account=acc-wa-1");

    // Switching tabs afterwards preserves ?account=acc-wa-1 rather than stripping it as stale cleanup.
    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
    await waitFor(() => {
      expect(router.state.location.search).toBe("?account=acc-wa-1&tab=diagnostics");
    });
    expect(screen.getByTestId("wa-diagnostics")).toHaveTextContent("acc-wa-1");
  });

  const makeFollowUpAccount = (
    overrides: Partial<TestMessagingAccount> & Pick<TestMessagingAccount, "id" | "platform_user_id" | "platform_username">,
  ): TestMessagingAccount => ({
    platform: "whatsapp",
    avatar_url: null,
    connection_mode: "cloud_api",
    connected_at: "2026-02-01T00:00:00Z",
    is_active: true,
    ...overrides,
  });

  it.each([
    { scenario: "with no queued tab", withQueuedTab: false },
    { scenario: "with a queued tab click", withQueuedTab: true },
  ])(
    "reconciles reactivation before cleanup or queued tabs when accounts refresh and idle navigation settle together ($scenario)",
    async ({ withQueuedTab }) => {
      const cloudLineAccount = makeFollowUpAccount({
        id: "acc-wa-1",
        platform_user_id: "wa-phone-1",
        platform_username: "Cloud Line",
      });
      const coexLineAccount = makeFollowUpAccount({
        id: "acc-wa-2",
        platform_user_id: "wa-phone-2",
        platform_username: "Coex Line",
        connection_mode: "coexistence",
        connected_at: "2026-03-01T00:00:00Z",
      });

      const reconnectAccountsDeferred = makeDeferred<TestMessagingAccount[]>();
      const navLoaderDeferred = makeDeferred<null>();
      let fetchCount = 0;
      messagingState.fetchAccounts = () => {
        fetchCount += 1;
        if (fetchCount === 1) return Promise.resolve([cloudLineAccount, coexLineAccount]);
        if (fetchCount === 2) return Promise.resolve([coexLineAccount]);
        return reconnectAccountsDeferred.promise;
      };

      const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
      const reconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
      invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
        const action = options?.body?.action;
        if (action === "disconnect") return disconnectDeferred.promise;
        if (action === "reconnect") return reconnectDeferred.promise;
        return Promise.resolve({ data: {}, error: null });
      });

      const { router, client } = await renderDataRouterSetup({
        initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
        controls: (
          <>
            <CleanupBlocker />
            <Link to="/messaging/whatsapp/setup?account=acc-wa-1&filter=active">
              Refresh account view
            </Link>
          </>
        ),
        loader: ({ request }) => {
          const params = new URL(request.url).searchParams;
          return params.get("filter") === "active" && !params.has("tab")
            ? navLoaderDeferred.promise
            : null;
        },
      });

      expect(await screen.findByText("Cloud Line")).toBeInTheDocument();
      await startModeSwitchDisconnect();

      reconnectableState.meta = [
        {
          id: "acc-wa-1",
          platform_user_id: "wa-phone-1",
          platform_username: "Cloud Line",
          connection_mode: "cloud_api",
          updated_at: "2026-04-01T00:00:00Z",
        },
      ];
      await act(async () => {
        disconnectDeferred.resolve({ data: { success: true }, error: null });
        await disconnectDeferred.promise;
      });

      await waitFor(() => {
        expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");
      });
      await userEvent.click(screen.getByRole("button", { name: "Cancel cleanup navigation" }));
      expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("unblocked");

      // Allow cleanup attempts afterwards so a missed reconciliation would visibly strip ?account=.
      cleanupBlockState.blockCleanup = false;
      cleanupBlockState.cleanupAttempts = [];

      const reconnectRow = await screen.findByTestId("reconnectable-account");
      reconnectableState.meta = [];
      await userEvent.click(within(reconnectRow).getByRole("button", { name: "Reconnect" }));
      await act(async () => {
        reconnectDeferred.resolve({ data: { success: true }, error: null });
        await reconnectDeferred.promise;
      });
      await waitFor(() => {
        expect(client.getQueryState(["social_accounts", "user-1"])?.fetchStatus).toBe("fetching");
      });

      // Start a same-account navigation (new location key) before the accounts refresh commits.
      await userEvent.click(screen.getByRole("link", { name: "Refresh account view" }));
      expect(router.state.navigation.state).toBe("loading");
      if (withQueuedTab) {
        await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
      }

      // Settle both the accounts refresh and the idle navigation in the same act() batch.
      await act(async () => {
        reconnectAccountsDeferred.resolve([cloudLineAccount, coexLineAccount]);
        navLoaderDeferred.resolve(null);
        await Promise.all([reconnectAccountsDeferred.promise, navLoaderDeferred.promise]);
      });

      await waitFor(() => {
        expect(router.state.navigation.state).toBe("idle");
      });
      expect(cleanupBlockState.cleanupAttempts).toEqual([]);

      if (withQueuedTab) {
        await waitFor(() => {
          expect(router.state.location.search).toBe("?account=acc-wa-1&filter=active&tab=diagnostics");
        });
        expect(screen.getByTestId("wa-diagnostics")).toHaveTextContent("acc-wa-1");
        await userEvent.click(screen.getByRole("tab", { name: "Connect" }));
      } else {
        expect(router.state.location.search).toBe("?account=acc-wa-1&filter=active");
      }

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Switch to Coexistence" })).toBeInTheDocument();
      });
      expect(screen.getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
      expect(screen.queryByTestId("reconnectable-account")).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(new URLSearchParams(router.state.location.search).get("account")).toBe("acc-wa-1");
    },
  );

  it("clears disconnect markers on reconnect even when the post-disconnect accounts fetch rejects in the eviction batch", async () => {
    const cloudLineAccount = makeFollowUpAccount({
      id: "acc-wa-1",
      platform_user_id: "wa-phone-1",
      platform_username: "Cloud Line",
    });
    const coexLineAccount = makeFollowUpAccount({
      id: "acc-wa-2",
      platform_user_id: "wa-phone-2",
      platform_username: "Coex Line",
      connection_mode: "coexistence",
      connected_at: "2026-03-01T00:00:00Z",
    });

    let fetchCount = 0;
    messagingState.fetchAccounts = () => {
      fetchCount += 1;
      if (fetchCount === 1) return Promise.resolve([cloudLineAccount, coexLineAccount]);
      if (fetchCount === 2) return Promise.reject(new Error("Temporary network failure"));
      return Promise.resolve([cloudLineAccount, coexLineAccount]);
    };

    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    const reconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "disconnect") return disconnectDeferred.promise;
      if (action === "reconnect") return reconnectDeferred.promise;
      return Promise.resolve({ data: {}, error: null });
    });

    const { router, client } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: <CleanupBlocker />,
    });

    expect(await screen.findByText("Cloud Line")).toBeInTheDocument();
    await startModeSwitchDisconnect();

    reconnectableState.meta = [
      {
        id: "acc-wa-1",
        platform_user_id: "wa-phone-1",
        platform_username: "Cloud Line",
        connection_mode: "cloud_api",
        updated_at: "2026-04-01T00:00:00Z",
      },
    ];

    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    await waitFor(() => {
      expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");
    });
    expect(client.getQueryState(["social_accounts", "user-1"])?.status).toBe("error");

    await userEvent.click(screen.getByRole("button", { name: "Cancel cleanup navigation" }));
    expect(router.state.location.search).toBe("?account=acc-wa-1");

    const reconnectRow = await screen.findByTestId("reconnectable-account");
    expect(screen.queryByRole("button", { name: "Switch to Coexistence" })).not.toBeInTheDocument();

    reconnectableState.meta = [];
    await userEvent.click(within(reconnectRow).getByRole("button", { name: "Reconnect" }));
    await act(async () => {
      reconnectDeferred.resolve({ data: { success: true }, error: null });
      await reconnectDeferred.promise;
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Switch to Coexistence" })).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
    expect(screen.queryByTestId("reconnectable-account")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(router.state.location.search).toBe("?account=acc-wa-1");

    cleanupBlockState.blockCleanup = false;
    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
    await waitFor(() => {
      expect(router.state.location.search).toBe("?account=acc-wa-1&tab=diagnostics");
    });
    expect(screen.getByTestId("wa-diagnostics")).toHaveTextContent("acc-wa-1");
  });

  it.each([
    { otherState: "loading" as const },
    { otherState: "error" as const },
  ])(
    "reconciles reactivation when an unrelated observed social_accounts query is in $otherState state",
    async ({ otherState }) => {
      const cloudLineAccount = makeFollowUpAccount({
        id: "acc-wa-1",
        platform_user_id: "wa-phone-1",
        platform_username: "Cloud Line",
      });
      const coexLineAccount = makeFollowUpAccount({
        id: "acc-wa-2",
        platform_user_id: "wa-phone-2",
        platform_username: "Coex Line",
        connection_mode: "coexistence",
        connected_at: "2026-03-01T00:00:00Z",
      });

      let serverAccounts: TestMessagingAccount[] = [cloudLineAccount, coexLineAccount];
      messagingState.fetchAccounts = async () => [...serverAccounts];

      const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
      invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
        if (options?.body?.action === "disconnect") return disconnectDeferred.promise;
        return Promise.resolve({ data: {}, error: null });
      });

      const { router, client } = await renderDataRouterSetup({
        initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
        controls: <CleanupBlocker />,
      });

      const otherUserDeferred = makeDeferred<TestMessagingAccount[]>();
      const otherUserKey = socialAccountsQueryKey("other-user");
      const otherObserver = new QueryObserver<TestMessagingAccount[]>(client, {
        queryKey: otherUserKey,
        queryFn: () =>
          otherState === "loading"
            ? otherUserDeferred.promise
            : Promise.reject(new Error("Other user fetch failed")),
        retry: false,
      });
      const unsubscribeOther = otherObserver.subscribe(() => {});

      try {
        await waitFor(() => {
          const otherQuery = client.getQueryState(otherUserKey);
          if (otherState === "loading") {
            expect(otherQuery?.status).toBe("pending");
            expect(otherQuery?.fetchStatus).toBe("fetching");
          } else {
            expect(otherQuery?.status).toBe("error");
          }
        });

        expect(await screen.findByText("Cloud Line")).toBeInTheDocument();
        await startModeSwitchDisconnect();

        serverAccounts = [coexLineAccount];
        reconnectableState.meta = [
          {
            id: "acc-wa-1",
            platform_user_id: "wa-phone-1",
            platform_username: "Cloud Line",
            connection_mode: "cloud_api",
            updated_at: "2026-04-01T00:00:00Z",
          },
        ];

        await act(async () => {
          disconnectDeferred.resolve({ data: { success: true }, error: null });
          await disconnectDeferred.promise;
        });

        await waitFor(() => {
          expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");
        });
        await userEvent.click(screen.getByRole("button", { name: "Cancel cleanup navigation" }));
        cleanupBlockState.blockCleanup = false;
        cleanupBlockState.cleanupAttempts = [];

        // Reactivate via accounts refresh (without useWhatsAppReconnect) while other-user stays loading/errored.
        serverAccounts = [cloudLineAccount, coexLineAccount];
        reconnectableState.meta = [];
        await act(async () => {
          await client.invalidateQueries({ queryKey: socialAccountsQueryKey("user-1") });
        });

        await waitFor(() => {
          expect(screen.getByRole("button", { name: "Switch to Coexistence" })).toBeInTheDocument();
        });
        expect(screen.getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
        expect(cleanupBlockState.cleanupAttempts).toEqual([]);

        await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
        await waitFor(() => {
          expect(router.state.location.search).toBe("?account=acc-wa-1&tab=diagnostics");
        });
        expect(screen.getByTestId("wa-diagnostics")).toHaveTextContent("acc-wa-1");
      } finally {
        unsubscribeOther();
        otherUserDeferred.resolve([]);
      }
    },
  );

  it("preserves ?account= when switching to Diagnostics after reconnect succeeds while accounts refetch is still pending", async () => {
    const cloudLineAccount = makeFollowUpAccount({
      id: "acc-wa-1",
      platform_user_id: "wa-phone-1",
      platform_username: "Cloud Line",
    });
    const coexLineAccount = makeFollowUpAccount({
      id: "acc-wa-2",
      platform_user_id: "wa-phone-2",
      platform_username: "Coex Line",
      connection_mode: "coexistence",
      connected_at: "2026-03-01T00:00:00Z",
    });

    const reconnectAccountsDeferred = makeDeferred<TestMessagingAccount[]>();
    let fetchCount = 0;
    messagingState.fetchAccounts = () => {
      fetchCount += 1;
      if (fetchCount === 1) return Promise.resolve([cloudLineAccount, coexLineAccount]);
      if (fetchCount === 2) return Promise.resolve([coexLineAccount]);
      return reconnectAccountsDeferred.promise;
    };

    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    const reconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "disconnect") return disconnectDeferred.promise;
      if (action === "reconnect") return reconnectDeferred.promise;
      return Promise.resolve({ data: {}, error: null });
    });

    const { router, client } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: <CleanupBlocker />,
    });

    expect(await screen.findByText("Cloud Line")).toBeInTheDocument();
    await startModeSwitchDisconnect();

    reconnectableState.meta = [
      {
        id: "acc-wa-1",
        platform_user_id: "wa-phone-1",
        platform_username: "Cloud Line",
        connection_mode: "cloud_api",
        updated_at: "2026-04-01T00:00:00Z",
      },
    ];

    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    await waitFor(() => {
      expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");
    });
    await userEvent.click(screen.getByRole("button", { name: "Cancel cleanup navigation" }));
    cleanupBlockState.blockCleanup = false;
    cleanupBlockState.cleanupAttempts = [];

    const reconnectRow = await screen.findByTestId("reconnectable-account");
    reconnectableState.meta = [];
    await userEvent.click(within(reconnectRow).getByRole("button", { name: "Reconnect" }));
    await act(async () => {
      reconnectDeferred.resolve({ data: { success: true }, error: null });
      await reconnectDeferred.promise;
    });

    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: "WhatsApp reconnected" }));
      expect(client.getQueryState(socialAccountsQueryKey("user-1"))?.fetchStatus).toBe("fetching");
    });

    // Active controls stay gated until the refreshed list arrives, and no unavailable alert renders.
    expect(screen.queryByRole("button", { name: "Switch to Coexistence" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Switching to Diagnostics while the accounts refetch is still pending preserves ?account=.
    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
    await waitFor(() => {
      expect(router.state.location.search).toBe("?account=acc-wa-1&tab=diagnostics");
    });
    expect(cleanupBlockState.cleanupAttempts).toEqual([]);
    expect(screen.queryByTestId("wa-diagnostics")).not.toBeInTheDocument();

    // Once the accounts refetch resolves, Diagnostics targets the reconnected account.
    await act(async () => {
      reconnectAccountsDeferred.resolve([cloudLineAccount, coexLineAccount]);
      await reconnectAccountsDeferred.promise;
    });

    expect(router.state.location.search).toBe("?account=acc-wa-1&tab=diagnostics");
    expect(await screen.findByTestId("wa-diagnostics")).toHaveTextContent("acc-wa-1");

    await userEvent.click(screen.getByRole("tab", { name: "Connect" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Switch to Coexistence" })).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
  });
});

describe("WhatsApp Setup QR reconnect lock across Connect-tab unmount/remount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invokeMock.mockReset();
    accountRead.data = null;
    accountRead.error = null;
    accountRead.resolveNext = null;
    authOwner.id = "user-1";
    messagingState.isLoading = false;
    messagingState.userId = "user-1";
    messagingState.isError = false;
    messagingState.fetchAccounts = null;
    messagingState.accounts = [];
    reconnectableState.meta = [];
    reconnectableState.fetchQr = null;
    reconnectableState.qr = [
      {
        id: "qr-acc-1",
        platform_user_id: "96597950350",
        platform_username: "Direct QR Support",
        connection_mode: "evolution_qr",
        updated_at: "2026-10-01T12:00:00Z",
      },
    ];
  });

  it("preserves the reconnect lock when switching away from Connect and back while a scanner mismatch retry is pending", async () => {
    const deferredRetry = makeDeferred<{
      data: { success: boolean; qr: string; state: string };
      error: null;
    }>();
    let reconnectCalls = 0;

    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "reconnect_qr") {
        reconnectCalls += 1;
        if (reconnectCalls === 1) {
          return Promise.resolve({
            data: { success: true, social_account_id: "qr-acc-1", qr: "initial-qr", state: "connecting" },
            error: null,
          });
        }
        return deferredRetry.promise;
      }
      if (action === "get_qr_status") {
        return Promise.resolve({
          data: {
            success: true,
            social_account_id: "qr-acc-1",
            qr: null,
            state: "number_mismatch",
            expected_last4: "0350",
          },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    renderSetupFlow("/messaging/whatsapp/setup");

    const initialRow = await screen.findByTestId("reconnectable-account");
    await userEvent.click(within(initialRow).getByRole("button", { name: "Reconnect" }));

    const dialog = await screen.findByRole("dialog");
    const retryBtn = await within(dialog).findByRole("button", { name: "Scan the right phone" });
    await userEvent.click(retryBtn);
    expect(reconnectCalls).toBe(2);

    // Close the scanner while the mismatch retry is still in flight.
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // Switch away from Connect (unmounting WhatsAppSetup) and back (remounting WhatsAppSetup).
    await userEvent.click(screen.getByRole("tab", { name: "Webhooks" }));
    expect(screen.getByTestId("webhooks-manager")).toBeInTheDocument();
    expect(screen.queryByTestId("reconnectable-account")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("tab", { name: "Connect" }));
    const remountedRow = await screen.findByTestId("reconnectable-account");
    const remountedReconnectBtn = within(remountedRow).getByRole("button", { name: "Reconnect" });
    const remountedDeleteBtn = within(remountedRow).getByRole("button", { name: "Delete permanently" });

    expect(remountedReconnectBtn).toBeDisabled();
    expect(remountedDeleteBtn).toBeDisabled();

    // Attempting to click Reconnect again cannot dispatch another reconnect_qr call.
    await userEvent.click(remountedReconnectBtn);
    expect(reconnectCalls).toBe(2);

    await act(async () => {
      deferredRetry.resolve({
        data: { success: true, qr: "retried-qr", state: "connecting" },
        error: null,
      });
      await deferredRetry.promise;
    });

    await waitFor(() => expect(remountedReconnectBtn).toBeEnabled());
    expect(remountedDeleteBtn).toBeEnabled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps Reconnect and Delete locked and blocks a second reconnect_qr across leaving and returning to the Setup route (Issue #644)", async () => {
    const deferredRetry = makeDeferred<{
      data: { success: boolean; qr: string; state: string };
      error: null;
    }>();
    let reconnectCalls = 0;

    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "reconnect_qr") {
        reconnectCalls += 1;
        if (reconnectCalls === 1) {
          return Promise.resolve({
            data: { success: true, social_account_id: "qr-acc-1", qr: "initial-qr", state: "connecting" },
            error: null,
          });
        }
        if (reconnectCalls === 2) {
          return deferredRetry.promise;
        }
        return Promise.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "post-settle-qr", state: "connecting" },
          error: null,
        });
      }
      if (action === "get_qr_status") {
        return Promise.resolve({
          data: {
            success: true,
            social_account_id: "qr-acc-1",
            qr: null,
            state: "number_mismatch",
            expected_last4: "0350",
          },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    try {
      renderSetupFlow("/messaging/whatsapp/setup");

      const initialRow = await screen.findByTestId("reconnectable-account");
      await userEvent.click(within(initialRow).getByRole("button", { name: "Reconnect" }));

      const dialog = await screen.findByRole("dialog");
      const retryBtn = await within(dialog).findByRole("button", { name: "Scan the right phone" });
      await userEvent.click(retryBtn);
      expect(reconnectCalls).toBe(2);

      // Leave the Setup route completely (unmounting Setup) while the mismatch retry is still pending.
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      expect(screen.getByText("Dashboard")).toBeInTheDocument();
      expect(screen.queryByTestId("reconnectable-account")).not.toBeInTheDocument();

      // Return to Setup while the deferred retry is still in flight: buttons stay locked.
      await userEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      const returnedRow = await screen.findByTestId("reconnectable-account");
      const returnedReconnectBtn = within(returnedRow).getByRole("button", { name: "Reconnect" });
      const returnedDeleteBtn = within(returnedRow).getByRole("button", { name: "Delete permanently" });

      expect(returnedReconnectBtn).toBeDisabled();
      expect(returnedDeleteBtn).toBeDisabled();

      // Clicking Reconnect again must not send a second reconnect_qr until the first settles.
      await userEvent.click(returnedReconnectBtn);
      expect(reconnectCalls).toBe(2);

      await act(async () => {
        deferredRetry.resolve({
          data: { success: true, qr: "retried-qr", state: "connecting" },
          error: null,
        });
        await deferredRetry.promise;
      });

      await waitFor(() => expect(returnedReconnectBtn).toBeEnabled());
      expect(returnedDeleteBtn).toBeEnabled();

      // Once settled, a new reconnect attempt is allowed again.
      await userEvent.click(returnedReconnectBtn);
      await waitFor(() => expect(reconnectCalls).toBe(3));
    } finally {
      deferredRetry.resolve({
        data: { success: true, qr: "cleanup-qr", state: "connecting" },
        error: null,
      });
    }
  });

  it("releases the route-level reconnect lock if the deferred retry settles while away from Setup", async () => {
    const deferredRetry = makeDeferred<{
      data: { success: boolean; qr: string; state: string };
      error: null;
    }>();
    let reconnectCalls = 0;

    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "reconnect_qr") {
        reconnectCalls += 1;
        if (reconnectCalls === 1) {
          return Promise.resolve({
            data: { success: true, social_account_id: "qr-acc-1", qr: "initial-qr", state: "connecting" },
            error: null,
          });
        }
        return deferredRetry.promise;
      }
      if (action === "get_qr_status") {
        return Promise.resolve({
          data: {
            success: true,
            social_account_id: "qr-acc-1",
            qr: null,
            state: "number_mismatch",
            expected_last4: "0350",
          },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    try {
      renderSetupFlow("/messaging/whatsapp/setup");

      const initialRow = await screen.findByTestId("reconnectable-account");
      await userEvent.click(within(initialRow).getByRole("button", { name: "Reconnect" }));

      const dialog = await screen.findByRole("dialog");
      await userEvent.click(await within(dialog).findByRole("button", { name: "Scan the right phone" }));
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

      await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      expect(screen.getByText("Dashboard")).toBeInTheDocument();

      // Settle while Setup is unmounted, then return to Setup.
      await act(async () => {
        deferredRetry.resolve({
          data: { success: true, qr: "retried-qr", state: "connecting" },
          error: null,
        });
        await deferredRetry.promise;
      });

      await userEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      const returnedRow = await screen.findByTestId("reconnectable-account");
      expect(within(returnedRow).getByRole("button", { name: "Reconnect" })).toBeEnabled();
      expect(within(returnedRow).getByRole("button", { name: "Delete permanently" })).toBeEnabled();
    } finally {
      deferredRetry.resolve({
        data: { success: true, qr: "cleanup-qr", state: "connecting" },
        error: null,
      });
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => {
      emitAuthStateChange("SIGNED_OUT", null);
    });
  });

  it("releases the route-level reconnect lock and shows the generic error after QR_RECONNECT_TIMEOUT_MS if functions.invoke stalls (Issue #644)", async () => {
    // The signal is captured in a holder, so the narrowing of a `let` variable never
    // hides the signal from a strict type check.
    const captured: { signal: AbortSignal | null } = { signal: null };
    invokeMock.mockImplementation((_fn: string, options?: { signal?: AbortSignal }) => {
      captured.signal = options?.signal ?? null;
      return new Promise<never>(() => {});
    });

    vi.useFakeTimers();
    try {
      renderSetupFlow("/messaging/whatsapp/setup");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const initialRow = screen.getByTestId("reconnectable-account");
      fireEvent.click(within(initialRow).getByRole("button", { name: "Reconnect" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(captured.signal).toBeInstanceOf(AbortSignal);
      expect(captured.signal?.aborted).toBe(false);

      // Leave Setup while the invocation is stalled.
      fireEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      expect(screen.getByText("Dashboard")).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
      });

      expect(captured.signal?.aborted).toBe(true);
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't start the reconnect. Try again in a minute.",
          variant: "destructive",
        }),
      );

      // Returning to Setup after the deadline shows both buttons unlocked.
      fireEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const returnedRow = screen.getByTestId("reconnectable-account");
      expect(within(returnedRow).getByRole("button", { name: "Reconnect" })).toBeEnabled();
      expect(within(returnedRow).getByRole("button", { name: "Delete permanently" })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["unknown", "connected"] as const)(
    "drops Attempt #1 late %s reconciliation outcome via qrReconnectLock.captureAttemptGuard after Connect-tab unmount/remount and Attempt #2 start (PRRT_kwDOTBx00c7ACRVM)",
    async (lateOutcome) => {
      const dbDeferred = makeDeferred<{
        data: { id: string; is_active: boolean | null } | null;
        error: { message: string } | null;
      }>();
      const attempt1StatusDeferred = makeDeferred<{
        data: { qr: string | null; state: string | null } | null;
        error: { message: string } | null;
      }>();
      accountRead.resolveNext = () => dbDeferred.promise;

      let reconnectCalls = 0;
      invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
        const action = options?.body?.action;
        if (action === "reconnect_qr") {
          reconnectCalls += 1;
          if (reconnectCalls === 1) {
            return new Promise<never>(() => {});
          }
          return Promise.resolve({
            data: { success: true, social_account_id: "qr-acc-1", qr: "attempt-2-qr", state: "connecting" },
            error: null,
          });
        }
        if (action === "get_qr_status") {
          // Only Attempt #1 calls get_qr_status when its DB read settles as inactive.
          // Attempt #2's scanner polls get_qr_status too, so return connecting after Attempt #2 starts.
          return reconnectCalls < 2
            ? attempt1StatusDeferred.promise
            : Promise.resolve({
                data: { success: true, social_account_id: "qr-acc-1", qr: "attempt-2-qr", state: "connecting" },
                error: null,
              });
        }
        return Promise.resolve({ data: {}, error: null });
      });

      vi.useFakeTimers();
      try {
        renderSetupFlow("/messaging/whatsapp/setup");

        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        const initialRow = screen.getByTestId("reconnectable-account");
        fireEvent.click(within(initialRow).getByRole("button", { name: "Reconnect" }));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
          await vi.advanceTimersByTimeAsync(0);
        });

        // Switch away to Webhooks (unmounts WhatsAppSetup) and back to Connect (remounts WhatsAppSetup under Setup's qrReconnectLock).
        const webhooksTab = screen.getByRole("tab", { name: "Webhooks" });
        fireEvent.mouseDown(webhooksTab, { button: 0 });
        fireEvent.click(webhooksTab);
        expect(screen.getByTestId("webhooks-manager")).toBeInTheDocument();

        const connectTab = screen.getByRole("tab", { name: "Connect" });
        fireEvent.mouseDown(connectTab, { button: 0 });
        fireEvent.click(connectTab);

        const remountedRow = screen.getByTestId("reconnectable-account");
        const remountedReconnectBtn = within(remountedRow).getByRole("button", { name: "Reconnect" });
        expect(remountedReconnectBtn).toBeEnabled();

        // Start Attempt #2 while Attempt #1's reconciliation is still pending.
        fireEvent.click(remountedReconnectBtn);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(screen.getByRole("dialog")).toBeInTheDocument();

        // Settle Attempt #1's pending reconciliation; qrReconnectLock.captureAttemptGuard must drop it.
        await act(async () => {
          if (lateOutcome === "connected") {
            dbDeferred.resolve({ data: { id: "qr-acc-1", is_active: true }, error: null });
          } else {
            dbDeferred.resolve({ data: null, error: { message: "late db fail" } });
            attempt1StatusDeferred.resolve({ data: null, error: { message: "late bridge fail" } });
          }
          await vi.advanceTimersByTimeAsync(0);
        });

        expect(toastSpy).not.toHaveBeenCalled();
        expect(screen.getByRole("dialog")).toBeInTheDocument();
      } finally {
        dbDeferred.resolve({ data: null, error: null });
        attempt1StatusDeferred.resolve({ data: null, error: null });
        vi.useRealTimers();
      }
    },
  );

  it("drops Attempt #1 late connected reconciliation outcome after a full Setup route unmount/remount and an Attempt #2 start (PRRT_kwDOTBx00c7AbJnn)", async () => {
    const dbDeferred = makeDeferred<{
      data: { id: string; is_active: boolean | null } | null;
      error: { message: string } | null;
    }>();
    accountRead.resolveNext = () => dbDeferred.promise;

    // The list of numbers is read again whenever the account lists are refreshed, so a
    // refresh that belongs to a dropped attempt is visible here.
    const qrListFetch = vi.fn(() => Promise.resolve(reconnectableState.qr));
    reconnectableState.fetchQr = qrListFetch;

    let reconnectCalls = 0;
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "reconnect_qr") {
        reconnectCalls += 1;
        if (reconnectCalls === 1) {
          return new Promise<never>(() => {});
        }
        return Promise.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "attempt-2-qr", state: "connecting" },
          error: null,
        });
      }
      if (action === "get_qr_status") {
        return reconnectCalls < 2
          ? Promise.resolve({ data: { qr: null, state: null }, error: null })
          : Promise.resolve({
              data: { success: true, social_account_id: "qr-acc-1", qr: "attempt-2-qr", state: "connecting" },
              error: null,
            });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    vi.useFakeTimers();
    try {
      renderSetupFlow("/messaging/whatsapp/setup");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const initialRow = screen.getByTestId("reconnectable-account");
      fireEvent.click(within(initialRow).getByRole("button", { name: "Reconnect" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(0);
      });

      // Leave the Setup route entirely: the page that owns the attempt counter is
      // unmounted, so a counter kept inside it would start over.
      fireEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      expect(screen.getByText("Dashboard")).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // Come back to the Setup route.
      fireEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const remountedRow = screen.getByTestId("reconnectable-account");
      const remountedReconnectBtn = within(remountedRow).getByRole("button", { name: "Reconnect" });
      expect(remountedReconnectBtn).toBeEnabled();

      // Start Attempt #2 while Attempt #1's reconciliation is still pending.
      fireEvent.click(remountedReconnectBtn);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("dialog")).toBeInTheDocument();

      const fetchesBefore = qrListFetch.mock.calls.length;

      // Attempt #1's reconciliation settles as connected, but Attempt #2 superseded it.
      await act(async () => {
        dbDeferred.resolve({ data: { id: "qr-acc-1", is_active: true }, error: null });
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(toastSpy).not.toHaveBeenCalled();
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      // A dropped attempt does not refresh the account lists either.
      expect(qrListFetch.mock.calls.length).toBe(fetchesBefore);
    } finally {
      dbDeferred.resolve({ data: null, error: null });
      vi.useRealTimers();
    }
  });

  it("drops Attempt #1 late unknown reconciliation outcome after a full Setup route unmount/remount and an Attempt #2 start (PRRT_kwDOTBx00c7AbJnn)", async () => {
    const dbDeferred = makeDeferred<{
      data: { id: string; is_active: boolean | null } | null;
      error: { message: string } | null;
    }>();
    const attempt1StatusDeferred = makeDeferred<{
      data: { qr: string | null; state: string | null } | null;
      error: { message: string } | null;
    }>();
    accountRead.resolveNext = () => dbDeferred.promise;

    let reconnectCalls = 0;
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "reconnect_qr") {
        reconnectCalls += 1;
        if (reconnectCalls === 1) {
          return new Promise<never>(() => {});
        }
        return Promise.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "attempt-2-qr", state: "connecting" },
          error: null,
        });
      }
      if (action === "get_qr_status") {
        // Only Attempt #1 reads the bridge status while it is still reconciling; the
        // scanner of Attempt #2 polls it too, so it answers from then on.
        return reconnectCalls < 2
          ? attempt1StatusDeferred.promise
          : Promise.resolve({
              data: { success: true, social_account_id: "qr-acc-1", qr: "attempt-2-qr", state: "connecting" },
              error: null,
            });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    vi.useFakeTimers();
    try {
      renderSetupFlow("/messaging/whatsapp/setup");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const initialRow = screen.getByTestId("reconnectable-account");
      fireEvent.click(within(initialRow).getByRole("button", { name: "Reconnect" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(0);
      });

      // The account is not active, so Attempt #1 asks the bridge for the code it
      // holds, and that read stays pending.
      await act(async () => {
        dbDeferred.resolve({ data: { id: "qr-acc-1", is_active: false }, error: null });
        await vi.advanceTimersByTimeAsync(0);
      });

      // Leave the Setup route entirely: the page that owns the attempt counter is
      // unmounted, so a counter kept inside it would start over.
      fireEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      expect(screen.getByText("Dashboard")).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // Come back to the Setup route.
      fireEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const remountedRow = screen.getByTestId("reconnectable-account");
      const remountedReconnectBtn = within(remountedRow).getByRole("button", { name: "Reconnect" });
      expect(remountedReconnectBtn).toBeEnabled();

      // Start Attempt #2 while Attempt #1's reconciliation is still pending.
      fireEvent.click(remountedReconnectBtn);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("dialog")).toBeInTheDocument();

      // Attempt #1's reconciliation finds nothing, but Attempt #2 superseded it, so no
      // failure is reported over the scanner that is already open.
      await act(async () => {
        attempt1StatusDeferred.resolve({ data: null, error: { message: "late bridge fail" } });
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(toastSpy).not.toHaveBeenCalled();
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    } finally {
      dbDeferred.resolve({ data: null, error: null });
      attempt1StatusDeferred.resolve({ data: null, error: null });
      vi.useRealTimers();
    }
  });

  it("scopes the route-level reconnect lock by authenticated user so switching users without reload never inherits or clobbers another user's lock (Issue #644)", async () => {
    const userADeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();
    const userBDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();

    invokeMock.mockImplementation((_fn: string, options?: { body?: { social_account_id?: string } }) => {
      if (options?.body?.social_account_id === "qr-acc-1") return userADeferred.promise;
      if (options?.body?.social_account_id === "qr-acc-2") return userBDeferred.promise;
      return Promise.resolve({ data: {}, error: null });
    });

    try {
      // User A starts a QR reconnect that remains in flight.
      const view = renderSetupFlow("/messaging/whatsapp/setup");
      const userARow = await screen.findByTestId("reconnectable-account");
      await userEvent.click(within(userARow).getByRole("button", { name: "Reconnect" }));
      expect(within(userARow).getByRole("button", { name: "Reconnect" })).toBeDisabled();
      expect(within(userARow).getByRole("button", { name: "Delete permanently" })).toBeDisabled();

      // Switch to User B in the same tab without a full page reload.
      view.unmount();
      messagingState.userId = "user-2";
      reconnectableState.qr = [
        {
          id: "qr-acc-2",
          platform_user_id: "96597950351",
          platform_username: "User B QR",
          connection_mode: "evolution_qr",
          updated_at: "2026-10-02T12:00:00Z",
        },
      ];
      const userBView = renderSetupFlow("/messaging/whatsapp/setup");

      const userBRow = await screen.findByTestId("reconnectable-account");
      const userBReconnectBtn = within(userBRow).getByRole("button", { name: "Reconnect" });
      const userBDeleteBtn = within(userBRow).getByRole("button", { name: "Delete permanently" });

      // User B must not inherit User A's pending lock.
      expect(userBReconnectBtn).toBeEnabled();
      expect(userBDeleteBtn).toBeEnabled();

      // User B acquires their own lock; User A's stale request settling later must not release it.
      await userEvent.click(userBReconnectBtn);
      expect(userBReconnectBtn).toBeDisabled();
      expect(userBDeleteBtn).toBeDisabled();

      await act(async () => {
        userADeferred.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "user-a-qr", state: "connecting" },
          error: null,
        });
        await userADeferred.promise;
      });

      expect(userBReconnectBtn).toBeDisabled();
      expect(userBDeleteBtn).toBeDisabled();

      await act(async () => {
        userBDeferred.resolve({
          data: { success: true, social_account_id: "qr-acc-2", qr: "user-b-qr", state: "connecting" },
          error: null,
        });
        await userBDeferred.promise;
      });

      await waitFor(() => expect(userBReconnectBtn).toBeEnabled());
      expect(userBDeleteBtn).toBeEnabled();
      userBView.unmount();
    } finally {
      userADeferred.resolve({
        data: { success: true, social_account_id: "qr-acc-1", qr: "cleanup-a", state: "connecting" },
        error: null,
      });
      userBDeferred.resolve({
        data: { success: true, social_account_id: "qr-acc-2", qr: "cleanup-b", state: "connecting" },
        error: null,
      });
    }
  });

  it("clears the user's reconnect lock on sign-out and keeps a pre-signout request from releasing a post-signin lock (Issue #644)", async () => {
    const preSignOutDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();
    const postSignInDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();
    let callCount = 0;

    invokeMock.mockImplementation(() => {
      callCount += 1;
      return callCount === 1 ? preSignOutDeferred.promise : postSignInDeferred.promise;
    });

    try {
      const view = renderSetupFlow("/messaging/whatsapp/setup");
      const firstRow = await screen.findByTestId("reconnectable-account");
      await userEvent.click(within(firstRow).getByRole("button", { name: "Reconnect" }));
      expect(within(firstRow).getByRole("button", { name: "Reconnect" })).toBeDisabled();

      // User signs out while Setup is unmounted, then signs back in as the same user.
      view.unmount();
      act(() => {
        emitAuthStateChange("SIGNED_OUT", null);
        emitAuthStateChange("SIGNED_IN", { user: { id: "user-1" } });
      });

      const signedBackInView = renderSetupFlow("/messaging/whatsapp/setup");
      const rowAfterSignIn = await screen.findByTestId("reconnectable-account");
      const reconnectBtn = within(rowAfterSignIn).getByRole("button", { name: "Reconnect" });
      const deleteBtn = within(rowAfterSignIn).getByRole("button", { name: "Delete permanently" });

      expect(reconnectBtn).toBeEnabled();
      expect(deleteBtn).toBeEnabled();

      // Start a new reconnect after signing back in.
      await userEvent.click(reconnectBtn);
      expect(reconnectBtn).toBeDisabled();
      expect(deleteBtn).toBeDisabled();

      // Pre-signout request settles later and must NOT unlock the post-signin request or open a scanner.
      await act(async () => {
        preSignOutDeferred.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "stale-qr", state: "connecting" },
          error: null,
        });
        await preSignOutDeferred.promise;
      });

      expect(reconnectBtn).toBeDisabled();
      expect(deleteBtn).toBeDisabled();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(toastSpy).not.toHaveBeenCalled();

      await act(async () => {
        postSignInDeferred.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "fresh-qr", state: "connecting" },
          error: null,
        });
        await postSignInDeferred.promise;
      });

      await waitFor(() => expect(reconnectBtn).toBeEnabled());
      expect(deleteBtn).toBeEnabled();
      expect(await screen.findByRole("dialog")).toBeInTheDocument();
      signedBackInView.unmount();
    } finally {
      preSignOutDeferred.resolve({
        data: { success: true, social_account_id: "qr-acc-1", qr: "cleanup-1", state: "connecting" },
        error: null,
      });
      postSignInDeferred.resolve({
        data: { success: true, social_account_id: "qr-acc-1", qr: "cleanup-2", state: "connecting" },
        error: null,
      });
    }
  });

  it("remounts WhatsAppSetup on in-place user A->B switch without unmounting Setup so B never inherits A's open scanner or pending reconnect", async () => {
    const userADeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();
    let reconnectCalls = 0;

    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "reconnect_qr") {
        reconnectCalls += 1;
        if (reconnectCalls === 1) {
          return Promise.resolve({
            data: { success: true, social_account_id: "qr-acc-1", qr: "user-a-initial-qr", state: "connecting" },
            error: null,
          });
        }
        return userADeferred.promise;
      }
      if (action === "get_qr_status") {
        return Promise.resolve({
          data: {
            success: true,
            social_account_id: "qr-acc-1",
            qr: null,
            state: "number_mismatch",
            expected_last4: "0350",
          },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const renderInPlaceTree = () => (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/messaging/whatsapp/setup"]}>
          <Setup />
        </MemoryRouter>
      </QueryClientProvider>
    );

    try {
      const view = render(renderInPlaceTree());
      const userARow = await screen.findByTestId("reconnectable-account");
      await userEvent.click(within(userARow).getByRole("button", { name: "Reconnect" }));

      const dialog = await screen.findByRole("dialog");
      const retryBtn = await within(dialog).findByRole("button", { name: "Scan the right phone" });
      await userEvent.click(retryBtn);

      // Switch directly from User A to User B in-place without unmounting Setup.
      messagingState.userId = "user-2";
      reconnectableState.qr = [
        {
          id: "qr-acc-2",
          platform_user_id: "96597950351",
          platform_username: "User B QR",
          connection_mode: "evolution_qr",
          updated_at: "2026-10-02T12:00:00Z",
        },
      ];
      view.rerender(renderInPlaceTree());

      // Remounted WhatsAppSetup for User B must have closed User A's scanner and unlocked User B's controls.
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      const userBRow = await screen.findByTestId("reconnectable-account");
      expect(within(userBRow).getByText("User B QR")).toBeInTheDocument();
      expect(within(userBRow).getByRole("button", { name: "Reconnect" })).toBeEnabled();
      expect(within(userBRow).getByRole("button", { name: "Delete permanently" })).toBeEnabled();

      // Settling User A's deferred reconnect must NOT open a scanner or toast in User B's session.
      await act(async () => {
        userADeferred.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "stale-user-a-qr", state: "connecting" },
          error: null,
        });
        await userADeferred.promise;
      });

      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(toastSpy).not.toHaveBeenCalled();
    } finally {
      userADeferred.resolve({
        data: { success: true, social_account_id: "qr-acc-1", qr: "cleanup-a", state: "connecting" },
        error: null,
      });
    }
  });

  it.each([
    [
      "success",
      {
        data: { success: true, social_account_id: "qr-acc-1", qr: "stale-qr", state: "connecting" },
        error: null,
      },
    ],
    [
      "failure",
      {
        data: null,
        error: new Error("late failure from previous session"),
      },
    ],
  ])("drops a late %s reconnect result from an ended auth session with no toast or scanner state update", async (_kind, settledOutcome) => {
    const userADeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string } | null;
      error: Error | null;
    }>();
    invokeMock.mockReturnValueOnce(userADeferred.promise);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const renderInPlaceTree = () => (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/messaging/whatsapp/setup"]}>
          <Setup />
        </MemoryRouter>
      </QueryClientProvider>
    );

    try {
      const view = render(renderInPlaceTree());
      const userARow = await screen.findByTestId("reconnectable-account");
      await userEvent.click(within(userARow).getByRole("button", { name: "Reconnect" }));

      // Switch directly to User B while User A's reconnect is still pending.
      messagingState.userId = "user-2";
      reconnectableState.qr = [
        {
          id: "qr-acc-2",
          platform_user_id: "96597950351",
          platform_username: "User B QR",
          connection_mode: "evolution_qr",
          updated_at: "2026-10-02T12:00:00Z",
        },
      ];
      view.rerender(renderInPlaceTree());
      await screen.findByText("User B QR");

      await act(async () => {
        userADeferred.resolve(settledOutcome);
        await userADeferred.promise;
      });

      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(toastSpy).not.toHaveBeenCalled();
    } finally {
      userADeferred.resolve({ data: null, error: null });
    }
  });

  it("clears the outgoing lock on in-place A->B->A user switches and drops the pre-switch result without affecting a new reconnect (Issue #644)", async () => {
    const preSwitchDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();
    const postReturnDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();
    let callCount = 0;

    invokeMock.mockImplementation(() => {
      callCount += 1;
      return callCount === 1 ? preSwitchDeferred.promise : postReturnDeferred.promise;
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const renderInPlaceTree = () => (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/messaging/whatsapp/setup"]}>
          <Setup />
        </MemoryRouter>
      </QueryClientProvider>
    );

    const userAQr = {
      id: "qr-acc-1",
      platform_user_id: "96597950350",
      platform_username: "Direct QR Support",
      connection_mode: "evolution_qr",
      updated_at: "2026-10-01T12:00:00Z",
    };
    const userBQr = {
      id: "qr-acc-2",
      platform_user_id: "96597950351",
      platform_username: "User B QR",
      connection_mode: "evolution_qr",
      updated_at: "2026-10-02T12:00:00Z",
    };

    try {
      const view = render(renderInPlaceTree());
      const userARow = await screen.findByTestId("reconnectable-account");
      await userEvent.click(within(userARow).getByRole("button", { name: "Reconnect" }));
      expect(within(userARow).getByRole("button", { name: "Reconnect" })).toBeDisabled();

      // Switch A -> B -> A in-place without unmounting Setup.
      messagingState.userId = "user-2";
      reconnectableState.qr = [userBQr];
      view.rerender(renderInPlaceTree());
      await screen.findByText("User B QR");

      messagingState.userId = "user-1";
      reconnectableState.qr = [userAQr];
      view.rerender(renderInPlaceTree());

      const returnedRow = await screen.findByTestId("reconnectable-account");
      expect(within(returnedRow).getByText("Direct QR Support")).toBeInTheDocument();
      const reconnectBtn = within(returnedRow).getByRole("button", { name: "Reconnect" });
      const deleteBtn = within(returnedRow).getByRole("button", { name: "Delete permanently" });

      // Returning to A must NOT restore A's pre-switch lock.
      expect(reconnectBtn).toBeEnabled();
      expect(deleteBtn).toBeEnabled();

      // Start a fresh reconnect for A, then settle the old pre-switch request.
      await userEvent.click(reconnectBtn);
      expect(reconnectBtn).toBeDisabled();
      expect(deleteBtn).toBeDisabled();

      await act(async () => {
        preSwitchDeferred.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "stale-a-qr", state: "connecting" },
          error: null,
        });
        await preSwitchDeferred.promise;
      });

      // The stale request must neither release the new lock nor open a scanner/toast.
      expect(reconnectBtn).toBeDisabled();
      expect(deleteBtn).toBeDisabled();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(toastSpy).not.toHaveBeenCalled();

      await act(async () => {
        postReturnDeferred.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "fresh-a-qr", state: "connecting" },
          error: null,
        });
        await postReturnDeferred.promise;
      });

      await waitFor(() => expect(reconnectBtn).toBeEnabled());
      expect(await screen.findByRole("dialog")).toBeInTheDocument();
      view.unmount();
    } finally {
      preSwitchDeferred.resolve({
        data: { success: true, social_account_id: "qr-acc-1", qr: "cleanup-1", state: "connecting" },
        error: null,
      });
      postReturnDeferred.resolve({
        data: { success: true, social_account_id: "qr-acc-1", qr: "cleanup-2", state: "connecting" },
        error: null,
      });
    }
  });

  it("registers one lazy auth listener that invalidates only the outgoing user on unmounted session changes without disturbing user B (Issue #644)", async () => {
    const userADeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();
    const userBDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { social_account_id?: string } }) => {
      if (options?.body?.social_account_id === "qr-acc-1") return userADeferred.promise;
      if (options?.body?.social_account_id === "qr-acc-2") return userBDeferred.promise;
      return Promise.resolve({ data: {}, error: null });
    });

    try {
      const userAView = renderSetupFlow("/messaging/whatsapp/setup");
      const userARow = await screen.findByTestId("reconnectable-account");
      await userEvent.click(within(userARow).getByRole("button", { name: "Reconnect" }));
      expect(authStateListeners.size).toBe(1);

      // Leave Setup (unmounting Setup) and switch directly to user-2 via onAuthStateChange.
      userAView.unmount();
      act(() => {
        emitAuthStateChange("SIGNED_IN", { user: { id: "user-2" } });
      });

      messagingState.userId = "user-2";
      reconnectableState.qr = [
        {
          id: "qr-acc-2",
          platform_user_id: "96597950351",
          platform_username: "User B QR",
          connection_mode: "evolution_qr",
          updated_at: "2026-10-02T12:00:00Z",
        },
      ];
      const userBView = renderSetupFlow("/messaging/whatsapp/setup");
      expect(authStateListeners.size).toBe(1);

      const userBRow = await screen.findByTestId("reconnectable-account");
      const userBReconnectBtn = within(userBRow).getByRole("button", { name: "Reconnect" });
      await userEvent.click(userBReconnectBtn);
      expect(userBReconnectBtn).toBeDisabled();

      // Routine auth refresh for the same user B must not clear B's lock or invalidate B's guard.
      act(() => {
        emitAuthStateChange("TOKEN_REFRESHED", { user: { id: "user-2" } });
      });
      expect(userBReconnectBtn).toBeDisabled();

      // User A's stale request settling later must not affect B or open A's scanner.
      await act(async () => {
        userADeferred.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "stale-a", state: "connecting" },
          error: null,
        });
        await userADeferred.promise;
      });
      expect(userBReconnectBtn).toBeDisabled();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

      // User B's own reconnect completes and still opens B's scanner.
      await act(async () => {
        userBDeferred.resolve({
          data: { success: true, social_account_id: "qr-acc-2", qr: "b-qr", state: "connecting" },
          error: null,
        });
        await userBDeferred.promise;
      });

      await waitFor(() => expect(userBReconnectBtn).toBeEnabled());
      expect(await screen.findByRole("dialog")).toBeInTheDocument();
      userBView.unmount();
    } finally {
      userADeferred.resolve({
        data: { success: true, social_account_id: "qr-acc-1", qr: "cleanup-a", state: "connecting" },
        error: null,
      });
      userBDeferred.resolve({
        data: { success: true, social_account_id: "qr-acc-2", qr: "cleanup-b", state: "connecting" },
        error: null,
      });
    }
  });
});

describe("WhatsApp Setup reconnect races with cleanup and failed refreshes (Issue #653)", () => {
  const cloudLineAccount: TestMessagingAccount = {
    id: "acc-wa-1",
    platform: "whatsapp",
    platform_user_id: "wa-phone-1",
    platform_username: "Cloud Line",
    avatar_url: null,
    connection_mode: "cloud_api",
    connected_at: "2026-02-01T00:00:00Z",
    is_active: true,
  };
  const coexLineAccount: TestMessagingAccount = {
    id: "acc-wa-2",
    platform: "whatsapp",
    platform_user_id: "wa-phone-2",
    platform_username: "Coex Line",
    avatar_url: null,
    connection_mode: "coexistence",
    connected_at: "2026-03-01T00:00:00Z",
    is_active: true,
  };
  const disconnectedCloudLineRow: ReconnectableRow = {
    id: "acc-wa-1",
    platform_user_id: "wa-phone-1",
    platform_username: "Cloud Line",
    connection_mode: "cloud_api",
    updated_at: "2026-04-01T00:00:00Z",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    invokeMock.mockReset();
    accountRead.data = null;
    accountRead.error = null;
    accountRead.resolveNext = null;
    authOwner.id = "user-1";
    messagingState.isLoading = false;
    messagingState.userId = "user-1";
    messagingState.isError = false;
    messagingState.fetchAccounts = null;
    reconnectableState.meta = [];
    reconnectableState.qr = [];
    reconnectableState.fetchQr = null;
    cleanupBlockState.cleanupAttempts = [];
    cleanupBlockState.blockCleanup = true;
    messagingState.accounts = [cloudLineAccount, coexLineAccount];
  });

  it("supersedes an in-flight cleanup replace with an account-preserving replace when the number reconnects before it commits", async () => {
    let serverAccounts: TestMessagingAccount[] = [cloudLineAccount, coexLineAccount];
    messagingState.fetchAccounts = async () => [...serverAccounts];

    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    const reconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "disconnect") return disconnectDeferred.promise;
      if (action === "reconnect") return reconnectDeferred.promise;
      return Promise.resolve({ data: {}, error: null });
    });

    const navLoaderDeferred = makeDeferred<null>();
    let loaderCalls = 0;
    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      // Only the initial load resolves; every later navigation waits on the same loader,
      // so the cleanup replace stays in flight while the reconnect lands.
      loader: () => {
        loaderCalls += 1;
        return loaderCalls === 1 ? null : navLoaderDeferred.promise;
      },
    });

    expect(await screen.findByText("Cloud Line")).toBeInTheDocument();
    await startModeSwitchDisconnect();

    serverAccounts = [coexLineAccount];
    reconnectableState.meta = [disconnectedCloudLineRow];
    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    // The automatic cleanup replace is in flight and still waits on the Setup loader.
    await waitFor(() => {
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.search).toBe("");
    });
    expect(router.state.location.search).toBe("?account=acc-wa-1");

    // The committed page still renders the scoped "Previously connected" row.
    const reconnectRow = await screen.findByTestId("reconnectable-account");
    expect(within(reconnectRow).getByText("Cloud Line")).toBeInTheDocument();

    serverAccounts = [cloudLineAccount, coexLineAccount];
    reconnectableState.meta = [];
    await userEvent.click(within(reconnectRow).getByRole("button", { name: "Reconnect" }));
    await act(async () => {
      reconnectDeferred.resolve({ data: { success: true }, error: null });
      await reconnectDeferred.promise;
    });

    // The pending cleanup navigation is replaced by one that keeps ?account=.
    await waitFor(() => {
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.search).toBe("?account=acc-wa-1");
    });

    await act(async () => {
      navLoaderDeferred.resolve(null);
      await navLoaderDeferred.promise;
    });

    await waitFor(() => {
      expect(router.state.navigation.state).toBe("idle");
      expect(router.state.location.search).toBe("?account=acc-wa-1");
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Switch to Coexistence" })).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
  });

  it("surfaces the account lookup error and recovers through Retry when the accounts refresh after a reconnect fails", async () => {
    const reconnectAccountsDeferred = makeDeferred<TestMessagingAccount[]>();
    let fetchCount = 0;
    messagingState.fetchAccounts = () => {
      fetchCount += 1;
      if (fetchCount === 1) return Promise.resolve([cloudLineAccount, coexLineAccount]);
      if (fetchCount === 2) return Promise.resolve([coexLineAccount]);
      if (fetchCount === 3) return reconnectAccountsDeferred.promise;
      return Promise.resolve([cloudLineAccount, coexLineAccount]);
    };

    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    const reconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "disconnect") return disconnectDeferred.promise;
      if (action === "reconnect") return reconnectDeferred.promise;
      return Promise.resolve({ data: {}, error: null });
    });

    const { router, client } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: <CleanupBlocker />,
    });

    expect(await screen.findByText("Cloud Line")).toBeInTheDocument();
    await startModeSwitchDisconnect();

    reconnectableState.meta = [disconnectedCloudLineRow];
    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    await waitFor(() => {
      expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");
    });
    await userEvent.click(screen.getByRole("button", { name: "Cancel cleanup navigation" }));
    expect(router.state.location.search).toBe("?account=acc-wa-1");

    const reconnectRow = await screen.findByTestId("reconnectable-account");
    reconnectableState.meta = [];
    await userEvent.click(within(reconnectRow).getByRole("button", { name: "Reconnect" }));
    await act(async () => {
      reconnectDeferred.resolve({ data: { success: true }, error: null });
      await reconnectDeferred.promise;
    });

    // The accounts refresh that should deliver the reactivated row fails.
    await waitFor(() => {
      expect(client.getQueryState(socialAccountsQueryKey("user-1"))?.fetchStatus).toBe("fetching");
    });
    await act(async () => {
      reconnectAccountsDeferred.reject(new Error("Temporary network failure"));
      await reconnectAccountsDeferred.promise.catch(() => undefined);
    });

    // The failed refresh surfaces the account lookup error with its Retry action.
    await waitFor(() => {
      expect(
        screen.getByText("Could not verify the requested WhatsApp number. Please try again."),
      ).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(router.state.location.search).toBe("?account=acc-wa-1");
    // The disconnect cleanup markers stay cleared: no new cleanup is queued for this id.
    expect(cleanupBlockState.cleanupAttempts).toEqual([""]);
    expect(screen.queryByTestId("reconnectable-account")).not.toBeInTheDocument();

    // Retry recovers once the accounts list loads again.
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Switch to Coexistence" })).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(router.state.location.search).toBe("?account=acc-wa-1");
  });

  it("keeps the requested tab and ?account= when a reconnect lands while a tab-folded cleanup is still loading", async () => {
    let serverAccounts: TestMessagingAccount[] = [cloudLineAccount, coexLineAccount];
    messagingState.fetchAccounts = async () => [...serverAccounts];

    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    const reconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "disconnect") return disconnectDeferred.promise;
      if (action === "reconnect") return reconnectDeferred.promise;
      return Promise.resolve({ data: {}, error: null });
    });

    const externalNavDeferred = makeDeferred<null>();
    const tabNavDeferred = makeDeferred<null>();
    let loaderCalls = 0;
    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: <SameUrlPush />,
      loader: () => {
        loaderCalls += 1;
        if (loaderCalls === 1) return null;
        if (loaderCalls === 2) return externalNavDeferred.promise;
        return tabNavDeferred.promise;
      },
    });

    expect(await screen.findByText("Cloud Line")).toBeInTheDocument();

    // An external PUSH keeps ?account= while its own loader is still pending.
    await userEvent.click(screen.getByRole("button", { name: "Reload scoped setup" }));
    await waitFor(() => {
      expect(router.state.navigation.state).toBe("loading");
    });

    // The disconnect resolves while that navigation still loads, so the automatic cleanup
    // cannot be written yet and stays queued.
    await startModeSwitchDisconnect();
    serverAccounts = [coexLineAccount];
    reconnectableState.meta = [disconnectedCloudLineRow];
    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    // The tab click waits behind the external navigation.
    await userEvent.click(screen.getByRole("tab", { name: "Webhooks" }));

    // The external navigation commits, so the deferred tab folds the queued cleanup into one
    // write that waits on the loader again.
    await act(async () => {
      externalNavDeferred.resolve(null);
      await externalNavDeferred.promise;
    });

    await waitFor(() => {
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.search).toBe("?tab=webhooks");
    });

    // The number reconnects while that tab write is still in flight.
    const reconnectRow = await screen.findByTestId("reconnectable-account");
    reconnectableState.meta = [];
    await userEvent.click(within(reconnectRow).getByRole("button", { name: "Reconnect" }));
    await act(async () => {
      reconnectDeferred.resolve({ data: { success: true }, error: null });
      await reconnectDeferred.promise;
    });

    // The tab write keeps the filter for the number that came back.
    await waitFor(() => {
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.search).toBe("?tab=webhooks&account=acc-wa-1");
    });

    await act(async () => {
      tabNavDeferred.resolve(null);
      await tabNavDeferred.promise;
    });

    await waitFor(() => {
      expect(router.state.navigation.state).toBe("idle");
      expect(router.state.location.search).toBe("?tab=webhooks&account=acc-wa-1");
    });
  });

  it("supersedes a pending cleanup when the accounts cache reports the number is active again", async () => {
    let serverAccounts: TestMessagingAccount[] = [cloudLineAccount, coexLineAccount];
    messagingState.fetchAccounts = async () => [...serverAccounts];

    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "disconnect") return disconnectDeferred.promise;
      return Promise.resolve({ data: {}, error: null });
    });

    const navLoaderDeferred = makeDeferred<null>();
    let loaderCalls = 0;
    const { router, client } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      loader: () => {
        loaderCalls += 1;
        return loaderCalls === 1 ? null : navLoaderDeferred.promise;
      },
    });

    expect(await screen.findByText("Cloud Line")).toBeInTheDocument();
    await startModeSwitchDisconnect();

    serverAccounts = [coexLineAccount];
    reconnectableState.meta = [disconnectedCloudLineRow];
    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    // The automatic cleanup replace is in flight and still waits on the Setup loader.
    await waitFor(() => {
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.search).toBe("");
    });

    // The accounts list reports the number as active again (reactivated in another tab).
    serverAccounts = [cloudLineAccount, coexLineAccount];
    await act(async () => {
      await client.refetchQueries({ queryKey: socialAccountsQueryKey("user-1") });
    });

    // The pending cleanup is superseded, so its destination keeps the filter.
    await waitFor(() => {
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.search).toBe("?account=acc-wa-1");
    });

    await act(async () => {
      navLoaderDeferred.resolve(null);
      await navLoaderDeferred.promise;
    });

    await waitFor(() => {
      expect(router.state.navigation.state).toBe("idle");
      expect(router.state.location.search).toBe("?account=acc-wa-1");
    });
  });

  it("leaves a loader-backed Back to a committed cleanup entry alone when the number reconnects", async () => {
    let serverAccounts: TestMessagingAccount[] = [cloudLineAccount, coexLineAccount];
    messagingState.fetchAccounts = async () => [...serverAccounts];

    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    const reconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "disconnect") return disconnectDeferred.promise;
      if (action === "reconnect") return reconnectDeferred.promise;
      return Promise.resolve({ data: {}, error: null });
    });

    const cleanupDeferred = makeDeferred<null>();
    const pushDeferred = makeDeferred<null>();
    const popDeferred = makeDeferred<null>();
    let loaderCalls = 0;
    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      loader: () => {
        loaderCalls += 1;
        if (loaderCalls === 1) return null;
        if (loaderCalls === 2) return cleanupDeferred.promise;
        if (loaderCalls === 3) return pushDeferred.promise;
        return popDeferred.promise;
      },
    });

    expect(await screen.findByText("Cloud Line")).toBeInTheDocument();
    await startModeSwitchDisconnect();

    serverAccounts = [coexLineAccount];
    reconnectableState.meta = [disconnectedCloudLineRow];
    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    // The cleanup replace is in flight; it commits without ?account= once its loader resolves.
    await waitFor(() => {
      expect(router.state.navigation.state).toBe("loading");
    });
    await act(async () => {
      cleanupDeferred.resolve(null);
      await cleanupDeferred.promise;
    });
    await waitFor(() => {
      expect(router.state.navigation.state).toBe("idle");
      expect(router.state.location.search).toBe("");
    });
    const cleanupEntryKey = router.state.location.key;

    // A second history entry makes the Back navigation below land on the cleanup entry.
    await act(async () => {
      void router.navigate("/messaging/whatsapp/setup");
    });
    await waitFor(() => {
      expect(router.state.navigation.state).toBe("loading");
    });
    await act(async () => {
      pushDeferred.resolve(null);
      await pushDeferred.promise;
    });
    await waitFor(() => {
      expect(router.state.navigation.state).toBe("idle");
    });

    // Back to the committed cleanup entry, still waiting on its loader.
    await act(async () => {
      void router.navigate(-1);
    });
    await waitFor(() => {
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.key).toBe(cleanupEntryKey);
    });

    // The number reconnects while that Back navigation loads.
    const reconnectRow = await screen.findByTestId("reconnectable-account");
    reconnectableState.meta = [];
    await userEvent.click(within(reconnectRow).getByRole("button", { name: "Reconnect" }));
    await act(async () => {
      reconnectDeferred.resolve({ data: { success: true }, error: null });
      await reconnectDeferred.promise;
    });

    // The Back destination is the user's own navigation and must stay untouched.
    expect(router.state.navigation.location?.search).toBe("");

    await act(async () => {
      popDeferred.resolve(null);
      await popDeferred.promise;
    });

    await waitFor(() => {
      expect(router.state.navigation.state).toBe("idle");
      expect(router.state.location.search).toBe("");
    });
  });

  it("keeps the account filter when a second tab click supersedes a tab-folded cleanup", async () => {
    let serverAccounts: TestMessagingAccount[] = [cloudLineAccount, coexLineAccount];
    messagingState.fetchAccounts = async () => [...serverAccounts];

    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    const reconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "disconnect") return disconnectDeferred.promise;
      if (action === "reconnect") return reconnectDeferred.promise;
      return Promise.resolve({ data: {}, error: null });
    });

    const externalNavDeferred = makeDeferred<null>();
    const tabNavDeferred = makeDeferred<null>();
    let loaderCalls = 0;
    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: <SameUrlPush />,
      loader: () => {
        loaderCalls += 1;
        if (loaderCalls === 1) return null;
        if (loaderCalls === 2) return externalNavDeferred.promise;
        return tabNavDeferred.promise;
      },
    });

    expect(await screen.findByText("Cloud Line")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Reload scoped setup" }));
    await waitFor(() => {
      expect(router.state.navigation.state).toBe("loading");
    });

    await startModeSwitchDisconnect();
    serverAccounts = [coexLineAccount];
    reconnectableState.meta = [disconnectedCloudLineRow];
    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    await userEvent.click(screen.getByRole("tab", { name: "Webhooks" }));
    await act(async () => {
      externalNavDeferred.resolve(null);
      await externalNavDeferred.promise;
    });

    // The queued tab folds the queued cleanup into one write that waits on the loader.
    await waitFor(() => {
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.search).toBe("?tab=webhooks");
    });

    // A second tab click supersedes that write. Its destination is account-free as well, so
    // the cleanup it carries is still pending and stays owned by this page.
    await userEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
    await waitFor(() => {
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.search).toBe("?tab=diagnostics");
    });

    const reconnectRow = await screen.findByTestId("reconnectable-account");
    reconnectableState.meta = [];
    await userEvent.click(within(reconnectRow).getByRole("button", { name: "Reconnect" }));
    await act(async () => {
      reconnectDeferred.resolve({ data: { success: true }, error: null });
      await reconnectDeferred.promise;
    });

    await waitFor(() => {
      expect(router.state.navigation.state).toBe("loading");
      expect(router.state.navigation.location?.search).toBe(
        "?tab=diagnostics&account=acc-wa-1",
      );
    });

    await act(async () => {
      tabNavDeferred.resolve(null);
      await tabNavDeferred.promise;
    });

    await waitFor(() => {
      expect(router.state.navigation.state).toBe("idle");
      expect(router.state.location.search).toBe("?tab=diagnostics&account=acc-wa-1");
    });
  });

  it("does not restore the account filter on a navigation that commits after a blocked cleanup", async () => {
    let serverAccounts: TestMessagingAccount[] = [cloudLineAccount, coexLineAccount];
    messagingState.fetchAccounts = async () => [...serverAccounts];

    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    const reconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "disconnect") return disconnectDeferred.promise;
      if (action === "reconnect") return reconnectDeferred.promise;
      return Promise.resolve({ data: {}, error: null });
    });

    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: (
        <>
          <CleanupBlocker />
          <Link to="/messaging/whatsapp/setup">Open unfiltered setup</Link>
        </>
      ),
    });

    expect(await screen.findByText("Cloud Line")).toBeInTheDocument();
    await startModeSwitchDisconnect();

    serverAccounts = [coexLineAccount];
    reconnectableState.meta = [disconnectedCloudLineRow];
    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    await waitFor(() => {
      expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");
    });

    // The number reconnects while the blocker still holds the cleanup.
    const reconnectRow = await screen.findByTestId("reconnectable-account");
    reconnectableState.meta = [];
    await userEvent.click(within(reconnectRow).getByRole("button", { name: "Reconnect" }));
    await act(async () => {
      reconnectDeferred.resolve({ data: { success: true }, error: null });
      await reconnectDeferred.promise;
    });
    expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");

    // Another navigation commits while the blocked cleanup never does.
    cleanupBlockState.blockCleanup = false;
    await userEvent.click(screen.getByRole("link", { name: "Open unfiltered setup" }));

    await waitFor(() => {
      expect(router.state.location.search).toBe("");
    });
    // Flush the microtask a committed cleanup would restore its filter in.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // The blocked cleanup never committed, so its filter must not land on this destination.
    expect(router.state.location.search).not.toContain("account");
  });

  it("restores ?account= when a reconnect lands while a blocker holds the cleanup and the user proceeds", async () => {
    let serverAccounts: TestMessagingAccount[] = [cloudLineAccount, coexLineAccount];
    messagingState.fetchAccounts = async () => [...serverAccounts];

    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    const reconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "disconnect") return disconnectDeferred.promise;
      if (action === "reconnect") return reconnectDeferred.promise;
      return Promise.resolve({ data: {}, error: null });
    });

    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: <CleanupBlocker />,
    });

    expect(await screen.findByText("Cloud Line")).toBeInTheDocument();
    await startModeSwitchDisconnect();

    serverAccounts = [coexLineAccount];
    reconnectableState.meta = [disconnectedCloudLineRow];
    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    // The cleanup replace is held by the blocker, so ?account= is still committed.
    await waitFor(() => {
      expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");
    });
    expect(router.state.location.search).toBe("?account=acc-wa-1");

    // The number reconnects while the blocker still holds the cleanup.
    serverAccounts = [cloudLineAccount, coexLineAccount];
    const reconnectRow = await screen.findByTestId("reconnectable-account");
    reconnectableState.meta = [];
    await userEvent.click(within(reconnectRow).getByRole("button", { name: "Reconnect" }));
    await act(async () => {
      reconnectDeferred.resolve({ data: { success: true }, error: null });
      await reconnectDeferred.promise;
    });

    expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");
    expect(router.state.location.search).toBe("?account=acc-wa-1");

    // The user lets the cleanup through: the number is active again, so the filter comes back.
    await userEvent.click(screen.getByRole("button", { name: "Proceed with cleanup navigation" }));

    await waitFor(() => {
      expect(router.state.location.search).toBe("?account=acc-wa-1");
    });
    await waitFor(() => {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  it.each([
    { externalCommit: "commits right away", delayed: false },
    { externalCommit: "commits later", delayed: true },
  ])(
    "does not restore the account filter when an external navigation that $externalCommit supersedes the proceeding cleanup (Issue #687)",
    async ({ delayed }) => {
      let serverAccounts: TestMessagingAccount[] = [cloudLineAccount, coexLineAccount];
      messagingState.fetchAccounts = async () => [...serverAccounts];

      const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
      const reconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
      invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
        const action = options?.body?.action;
        if (action === "disconnect") return disconnectDeferred.promise;
        if (action === "reconnect") return reconnectDeferred.promise;
        return Promise.resolve({ data: {}, error: null });
      });

      // The resumed cleanup waits on a loader of its own, so an external navigation can
      // supersede it while that loader is still in flight.
      const resumedCleanupDeferred = makeDeferred<null>();
      const externalNavDeferred = makeDeferred<null>();
      let loaderCalls = 0;
      const { router } = await renderDataRouterSetup({
        initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
        controls: (
          <>
            <CleanupBlocker />
            <Link to="/messaging/whatsapp/setup">Open unfiltered setup</Link>
          </>
        ),
        loader: () => {
          loaderCalls += 1;
          if (loaderCalls === 1) return null;
          if (loaderCalls === 2) return resumedCleanupDeferred.promise;
          return delayed ? externalNavDeferred.promise : null;
        },
      });

      expect(await screen.findByText("Cloud Line")).toBeInTheDocument();
      await startModeSwitchDisconnect();

      serverAccounts = [coexLineAccount];
      reconnectableState.meta = [disconnectedCloudLineRow];
      await act(async () => {
        disconnectDeferred.resolve({ data: { success: true }, error: null });
        await disconnectDeferred.promise;
      });

      // The cleanup replace is held by the blocker, so ?account= is still committed.
      await waitFor(() => {
        expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");
      });
      expect(router.state.location.search).toBe("?account=acc-wa-1");

      // The number reconnects while the blocker still holds the cleanup.
      serverAccounts = [cloudLineAccount, coexLineAccount];
      const reconnectRow = await screen.findByTestId("reconnectable-account");
      reconnectableState.meta = [];
      await userEvent.click(within(reconnectRow).getByRole("button", { name: "Reconnect" }));
      await act(async () => {
        reconnectDeferred.resolve({ data: { success: true }, error: null });
        await reconnectDeferred.promise;
      });
      expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");

      // The user lets the cleanup through: its own loader now holds the navigation.
      await userEvent.click(screen.getByRole("button", { name: "Proceed with cleanup navigation" }));
      await waitFor(() => {
        expect(router.state.navigation.state).toBe("loading");
      });

      // An external navigation to the same unfiltered URL supersedes the resumed cleanup.
      await userEvent.click(screen.getByRole("link", { name: "Open unfiltered setup" }));
      if (delayed) {
        await waitFor(() => {
          expect(router.state.navigation.state).toBe("loading");
        });
        await act(async () => {
          externalNavDeferred.resolve(null);
          await externalNavDeferred.promise;
        });
      }

      await waitFor(() => {
        expect(router.state.navigation.state).toBe("idle");
        expect(router.state.location.search).toBe("");
      });
      // Flush the microtask a committed cleanup would restore its filter in, then let the
      // superseded cleanup's loader settle too so neither corrupts the committed URL.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await waitFor(() => {
        expect(router.state.navigation.state).toBe("idle");
      });
      expect(router.state.location.search).toBe("");
      await act(async () => {
        resumedCleanupDeferred.resolve(null);
        await resumedCleanupDeferred.promise;
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(router.state.navigation.state).toBe("idle");
      // The external destination never carried the filter, so the cleanup must not put it back.
      expect(router.state.location.search).toBe("");
    },
  );

  it("restores the account filter when the proceeding cleanup's own loader completes (Issue #687)", async () => {
    let serverAccounts: TestMessagingAccount[] = [cloudLineAccount, coexLineAccount];
    messagingState.fetchAccounts = async () => [...serverAccounts];

    const disconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    const reconnectDeferred = makeDeferred<{ data: { success: boolean }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "disconnect") return disconnectDeferred.promise;
      if (action === "reconnect") return reconnectDeferred.promise;
      return Promise.resolve({ data: {}, error: null });
    });

    // The resumed cleanup waits on a loader of its own and is the only navigation that
    // reaches this route, so its commit is the one that may restore the filter.
    const resumedCleanupDeferred = makeDeferred<null>();
    let loaderCalls = 0;
    const { router } = await renderDataRouterSetup({
      initialEntry: "/messaging/whatsapp/setup?account=acc-wa-1",
      controls: <CleanupBlocker />,
      loader: () => {
        loaderCalls += 1;
        if (loaderCalls === 1) return null;
        if (loaderCalls === 2) return resumedCleanupDeferred.promise;
        return null;
      },
    });

    expect(await screen.findByText("Cloud Line")).toBeInTheDocument();
    await startModeSwitchDisconnect();

    serverAccounts = [coexLineAccount];
    reconnectableState.meta = [disconnectedCloudLineRow];
    await act(async () => {
      disconnectDeferred.resolve({ data: { success: true }, error: null });
      await disconnectDeferred.promise;
    });

    await waitFor(() => {
      expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");
    });
    expect(router.state.location.search).toBe("?account=acc-wa-1");

    serverAccounts = [cloudLineAccount, coexLineAccount];
    const reconnectRow = await screen.findByTestId("reconnectable-account");
    reconnectableState.meta = [];
    await userEvent.click(within(reconnectRow).getByRole("button", { name: "Reconnect" }));
    await act(async () => {
      reconnectDeferred.resolve({ data: { success: true }, error: null });
      await reconnectDeferred.promise;
    });
    expect(screen.getByTestId("cleanup-blocker-state")).toHaveTextContent("blocked");

    await userEvent.click(screen.getByRole("button", { name: "Proceed with cleanup navigation" }));
    await waitFor(() => {
      expect(router.state.navigation.state).toBe("loading");
    });

    await act(async () => {
      resumedCleanupDeferred.resolve(null);
      await resumedCleanupDeferred.promise;
    });

    // The number is active again, so the filter the cleanup removed comes back.
    await waitFor(() => {
      expect(router.state.location.search).toBe("?account=acc-wa-1");
    });
  });
});

describe("WhatsApp Setup QR onboarding lock across remounts and auth transitions (Issue #670)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invokeMock.mockReset();
    liveSessionState.userId = "user-1";
    liveSessionState.accessToken = null;
    liveSessionState.reads = 0;
    liveSessionState.holdRead = false;
    liveSessionState.hold = null;
    messagingState.isLoading = false;
    messagingState.userId = "user-1";
    messagingState.isError = false;
    messagingState.fetchAccounts = null;
    messagingState.accounts = [];
    reconnectableState.meta = [];
    reconnectableState.fetchQr = null;
    reconnectableState.qr = [
      {
        id: "qr-acc-1",
        platform_user_id: "96597950350",
        platform_username: "Direct QR Support",
        connection_mode: "evolution_qr",
        updated_at: "2026-10-01T12:00:00Z",
      },
    ];
  });

  afterEach(() => {
    act(() => {
      emitAuthStateChange("SIGNED_OUT", null);
    });
    liveSessionState.userId = "user-1";
    liveSessionState.accessToken = null;
    liveSessionState.sessionId = null;
    liveSessionState.readError = null;
    liveSessionState.holdRead = false;
    liveSessionState.hold = null;
  });

  /** Walks the owner through the name dialog and the risk disclaimer into an onboarding. */
  async function startQrOnboarding() {
    const disclaimer = await openQrDisclaimer();
    await confirmQrDisclaimer(disclaimer);
  }

  /** Walks the owner through the name dialog up to the risk disclaimer. */
  async function openQrDisclaimer() {
    await userEvent.click(screen.getByRole("button", { name: "Connect with QR code" }));
    const nameDialog = await screen.findByRole("dialog", { name: "Name this connection" });
    await userEvent.type(within(nameDialog).getByLabelText("Connection name"), "Direct line");
    await userEvent.click(within(nameDialog).getByRole("button", { name: "Continue" }));
    return screen.findByRole("dialog", { name: "Before you connect with Direct QR" });
  }

  /** Confirms the risk disclaimer, which is what starts the onboarding request. */
  async function confirmQrDisclaimer(disclaimer: HTMLElement) {
    await userEvent.click(within(disclaimer).getByRole("checkbox"));
    await userEvent.click(within(disclaimer).getByRole("button", { name: "Continue to QR scanner" }));
  }

  /** The number of QR status polls the scanner made for one account. */
  function qrStatusPolls(accountId: string): number {
    return invokeMock.mock.calls.filter((call) => {
      const body = (call[1] as { body?: { action?: string; social_account_id?: string } })?.body;
      return body?.action === "get_qr_status" && body?.social_account_id === accountId;
    }).length;
  }

  it("keeps the onboarding lock when the Connect tab unmounts and remounts, and blocks onboarding, reconnect and delete", async () => {
    const onboardingDeferred = makeDeferred<{ data: { social_account_id: string }; error: null }>();
    let onboardingCalls = 0;
    let reconnectCalls = 0;

    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "create_and_get_qr") {
        onboardingCalls += 1;
        return onboardingDeferred.promise;
      }
      if (action === "reconnect_qr") {
        reconnectCalls += 1;
        return Promise.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "qr", state: "connecting" },
          error: null,
        });
      }
      if (action === "get_qr_status") {
        return Promise.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "qr", state: "connecting" },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    try {
      renderSetupFlow("/messaging/whatsapp/setup");

      await startQrOnboarding();
      await waitFor(() => expect(onboardingCalls).toBe(1));
      expect(screen.getByRole("button", { name: "Connect with QR code" })).toBeDisabled();

      // The Connect tab unmounts WhatsAppSetup and mounts it again while the request runs.
      await userEvent.click(screen.getByRole("tab", { name: "Webhooks" }));
      expect(screen.getByTestId("webhooks-manager")).toBeInTheDocument();
      await userEvent.click(screen.getByRole("tab", { name: "Connect" }));

      const remountedConnectBtn = await screen.findByRole("button", { name: "Connect with QR code" });
      expect(remountedConnectBtn).toBeDisabled();

      const remountedRow = await screen.findByTestId("reconnectable-account");
      const remountedReconnectBtn = within(remountedRow).getByRole("button", { name: "Reconnect" });
      const remountedDeleteBtn = within(remountedRow).getByRole("button", { name: "Delete permanently" });
      expect(remountedReconnectBtn).toBeDisabled();
      expect(remountedDeleteBtn).toBeDisabled();

      // No duplicate onboarding and no reconnect can start while the slot is held.
      await userEvent.click(remountedConnectBtn);
      expect(onboardingCalls).toBe(1);
      await userEvent.click(remountedReconnectBtn);
      expect(reconnectCalls).toBe(0);

      await act(async () => {
        onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
        await onboardingDeferred.promise;
      });

      // The scanner opened for the provisioned account; closing it releases the slot.
      await screen.findByRole("dialog");
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

      await waitFor(() => expect(screen.getByRole("button", { name: "Connect with QR code" })).toBeEnabled());
      expect(remountedReconnectBtn).toBeEnabled();
      expect(remountedDeleteBtn).toBeEnabled();
    } finally {
      onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
    }
  });

  it("blocks create_and_get_qr across a Setup route remount while a reconnect_qr is in flight", async () => {
    const reconnectDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();
    let onboardingCalls = 0;
    let reconnectCalls = 0;

    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "reconnect_qr") {
        reconnectCalls += 1;
        return reconnectDeferred.promise;
      }
      if (action === "create_and_get_qr") {
        onboardingCalls += 1;
        return Promise.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    try {
      renderSetupFlow("/messaging/whatsapp/setup");

      const row = await screen.findByTestId("reconnectable-account");
      await userEvent.click(within(row).getByRole("button", { name: "Reconnect" }));
      await waitFor(() => expect(reconnectCalls).toBe(1));

      // Leave the Setup route completely while the reconnect is still in flight.
      await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      expect(screen.getByText("Dashboard")).toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      const connectBtn = await screen.findByRole("button", { name: "Connect with QR code" });
      expect(connectBtn).toBeDisabled();

      await userEvent.click(connectBtn);
      expect(onboardingCalls).toBe(0);
    } finally {
      reconnectDeferred.resolve({
        data: { success: true, social_account_id: "qr-acc-1", qr: "cleanup", state: "connecting" },
        error: null,
      });
    }
  });

  it("blocks reconnect_qr across a Setup route remount while a create_and_get_qr is in flight", async () => {
    const onboardingDeferred = makeDeferred<{ data: { social_account_id: string }; error: null }>();
    let onboardingCalls = 0;
    let reconnectCalls = 0;

    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "create_and_get_qr") {
        onboardingCalls += 1;
        return onboardingDeferred.promise;
      }
      if (action === "reconnect_qr") {
        reconnectCalls += 1;
        return Promise.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "qr", state: "connecting" },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    try {
      renderSetupFlow("/messaging/whatsapp/setup");

      await startQrOnboarding();
      await waitFor(() => expect(onboardingCalls).toBe(1));

      // Leave the Setup route completely while the onboarding is still in flight.
      await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      expect(screen.getByText("Dashboard")).toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      const returnedRow = await screen.findByTestId("reconnectable-account");
      const returnedReconnectBtn = within(returnedRow).getByRole("button", { name: "Reconnect" });
      const returnedDeleteBtn = within(returnedRow).getByRole("button", { name: "Delete permanently" });
      expect(returnedReconnectBtn).toBeDisabled();
      expect(returnedDeleteBtn).toBeDisabled();

      await userEvent.click(returnedReconnectBtn);
      expect(reconnectCalls).toBe(0);
    } finally {
      onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
    }
  });

  it("keeps the provisioned account id when the onboarding resolves while the component is unmounted and opens its scanner on return", async () => {
    const onboardingDeferred = makeDeferred<{ data: { social_account_id: string }; error: null }>();
    let onboardingCalls = 0;

    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "create_and_get_qr") {
        onboardingCalls += 1;
        return onboardingDeferred.promise;
      }
      if (action === "get_qr_status") {
        return Promise.resolve({
          data: { success: true, social_account_id: "wa-new-1", qr: "qr", state: "connecting" },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    try {
      renderSetupFlow("/messaging/whatsapp/setup");

      await startQrOnboarding();
      await waitFor(() => expect(onboardingCalls).toBe(1));

      // Leave the Setup route: WhatsAppSetup unmounts while the onboarding runs.
      await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      expect(screen.getByText("Dashboard")).toBeInTheDocument();

      // The onboarding settles while nobody is watching.
      await act(async () => {
        onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
        await onboardingDeferred.promise;
      });
      expect(toastSpy).not.toHaveBeenCalled();

      // Coming back opens the scanner for the provisioned account instead of orphaning it.
      await userEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith(
          "whatsapp-evolution-bridge",
          expect.objectContaining({
            body: expect.objectContaining({
              action: "get_qr_status",
              social_account_id: "wa-new-1",
            }),
          }),
        );
      });
      expect(await screen.findByRole("dialog")).toBeInTheDocument();
    } finally {
      onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
    }
  });

  it("keeps the onboarding lock through a sign-out and a same-user re-sign-in, and drops the result of the ended session", async () => {
    const onboardingDeferred = makeDeferred<{ data: { social_account_id: string }; error: null }>();
    let onboardingCalls = 0;

    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "create_and_get_qr") {
        onboardingCalls += 1;
        return onboardingDeferred.promise;
      }
      return Promise.resolve({ data: {}, error: null });
    });

    try {
      const view = renderSetupFlow("/messaging/whatsapp/setup");

      await startQrOnboarding();
      await waitFor(() => expect(onboardingCalls).toBe(1));

      // The owner signs out while Setup is unmounted, then signs back in as the same user.
      view.unmount();
      act(() => {
        emitAuthStateChange("SIGNED_OUT", null);
        emitAuthStateChange("SIGNED_IN", { user: { id: "user-1" } });
      });

      renderSetupFlow("/messaging/whatsapp/setup");
      const connectBtn = await screen.findByRole("button", { name: "Connect with QR code" });
      // The request is still running, so a second onboarding must not start.
      expect(connectBtn).toBeDisabled();

      // The result of the ended session must not toast nor resume a scanner.
      await act(async () => {
        onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
        await onboardingDeferred.promise;
      });
      expect(toastSpy).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

      // The slot is released once the request settles.
      await waitFor(() => expect(screen.getByRole("button", { name: "Connect with QR code" })).toBeEnabled());
    } finally {
      onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
    }
  });

  it.each([
    [
      "success",
      { data: { social_account_id: "wa-new-1" }, error: null },
    ],
    [
      "failure",
      { data: null, error: new Error("late failure from another session") },
    ],
  ])(
    "drops a late %s onboarding result when the live session switched to another user while Setup stayed mounted",
    async (_kind, settledOutcome) => {
      const onboardingDeferred = makeDeferred<{
        data: { social_account_id: string } | null;
        error: Error | null;
      }>();

      invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
        if (options?.body?.action === "create_and_get_qr") return onboardingDeferred.promise;
        return Promise.resolve({ data: {}, error: null });
      });

      try {
        renderSetupFlow("/messaging/whatsapp/setup");

        await startQrOnboarding();
        await waitFor(() =>
          expect(invokeMock).toHaveBeenCalledWith(
            "whatsapp-evolution-bridge",
            expect.objectContaining({
              body: expect.objectContaining({ action: "create_and_get_qr" }),
            }),
          ),
        );

        // The live session now belongs to another user. The auth event was not observed,
        // so nothing but the live session can tell the two apart.
        liveSessionState.userId = "user-2";

        await act(async () => {
          onboardingDeferred.resolve(settledOutcome);
          await onboardingDeferred.promise;
        });

        expect(toastSpy).not.toHaveBeenCalled();
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      } finally {
        onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
      }
    },
  );

  it("neither stores nor resumes a provisioned account when the live session switched to another user while Setup was unmounted", async () => {
    const onboardingDeferred = makeDeferred<{ data: { social_account_id: string }; error: null }>();

    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "create_and_get_qr") return onboardingDeferred.promise;
      return Promise.resolve({ data: {}, error: null });
    });

    try {
      renderSetupFlow("/messaging/whatsapp/setup");

      await startQrOnboarding();
      await waitFor(() =>
        expect(invokeMock).toHaveBeenCalledWith(
          "whatsapp-evolution-bridge",
          expect.objectContaining({
            body: expect.objectContaining({ action: "create_and_get_qr" }),
          }),
        ),
      );

      // Setup is unmounted and the live session now belongs to another user.
      await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      expect(screen.getByText("Dashboard")).toBeInTheDocument();
      liveSessionState.userId = "user-2";

      await act(async () => {
        onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
        await onboardingDeferred.promise;
      });
      expect(toastSpy).not.toHaveBeenCalled();

      // Coming back must not open the scanner of the other session.
      await userEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      await screen.findByRole("button", { name: "Connect with QR code" });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(
        invokeMock.mock.calls.filter(
          (call) => (call[1] as { body?: { action?: string } })?.body?.action === "get_qr_status",
        ),
      ).toHaveLength(0);
    } finally {
      onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
    }
  });

  it("aborts the onboarding before it is sent when the live session switched to another user, and frees the owner's QR slot", async () => {
    let onboardingCalls = 0;
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "create_and_get_qr") {
        onboardingCalls += 1;
        return Promise.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    renderSetupFlow("/messaging/whatsapp/setup");
    const disclaimer = await openQrDisclaimer();

    // The owner signed out and signed in as somebody else while the page stayed open.
    liveSessionState.userId = "user-2";
    await confirmQrDisclaimer(disclaimer);

    // Nothing was sent under the other owner's session.
    expect(onboardingCalls).toBe(0);
    expect(toastSpy).not.toHaveBeenCalled();

    // The owner's QR slot was released, so the owner can try again once their own
    // session is back.
    liveSessionState.userId = "user-1";
    const retryDisclaimer = await openQrDisclaimer();
    await confirmQrDisclaimer(retryDisclaimer);
    await waitFor(() => expect(onboardingCalls).toBe(1));
  });

  it("binds the verified session's access token onto the onboarding request", async () => {
    liveSessionState.accessToken = fakeJwt;
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "create_and_get_qr") {
        return Promise.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    renderSetupFlow("/messaging/whatsapp/setup");
    await startQrOnboarding();

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("whatsapp-evolution-bridge", {
        body: { action: "create_and_get_qr", risk_consent: true, connection_name: "Direct line" },
        headers: { Authorization: fakeAuthorization },
        signal: expect.any(AbortSignal),
      });
    });
  });

  it("drops a late onboarding result when the session ends while the live session read is pending", async () => {
    const onboardingDeferred = makeDeferred<{ data: { social_account_id: string }; error: null }>();
    const heldRead = makeDeferred<LiveSessionAnswer>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "create_and_get_qr") return onboardingDeferred.promise;
      return Promise.resolve({ data: {}, error: null });
    });

    renderSetupFlow("/messaging/whatsapp/setup");
    await startQrOnboarding();
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        "whatsapp-evolution-bridge",
        expect.objectContaining({ body: expect.objectContaining({ action: "create_and_get_qr" }) }),
      ),
    );

    // The read that checks the result never settles on its own.
    liveSessionState.holdRead = true;
    liveSessionState.hold = heldRead;

    await act(async () => {
      onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
      await onboardingDeferred.promise;
    });
    await waitFor(() => expect(liveSessionState.reads).toBeGreaterThan(1));

    // The owner signs out while that read is still pending.
    act(() => {
      emitAuthStateChange("SIGNED_OUT", null);
    });

    // The read answers with the very same user id, but the session it belonged to is over.
    await act(async () => {
      heldRead.resolve(liveSessionAnswer("user-1"));
      await heldRead.promise;
    });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("keeps the provisioned account when the owner leaves again while its scanner is open, and reopens it on the next visit", async () => {
    const onboardingDeferred = makeDeferred<{ data: { social_account_id: string }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "create_and_get_qr") return onboardingDeferred.promise;
      if (options?.body?.action === "get_qr_status") {
        return Promise.resolve({
          data: { success: true, social_account_id: "wa-new-1", qr: "qr", state: "connecting" },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    try {
      renderSetupFlow("/messaging/whatsapp/setup");
      await startQrOnboarding();
      await waitFor(() =>
        expect(invokeMock).toHaveBeenCalledWith(
          "whatsapp-evolution-bridge",
          expect.objectContaining({ body: expect.objectContaining({ action: "create_and_get_qr" }) }),
        ),
      );

      // The owner leaves the route while the onboarding runs.
      await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      expect(screen.getByText("Dashboard")).toBeInTheDocument();

      // The onboarding settles while nobody is watching, so the account is kept for later.
      await act(async () => {
        onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
        await onboardingDeferred.promise;
      });
      expect(toastSpy).not.toHaveBeenCalled();

      // Coming back opens the scanner for the provisioned account.
      await userEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      await screen.findByRole("dialog");
      await waitFor(() => expect(qrStatusPolls("wa-new-1")).toBeGreaterThan(0));

      // Leaving again while the scanner is open must not lose the provisioned account.
      // The scanner is a modal, so it hides the rest of the page from the
      // accessibility tree and the click is dispatched directly.
      fireEvent.click(screen.getByText("Leave setup"));
      expect(screen.getByText("Dashboard")).toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      await screen.findByRole("dialog");
      await waitFor(() => expect(qrStatusPolls("wa-new-1")).toBeGreaterThan(1));
    } finally {
      onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
    }
  });

  it("stops resuming a provisioned account once the owner dismissed its scanner", async () => {
    const onboardingDeferred = makeDeferred<{ data: { social_account_id: string }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "create_and_get_qr") return onboardingDeferred.promise;
      if (options?.body?.action === "get_qr_status") {
        return Promise.resolve({
          data: { success: true, social_account_id: "wa-new-1", qr: "qr", state: "connecting" },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    try {
      renderSetupFlow("/messaging/whatsapp/setup");
      await startQrOnboarding();

      await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      await act(async () => {
        onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
        await onboardingDeferred.promise;
      });

      await userEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      await screen.findByRole("dialog");

      // The owner closes the scanner without pairing the number.
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      const pollsWhileOpen = qrStatusPolls("wa-new-1");

      // A later visit must not reopen the scanner of the dismissed attempt.
      await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      await userEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      await screen.findByRole("button", { name: "Connect with QR code" });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(qrStatusPolls("wa-new-1")).toBe(pollsWhileOpen);
    } finally {
      onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
    }
  });

  it("stops resuming a provisioned account once its scan completed", async () => {
    const onboardingDeferred = makeDeferred<{ data: { social_account_id: string }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "create_and_get_qr") return onboardingDeferred.promise;
      if (options?.body?.action === "get_qr_status") {
        return Promise.resolve({
          data: { success: true, social_account_id: "wa-new-1", qr: "qr", state: "open" },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    try {
      renderSetupFlow("/messaging/whatsapp/setup");
      await startQrOnboarding();

      await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      await act(async () => {
        onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
        await onboardingDeferred.promise;
      });

      await userEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      await screen.findByRole("dialog");

      // The scan completes, so the provisioned account is paired and nothing is left
      // to resume.
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument(), {
        timeout: 5000,
      });

      await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      await userEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      await screen.findByRole("button", { name: "Connect with QR code" });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    } finally {
      onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
    }
  });

  it("does not open the resumed scanner on a page scoped to another number, and resumes it on the unfiltered page", async () => {
    const onboardingDeferred = makeDeferred<{ data: { social_account_id: string }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "create_and_get_qr") return onboardingDeferred.promise;
      if (options?.body?.action === "get_qr_status") {
        return Promise.resolve({
          data: { success: true, social_account_id: "wa-new-1", qr: "qr", state: "connecting" },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    try {
      renderSetupFlow("/messaging/whatsapp/setup");
      await startQrOnboarding();

      await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      await act(async () => {
        onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
        await onboardingDeferred.promise;
      });

      // The owner comes back to a page scoped to another number.
      messagingState.accounts = [
        {
          id: "acc-1",
          platform: "whatsapp",
          platform_user_id: "wa-phone-acc-1",
          platform_username: "Scoped Line",
          avatar_url: null,
          connection_mode: "evolution_qr",
          connected_at: "2026-02-01T00:00:00Z",
        },
      ];
      const scoped = renderSetupFlow("/messaging/whatsapp/setup?account=acc-1");
      await waitFor(() => expect(screen.getByText("Scoped Line")).toBeInTheDocument());
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      scoped.unmount();

      // The unfiltered page resumes the provisioned account.
      renderSetupFlow("/messaging/whatsapp/setup");
      await screen.findByRole("dialog");
      await waitFor(() => expect(qrStatusPolls("wa-new-1")).toBeGreaterThan(0));
    } finally {
      onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
    }
  });

  it("does not open the resumed scanner when the live session switched to another user after the account was provisioned", async () => {
    const onboardingDeferred = makeDeferred<{ data: { social_account_id: string }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "create_and_get_qr") return onboardingDeferred.promise;
      if (options?.body?.action === "get_qr_status") {
        return Promise.resolve({
          data: { success: true, social_account_id: "wa-new-1", qr: "qr", state: "connecting" },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    try {
      renderSetupFlow("/messaging/whatsapp/setup");
      await startQrOnboarding();

      await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      await act(async () => {
        onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
        await onboardingDeferred.promise;
      });

      // The live session now belongs to another user. The auth event was not observed,
      // so nothing but the live session can tell the two apart.
      liveSessionState.userId = "user-2";

      await userEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      await screen.findByRole("button", { name: "Connect with QR code" });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(qrStatusPolls("wa-new-1")).toBe(0);
    } finally {
      onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
    }
  });

  it("keeps the provisioned account when WhatsAppSetup unmounts while the onboarding runs, and resumes it on the next mount", async () => {
    const onboardingDeferred = makeDeferred<{ data: { social_account_id: string }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "create_and_get_qr") return onboardingDeferred.promise;
      if (options?.body?.action === "get_qr_status") {
        return Promise.resolve({
          data: { success: true, social_account_id: "wa-new-1", qr: "qr", state: "connecting" },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    try {
      renderSetupFlow("/messaging/whatsapp/setup");
      await startQrOnboarding();
      await waitFor(() =>
        expect(invokeMock).toHaveBeenCalledWith(
          "whatsapp-evolution-bridge",
          expect.objectContaining({ body: expect.objectContaining({ action: "create_and_get_qr" }) }),
        ),
      );

      // The Connect tab unmounts WhatsAppSetup while the onboarding is still running.
      await userEvent.click(screen.getByRole("tab", { name: "Webhooks" }));
      expect(screen.getByTestId("webhooks-manager")).toBeInTheDocument();

      await act(async () => {
        onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
        await onboardingDeferred.promise;
      });
      expect(toastSpy).not.toHaveBeenCalled();

      // Coming back to the Connect tab opens the scanner for the provisioned account.
      await userEvent.click(screen.getByRole("tab", { name: "Connect" }));
      await screen.findByRole("dialog");
      await waitFor(() => expect(qrStatusPolls("wa-new-1")).toBeGreaterThan(0));
    } finally {
      onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
    }
  });

  it("releases the owner's QR slot when the live session read does not settle", async () => {
    let onboardingCalls = 0;
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "create_and_get_qr") {
        onboardingCalls += 1;
        return Promise.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    // The session read never settles, so only the deadline can end it.
    const heldRead = makeDeferred<LiveSessionAnswer>();
    liveSessionState.holdRead = true;
    liveSessionState.hold = heldRead;

    try {
      renderSetupFlow("/messaging/whatsapp/setup");
      const disclaimer = await openQrDisclaimer();

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        fireEvent.click(within(disclaimer).getByRole("checkbox"));
        fireEvent.click(within(disclaimer).getByRole("button", { name: "Continue to QR scanner" }));

        await act(async () => {
          vi.advanceTimersByTime(LIVE_SESSION_READ_TIMEOUT_MS);
        });
      } finally {
        vi.useRealTimers();
      }

      // The request is never sent, and the owner's slot is released again.
      expect(onboardingCalls).toBe(0);
      expect(toastSpy).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Connect with QR code" })).toBeEnabled(),
      );
    } finally {
      liveSessionState.holdRead = false;
      liveSessionState.hold = null;
    }
  });

  it("releases the owner's QR slot when the onboarding request does not settle", async () => {
    let onboardingCalls = 0;
    // The signal is captured in a holder, so the narrowing of a `let` variable never
    // hides the signal from a strict type check.
    const captured: { signal: AbortSignal | null } = { signal: null };
    invokeMock.mockImplementation(
      (_fn: string, options?: { body?: { action?: string }; signal?: AbortSignal }) => {
        if (options?.body?.action === "create_and_get_qr") {
          onboardingCalls += 1;
          captured.signal = options?.signal ?? null;
          // The request stays running on the server and never answers.
          return new Promise(() => {});
        }
        return Promise.resolve({ data: {}, error: null });
      },
    );

    renderSetupFlow("/messaging/whatsapp/setup");
    const disclaimer = await openQrDisclaimer();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(within(disclaimer).getByRole("checkbox"));
      fireEvent.click(within(disclaimer).getByRole("button", { name: "Continue to QR scanner" }));

      // Let the verified session read settle, so the request is actually dispatched.
      await act(async () => {});
      expect(onboardingCalls).toBe(1);
      // The request is still running, so it is not aborted yet.
      expect(captured.signal?.aborted).toBe(false);

      await act(async () => {
        vi.advanceTimersByTime(QR_ONBOARDING_TIMEOUT_MS);
      });
    } finally {
      vi.useRealTimers();
    }

    // The deadline aborted the request instead of leaving it running.
    expect(captured.signal?.aborted).toBe(true);

    // The owner's slot is released even though the request never answered.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Connect with QR code" })).toBeEnabled(),
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "QR connection failed", variant: "destructive" }),
    );
  });

  it("drops a provisioned account when the same owner signs in again with a new session", async () => {
    const onboardingDeferred = makeDeferred<{ data: { social_account_id: string }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "create_and_get_qr") return onboardingDeferred.promise;
      if (options?.body?.action === "get_qr_status") {
        return Promise.resolve({
          data: { success: true, social_account_id: "wa-new-1", qr: "qr", state: "connecting" },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    // The owner works under one session while the account is provisioned. The client only
    // exposes the session id inside the access token here.
    liveSessionState.accessToken = fakeJwtWithSessionId("user-1", "session-1");

    try {
      renderSetupFlow("/messaging/whatsapp/setup");
      act(() => {
        emitAuthStateChange("SIGNED_IN", { user: { id: "user-1" }, session_id: "session-1" });
      });
      await startQrOnboarding();

      // The owner leaves the route while the onboarding runs.
      await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      expect(screen.getByText("Dashboard")).toBeInTheDocument();

      await act(async () => {
        onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
        await onboardingDeferred.promise;
      });

      // The same owner signs in again, so the session that provisioned the account is
      // over even though the user id did not change.
      liveSessionState.accessToken = fakeJwtWithSessionId("user-1", "session-2");
      act(() => {
        emitAuthStateChange("SIGNED_IN", { user: { id: "user-1" }, session_id: "session-2" });
      });

      // Coming back must not open the scanner of the replaced session.
      await userEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      await screen.findByRole("button", { name: "Connect with QR code" });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(qrStatusPolls("wa-new-1")).toBe(0);
    } finally {
      onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
      liveSessionState.accessToken = null;
      liveSessionState.sessionId = null;
    }
  });

  it("keeps a provisioned account when the owner's token is refreshed", async () => {
    const onboardingDeferred = makeDeferred<{ data: { social_account_id: string }; error: null }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "create_and_get_qr") return onboardingDeferred.promise;
      if (options?.body?.action === "get_qr_status") {
        return Promise.resolve({
          data: { success: true, social_account_id: "wa-new-1", qr: "qr", state: "connecting" },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    liveSessionState.sessionId = "session-1";

    try {
      renderSetupFlow("/messaging/whatsapp/setup");
      act(() => {
        emitAuthStateChange("SIGNED_IN", { user: { id: "user-1" }, session_id: "session-1" });
      });
      await startQrOnboarding();

      await userEvent.click(screen.getByRole("button", { name: "Leave setup" }));
      await act(async () => {
        onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
        await onboardingDeferred.promise;
      });

      // A refreshed token keeps the same session, so the provisioned account survives.
      act(() => {
        emitAuthStateChange("TOKEN_REFRESHED", { user: { id: "user-1" }, session_id: "session-1" });
      });

      await userEvent.click(screen.getByRole("button", { name: "Return to setup" }));
      await screen.findByRole("dialog");
      await waitFor(() => expect(qrStatusPolls("wa-new-1")).toBeGreaterThan(0));
    } finally {
      onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
      liveSessionState.sessionId = null;
    }
  });
});

describe("WhatsApp Setup auth scope recovery (Issue #674)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invokeMock.mockReset();
    // The QR store lives above the route on purpose, so it outlives the component.
    // It is emptied here so a suite that does not care about the scope of an earlier
    // suite cannot inherit it.
    resetSetupQrReconnectStoreForTests();
    accountRead.data = null;
    accountRead.error = null;
    accountRead.resolveNext = null;
    authOwner.id = "user-1";
    liveSessionState.userId = "user-1";
    liveSessionState.accessToken = null;
    liveSessionState.sessionId = null;
    liveSessionState.readError = null;
    liveSessionState.holdRead = false;
    liveSessionState.hold = null;
    messagingState.isLoading = false;
    messagingState.userId = "user-1";
    messagingState.isError = false;
    messagingState.fetchAccounts = null;
    messagingState.accounts = [];
    reconnectableState.meta = [];
    reconnectableState.fetchQr = null;
    reconnectableState.qr = [
      {
        id: "qr-acc-1",
        platform_user_id: "96597950350",
        platform_username: "Direct QR Support",
        connection_mode: "evolution_qr",
        updated_at: "2026-10-01T12:00:00Z",
      },
    ];
  });

  it("still reconnects after a sign-out and a same-owner sign-in arrive in one batch while the page stays mounted", async () => {
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "reconnect_qr") {
        return Promise.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "fresh-qr", state: "connecting" },
          error: null,
        });
      }
      if (options?.body?.action === "get_qr_status") {
        return Promise.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: null, state: "connecting" },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    const view = renderSetupFlow("/messaging/whatsapp/setup");
    await screen.findByTestId("reconnectable-account");

    // The owner signs out and signs back in as the same owner with a new session_id,
    // in one batch, while the page stays mounted. The sign-out clears the scope of
    // the page, and the scope of the page never changes, so the page has to restore it itself.
    await act(async () => {
      emitAuthStateChange("SIGNED_OUT", null);
      emitAuthStateChange("SIGNED_IN", { user: { id: "user-1" }, session_id: "session-2" });
    });

    expect(readActiveSetupUserScope()).toBe("user-1");

    const row = await screen.findByTestId("reconnectable-account");
    await userEvent.click(within(row).getByRole("button", { name: "Reconnect" }));

    // The page dropped its own answer before the fix, so no scanner ever opened.
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
    view.unmount();
  });

  it("drops the answer of a reconnect that was started before the batched sign-out and sign-in", async () => {
    const reconnectDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "reconnect_qr") return reconnectDeferred.promise;
      if (options?.body?.action === "get_qr_status") {
        return Promise.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: null, state: "connecting" },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    const view = renderSetupFlow("/messaging/whatsapp/setup");
    const row = await screen.findByTestId("reconnectable-account");
    await userEvent.click(within(row).getByRole("button", { name: "Reconnect" }));

    await waitFor(() =>
      expect(
        invokeMock.mock.calls.some(([, options]) => options?.body?.action === "reconnect_qr"),
      ).toBe(true),
    );

    await act(async () => {
      emitAuthStateChange("SIGNED_OUT", null);
      emitAuthStateChange("SIGNED_IN", { user: { id: "user-1" }, session_id: "session-2" });
    });

    await act(async () => {
      reconnectDeferred.resolve({
        data: { success: true, social_account_id: "qr-acc-1", qr: "stale-qr", state: "connecting" },
        error: null,
      });
      await reconnectDeferred.promise;
    });

    // The request belongs to the session that was signed out, so its answer is dropped.
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(toastSpy).not.toHaveBeenCalled();
    view.unmount();
  });

  it("invalidates a pre-signout 5s timeout reconciliation on batched sign-out + same-user sign-in while restoring post-signin reconnect", async () => {
    const dbDeferred = makeDeferred<{
      data: { id: string; is_active: boolean | null } | null;
      error: { message: string } | null;
    }>();
    accountRead.resolveNext = () => dbDeferred.promise;

    let reconnectAttempt = 0;
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "reconnect_qr") {
        reconnectAttempt += 1;
        if (reconnectAttempt === 1) {
          return new Promise<never>(() => {});
        }
        return Promise.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "post-signin-qr", state: "connecting" },
          error: null,
        });
      }
      if (action === "get_qr_status") {
        return reconnectAttempt < 2
          ? Promise.resolve({ data: { qr: "stale-reconciled-qr", state: "connecting" }, error: null })
          : Promise.resolve({
              data: { success: true, social_account_id: "qr-acc-1", qr: "post-signin-qr", state: "connecting" },
              error: null,
            });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    vi.useFakeTimers();
    let view: ReturnType<typeof renderSetupFlow> | undefined;
    try {
      view = renderSetupFlow("/messaging/whatsapp/setup");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const row = screen.getByTestId("reconnectable-account");
      fireEvent.click(within(row).getByRole("button", { name: "Reconnect" }));

      // Advance past the 120s reconnect deadline so the 5s timeout reconciliation begins.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(0);
      });

      // Batched sign-out + same-user sign-in with a new session_id while reconciliation is in flight.
      await act(async () => {
        emitAuthStateChange("SIGNED_OUT", null);
        emitAuthStateChange("SIGNED_IN", { user: { id: "user-1" }, session_id: "session-2" });
      });

      expect(readActiveSetupUserScope()).toBe("user-1");

      // Settle the pre-signout 5s reconciliation as qr_ready (or unknown): it must be dropped.
      await act(async () => {
        dbDeferred.resolve({ data: { id: "qr-acc-1", is_active: false }, error: null });
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(toastSpy).not.toHaveBeenCalled();

      // Immediate post-signin reconnect works normally and opens WhatsAppQrScanner.
      const postRow = screen.getByTestId("reconnectable-account");
      fireEvent.click(within(postRow).getByRole("button", { name: "Reconnect" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByRole("dialog")).toBeInTheDocument();
      expect(toastSpy).not.toHaveBeenCalled();
    } finally {
      dbDeferred.resolve({ data: null, error: null });
      view?.unmount();
      vi.useRealTimers();
    }
  });

  it("keeps activeSetupUserScope null on SIGNED_OUT without SIGNED_IN even across Setup re-renders until SIGNED_IN restores it", async () => {
    invokeMock.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "reconnect_qr") {
        return Promise.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "qr-code", state: "connecting" },
          error: null,
        });
      }
      if (options?.body?.action === "get_qr_status") {
        return Promise.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: null, state: "connecting" },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    const view = renderSetupFlow("/messaging/whatsapp/setup");
    await screen.findByTestId("reconnectable-account");
    expect(readActiveSetupUserScope()).toBe("user-1");

    // Sign out WITHOUT a matching SIGNED_IN.
    await act(async () => {
      emitAuthStateChange("SIGNED_OUT", null);
    });
    expect(readActiveSetupUserScope()).toBeNull();

    // Force a Setup re-render while useAuth still reports user-1 (hasn't cleared user yet).
    await userEvent.click(screen.getByRole("tab", { name: "Webhooks" }));
    await userEvent.click(screen.getByRole("tab", { name: "Connect" }));
    expect(readActiveSetupUserScope()).toBeNull();

    // A reconnect clicked while signed out cannot open the scanner while scope stays null.
    const signedOutRow = await screen.findByTestId("reconnectable-account");
    await userEvent.click(within(signedOutRow).getByRole("button", { name: "Reconnect" }));
    await act(async () => {});
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(toastSpy).not.toHaveBeenCalled();

    // Only a subsequent SIGNED_IN restores activeSetupUserScope so reconnect works again.
    await act(async () => {
      emitAuthStateChange("SIGNED_IN", { user: { id: "user-1" }, session_id: "session-2" });
    });
    expect(readActiveSetupUserScope()).toBe("user-1");

    const restoredRow = await screen.findByTestId("reconnectable-account");
    await userEvent.click(within(restoredRow).getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
    view.unmount();
  });

  it("reports a live-session read that failed as unavailable, not as an ended session (PRRT_kwDOTBx00c7ANMIC)", async () => {
    resetSetupQrReconnectStoreForTests();
    beginSetupUserScope("user-1");

    // The client cannot answer the read. That is not a proof that the session is over,
    // so the session is reported as unavailable: it is neither confirmed nor refuted.
    liveSessionState.readError = { message: "session read failed" };

    const result = await verifyLiveSession(
      "user-1",
      readSetupSessionEpoch("user-1"),
      "user-1",
    );

    expect(result.status).toBe("unavailable");
    expect(result.active).toBe(false);
    // A session that could not be read is not ended, so the owner's session stands.
    expect(readSetupSessionEpoch("user-1")).toBe(0);
  });

  it("purges a stale provisioned account on a fresh onboarding instead of ending the owner's session (PRRT_kwDOTBx00c7ANMIE)", async () => {
    resetSetupQrReconnectStoreForTests();
    beginSetupUserScope("user-1");
    const epoch = readSetupSessionEpoch("user-1");
    // An account that was provisioned under an earlier login of the same owner.
    storePendingProvisionedOnboarding("user-1", "wa-old-1", epoch, "session-a");
    liveSessionState.sessionId = "session-b";

    const result = await verifyLiveSession("user-1", epoch, "user-1", { mode: "onboarding" });

    // The fresh onboarding goes on: the session the owner is in is untouched.
    expect(result.status).toBe("active");
    expect(result.sessionId).toBe("session-b");
    expect(readSetupSessionEpoch("user-1")).toBe(epoch);
    // The account of the replaced session is dropped, so it cannot be resumed later.
    expect(readPendingProvisionedOnboarding("user-1")).toBeNull();
  });

  it("drops a stale provisioned account and ends the session on a resume (PRRT_kwDOTBx00c7ANMIE)", async () => {
    resetSetupQrReconnectStoreForTests();
    beginSetupUserScope("user-1");
    const epoch = readSetupSessionEpoch("user-1");
    // An account that was provisioned under an earlier login of the same owner.
    storePendingProvisionedOnboarding("user-1", "wa-old-1", epoch, "session-a");
    liveSessionState.sessionId = "session-b";

    const result = await verifyLiveSession("user-1", epoch, "user-1", { mode: "resume" });

    // A resume hands the account to the owner, so the account of the replaced session
    // is never resumed: the session it belonged to is over.
    expect(result.status).toBe("ended");
    expect(result.active).toBe(false);
    expect(readPendingProvisionedOnboarding("user-1")).toBeNull();
    expect(readSetupSessionEpoch("user-1")).toBeGreaterThan(epoch);
  });

  it("remembers the session of a same-owner remount, so a new login of that owner is seen as the session it replaces (PRRT_kwDOTBx00c7ANMIF)", async () => {
    resetSetupQrReconnectStoreForTests();
    beginSetupUserScope("user-1");
    liveSessionState.sessionId = "session-a";

    // The first verification seeds the session the owner is in.
    const first = await verifyLiveSession(
      "user-1",
      readSetupSessionEpoch("user-1"),
      "user-1",
    );
    expect(first.status).toBe("active");

    // The route remounts for the same owner, which must not forget the session.
    beginSetupUserScope("user-1");
    const second = await verifyLiveSession(
      "user-1",
      readSetupSessionEpoch("user-1"),
      "user-1",
    );
    expect(second.status).toBe("active");

    // The owner signs in again with a new session id, so the session that started the
    // pending work is over and its result may not be applied any more.
    handleSetupAuthStateChange("SIGNED_IN", {
      user: { id: "user-1" },
      session_id: "session-b",
    });

    expect(readSetupSessionEpoch("user-1")).toBeGreaterThan(0);
  });

  it("advances lastObservedAuthSessionId when onboarding replaces an earlier session so TOKEN_REFRESHED stays valid (PRRT_kwDOTBx00c7ANMIF)", async () => {
    resetSetupQrReconnectStoreForTests();
    beginSetupUserScope("user-1");
    liveSessionState.sessionId = "session-a";

    const epoch = readSetupSessionEpoch("user-1");
    await expect(
      verifyLiveSession("user-1", epoch, "user-1", { mode: "onboarding" }),
    ).resolves.toMatchObject({ status: "active", sessionId: "session-a" });

    // Owner re-logged in with session-b without firing an observed auth event first.
    liveSessionState.sessionId = "session-b";
    await expect(
      verifyLiveSession("user-1", epoch, "user-1", { mode: "onboarding" }),
    ).resolves.toMatchObject({ status: "active", sessionId: "session-b" });

    // A routine TOKEN_REFRESHED for session-b must keep the new session alive.
    handleSetupAuthStateChange("TOKEN_REFRESHED", {
      user: { id: "user-1" },
      session_id: "session-b",
    });

    expect(readSetupSessionEpoch("user-1")).toBe(epoch);
  });
});
