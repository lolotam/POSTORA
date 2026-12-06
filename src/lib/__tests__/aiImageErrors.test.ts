import { describe, expect, it } from "vitest";
import {
  AI_IMAGE_TRIAL_EXHAUSTED,
  AiImageTrialExhaustedError,
  aiImageErrorHadNoResponse,
  aiImageErrorStatus,
  isAiImageTrialExhausted,
  isAiImageTrialExhaustedError,
  readAiImageInvokeError,
} from "../aiImageErrors";

/** What supabase-js throws for a non-2xx reply: a generic message, the Response on context. */
function httpError(body: unknown, status = 422): Error & { context: Response } {
  const error = new Error("Edge Function returned a non-2xx status code") as Error & { context: Response };
  error.context = new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  return error;
}

describe("readAiImageInvokeError", () => {
  it("reads the stable code and message out of the response body", async () => {
    const error = httpError(
      { success: false, error_code: AI_IMAGE_TRIAL_EXHAUSTED, message: "You have used all of your free AI images." },
      403,
    );

    const failure = await readAiImageInvokeError(error);

    expect(failure.status).toBe(403);
    expect(failure.code).toBe(AI_IMAGE_TRIAL_EXHAUSTED);
    expect(failure.message).toBe("You have used all of your free AI images.");
    expect(isAiImageTrialExhausted(failure)).toBe(true);
  });

  it("falls back to the error field when there is no message", async () => {
    const failure = await readAiImageInvokeError(httpError({ error: "Rate limit exceeded" }, 429));

    expect(failure.message).toBe("Rate limit exceeded");
    expect(failure.code).toBeNull();
  });

  it("never shows supabase-js's generic non-2xx text", async () => {
    const failure = await readAiImageInvokeError(httpError({ success: false }, 500));

    expect(failure.message).not.toMatch(/non-2xx/i);
  });

  it("reports no response for a network failure", async () => {
    const failure = await readAiImageInvokeError(new TypeError("Failed to fetch"));

    expect(failure.status).toBeNull();
    expect(failure.code).toBeNull();
    expect(aiImageErrorHadNoResponse(new TypeError("Failed to fetch"))).toBe(true);
  });

  it("treats an answered call as answered", () => {
    expect(aiImageErrorHadNoResponse(httpError({ success: false }, 500))).toBe(false);
    expect(aiImageErrorStatus(httpError({ success: false }, 500))).toBe(500);
  });

  it("survives a body that is not JSON", async () => {
    const failure = await readAiImageInvokeError(httpError("<html>502</html>", 502));

    expect(failure.body).toBeNull();
    expect(failure.code).toBeNull();
    expect(failure.status).toBe(502);
  });

  it("handles values that are not errors", async () => {
    const failure = await readAiImageInvokeError(null);

    expect(failure.status).toBeNull();
    expect(failure.message).toBe("");
  });

  it("leaves the response readable for other handlers", async () => {
    const error = httpError({ error: "x" });
    await readAiImageInvokeError(error);

    expect(await error.context.json()).toEqual({ error: "x" });
  });
});

describe("the spent Free trial", () => {
  it("is a typed error the UI can recognise without reading a message", () => {
    const error = new AiImageTrialExhaustedError("Free AI images used up");

    expect(isAiImageTrialExhaustedError(error)).toBe(true);
    expect(isAiImageTrialExhaustedError(new Error("Free AI images used up"))).toBe(false);
    expect(error.message).toBe("Free AI images used up");
  });
});
