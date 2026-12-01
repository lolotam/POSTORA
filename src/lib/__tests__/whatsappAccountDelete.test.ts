import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { supabase } from "@/integrations/supabase/client";
import {
  DELETE_ACCOUNT_BUSY,
  DELETE_BLOCKED_BY_RECORDS,
  DELETE_FAILED,
  DELETE_INSTANCE_REMOVAL_FAILED,
  DELETE_NOT_DELETED,
  DELETE_REQUIRES_ADMIN,
  DELETE_REQUIRES_CONNECTOR,
  DELETE_REMOTE_LOGOUT_UNCONFIRMED,
  WhatsAppDeleteError,
  requestWhatsAppAccountDelete,
  whatsappBrowserDeleteFailure,
} from "@/lib/whatsappAccountDelete";

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { functions: { invoke: vi.fn() } },
}));

const invoke = supabase.functions.invoke as Mock;

function refusal(status: number, body: unknown) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    data: null,
    error: Object.assign(new Error("Edge Function returned a non-2xx status code"), {
      context: new Response(text, { status }),
    }),
  };
}

async function failureOf(promise: Promise<void>): Promise<WhatsAppDeleteError> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(WhatsAppDeleteError);
  return error as WhatsAppDeleteError;
}

describe("requestWhatsAppAccountDelete", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("asks whatsapp-oauth to delete and sends no allow_active by default", async () => {
    invoke.mockResolvedValue({ data: { success: true }, error: null });

    await expect(requestWhatsAppAccountDelete("acc-1")).resolves.toBeUndefined();

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("whatsapp-oauth", {
      body: { action: "delete_disconnected", social_account_id: "acc-1" },
    });
    expect(Object.keys(invoke.mock.calls[0][1].body)).not.toContain("allow_active");
  });

  it("sends allow_active when the Profiles page asks for it", async () => {
    invoke.mockResolvedValue({ data: { success: true }, error: null });

    await requestWhatsAppAccountDelete("acc-1", { allowActive: true });

    expect(invoke.mock.calls[0][1].body).toEqual({
      action: "delete_disconnected",
      social_account_id: "acc-1",
      allow_active: true,
    });
  });

  it.each([
    [409, "blocked_by_records", DELETE_BLOCKED_BY_RECORDS],
    [403, "requires_admin", DELETE_REQUIRES_ADMIN],
    [403, "requires_connector", DELETE_REQUIRES_CONNECTOR],
    [404, "not_deleted", DELETE_NOT_DELETED],
    [404, "not_found", DELETE_NOT_DELETED],
    [409, "remote_logout_unconfirmed", DELETE_REMOTE_LOGOUT_UNCONFIRMED],
    [409, "account_operation_in_progress", DELETE_ACCOUNT_BUSY],
    [409, "instance_removal_failed", DELETE_INSTANCE_REMOVAL_FAILED],
  ])("maps the %i answer with code %s to %s", async (status, serverCode, expected) => {
    invoke.mockResolvedValue(refusal(status, { error: "refused", code: serverCode }));

    const error = await failureOf(requestWhatsAppAccountDelete("acc-1"));

    expect(error.code).toBe(expected);
    expect(error.message).toBe(error.code);
  });

  it.each([403, 409, 404])("does not guess from a %i answer that carries no code", async (status) => {
    invoke.mockResolvedValue(refusal(status, { error: "refused" }));

    expect((await failureOf(requestWhatsAppAccountDelete("acc-1"))).code).toBe(DELETE_FAILED);
  });

  it.each([
    ["a 500 without a code", refusal(500, { error: "boom" })],
    ["an unknown code", refusal(403, { error: "x", code: "something_new" })],
    ["an inherited property name as the code", refusal(403, { error: "x", code: "constructor" })],
    ["a body that is not JSON", refusal(502, "<html>bad gateway</html>")],
    ["an error with no response context", { data: null, error: new Error("network down") }],
  ])("falls back to delete_failed for %s", async (_label, outcome) => {
    invoke.mockResolvedValue(outcome);

    expect((await failureOf(requestWhatsAppAccountDelete("acc-1"))).code).toBe(DELETE_FAILED);
  });

  it("treats a 200 answer without success as nothing deleted", async () => {
    invoke.mockResolvedValue({ data: {}, error: null });

    expect((await failureOf(requestWhatsAppAccountDelete("acc-1"))).code).toBe(DELETE_NOT_DELETED);
  });
});

describe("whatsappBrowserDeleteFailure", () => {
  it("reads the claim refusal from the code, never from the status", () => {
    // PostgREST reports SQLSTATE 55P03 as a 500, so the status says nothing about the
    // row being claimed and the code is the only thing left to read.
    expect(
      whatsappBrowserDeleteFailure({
        code: "55P03",
        message: "canceling statement due to lock timeout",
      }),
    ).toBe(DELETE_ACCOUNT_BUSY);
  });

  it.each([
    ["a plain 500", { code: "PGRST116", message: "not found" }],
    ["an error with no code", { message: "boom" }],
    ["another SQLSTATE", { code: "23503" }],
    ["a code with trailing space", { code: "55P03 " }],
    ["no error at all", null],
  ])("does not read %s as a claim refusal", (_label, error) => {
    expect(whatsappBrowserDeleteFailure(error)).toBeNull();
  });
});
