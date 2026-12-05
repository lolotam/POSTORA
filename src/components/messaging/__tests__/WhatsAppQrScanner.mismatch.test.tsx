import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRoot } from "react-dom/client";
import { useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { supabase } from "@/integrations/supabase/client";
import { WhatsAppQrScanner } from "../WhatsAppQrScanner";

const translateOverride = vi.hoisted(() => ({
  fn: null as ((key: string, fallback?: string) => string | undefined) | null,
}));

const translate = vi.hoisted(() => (
  key: string,
  fallback?: string | Record<string, unknown>,
  options?: Record<string, unknown>,
) => {
  const overridden = translateOverride.fn && typeof fallback === "string"
    ? translateOverride.fn(key, fallback)
    : undefined;
  const template = overridden ?? (typeof fallback === "string" ? fallback : key);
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
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    functions: { invoke },
  },
}));

describe("WhatsAppQrScanner mismatch handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    translateOverride.fn = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows mismatch card with last4, action buttons, and does not show success card or call onComplete", async () => {
    invoke.mockResolvedValue({
      data: {
        success: true,
        social_account_id: "acc-qr-1",
        qr: null,
        state: "number_mismatch",
        expected_last4: "0350",
      },
      error: null,
    });

    const onComplete = vi.fn();
    const onConnectAsNew = vi.fn();

    render(
      <WhatsAppQrScanner
        socialAccountId="acc-qr-1"
        onComplete={onComplete}
        onConnectAsNew={onConnectAsNew}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
      ).toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: "Scan the right phone" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect as a new account" })).toBeInTheDocument();

    expect(screen.queryByText(/WhatsApp connected/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Your Direct QR session is now active/i)).not.toBeInTheDocument();
    expect(onComplete).not.toHaveBeenCalled();

    // Clicking "Connect as a new account" invokes onConnectAsNew
    fireEvent.click(screen.getByRole("button", { name: "Connect as a new account" }));
    expect(onConnectAsNew).toHaveBeenCalledTimes(1);

    // Clicking "Scan the right phone" invokes reconnect_qr and resets
    fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));
    expect(invoke).toHaveBeenCalledWith("whatsapp-evolution-bridge", {
      body: {
        action: "reconnect_qr",
        social_account_id: "acc-qr-1",
      },
    });
  });

  it("poll returns number_mismatch then open: after waiting > 1.5s, onComplete is never called and no success card appears", async () => {
    vi.useFakeTimers();

    invoke
      .mockResolvedValueOnce({
        data: {
          success: true,
          social_account_id: "acc-qr-1",
          qr: null,
          state: "number_mismatch",
          expected_last4: "0350",
        },
        error: null,
      })
      .mockResolvedValue({
        data: {
          success: true,
          social_account_id: "acc-qr-1",
          qr: null,
          state: "open",
        },
        error: null,
      });

    const onComplete = vi.fn();

    render(
      <WhatsAppQrScanner
        socialAccountId="acc-qr-1"
        onComplete={onComplete}
      />,
    );

    // Let the initial poll resolve
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(
      screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
    ).toBeInTheDocument();

    // Advance 2s to trigger next poll which returns open
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    // Advance > 1.5s (the completion delay)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    expect(onComplete).not.toHaveBeenCalled();
    expect(screen.queryByText(/WhatsApp connected/i)).not.toBeInTheDocument();
  });

  it("clicking 'Scan the right phone' with reconnect_qr mocked to return a QR: mismatch card disappears and QR image is shown", async () => {
    // Polls after the reconnect keep reporting the fresh QR. vi.clearAllMocks keeps mock
    // implementations, so without this default another test's "open" answer leaks in.
    invoke.mockResolvedValue({
      data: { success: true, social_account_id: "acc-qr-1", qr: "fresh-reconnect-qr-code", state: "connecting" },
      error: null,
    });
    invoke
      .mockResolvedValueOnce({
        data: {
          success: true,
          social_account_id: "acc-qr-1",
          qr: null,
          state: "number_mismatch",
          expected_last4: "0350",
        },
        error: null,
      })
      .mockResolvedValueOnce({
        data: {
          success: true,
          social_account_id: "acc-qr-1",
          qr: "fresh-reconnect-qr-code",
          state: "connecting",
        },
        error: null,
      });

    render(
      <WhatsAppQrScanner
        socialAccountId="acc-qr-1"
        onComplete={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));

    await waitFor(() => {
      expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toBeInTheDocument();
    });

    expect(
      screen.queryByText("You scanned a different phone. This connection belongs to the number ending 0350."),
    ).not.toBeInTheDocument();
  });

  it("NEW: 'Connect as a new account' is NOT rendered when onConnectAsNew is not passed", async () => {
    invoke.mockResolvedValue({
      data: {
        success: true,
        social_account_id: "acc-qr-1",
        qr: null,
        state: "number_mismatch",
        expected_last4: "0350",
      },
      error: null,
    });

    render(
      <WhatsAppQrScanner
        socialAccountId="acc-qr-1"
        onComplete={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
      ).toBeInTheDocument();
    });

    expect(screen.queryByRole("button", { name: "Connect as a new account" })).not.toBeInTheDocument();
  });

  it("NEW: a poll answer that started before 'Scan the right phone' and resolves after it with number_mismatch is ignored", async () => {
    vi.useFakeTimers();

    let resolveLatePoll!: (value: unknown) => void;
    const latePollPromise = new Promise((resolve) => {
      resolveLatePoll = resolve;
    });

    let pollCount = 0;
    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "reconnect_qr") {
        return Promise.resolve({
          data: {
            success: true,
            social_account_id: "acc-qr-1",
            qr: "fresh-qr-base64",
            state: "connecting",
          },
          error: null,
        });
      }
      if (options?.body?.action === "get_qr_status") {
        pollCount++;
        if (pollCount === 1) {
          return Promise.resolve({
            data: {
              success: true,
              social_account_id: "acc-qr-1",
              qr: null,
              state: "number_mismatch",
              expected_last4: "0350",
            },
            error: null,
          });
        }
        return latePollPromise;
      }
      return Promise.resolve({ data: {}, error: null });
    });

    render(
      <WhatsAppQrScanner
        socialAccountId="acc-qr-1"
        onComplete={vi.fn()}
      />,
    );

    // Let the initial poll resolve
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(
      screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
    ).toBeInTheDocument();

    // Advance 2s to trigger next poll which returns latePollPromise (in flight)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(pollCount).toBe(2);

    // User clicks "Scan the right phone"
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));
    });

    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toBeInTheDocument();

    // Now late poll resolves with number_mismatch
    await act(async () => {
      resolveLatePoll({
        data: {
          success: true,
          social_account_id: "acc-qr-1",
          qr: null,
          state: "number_mismatch",
          expected_last4: "0350",
        },
        error: null,
      });
    });

    // The scanner must ignore the stale poll and keep displaying the new QR
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toBeInTheDocument();
    expect(
      screen.queryByText("You scanned a different phone. This connection belongs to the number ending 0350."),
    ).not.toBeInTheDocument();
  });

  it("while 'Scan the right phone' (reconnect_qr) is in flight, no status poll is started", async () => {
    vi.useFakeTimers();

    let getQrStatusCallsDuringReconnect = 0;
    let isReconnectInFlight = false;
    let resolveReconnect!: (value: unknown) => void;
    const reconnectPromise = new Promise((resolve) => {
      resolveReconnect = resolve;
    });

    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "reconnect_qr") {
        isReconnectInFlight = true;
        return reconnectPromise.then((val) => {
          isReconnectInFlight = false;
          return val;
        });
      }
      if (action === "get_qr_status") {
        if (isReconnectInFlight) {
          getQrStatusCallsDuringReconnect++;
        }
        return Promise.resolve({
          data: {
            success: true,
            social_account_id: "acc-qr-1",
            qr: null,
            state: "number_mismatch",
            expected_last4: "0350",
          },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    render(
      <WhatsAppQrScanner
        socialAccountId="acc-qr-1"
        onComplete={vi.fn()}
      />,
    );

    // Let the initial poll resolve
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(
      screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
    ).toBeInTheDocument();

    // User clicks "Scan the right phone"
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));
    });

    expect(isReconnectInFlight).toBe(true);

    // Advance time > 2s while reconnect is still in flight (2500ms)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });

    // No status poll should have started during the window while reconnect is in flight
    expect(getQrStatusCallsDuringReconnect).toBe(0);

    // Reconnect finishes
    await act(async () => {
      resolveReconnect({
        data: {
          success: true,
          social_account_id: "acc-qr-1",
          qr: "fresh-reconnect-qr-code",
          state: "connecting",
        },
        error: null,
      });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toBeInTheDocument();
  });

  it("a get_qr_status answer issued BEFORE reconnect finished and resolves AFTER it with number_mismatch is ignored (fresh QR stays, onComplete fires on later open)", async () => {
    vi.useFakeTimers();

    let resolveInFlightPoll!: (value: unknown) => void;
    const inFlightPollPromise = new Promise((resolve) => {
      resolveInFlightPoll = resolve;
    });

    let resolveReconnect!: (value: unknown) => void;
    const reconnectPromise = new Promise((resolve) => {
      resolveReconnect = resolve;
    });

    let pollCount = 0;
    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      const action = options?.body?.action;
      if (action === "reconnect_qr") {
        return reconnectPromise;
      }
      if (action === "get_qr_status") {
        pollCount++;
        if (pollCount === 1) {
          return Promise.resolve({
            data: {
              success: true,
              social_account_id: "acc-qr-1",
              qr: null,
              state: "number_mismatch",
              expected_last4: "0350",
            },
            error: null,
          });
        }
        if (pollCount === 2) {
          return inFlightPollPromise;
        }
        return Promise.resolve({
          data: {
            success: true,
            social_account_id: "acc-qr-1",
            qr: null,
            state: "open",
          },
          error: null,
        });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    const onComplete = vi.fn();

    render(
      <WhatsAppQrScanner
        socialAccountId="acc-qr-1"
        onComplete={onComplete}
      />,
    );

    // Let the initial poll resolve
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(
      screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
    ).toBeInTheDocument();

    // User clicks "Scan the right phone"
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));
    });

    // Advance 2s to issue poll #2 before reconnect finishes
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(pollCount).toBe(2);

    // Reconnect finishes
    await act(async () => {
      resolveReconnect({
        data: {
          success: true,
          social_account_id: "acc-qr-1",
          qr: "fresh-reconnect-qr-code",
          state: "connecting",
        },
        error: null,
      });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toBeInTheDocument();

    // In-flight poll issued before reconnect finished resolves with number_mismatch
    await act(async () => {
      resolveInFlightPoll({
        data: {
          success: true,
          social_account_id: "acc-qr-1",
          qr: null,
          state: "number_mismatch",
          expected_last4: "0350",
        },
        error: null,
      });
      await vi.advanceTimersByTimeAsync(0);
    });

    // Fresh QR must stay, mismatch message must not be shown
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toBeInTheDocument();
    expect(
      screen.queryByText("You scanned a different phone. This connection belongs to the number ending 0350."),
    ).not.toBeInTheDocument();

    // Subsequent poll returns open
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    // Advance 1.5s for onComplete
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("routes mismatch retry through onReconnectQr when provided so the parent lock governs the request", async () => {
    let resolveLockedRetry!: (value: {
      data: { qr: string; state: string };
      error: null;
    }) => void;
    const lockedRetryPromise = new Promise<{
      data: { qr: string; state: string };
      error: null;
    }>((resolve) => {
      resolveLockedRetry = resolve;
    });
    const onReconnectQr = vi.fn().mockReturnValue(lockedRetryPromise);

    invoke.mockResolvedValue({
      data: {
        success: true,
        social_account_id: "acc-qr-1",
        qr: null,
        state: "number_mismatch",
        expected_last4: "0350",
      },
      error: null,
    });

    render(
      <WhatsAppQrScanner
        socialAccountId="acc-qr-1"
        onComplete={vi.fn()}
        onReconnectQr={onReconnectQr}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
      ).toBeInTheDocument();
    });

    const retryBtn = screen.getByRole("button", { name: "Scan the right phone" });
    fireEvent.click(retryBtn);

    expect(onReconnectQr).toHaveBeenCalledTimes(1);
    expect(retryBtn).toBeDisabled();
    expect(
      invoke.mock.calls.filter(([, options]) => options?.body?.action === "reconnect_qr"),
    ).toHaveLength(0);

    await act(async () => {
      resolveLockedRetry({
        data: { qr: "locked-retry-qr", state: "connecting" },
        error: null,
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
        "src",
        "data:image/png;base64,locked-retry-qr",
      );
    });
  });

  it("reuses pre-decoded refusalCode from onReconnectQr without reading the response body a second time", async () => {
    const refusalResponse = new Response(JSON.stringify({ error: "account_operation_in_progress" }), {
      status: 409,
    });
    const cloneSpy = vi.spyOn(refusalResponse, "clone");
    const onReconnectQr = vi.fn().mockResolvedValue({
      data: null,
      error: Object.assign(new Error("Edge Function returned a non-2xx status code"), {
        context: refusalResponse,
      }),
      refusalCode: "account_operation_in_progress",
    });

    invoke.mockResolvedValue({
      data: {
        success: true,
        social_account_id: "acc-qr-1",
        qr: null,
        state: "number_mismatch",
        expected_last4: "0350",
      },
      error: null,
    });

    render(
      <WhatsAppQrScanner
        socialAccountId="acc-qr-1"
        onComplete={vi.fn()}
        onReconnectQr={onReconnectQr}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));

    await waitFor(() => {
      expect(
        screen.getByText("This number is busy with another action right now. Wait a minute and try again."),
      ).toBeInTheDocument();
    });
    expect(cloneSpy).not.toHaveBeenCalled();
  });

  it("displays the translated fallback message instead of raw English text when a mismatch retry times out", async () => {
    translateOverride.fn = (key: string) =>
      key === "qr.refreshFailedFallback" ? "مقدرناش نحدّث كود QR" : undefined;

    const onReconnectQr = vi.fn().mockResolvedValue({
      data: null,
      error: new Error("QR reconnect request timed out"),
      refusalCode: null,
      timedOut: true,
    });

    invoke.mockResolvedValue({
      data: {
        success: true,
        social_account_id: "acc-qr-1",
        qr: null,
        state: "number_mismatch",
        expected_last4: "0350",
      },
      error: null,
    });

    render(
      <WhatsAppQrScanner
        socialAccountId="acc-qr-1"
        onComplete={vi.fn()}
        onReconnectQr={onReconnectQr}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));

    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "QR refresh failed",
          description: "مقدرناش نحدّث كود QR",
          variant: "destructive",
        }),
      );
    });
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({
        description: "QR reconnect request timed out",
      }),
    );
  });

  it("drops a mismatch-retry result and shows no toast or QR update when onReconnectQr returns null for a stale session", async () => {
    let resolveRetry!: (value: null) => void;
    const retryPromise = new Promise<null>((resolve) => {
      resolveRetry = resolve;
    });
    const onReconnectQr = vi.fn().mockReturnValue(retryPromise);

    invoke.mockResolvedValue({
      data: {
        success: true,
        social_account_id: "acc-qr-1",
        qr: null,
        state: "number_mismatch",
        expected_last4: "0350",
      },
      error: null,
    });

    render(
      <WhatsAppQrScanner
        socialAccountId="acc-qr-1"
        onComplete={vi.fn()}
        onReconnectQr={onReconnectQr}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));
    expect(onReconnectQr).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveRetry(null);
      await Promise.resolve();
    });

    expect(screen.queryByRole("img", { name: "WhatsApp connection QR code" })).not.toBeInTheDocument();
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("disables Connect as a new account while a mismatch reconnect retry is pending or connectAsNewLocked is true", async () => {
    let resolveRetry!: (value: { data: { qr: string; state: string }; error: null }) => void;
    const onReconnectQr = vi.fn(
      () =>
        new Promise<{ data: { qr: string; state: string }; error: null }>((resolve) => {
          resolveRetry = resolve;
        }),
    );
    const onConnectAsNew = vi.fn();

    invoke.mockResolvedValue({
      data: {
        success: true,
        social_account_id: "acc-qr-1",
        qr: null,
        state: "number_mismatch",
        expected_last4: "0350",
      },
      error: null,
    });

    const { rerender } = render(
      <WhatsAppQrScanner
        socialAccountId="acc-qr-1"
        onComplete={vi.fn()}
        onConnectAsNew={onConnectAsNew}
        onReconnectQr={onReconnectQr}
      />,
    );

    const connectAsNewBtn = await screen.findByRole("button", { name: "Connect as a new account" });
    expect(connectAsNewBtn).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));
    expect(connectAsNewBtn).toBeDisabled();
    fireEvent.click(connectAsNewBtn);
    expect(onConnectAsNew).not.toHaveBeenCalled();

    await act(async () => {
      resolveRetry({ data: { qr: "new-qr", state: "connecting" }, error: null });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toBeInTheDocument();
    });

    // When another QR flow holds the lock via connectAsNewLocked, the button stays disabled.
    invoke.mockResolvedValue({
      data: {
        success: true,
        social_account_id: "acc-qr-1",
        qr: null,
        state: "number_mismatch",
        expected_last4: "0350",
      },
      error: null,
    });
    rerender(
      <WhatsAppQrScanner
        socialAccountId="acc-qr-2"
        onComplete={vi.fn()}
        onConnectAsNew={onConnectAsNew}
        connectAsNewLocked
        onReconnectQr={onReconnectQr}
      />,
    );

    const lockedBtn = await screen.findByRole("button", { name: "Connect as a new account" });
    expect(lockedBtn).toBeDisabled();
  });

  it("keeps the new account's QR when a reconnect for the previous account resolves late (issue #664)", async () => {
    vi.useFakeTimers();

    let resolveAcc1Reconnect!: (value: unknown) => void;
    const acc1Reconnect = new Promise((resolve) => {
      resolveAcc1Reconnect = resolve;
    });
    const onReconnectQr = vi.fn().mockReturnValue(acc1Reconnect);

    invoke.mockImplementation(async (_fn: string, options: { body: { social_account_id?: string } }) => (
      options.body.social_account_id === "acc-1"
        ? { data: { qr: null, state: "number_mismatch", expected_last4: "0350" }, error: null }
        : { data: { qr: "acc2-qr", state: "connecting" }, error: null }
    ));

    const { rerender } = render(
      <WhatsAppQrScanner
        socialAccountId="acc-1"
        onComplete={vi.fn()}
        onReconnectQr={onReconnectQr}
      />,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // Start a rescan for the first account and leave it in flight.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));
    });
    expect(onReconnectQr).toHaveBeenCalledTimes(1);

    // The owner switches to another account while the rescan is in flight.
    rerender(
      <WhatsAppQrScanner
        socialAccountId="acc-2"
        onComplete={vi.fn()}
        onReconnectQr={onReconnectQr}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,acc2-qr",
    );

    // The stale reconnect for the first account answers with its own QR.
    await act(async () => {
      resolveAcc1Reconnect({ data: { qr: "old-qr", state: "connecting" }, error: null });
      await vi.advanceTimersByTimeAsync(0);
    });

    // The old account's QR must not land on the account now on screen.
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,acc2-qr",
    );
  });

  it("does not show a stale reconnect refusal on the new account (issue #664)", async () => {
    vi.useFakeTimers();

    let resolveAcc1Reconnect!: (value: unknown) => void;
    const acc1Reconnect = new Promise((resolve) => {
      resolveAcc1Reconnect = resolve;
    });
    const onReconnectQr = vi.fn().mockReturnValue(acc1Reconnect);

    invoke.mockImplementation(async (_fn: string, options: { body: { social_account_id?: string } }) => (
      options.body.social_account_id === "acc-1"
        ? { data: { qr: null, state: "number_mismatch", expected_last4: "0350" }, error: null }
        : { data: { qr: "acc2-qr", state: "connecting" }, error: null }
    ));

    const { rerender } = render(
      <WhatsAppQrScanner
        socialAccountId="acc-1"
        onComplete={vi.fn()}
        onReconnectQr={onReconnectQr}
      />,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));
    });
    expect(onReconnectQr).toHaveBeenCalledTimes(1);

    rerender(
      <WhatsAppQrScanner
        socialAccountId="acc-2"
        onComplete={vi.fn()}
        onReconnectQr={onReconnectQr}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // The refused rescan of the first account lands after the switch.
    await act(async () => {
      resolveAcc1Reconnect({
        data: null,
        error: { message: "Edge Function returned a non-2xx status code" },
        refusalCode: "account_operation_in_progress",
      });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(toastSpy).not.toHaveBeenCalled();
    expect(
      screen.queryByText("This number is busy with another action right now. Wait a minute and try again."),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,acc2-qr",
    );
  });

  it("keeps the new account's reconnect lock when the previous account's reconnect lands late (issue #664)", async () => {
    vi.useFakeTimers();

    let resolveAcc1Reconnect!: (value: unknown) => void;
    const acc1Reconnect = new Promise((resolve) => {
      resolveAcc1Reconnect = resolve;
    });
    let resolveAcc2Reconnect!: (value: unknown) => void;
    const acc2Reconnect = new Promise((resolve) => {
      resolveAcc2Reconnect = resolve;
    });
    const onReconnectQr = vi
      .fn()
      .mockReturnValueOnce(acc1Reconnect)
      .mockReturnValueOnce(acc2Reconnect);

    // Both accounts stay in the mismatch state, so the rescan button is on screen
    // before and after the switch.
    invoke.mockImplementation(async () => (
      { data: { qr: null, state: "number_mismatch", expected_last4: "0350" }, error: null }
    ));

    const { rerender } = render(
      <WhatsAppQrScanner
        socialAccountId="acc-1"
        onComplete={vi.fn()}
        onReconnectQr={onReconnectQr}
      />,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));
    });
    expect(onReconnectQr).toHaveBeenCalledTimes(1);

    rerender(
      <WhatsAppQrScanner
        socialAccountId="acc-2"
        onComplete={vi.fn()}
        onReconnectQr={onReconnectQr}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // The new account starts unblocked: the previous account's lock is gone.
    const rescanButton = screen.getByRole("button", { name: "Scan the right phone" });
    expect(rescanButton).toBeEnabled();

    await act(async () => {
      fireEvent.click(rescanButton);
    });
    expect(onReconnectQr).toHaveBeenCalledTimes(2);
    expect(rescanButton).toBeDisabled();

    // The previous account's reconnect lands and must not release the new lock.
    await act(async () => {
      resolveAcc1Reconnect({ data: { qr: "old-qr", state: "connecting" }, error: null });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(rescanButton).toBeDisabled();

    await act(async () => {
      resolveAcc2Reconnect({ data: { qr: "acc2-fresh-qr", state: "connecting" }, error: null });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,acc2-fresh-qr",
    );
  });

  it("keeps polling after a reconnect that follows a terminal preflight poll (issue #680)", async () => {
    // The preflight poll of the rescan reports the session as gone, which stops both
    // intervals. The reconnect then answers with a fresh code: the scanner must show
    // it AND poll for the pairing again, or the code on screen never connects.
    vi.useFakeTimers();

    let resolveReconnect!: (value: unknown) => void;
    const reconnectPromise = new Promise((resolve) => {
      resolveReconnect = resolve;
    });
    const onReconnectQr = vi.fn().mockReturnValue(reconnectPromise);

    let pollCount = 0;
    invoke.mockImplementation((_fn: string, options?: { body?: { action?: string } }) => {
      if (options?.body?.action === "reconnect_qr") return reconnectPromise;
      pollCount += 1;
      if (pollCount === 1) {
        return Promise.resolve({
          data: { qr: null, state: "number_mismatch", expected_last4: "0350" },
          error: null,
        });
      }
      if (pollCount === 2) {
        // The preflight poll of the rescan: the session is gone.
        return Promise.resolve({ data: { qr: null, state: "instance_not_found" }, error: null });
      }
      return Promise.resolve({ data: { qr: null, state: "open" }, error: null });
    });

    render(
      <WhatsAppQrScanner
        socialAccountId="acc-qr-1"
        onComplete={vi.fn()}
        onReconnectQr={onReconnectQr}
      />,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(
      screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
    ).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(onReconnectQr).toHaveBeenCalledTimes(1);
    expect(pollCount).toBe(2);

    // The reconnect answers with a fresh code.
    await act(async () => {
      resolveReconnect({ data: { qr: "resumed-qr", state: "connecting" }, error: null });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,resumed-qr",
    );

    // The polling interval is alive again: the next poll reads the pairing.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(pollCount).toBe(3);
    expect(screen.getByText("WhatsApp connected")).toBeInTheDocument();
  });

  it("drops the pending completion when the scanner is unmounted (issue #680)", async () => {
    // The "open" answer arms a completion 1.5s later. The dialog is closed before it
    // fires: the teardown has to drop the completion in the same commit that removes
    // the scanner, not in the deferred passive cleanup.
    vi.useFakeTimers();

    invoke.mockResolvedValue({ data: { qr: null, state: "open" }, error: null });
    const onComplete = vi.fn();

    // The sibling is mounted after the scanner, so React runs the scanner's own
    // teardown first: the completion it armed is already dropped when the sibling's
    // teardown advances the timers.
    function TimerTrigger() {
      useLayoutEffect(
        () => () => {
          vi.advanceTimersByTime(1500);
        },
        [],
      );
      return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <>
          <WhatsAppQrScanner socialAccountId="acc-qr-1" onComplete={onComplete} />
          <TimerTrigger />
        </>,
      );
    });

    // The open answer arms the completion.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText("WhatsApp connected")).toBeInTheDocument();

    // The dialog is closed.
    await act(async () => {
      root.render(null);
    });

    // The completion must not report a connection for a closed dialog.
    expect(onComplete).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(onComplete).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("shows no toast when a reconnect fails in the window right after the scanner was unmounted (issue #664)", async () => {
    let rejectRetry!: (reason: unknown) => void;
    const retryPromise = new Promise((_resolve, reject) => {
      rejectRetry = reject;
    });
    const onReconnectQr = vi.fn().mockReturnValue(retryPromise);
    let resolveRemoved!: () => void;
    const removed = new Promise<void>((resolve) => {
      resolveRemoved = resolve;
    });

    invoke.mockResolvedValue({
      data: {
        success: true,
        social_account_id: "acc-qr-1",
        qr: null,
        state: "number_mismatch",
        expected_last4: "0350",
      },
      error: null,
    });

    // The harness removes the scanner in the same commit that fails the rescan. The
    // failure is raised from a layout teardown, so it lands in the window between
    // the commit that removed the scanner and the deferred passive teardown.
    function Harness() {
      useLayoutEffect(
        () => () => {
          rejectRetry(new Error("bridge is gone"));
          resolveRemoved();
        },
        [],
      );
      return (
        <WhatsAppQrScanner
          socialAccountId="acc-qr-1"
          onComplete={vi.fn()}
          onReconnectQr={onReconnectQr}
        />
      );
    }

    // The root is created here so the removal is not wrapped in act(): the teardown
    // of the scanner must take effect in the commit that removes it.
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<Harness />);
    });

    expect(
      screen.getByText("You scanned a different phone. This connection belongs to the number ending 0350."),
    ).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));
    });
    expect(onReconnectQr).toHaveBeenCalledTimes(1);

    // The dialog is closed while the rescan is still in flight.
    root.render(null);
    await removed;

    // The scanner is gone, so the failure belongs to a closed dialog.
    expect(toastSpy).not.toHaveBeenCalled();
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

