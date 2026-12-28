import { FunctionsHttpError } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkLibraryBatch } from "../index";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({ supabase: { functions: { invoke } } }));

const quotaCode = "MEDIA_QUOTA_DAILY_EXCEEDED";
const quotaMessage = "Not enough daily uploads remaining for this batch.";
const unavailableMessage = "Could not check the upload limit. Please try again.";

beforeEach(() => invoke.mockReset());
afterEach(() => vi.useRealTimers());

describe("Library batch preflight", () => {
  it("does not contact the Edge Function for zero or one file", async () => {
    await checkLibraryBatch(0);
    await checkLibraryBatch(1);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("sends only the batch count and allows an affirmative response", async () => {
    invoke.mockResolvedValue({ data: { success: true, allowed: true }, error: null });
    await expect(checkLibraryBatch(2)).resolves.toBeUndefined();
    expect(invoke).toHaveBeenCalledExactlyOnceWith("media-direct-upload", {
      body: { action: "check_batch", count: 2 }, signal: expect.any(AbortSignal),
    });
  });

  it.each([
    ["HTTP 429", () => ({ data: null, error: new FunctionsHttpError(Response.json({ code: quotaCode, error: "private detail" }, { status: 429 })) })],
    ["response data", () => ({ data: { success: false, code: quotaCode, error: "private detail" }, error: null })],
  ] as const)("shows the fixed quota refusal for %s", async (_source, response) => {
    invoke.mockResolvedValue(response());
    await expect(checkLibraryBatch(2)).rejects.toThrow(quotaMessage);
  });

  it.each([
    ["transport error", { data: null, error: new Error("private detail") }],
    ["non-quota HTTP 429", { data: null, error: new FunctionsHttpError(Response.json({ code: "RATE_LIMIT" }, { status: 429 })) }],
    ["malformed success", { data: { success: true, allowed: "true" }, error: null }],
  ] as const)("fails closed with a fixed message for %s", async (_source, response) => {
    invoke.mockResolvedValue(response);
    await expect(checkLibraryBatch(2)).rejects.toThrow(unavailableMessage);
  });

  it("bounds a hanging HTTP error body by the same 10-second deadline", async () => {
    vi.useFakeTimers();
    const response = new Response(new ReadableStream({ start() {} }), { status: 429 });
    invoke.mockResolvedValue({ data: null, error: new FunctionsHttpError(response) });
    const outcome = vi.fn();
    void checkLibraryBatch(2).then(
      () => outcome("resolved"),
      (error: unknown) => outcome(error instanceof Error ? error.message : error),
    );
    await vi.advanceTimersByTimeAsync(9_999);
    expect(outcome).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toHaveBeenCalledExactlyOnceWith(unavailableMessage);
    expect(invoke.mock.calls[0][1].signal.aborted).toBe(true);
  });
});
