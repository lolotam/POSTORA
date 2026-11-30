import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WhatsAppQrScanner } from "../WhatsAppQrScanner";

vi.mock("@/i18n", () => ({}));

// react-i18next hands out a stable t; a fresh one per render would re-run the poll effect.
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
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: translate }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { functions: { invoke } },
}));

const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ toast: toastSpy }));

const QR_LIFETIME_MS = 45_000;

function refreshCalls(): number {
  return invoke.mock.calls.filter(([, options]) => options?.body?.refresh_qr === true).length;
}

describe("WhatsAppQrScanner expiry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("replaces an unscanned code by itself when it expires", async () => {
    invoke.mockResolvedValue({ data: { qr: "qr-code", state: "connecting" }, error: null });

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS - 1000);
    });
    expect(refreshCalls()).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(refreshCalls()).toBe(1);
  });

  it("tries a failed renewal once, then leaves the retry to the owner", async () => {
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => (
      options.body.refresh_qr
        ? { data: { error: "Evolution unavailable" }, error: null }
        : { data: { qr: "qr-code", state: "connecting" }, error: null }
    ));

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 10_000);
    });
    expect(refreshCalls()).toBe(1);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh QR code" }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(refreshCalls()).toBe(2);
  });

  it("does not refresh the code once the phone has connected", async () => {
    invoke.mockResolvedValue({ data: { qr: null, state: "open" }, error: null });

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 5000);
    });
    expect(refreshCalls()).toBe(0);
  });

  it("keeps the expired code and retries the refresh when the server skipped it", async () => {
    // The server skipped the refresh because another operation holds the number: it
    // answered 200 with the stored QR and no new code. Restarting the countdown over
    // that dead code would leave the owner with a code nobody can scan, so the
    // countdown stays at zero, nothing is shown, and the refresh is retried.
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => (
      options.body.refresh_qr
        ? { data: { qr: "stored-qr", state: "connecting", qr_refresh_skipped: true }, error: null }
        : { data: { qr: "stored-qr", state: "connecting" }, error: null }
    ));

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS - 1000);
    });
    expect(refreshCalls()).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(refreshCalls()).toBe(1);

    // The countdown was not restarted over the dead code.
    expect(screen.getByText("0s remaining")).toBeInTheDocument();
    expect(screen.getByText("QR code expired")).toBeInTheDocument();
    // And nothing was reported to the owner.
    expect(document.querySelector("p.text-destructive")).toBeNull();

    // The refresh is retried a few seconds later.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(refreshCalls()).toBe(2);
  });

  it.each([
    [
      "a 200 carrying the error",
      { data: { error: "account_operation_in_progress" }, error: null },
    ],
    [
      "a 409 carrying the code",
      {
        data: null,
        error: Object.assign(new Error("Edge Function returned a non-2xx status code"), {
          context: new Response(JSON.stringify({ error: "account_operation_in_progress" }), { status: 409 }),
        }),
      },
    ],
  ])(
    "shows the busy message, not the raw code, when 'scan the right phone' is refused with %s",
    async (_label, refusal) => {
      // The bridge answers the refusal with the code as its message. Showing it raw would
      // put "account_operation_in_progress" in front of the owner.
      invoke.mockImplementation(async (_name: string, options: { body: { action?: string } }) =>
        options.body.action === "reconnect_qr"
          ? refusal
          : { data: { qr: null, state: "number_mismatch", expected_last4: "0350" }, error: null },
      );

      render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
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

      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          description: "This number is busy with another action right now. Wait a minute and try again.",
        }),
      );
      expect(toastSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ description: "account_operation_in_progress" }),
      );
    },
  );
});
