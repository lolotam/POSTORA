/**
 * AtlasCloud image models (upscaler, background remover). A job is submitted once and then
 * checked, either in a short bounded loop inside the request that submitted it or by a later
 * request that holds the prediction id:
 *   POST  https://api.atlascloud.ai/api/v1/model/generateImage   -> data.id
 *   GET   https://api.atlascloud.ai/api/v1/model/prediction/{id} -> data.status, data.outputs[0]
 *
 * Failures are classified here, once, so the HTTP adapters answer consistently and never
 * relay provider text to the caller (`detail` is for the log only).
 *
 * THE ONE RULE: a job that may have been billed is never a definite failure.
 * Only a CONFIRMED rejection (a 4xx that says the request was refused, or a
 * body with an explicit error code) may end the job; everything else that does
 * not say whether the job was started is "unconfirmed", and the caller must
 * not fall through to another provider for it.
 */


import { decodeBase64Image, MAX_OUTPUT_BYTES } from "./aiImageIo.ts";

const ATLAS_MODEL_API = "https://api.atlascloud.ai/api/v1/model";
/** Longest one provider request may take; callers budget their deadlines around it. */
export const ATLAS_REQUEST_TIMEOUT_MS = 10_000;

export type AtlasFailureKind =
  | "provider_rejected" // our key or balance was refused: an operator problem, not the caller's
  | "rate_limited"
  | "timeout"
  | "failed"
  | "bad_response"
  // The provider may have accepted and billed the job without saying so: the
  // outcome is unknown rather than a failure. Callers must not fall back to
  // another provider, because that would bill a second image.
  //
  // It covers every answer that does not say whether the job was started: a
  // 5xx, a 408, a connection that broke after the request was sent, a 2xx
  // without a prediction id, and a prediction that cannot be read.
  | "unconfirmed";

export interface AtlasFailure {
  ok: false;
  kind: AtlasFailureKind;
  /** What we answer our own caller. */
  httpStatus: number;
  detail: string;
}

export type AtlasSubmitResult = { ok: true; predictionId: string } | AtlasFailure;

/**
 * A finished job carries exactly one output: a URL to fetch, or the image
 * itself. The two are different shapes on purpose, so a caller cannot read an
 * output that is not there: the old optional bag allowed a "done" answer with
 * neither, and every consumer had to re-check it by hand.
 */
export type AtlasCheckResult =
  | { ok: true; state: "pending" }
  | { ok: true; state: "done"; outputKind: "url"; outputUrl: string }
  | { ok: true; state: "done"; outputKind: "base64"; outputBase64: string; outputMime: string }
  | AtlasFailure;

interface CallOptions {
  apiKey: string;
  fetchFn?: typeof fetch;
  requestTimeoutMs?: number;
  /**
   * The request asked for a base64 output, so an output that is not a URL is
   * the image itself and no download is needed.
   */
  expectBase64?: boolean;
}

const STATUS_FOR_KIND: Record<AtlasFailureKind, number> = {
  provider_rejected: 503,
  rate_limited: 429,
  timeout: 504,
  failed: 502,
  bad_response: 502,
  unconfirmed: 502,
};

function failure(kind: AtlasFailureKind, detail: string): AtlasFailure {
  return { ok: false, kind, httpStatus: STATUS_FOR_KIND[kind], detail };
}

const BALANCE_WORDS = /insufficient[_ ]balance|balance|credit/i;
const FAILED_STATES = new Set(["failed", "error", "canceled", "cancelled"]);
const DONE_STATES = new Set(["completed", "succeeded"]);

/** The abort `fetchBody` raises, or a platform timeout/abort error. */
function isTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.name === "TimeoutError" || /timed out|aborted/i.test(error.message);
}

/**
 * A connection that broke after the request was sent.
 *
 * The provider may have accepted and billed the job before the connection
 * broke, so the outcome is unknown: the caller must not fall back to another
 * provider, because that would bill a second image for the same request.
 *
 * Our own deadline is the one exception: it is a deadline, not a broken
 * connection, and it keeps its own kind so the HTTP adapters can answer 504.
 */
function networkFailure(step: string, error: unknown): AtlasFailure {
  const detail = `${step}: ${error instanceof Error ? error.message : String(error)}`;
  return failure(isTimeout(error) ? "timeout" : "unconfirmed", detail);
}

/**
 * A CONFIRMED rejection: the provider refused the request, so no job was
 * started and nothing was billed. Only a confirmed rejection may fall through
 * to another provider.
 *
 * Every status >= 500 is transient here, whatever its body says (a gateway
 * page about its "load balancer" is not a balance problem); the balance words
 * only count in a 4xx answer.
 *
 * A 408 is not a confirmed rejection: the provider's own timeout says nothing
 * about whether it started the job. A 429 IS one: the provider states that it
 * refused to take the request at all.
 */
function confirmedRejection(status: number, text: string): AtlasFailure | null {
  if (status < 400 || status >= 500) return null;
  if (status === 408) return null;
  const detail = `HTTP ${status}: ${text.slice(0, 300)}`;
  if (status === 401 || status === 402 || status === 403 || BALANCE_WORDS.test(text)) return failure("provider_rejected", detail);
  if (status === 429) return failure("rate_limited", detail);
  return failure("failed", detail);
}

/**
 * The hosts an AtlasCloud output may live on.
 *
 * The provider serves its results from its own domain, so that is the only
 * place an output may come from. The URL is fetched by this runtime and handed
 * to the browser, so a host that is not on the list is refused: it could point
 * anywhere, including the network this service runs in.
 *
 * ONE list, so a new output host is one line. Extend it only with a host
 * AtlasCloud itself documents. The one other output host is Atlas's own
 * media bucket, which has an exact-host rule of its own below.
 */
export const ATLAS_OUTPUT_HOSTS = ["atlascloud.ai"] as const;

/**
 * Atlas's own media bucket on Alibaba OSS, in its own region.
 *
 * The bucket name is fixed ("atlas-media") and the OSS region is not, so the
 * host is matched exactly: atlas-media.oss-<region>.aliyuncs.com. The host
 * came from a live response on 2026-12-06, which served an image from
 * https://atlas-media.oss-us-west-1.aliyuncs.com/assetd-history/v1/.../<id>.png
 *
 * Only this bucket is allowed: the whole *.aliyuncs.com domain is not, and
 * neither is a bucket whose name merely starts with "atlas-media".
 */
const ATLAS_OSS_MEDIA_HOST = /^atlas-media\.oss-[a-z0-9-]+\.aliyuncs\.com$/;

/**
 * Seedream's media bucket on Volcengine TOS (ByteDance's object storage).
 *
 * The bucket is the Ark one ("ark-acg-<region>") and the region appears twice
 * (the TOS endpoint carries it again), so the host is matched exactly:
 * ark-acg-<region>.tos-<region>.volces.com. The host came from a live
 * Seedream response on 2026-12-06, which served an image from
 * https://ark-acg-ap-southeast-1.tos-ap-southeast-1.volces.com/...
 *
 * Only that shape is allowed: the whole volces.com domain is not, and neither
 * is a host that merely starts with it.
 */
const ATLAS_SEEDREAM_HOST = /^ark-acg-([a-z0-9-]+)\.tos-\1\.volces\.com$/;

/** An IP literal is never an Atlas host, and it is what a server-side request forgery would use. */
function isIpLiteral(host: string): boolean {
  // A URL keeps an IPv6 literal in brackets: https://[::1]/x -> "[::1]".
  if (host.startsWith("[")) return true;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/** The loopback and private names that never belong to a public CDN. */
function isPrivateHost(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") ||
    host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa");
}

/**
 * Whether an output host may be used: one of the Atlas hosts, or a subdomain
 * of one, or the Atlas media bucket on Alibaba OSS. Everything else is refused.
 */
export function isAllowedAtlasOutputHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (!host) return false;
  if (isIpLiteral(host) || isPrivateHost(host)) return false;
  // The bucket is matched exactly: one bucket name, any OSS region.
  if (ATLAS_OSS_MEDIA_HOST.test(host)) return true;
  // The Seedream bucket on Volcengine TOS, matched exactly as well.
  if (ATLAS_SEEDREAM_HOST.test(host)) return true;
  return ATLAS_OUTPUT_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

/**
 * The output URL of a finished prediction, or null when it may not be used.
 *
 * https only, on an Atlas host: the URL is fetched by this runtime, so it has
 * to be well formed AND on the list. A refused host is logged, never silently
 * dropped.
 */
function atlasOutputUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !url.hostname) return null;
  if (!isAllowedAtlasOutputHost(url.hostname)) {
    console.warn(JSON.stringify({ event: "atlas_output_host_refused", host: url.hostname }));
    return null;
  }
  return url.toString();
}

interface BodyAnswer {
  ok: boolean;
  status: number;
  text: string;
}

/**
 * One request whose timeout covers reading the body as well as the headers: a provider that
 * answers its headers and then stalls must not carry the request past the caller's budget.
 */
async function fetchBody(url: string, init: RequestInit, timeoutMs: number, fetcher: typeof fetch): Promise<BodyAnswer> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Request timed out"));
    }, timeoutMs);
  });
  const answer = (async () => {
    const response = await fetcher(url, { ...init, signal: controller.signal });
    return { ok: response.ok, status: response.status, text: await response.text() };
  })();
  try {
    return await Promise.race([answer, expired]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function submitAtlasJob(opts: CallOptions & { body: Record<string, unknown> }): Promise<AtlasSubmitResult> {
  let submit: BodyAnswer;
  try {
    submit = await fetchBody(
      `${ATLAS_MODEL_API}/generateImage`,
      { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.apiKey}` }, body: JSON.stringify(opts.body) },
      opts.requestTimeoutMs ?? ATLAS_REQUEST_TIMEOUT_MS,
      opts.fetchFn ?? fetch,
    );
  } catch (error) {
    return networkFailure("submit", error);
  }

  if (!submit.ok) {
    // A confirmed rejection is the only answer that lets the caller move on to
    // another provider: the provider refused, so no job was started.
    const rejection = confirmedRejection(submit.status, submit.text);
    if (rejection) return rejection;
    // Everything else (a 5xx, a 408) says nothing about whether the job was
    // started, so it may have been accepted and billed: the outcome is unknown.
    return failure("unconfirmed", `submit: HTTP ${submit.status}: ${submit.text.slice(0, 300)}`);
  }

  const submitted = parseJson(submit.text) as
    | { code?: unknown; message?: unknown; data?: { id?: unknown } }
    | null;
  const predictionId = typeof submitted?.data?.id === "string" ? submitted.data.id : "";
  const hasId = predictionId.length > 0;
  // An explicit error code is the provider's own verdict: the request was refused.
  const codeIsError = submitted?.code !== undefined && submitted.code !== 200;
  const message = typeof submitted?.message === "string" ? submitted.message : "no prediction id";
  if (hasId && !codeIsError) return { ok: true, predictionId };

  // A balance message is final: the provider refused on its own account, so no
  // job was started and nothing was billed.
  if (BALANCE_WORDS.test(message)) return failure("provider_rejected", `submit: ${message}`);
  // An explicit error code is final too: the provider rejected the request.
  if (codeIsError) return failure("bad_response", `submit: ${message}`);
  // A 2xx without a prediction id and without an error of its own says nothing
  // about the job: the provider may have accepted and billed it. The caller
  // must treat this as an unknown outcome and must not try another provider.
  return failure("unconfirmed", `submit: ${message}`);
}

/**
 * One look at a prediction.
 *
 * A refused key is final at once: the provider will not run the job for a key
 * it refuses. A prediction that cannot be read (a 404, a 200 that is not a
 * prediction at all) is NOT a definite failure: the job may still be running
 * and billing, so it ends as `unconfirmed`. Anything transient reads as
 * "still pending", so the caller's own deadline or retry decides when to give
 * up: a server error, a network failure, and a 429 (that only says this status
 * query was throttled; the paid job keeps running). Only a terminal
 * prediction status that names a failure is a definite failure.
 */
/**
 * A poll answer that is not a prediction status.
 *
 * Only an operator answer is final: a refused key or an empty balance says
 * the provider will not run the job for us. Everything else (a 404, a 408, any
 * other 4xx) says nothing about a job that may still be running and billing,
 * so it ends as `unconfirmed` and the chain must not move on.
 *
 * A server error and a 429 are transient: they only say that this status
 * query failed or was throttled, while the paid job keeps running.
 */
function pollHttpFailure(predictionId: string, status: number, text: string): AtlasCheckResult {
  if (status >= 500) return { ok: true, state: "pending" };
  if (status === 429) return { ok: true, state: "pending" };
  if (status === 401 || status === 402 || status === 403 || BALANCE_WORDS.test(text)) {
    return failure("provider_rejected", `prediction ${predictionId}: HTTP ${status}: ${text.slice(0, 300)}`);
  }
  return failure("unconfirmed", `prediction ${predictionId}: HTTP ${status}: ${text.slice(0, 300)}`);
}

/**
 * The longest base64 payload that can still be an image inside the output
 * limit: base64 costs four characters per three bytes.
 */
const MAX_BASE64_CHARS = Math.ceil((MAX_OUTPUT_BYTES * 4) / 3) + 64;

/**
 * The image itself, when the model answered with base64 instead of a URL.
 *
 * The answer may be a data URL or a bare payload, and it may sit in an object
 * (some models answer with an object per output). A URL is never base64, so a
 * URL falls through to the download path.
 *
 * What the payload IS is decided by its bytes, never by what the provider
 * says: a data: prefix is a label, and the bytes are what the platform would
 * later store and show. Only the four image formats the platform accepts are
 * taken, so an HTML or SVG payload is refused rather than handed over.
 */
function atlasBase64Output(value: unknown): { base64: string; mime: string } | null {
  const read = (raw: unknown): { base64: string; mime: string } | null => {
    if (typeof raw !== "string" || raw.length < 64) return null;
    // The size is refused before the payload is decoded, so a huge answer is
    // never turned into a huge buffer.
    if (raw.length > MAX_BASE64_CHARS) return null;
    if (/^https?:\/\//i.test(raw)) return null;
    const dataUrl = /^data:([a-z0-9.+/-]+);base64,(.*)$/i.exec(raw);
    const payload = (dataUrl ? dataUrl[2] : raw).replace(/\s+/g, "");
    if (payload.length < 64 || payload.length > MAX_BASE64_CHARS) return null;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return null;
    const decoded = decodeBase64Image(payload);
    if (!decoded) return null;
    // The mime comes from the bytes, not from the provider's data: prefix.
    return { base64: payload, mime: decoded.mime };
  };
  const direct = read(value);
  if (direct) return direct;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const field of ["b64_json", "base64", "image_base64", "data", "image"]) {
      const found = read(record[field]);
      if (found) return found;
    }
  }
  return null;
}

export async function checkAtlasJob(opts: CallOptions & { predictionId: string }): Promise<AtlasCheckResult> {
  let poll: BodyAnswer;
  try {
    poll = await fetchBody(
      `${ATLAS_MODEL_API}/prediction/${encodeURIComponent(opts.predictionId)}`,
      { headers: { Authorization: `Bearer ${opts.apiKey}` } },
      opts.requestTimeoutMs ?? ATLAS_REQUEST_TIMEOUT_MS,
      opts.fetchFn ?? fetch,
    );
  } catch {
    return { ok: true, state: "pending" };
  }
  if (!poll.ok) {
    return pollHttpFailure(opts.predictionId, poll.status, poll.text);
  }

  const result = parseJson(poll.text) as { data?: { status?: unknown; outputs?: unknown; error?: unknown } } | null;
  const data = result?.data;
  if (!data || typeof data !== "object" || typeof data.status !== "string") {
    // The answer is not a prediction at all: it says nothing about the job, so
    // the outcome is unknown rather than a definite failure.
    return failure("unconfirmed", `prediction ${opts.predictionId}: answer without a status`);
  }
  const status = data.status.toLowerCase();
  if (FAILED_STATES.has(status)) {
    const detail = typeof data.error === "string" ? data.error : status;
    return failure("failed", `prediction ${opts.predictionId}: ${detail}`);
  }
  if (DONE_STATES.has(status)) {
    const first = Array.isArray(data.outputs) ? data.outputs[0] : undefined;
    if (opts.expectBase64) {
      const inline = atlasBase64Output(first);
      // The image came back in the answer, so no output URL is fetched at all.
      if (inline) return { ok: true, state: "done", outputKind: "base64", outputBase64: inline.base64, outputMime: inline.mime };
    }
    const outputUrl = atlasOutputUrl(first);
    // The job finished, so it was billed. An output we may not fetch or hand
    // over is not a definite failure: the outcome stays unknown and the chain
    // must not bill a second image.
    return outputUrl
      ? { ok: true, state: "done", outputKind: "url", outputUrl }
      : failure("unconfirmed", `prediction ${opts.predictionId}: completed without a usable https output`);
  }
  return { ok: true, state: "pending" };
}

/**
 * Checks until the prediction ends or `deadline` (epoch ms) passes; then it is still "pending".
 * The deadline is checked before every provider request, so no request starts once it has
 * passed (a deadline that is already behind us makes no request at all).
 */
export async function pollAtlasJob(opts: CallOptions & {
  predictionId: string;
  deadline: number;
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<AtlasCheckResult> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const intervalMs = opts.intervalMs ?? 2000;
  let last: AtlasCheckResult = { ok: true, state: "pending" };
  for (;;) {
    if (opts.deadline - now() <= 0) return last;
    last = await checkAtlasJob(opts);
    if (!(last.ok && last.state === "pending")) return last;
    const wait = Math.min(intervalMs, opts.deadline - now());
    if (wait <= 0) return last;
    await sleep(wait);
  }
}
