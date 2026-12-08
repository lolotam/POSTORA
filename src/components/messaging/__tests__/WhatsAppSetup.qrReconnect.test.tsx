import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { supabase } from "@/integrations/supabase/client";
import { REFUSAL_BODY_TIMEOUT_MS } from "@/lib/whatsappOperationCodes";
import {
  QR_ONBOARDING_TIMEOUT_MS,
  QR_RECONNECT_RECONCILE_TIMEOUT_MS,
  QR_RECONNECT_TIMEOUT_MS,
  WhatsAppSetup,
  type QrLiveSessionCheck,
  type WhatsAppQrReconnectLock,
} from "../WhatsAppSetup";
import type { ReconnectableWhatsAppAccount } from "@/hooks/useReconnectableWhatsApp";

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

const invoke = vi.hoisted(() => vi.fn());
const discardPendingQr = vi.hoisted(() => vi.fn());
const metaReconnect = vi.hoisted(() => vi.fn());
// The owner-scoped read of `social_accounts` a post-timeout reconciliation makes.
// It answers with whatever the test put here, so a test can prove that a connected
// account is only reported when a fresh read says so.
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
/** The auth events the client hands over. The card watches them itself. */
type AuthEventSession = { user?: { id?: string | null } | null; session_id?: string } | null;
const authStateListeners = vi.hoisted(
  () => new Set<(event: string, session: AuthEventSession) => void>(),
);

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    functions: { invoke },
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
      getSession: vi.fn(() =>
        Promise.resolve({
          data: {
            session: authOwner.id
              ? { user: { id: authOwner.id }, session_id: "session-1" }
              : null,
          },
          error: null,
        }),
      ),
    },
  },
}));

function emitAuthStateChange(event: string, session: AuthEventSession) {
  for (const listener of authStateListeners) {
    listener(event, session);
  }
}

// The authenticated owner the component renders for. It is the scope every
// owner-scoped read is made for.
const authOwner = vi.hoisted(() => ({ id: "owner-1" as string | null }));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    user: authOwner.id ? { id: authOwner.id } : null,
    session: null,
    profile: null,
    isLoading: false,
  }),
}));

const mockQrAccounts = vi.hoisted(() => ({
  current: [] as ReconnectableWhatsAppAccount[],
  isError: false,
  refetch: vi.fn(),
}));
vi.mock("@/hooks/useReconnectableQrAccounts", () => ({
  useReconnectableQrAccounts: () => ({
    data: mockQrAccounts.isError ? undefined : mockQrAccounts.current,
    isLoading: false,
    isError: mockQrAccounts.isError,
    refetch: mockQrAccounts.refetch,
  }),
}));

const mockMetaAccounts = vi.hoisted(() => ({ current: [] as ReconnectableWhatsAppAccount[] }));
vi.mock("@/hooks/useReconnectableWhatsApp", () => ({
  useReconnectableWhatsApp: () => ({ data: mockMetaAccounts.current, isLoading: false }),
}));

vi.mock("@/hooks/useWhatsAppConnect", () => ({
  useWhatsAppConnect: () => ({ mutate: vi.fn(), isPending: false }),
  useWhatsAppDisconnect: () => ({ mutate: vi.fn(), isPending: false }),
  useWhatsAppReconnect: () => ({ mutate: metaReconnect, isPending: false }),
  useWhatsAppRequestSync: () => ({ mutate: vi.fn(), isPending: false }),
  useDiscardPendingWhatsAppQr: () => ({ mutate: discardPendingQr, isPending: false }),
}));

const deleteMutate = vi.hoisted(() => vi.fn());
const deleteState = vi.hoisted(() => ({ isPending: false, variables: undefined as string | undefined }));
vi.mock("@/hooks/useDeleteDisconnectedWhatsApp", () => ({
  DELETE_ACCOUNT_BUSY: "account_busy",
  DELETE_BLOCKED_BY_RECORDS: "blocked_by_records",
  DELETE_INSTANCE_REMOVAL_FAILED: "instance_removal_failed",
  DELETE_REQUIRES_ADMIN: "requires_admin",
  DELETE_REQUIRES_CONNECTOR: "requires_connector",
  DELETE_REMOTE_LOGOUT_UNCONFIRMED: "remote_logout_unconfirmed",
  useDeleteDisconnectedWhatsApp: () => ({
    mutate: deleteMutate,
    isPending: deleteState.isPending,
    variables: deleteState.variables,
  }),
}));

vi.mock("@/hooks/useUserRole", () => ({
  useUserRole: () => ({ isAdmin: false }),
}));

vi.mock("@/hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({
    flags: { waCloudApiEnabled: true, waEvolutionQrEnabled: true },
  }),
}));

vi.mock("@/hooks/useWhatsAppTpStatus", () => ({
  useWhatsAppTpStatus: () => ({ status: null, isLoading: false }),
}));

vi.mock("@/hooks/useWhatsAppSetupSummary", () => ({
  useWhatsAppSetupSummary: () => ({ data: null, isLoading: false }),
}));

const scannerMounts = vi.hoisted(() => ({
  counts: {} as Record<string, number>,
  lastReconnectResult: undefined as unknown,
  reconnectResultsCount: 0,
  reset() {
    this.counts = {};
    this.lastReconnectResult = undefined;
    this.reconnectResultsCount = 0;
  },
}));

vi.mock("../WhatsAppQrScanner", async () => {
  const React = await import("react");
  return {
    WhatsAppQrScanner: ({
      socialAccountId,
      onComplete,
      onConnectAsNew,
      connectAsNewLocked,
      onReconnectQr,
    }: {
      socialAccountId: string;
      onComplete?: () => void;
      onConnectAsNew?: () => void;
      connectAsNewLocked?: boolean;
      onReconnectQr?: () => Promise<unknown>;
    }) => {
      React.useEffect(() => {
        scannerMounts.counts[socialAccountId] = (scannerMounts.counts[socialAccountId] ?? 0) + 1;
      }, [socialAccountId]);
      return (
        <div data-testid="qr-scanner" data-account-id={socialAccountId}>
          QR Scanner Mock
          {onConnectAsNew && (
            <button data-testid="mock-connect-as-new" onClick={onConnectAsNew} disabled={connectAsNewLocked}>
              Connect As New Mock
            </button>
          )}
          {onReconnectQr && (
            <button
              data-testid="mock-retry-reconnect"
              onClick={() => {
                void onReconnectQr().then((res) => {
                  scannerMounts.lastReconnectResult = res;
                  scannerMounts.reconnectResultsCount += 1;
                });
              }}
            >
              Retry Reconnect Mock
            </button>
          )}
          {onComplete && (
            <button data-testid="mock-complete" onClick={onComplete}>
              Complete Mock
            </button>
          )}
        </div>
      );
    },
  };
});

let currentQueryClient: QueryClient;

/**
 * A refused delete. The page reads the stable code off the error, not its message, so
 * the mock carries the code the way a WhatsAppDeleteError does.
 */
function refusal(code: string) {
  return Object.assign(new Error(code), { code });
}

function renderSetup(qrReconnectLock?: WhatsAppQrReconnectLock) {
  currentQueryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={currentQueryClient}>
      <MemoryRouter>
        <WhatsAppSetup connectedAccounts={[]} qrReconnectLock={qrReconnectLock} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// The owner-scoped read and the rendered owner are shared by every suite in this file,
// so they start from a clean state whatever the previous test left behind.
beforeEach(() => {
  scannerMounts.reset();
  accountRead.data = null;
  accountRead.error = null;
  accountRead.resolveNext = null;
  authOwner.id = "owner-1";
});

/** Walks the owner through the name dialog and the risk disclaimer into an onboarding. */
async function startQrOnboarding() {
  fireEvent.click(screen.getByRole("button", { name: "Connect with QR code" }));
  const nameDialog = await screen.findByRole("dialog", { name: "Name this connection" });
  fireEvent.change(within(nameDialog).getByLabelText("Connection name"), {
    target: { value: "Direct line" },
  });
  fireEvent.click(within(nameDialog).getByRole("button", { name: "Continue" }));
  const disclaimer = await screen.findByRole("dialog", {
    name: "Before you connect with Direct QR",
  });
  fireEvent.click(within(disclaimer).getByRole("checkbox"));
  fireEvent.click(within(disclaimer).getByRole("button", { name: "Continue to QR scanner" }));
}

describe("WhatsAppSetup QR reconnect", () => {
  const sampleQrAccount = {
    id: "qr-acc-1",
    platform_user_id: "96597950350",
    platform_username: "Direct QR Support",
    connection_mode: "evolution_qr",
    updated_at: "2026-10-01T12:00:00Z",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    scannerMounts.reset();
    mockQrAccounts.current = [sampleQrAccount];
    mockMetaAccounts.current = [];
    mockQrAccounts.isError = false;
    mockQrAccounts.refetch = vi.fn();
  });

  it("shows Reconnect button and QR disconnected copy", () => {
    renderSetup();

    expect(
      screen.getByText("Disconnected. Scan a new QR code with the same phone to restore it."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeInTheDocument();
  });

  it("keeps the component-local onboarding lock while create_and_get_qr runs, and opens the scanner for the provisioned account", async () => {
    const onboardingDeferred = makeDeferred<{ data: { social_account_id: string }; error: null }>();
    invoke.mockReturnValue(onboardingDeferred.promise);

    renderSetup();

    await startQrOnboarding();

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("whatsapp-evolution-bridge", {
        body: { action: "create_and_get_qr", risk_consent: true, connection_name: "Direct line" },
        signal: expect.any(AbortSignal),
      });
    });

    // The connect button is locked while the request runs, so no second onboarding starts.
    expect(screen.getByRole("button", { name: "Connect with QR code" })).toBeDisabled();

    await act(async () => {
      onboardingDeferred.resolve({ data: { social_account_id: "wa-new-1" }, error: null });
      await onboardingDeferred.promise;
    });

    // The provisioned account opens its scanner.
    await waitFor(() => {
      expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "wa-new-1");
    });
  });

  it("never sends the onboarding request when the parent's live session guard reports another owner, and frees the owner's QR slot", async () => {
    const releaseOnboardingLock = vi.fn();
    const lock: WhatsAppQrReconnectLock = {
      reconnectingId: null,
      tryAcquire: vi.fn(() => vi.fn()),
      captureLiveSessionGuard: () => ({
        verify: async () => ({ status: "ended" as const, active: false, accessToken: null }),
        reportProvisionedAccount: vi.fn(),
      }),
      onboardingBusy: false,
      tryAcquireOnboarding: vi.fn(() => releaseOnboardingLock),
    };

    invoke.mockReturnValue(new Promise(() => {}));

    renderSetup(lock);

    await startQrOnboarding();

    await waitFor(() => expect(releaseOnboardingLock).toHaveBeenCalled());
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Connect with QR code" })).toBeEnabled();
  });

  it("binds the verified session's access token onto the onboarding request", async () => {
    const lock: WhatsAppQrReconnectLock = {
      reconnectingId: null,
      tryAcquire: vi.fn(() => vi.fn()),
      captureLiveSessionGuard: () => ({
        verify: async () => ({ status: "active" as const, active: true, accessToken: fakeJwt }),
        reportProvisionedAccount: vi.fn(),
      }),
      onboardingBusy: false,
      tryAcquireOnboarding: vi.fn(() => vi.fn()),
    };

    invoke.mockResolvedValue({ data: { social_account_id: "wa-new-1" }, error: null });

    renderSetup(lock);

    await startQrOnboarding();

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("whatsapp-evolution-bridge", {
        body: { action: "create_and_get_qr", risk_consent: true, connection_name: "Direct line" },
        headers: { Authorization: fakeAuthorization },
        signal: expect.any(AbortSignal),
      });
    });
  });

  it("invokes whatsapp-evolution-bridge with reconnect_qr and mounts scanner for that id", async () => {
    invoke.mockResolvedValue({
      data: { success: true, social_account_id: "qr-acc-1", qr: "qr-code", state: "connecting" },
      error: null,
    });

    renderSetup();

    const reconnectBtn = screen.getByRole("button", { name: "Reconnect" });
    fireEvent.click(reconnectBtn);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("whatsapp-evolution-bridge", {
        body: {
          action: "reconnect_qr",
          social_account_id: "qr-acc-1",
        },
        signal: expect.any(AbortSignal),
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("qr-scanner")).toBeInTheDocument();
      expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "qr-acc-1");
    });
  });

  it("opens the scanner in a popup dialog and closes the popup once the scan completes", async () => {
    invoke.mockResolvedValue({
      data: { success: true, social_account_id: "qr-acc-1", qr: "qr-code", state: "connecting" },
      error: null,
    });

    renderSetup();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "qr-acc-1");
    const bannerKey = ["accounts-needing-reauth", "user-1"];
    currentQueryClient.setQueryData(bannerKey, ["qr-acc-1"]);

    fireEvent.click(within(dialog).getByTestId("mock-complete"));

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
    });
    expect(discardPendingQr).not.toHaveBeenCalled();
    expect(currentQueryClient.getQueryState(bannerKey)?.isInvalidated).toBe(true);
  });

  it("asks the server to discard the attempt when the owner closes the popup unscanned", async () => {
    invoke.mockResolvedValue({
      data: { success: true, social_account_id: "qr-acc-1", qr: "qr-code", state: "connecting" },
      error: null,
    });

    renderSetup();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await screen.findByRole("dialog");

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(discardPendingQr).toHaveBeenCalledTimes(1);
    expect(discardPendingQr).toHaveBeenCalledWith("qr-acc-1");
  });

  it("scanner mock renders button that calls onConnectAsNew: clicking it unmounts scanner and opens connection-name dialog", async () => {
    invoke.mockResolvedValue({
      data: { success: true, social_account_id: "qr-acc-1", qr: "qr-code", state: "connecting" },
      error: null,
    });

    renderSetup();

    const reconnectBtn = screen.getByRole("button", { name: "Reconnect" });
    fireEvent.click(reconnectBtn);

    await waitFor(() => {
      expect(screen.getByTestId("qr-scanner")).toBeInTheDocument();
    });

    const connectAsNewBtn = screen.getByTestId("mock-connect-as-new");
    fireEvent.click(connectAsNewBtn);

    await waitFor(() => {
      expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
    });

    expect(screen.getByText("Name this connection")).toBeInTheDocument();
  });

  it.each([
    ["error object", { data: null, error: { message: "Server error", status: 502 } }],
    ["error inside data payload", { data: { error: "reconnect_failed" }, error: null }],
  ])("shows toast when reconnect fails with %s", async (_, response) => {
    invoke.mockResolvedValue(response);

    renderSetup();

    const reconnectBtn = screen.getByRole("button", { name: "Reconnect" });
    fireEvent.click(reconnectBtn);

    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't start the reconnect. Try again in a minute.",
          variant: "destructive",
        }),
      );
    });

    expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
  });

  it("tells the owner the number is busy when another operation holds it", async () => {
    // The bridge answers the refusal with the code as its message, so the page reads the
    // code out of the refused call and says what to do instead of the raw string.
    invoke.mockResolvedValue({
      data: null,
      error: Object.assign(new Error("Edge Function returned a non-2xx status code"), {
        context: new Response(JSON.stringify({ error: "account_operation_in_progress" }), { status: 409 }),
      }),
    });

    renderSetup();

    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));

    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't start the reconnect",
          description: "This number is busy with another action right now. Wait a minute and try again.",
          variant: "destructive",
        }),
      );
    });

    expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
  });

  it("NEW: after scanner calls onComplete, the query key ['whatsapp-reconnectable-qr'] is invalidated", async () => {
    invoke.mockResolvedValue({
      data: { success: true, social_account_id: "qr-acc-1", qr: "qr-code", state: "connecting" },
      error: null,
    });

    renderSetup();

    const invalidateQueriesSpy = vi.spyOn(currentQueryClient, "invalidateQueries");

    const reconnectBtn = screen.getByRole("button", { name: "Reconnect" });
    fireEvent.click(reconnectBtn);

    await waitFor(() => {
      expect(screen.getByTestId("qr-scanner")).toBeInTheDocument();
    });

    const completeBtn = screen.getByTestId("mock-complete");
    fireEvent.click(completeBtn);

    expect(invalidateQueriesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ["whatsapp-reconnectable-qr"] }),
    );
  });

  it("when the reconnectable-QR query fails, shows error copy and Retry button that calls refetch", () => {
    const refetchSpy = vi.fn();
    mockQrAccounts.isError = true;
    mockQrAccounts.refetch = refetchSpy;

    renderSetup();

    expect(
      screen.getByText("Couldn't load your disconnected connections."),
    ).toBeInTheDocument();

    const retryBtn = screen.getByRole("button", { name: /retry/i });
    expect(retryBtn).toBeInTheDocument();

    fireEvent.click(retryBtn);
    expect(refetchSpy).toHaveBeenCalledTimes(1);
  });

  it("when Reconnect is clicked on a second disconnected account while the scanner for the first is mounted, the scanner is REMOUNTED for the second", async () => {
    const sampleQrAccount1 = {
      id: "qr-acc-1",
      platform_user_id: "96597950350",
      platform_username: "Direct QR Support 1",
      connection_mode: "evolution_qr",
      updated_at: "2026-10-01T12:00:00Z",
    };
    const sampleQrAccount2 = {
      id: "qr-acc-2",
      platform_user_id: "96597950351",
      platform_username: "Direct QR Support 2",
      connection_mode: "evolution_qr",
      updated_at: "2026-10-01T12:00:00Z",
    };
    mockQrAccounts.current = [sampleQrAccount1, sampleQrAccount2];

    invoke.mockImplementation(async (_fn: string, options?: { body?: { social_account_id?: string } }) => {
      const accountId = options?.body?.social_account_id;
      return {
        data: {
          success: true,
          social_account_id: accountId,
          qr: `qr-code-${accountId}`,
          state: "connecting",
        },
        error: null,
      };
    });

    renderSetup();

    const reconnectBtns = screen.getAllByRole("button", { name: "Reconnect" });
    expect(reconnectBtns).toHaveLength(2);

    // Click Reconnect on the first account
    fireEvent.click(reconnectBtns[0]);

    await waitFor(() => {
      expect(screen.getByTestId("qr-scanner")).toBeInTheDocument();
      expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "qr-acc-1");
    });
    expect(scannerMounts.counts["qr-acc-1"]).toBe(1);

    // Click Reconnect on the second account while the scanner for the first is mounted
    fireEvent.click(reconnectBtns[1]);

    await waitFor(() => {
      expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "qr-acc-2");
    });

    // Scanner must be remounted for the second id (fresh mount counter == 1)
    expect(scannerMounts.counts["qr-acc-2"]).toBe(1);
  });

  it.each([
    ["a null payload", null],
    ["a non-object string payload", "invalid"],
    ["a non-object numeric payload", 123],
    ["an array payload", []],
    ["an undefined payload", undefined],
  ])("treats reconnect with %s as failed, releases the lock, and never opens the scanner", async (_label, badData) => {
    invoke
      .mockResolvedValueOnce({ data: badData, error: null })
      .mockResolvedValueOnce({
        data: { success: true, social_account_id: "qr-acc-1", qr: "recovered-qr", state: "connecting" },
        error: null,
      });

    renderSetup();

    const reconnectBtn = screen.getByRole("button", { name: "Reconnect" });
    fireEvent.click(reconnectBtn);

    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't start the reconnect. Try again in a minute.",
          variant: "destructive",
        }),
      );
    });

    expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
    expect(reconnectBtn).toBeEnabled();

    // Lock was released cleanly, so a subsequent retry succeeds and opens the scanner.
    fireEvent.click(reconnectBtn);
    await waitFor(() => {
      expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "qr-acc-1");
    });
  });

  it.each([
    {
      scenario: "the owner signed out (QR response)",
      event: "SIGNED_OUT",
      session: null,
      response: { data: { success: true, social_account_id: "qr-acc-1", qr: "stale-qr", state: "connecting" }, error: null },
    },
    {
      scenario: "the owner signed out (error response)",
      event: "SIGNED_OUT",
      session: null,
      response: { data: null, error: { message: "Bridge error" } },
    },
    {
      scenario: "a different owner signed in (QR response)",
      event: "SIGNED_IN",
      session: { user: { id: "owner-2" }, session_id: "session-2" },
      response: { data: { success: true, social_account_id: "qr-acc-1", qr: "stale-qr", state: "connecting" }, error: null },
    },
    {
      scenario: "the same owner signed in again with a new session (QR response)",
      event: "SIGNED_IN",
      session: { user: { id: "owner-1" }, session_id: "session-2" },
      response: { data: { success: true, social_account_id: "qr-acc-1", qr: "stale-qr", state: "connecting" }, error: null },
    },
    {
      scenario: "the same owner signed in again with a new session (error response)",
      event: "SIGNED_IN",
      session: { user: { id: "owner-1" }, session_id: "session-2" },
      response: { data: null, error: { message: "Bridge error" } },
    },
  ])("standalone list reconnect drops stale result after $scenario", async ({ event, session, response }) => {
    const deferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string } | null;
      error: { message: string } | null;
    }>();
    invoke.mockReturnValue(deferred.promise);

    renderSetup();
    // Allow mount getSession seed to complete.
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("whatsapp-evolution-bridge", {
        body: { action: "reconnect_qr", social_account_id: "qr-acc-1" },
        signal: expect.any(AbortSignal),
      });
    });

    await act(async () => {
      emitAuthStateChange(event, session);
    });

    await act(async () => {
      deferred.resolve(response);
      await deferred.promise;
    });

    expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
    expect(toastSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeEnabled();
  });

  it("drops a reconnect result that lands after a same-owner sign-in during mount hydration", async () => {
    // The read of the live session of the mount is still in flight, so the component
    // does not know yet which session it works under.
    const sessionDeferred = makeDeferred<{
      data: { session: { user: { id: string }; session_id: string } | null };
      error: null;
    }>();
    const getSessionMock = supabase.auth.getSession as unknown as ReturnType<typeof vi.fn>;
    getSessionMock.mockImplementationOnce(() => sessionDeferred.promise);

    const deferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string } | null;
      error: { message: string } | null;
    }>();
    invoke.mockReturnValue(deferred.promise);

    renderSetup();

    // The reconnect starts before the mount read lands.
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("whatsapp-evolution-bridge", {
        body: { action: "reconnect_qr", social_account_id: "qr-acc-1" },
        signal: expect.any(AbortSignal),
      });
    });

    // The same owner signs in again with a new session while the mount read is still
    // pending, so the observation cannot be compared with the session it replaces.
    await act(async () => {
      emitAuthStateChange("SIGNED_IN", { user: { id: "owner-1" }, session_id: "session-2" });
    });

    await act(async () => {
      deferred.resolve({
        data: { success: true, social_account_id: "qr-acc-1", qr: "stale-qr", state: "connecting" },
        error: null,
      });
      await deferred.promise;
    });

    // The mount read lands after the sign-in and changes nothing.
    await act(async () => {
      sessionDeferred.resolve({
        data: { session: { user: { id: "owner-1" }, session_id: "session-1" } },
        error: null,
      });
      await sessionDeferred.promise;
    });

    expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
    expect(toastSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeEnabled();
  });

  it.each([
    {
      scenario: "the owner signed out",
      event: "SIGNED_OUT",
      session: null,
    },
    {
      scenario: "a different owner signed in",
      event: "SIGNED_IN",
      session: { user: { id: "owner-2" }, session_id: "session-2" },
    },
    {
      scenario: "the same owner signed in again with a new session",
      event: "SIGNED_IN",
      session: { user: { id: "owner-1" }, session_id: "session-2" },
    },
  ])("standalone scanner onReconnectQr callback drops stale result after $scenario", async ({ event, session }) => {
    const retryDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();
    invoke
      .mockResolvedValueOnce({
        data: { success: true, social_account_id: "qr-acc-1", qr: "initial-qr", state: "connecting" },
        error: null,
      })
      .mockReturnValueOnce(retryDeferred.promise);

    renderSetup();
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(screen.getByTestId("qr-scanner")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("mock-retry-reconnect"));
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));

    await act(async () => {
      emitAuthStateChange(event, session);
    });

    await act(async () => {
      retryDeferred.resolve({
        data: { success: true, social_account_id: "qr-acc-1", qr: "stale-retry-qr", state: "connecting" },
        error: null,
      });
      await retryDeferred.promise;
    });

    await waitFor(() => expect(scannerMounts.reconnectResultsCount).toBe(1));
    expect(scannerMounts.lastReconnectResult).toBeNull();
  });

  it("keeps standalone list and scanner-callback reconnects working on TOKEN_REFRESHED with same session_id", async () => {
    const listDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();
    const retryDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();
    invoke.mockReturnValueOnce(listDeferred.promise).mockReturnValueOnce(retryDeferred.promise);

    renderSetup();
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));

    await act(async () => {
      emitAuthStateChange("TOKEN_REFRESHED", { user: { id: "owner-1" }, session_id: "session-1" });
    });

    await act(async () => {
      listDeferred.resolve({
        data: { success: true, social_account_id: "qr-acc-1", qr: "qr-after-refresh", state: "connecting" },
        error: null,
      });
      await listDeferred.promise;
    });

    await waitFor(() => expect(screen.getByTestId("qr-scanner")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("mock-retry-reconnect"));
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));

    await act(async () => {
      emitAuthStateChange("TOKEN_REFRESHED", { user: { id: "owner-1" }, session_id: "session-1" });
    });

    await act(async () => {
      retryDeferred.resolve({
        data: { success: true, social_account_id: "qr-acc-1", qr: "retry-after-refresh", state: "connecting" },
        error: null,
      });
      await retryDeferred.promise;
    });

    await waitFor(() => expect(scannerMounts.reconnectResultsCount).toBe(1));
    expect(scannerMounts.lastReconnectResult).toEqual(
      expect.objectContaining({
        data: expect.objectContaining({ qr: "retry-after-refresh" }),
      }),
    );
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("keeps the reconnect working after the same owner signed in again", async () => {
    invoke.mockResolvedValue({
      data: { success: true, social_account_id: "qr-acc-1", qr: "qr-code", state: "connecting" },
      error: null,
    });

    renderSetup();

    // The owner signs out and signs back in as the same owner.
    await act(async () => {
      emitAuthStateChange("SIGNED_OUT", null);
      emitAuthStateChange("SIGNED_IN", { user: { id: "owner-1" }, session_id: "session-2" });
    });

    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));

    await waitFor(() => {
      expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "qr-acc-1");
    });
    expect(toastSpy).not.toHaveBeenCalled();
  });
});

describe("WhatsAppSetup previously connected icons and permanent delete", () => {
  const qrAccount: ReconnectableWhatsAppAccount = {
    id: "qr-acc-1",
    platform_user_id: "96597950350",
    platform_username: "Direct QR Support",
    connection_mode: "evolution_qr",
    updated_at: "2026-10-01T12:00:00Z",
  };
  const metaAccount: ReconnectableWhatsAppAccount = {
    id: "meta-acc-1",
    platform_user_id: "15551234567",
    platform_username: "Meta Support",
    connection_mode: "coexistence",
    updated_at: "2026-10-02T12:00:00Z",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps implementations, so the failing-delete test below would leak into the next one.
    deleteMutate.mockReset();
    deleteState.isPending = false;
    deleteState.variables = undefined;
    mockQrAccounts.current = [qrAccount];
    mockQrAccounts.isError = false;
    mockMetaAccounts.current = [metaAccount];
  });

  it("shows a small reconnect icon and a delete icon on every row, with no labelled button", () => {
    renderSetup();

    const reconnectIcons = screen.getAllByRole("button", { name: "Reconnect" });
    const deleteIcons = screen.getAllByRole("button", { name: "Delete permanently" });
    expect(reconnectIcons).toHaveLength(2);
    expect(deleteIcons).toHaveLength(2);
    for (const icon of [...reconnectIcons, ...deleteIcons]) {
      expect(icon).toHaveTextContent("");
      expect(icon).toHaveAttribute("title");
    }
  });

  it.each([
    ["a Direct QR row", "Direct QR Support", "qr-acc-1"],
    ["a Meta row", "Meta Support", "meta-acc-1"],
  ])("asks before deleting %s and deletes it only after the owner confirms", (_label, name, accountId) => {
    deleteMutate.mockImplementation((_id: string, options?: { onSuccess?: () => void }) => options?.onSuccess?.());
    renderSetup();

    const row = screen.getByText(name).closest("[data-testid='reconnectable-account']") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Delete permanently" }));

    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText("Delete this number permanently?")).toBeInTheDocument();
    expect(deleteMutate).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete permanently" }));

    expect(deleteMutate).toHaveBeenCalledTimes(1);
    expect(deleteMutate.mock.calls[0][0]).toBe(accountId);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("keeps the delete confirmation open when the number is busy, so the owner can retry from it", () => {
    // Another change to this number is still running. The number is still there, and the
    // same delete works a minute later, so the confirmation stays open.
    deleteMutate.mockImplementation((_id: string, options?: { onError?: (error: Error) => void }) =>
      options?.onError?.(refusal("account_busy")));
    renderSetup();

    fireEvent.click(screen.getAllByRole("button", { name: "Delete permanently" })[0]);
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete permanently" }));

    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "This number is busy with another action right now. Wait a minute and try again.",
      }),
    );
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();

    // The owner can try again from the same dialog.
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete permanently" }));
    expect(deleteMutate).toHaveBeenCalledTimes(2);
  });

  it("does not close another number's confirmation when a pending delete settles", () => {
    // The owner cancels the first confirmation while the delete is running and opens
    // the confirmation for the other number. The first request must not close the
    // confirmation that is on screen now.
    let settle: ((error: Error) => void) | undefined;
    deleteMutate.mockImplementation((_id: string, options?: { onError?: (error: Error) => void }) => {
      settle = (error) => options?.onError?.(error);
    });
    renderSetup();

    fireEvent.click(screen.getAllByRole("button", { name: "Delete permanently" })[0]);
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete permanently" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));

    fireEvent.click(screen.getAllByRole("button", { name: "Delete permanently" })[1]);
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();

    act(() => settle?.(refusal("requires_connector")));

    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("closes the delete confirmation when the refusal is not one the owner can retry", () => {
    // Only the person who connected the number can delete it: there is nothing to try
    // again from here, so the toast is the answer and the dialog goes away.
    deleteMutate.mockImplementation((_id: string, options?: { onError?: (error: Error) => void }) =>
      options?.onError?.(refusal("requires_connector")));
    renderSetup();

    fireEvent.click(screen.getAllByRole("button", { name: "Delete permanently" })[0]);
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete permanently" }));

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("deletes nothing when the owner cancels the confirmation", () => {
    renderSetup();

    fireEvent.click(screen.getAllByRole("button", { name: "Delete permanently" })[0]);
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));

    expect(deleteMutate).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("still reconnects a Meta row from the icon", () => {
    renderSetup();

    const row = screen.getByText("Meta Support").closest("[data-testid='reconnectable-account']") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Reconnect" }));

    expect(metaReconnect).toHaveBeenCalledWith("meta-acc-1");
  });

  it("locks both icons of a Direct QR row while its reconnect is running, so a delete cannot cut it off", async () => {
    invoke.mockReturnValue(new Promise(() => {}));
    renderSetup();

    const qrRow = screen.getByText("Direct QR Support").closest("[data-testid='reconnectable-account']") as HTMLElement;
    fireEvent.click(within(qrRow).getByRole("button", { name: "Reconnect" }));

    await waitFor(() => expect(within(qrRow).getByRole("button", { name: "Delete permanently" })).toBeDisabled());
    expect(within(qrRow).getByRole("button", { name: "Reconnect" })).toBeDisabled();
  });

  it("locks every delete icon while one delete is running, and only that row's reconnect", () => {
    deleteState.isPending = true;
    deleteState.variables = "qr-acc-1";
    renderSetup();

    for (const deleteIcon of screen.getAllByRole("button", { name: "Delete permanently" })) {
      expect(deleteIcon).toBeDisabled();
    }
    const qrRow = screen.getByText("Direct QR Support").closest("[data-testid='reconnectable-account']") as HTMLElement;
    const metaRow = screen.getByText("Meta Support").closest("[data-testid='reconnectable-account']") as HTMLElement;
    expect(within(qrRow).getByRole("button", { name: "Reconnect" })).toBeDisabled();
    expect(within(metaRow).getByRole("button", { name: "Reconnect" })).toBeEnabled();
  });

  it.each([
    ["Direct QR", "Direct QR Support", "96597950350", /Linked devices/],
    ["Meta", "Meta Support", "15551234567", /registered with Meta/],
  ])("warns a %s owner about what deleting leaves behind, and that a message being sent is not canceled", (_mode, name, identifier, hint) => {
    renderSetup();

    const row = screen.getByText(name).closest("[data-testid='reconnectable-account']") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Delete permanently" }));

    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText(hint)).toBeInTheDocument();
    expect(within(dialog).getByText("A message that is already being sent is not canceled.")).toBeInTheDocument();
    expect(within(dialog).getByText(name)).toBeInTheDocument();
    expect(within(dialog).getByText(identifier)).toBeInTheDocument();
  });

  it("tells the owner a number with retained records cannot be deleted, instead of offering a retry", () => {
    deleteMutate.mockImplementation((_id: string, options?: { onError?: (error: Error) => void }) =>
      options?.onError?.(refusal("blocked_by_records")));
    renderSetup();

    fireEvent.click(screen.getAllByRole("button", { name: "Delete permanently" })[0]);
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete permanently" }));

    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "This number can't be deleted",
        description: "A record Postora has to keep still points at this number. Contact support to remove it.",
        variant: "destructive",
      }),
    );
  });

  it.each([
    [
      "requires_admin",
      "Only the person who connected this number can delete it, and they need the admin role in the workspace. Ask the workspace owner to make you an admin.",
    ],
    ["requires_connector", "Only the person who connected this number can delete it."],
  ])(
    "tells the owner who can delete the number after a %s refusal, instead of offering a retry",
    (code, description) => {
      deleteMutate.mockImplementation((_id: string, options?: { onError?: (error: Error) => void }) =>
        options?.onError?.(refusal(code)));
      renderSetup();

      fireEvent.click(screen.getAllByRole("button", { name: "Delete permanently" })[0]);
      fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete permanently" }));

      expect(toastSpy).toHaveBeenCalledWith({
        platform: "whatsapp",
        title: "This number can't be deleted",
        description,
        variant: "destructive",
      });
    },
  );

  it("tells the owner the number is still linked on the phone after a remote_logout_unconfirmed refusal", () => {
    // The server kept the number because it could not confirm the phone session is
    // closed, so the owner has to end that session on the phone.
    deleteMutate.mockImplementation((_id: string, options?: { onError?: (error: Error) => void }) =>
      options?.onError?.(refusal("remote_logout_unconfirmed")));
    renderSetup();

    fireEvent.click(screen.getAllByRole("button", { name: "Delete permanently" })[0]);
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete permanently" }));

    expect(toastSpy).toHaveBeenCalledWith({
      platform: "whatsapp",
      title: "This number can't be deleted",
      description: "This number is still linked on your phone. Remove the linked device in WhatsApp on your phone, then delete the number again.",
      variant: "destructive",
    });
  });

  it.each([
    [
      "account_busy",
      "Couldn't delete the number",
      "This number is busy with another action right now. Wait a minute and try again.",
    ],
    [
      "instance_removal_failed",
      "This number can't be deleted",
      "This WhatsApp number's connection could not be removed. Try again in a minute.",
    ],
  ])(
    "tells the owner what the %s refusal means, instead of a generic failure",
    (code, title, description) => {
      deleteMutate.mockImplementation((_id: string, options?: { onError?: (error: Error) => void }) =>
        options?.onError?.(refusal(code)));
      renderSetup();

      fireEvent.click(screen.getAllByRole("button", { name: "Delete permanently" })[0]);
      fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete permanently" }));

      expect(toastSpy).toHaveBeenCalledWith({
        platform: "whatsapp",
        title,
        description,
        variant: "destructive",
      });
    },
  );

  it("says in the success toast that a send already in progress is not canceled", () => {
    deleteMutate.mockImplementation((_id: string, options?: { onSuccess?: () => void }) => options?.onSuccess?.());
    renderSetup();

    fireEvent.click(screen.getAllByRole("button", { name: "Delete permanently" })[0]);
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete permanently" }));

    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "WhatsApp number deleted",
        description: expect.stringContaining("already being sent is not canceled"),
      }),
    );
  });

  it("keeps a second Direct QR reconnect from starting while the first is running, and keeps the first row's delete locked", async () => {
    mockQrAccounts.current = [qrAccount, { ...qrAccount, id: "qr-acc-2", platform_user_id: "96597950351" }];
    mockMetaAccounts.current = [];
    invoke.mockReturnValue(new Promise(() => {}));
    renderSetup();

    const [firstRow, secondRow] = screen.getAllByTestId("reconnectable-account");
    fireEvent.click(within(firstRow).getByRole("button", { name: "Reconnect" }));

    await waitFor(() => expect(within(secondRow).getByRole("button", { name: "Reconnect" })).toBeDisabled());
    expect(within(firstRow).getByRole("button", { name: "Delete permanently" })).toBeDisabled();
  });

  it("shows the identifier as its own element, so a long name truncating cannot hide it", () => {
    renderSetup();

    const name = screen.getByText("Direct QR Support");
    expect(name).toHaveClass("truncate");
    const identifier = screen.getByText("(96597950350)");
    expect(identifier).toHaveClass("shrink-0");
    expect(identifier).not.toHaveClass("truncate");
  });

  it("shows a connection name that looks like markup literally in the confirmation", () => {
    mockQrAccounts.current = [{ ...qrAccount, platform_username: "<b>Boss</b><!-- x -->" }];
    mockMetaAccounts.current = [];
    renderSetup();

    fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));

    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText("<b>Boss</b><!-- x -->")).toBeInTheDocument();
    expect(within(dialog).getByText("96597950350")).toBeInTheDocument();
    expect(dialog.querySelector("b")).toBeNull();
  });

  it("puts focus on the always-present card title when the deleted row was the last one", async () => {
    deleteMutate.mockImplementation((_id: string, options?: { onSuccess?: () => void }) => options?.onSuccess?.());
    mockMetaAccounts.current = [];
    const view = renderSetup();

    const deleteIcon = screen.getByRole("button", { name: "Delete permanently" });
    deleteIcon.focus();
    fireEvent.click(deleteIcon);
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete permanently" }));

    mockQrAccounts.current = [];
    view.rerender(
      <QueryClientProvider client={currentQueryClient}>
        <MemoryRouter>
          <WhatsAppSetup connectedAccounts={[]} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.queryByText("Previously connected")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("WhatsApp Business")).toHaveFocus());
  });

  it("returns keyboard focus to the delete icon when the owner cancels, and to the card title after a confirmed delete", async () => {
    deleteMutate.mockImplementation((_id: string, options?: { onSuccess?: () => void }) => options?.onSuccess?.());
    renderSetup();

    const deleteIcon = screen.getAllByRole("button", { name: "Delete permanently" })[0];
    deleteIcon.focus();
    fireEvent.click(deleteIcon);
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(deleteIcon).toHaveFocus());

    fireEvent.click(deleteIcon);
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete permanently" }));
    await waitFor(() => expect(screen.getByText("WhatsApp Business")).toHaveFocus());
  });

  it("tells the owner when the delete fails", () => {
    deleteMutate.mockImplementation((_id: string, options?: { onError?: (error: Error) => void }) =>
      options?.onError?.(new Error("db down")));
    renderSetup();

    fireEvent.click(screen.getAllByRole("button", { name: "Delete permanently" })[0]);
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete permanently" }));

    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Couldn't delete the number", variant: "destructive" }),
    );
  });

  it("keeps the reconnect lock held until a scanner retry settles even if the owner closes the scanner", async () => {
    mockQrAccounts.current = [qrAccount, { ...qrAccount, id: "qr-acc-2", platform_user_id: "96597950351", platform_username: "Second QR" }];
    let resolveRetry!: (value: { data: { success: boolean; qr: string; state: string }; error: null }) => void;
    const retryPromise = new Promise<{ data: { success: boolean; qr: string; state: string }; error: null }>((resolve) => {
      resolveRetry = resolve;
    });

    invoke
      .mockResolvedValueOnce({
        data: { success: true, social_account_id: "qr-acc-1", qr: "initial-qr", state: "connecting" },
        error: null,
      })
      .mockReturnValueOnce(retryPromise);

    renderSetup();

    const qrRow1 = screen.getByText("Direct QR Support").closest("[data-testid='reconnectable-account']") as HTMLElement;
    const qrRow2 = screen.getByText("Second QR").closest("[data-testid='reconnectable-account']") as HTMLElement;
    const qr1ReconnectBtn = within(qrRow1).getByRole("button", { name: "Reconnect" });
    qr1ReconnectBtn.focus();
    fireEvent.click(qr1ReconnectBtn);

    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByTestId("mock-retry-reconnect"));

    // Close the scanner while the mismatch retry is still pending.
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // The opener Reconnect button is disabled, so focus falls back to the card title immediately.
    await waitFor(() => expect(screen.getByText("WhatsApp Business")).toHaveFocus());

    // The lock stays held across both QR rows and all delete icons until the retry settles.
    expect(within(qrRow1).getByRole("button", { name: "Reconnect" })).toBeDisabled();
    expect(within(qrRow2).getByRole("button", { name: "Reconnect" })).toBeDisabled();
    for (const deleteBtn of screen.getAllByRole("button", { name: "Delete permanently" })) {
      expect(deleteBtn).toBeDisabled();
    }

    await act(async () => {
      resolveRetry({ data: { success: true, qr: "retried-qr", state: "connecting" }, error: null });
      await Promise.resolve();
    });

    // Settling releases the lock without reopening the closed scanner.
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(within(qrRow1).getByRole("button", { name: "Reconnect" })).toBeEnabled());
    expect(within(qrRow2).getByRole("button", { name: "Reconnect" })).toBeEnabled();
    for (const deleteBtn of screen.getAllByRole("button", { name: "Delete permanently" })) {
      expect(deleteBtn).toBeEnabled();
    }
  });

  it("keeps Reconnect and Delete locked until a deferred Response.clone().json() refusal decode settles", async () => {
    mockMetaAccounts.current = [];
    let resolveJson!: (value: { error: string }) => void;
    const jsonPromise = new Promise<{ error: string }>((resolve) => {
      resolveJson = resolve;
    });
    const jsonSpy = vi.fn(() => jsonPromise);
    const refusalResponse = new Response(null, { status: 409 });
    const cloneSpy = vi.spyOn(refusalResponse, "clone").mockReturnValue({
      json: jsonSpy,
    } as unknown as Response);

    invoke.mockResolvedValue({
      data: null,
      error: Object.assign(new Error("Edge Function returned a non-2xx status code"), {
        context: refusalResponse,
      }),
    });

    renderSetup();

    const reconnectBtn = screen.getByRole("button", { name: "Reconnect" });
    const deleteBtn = screen.getByRole("button", { name: "Delete permanently" });
    fireEvent.click(reconnectBtn);

    await waitFor(() => expect(jsonSpy).toHaveBeenCalledTimes(1));

    // The HTTP call settled, but the refusal body is still decoding: controls must stay locked.
    expect(reconnectBtn).toBeDisabled();
    expect(deleteBtn).toBeDisabled();
    expect(toastSpy).not.toHaveBeenCalled();

    await act(async () => {
      resolveJson({ error: "account_operation_in_progress" });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't start the reconnect",
          description: "This number is busy with another action right now. Wait a minute and try again.",
          variant: "destructive",
        }),
      );
    });
    expect(cloneSpy).toHaveBeenCalledTimes(1);
    expect(reconnectBtn).toBeEnabled();
    expect(deleteBtn).toBeEnabled();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("releases the reconnect lock and shows the generic reconnect error when the refusal body never resolves (Issue #644)", async () => {
    mockMetaAccounts.current = [];
    const jsonSpy = vi.fn(() => new Promise<never>(() => {}));
    const stalledResponse = new Response(null, { status: 502 });
    vi.spyOn(stalledResponse, "clone").mockReturnValue({
      json: jsonSpy,
    } as unknown as Response);

    invoke
      .mockResolvedValueOnce({
        data: null,
        error: Object.assign(new Error("Edge Function returned a non-2xx status code"), {
          context: stalledResponse,
        }),
      })
      .mockResolvedValueOnce({
        data: { success: true, social_account_id: "qr-acc-1", qr: "recovered-qr", state: "connecting" },
        error: null,
      });

    vi.useFakeTimers();
    try {
      renderSetup();

      const reconnectBtn = screen.getByRole("button", { name: "Reconnect" });
      const deleteBtn = screen.getByRole("button", { name: "Delete permanently" });
      fireEvent.click(reconnectBtn);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(jsonSpy).toHaveBeenCalledTimes(1);
      expect(reconnectBtn).toBeDisabled();
      expect(deleteBtn).toBeDisabled();
      expect(toastSpy).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(REFUSAL_BODY_TIMEOUT_MS);
      });

      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't start the reconnect. Try again in a minute.",
          variant: "destructive",
        }),
      );
      expect(reconnectBtn).toBeEnabled();
      expect(deleteBtn).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }

    // Confirm the underlying ref lock was also released, allowing a fresh reconnect attempt.
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  });

  it("releases the reconnect lock, aborts the signal, and shows the generic error when functions.invoke never settles (Issue #644)", async () => {
    mockMetaAccounts.current = [];
    // The signal is captured in a holder, so the narrowing of a `let` variable never
    // hides the signal from a strict type check.
    const captured: { signal: AbortSignal | null } = { signal: null };

    invoke.mockImplementation(
      (_fn: string, options?: { signal?: AbortSignal; body?: { action?: string } }) => {
        // The reconciliation that follows the timeout asks the bridge what it holds,
        // and it holds nothing, so the owner is told the reconnect did not start.
        if (options?.body?.action === "get_qr_status") {
          return Promise.resolve({ data: { qr: null, state: null }, error: null });
        }
        if (!captured.signal) {
          captured.signal = options?.signal ?? null;
          return new Promise<never>(() => {});
        }
        return Promise.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "recovered-qr", state: "connecting" },
          error: null,
        });
      },
    );

    vi.useFakeTimers();
    try {
      renderSetup();

      const reconnectBtn = screen.getByRole("button", { name: "Reconnect" });
      const deleteBtn = screen.getByRole("button", { name: "Delete permanently" });
      fireEvent.click(reconnectBtn);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(captured.signal).toBeInstanceOf(AbortSignal);
      expect(captured.signal?.aborted).toBe(false);
      expect(reconnectBtn).toBeDisabled();
      expect(deleteBtn).toBeDisabled();
      expect(toastSpy).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS - 1);
      });
      expect(captured.signal?.aborted).toBe(false);
      expect(reconnectBtn).toBeDisabled();
      expect(toastSpy).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(captured.signal?.aborted).toBe(true);
      // The reconciliation that follows the timeout proved nothing, so the owner is
      // told the reconnect did not start and the row is left ready for another try.
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't start the reconnect. Try again in a minute.",
          variant: "destructive",
        }),
      );
      expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
      expect(reconnectBtn).toBeEnabled();
      expect(deleteBtn).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }

    // Confirm the underlying ref lock was also released, allowing a fresh reconnect attempt.
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(screen.getByTestId("qr-scanner")).toBeInTheDocument());
  });

  it("disables delete icons on both lists while a deferred QR reconnect response is pending", async () => {
    mockQrAccounts.current = [qrAccount, { ...qrAccount, id: "qr-acc-2", platform_user_id: "96597950351", platform_username: "Second QR" }];
    mockMetaAccounts.current = [metaAccount];
    let resolveReconnect!: (value: {
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }) => void;
    invoke.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveReconnect = resolve;
        }),
    );

    renderSetup();

    const qrRow1 = screen.getByText("Direct QR Support").closest("[data-testid='reconnectable-account']") as HTMLElement;
    const qrRow2 = screen.getByText("Second QR").closest("[data-testid='reconnectable-account']") as HTMLElement;
    const metaRow = screen.getByText("Meta Support").closest("[data-testid='reconnectable-account']") as HTMLElement;

    fireEvent.click(within(qrRow1).getByRole("button", { name: "Reconnect" }));

    await waitFor(() => {
      expect(within(qrRow1).getByRole("button", { name: "Delete permanently" })).toBeDisabled();
    });
    expect(within(qrRow2).getByRole("button", { name: "Delete permanently" })).toBeDisabled();
    expect(within(metaRow).getByRole("button", { name: "Delete permanently" })).toBeDisabled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    await act(async () => {
      resolveReconnect({
        data: { success: true, social_account_id: "qr-acc-1", qr: "qr-code", state: "connecting" },
        error: null,
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByTestId("qr-scanner")).toBeInTheDocument());
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(within(metaRow).getByRole("button", { name: "Delete permanently" })).toBeEnabled();
    expect(within(qrRow2).getByRole("button", { name: "Delete permanently" })).toBeEnabled();
  });

  it("restores focus to the clicked delete icon on Cancel and Escape even when pointer click did not focus it first", async () => {
    renderSetup();

    const reconnectIcon = screen.getAllByRole("button", { name: "Reconnect" })[0];
    const deleteIcon = screen.getAllByRole("button", { name: "Delete permanently" })[0];

    // Simulate a browser like Safari where clicking a button does not move document.activeElement.
    reconnectIcon.focus();
    expect(reconnectIcon).toHaveFocus();
    fireEvent.click(deleteIcon);

    const dialog = screen.getByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(deleteIcon).toHaveFocus());

    // Verify Escape restores focus to the opener as well even when another control held focus.
    reconnectIcon.focus();
    expect(reconnectIcon).toHaveFocus();
    fireEvent.click(deleteIcon);
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });
    await waitFor(() => expect(deleteIcon).toHaveFocus());
  });

  it("isolates free-text account names and identifiers in the delete confirmation so bidi overrides cannot reverse digits", () => {
    const bidiName = "\u202EEvil Name";
    mockQrAccounts.current = [{ ...qrAccount, platform_username: bidiName, platform_user_id: "96597950350" }];
    mockMetaAccounts.current = [];
    renderSetup();

    fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));

    const dialog = screen.getByRole("alertdialog");
    const nameEl = within(dialog).getByText(bidiName);
    const idEl = within(dialog).getByText("96597950350");

    expect(nameEl.tagName.toLowerCase()).toBe("bdi");
    expect(idEl).toHaveAttribute("dir", "ltr");
    expect(idEl.style.unicodeBidi).toBe("isolate");
    expect(nameEl.contains(idEl)).toBe(false);
    expect(idEl.contains(nameEl)).toBe(false);
  });

  it("allows a slow reconnect past 60s within the derived server worst-case margin", async () => {
    expect(QR_RECONNECT_TIMEOUT_MS).toBeGreaterThan(100_000);
    expect(QR_RECONNECT_TIMEOUT_MS).toBeLessThan(180_000);

    mockMetaAccounts.current = [];
    // The signal is captured in a holder, so the narrowing of a `let` variable never
    // hides the signal from a strict type check.
    const captured: { signal: AbortSignal | null } = { signal: null };
    let resolveSlowReconnect!: (value: {
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }) => void;
    invoke.mockImplementation((_fn: string, options?: { signal?: AbortSignal }) => {
      captured.signal = options?.signal ?? null;
      return new Promise((resolve) => {
        resolveSlowReconnect = resolve;
      });
    });

    vi.useFakeTimers();
    try {
      renderSetup();

      fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(75_000);
      });

      expect(captured.signal?.aborted).toBe(false);
      expect(toastSpy).not.toHaveBeenCalled();

      await act(async () => {
        resolveSlowReconnect({
          data: { success: true, social_account_id: "qr-acc-1", qr: "slow-qr", state: "connecting" },
          error: null,
        });
        await Promise.resolve();
      });

      expect(screen.getByTestId("qr-scanner")).toBeInTheDocument();
      expect(toastSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to the generic reconnect error when the post-timeout reconciliation finds nothing", async () => {
    mockMetaAccounts.current = [];
    // Neither the reconnect nor the reconciliation that follows it ever settles, so
    // the reconciliation runs into its own budget.
    invoke.mockImplementation(() => new Promise<never>(() => {}));
    const onReconnected = vi.fn();
    mockQrAccounts.refetch = vi.fn();

    vi.useFakeTimers();
    try {
      render(
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
            })
          }
        >
          <MemoryRouter>
            <WhatsAppSetup connectedAccounts={[]} onReconnected={onReconnected} />
          </MemoryRouter>
        </QueryClientProvider>,
      );

      const reconnectBtn = screen.getByRole("button", { name: "Reconnect" });
      fireEvent.click(reconnectBtn);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(QR_RECONNECT_RECONCILE_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(0);
      });

      // The reconciliation ran out of its budget without proving anything, so the
      // owner is told the reconnect did not start and the row is left ready for
      // another try.
      expect(mockQrAccounts.refetch).not.toHaveBeenCalled();
      expect(onReconnected).not.toHaveBeenCalled();
      expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't start the reconnect. Try again in a minute.",
          variant: "destructive",
        }),
      );
      expect(reconnectBtn).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a reconnected account that a fresh owner-scoped read proves active after the reconnect timed out", async () => {
    mockMetaAccounts.current = [];
    // The server finished the reconnect, so a fresh owner-scoped read proves the
    // account is active even though the client gave up on it.
    accountRead.data = { id: "qr-acc-1", is_active: true };
    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "get_qr_status") {
        return Promise.resolve({ data: { qr: null, state: null }, error: null });
      }
      return new Promise<never>(() => {});
    });
    const onReconnected = vi.fn();

    vi.useFakeTimers();
    try {
      render(
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
            })
          }
        >
          <MemoryRouter>
            <WhatsAppSetup connectedAccounts={[]} onReconnected={onReconnected} />
          </MemoryRouter>
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(onReconnected).toHaveBeenCalledWith("qr-acc-1");
      expect(toastSpy).not.toHaveBeenCalled();
      expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens the scanner for a saved QR the bridge still holds when the account is not active after the reconnect timed out", async () => {
    mockMetaAccounts.current = [];
    // The account is still inactive, but the bridge stored a code before the client
    // deadline, so the owner can still scan it.
    accountRead.data = { id: "qr-acc-1", is_active: false };
    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "get_qr_status") {
        return Promise.resolve({ data: { qr: "saved-qr", state: "connecting" }, error: null });
      }
      return new Promise<never>(() => {});
    });
    const onReconnected = vi.fn();

    vi.useFakeTimers();
    try {
      render(
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
            })
          }
        >
          <MemoryRouter>
            <WhatsAppSetup connectedAccounts={[]} onReconnected={onReconnected} />
          </MemoryRouter>
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "qr-acc-1");
      // The account is not connected, so the owner is not told it is, and there is no
      // failure to report either: the scanner is the outcome.
      expect(onReconnected).not.toHaveBeenCalled();
      expect(toastSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never infers connected from stale or cross-owner social_accounts caches when post-timeout reconciliation fails closed (PRRT_kwDOTBx00c7ACRVI)", async () => {
    mockMetaAccounts.current = [];
    accountRead.data = null;
    accountRead.error = null;
    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "get_qr_status") {
        return Promise.resolve({ data: null, error: { message: "bridge unreachable" } });
      }
      return new Promise<never>(() => {});
    });
    const onReconnected = vi.fn();
    const poisonedClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    poisonedClient.setQueryData(["social_accounts"], [{ id: "qr-acc-1", is_active: true }]);
    poisonedClient.setQueryData(["social_accounts", "other-owner"], [{ id: "qr-acc-1", is_active: true }]);

    vi.useFakeTimers();
    try {
      render(
        <QueryClientProvider client={poisonedClient}>
          <MemoryRouter>
            <WhatsAppSetup connectedAccounts={[]} onReconnected={onReconnected} />
          </MemoryRouter>
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(onReconnected).not.toHaveBeenCalled();
      expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't start the reconnect. Try again in a minute.",
          variant: "destructive",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed without querying DB or bridge when auth user is null at reconnect start (PRRT_kwDOTBx00c7ACRVI)", async () => {
    mockMetaAccounts.current = [];
    authOwner.id = null;
    invoke.mockImplementation(() => new Promise<never>(() => {}));
    const onReconnected = vi.fn();

    vi.useFakeTimers();
    try {
      render(
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
            })
          }
        >
          <MemoryRouter>
            <WhatsAppSetup connectedAccounts={[]} onReconnected={onReconnected} />
          </MemoryRouter>
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(supabase.from).not.toHaveBeenCalled();
      const statusCalls = invoke.mock.calls.filter(
        ([, opts]) => (opts as { body?: { action?: string } } | undefined)?.body?.action === "get_qr_status",
      );
      expect(statusCalls).toHaveLength(0);
      expect(onReconnected).not.toHaveBeenCalled();
      expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't start the reconnect. Try again in a minute.",
          variant: "destructive",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { state: "instance_not_found", followUp: null },
    { state: "number_mismatch", followUp: null },
    { state: "open", followUp: { id: "qr-acc-1", is_active: false } },
    { state: "open", followUp: null },
  ])(
    "refuses stale qr and falls back to error toast when bridge state is $state and follow-up row is $followUp (PRRT_kwDOTBx00c7ACRVI)",
    async ({ state, followUp }) => {
      mockMetaAccounts.current = [];
      let dbReads = 0;
      accountRead.resolveNext = () => {
        dbReads += 1;
        if (dbReads === 1) {
          return Promise.resolve({ data: { id: "qr-acc-1", is_active: false }, error: null });
        }
        return Promise.resolve({ data: followUp, error: null });
      };
      invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
        if (options?.body?.action === "get_qr_status") {
          return Promise.resolve({ data: { qr: "stale-qr-must-ignore", state }, error: null });
        }
        return new Promise<never>(() => {});
      });
      const onReconnected = vi.fn();

      vi.useFakeTimers();
      try {
        render(
          <QueryClientProvider
            client={
              new QueryClient({
                defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
              })
            }
          >
            <MemoryRouter>
              <WhatsAppSetup connectedAccounts={[]} onReconnected={onReconnected} />
            </MemoryRouter>
          </QueryClientProvider>,
        );

        fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
          await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
        expect(onReconnected).not.toHaveBeenCalled();
        expect(toastSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            title: "Couldn't start the reconnect. Try again in a minute.",
            variant: "destructive",
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["unknown", "connected", "qr_ready"] as const)(
    "drops Attempt #1 late %s reconciliation outcome once Attempt #2 starts and opens the scanner (PRRT_kwDOTBx00c7ACRVM)",
    async (lateOutcome) => {
      mockMetaAccounts.current = [];
      const dbDeferred = makeDeferred<{
        data: { id: string; is_active: boolean | null } | null;
        error: { message: string } | null;
      }>();
      const statusDeferred = makeDeferred<{
        data: { qr: string | null; state: string | null } | null;
        error: { message: string } | null;
      }>();

      if (lateOutcome === "connected") {
        accountRead.resolveNext = () => dbDeferred.promise;
      } else {
        accountRead.data = { id: "qr-acc-1", is_active: false };
      }

      let reconnectCalls = 0;
      invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
        if (options?.body?.action === "get_qr_status") {
          return statusDeferred.promise;
        }
        reconnectCalls += 1;
        if (reconnectCalls === 1) {
          return new Promise<never>(() => {});
        }
        return Promise.resolve({
          data: { success: true, social_account_id: "qr-acc-1", qr: "attempt-2-qr", state: "connecting" },
          error: null,
        });
      });

      const onReconnected = vi.fn();

      vi.useFakeTimers();
      try {
        render(
          <QueryClientProvider
            client={
              new QueryClient({
                defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
              })
            }
          >
            <MemoryRouter>
              <WhatsAppSetup connectedAccounts={[]} onReconnected={onReconnected} />
            </MemoryRouter>
          </QueryClientProvider>,
        );

        const reconnectBtn = screen.getByRole("button", { name: "Reconnect" });
        fireEvent.click(reconnectBtn);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
          await vi.advanceTimersByTimeAsync(0);
        });

        // Attempt #1 unlocked the Reconnect button immediately while its reconciliation is still pending.
        expect(reconnectBtn).toBeEnabled();

        // Start Attempt #2 while Attempt #1's reconciliation has not settled yet.
        fireEvent.click(reconnectBtn);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "qr-acc-1");
        expect(scannerMounts.counts["qr-acc-1"]).toBe(1);

        // Settle Attempt #1's late reconciliation outcome while Attempt #2's scanner is active.
        await act(async () => {
          if (lateOutcome === "connected") {
            dbDeferred.resolve({ data: { id: "qr-acc-1", is_active: true }, error: null });
          } else if (lateOutcome === "qr_ready") {
            statusDeferred.resolve({ data: { qr: "late-qr-1", state: "connecting" }, error: null });
          } else {
            statusDeferred.resolve({ data: null, error: { message: "late fail" } });
          }
          await vi.advanceTimersByTimeAsync(0);
        });

        expect(toastSpy).not.toHaveBeenCalled();
        expect(onReconnected).not.toHaveBeenCalled();
        expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "qr-acc-1");
        expect(scannerMounts.counts["qr-acc-1"]).toBe(1);
      } finally {
        dbDeferred.resolve({ data: null, error: null });
        statusDeferred.resolve({ data: null, error: null });
        vi.useRealTimers();
      }
    },
  );

  it("drops Attempt #1 late reconciliation outcome when Connect with QR code onboarding starts while reconciliation is pending (PRRT_kwDOTBx00c7ACRVM)", async () => {
    mockMetaAccounts.current = [];
    const dbDeferred = makeDeferred<{
      data: { id: string; is_active: boolean | null } | null;
      error: { message: string } | null;
    }>();
    const onboardingDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();
    accountRead.resolveNext = () => dbDeferred.promise;

    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "create_and_get_qr") {
        return onboardingDeferred.promise;
      }
      return new Promise<never>(() => {});
    });

    const onReconnected = vi.fn();

    vi.useFakeTimers();
    try {
      render(
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
            })
          }
        >
          <MemoryRouter>
            <WhatsAppSetup connectedAccounts={[]} onReconnected={onReconnected} />
          </MemoryRouter>
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(0);
      });

      // Start QR onboarding while Attempt #1 reconciliation is still pending.
      startQrOnboardingFlow("Direct line");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // Attempt #1's late reconciliation resolves as connected, but onboarding superseded it.
      await act(async () => {
        dbDeferred.resolve({ data: { id: "qr-acc-1", is_active: true }, error: null });
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(onReconnected).not.toHaveBeenCalled();
      expect(toastSpy).not.toHaveBeenCalled();
      expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();

      await act(async () => {
        onboardingDeferred.resolve({
          data: { success: true, social_account_id: "wa-new-1", qr: "new-qr", state: "connecting" },
          error: null,
        });
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "wa-new-1");
    } finally {
      dbDeferred.resolve({ data: null, error: null });
      onboardingDeferred.resolve({
        data: { success: true, social_account_id: "wa-new-1", qr: "cleanup", state: "connecting" },
        error: null,
      });
      vi.useRealTimers();
    }
  });

  it("drops an in-flight timeout reconciliation when a pending provisioned scanner is opened (PRRT_kwDOTBx00c7AbJnn)", async () => {
    mockMetaAccounts.current = [];
    const dbDeferred = makeDeferred<{
      data: { id: string; is_active: boolean | null } | null;
      error: { message: string } | null;
    }>();
    accountRead.resolveNext = () => dbDeferred.promise;

    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "get_qr_status") {
        return Promise.resolve({ data: { qr: null, state: null }, error: null });
      }
      // The reconnect never settles on its own: only the client deadline ends it.
      return new Promise<never>(() => {});
    });

    // The attempt counter of the owner. Taking the QR slot starts an attempt, and a
    // scanner that is opened for a provisioned account is an attempt too, so both move
    // it and a guard captured for an earlier attempt stops matching.
    let attemptSeq = 0;
    const bumpAttempt = vi.fn(() => {
      attemptSeq += 1;
    });
    const makeLock = (pendingProvisionedAccountId: string | null): WhatsAppQrReconnectLock => ({
      reconnectingId: null,
      tryAcquire: () => {
        attemptSeq += 1;
        return () => {};
      },
      captureAttemptGuard: () => {
        const captured = attemptSeq;
        return () => attemptSeq === captured;
      },
      bumpAttempt,
      onboardingBusy: false,
      pendingProvisionedAccountId,
    });

    const onReconnected = vi.fn();

    vi.useFakeTimers();
    try {
      const view = renderSetup(makeLock(null));

      fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(0);
      });

      // A provisioned account is waiting to be scanned, so its scanner opens while the
      // timed-out attempt's reconciliation is still running.
      view.rerender(
        <QueryClientProvider client={currentQueryClient}>
          <MemoryRouter>
            <WhatsAppSetup
              connectedAccounts={[]}
              onReconnected={onReconnected}
              qrReconnectLock={makeLock("wa-new-1")}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "wa-new-1");

      // The late reconciliation settles as connected, but the scanner that is already
      // open superseded that attempt, so the outcome is dropped.
      await act(async () => {
        dbDeferred.resolve({ data: { id: "qr-acc-1", is_active: true }, error: null });
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(onReconnected).not.toHaveBeenCalled();
      expect(toastSpy).not.toHaveBeenCalled();
      expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "wa-new-1");
    } finally {
      dbDeferred.resolve({ data: null, error: null });
      vi.useRealTimers();
    }
  });

  it.each(["connected", "qr_ready"] as const)(
    "drops Attempt #1 late %s reconciliation outcome when the owner switches before it settles (PRRT_kwDOTBx00c7ACRVM)",
    async (lateOutcome) => {
      mockMetaAccounts.current = [];
      authOwner.id = "user-a";
      const dbDeferred = makeDeferred<{
        data: { id: string; is_active: boolean | null } | null;
        error: { message: string } | null;
      }>();
      const statusDeferred = makeDeferred<{
        data: { qr: string | null; state: string | null } | null;
        error: { message: string } | null;
      }>();

      if (lateOutcome === "connected") {
        accountRead.resolveNext = () => dbDeferred.promise;
      } else {
        accountRead.data = { id: "qr-acc-1", is_active: false };
      }

      invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
        if (options?.body?.action === "get_qr_status") {
          return statusDeferred.promise;
        }
        return new Promise<never>(() => {});
      });

      const onReconnected = vi.fn();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });

      vi.useFakeTimers();
      try {
        const view = render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <WhatsAppSetup connectedAccounts={[]} onReconnected={onReconnected} />
            </MemoryRouter>
          </QueryClientProvider>,
        );

        fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
          await vi.advanceTimersByTimeAsync(0);
        });

        // Switch owner while Attempt #1's reconciliation is in flight.
        authOwner.id = "user-b";
        view.rerender(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <WhatsAppSetup connectedAccounts={[]} onReconnected={onReconnected} />
            </MemoryRouter>
          </QueryClientProvider>,
        );

        await act(async () => {
          if (lateOutcome === "connected") {
            dbDeferred.resolve({ data: { id: "qr-acc-1", is_active: true }, error: null });
          } else {
            statusDeferred.resolve({ data: { qr: "user-a-qr", state: "connecting" }, error: null });
          }
          await vi.advanceTimersByTimeAsync(0);
        });

        expect(onReconnected).not.toHaveBeenCalled();
        expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
        expect(toastSpy).not.toHaveBeenCalled();
      } finally {
        dbDeferred.resolve({ data: null, error: null });
        statusDeferred.resolve({ data: null, error: null });
        vi.useRealTimers();
      }
    },
  );

  it("aborts a hanging get_qr_status at QR_RECONNECT_RECONCILE_TIMEOUT_MS and falls back to the generic error toast (PRRT_kwDOTBx00c7ACRVL)", async () => {
    mockMetaAccounts.current = [];
    accountRead.data = { id: "qr-acc-1", is_active: false };
    // The signal is captured in a holder, so the narrowing of a `let` variable never
    // hides the signal from a strict type check.
    const capturedStatus: { signal: AbortSignal | null } = { signal: null };
    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string }; signal?: AbortSignal }) => {
      if (options?.body?.action === "get_qr_status") {
        capturedStatus.signal = options.signal ?? null;
      }
      return new Promise<never>(() => {});
    });
    const onReconnected = vi.fn();

    vi.useFakeTimers();
    try {
      render(
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
            })
          }
        >
          <MemoryRouter>
            <WhatsAppSetup connectedAccounts={[]} onReconnected={onReconnected} />
          </MemoryRouter>
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(capturedStatus.signal).toBeInstanceOf(AbortSignal);
      expect(capturedStatus.signal?.aborted).toBe(false);
      expect(toastSpy).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(QR_RECONNECT_RECONCILE_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(capturedStatus.signal?.aborted).toBe(true);
      expect(onReconnected).not.toHaveBeenCalled();
      expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't start the reconnect. Try again in a minute.",
          variant: "destructive",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("confirms connected once when initial DB read is inactive, bridge returns open, and follow-up DB read is active (PRRT_kwDOTBx00c7ACRVN)", async () => {
    mockMetaAccounts.current = [];
    let dbReads = 0;
    accountRead.resolveNext = () => {
      dbReads += 1;
      return Promise.resolve({
        data: { id: "qr-acc-1", is_active: dbReads > 1 },
        error: null,
      });
    };
    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "get_qr_status") {
        return Promise.resolve({ data: { qr: null, state: "open" }, error: null });
      }
      return new Promise<never>(() => {});
    });
    const onReconnected = vi.fn();

    vi.useFakeTimers();
    try {
      render(
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
            })
          }
        >
          <MemoryRouter>
            <WhatsAppSetup connectedAccounts={[]} onReconnected={onReconnected} />
          </MemoryRouter>
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(QR_RECONNECT_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(dbReads).toBe(2);
      expect(onReconnected).toHaveBeenCalledTimes(1);
      expect(onReconnected).toHaveBeenCalledWith("qr-acc-1");
      expect(toastSpy).not.toHaveBeenCalled();
      expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  function startQrOnboardingFlow(connectionName = "Sales line") {
    fireEvent.click(screen.getByRole("button", { name: "Connect with QR code" }));
    fireEvent.change(screen.getByLabelText("Connection name"), { target: { value: connectionName } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const disclaimerDialog = screen.getByRole("dialog");
    fireEvent.click(within(disclaimerDialog).getByRole("checkbox"));
    fireEvent.click(within(disclaimerDialog).getByRole("button", { name: "Continue to QR scanner" }));
  }

  it("disables delete icons on both lists while QR onboarding create_and_get_qr is pending and unlocks after scanner closes", async () => {
    let resolveCreateQr!: (value: {
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }) => void;
    invoke.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreateQr = resolve;
        }),
    );

    renderSetup();

    const qrRow = screen.getByText("Direct QR Support").closest("[data-testid='reconnectable-account']") as HTMLElement;
    const metaRow = screen.getByText("Meta Support").closest("[data-testid='reconnectable-account']") as HTMLElement;
    const qrDeleteBtn = within(qrRow).getByRole("button", { name: "Delete permanently" });
    const metaDeleteBtn = within(metaRow).getByRole("button", { name: "Delete permanently" });

    startQrOnboardingFlow();

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("whatsapp-evolution-bridge", {
        body: { action: "create_and_get_qr", risk_consent: true, connection_name: "Sales line" },
        signal: expect.any(AbortSignal),
      });
    });

    expect(qrDeleteBtn).toBeDisabled();
    expect(metaDeleteBtn).toBeDisabled();
    fireEvent.click(qrDeleteBtn);
    fireEvent.click(metaDeleteBtn);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    await act(async () => {
      resolveCreateQr({
        data: { success: true, social_account_id: "qr-new-1", qr: "qr-code", state: "connecting" },
        error: null,
      });
      await Promise.resolve();
    });

    const scanner = await screen.findByTestId("qr-scanner");
    expect(scanner).toHaveAttribute("data-account-id", "qr-new-1");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(qrDeleteBtn).toBeEnabled();
    expect(metaDeleteBtn).toBeEnabled();
  });

  it("unlocks delete icons on both lists when QR onboarding create_and_get_qr fails", async () => {
    let resolveCreateQr!: (value: { data: null; error: Error }) => void;
    invoke.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreateQr = resolve;
        }),
    );

    renderSetup();

    const qrRow = screen.getByText("Direct QR Support").closest("[data-testid='reconnectable-account']") as HTMLElement;
    const metaRow = screen.getByText("Meta Support").closest("[data-testid='reconnectable-account']") as HTMLElement;
    const qrDeleteBtn = within(qrRow).getByRole("button", { name: "Delete permanently" });
    const metaDeleteBtn = within(metaRow).getByRole("button", { name: "Delete permanently" });

    startQrOnboardingFlow();

    await waitFor(() => expect(qrDeleteBtn).toBeDisabled());
    expect(metaDeleteBtn).toBeDisabled();

    await act(async () => {
      resolveCreateQr({ data: null, error: new Error("Bridge unavailable") });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "QR connection failed",
          description: "Bridge unavailable",
          variant: "destructive",
        }),
      );
    });
    expect(qrDeleteBtn).toBeEnabled();
    expect(metaDeleteBtn).toBeEnabled();
  });

  it("disables Direct QR Reconnect while QR onboarding create_and_get_qr is pending and re-enables it once settled", async () => {
    let resolveCreateQr!: (value: {
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }) => void;
    invoke.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreateQr = resolve;
        }),
    );

    renderSetup();

    const qrRow = screen.getByText("Direct QR Support").closest("[data-testid='reconnectable-account']") as HTMLElement;
    const qrReconnectBtn = within(qrRow).getByRole("button", { name: "Reconnect" });

    startQrOnboardingFlow();

    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    expect(qrReconnectBtn).toBeDisabled();
    fireEvent.click(qrReconnectBtn);
    expect(invoke).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveCreateQr({
        data: { success: true, social_account_id: "qr-new-1", qr: "qr-code", state: "connecting" },
        error: null,
      });
      await Promise.resolve();
    });

    await screen.findByTestId("qr-scanner");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(qrReconnectBtn).toBeEnabled();
  });

  it("disables Connect with QR code and Connect as a new account while a QR reconnect is pending", async () => {
    let resolveReconnect!: (value: {
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }) => void;
    invoke
      .mockResolvedValueOnce({
        data: { success: true, social_account_id: "qr-acc-1", qr: "initial-qr", state: "connecting" },
        error: null,
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveReconnect = resolve;
          }),
      );

    renderSetup();

    const qrRow = screen.getByText("Direct QR Support").closest("[data-testid='reconnectable-account']") as HTMLElement;
    const qrReconnectBtn = within(qrRow).getByRole("button", { name: "Reconnect" });
    const connectQrBtn = screen.getByRole("button", { name: "Connect with QR code" });

    fireEvent.click(qrReconnectBtn);
    const dialog = await screen.findByRole("dialog");

    // Start a scanner retry so reconnect stays pending both inside the scanner and after closing it.
    fireEvent.click(within(dialog).getByTestId("mock-retry-reconnect"));
    expect(within(dialog).getByTestId("mock-connect-as-new")).toBeDisabled();
    fireEvent.click(within(dialog).getByTestId("mock-connect-as-new"));
    expect(screen.queryByText("Name this connection")).not.toBeInTheDocument();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(connectQrBtn).toBeDisabled();
    fireEvent.click(connectQrBtn);
    expect(screen.queryByText("Name this connection")).not.toBeInTheDocument();

    await act(async () => {
      resolveReconnect({
        data: { success: true, social_account_id: "qr-acc-1", qr: "retried-qr", state: "connecting" },
        error: null,
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(connectQrBtn).toBeEnabled());
  });

  it("aborts the onboarding request when its deadline fires, so the request stops running", async () => {
    // The signal is captured in a holder, so the narrowing of a `let` variable never
    // hides the signal from a strict type check.
    const captured: { signal: AbortSignal | null } = { signal: null };
    invoke.mockImplementation((_fn: string, options?: { signal?: AbortSignal }) => {
      captured.signal = options?.signal ?? null;
      // The request never answers, so only the deadline can end it.
      return new Promise(() => {});
    });

    renderSetup();

    fireEvent.click(screen.getByRole("button", { name: "Connect with QR code" }));
    const nameDialog = await screen.findByRole("dialog", { name: "Name this connection" });
    fireEvent.change(within(nameDialog).getByLabelText("Connection name"), {
      target: { value: "Direct line" },
    });
    fireEvent.click(within(nameDialog).getByRole("button", { name: "Continue" }));
    const disclaimer = await screen.findByRole("dialog", {
      name: "Before you connect with Direct QR",
    });
    fireEvent.click(within(disclaimer).getByRole("checkbox"));

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(within(disclaimer).getByRole("button", { name: "Continue to QR scanner" }));

      await act(async () => {});
      expect(captured.signal).not.toBeNull();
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
  });

  it("keeps the provisioned account for a later resume when the session cannot be confirmed after the request", async () => {
    const reportProvisionedAccount = vi.fn();
    let verification = 0;
    const lock: WhatsAppQrReconnectLock = {
      reconnectingId: null,
      tryAcquire: vi.fn(() => vi.fn()),
      captureLiveSessionGuard: () => ({
        verify: async () => {
          verification += 1;
          // The first read confirms the session, every later one cannot read it.
          return verification === 1
            ? { status: "active" as const, active: true, accessToken: null }
            : { status: "unavailable" as const, active: false, accessToken: null };
        },
        reportProvisionedAccount,
      }),
      onboardingBusy: false,
      tryAcquireOnboarding: vi.fn(() => vi.fn()),
    };

    invoke.mockResolvedValue({ data: { social_account_id: "wa-new-1" }, error: null });

    renderSetup(lock);
    const invalidateQueriesSpy = vi.spyOn(currentQueryClient, "invalidateQueries");

    await startQrOnboarding();

    // The account is kept for a later resume, but nothing is said about it while the
    // session is unconfirmed: it may not be the owner's account at all.
    await waitFor(() => expect(reportProvisionedAccount).toHaveBeenCalledWith("wa-new-1"));
    await waitFor(() => expect(verification).toBeGreaterThanOrEqual(3));
    expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
    expect(invalidateQueriesSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ["social_accounts"] }),
    );
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("confirms a quarantined account and tells the owner once that the QR code still has to be scanned (PRRT_kwDOTBx00c7ANMH-)", async () => {
    const reportProvisionedAccount = vi.fn();
    let verification = 0;
    const lock: WhatsAppQrReconnectLock = {
      reconnectingId: null,
      tryAcquire: vi.fn(() => vi.fn()),
      captureLiveSessionGuard: () => ({
        verify: async () => {
          verification += 1;
          // The first read confirms the session, the second one cannot read it, and the
          // third one confirms it again.
          if (verification === 2) {
            return { status: "unavailable" as const, active: false, accessToken: null };
          }
          return { status: "active" as const, active: true, accessToken: null };
        },
        reportProvisionedAccount,
      }),
      onboardingBusy: false,
      tryAcquireOnboarding: vi.fn(() => vi.fn()),
    };

    invoke.mockResolvedValue({ data: { social_account_id: "wa-new-1" }, error: null });

    renderSetup(lock);
    const invalidateQueriesSpy = vi.spyOn(currentQueryClient, "invalidateQueries");

    await startQrOnboarding();

    // The session is confirmed, so the lists are refreshed and the owner is told that
    // the QR code still has to be scanned: this card keeps nothing for a resume, so
    // there is no scanner to open for the account.
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "QR connection failed",
          description:
            "QR setup was started, not yet connected — scanning the QR code is still required. Automatic resume applies only in memory once this same session is verified.",
        }),
      ),
    );
    expect(invalidateQueriesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ["social_accounts"] }),
    );
    expect(invalidateQueriesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ["messaging_accounts"] }),
    );
    expect(invalidateQueriesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ["whatsapp-reconnectable-qr"] }),
    );
    expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
  });

  it("shows nothing when the session of a quarantined account ended (PRRT_kwDOTBx00c7ANMH-)", async () => {
    const reportProvisionedAccount = vi.fn();
    let verification = 0;
    const lock: WhatsAppQrReconnectLock = {
      reconnectingId: null,
      tryAcquire: vi.fn(() => vi.fn()),
      captureLiveSessionGuard: () => ({
        verify: async () => {
          verification += 1;
          // The first read confirms the session, the second one cannot read it, and the
          // third one finds that the session is over.
          if (verification === 1) {
            return { status: "active" as const, active: true, accessToken: null };
          }
          if (verification === 2) {
            return { status: "unavailable" as const, active: false, accessToken: null };
          }
          return { status: "ended" as const, active: false, accessToken: null };
        },
        reportProvisionedAccount,
      }),
      onboardingBusy: false,
      tryAcquireOnboarding: vi.fn(() => vi.fn()),
    };

    invoke.mockResolvedValue({ data: { social_account_id: "wa-new-1" }, error: null });

    renderSetup(lock);
    const invalidateQueriesSpy = vi.spyOn(currentQueryClient, "invalidateQueries");

    await startQrOnboarding();

    // The session is over, so the quarantine is dropped without a word: whoever is
    // looking at the page may not be the one the account was provisioned for.
    await waitFor(() => expect(reportProvisionedAccount).toHaveBeenCalledWith("wa-new-1"));
    await waitFor(() => expect(verification).toBeGreaterThanOrEqual(3));
    expect(toastSpy).not.toHaveBeenCalled();
    expect(invalidateQueriesSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ["social_accounts"] }),
    );
    expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();
  });

  it("waits for the name dialog to close before it resumes a provisioned account (PRRT_kwDOTBx00c7ANMIA)", async () => {
    let verifications = 0;
    const makeLock = (pendingProvisionedAccountId: string | null): WhatsAppQrReconnectLock => ({
      reconnectingId: null,
      tryAcquire: vi.fn(() => vi.fn()),
      captureLiveSessionGuard: () => ({
        verify: async () => {
          verifications += 1;
          return { status: "active" as const, active: true, accessToken: null };
        },
        reportProvisionedAccount: vi.fn(),
      }),
      onboardingBusy: false,
      tryAcquireOnboarding: vi.fn(() => vi.fn()),
      pendingProvisionedAccountId,
    });

    const view = renderSetup(makeLock(null));

    // The name dialog owns the screen.
    fireEvent.click(screen.getByRole("button", { name: "Connect with QR code" }));
    const nameDialog = await screen.findByRole("dialog", { name: "Name this connection" });

    // A provisioned account is waiting to be scanned while the dialog is open.
    view.rerender(
      <QueryClientProvider client={currentQueryClient}>
        <MemoryRouter>
          <WhatsAppSetup connectedAccounts={[]} qrReconnectLock={makeLock("wa-new-1")} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await act(async () => {});

    // The resume waits for the dialog, so the session is not even read yet.
    expect(verifications).toBe(0);
    expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();

    // The dialog closes, so the resume goes ahead right away.
    fireEvent.click(within(nameDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "wa-new-1"),
    );
  });

  it("waits for the risk disclaimer to close before it resumes a provisioned account (PRRT_kwDOTBx00c7ANMIA)", async () => {
    let verifications = 0;
    const makeLock = (pendingProvisionedAccountId: string | null): WhatsAppQrReconnectLock => ({
      reconnectingId: null,
      tryAcquire: vi.fn(() => vi.fn()),
      captureLiveSessionGuard: () => ({
        verify: async () => {
          verifications += 1;
          return { status: "active" as const, active: true, accessToken: null };
        },
        reportProvisionedAccount: vi.fn(),
      }),
      onboardingBusy: false,
      tryAcquireOnboarding: vi.fn(() => vi.fn()),
      pendingProvisionedAccountId,
    });

    const view = renderSetup(makeLock(null));

    fireEvent.click(screen.getByRole("button", { name: "Connect with QR code" }));
    const nameDialog = await screen.findByRole("dialog", { name: "Name this connection" });
    fireEvent.change(within(nameDialog).getByLabelText("Connection name"), {
      target: { value: "Direct line" },
    });
    fireEvent.click(within(nameDialog).getByRole("button", { name: "Continue" }));
    const disclaimer = await screen.findByRole("dialog", {
      name: "Before you connect with Direct QR",
    });

    // A provisioned account is waiting to be scanned while the disclaimer is open.
    view.rerender(
      <QueryClientProvider client={currentQueryClient}>
        <MemoryRouter>
          <WhatsAppSetup connectedAccounts={[]} qrReconnectLock={makeLock("wa-new-1")} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await act(async () => {});

    // The resume waits for the disclaimer, so the session is not even read yet.
    expect(verifications).toBe(0);
    expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();

    // The disclaimer closes, so the resume goes ahead right away.
    fireEvent.click(within(disclaimer).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "wa-new-1"),
    );
  });

  it("defers opening a resumed scanner when the name dialog opens while verification is in flight, then opens on close (PRRT_kwDOTBx00c7ANMIA)", async () => {
    let resolveVerify!: (value: QrLiveSessionCheck) => void;
    const verifyDeferred = new Promise<QrLiveSessionCheck>((resolve) => {
      resolveVerify = resolve;
    });
    let verifications = 0;
    const makeLock = (pendingProvisionedAccountId: string | null): WhatsAppQrReconnectLock => ({
      reconnectingId: null,
      tryAcquire: vi.fn(() => vi.fn()),
      captureLiveSessionGuard: () => ({
        verify: () => {
          verifications += 1;
          if (verifications === 1) return verifyDeferred;
          return Promise.resolve({ status: "active" as const, active: true, accessToken: null });
        },
        reportProvisionedAccount: vi.fn(),
      }),
      onboardingBusy: false,
      tryAcquireOnboarding: vi.fn(() => vi.fn()),
      pendingProvisionedAccountId,
    });

    renderSetup(makeLock("wa-new-1"));
    await waitFor(() => expect(verifications).toBe(1));

    // Open the name dialog before the in-flight verification resolves.
    fireEvent.click(screen.getByRole("button", { name: "Connect with QR code" }));
    const nameDialog = await screen.findByRole("dialog", { name: "Name this connection" });

    await act(async () => {
      resolveVerify({ status: "active", active: true, accessToken: null });
      await Promise.resolve();
    });

    // Even after verification succeeds, the open dialog keeps the scanner deferred.
    expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument();

    // Closing the dialog immediately re-evaluates and opens the scanner.
    fireEvent.click(within(nameDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "wa-new-1"),
    );
  });

  it("refreshes the account lists when the onboarding request fails, so a row the server already wrote is not missed", async () => {
    const lock: WhatsAppQrReconnectLock = {
      reconnectingId: null,
      tryAcquire: vi.fn(() => vi.fn()),
      captureLiveSessionGuard: () => ({
        verify: async () => ({ status: "active" as const, active: true, accessToken: null }),
        reportProvisionedAccount: vi.fn(),
      }),
      onboardingBusy: false,
      tryAcquireOnboarding: vi.fn(() => vi.fn()),
    };

    // The transport dropped after the server may already have inserted the row.
    invoke.mockResolvedValue({ data: null, error: { message: "Bridge unavailable" } });

    renderSetup(lock);
    const invalidateQueriesSpy = vi.spyOn(currentQueryClient, "invalidateQueries");

    await startQrOnboarding();

    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "QR connection failed", description: "Bridge unavailable" }),
      ),
    );
    expect(invalidateQueriesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ["social_accounts"] }),
    );
    expect(invalidateQueriesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ["messaging_accounts"] }),
    );
    expect(invalidateQueriesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ["whatsapp-reconnectable-qr"] }),
    );
  });

  it("waits for a running reconnect to finish before it resumes a provisioned account", async () => {
    const clearProvisionedAccount = vi.fn();
    const baseLock: WhatsAppQrReconnectLock = {
      reconnectingId: "qr-acc-1",
      tryAcquire: vi.fn(() => vi.fn()),
      captureLiveSessionGuard: () => ({
        verify: async () => ({ status: "active" as const, active: true, accessToken: null }),
        reportProvisionedAccount: vi.fn(),
      }),
      onboardingBusy: false,
      pendingProvisionedAccountId: "wa-new-1",
      clearProvisionedAccount,
    };

    const view = renderSetup(baseLock);

    // The reconnect still owns the scanner, so the resume waits for it.
    await waitFor(() => expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument());

    view.rerender(
      <QueryClientProvider client={currentQueryClient}>
        <MemoryRouter>
          <WhatsAppSetup
            connectedAccounts={[]}
            qrReconnectLock={{ ...baseLock, reconnectingId: null }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "wa-new-1"),
    );
  });

  it("clears the pending provisioned account when the owner connects as new instead", async () => {
    const clearProvisionedAccount = vi.fn();
    const lock: WhatsAppQrReconnectLock = {
      reconnectingId: null,
      tryAcquire: vi.fn(() => vi.fn()),
      captureLiveSessionGuard: () => ({
        verify: async () => ({ status: "active" as const, active: true, accessToken: null }),
        reportProvisionedAccount: vi.fn(),
      }),
      onboardingBusy: false,
      pendingProvisionedAccountId: "wa-new-1",
      clearProvisionedAccount,
    };

    renderSetup(lock);

    await waitFor(() =>
      expect(screen.getByTestId("qr-scanner")).toHaveAttribute("data-account-id", "wa-new-1"),
    );

    fireEvent.click(screen.getByTestId("mock-connect-as-new"));

    expect(clearProvisionedAccount).toHaveBeenCalledWith("wa-new-1");
  });

  it("closes an open scanner when the session it was opened under is invalidated, without discarding the account", async () => {
    const baseLock: WhatsAppQrReconnectLock = {
      reconnectingId: null,
      tryAcquire: vi.fn(() => vi.fn()),
      captureLiveSessionGuard: () => ({
        verify: async () => ({ status: "active" as const, active: true, accessToken: null }),
        reportProvisionedAccount: vi.fn(),
      }),
      onboardingBusy: false,
      sessionEpoch: 0,
    };

    invoke.mockResolvedValue({
      data: { success: true, social_account_id: "qr-acc-1", qr: "qr-code", state: "connecting" },
      error: null,
    });

    const view = renderSetup(baseLock);

    const qrRow = screen
      .getByText("Direct QR Support")
      .closest("[data-testid='reconnectable-account']") as HTMLElement;
    fireEvent.click(within(qrRow).getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(screen.getByTestId("qr-scanner")).toBeInTheDocument());

    // The session was invalidated, so the epoch moved.
    view.rerender(
      <QueryClientProvider client={currentQueryClient}>
        <MemoryRouter>
          <WhatsAppSetup connectedAccounts={[]} qrReconnectLock={{ ...baseLock, sessionEpoch: 1 }} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.queryByTestId("qr-scanner")).not.toBeInTheDocument());
    // The session was invalidated, not the account abandoned, so nothing is discarded.
    expect(discardPendingQr).not.toHaveBeenCalled();
  });
});

