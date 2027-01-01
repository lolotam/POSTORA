import { Suspense } from "react";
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
let freshTranslatePerRender = false;
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: freshTranslatePerRender
      ? (...args: Parameters<typeof translate>) => translate(...args)
      : translate,
  }),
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
    freshTranslatePerRender = false;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["connecting", "close"])("renews the initial QR early and backs off on empty answers in %s", async (state) => {
    let pollState: string | null = state;
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => ({
      data: { qr: null, state: options.body.refresh_qr ? state : pollState },
      error: null,
    }));
    const onReconnectQr = vi.fn();
    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} onReconnectQr={onReconnectQr} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6999);
    });
    expect(refreshCalls()).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(refreshCalls()).toBe(1);
    expect(onReconnectQr).not.toHaveBeenCalled();
    expect(screen.queryByText("45s remaining")).not.toBeInTheDocument();
    expect(screen.queryByText(/then scan this code/i)).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2999);
    });
    expect(refreshCalls()).toBe(1);

    let expectedCalls = 1;
    for (const delay of [1, 6000, 12_000, 24_000]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay);
      });
      expect(refreshCalls()).toBe(++expectedCalls);
    }

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(refreshCalls()).toBe(5);
    expect(screen.getByRole("button", { name: "Refresh QR code" })).toBeEnabled();

    pollState = null;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    pollState = "connecting";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
    });
    expect(refreshCalls()).toBe(5);
  });

  it("keeps the expiry-first reconnect renewal capped when a later poll reports connecting", async () => {
    let pollState: "connecting" | null = null;
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => ({
      data: { qr: null, state: options.body.refresh_qr ? null : pollState },
      error: null,
    }));
    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} onReconnectQr={vi.fn()} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS);
    });
    for (const delay of [3000, 6000, 12_000, 24_000]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay);
      });
    }
    expect(refreshCalls()).toBe(5);

    pollState = "connecting";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
    });
    expect(refreshCalls()).toBe(5);
    expect(screen.getByRole("button", { name: "Refresh QR code" })).toBeEnabled();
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

  it("shows a fresh code the bridge issued even when it says the refresh was skipped", async () => {
    // connect() issued a code and only the save lost the claim, so the answer carries a
    // code the scanner did not have. It works, so it is shown, the clock starts again
    // and nothing is retried.
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => (
      options.body.refresh_qr
        ? { data: { qr: "fresh-qr", state: "connecting", qr_refresh_skipped: true }, error: null }
        : { data: { qr: "stored-qr", state: "connecting" }, error: null }
    ));

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 1500);
    });
    expect(refreshCalls()).toBe(1);

    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,fresh-qr",
    );
    expect(screen.getByText("45s remaining")).toBeInTheDocument();

    // No retry is scheduled for a code that works. The clock runs again, so the next
    // expiry is still a full lifetime away.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(refreshCalls()).toBe(1);
  });

  it("shows a code the bridge issued on a first load, with no stored code to compare it with", async () => {
    // The bridge issued a code and only the save lost the claim, and the session has no
    // stored code at all: the polls answer with nothing. Comparing codes would read this
    // scannable code as a dead one, so qr_source is what makes it usable — the clock
    // starts again, the code is shown, and nothing is retried.
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => (
      options.body.refresh_qr
        ? { data: { qr: "fresh-qr", state: "connecting", qr_refresh_skipped: true, qr_source: "issued" }, error: null }
        : { data: { qr: null, state: "connecting" }, error: null }
    ));

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 1500);
    });
    expect(refreshCalls()).toBe(1);

    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,fresh-qr",
    );
    expect(screen.getByText("45s remaining")).toBeInTheDocument();

    // The ordinary polls report no stored code, so the only code the owner can scan has
    // to stay on screen.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,fresh-qr",
    );
    // And a code that works is not retried: the clock was restarted, so the next expiry
    // is still a full lifetime away.
    expect(refreshCalls()).toBe(1);
  });

  it("keeps a first-load issued code when a stored code appears and then changes", async () => {
    // The pin was made without a baseline. The first stored code a poll reports is older
    // than the pin, so it becomes the baseline; a later, different stored code is a newer
    // session from another tab and replaces the pin.
    let storedQr: string | null = null;
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => (
      options.body.refresh_qr
        ? { data: { qr: "fresh-qr", state: "connecting", qr_refresh_skipped: true, qr_source: "issued" }, error: null }
        : { data: { qr: storedQr, state: "connecting" }, error: null }
    ));

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 1500);
    });
    expect(refreshCalls()).toBe(1);

    storedQr = "older-stored-qr";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,fresh-qr",
    );

    storedQr = "newer-qr";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,newer-qr",
    );
  });

  it("treats a skipped renewal whose source is the stored code as skipped, even when the code changed", async () => {
    // The claim was held, so the answer carries a stored code — and this one differs from
    // the code the polls reported. Comparing codes would mistake it for a freshly issued
    // one; qr_source says it is the stored code, so the countdown is not restarted and
    // the refresh is retried.
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => (
      options.body.refresh_qr
        ? { data: { qr: "other-stored-qr", state: "connecting", qr_refresh_skipped: true, qr_source: "stored" }, error: null }
        : { data: { qr: "stored-qr", state: "connecting" }, error: null }
    ));

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 1500);
    });
    expect(refreshCalls()).toBe(1);

    expect(screen.getByText("0s remaining")).toBeInTheDocument();
    expect(screen.getByText("QR code expired")).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(refreshCalls()).toBe(2);
  });

  it("falls back to comparing codes when the bridge does not report a source", async () => {
    // A bridge deployed before qr_source: the skipped answer is still told apart by
    // comparing it with the stored code, and without a stored code it counts as
    // skipped — the safe side, since the retry cap is the backstop.
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => (
      options.body.refresh_qr
        ? { data: { qr: "fresh-qr", state: "connecting", qr_refresh_skipped: true }, error: null }
        : { data: { qr: null, state: "connecting" }, error: null }
    ));

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 1500);
    });
    expect(refreshCalls()).toBe(1);
    expect(screen.getByText("0s remaining")).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(refreshCalls()).toBe(2);
  });

  it("keeps a fresh code the server could not store when the ordinary polls answer with the stored one", async () => {
    // The bridge issued a code and could not store it, so the stored code is the older
    // one. An ordinary poll answers with that stored code and must not replace the only
    // code the owner can scan.
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => (
      options.body.refresh_qr
        ? { data: { qr: "fresh-qr", state: "connecting", qr_refresh_skipped: true }, error: null }
        : { data: { qr: "stored-qr", state: "connecting" }, error: null }
    ));

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 1500);
    });
    expect(refreshCalls()).toBe(1);

    // Several ordinary polls answer with the stored code in between.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,fresh-qr",
    );
  });

  it("drops the pinned code when another tab saved a newer one", async () => {
    // The bridge issued a code and could not store it, so it is pinned. Another tab then
    // renews the session and the stored code changes: that code is the newer one and it
    // replaces the pin.
    let storedQr = "stored-qr";
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => (
      options.body.refresh_qr
        ? { data: { qr: "fresh-qr", state: "connecting", qr_refresh_skipped: true }, error: null }
        : { data: { qr: storedQr, state: "connecting" }, error: null }
    ));

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 1500);
    });
    expect(refreshCalls()).toBe(1);
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,fresh-qr",
    );

    storedQr = "newer-qr";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,newer-qr",
    );
  });

  it("does not treat a skipped renewal without a code as a fresh one", async () => {
    // The bridge could not issue a code, so there is nothing to scan: the countdown is
    // not restarted over it and the renewal is retried.
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => (
      options.body.refresh_qr
        ? { data: { qr: null, state: "connecting", qr_refresh_skipped: true }, error: null }
        : { data: { qr: "stored-qr", state: "connecting" }, error: null }
    ));

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 1500);
    });
    expect(refreshCalls()).toBe(1);
    expect(screen.getByText("0s remaining")).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(refreshCalls()).toBe(2);
  });

  it("keeps the busy notice on the mismatch card after a refused rescan", async () => {
    // The mismatch card replaces the scanner card, so the notice has to be repeated
    // there: a refused rescan must stay visible after the toast is gone.
    invoke.mockImplementation(async (_name: string, options: { body: { action?: string } }) => (
      options.body.action === "reconnect_qr"
        ? { data: { error: "account_operation_in_progress" }, error: null }
        : { data: { qr: null, state: "number_mismatch", expected_last4: "0350" }, error: null }
    ));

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

    expect(
      screen.getByText("This number is busy with another action right now. Wait a minute and try again."),
    ).toBeInTheDocument();
  });

  it("clears a polling failure on the next successful poll", async () => {
    // A poll that could not be read is a transient failure: the next poll that answers
    // clears it.
    let polls = 0;
    invoke.mockImplementation(async () => {
      polls += 1;
      if (polls === 1) throw new Error("network down");
      return { data: { qr: "stored-qr", state: "connecting" }, error: null };
    });

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText("network down")).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.queryByText("network down")).not.toBeInTheDocument();
  });

  it("drops the pending retry when the connection opens instead of being scanned", async () => {
    // The phone pairs while the retry is waiting: there is nothing left to renew, so
    // the retry must not fire.
    let paired = false;
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => {
      if (options.body.refresh_qr) {
        return { data: { qr: "stored-qr", state: "connecting", qr_refresh_skipped: true }, error: null };
      }
      return {
        data: { qr: paired ? null : "stored-qr", state: paired ? "open" : "connecting" },
        error: null,
      };
    });

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 1500);
    });
    expect(refreshCalls()).toBe(1);

    // The next poll reads the pairing, which takes the retry off the table.
    paired = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });

    expect(refreshCalls()).toBe(1);
  });

  it("drops the pending retry when a later refresh works", async () => {
    let skipped = true;
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => (
      options.body.refresh_qr
        ? skipped
          ? { data: { qr: "stored-qr", state: "connecting", qr_refresh_skipped: true }, error: null }
          : { data: { qr: "fresh-qr", state: "connecting" }, error: null }
        : { data: { qr: "stored-qr", state: "connecting" }, error: null }
    ));

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 1500);
    });
    expect(refreshCalls()).toBe(1);

    skipped = false;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh QR code" }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(refreshCalls()).toBe(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(refreshCalls()).toBe(2);
  });

  it("gives up after the skipped retries run out and says the number is busy", async () => {
    // The claim outlives the retries. The scanner stops asking, says why, and leaves the
    // next attempt to the owner: the Refresh button stays on screen.
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => (
      options.body.refresh_qr
        ? { data: { qr: "stored-qr", state: "connecting", qr_refresh_skipped: true }, error: null }
        : { data: { qr: "stored-qr", state: "connecting" }, error: null }
    ));

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 1500);
    });

    // The expiry refresh plus the four retries on the backoff.
    expect(refreshCalls()).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(refreshCalls()).toBe(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(refreshCalls()).toBe(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(refreshCalls()).toBe(4);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(24_000);
    });
    expect(refreshCalls()).toBe(5);

    expect(
      screen.getByText("This number is busy with another action right now. Wait a minute and try again."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh QR code" })).toBeInTheDocument();

    // Nothing more is asked of the server, and the busy message survives the polls that
    // keep answering while the claim is held.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(refreshCalls()).toBe(5);
    expect(
      screen.getByText("This number is busy with another action right now. Wait a minute and try again."),
    ).toBeInTheDocument();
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

  it("replaces a first-load issued pin immediately when qr_stored was confirmed null and another tab saves a QR (issue #618 ourO/ovAt)", async () => {
    let storedQr: string | null = null;
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => (
      options.body.refresh_qr
        ? { data: { qr: "fresh-qr", state: "connecting", qr_refresh_skipped: true, qr_source: "issued", qr_stored: null }, error: null }
        : { data: { qr: storedQr, state: "connecting" }, error: null }
    ));

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 1500);
    });
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,fresh-qr",
    );

    // Another tab or handleQrUpdate webhook persists a newer stored QR after issuance.
    storedQr = "tab-b-newer-qr";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,tab-b-newer-qr",
    );
  });

  it("uses the pre-issuance qr_stored snapshot as the pin baseline when an earlier poll was older (issue #618 ourO/ovAt)", async () => {
    let storedQr: string | null = "older-poll-qr";
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => (
      options.body.refresh_qr
        ? {
            data: {
              qr: "fresh-qr",
              state: "connecting",
              qr_refresh_skipped: true,
              qr_source: "issued",
              qr_stored: "pre-issuance-qr",
            },
            error: null,
          }
        : { data: { qr: storedQr, state: "connecting" }, error: null }
    ));

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 1500);
    });
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,fresh-qr",
    );

    // Next poll sees the pre-issuance stored QR: it predates the issued pin, so the pin stays.
    storedQr = "pre-issuance-qr";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,fresh-qr",
    );

    // A later stored QR written after issuance replaces the pin.
    storedQr = "post-issuance-qr";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,post-issuance-qr",
    );
  });

  it("ignores slower out-of-order ordinary poll responses (issue #618 ourU)", async () => {
    let resolveSlowPoll!: (value: { data: { qr: string | null; state: string }; error: null }) => void;
    const slowPollPromise = new Promise<{ data: { qr: string | null; state: string }; error: null }>((resolve) => {
      resolveSlowPoll = resolve;
    });
    let pollCount = 0;

    invoke.mockImplementation((_name: string, options: { body: { action?: string } }) => {
      if (options.body.action === "get_qr_status") {
        pollCount += 1;
        if (pollCount === 1) return slowPollPromise;
        return Promise.resolve({ data: { qr: "newer-qr", state: "connecting" }, error: null });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(pollCount).toBe(2);
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,newer-qr",
    );

    // Slow first poll resolves after poll #2 already landed: must be ignored.
    await act(async () => {
      resolveSlowPoll({ data: { qr: "stale-qr", state: "connecting" }, error: null });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,newer-qr",
    );
  });

  it("preserves an active issued pin when an intermediate connecting poll reports qr: null (issue #618 ourU)", async () => {
    let storedQr: string | null = "old-qr";
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => (
      options.body.refresh_qr
        ? {
            data: {
              qr: "fresh-qr",
              state: "connecting",
              qr_refresh_skipped: true,
              qr_source: "issued",
              qr_stored: "old-qr",
            },
            error: null,
          }
        : { data: { qr: storedQr, state: "connecting" }, error: null }
    ));

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 1500);
    });
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,fresh-qr",
    );

    // Intermediate connecting poll reports qr: null: active issued pin must remain.
    storedQr = null;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,fresh-qr",
    );

    // Subsequent poll still reporting the old stored QR keeps the pin as well.
    storedQr = "old-qr";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,fresh-qr",
    );
  });

  it.each([
    {
      label: "invoke rejection",
      failPoll: () => Promise.reject(new Error("poll network error")),
      expectedError: "poll network error",
    },
    {
      label: "invokeError",
      failPoll: () => Promise.resolve({ data: null, error: { message: "edge invoke failure" } }),
      expectedError: "edge invoke failure",
    },
    {
      label: "data.error",
      failPoll: () => Promise.resolve({ data: { error: "bridge payload failure" }, error: null }),
      expectedError: "bridge payload failure",
    },
    {
      label: "null data and null error",
      failPoll: () => Promise.resolve({ data: null, error: null }),
      expectedError: "Unable to read QR status",
    },
  ])(
    "ignores a stale in-flight open poll after a newer poll fails with $label (issue #618)",
    async ({ failPoll, expectedError }) => {
      let resolveSlowPoll!: (value: { data: { qr: string | null; state: string }; error: null }) => void;
      const slowPollPromise = new Promise<{ data: { qr: string | null; state: string }; error: null }>((resolve) => {
        resolveSlowPoll = resolve;
      });
      let pollCount = 0;
      const onComplete = vi.fn();

      invoke.mockImplementation((_name: string, options: { body: { action?: string } }) => {
        if (options.body.action === "get_qr_status") {
          pollCount += 1;
          if (pollCount === 1) return slowPollPromise;
          return failPoll();
        }
        return Promise.resolve({ data: {}, error: null });
      });

      render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={onComplete} />);
      // Poll #2 runs at 2000ms and fails while poll #1 is still in flight.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(pollCount).toBe(2);
      expect(screen.getByText(expectedError)).toBeInTheDocument();

      // Poll #1 resolves late with open: it must be ignored without firing onComplete.
      await act(async () => {
        resolveSlowPoll({ data: { qr: null, state: "open" }, error: null });
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1600);
      });

      expect(screen.getByText(expectedError)).toBeInTheDocument();
      expect(screen.queryByText("WhatsApp connected")).not.toBeInTheDocument();
      expect(onComplete).toHaveBeenCalledTimes(0);
    },
  );

  it.each([
    {
      label: "rejected invoke",
      settleFirst: (
        _resolve: (value: { data: unknown; error: unknown }) => void,
        reject: (err: Error) => void,
      ) => reject(new Error("stale poll failure")),
      staleError: "stale poll failure",
    },
    {
      label: "data.error payload",
      settleFirst: (resolve: (value: { data: unknown; error: unknown }) => void) =>
        resolve({ data: { error: "stale bridge failure" }, error: null }),
      staleError: "stale bridge failure",
    },
    {
      label: "invokeError payload",
      settleFirst: (resolve: (value: { data: unknown; error: unknown }) => void) =>
        resolve({ data: null, error: { message: "stale invoke failure" } }),
      staleError: "stale invoke failure",
    },
    {
      label: "null data and null error payload",
      settleFirst: (resolve: (value: { data: unknown; error: unknown }) => void) =>
        resolve({ data: null, error: null }),
      staleError: "Unable to read QR status",
    },
  ])(
    "does not let an older poll ($label) overwrite a newer resolved poll in the same microtask checkpoint (issue #639)",
    async ({ settleFirst, staleError }) => {
      let resolveFirst!: (value: { data: unknown; error: unknown }) => void;
      let rejectFirst!: (err: Error) => void;
      const firstPoll = new Promise<{ data: unknown; error: unknown }>((resolve, reject) => {
        resolveFirst = resolve;
        rejectFirst = reject;
      });
      let resolveSecond!: (value: { data: unknown; error: unknown }) => void;
      const secondPoll = new Promise<{ data: unknown; error: unknown }>((resolve) => {
        resolveSecond = resolve;
      });
      let pollCount = 0;

      invoke.mockImplementation((_name: string, options: { body: { action?: string } }) => {
        if (options.body.action === "get_qr_status") {
          pollCount += 1;
          if (pollCount === 1) return firstPoll;
          if (pollCount === 2) return secondPoll;
        }
        return Promise.resolve({ data: { qr: "newer-qr", state: "connecting" }, error: null });
      });

      render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(pollCount).toBe(2);

      // Settle the older failing poll BEFORE the newer succeeding poll in the same synchronous turn
      // so both settle in the same microtask checkpoint.
      await act(async () => {
        settleFirst(resolveFirst, rejectFirst);
        resolveSecond({ data: { qr: "newer-qr", state: "connecting" }, error: null });
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.queryByText(staleError)).not.toBeInTheDocument();
      expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
        "src",
        "data:image/png;base64,newer-qr",
      );
    },
  );

  it("stops waiting immediately and prompts restarting setup when the bridge reports instance_not_found (issue #639)", async () => {
    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => (
      options.body.refresh_qr
        ? {
            data: {
              qr: "fresh-qr",
              state: "instance_not_found",
              qr_refresh_skipped: true,
              qr_source: "issued",
              qr_stored: null,
            },
            error: null,
          }
        : { data: { qr: "stored-qr", state: "connecting" }, error: null }
    ));

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QR_LIFETIME_MS + 1500);
    });

    expect(
      screen.getByText(
        "This WhatsApp setup session is no longer available. Close this dialog and restart setup.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Waiting for phone scan")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Refresh QR code" })).not.toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "WhatsApp connection QR code" })).not.toBeInTheDocument();

    const callsAfterMissing = invoke.mock.calls.length;
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(invoke.mock.calls.length).toBe(callsAfterMissing);
  });

  it("shows generic status error without unhandled rejection when invoke returns null data and null error on mount, interval, and restartScan", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let pollStep = 0;
      invoke.mockImplementation(async (_name: string, options: { body: { action?: string } }) => {
        if (options.body.action === "reconnect_qr") {
          return { data: { qr: "reconnected-qr", state: "connecting" }, error: null };
        }
        pollStep += 1;
        if (pollStep === 1 || pollStep === 3 || pollStep === 5) {
          return { data: null, error: null };
        }
        if (pollStep === 2) {
          return { data: { qr: "stored-qr", state: "connecting" }, error: null };
        }
        return { data: { qr: null, state: "number_mismatch", expected_last4: "0350" }, error: null };
      });

      render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
      // Mount poll (#1) returns { data: null, error: null }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("Unable to read QR status")).toBeInTheDocument();

      // Interval poll (#2) recovers, then interval poll (#3) returns { data: null, error: null }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(screen.queryByText("Unable to read QR status")).not.toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(screen.getByText("Unable to read QR status")).toBeInTheDocument();

      // Poll (#4) reports mismatch, then restartScan triggers void pollStatus() (#5 -> { data: null, error: null })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Scan the right phone" }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
        "src",
        "data:image/png;base64,reconnected-qr",
      );
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("does not re-poll when translation function t changes identity across renders", async () => {
    freshTranslatePerRender = true;
    invoke.mockResolvedValue({ data: { qr: "stored-qr", state: "connecting" }, error: null });

    const { rerender } = render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(invoke).toHaveBeenCalledTimes(1);

    rerender(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("ignores a stale instance_not_found response from a previous account and keeps the new account's timers running", async () => {
    let resolveAcc1!: (value: { data: unknown; error: unknown }) => void;
    const acc1FirstPoll = new Promise<{ data: unknown; error: unknown }>((resolve) => {
      resolveAcc1 = resolve;
    });
    let resolveAcc2!: (value: { data: unknown; error: unknown }) => void;
    const acc2FirstPoll = new Promise<{ data: unknown; error: unknown }>((resolve) => {
      resolveAcc2 = resolve;
    });
    let acc2PollCount = 0;

    invoke.mockImplementation((_name: string, options: { body: { social_account_id?: string } }) => {
      if (options.body.social_account_id === "acc-1") {
        return acc1FirstPoll;
      }
      acc2PollCount += 1;
      if (acc2PollCount === 1) {
        return acc2FirstPoll;
      }
      return Promise.resolve({ data: { qr: "acc2-qr-next", state: "connecting" }, error: null });
    });

    const { rerender } = render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    rerender(<WhatsAppQrScanner socialAccountId="acc-2" onComplete={vi.fn()} />);

    // Stale instance_not_found from acc-1 lands before acc-2's first response.
    await act(async () => {
      resolveAcc1({ data: { qr: null, state: "instance_not_found" }, error: null });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(
      screen.queryByText("This WhatsApp setup session is no longer available. Close this dialog and restart setup."),
    ).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(2);

    await act(async () => {
      resolveAcc2({ data: { qr: "acc2-qr", state: "connecting" }, error: null });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByRole("img", { name: "WhatsApp connection QR code" })).toHaveAttribute(
      "src",
      "data:image/png;base64,acc2-qr",
    );
    expect(screen.getByText("45s remaining")).toBeInTheDocument();

    // Advance 2s: countdown ticks down and acc-2's polling interval continues firing.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(acc2PollCount).toBe(2);
    expect(screen.getByText("43s remaining")).toBeInTheDocument();
  });

  it("cancels the pending completion when the bridge reports the session is gone right after it opened (issue #680)", async () => {
    // The "open" answer arms a completion 1.5s later. The next poll reports the
    // session is gone inside that window: the completion must be dropped, or the
    // owner is told the connection is live when it is not.
    let resolveFirstPoll!: (value: unknown) => void;
    const firstPoll = new Promise((resolve) => {
      resolveFirstPoll = resolve;
    });
    let pollCount = 0;

    invoke.mockImplementation(async (_name: string, options: { body: { action?: string } }) => {
      if (options.body.action === "reconnect_qr") return { data: {}, error: null };
      pollCount += 1;
      if (pollCount === 1) return firstPoll;
      return { data: { qr: null, state: "instance_not_found" }, error: null };
    });

    const onComplete = vi.fn();
    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={onComplete} />);

    // The first answer lands late, so the completion is armed just before the
    // next poll.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1900);
    });
    await act(async () => {
      resolveFirstPoll({ data: { qr: null, state: "open" }, error: null });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(pollCount).toBe(1);

    // The next poll reports the session is gone, inside the completion window.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(pollCount).toBe(2);
    expect(
      screen.getByText(
        "This WhatsApp setup session is no longer available. Close this dialog and restart setup.",
      ),
    ).toBeInTheDocument();

    // Well past the 1.5s the completion would have fired in.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("keeps the terminal state when an overlapping poll answers with open after the session was reported gone (issue #680)", async () => {
    // The session is gone, so the terminal answer invalidates every poll that was
    // already issued: an overlapping answer that lands later must not replace the
    // terminal state, and must not arm a completion of its own.
    let resolveFirstPoll!: (value: unknown) => void;
    const firstPoll = new Promise((resolve) => {
      resolveFirstPoll = resolve;
    });
    let resolveSecondPoll!: (value: unknown) => void;
    const secondPoll = new Promise((resolve) => {
      resolveSecondPoll = resolve;
    });
    let pollCount = 0;

    invoke.mockImplementation((_name: string, options: { body: { action?: string } }) => {
      if (options.body.action === "get_qr_status") {
        pollCount += 1;
        if (pollCount === 1) return firstPoll;
        if (pollCount === 2) return secondPoll;
        return Promise.resolve({ data: { qr: "stored-qr", state: "connecting" }, error: null });
      }
      return Promise.resolve({ data: {}, error: null });
    });

    const onComplete = vi.fn();
    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={onComplete} />);

    // The second poll is issued while the first one is still in flight.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(pollCount).toBe(2);

    // The first answer reports the session is gone.
    await act(async () => {
      resolveFirstPoll({ data: { qr: null, state: "instance_not_found" }, error: null });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(
      screen.getByText(
        "This WhatsApp setup session is no longer available. Close this dialog and restart setup.",
      ),
    ).toBeInTheDocument();

    // The overlapping answer arrives afterwards and reports a live session.
    await act(async () => {
      resolveSecondPoll({ data: { qr: null, state: "open" }, error: null });
      await vi.advanceTimersByTimeAsync(0);
    });

    // The terminal state stays, and no completion is armed.
    expect(
      screen.getByText(
        "This WhatsApp setup session is no longer available. Close this dialog and restart setup.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("WhatsApp connected")).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("keeps the terminal state when a newer poll fails before an older poll reports the session is gone (issue #680)", async () => {
    // The "open" answer arms a completion 1.5s later. A newer poll fails before the
    // older poll reports the session is gone: the failure must not swallow the
    // terminal answer, or the dialog reports a connection that is not there.
    const pending: Array<{
      resolve: (value: unknown) => void;
      reject: (reason: unknown) => void;
    }> = [];

    invoke.mockImplementation(() => new Promise((resolve, reject) => {
      pending.push({ resolve, reject });
    }));

    const onComplete = vi.fn();
    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={onComplete} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(pending).toHaveLength(3);

    // The open answer lands first and arms the completion.
    await act(async () => {
      pending[0].resolve({ data: { qr: null, state: "open" }, error: null });
      await vi.advanceTimersByTimeAsync(0);
    });

    // The newer poll fails.
    await act(async () => {
      pending[2].reject(new Error("bridge timeout"));
      await vi.advanceTimersByTimeAsync(0);
    });

    // The older poll reports the session is gone.
    await act(async () => {
      pending[1].resolve({ data: { qr: null, state: "instance_not_found" }, error: null });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(
      screen.getByText("This WhatsApp setup session is no longer available. Close this dialog and restart setup."),
    ).toBeInTheDocument();

    // Well past the 1.5s the completion would have fired in.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("does not renew a session the bridge already reported as gone (issue #680)", async () => {
    // The bridge reports the session as gone while the refresh button is still on
    // screen. A renewal would ask the bridge for a session that is not there any
    // more, and its answer would overwrite the terminal state.
    let resolvePendingPoll!: (value: unknown) => void;
    const pendingPoll = new Promise((resolve) => {
      resolvePendingPoll = resolve;
    });

    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => {
      if (options.body.refresh_qr) return { data: { qr: "fresh-qr", state: "connecting" }, error: null };
      return pendingPoll;
    });

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // The scanner card is on screen with its refresh button.
    expect(screen.getByRole("button", { name: "Refresh QR code" })).toBeInTheDocument();

    await act(async () => {
      resolvePendingPoll({ data: { qr: null, state: "instance_not_found" }, error: null });
      await vi.advanceTimersByTimeAsync(0);
      // The terminal answer has landed, but the card that replaces the scanner card
      // has not been rendered yet.
      fireEvent.click(screen.getByRole("button", { name: "Refresh QR code" }));
    });

    // Nothing is asked of the bridge for a session that is gone.
    expect(refreshCalls()).toBe(0);
    expect(
      screen.getByText("This WhatsApp setup session is no longer available. Close this dialog and restart setup."),
    ).toBeInTheDocument();
  });

  it("does not renew the code of the account the owner switched to when the previous one expires in the same commit (issue #664)", async () => {
    // The countdown of the first account reaches zero in the same commit that
    // switches to the second one. The second account's clock is reset in that same
    // commit, so the expiry of the first account must not renew the second
    // account's code.
    invoke.mockImplementation(async (_name: string, options: { body: { social_account_id?: string } }) => (
      options.body.social_account_id === "acc-1"
        ? { data: { qr: "acc1-qr", state: "connecting" }, error: null }
        : { data: { qr: "acc2-qr", state: "connecting" }, error: null }
    ));

    const { rerender } = render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);

    // The countdown hits zero and the account changes in the same act, so both land
    // in the same commit.
    await act(async () => {
      vi.advanceTimersByTime(QR_LIFETIME_MS);
      rerender(<WhatsAppQrScanner socialAccountId="acc-2" onComplete={vi.fn()} />);
    });

    const renewalsForSecondAccount = invoke.mock.calls.filter(
      ([, options]) =>
        options?.body?.social_account_id === "acc-2" && options?.body?.refresh_qr === true,
    );
    expect(renewalsForSecondAccount).toHaveLength(0);
  });

  // ---- Issue #689: the scanner's own lifecycle around a missing session ----

  const MISSING_ACCOUNT_TEXT = "WhatsApp Direct QR account not found";
  const TERMINAL_CARD_TEXT =
    "This WhatsApp setup session is no longer available. Close this dialog and restart setup.";

  /** The refusal the bridge answers a poll for a deleted account with. */
  function missingAccountRefusal() {
    return Object.assign(new Error("Edge Function returned a non-2xx status code"), {
      context: new Response(JSON.stringify({ error: MISSING_ACCOUNT_TEXT }), { status: 404 }),
    });
  }

  /** A refusal that is not the missing account: the status alone must not decide. */
  function otherRefusal(body: string, status: number) {
    return Object.assign(new Error("Edge Function returned a non-2xx status code"), {
      context: new Response(body, { status }),
    });
  }

  it("cancels the pending completion and shows the terminal card when the bridge answers 404 for the deleted account (issue #689)", async () => {
    // The account row was deleted while the scanner was polling. The bridge
    // refuses the poll with 404 and its own text, and the completion that an
    // earlier "open" armed must be dropped with it.
    let resolveFirstPoll!: (value: unknown) => void;
    const firstPoll = new Promise((resolve) => {
      resolveFirstPoll = resolve;
    });
    let pollCount = 0;

    invoke.mockImplementation(async (_name: string, options: { body: { action?: string } }) => {
      if (options.body.action === "get_qr_status") {
        pollCount += 1;
        if (pollCount === 1) return firstPoll;
        return { data: null, error: missingAccountRefusal() };
      }
      return { data: {}, error: null };
    });

    const onComplete = vi.fn();
    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={onComplete} />);

    // The first answer lands late, so the completion is armed just before the
    // next poll.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1900);
    });
    await act(async () => {
      resolveFirstPoll({ data: { qr: null, state: "open" }, error: null });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(pollCount).toBe(1);

    // The next poll finds the account gone, inside the completion window.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(pollCount).toBe(2);
    expect(screen.getByText(TERMINAL_CARD_TEXT)).toBeInTheDocument();

    // Well past the 1.5s the completion would have fired in.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(onComplete).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "an unrelated 404 body",
      refusal: () => otherRefusal(JSON.stringify({ error: "Not Found" }), 404),
    },
    {
      label: "a gateway HTML 404",
      refusal: () => otherRefusal("<html>Not Found</html>", 404),
    },
    {
      label: "a 500 carrying the missing-account text",
      refusal: () => otherRefusal(JSON.stringify({ error: MISSING_ACCOUNT_TEXT }), 500),
    },
  ])("does not treat $label as a missing account (issue #689)", async ({ refusal }) => {
    // The status alone must never decide: only the bridge's own text does.
    let pollCount = 0;
    invoke.mockImplementation(async (_name: string, options: { body: { action?: string } }) => {
      if (options.body.action === "get_qr_status") {
        pollCount += 1;
        return { data: null, error: refusal() };
      }
      return { data: {}, error: null };
    });

    render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // The refusal stays a transient failure: the scanner keeps waiting.
    expect(screen.queryByText(TERMINAL_CARD_TEXT)).not.toBeInTheDocument();
    expect(screen.getByText("Edge Function returned a non-2xx status code")).toBeInTheDocument();

    // And the polling carries on.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(pollCount).toBe(2);
    expect(screen.queryByText(TERMINAL_CARD_TEXT)).not.toBeInTheDocument();
  });

  it.each([
    {
      label: "the terminal answer",
      settleFirst: (resolve: (value: unknown) => void) =>
        resolve({ data: { qr: null, state: "instance_not_found" }, error: null }),
    },
    {
      label: "the missing-account refusal",
      settleFirst: (resolve: (value: unknown) => void) =>
        resolve({ data: null, error: missingAccountRefusal() }),
    },
  ])(
    "applies the missing-session answer that lands after a newer open answer ($label, issue #689)",
    async ({ settleFirst }) => {
      // The older poll was issued first but reaches the bridge last. Its terminal
      // answer must not be dropped by the sequence watermark that the newer
      // answer moved forward.
      let resolveFirstPoll!: (value: unknown) => void;
      const firstPoll = new Promise((resolve) => {
        resolveFirstPoll = resolve;
      });
      let resolveSecondPoll!: (value: unknown) => void;
      const secondPoll = new Promise((resolve) => {
        resolveSecondPoll = resolve;
      });
      let pollCount = 0;

      invoke.mockImplementation((_name: string, options: { body: { action?: string } }) => {
        if (options.body.action === "get_qr_status") {
          pollCount += 1;
          if (pollCount === 1) return firstPoll;
          if (pollCount === 2) return secondPoll;
        }
        return Promise.resolve({ data: {}, error: null });
      });

      const onComplete = vi.fn();
      render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={onComplete} />);

      // The second poll is issued while the first one is still in flight.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(pollCount).toBe(2);

      // The newer poll reports the session is open: it arms the completion.
      await act(async () => {
        resolveSecondPoll({ data: { qr: null, state: "open" }, error: null });
        await vi.advanceTimersByTimeAsync(0);
      });

      // The older poll reports the session is gone, inside the completion window.
      await act(async () => {
        settleFirst(resolveFirstPoll);
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByText(TERMINAL_CARD_TEXT)).toBeInTheDocument();

      // Well past the 1.5s the completion would have fired in.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(onComplete).not.toHaveBeenCalled();
    },
  );

  /** Suspends forever, so the boundary above it hides whatever it already mounted. */
  function NeverResolves(): null {
    throw new Promise(() => {});
  }

  /** The scanner inside a <Suspense> boundary, with a sibling that can suspend it. */
  function SuspenseHarness({ suspend, onComplete }: { suspend: boolean; onComplete: () => void }) {
    return (
      <Suspense fallback={<div data-testid="suspense-fallback" />}>
        <WhatsAppQrScanner socialAccountId="acc-1" onComplete={onComplete} />
        {suspend ? <NeverResolves /> : null}
      </Suspense>
    );
  }

  it("keeps polling across a <Suspense> hide and reveal (issue #689)", async () => {
    // React 18 hides a mounted subtree when a <Suspense> boundary above it
    // suspends: the layout cleanups run without an unmount, and the reveal runs
    // the layout setups again. The intervals must come back with it.
    let pollCount = 0;
    invoke.mockImplementation(async () => {
      pollCount += 1;
      return { data: { qr: "stored-qr", state: "connecting" }, error: null };
    });

    const onComplete = vi.fn();
    const { rerender } = render(<SuspenseHarness suspend={false} onComplete={onComplete} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(pollCount).toBe(1);

    // The boundary suspends: the scanner is hidden and its intervals are dropped.
    rerender(<SuspenseHarness suspend={true} onComplete={onComplete} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId("suspense-fallback")).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    // Nothing polls while the scanner is hidden.
    expect(pollCount).toBe(1);

    // The boundary resolves: the scanner is revealed and its intervals are back.
    rerender(<SuspenseHarness suspend={false} onComplete={onComplete} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByTestId("suspense-fallback")).not.toBeInTheDocument();
    expect(pollCount).toBe(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    // The polling and the countdown both run again.
    expect(pollCount).toBe(3);
    expect(screen.queryByText("45s remaining")).not.toBeInTheDocument();
  });

  it("re-arms the completion that a <Suspense> hide interrupted (issue #689)", async () => {
    // The "open" answer armed the completion 1.5s later. The boundary suspends
    // before it fires, and the reveal must arm it again instead of leaving the
    // owner waiting on a session that is already connected.
    invoke.mockImplementation(async () => ({ data: { qr: null, state: "open" }, error: null }));

    const onComplete = vi.fn();
    const { rerender } = render(<SuspenseHarness suspend={false} onComplete={onComplete} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // The boundary suspends before the completion fires.
    rerender(<SuspenseHarness suspend={true} onComplete={onComplete} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(onComplete).not.toHaveBeenCalled();

    // The reveal polls again, and the completion is armed again.
    rerender(<SuspenseHarness suspend={false} onComplete={onComplete} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("releases an in-flight QR refresh that settles while hidden under <Suspense> so polling resumes on reveal (issue #689)", async () => {
    let pollCount = 0;
    let resolveRefresh!: (value: unknown) => void;
    const refreshDeferred = new Promise((resolve) => {
      resolveRefresh = resolve;
    });

    invoke.mockImplementation(async (_name: string, options: { body: { refresh_qr?: boolean } }) => {
      pollCount += 1;
      if (options.body.refresh_qr) return refreshDeferred;
      return { data: { qr: "stored-qr", state: "connecting" }, error: null };
    });

    const { rerender } = render(<SuspenseHarness suspend={false} onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(pollCount).toBe(1);

    // Start a manual QR refresh that stays in flight when <Suspense> hides the subtree.
    fireEvent.click(screen.getByRole("button", { name: /refresh qr code/i }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(pollCount).toBe(2);
    expect(screen.getByRole("button", { name: /refresh qr code/i })).toBeDisabled();

    rerender(<SuspenseHarness suspend={true} onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId("suspense-fallback")).toBeInTheDocument();

    // The refresh settles while hidden: its lock and disabled state must not stay wedged.
    await act(async () => {
      resolveRefresh({ data: { qr: "fresh-qr", state: "connecting" }, error: null });
      await vi.advanceTimersByTimeAsync(0);
    });

    rerender(<SuspenseHarness suspend={false} onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(pollCount).toBe(3);
    expect(screen.getByRole("button", { name: /refresh qr code/i })).not.toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(pollCount).toBe(4);
  });

  it("drops an unrelated 404 failure whose response stream finishes after switching accounts (issue #689)", async () => {
    const encoder = new TextEncoder();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const delayedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });
    const delayed404 = Object.assign(new Error("Edge Function returned a non-2xx status code"), {
      context: new Response(delayedStream, { status: 404 }),
    });

    invoke.mockImplementation(async (_name: string, options: { body: { social_account_id?: string } }) => {
      if (options.body.social_account_id === "acc-1") {
        return { data: null, error: delayed404 };
      }
      return { data: { qr: "acc2-qr", state: "connecting" }, error: null };
    });

    const { rerender } = render(<WhatsAppQrScanner socialAccountId="acc-1" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    rerender(<WhatsAppQrScanner socialAccountId="acc-2" onComplete={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // Finish streaming the stale account's unrelated 404 after switching to acc-2.
    await act(async () => {
      streamController.enqueue(encoder.encode(JSON.stringify({ error: "Not Found" })));
      streamController.close();
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.queryByText("Edge Function returned a non-2xx status code")).not.toBeInTheDocument();
    expect(screen.queryByText(TERMINAL_CARD_TEXT)).not.toBeInTheDocument();
  });
});
