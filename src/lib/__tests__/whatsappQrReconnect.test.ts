import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { supabase } from "@/integrations/supabase/client";
import {
  readBridgeWhatsAppQrStatus,
  readOwnedWhatsAppQrAccountState,
} from "@/lib/whatsappQrReconnect";

const queryChain = vi.hoisted(() => ({
  select: vi.fn(),
  eq: vi.fn(),
  abortSignal: vi.fn(),
  maybeSingle: vi.fn(),
}));

vi.mock("@/integrations/supabase/client", () => {
  queryChain.select.mockReturnValue(queryChain);
  queryChain.eq.mockReturnValue(queryChain);
  queryChain.abortSignal.mockReturnValue(queryChain);
  return {
    supabase: {
      from: vi.fn(() => queryChain),
      functions: { invoke: vi.fn() },
    },
  };
});

const from = supabase.from as Mock;
const invoke = supabase.functions.invoke as Mock;

describe("readOwnedWhatsAppQrAccountState", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryChain.select.mockReturnValue(queryChain);
    queryChain.eq.mockReturnValue(queryChain);
    queryChain.abortSignal.mockReturnValue(queryChain);
  });

  it.each([
    [true, "active"],
    [false, "inactive"],
  ] as const)(
    "scopes the social_accounts read to the owner and signal, returning %s -> %s",
    async (isActive, expected) => {
      const controller = new AbortController();
      queryChain.maybeSingle.mockResolvedValue({
        data: { id: "acc-1", is_active: isActive },
        error: null,
      });

      const outcome = await readOwnedWhatsAppQrAccountState("acc-1", "owner-1", controller.signal);

      expect(outcome).toBe(expected);
      expect(from).toHaveBeenCalledWith("social_accounts");
      expect(queryChain.select).toHaveBeenCalledWith("id, is_active");
      expect(queryChain.eq.mock.calls).toEqual([
        ["user_id", "owner-1"],
        ["id", "acc-1"],
        ["platform", "whatsapp"],
        ["connection_mode", "evolution_qr"],
      ]);
      expect(queryChain.abortSignal).toHaveBeenCalledWith(controller.signal);
      expect(queryChain.maybeSingle).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["a DB error", () => queryChain.maybeSingle.mockResolvedValue({ data: { id: "acc-1", is_active: true }, error: { message: "db error" } })],
    ["a missing row (data: null)", () => queryChain.maybeSingle.mockResolvedValue({ data: null, error: null })],
    ["a null is_active", () => queryChain.maybeSingle.mockResolvedValue({ data: { id: "acc-1", is_active: null }, error: null })],
    ["a non-boolean is_active string", () => queryChain.maybeSingle.mockResolvedValue({ data: { id: "acc-1", is_active: "true" }, error: null })],
    ["a numeric is_active", () => queryChain.maybeSingle.mockResolvedValue({ data: { id: "acc-1", is_active: 1 }, error: null })],
    ["a thrown rejection", () => queryChain.maybeSingle.mockRejectedValue(new Error("network down"))],
  ])("fails closed to unknown on %s", async (_label, setupMock) => {
    const controller = new AbortController();
    setupMock();

    const outcome = await readOwnedWhatsAppQrAccountState("acc-1", "owner-1", controller.signal);

    expect(outcome).toBe("unknown");
  });

  it("fails closed to unknown when the abort signal aborts the query", async () => {
    const controller = new AbortController();
    controller.abort();
    queryChain.maybeSingle.mockImplementation(() => {
      if (controller.signal.aborted) {
        return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
      }
      return Promise.resolve({ data: { id: "acc-1", is_active: true }, error: null });
    });

    const outcome = await readOwnedWhatsAppQrAccountState("acc-1", "owner-1", controller.signal);

    expect(queryChain.abortSignal).toHaveBeenCalledWith(controller.signal);
    expect(outcome).toBe("unknown");
  });
});

describe("readBridgeWhatsAppQrStatus", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reads bridge QR status with refresh_qr disabled and passes the abort signal", async () => {
    const controller = new AbortController();
    invoke.mockResolvedValue({
      data: { qr: "qr-payload", state: "connecting" },
      error: null,
    });

    const answer = await readBridgeWhatsAppQrStatus("acc-1", controller.signal);

    expect(invoke).toHaveBeenCalledWith("whatsapp-evolution-bridge", {
      body: { action: "get_qr_status", social_account_id: "acc-1", refresh_qr: false },
      signal: controller.signal,
    });
    expect(answer).toEqual({ qr: "qr-payload", state: "connecting", failed: false });
  });

  it.each([
    ["non-string qr and state", { qr: 123, state: { open: true } }],
    ["missing qr and state", {}],
    ["null payload", null],
  ])("coerces %s to null without failing", async (_label, payload) => {
    const controller = new AbortController();
    invoke.mockResolvedValue({ data: payload, error: null });

    const answer = await readBridgeWhatsAppQrStatus("acc-1", controller.signal);

    expect(answer).toEqual({ qr: null, state: null, failed: false });
  });

  it.each([
    ["an invoke error", () => invoke.mockResolvedValue({ data: { qr: "stale", state: "connecting" }, error: { message: "boom" } })],
    ["a data.error payload", () => invoke.mockResolvedValue({ data: { error: "not found", qr: "stale", state: "open" }, error: null })],
    ["a thrown rejection", () => invoke.mockRejectedValue(new Error("aborted"))],
  ])("fails closed with failed: true and qr: null on %s", async (_label, setupMock) => {
    const controller = new AbortController();
    setupMock();

    const answer = await readBridgeWhatsAppQrStatus("acc-1", controller.signal);

    expect(answer).toEqual({ qr: null, state: null, failed: true });
  });
});
