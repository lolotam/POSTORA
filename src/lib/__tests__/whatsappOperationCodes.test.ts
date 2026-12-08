import { afterEach, describe, expect, it, vi } from "vitest";
import {
  REFUSAL_BODY_TIMEOUT_MS,
  WHATSAPP_DIRECT_QR_ACCOUNT_NOT_FOUND,
  isDirectQrAccountNotFoundError,
  readBridgeRefusalCode,
  readEdgeRefusalCode,
} from "@/lib/whatsappOperationCodes";

function makeRefusalError(response: Response): Error & { context: Response } {
  return Object.assign(new Error("Edge Function returned a non-2xx status code"), {
    context: response,
  });
}

function makeStalledResponse(status = 409): Response {
  const response = new Response(null, { status });
  vi.spyOn(response, "clone").mockReturnValue({
    json: () => new Promise<never>(() => {}),
  } as unknown as Response);
  return response;
}

describe("whatsappOperationCodes", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    [
      "reads code field from refused bridge response",
      {
        error: makeRefusalError(
          new Response(JSON.stringify({ code: "account_operation_in_progress", error: "ignored" }), { status: 409 }),
        ),
      },
      "account_operation_in_progress",
    ],
    [
      "falls back to error field from refused bridge response when code is absent",
      {
        error: makeRefusalError(
          new Response(JSON.stringify({ error: "account_operation_in_progress" }), { status: 409 }),
        ),
      },
      "account_operation_in_progress",
    ],
    [
      "falls back to data.error when error has no JSON body",
      {
        data: { error: "reconnect_failed" },
        error: makeRefusalError(new Response("<html>bad gateway</html>", { status: 502 })),
      },
      "reconnect_failed",
    ],
  ])("readBridgeRefusalCode %s", async (_label, outcome, expected) => {
    await expect(readBridgeRefusalCode(outcome)).resolves.toBe(expected);
  });

  it("readBridgeRefusalCode returns null after REFUSAL_BODY_TIMEOUT_MS when the response body stalls", async () => {
    vi.useFakeTimers();
    const pending = readBridgeRefusalCode({
      data: null,
      error: makeRefusalError(makeStalledResponse()),
    });

    await vi.advanceTimersByTimeAsync(REFUSAL_BODY_TIMEOUT_MS);

    await expect(pending).resolves.toBeNull();
  });

  it("readEdgeRefusalCode returns null after REFUSAL_BODY_TIMEOUT_MS when the response body stalls", async () => {
    vi.useFakeTimers();
    const pending = readEdgeRefusalCode(makeRefusalError(makeStalledResponse()));

    await vi.advanceTimersByTimeAsync(REFUSAL_BODY_TIMEOUT_MS);

    await expect(pending).resolves.toBeNull();
  });

  it("readEdgeRefusalCode ignores error prose and returns only the code field", async () => {
    const error = makeRefusalError(
      new Response(JSON.stringify({ error: "Something failed", code: "workspace_missing" }), { status: 409 }),
    );
    await expect(readEdgeRefusalCode(error)).resolves.toBe("workspace_missing");
  });

  it("cancels a real ReadableStream refusal body on timeout without cloning/teeing it", async () => {
    vi.useFakeTimers();
    const cancelSpy = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        // Leave the stream open indefinitely without enqueuing or closing.
        return new Promise<void>(() => {});
      },
      cancel(reason) {
        cancelSpy(reason);
      },
    });
    const stalledResponse = new Response(stream, { status: 502 });
    const cloneSpy = vi.spyOn(stalledResponse, "clone");

    const pending = readBridgeRefusalCode({
      data: null,
      error: makeRefusalError(stalledResponse),
    });

    await vi.advanceTimersByTimeAsync(REFUSAL_BODY_TIMEOUT_MS);

    await expect(pending).resolves.toBeNull();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(cloneSpy).not.toHaveBeenCalled();
  });

  it("cancels a real ReadableStream refusal body immediately when the caller signal aborts", async () => {
    const cancelSpy = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {});
      },
      cancel(reason) {
        cancelSpy(reason);
      },
    });
    const stalledResponse = new Response(stream, { status: 409 });
    const cloneSpy = vi.spyOn(stalledResponse, "clone");
    const controller = new AbortController();

    const pending = readEdgeRefusalCode(makeRefusalError(stalledResponse), {
      signal: controller.signal,
    });

    controller.abort();

    await expect(pending).resolves.toBeNull();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(cloneSpy).not.toHaveBeenCalled();
  });

  it("reads a multi-chunk real ReadableStream refusal body directly without cloning", async () => {
    const encoder = new TextEncoder();
    const payload = JSON.stringify({ code: "account_operation_in_progress", error: "busy" });
    const splitAt = Math.floor(payload.length / 2);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(payload.slice(0, splitAt)));
        controller.enqueue(encoder.encode(payload.slice(splitAt)));
        controller.close();
      },
    });
    const response = new Response(stream, { status: 409 });
    const cloneSpy = vi.spyOn(response, "clone");

    await expect(readBridgeRefusalCode({ data: null, error: makeRefusalError(response) })).resolves.toBe(
      "account_operation_in_progress",
    );
    expect(cloneSpy).not.toHaveBeenCalled();
  });

  it.each([
    [
      "matches 404 with missing Direct QR account text",
      404,
      { error: WHATSAPP_DIRECT_QR_ACCOUNT_NOT_FOUND },
      true,
      true,
    ],
    [
      "ignores unrelated 404 body text",
      404,
      { error: "Not Found" },
      false,
      true,
    ],
    [
      "ignores non-404 status carrying the same text without reading body",
      500,
      { error: WHATSAPP_DIRECT_QR_ACCOUNT_NOT_FOUND },
      false,
      false,
    ],
  ])(
    "isDirectQrAccountNotFoundError %s",
    async (_label, status, payload, expected, expectsBodyRead) => {
      const response = new Response(JSON.stringify(payload), { status });
      await expect(
        isDirectQrAccountNotFoundError({ data: null, error: makeRefusalError(response) }),
      ).resolves.toBe(expected);
      expect(response.bodyUsed).toBe(expectsBodyRead);
    },
  );
});
