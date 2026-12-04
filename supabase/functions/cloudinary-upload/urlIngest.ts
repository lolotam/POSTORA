/**
 * URL uploads larger than the in-memory cap, streamed to Openinary rather than buffered.
 *
 * Under MEDIA_DECODED_BYTE_CAP (10 MB) a URL is read into memory as before. Above it,
 * when the source declares its length, the body is streamed straight into Openinary up
 * to the admin's limit for its kind, so an API or MCP upload reaches the same limits as
 * the browser. Spec: docs/superpowers/specs/2026-10-29-hardening-followups-design.md, Part C.
 */

import { directUploadByteCap, MEDIA_DECODED_BYTE_CAP, type MediaKind, type UploadLimits } from "../_shared/mediaTypes.ts";
import {
  cancelStreamBestEffort,
  DEFAULT_MEDIA_MAX_REDIRECTS,
  type DnsResolver,
  fetchWithPinnedDestination,
  type HttpClientFactory,
  type HttpClientLike,
  MEDIA_URL_NOT_ALLOWED,
  MEDIA_URL_TIMEOUT,
  type MediaFetcher,
  MediaUrlSecurityError,
  resolvePublicMediaUrl,
} from "../_shared/mediaUrlSecurity.ts";

/**
 * The most one streamed upload may carry while Openinary is behind Cloudflare, which
 * refuses any request body over 100 MB; the margin covers the multipart framing.
 */
export const STREAM_INGEST_MAX_BYTES = 95 * 1024 * 1024;

/** Bytes kept from the start of the body to tell the file's type, as the buffered path does. */
export const SNIFF_BYTES = 4096;

/** The declared length of a source that goes the streamed way, or null when it is read into memory. */
export function streamedSourceLength(contentLength: string | null): number | null {
  const declared = Number(contentLength);
  return Number.isSafeInteger(declared) && declared > MEDIA_DECODED_BYTE_CAP ? declared : null;
}

/** The largest streamed upload of this kind, or null when the kind cannot be streamed. */
export function streamIngestCap(kind: MediaKind, limits: UploadLimits): number | null {
  const cap = directUploadByteCap(kind, limits);
  return cap === null ? null : Math.min(cap, STREAM_INGEST_MAX_BYTES);
}

/**
 * The providers a streamed upload may use: Openinary only. Only Openinary counts the bytes
 * against the declared length, and Cloudinary would import the URL itself with none of the
 * declared-length or admin-cap checks; the two legs in sequence (45 s and 60 s) would also
 * outlast the worker. So a stream that fails fails the upload, instead of being retried
 * through Cloudinary.
 */
export function streamProviders(providers: { attempted: string[]; required: string[] }): { attempted: string[]; required: string[] } {
  return {
    attempted: providers.attempted.filter((provider) => provider === "openinary"),
    required: providers.required.filter((provider) => provider === "openinary"),
  };
}

/** What the caller is told when a streamed upload did not reach storage. */
export function streamFailureMessage(errors: string[]): string {
  return `The file could not be streamed to storage (${errors.join("; ") || "unknown error"})`;
}

export interface BodyDeadline {
  deadline: number;
  signal?: AbortSignal;
  abort?: () => void;
}

function normalizeDeadline(input?: number | BodyDeadline): BodyDeadline | undefined {
  if (input === undefined) return undefined;
  return typeof input === "number" ? { deadline: input } : input;
}

/** Races an async stream read against `deadline`, invoking `startWork` only if the deadline has not already expired. */
async function raceWithDeadline<T>(
  startWork: () => Promise<T>,
  deadlineInput: number | BodyDeadline | undefined,
  onTimeout: () => Promise<void> | void,
): Promise<T> {
  const opts = normalizeDeadline(deadlineInput);
  if (!opts) return await startWork();
  const { deadline, signal, abort } = opts;
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0 || signal?.aborted) {
    abort?.();
    await onTimeout();
    throw new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Timed out fetching external URL");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const work = startWork();
  work.catch(() => {});
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    const fail = () =>
      reject(new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Timed out fetching external URL"));
    timer = setTimeout(fail, Math.max(1, remainingMs));
    if (signal) {
      onAbort = fail;
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([work, timeoutPromise]);
  } catch (err) {
    if (err instanceof MediaUrlSecurityError && err.code === MEDIA_URL_TIMEOUT) {
      abort?.();
      await onTimeout();
      throw err;
    }
    if (
      signal?.aborted ||
      (err instanceof DOMException && (err.name === "AbortError" || err.name === "TimeoutError")) ||
      Date.now() >= deadline
    ) {
      abort?.();
      await onTimeout();
      throw new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Timed out fetching external URL");
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Reads at least `bytes` from the start of the stream (less only if it ends first). */
export async function readPrefix(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  bytes = SNIFF_BYTES,
  deadline?: number | BodyDeadline,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < bytes) {
    const { done, value } = await raceWithDeadline(
      () => reader.read(),
      deadline,
      () => cancelStreamBestEffort(() => reader.cancel()),
    );
    if (done) break;
    if (!value) continue;
    chunks.push(value);
    total += value.byteLength;
  }
  const prefix = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    prefix.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return prefix;
}

/** Stream-read a response body, aborting as soon as `maxBytes` or `deadline` is exceeded. */
export async function readCappedBytes(
  response: Response,
  maxBytes: number,
  deadline?: number | BodyDeadline,
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) {
    const buffer = await raceWithDeadline(
      () => response.arrayBuffer(),
      deadline,
      () => cancelStreamBestEffort(() => response.body?.cancel()),
    );
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength > maxBytes) {
      throw new Error(`External file exceeds the ${maxBytes} byte limit`);
    }
    return bytes;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await raceWithDeadline(
      () => reader.read(),
      deadline,
      () => cancelStreamBestEffort(() => reader.cancel()),
    );
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.length;
      if (total > maxBytes) {
        normalizeDeadline(deadline)?.abort?.();
        await cancelStreamBestEffort(() => reader.cancel());
        throw new Error(`External file exceeds the ${maxBytes} byte limit`);
      }
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

/** The whole body again: the prefix already read, then the rest of the reader. */
export function prefixedStream(prefix: Uint8Array, reader: ReadableStreamDefaultReader<Uint8Array>): ReadableStream<Uint8Array> {
  let prefixSent = prefix.byteLength === 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!prefixSent) {
        prefixSent = true;
        controller.enqueue(prefix);
        return;
      }
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

export interface SafeFetchExternalOptions {
  timeoutMs?: number;
  deadline?: number;
  maxRedirects?: number;
  fetcher?: MediaFetcher;
  resolveDns?: DnsResolver | null;
  createHttpClient?: HttpClientFactory | null;
  signal?: AbortSignal;
}

export interface ExternalFetchSession extends BodyDeadline {
  response: Response;
  dispose: () => void;
}

/**
 * Fetches an external media URL via GET, validating the initial destination
 * and every redirect hop with `resolvePublicMediaUrl` and binding the TCP
 * connection to the validated IP(s) before connecting. Keeps the deadline
 * abort controller and pinned client alive until the caller invokes `dispose()`.
 */
export async function openExternalFetch(
  rawUrl: string,
  options: SafeFetchExternalOptions = {},
): Promise<ExternalFetchSession> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MEDIA_MAX_REDIRECTS;
  const useDefaultFetch = options.fetcher === undefined;
  const fetcher: MediaFetcher = options.fetcher ?? ((input, init) => fetch(input, init));
  const deadline = options.deadline ?? (Date.now() + timeoutMs);

  const initialRemainingMs = deadline - Date.now();
  if (initialRemainingMs <= 0 || options.signal?.aborted) {
    throw new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Timed out fetching external URL");
  }

  const controller = new AbortController();
  const abort = () =>
    controller.abort(new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Timed out fetching external URL"));
  const onParentAbort = () =>
    controller.abort(
      options.signal?.reason ??
        new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Timed out fetching external URL"),
    );
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(abort, Math.max(1, initialRemainingMs));
  let activeClient: HttpClientLike | null = null;
  const closeActiveClient = () => {
    if (!activeClient) return;
    try {
      activeClient.close();
    } catch {
      // Best-effort cleanup of pinned HTTP client.
    }
    activeClient = null;
  };
  const dispose = () => {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
    closeActiveClient();
  };

  try {
    let target = rawUrl;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const destination = await resolvePublicMediaUrl(target, {
        resolveDns: options.resolveDns,
        deadline,
      });
      if (deadline - Date.now() <= 0 || controller.signal.aborted) {
        throw new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Timed out fetching external URL");
      }
      let response: Response;
      try {
        const fetched = await fetchWithPinnedDestination({
          url: destination.url,
          resolvedIps: destination.resolvedIps,
          method: "GET",
          signal: controller.signal,
          fetcher,
          useDefaultFetch,
          createHttpClient: options.createHttpClient,
        });
        response = fetched.response;
        activeClient = fetched.client;
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === "TimeoutError")) {
          throw new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Timed out fetching external URL");
        }
        throw err;
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) {
          return { response, deadline, signal: controller.signal, abort, dispose };
        }
        await cancelStreamBestEffort(() => response.body?.cancel());
        closeActiveClient();
        if (hop >= maxRedirects) {
          throw new MediaUrlSecurityError(MEDIA_URL_NOT_ALLOWED, "Too many redirects fetching external URL");
        }
        try {
          target = new URL(location, destination.url).toString();
        } catch {
          throw new MediaUrlSecurityError(
            MEDIA_URL_NOT_ALLOWED,
            "External URL returned an invalid redirect location",
          );
        }
        continue;
      }
      return { response, deadline, signal: controller.signal, abort, dispose };
    }
    throw new MediaUrlSecurityError(MEDIA_URL_NOT_ALLOWED, "Too many redirects fetching external URL");
  } catch (err) {
    dispose();
    throw err;
  }
}

/**
 * Fetches an external media URL via GET, validating the initial destination
 * and every redirect hop with `resolvePublicMediaUrl`, and keeps the session
 * deadline active until the returned response body completes, errors, or is canceled.
 */
export async function safeFetchExternal(
  rawUrl: string,
  options: SafeFetchExternalOptions = {},
): Promise<Response> {
  const session = await openExternalFetch(rawUrl, options);
  const rawBody = session.response.body;
  if (!rawBody) {
    session.dispose();
    return session.response;
  }

  const reader = rawBody.getReader();
  const guardedBody = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await raceWithDeadline(
          () => reader.read(),
          session,
          () => cancelStreamBestEffort(() => reader.cancel()),
        );
        if (done) {
          session.dispose();
          controller.close();
          return;
        }
        if (value) controller.enqueue(value);
      } catch (err) {
        session.dispose();
        controller.error(err);
      }
    },
    async cancel(reason) {
      try {
        await cancelStreamBestEffort(() => reader.cancel(reason));
      } finally {
        session.dispose();
      }
    },
  });

  return new Response(guardedBody, {
    status: session.response.status,
    statusText: session.response.statusText,
    headers: session.response.headers,
  });
}
