import { afterEach, describe, expect, it, vi } from "vitest";
import {
  REFUSAL_BODY_TIMEOUT_MS,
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
});
