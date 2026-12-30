import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { fetchJsonWithDeadline, fetchTextWithDeadline, fetchWithTimeout } from "./request-timeout.ts";

Deno.test("fetchWithTimeout aborts a stalled Meta request", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;

  try {
    await assertRejects(
      () => fetchWithTimeout("https://graph.facebook.com/stalled", {}, 1),
      Error,
      "Request timed out",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("stalled injected fetcher with small timeout rejects Request timed out and aborts signal", async () => {
  let capturedInit: RequestInit | undefined;
  const stalledFetcher: typeof fetch = (_url, init) => {
    capturedInit = init;
    return new Promise<Response>(() => {});
  };

  await assertRejects(
    () =>
      fetchWithTimeout(
        "https://api.example.com/stalled",
        { method: "POST" },
        10,
        stalledFetcher,
      ),
    Error,
    "Request timed out",
  );

  assertEquals(capturedInit?.signal?.aborted, true);
});

Deno.test("fetchTextWithDeadline cancels stalled body stream on timeout", async () => {
  let cancelled = false;
  const stalledFetcher: typeof fetch = () => {
    const stream = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    return Promise.resolve(new Response(stream, { status: 200 }));
  };

  await assertRejects(
    () => fetchTextWithDeadline("https://api.example.com/stalled-body", {}, 25, stalledFetcher),
    Error,
    "Request timed out",
  );
  assertEquals(cancelled, true);
});

Deno.test("fetchTextWithDeadline cancels late response body when injected fetch ignores abort", async () => {
  const lateResponse = Promise.withResolvers<Response>();
  let cancelled = false;
  const stream = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });

  await assertRejects(
    () => fetchTextWithDeadline("https://api.example.com/late-body", {}, 10, () => lateResponse.promise),
    Error,
    "Request timed out",
  );

  lateResponse.resolve(new Response(stream));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assertEquals(cancelled, true);
});

Deno.test("fetchTextWithDeadline rejects Content-Length over maxBytes before reading body", async () => {
  let pulled = false;
  let cancelled = false;
  const largeHeaderFetcher: typeof fetch = () => {
    const stream = new ReadableStream(
      {
        pull() {
          pulled = true;
        },
        cancel() {
          cancelled = true;
        },
      },
      new CountQueuingStrategy({ highWaterMark: 0 }),
    );
    return Promise.resolve(
      new Response(stream, {
        status: 200,
        headers: { "content-length": "11" },
      }),
    );
  };

  await assertRejects(
    () =>
      fetchTextWithDeadline(
        "https://api.example.com/too-big-header",
        {},
        500,
        largeHeaderFetcher,
        { maxBytes: 10 },
      ),
    Error,
    "exceeded byte limit",
  );
  assertEquals(pulled, false);
  assertEquals(cancelled, true);
});

Deno.test("fetchTextWithDeadline rejects streamed overflow without Content-Length and does not hang on cancel", async () => {
  let cancelCalled = false;
  const streamingOverflowFetcher: typeof fetch = () => {
    let chunksSent = 0;
    const stream = new ReadableStream({
      pull(controller) {
        chunksSent++;
        controller.enqueue(new Uint8Array([97, 98, 99, 100, 101, 102]));
        if (chunksSent >= 3) {
          controller.close();
        }
      },
      cancel() {
        cancelCalled = true;
        return new Promise<void>(() => {});
      },
    });
    return Promise.resolve(new Response(stream, { status: 200 }));
  };

  await assertRejects(
    () =>
      fetchTextWithDeadline(
        "https://api.example.com/stream-overflow",
        {},
        500,
        streamingOverflowFetcher,
        { maxBytes: 10 },
      ),
    Error,
    "exceeded byte limit",
  );
  assertEquals(cancelCalled, true);
});

Deno.test("fetchTextWithDeadline and fetchJsonWithDeadline accept exact maxBytes boundary", async () => {
  const payload = JSON.stringify({ ok: true });
  const boundaryBytes = new TextEncoder().encode(payload).byteLength;
  const exactFetcher: typeof fetch = () =>
    Promise.resolve(
      new Response(payload, {
        status: 200,
        headers: { "content-length": String(boundaryBytes) },
      }),
    );

  const res = await fetchJsonWithDeadline(
    "https://api.example.com/exact",
    500,
    {},
    exactFetcher,
    { maxBytes: boundaryBytes },
  );
  assertEquals(res.data, { ok: true });
});
