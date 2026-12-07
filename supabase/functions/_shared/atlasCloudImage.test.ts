import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { checkAtlasJob, pollAtlasJob, submitAtlasJob, type AtlasCheckResult } from "./atlasCloudImage.ts";

type Call = { url: string; method: string; auth: string | null; body: unknown };

/** A fake AtlasCloud: `submit` answers the POST, `polls` answer the GETs in order (the last repeats). */
function fakeAtlas(submit: () => Response | Promise<Response>, polls: Array<() => Response | Promise<Response>> = []) {
  const calls: Call[] = [];
  let pollIndex = 0;
  const fetchFn = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, method: init?.method ?? "GET", auth: headers.get("authorization"), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (init?.method === "POST") return Promise.resolve(submit());
    const poll = polls[Math.min(pollIndex++, polls.length - 1)];
    return Promise.resolve(poll());
  }) as typeof fetch;
  return { fetchFn, calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const submitted = () => json({ code: 200, data: { id: "pred-1" } });
const pending = () => json({ data: { status: "processing" } });
const completed = (output: unknown = "https://cdn.atlascloud.ai/out.png") => () => json({ data: { status: "completed", outputs: [output] } });

const base = { apiKey: "test-key" };

Deno.test("submit sends the body with the bearer key and returns the prediction id", async () => {
  const { fetchFn, calls } = fakeAtlas(submitted);
  const result = await submitAtlasJob({ ...base, body: { model: "m", image: "https://x/y.png" }, fetchFn });
  assertEquals(result, { ok: true, predictionId: "pred-1" });
  assertEquals(calls[0], {
    url: "https://api.atlascloud.ai/api/v1/model/generateImage",
    method: "POST",
    auth: "Bearer test-key",
    body: { model: "m", image: "https://x/y.png" },
  });
});

Deno.test("submit: an exhausted balance or a refused key is the operator's problem, answered as 503", async () => {
  const answers = [
    () => new Response("insufficient_balance", { status: 402 }),
    () => json({ message: "Insufficient balance" }, 400),
    () => new Response("bad key", { status: 401 }),
    () => json({ code: 400, message: "Not enough credit" }),
  ];
  for (const answer of answers) {
    const result = await submitAtlasJob({ ...base, body: {}, fetchFn: fakeAtlas(answer).fetchFn });
    assertEquals(result.ok === false && [result.kind, result.httpStatus], ["provider_rejected", 503]);
  }
});

Deno.test("submit: a rate limit is passed on as 429", async () => {
  const limited = await submitAtlasJob({ ...base, body: {}, fetchFn: fakeAtlas(() => new Response("slow down", { status: 429 })).fetchFn });
  assertEquals(limited.ok === false && [limited.kind, limited.httpStatus], ["rate_limited", 429]);
});

Deno.test("submit: a 2xx without an id and without an error code is unconfirmed, not a definite failure", async () => {
  // The provider answered 2xx but said nothing about the job, so it may have
  // accepted and billed it: the outcome is unknown, not a refusal.
  const answers = [
    () => json({ code: 200, data: {} }),
    () => json({ data: {} }),
    () => json({}),
    () => json({ data: { id: "" } }),
    () => new Response("<html>ok</html>", { status: 200 }),
  ];
  for (const answer of answers) {
    const result = await submitAtlasJob({ ...base, body: {}, fetchFn: fakeAtlas(answer).fetchFn });
    assertEquals(result.ok === false && [result.kind, result.httpStatus], ["unconfirmed", 502], String(answer));
  }
});

Deno.test("submit: an explicit error code stays a definite failure", async () => {
  for (const code of [400, 401, 403, 500]) {
    const result = await submitAtlasJob({ ...base, body: {}, fetchFn: fakeAtlas(() => json({ code, message: "the model is not available" })).fetchFn });
    assertEquals(result.ok === false && [result.kind, result.httpStatus], ["bad_response", 502], String(code));
  }
});

Deno.test("submit: a balance message stays a definite rejection", async () => {
  for (const body of [{ code: 200, message: "Insufficient balance" }, { message: "not enough credit" }, { code: 400, message: "Insufficient balance" }]) {
    const result = await submitAtlasJob({ ...base, body: {}, fetchFn: fakeAtlas(() => json(body)).fetchFn });
    assertEquals(result.ok === false && [result.kind, result.httpStatus], ["provider_rejected", 503], JSON.stringify(body));
  }
});

Deno.test("submit: our own deadline is a 504", async () => {
  const timedOut = ["Request timed out", "The signal has been aborted"].map((message) => (() => Promise.reject(new Error(message))) as typeof fetch);
  for (const fetchFn of timedOut) {
    const result = await submitAtlasJob({ ...base, body: {}, fetchFn });
    assertEquals(result.ok === false && [result.kind, result.httpStatus], ["timeout", 504]);
  }
  const abort = (() => Promise.reject(new DOMException("aborted", "AbortError"))) as typeof fetch;
  const aborted = await submitAtlasJob({ ...base, body: {}, fetchFn: abort });
  assertEquals(aborted.ok === false && [aborted.kind, aborted.httpStatus], ["timeout", 504]);
});

Deno.test("submit: a connection that broke after the request was sent is unconfirmed, not a failure", async () => {
  // The provider may have accepted and billed the job before the connection
  // broke, so the caller must not fall through to another provider.
  for (const message of ["connection refused", "connection reset by peer", "socket hang up"]) {
    const down = (() => Promise.reject(new Error(message))) as typeof fetch;
    const result = await submitAtlasJob({ ...base, body: {}, fetchFn: down });
    assertEquals(result.ok === false && [result.kind, result.httpStatus], ["unconfirmed", 502], message);
  }
});

Deno.test("submit: a 5xx and a 408 are unconfirmed, because neither says the job was not started", async () => {
  for (const status of [500, 502, 503, 504]) {
    const result = await submitAtlasJob({ ...base, body: {}, fetchFn: fakeAtlas(() => new Response("oops", { status })).fetchFn });
    assertEquals(result.ok === false && [result.kind, result.httpStatus], ["unconfirmed", 502], String(status));
  }
  const timedOut = await submitAtlasJob({ ...base, body: {}, fetchFn: fakeAtlas(() => new Response("too slow", { status: 408 })).fetchFn });
  assertEquals(timedOut.ok === false && [timedOut.kind, timedOut.httpStatus], ["unconfirmed", 502]);
});

Deno.test("check: pending, done, and a failed prediction (the reason stays in the detail)", async () => {
  const check = (answer: () => Response) => checkAtlasJob({ ...base, predictionId: "pred-1", fetchFn: fakeAtlas(submitted, [answer]).fetchFn });
  assertEquals(await check(pending), { ok: true, state: "pending" });
  assertEquals(await check(completed()), { ok: true, state: "done", outputKind: "url", outputUrl: "https://cdn.atlascloud.ai/out.png" });
  const failed = await check(() => json({ data: { status: "failed", error: "unsupported image" } }));
  assertEquals(failed.ok === false && [failed.kind, failed.httpStatus, failed.detail.includes("unsupported image")], ["failed", 502, true]);
});

Deno.test("check: an output that may not be used is unconfirmed, never a definite failure", async () => {
  // The job finished, so it was billed: an output we may not fetch or hand
  // over must not read as a definite failure.
  for (const output of [
    "http://cdn.atlascloud.ai/out.png",
    "https://",
    "not a url",
    "/relative/out.png",
    42,
    null,
    "https://elsewhere.example/out.png",
    "https://127.0.0.1/out.png",
    "https://[::1]/out.png",
    "https://localhost/out.png",
    "https://10.0.0.5/out.png",
  ]) {
    const result = await checkAtlasJob({ ...base, predictionId: "p", fetchFn: fakeAtlas(submitted, [completed(output)]).fetchFn });
    assertEquals(result.ok === false && [result.kind, result.httpStatus], ["unconfirmed", 502], String(output));
  }
});

/**
 * A tiny 1x1 PNG, the smallest payload that still carries real image bytes.
 */
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** The base64 of the given text, so a refusal case can be built from real bytes. */
const base64Of = (text: string): string => btoa(text);

Deno.test("check: an inline image is accepted, and its type comes from its bytes", async () => {
  const result = await checkAtlasJob({
    ...base,
    predictionId: "p",
    expectBase64: true,
    fetchFn: fakeAtlas(submitted, [completed(`data:image/jpeg;base64,${PNG_BASE64}`)]).fetchFn,
  });
  // The provider announced JPEG, but the bytes are PNG: the bytes decide.
  assertEquals(result, {
    ok: true,
    state: "done",
    outputKind: "base64",
    outputBase64: PNG_BASE64,
    outputMime: "image/png",
  });
});

Deno.test("check: an inline payload that is not an image is refused", async () => {
  const refusals: Array<[string, string]> = [
    ["text/html", `data:text/html;base64,${base64Of("<html>not an image</html>")}`],
    ["image/svg+xml", `data:image/svg+xml;base64,${base64Of("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>")}`],
    ["no prefix at all", base64Of("just some text that is not an image at all")],
  ];
  for (const [label, output] of refusals) {
    const result = await checkAtlasJob({
      ...base,
      predictionId: "p",
      expectBase64: true,
      fetchFn: fakeAtlas(submitted, [completed(output)]).fetchFn,
    });
    // The job was billed, so a payload we may not hand over is an unknown
    // outcome, never a definite failure.
    assertEquals(result.ok === false && [result.kind, result.httpStatus], ["unconfirmed", 502], label);
  }
});

Deno.test("check: an inline payload over the output limit is refused before it is decoded", async () => {
  // A payload far larger than the 40 MB output cap must be refused on its
  // length alone: decoding it first would spend the memory it is meant to
  // protect.
  const huge = "A".repeat(60 * 1024 * 1024);
  const result = await checkAtlasJob({
    ...base,
    predictionId: "p",
    expectBase64: true,
    fetchFn: fakeAtlas(submitted, [completed(`data:image/png;base64,${huge}`)]).fetchFn,
  });
  assertEquals(result.ok === false && [result.kind, result.httpStatus], ["unconfirmed", 502]);
});

Deno.test("check: an output on an Atlas host is used", async () => {
  for (const output of [
    "https://cdn.atlascloud.ai/out.png",
    "https://atlascloud.ai/out.png",
    "https://images.cdn.atlascloud.ai/a/b.png",
  ]) {
    const result = await checkAtlasJob({ ...base, predictionId: "p", fetchFn: fakeAtlas(submitted, [completed(output)]).fetchFn });
    assertEquals(result.ok === true && result.state === "done" && result.outputKind === "url" && result.outputUrl, output, String(output));
  }
});

Deno.test("check: an output in the Atlas media bucket on Alibaba OSS is used", async () => {
  // The host came from a live response on 2026-12-06.
  const live = "https://atlas-media.oss-us-west-1.aliyuncs.com/assetd-history/v1/20261206/8f1c2b3d-4e5a-6b7c-8d9e-0a1b2c3d4e5f.png";
  for (const output of [
    live,
    "https://atlas-media.oss-eu-central-1.aliyuncs.com/assetd-history/v1/abc.png",
  ]) {
    const result = await checkAtlasJob({ ...base, predictionId: "p", fetchFn: fakeAtlas(submitted, [completed(output)]).fetchFn });
    assertEquals(result.ok === true && result.state === "done" && result.outputKind === "url" && result.outputUrl, output, String(output));
  }
});

Deno.test("check: an output in the Seedream bucket on Volcengine TOS is used", async () => {
  // The host came from a live response on 2026-12-06.
  const live = "https://ark-acg-ap-southeast-1.tos-ap-southeast-1.volces.com/image/20261206/8f1c2b3d-4e5a-6b7c-8d9e-0a1b2c3d4e5f.png";
  for (const output of [
    live,
    "https://ark-acg-eu-west-1.tos-eu-west-1.volces.com/image/abc.png",
  ]) {
    const result = await checkAtlasJob({ ...base, predictionId: "p", fetchFn: fakeAtlas(submitted, [completed(output)]).fetchFn });
    assertEquals(result.ok === true && result.state === "done" && result.outputKind === "url" && result.outputUrl, output, String(output));
  }
});

Deno.test("check: another Volcengine host is refused, only the Seedream bucket is allowed", async () => {
  for (const output of [
    "https://evil.volces.com/out.png",
    // The bucket name and the TOS endpoint must name the SAME region: a
    // mismatch is another bucket, not this one.
    "https://ark-acg-ap-southeast-1.tos-eu-west-1.volces.com/out.png",
    "https://ark-acg-eu-west-1.tos-ap-southeast-1.volces.com/out.png",
    "https://ark-acg-x.tos-y.volces.com.evil.com/out.png",
    "https://ark-acg-x.tos-y.volces.com.cn/out.png",
    "https://volces.com/out.png",
    "http://ark-acg-ap-southeast-1.tos-ap-southeast-1.volces.com/out.png",
  ]) {
    const result = await checkAtlasJob({ ...base, predictionId: "p", fetchFn: fakeAtlas(submitted, [completed(output)]).fetchFn });
    assertEquals(result.ok === false && [result.kind, result.httpStatus], ["unconfirmed", 502], String(output));
  }
});

Deno.test("check: another Alibaba OSS host is refused, only the Atlas media bucket is allowed", async () => {
  for (const output of [
    "https://evil.aliyuncs.com/out.png",
    "https://atlas-media-evil.oss-us-west-1.aliyuncs.com/out.png",
    "https://atlas-media.oss-us-west-1.aliyuncs.com.evil.com/out.png",
    "http://atlas-media.oss-us-west-1.aliyuncs.com/out.png",
  ]) {
    const result = await checkAtlasJob({ ...base, predictionId: "p", fetchFn: fakeAtlas(submitted, [completed(output)]).fetchFn });
    assertEquals(result.ok === false && [result.kind, result.httpStatus], ["unconfirmed", 502], String(output));
  }
});

Deno.test("check: a refused key is final at once; a missing prediction is an unknown outcome", async () => {
  const check = (status: number) =>
    checkAtlasJob({ ...base, predictionId: "p", fetchFn: fakeAtlas(submitted, [() => new Response("no", { status })]).fetchFn });
  for (const status of [401, 402, 403]) {
    const result = await check(status);
    assertEquals(result.ok === false && [result.kind, result.httpStatus], ["provider_rejected", 503], String(status));
  }
  // A 404 says the prediction is gone: the job may still be running and
  // billing, so it is not a definite failure.
  const missing = await check(404);
  assertEquals(missing.ok === false && [missing.kind, missing.httpStatus], ["unconfirmed", 502]);
});

Deno.test("check: a server error or a network failure is transient, so it reads as pending", async () => {
  assertEquals(
    await checkAtlasJob({ ...base, predictionId: "p", fetchFn: fakeAtlas(submitted, [() => new Response("oops", { status: 503 })]).fetchFn }),
    { ok: true, state: "pending" },
  );
  const down = (() => Promise.reject(new Error("reset"))) as typeof fetch;
  assertEquals(await checkAtlasJob({ ...base, predictionId: "p", fetchFn: down }), { ok: true, state: "pending" });
});

Deno.test("check: a 429 only throttles our status query, so the paid job stays pending (submit still treats 429 as final)", async () => {
  const throttled = () => new Response("slow down", { status: 429 });
  assertEquals(await checkAtlasJob({ ...base, predictionId: "p", fetchFn: fakeAtlas(submitted, [throttled]).fetchFn }), { ok: true, state: "pending" });
  const alsoWithBalanceWords = () => new Response("insufficient balance, slow down", { status: 429 });
  assertEquals(await checkAtlasJob({ ...base, predictionId: "p", fetchFn: fakeAtlas(submitted, [alsoWithBalanceWords]).fetchFn }), { ok: true, state: "pending" });
});

Deno.test("check: a 5xx stays transient even when its page mentions a balance (load balancer), while a 4xx about credit is final", async () => {
  for (const status of [500, 502, 503, 504]) {
    const page = () => new Response("<html>502 Bad Gateway - load balancer error</html>", { status });
    assertEquals(await checkAtlasJob({ ...base, predictionId: "p", fetchFn: fakeAtlas(submitted, [page]).fetchFn }), { ok: true, state: "pending" }, String(status));
  }
  const credit = await checkAtlasJob({ ...base, predictionId: "p", fetchFn: fakeAtlas(submitted, [() => new Response("not enough credit", { status: 400 })]).fetchFn });
  assertEquals(credit.ok === false && credit.kind, "provider_rejected");
});

Deno.test("submit: a 5xx page that mentions a load balancer is unconfirmed, not an operator rejection", async () => {
  const result = await submitAtlasJob({ ...base, body: {}, fetchFn: fakeAtlas(() => new Response("load balancer error", { status: 502 })).fetchFn });
  assertEquals(result.ok === false && [result.kind, result.httpStatus], ["unconfirmed", 502]);
});

Deno.test("check: a 200 that is not a prediction (bad JSON, no data, no string status) is unconfirmed; an unknown status stays pending", async () => {
  const answers: Array<() => Response> = [
    () => new Response("<html>not json</html>", { status: 200 }),
    () => json({}),
    () => json({ data: null }),
    () => json({ data: {} }),
    () => json({ data: { status: 7 } }),
    () => json({ data: { status: null } }),
  ];
  for (const answer of answers) {
    const result = await checkAtlasJob({ ...base, predictionId: "p", fetchFn: fakeAtlas(submitted, [answer]).fetchFn });
    assertEquals(result.ok === false && [result.kind, result.httpStatus], ["unconfirmed", 502]);
  }
  const unknown = () => json({ data: { status: "warming_up" } });
  assertEquals(await checkAtlasJob({ ...base, predictionId: "p", fetchFn: fakeAtlas(submitted, [unknown]).fetchFn }), { ok: true, state: "pending" });
});

/** A clock the fake `sleep` advances, so the polling deadline is exercised without waiting. */
function fakeClock() {
  let now = 1_000_000;
  const sleeps: number[] = [];
  return {
    now: () => now,
    /** Time passing outside `sleep`, e.g. a slow provider request. */
    advance: (ms: number) => {
      now += ms;
    },
    sleep: (ms: number) => {
      sleeps.push(ms);
      now += ms;
      return Promise.resolve();
    },
    sleeps,
  };
}

Deno.test("poll: keeps checking until the prediction is done", async () => {
  const clock = fakeClock();
  const { fetchFn, calls } = fakeAtlas(submitted, [pending, pending, completed()]);
  const result = await pollAtlasJob({ ...base, predictionId: "pred-1", fetchFn, deadline: clock.now() + 30_000, now: clock.now, sleep: clock.sleep });
  assertEquals(result, { ok: true, state: "done", outputKind: "url", outputUrl: "https://cdn.atlascloud.ai/out.png" });
  assertEquals(calls.length, 3);
  assertEquals(calls[0].url, "https://api.atlascloud.ai/api/v1/model/prediction/pred-1");
});

Deno.test("poll: at the deadline a running job is still pending, never a timeout failure", async () => {
  const clock = fakeClock();
  const { fetchFn, calls } = fakeAtlas(submitted, [pending]);
  const result = await pollAtlasJob({ ...base, predictionId: "p", fetchFn, deadline: clock.now() + 5_000, intervalMs: 2_000, now: clock.now, sleep: clock.sleep });
  assertEquals(result, { ok: true, state: "pending" });
  assertEquals(clock.sleeps, [2_000, 2_000, 1_000]); // the last wait is cut to the deadline
  assertEquals(calls.length, 3); // no request starts once the deadline has been reached
});

Deno.test("poll: a deadline that has already passed makes no request at all", async () => {
  const clock = fakeClock();
  const { fetchFn, calls } = fakeAtlas(submitted, [completed()]);
  const result = await pollAtlasJob({ ...base, predictionId: "p", fetchFn, deadline: clock.now(), now: clock.now, sleep: clock.sleep });
  assertEquals(result, { ok: true, state: "pending" });
  assertEquals(calls.length, 0);
  assertEquals(clock.sleeps, []);
});

Deno.test("poll: a slow request that runs past the deadline is the last one; there is no further wait or request", async () => {
  const clock = fakeClock();
  const slowPending = () => {
    clock.advance(12_000); // the provider answered, but only after 12 s
    return pending();
  };
  const { fetchFn, calls } = fakeAtlas(submitted, [slowPending]);
  const result = await pollAtlasJob({ ...base, predictionId: "p", fetchFn, deadline: clock.now() + 10_000, intervalMs: 2_000, now: clock.now, sleep: clock.sleep });
  assertEquals(result, { ok: true, state: "pending" });
  assertEquals(calls.length, 1);
  assertEquals(clock.sleeps, []); // no polling wait after the deadline passed
});

Deno.test("poll: a refused key ends the loop on the first answer instead of retrying until the deadline", async () => {
  const clock = fakeClock();
  const { fetchFn, calls } = fakeAtlas(submitted, [() => new Response("no", { status: 401 })]);
  const result: AtlasCheckResult = await pollAtlasJob({ ...base, predictionId: "p", fetchFn, deadline: clock.now() + 30_000, now: clock.now, sleep: clock.sleep });
  assertEquals(result.ok === false && result.kind, "provider_rejected");
  assertEquals(calls.length, 1);
  assertEquals(clock.sleeps, []);
});

Deno.test("poll: transient errors are retried within the deadline", async () => {
  const clock = fakeClock();
  const flaky = () => new Response("oops", { status: 500 });
  const { fetchFn } = fakeAtlas(submitted, [flaky, flaky, completed()]);
  const result = await pollAtlasJob({ ...base, predictionId: "p", fetchFn, deadline: clock.now() + 30_000, now: clock.now, sleep: clock.sleep });
  assertEquals(result.ok && result.state, "done");
});

/** Headers arrive at once; the body never finishes until the request is aborted. */
function stalledBody(status = 200): Response {
  return new Response(new ReadableStream<Uint8Array>({ start() {} }), { status, headers: { "content-type": "application/json" } });
}

Deno.test("submit and check: the timeout covers a body that stalls after its headers", async () => {
  const stalled = fakeAtlas(() => stalledBody(), [() => stalledBody()]);
  const started = Date.now();
  const submit = await submitAtlasJob({ ...base, body: { model: "m" }, fetchFn: stalled.fetchFn, requestTimeoutMs: 50 });
  assertEquals(submit.ok ? "ok" : submit.kind, "timeout");
  const check = await checkAtlasJob({ ...base, predictionId: "pred-1", fetchFn: stalled.fetchFn, requestTimeoutMs: 50 });
  assertEquals(check, { ok: true, state: "pending" });
  assertEquals(Date.now() - started < 2_000, true);
});
