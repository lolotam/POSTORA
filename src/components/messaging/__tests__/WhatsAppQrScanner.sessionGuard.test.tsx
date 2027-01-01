import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { supabase } from "@/integrations/supabase/client";
import { WhatsAppQrScanner } from "../WhatsAppQrScanner";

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
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ toast: toastSpy }));

const invoke = vi.hoisted(() => vi.fn());

/** The auth events the client hands over. The scanner watches them itself. */
type AuthEventSession = { user?: { id?: string | null } | null; session_id?: string } | null;
const authStateListeners = vi.hoisted(
  () => new Set<(event: string, session: AuthEventSession) => void>(),
);

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    functions: { invoke },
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
          data: { session: { user: { id: "user-1" }, session_id: "session-1" } },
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

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mismatchAnswer = {
  data: {
    success: true,
    social_account_id: "acc-qr-1",
    qr: null,
    state: "number_mismatch",
    expected_last4: "0350",
  },
  error: null,
};

describe("WhatsAppQrScanner session guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authStateListeners.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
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
      session: { user: { id: "user-2" }, session_id: "session-2" },
    },
    {
      scenario: "the same owner signed in again with a new session",
      event: "SIGNED_IN",
      session: { user: { id: "user-1" }, session_id: "session-2" },
    },
  ])("drops a stale reconnect QR answer that lands after $scenario", async ({ event, session }) => {
    const reconnectDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();

    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "reconnect_qr") return reconnectDeferred.promise;
      return Promise.resolve(mismatchAnswer);
    });

    render(<WhatsAppQrScanner socialAccountId="acc-qr-1" onComplete={vi.fn()} />);

    await waitFor(() => {
      expect(
        screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("whatsapp-evolution-bridge", {
        body: { action: "reconnect_qr", social_account_id: "acc-qr-1" },
      });
    });

    // The session that started the rescan ends while it is still running.
    await act(async () => {
      emitAuthStateChange(event, session);
    });

    await act(async () => {
      reconnectDeferred.resolve({
        data: { success: true, social_account_id: "acc-qr-1", qr: "stale-qr", state: "connecting" },
        error: null,
      });
      await reconnectDeferred.promise;
    });

    // The answer belongs to a session nobody is in any more, so no code is shown.
    expect(screen.queryByRole("img", { name: "WhatsApp connection QR code" })).not.toBeInTheDocument();
    expect(toastSpy).not.toHaveBeenCalled();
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
      session: { user: { id: "user-2" }, session_id: "session-2" },
    },
    {
      scenario: "the same owner signed in again with a new session",
      event: "SIGNED_IN",
      session: { user: { id: "user-1" }, session_id: "session-2" },
    },
  ])("drops a stale reconnect error toast that lands after $scenario", async ({ event, session }) => {
    const reconnectDeferred = makeDeferred<{
      data: null;
      error: { message: string };
    }>();

    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "reconnect_qr") return reconnectDeferred.promise;
      return Promise.resolve(mismatchAnswer);
    });

    render(<WhatsAppQrScanner socialAccountId="acc-qr-1" onComplete={vi.fn()} />);

    await waitFor(() => {
      expect(
        screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("whatsapp-evolution-bridge", {
        body: { action: "reconnect_qr", social_account_id: "acc-qr-1" },
      });
    });

    await act(async () => {
      emitAuthStateChange(event, session);
    });

    await act(async () => {
      reconnectDeferred.resolve({
        data: null,
        error: { message: "Bridge timeout" },
      });
      await reconnectDeferred.promise;
    });

    expect(toastSpy).not.toHaveBeenCalled();
    expect(screen.queryByText("Bridge timeout")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Scan the right phone" })).toBeEnabled();
  });

  it("releases the rescan lock on sign-out while mounted so a retry after re-signin works", async () => {
    const staleDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();
    let reconnectCount = 0;

    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "reconnect_qr") {
        reconnectCount += 1;
        return reconnectCount === 1
          ? staleDeferred.promise
          : Promise.resolve({
              data: { success: true, social_account_id: "acc-qr-1", qr: "resignin-qr", state: "connecting" },
              error: null,
            });
      }
      return Promise.resolve(mismatchAnswer);
    });

    render(<WhatsAppQrScanner socialAccountId="acc-qr-1" onComplete={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Scan the right phone" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));
    expect(screen.getByRole("button", { name: "Scan the right phone" })).toBeDisabled();

    await act(async () => {
      emitAuthStateChange("SIGNED_OUT", null);
    });

    await act(async () => {
      staleDeferred.resolve({
        data: { success: true, social_account_id: "acc-qr-1", qr: "stale-qr", state: "connecting" },
        error: null,
      });
      await staleDeferred.promise;
    });

    expect(screen.queryByRole("img", { name: "WhatsApp connection QR code" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Scan the right phone" })).toBeEnabled();

    await act(async () => {
      emitAuthStateChange("SIGNED_IN", { user: { id: "user-1" }, session_id: "session-2" });
    });

    fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));

    await waitFor(() => {
      expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
        "src",
        "data:image/png;base64,resignin-qr",
      );
    });
    expect(toastSpy).not.toHaveBeenCalled();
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
      session: { user: { id: "user-2" }, session_id: "session-2" },
    },
    {
      scenario: "the same owner signed in again with a new session",
      event: "SIGNED_IN",
      session: { user: { id: "user-1" }, session_id: "session-2" },
    },
  ])("drops a locked onReconnectQr refusal when $scenario mid-refusal-decode", async ({ event, session }) => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const refusalStream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });
    const onReconnectQr = vi.fn().mockResolvedValue({
      data: null,
      error: {
        message: "Edge Function returned a non-2xx status code",
        context: new Response(refusalStream, { status: 409 }),
      },
    });

    invoke.mockResolvedValue(mismatchAnswer);

    render(
      <WhatsAppQrScanner
        socialAccountId="acc-qr-1"
        onComplete={vi.fn()}
        onReconnectQr={onReconnectQr}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Scan the right phone" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));
    await waitFor(() => expect(onReconnectQr).toHaveBeenCalledTimes(1));

    // Auth transitions while readBridgeRefusalCode is awaiting the response body stream.
    await act(async () => {
      emitAuthStateChange(event, session);
    });

    await act(async () => {
      streamController.enqueue(new TextEncoder().encode(JSON.stringify({ error: "account_operation_in_progress" })));
      streamController.close();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Scan the right phone" })).toBeEnabled();
    });
    expect(toastSpy).not.toHaveBeenCalled();
    expect(
      screen.queryByText("This number is busy with another action right now. Wait a minute and try again."),
    ).not.toBeInTheDocument();
  });

  it("keeps the reconnect working when a token refresh preserves the same owner and session", async () => {
    const reconnectDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();

    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "reconnect_qr") return reconnectDeferred.promise;
      return Promise.resolve(mismatchAnswer);
    });

    render(<WhatsAppQrScanner socialAccountId="acc-qr-1" onComplete={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Scan the right phone" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("whatsapp-evolution-bridge", {
        body: { action: "reconnect_qr", social_account_id: "acc-qr-1" },
      });
    });

    await act(async () => {
      emitAuthStateChange("TOKEN_REFRESHED", { user: { id: "user-1" }, session_id: "session-1" });
    });

    await act(async () => {
      reconnectDeferred.resolve({
        data: { success: true, social_account_id: "acc-qr-1", qr: "refreshed-qr", state: "connecting" },
        error: null,
      });
      await reconnectDeferred.promise;
    });

    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,refreshed-qr",
    );
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("shows the fresh code when the session survives the reconnect", async () => {
    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "reconnect_qr") {
        return Promise.resolve({
          data: { success: true, social_account_id: "acc-qr-1", qr: "fresh-qr", state: "connecting" },
          error: null,
        });
      }
      return Promise.resolve(mismatchAnswer);
    });

    render(<WhatsAppQrScanner socialAccountId="acc-qr-1" onComplete={vi.fn()} />);

    await waitFor(() => {
      expect(
        screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));

    await waitFor(() => {
      expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
        "src",
        "data:image/png;base64,fresh-qr",
      );
    });
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("drops a reconnect QR answer that lands after a same-owner sign-in during mount hydration", async () => {
    // The read of the live session of the mount is still in flight, so the scanner
    // does not know yet which session its answers belong to.
    const sessionDeferred = makeDeferred<{
      data: { session: { user: { id: string }; session_id: string } | null };
      error: null;
    }>();
    const getSessionMock = supabase.auth.getSession as unknown as ReturnType<typeof vi.fn>;
    getSessionMock.mockImplementationOnce(() => sessionDeferred.promise);

    const reconnectDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();

    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "reconnect_qr") return reconnectDeferred.promise;
      return Promise.resolve(mismatchAnswer);
    });

    render(<WhatsAppQrScanner socialAccountId="acc-qr-1" onComplete={vi.fn()} />);

    await waitFor(() => {
      expect(
        screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
      ).toBeInTheDocument();
    });

    // The rescan starts before the mount read lands.
    fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("whatsapp-evolution-bridge", {
        body: { action: "reconnect_qr", social_account_id: "acc-qr-1" },
      });
    });

    // The same owner signs in again with a new session while the mount read is still
    // pending, so the observation cannot be compared with the session it replaces.
    await act(async () => {
      emitAuthStateChange("SIGNED_IN", { user: { id: "user-1" }, session_id: "session-2" });
    });

    await act(async () => {
      reconnectDeferred.resolve({
        data: { success: true, social_account_id: "acc-qr-1", qr: "stale-qr", state: "connecting" },
        error: null,
      });
      await reconnectDeferred.promise;
    });

    // The mount read lands after the sign-in and changes nothing.
    await act(async () => {
      sessionDeferred.resolve({
        data: { session: { user: { id: "user-1" }, session_id: "session-1" } },
        error: null,
      });
      await sessionDeferred.promise;
    });

    expect(screen.queryByRole("img", { name: "WhatsApp connection QR code" })).not.toBeInTheDocument();
    expect(toastSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Scan the right phone" })).toBeEnabled();
  });

  it("cancels the initial QR wait when the same owner signs in with a new session", async () => {
    vi.useFakeTimers();
    invoke.mockResolvedValue({ data: { qr: null, state: "connecting" }, error: null });
    const onReconnectQr = vi.fn();
    render(<WhatsAppQrScanner socialAccountId="acc-qr-1" onComplete={vi.fn()} onReconnectQr={onReconnectQr} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(invoke).toHaveBeenCalledWith("whatsapp-evolution-bridge", {
      body: { action: "get_qr_status", social_account_id: "acc-qr-1", refresh_qr: false },
    });

    await act(async () => {
      emitAuthStateChange("SIGNED_IN", { user: { id: "user-1" }, session_id: "session-2" });
    });
    const callsAtSessionChange = invoke.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(invoke).toHaveBeenCalledTimes(callsAtSessionChange);
    expect(onReconnectQr).not.toHaveBeenCalled();
  });

  it("drops an in-flight status poll that lands after the owner signed out", async () => {
    vi.useFakeTimers();

    const pollDeferred = makeDeferred<{
      data: { success: boolean; social_account_id: string; qr: string; state: string };
      error: null;
    }>();
    invoke.mockImplementation(() => pollDeferred.promise);

    render(<WhatsAppQrScanner socialAccountId="acc-qr-1" onComplete={vi.fn()} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(invoke).toHaveBeenCalledTimes(1);

    // The session the poll belongs to ends while the poll is still running.
    await act(async () => {
      emitAuthStateChange("SIGNED_OUT", null);
    });

    await act(async () => {
      pollDeferred.resolve({
        data: { success: true, social_account_id: "acc-qr-1", qr: "late-qr", state: "connecting" },
        error: null,
      });
      await pollDeferred.promise;
    });

    // The answer belongs to a session nobody is in any more, so no code is shown.
    expect(screen.queryByRole("img", { name: "WhatsApp connection QR code" })).not.toBeInTheDocument();

    // The polling of that session is over, so no further poll is sent for it.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
