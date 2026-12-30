export const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

export interface FetchDeadlineOptions {
  maxBytes?: number;
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  return requestWithTimeout((signal) => fetcher(url, { ...init, signal }), timeoutMs);
}

function resolveMaxBytes(options?: FetchDeadlineOptions): number {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError("maxBytes must be a finite non-negative number");
  }
  return maxBytes;
}

async function readResponseText(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
): Promise<string> {
  const rawContentLength = response.headers.get("content-length");
  if (rawContentLength !== null) {
    const trimmed = rawContentLength.trim();
    if (/^\d+$/.test(trimmed)) {
      const declaredBytes = Number(trimmed);
      if (declaredBytes > maxBytes) {
        if (response.body && typeof response.body.cancel === "function") {
          void response.body.cancel().catch(() => {});
        }
        throw new Error(`Response body exceeded byte limit (${maxBytes} bytes)`);
      }
    }
  }

  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (signal.aborted) {
      throw new Error("Request timed out");
    }
    const byteLength = new TextEncoder().encode(text).byteLength;
    if (byteLength > maxBytes) {
      throw new Error(`Response body exceeded byte limit (${maxBytes} bytes)`);
    }
    return text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    let text = "";
    let receivedBytes = 0;
    while (true) {
      if (signal.aborted) {
        throw new Error("Request timed out");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        receivedBytes += value.byteLength;
        if (receivedBytes > maxBytes) {
          void reader.cancel().catch(() => {});
          throw new Error(`Response body exceeded byte limit (${maxBytes} bytes)`);
        }
        text += decoder.decode(value, { stream: true });
      }
    }
    return text + decoder.decode();
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Stream may already be closed or errored.
    }
  }
}

/**
 * Fetch a response and decode its text body under a single shared deadline
 * spanning headers AND body reading. Cancels stalled or oversized streams.
 */
export async function fetchTextWithDeadline(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetcher: typeof fetch = fetch,
  options?: FetchDeadlineOptions,
): Promise<{ response: Response; text: string }> {
  const maxBytes = resolveMaxBytes(options);
  return requestWithTimeout(async (signal) => {
    const response = await fetcher(url, { ...init, signal });
    if (signal.aborted) {
      if (response.body && typeof response.body.cancel === "function") {
        void response.body.cancel().catch(() => {});
      }
      throw new Error("Request timed out");
    }
    const text = await readResponseText(response, signal, maxBytes);
    return { response, text };
  }, timeoutMs);
}

/** Keep the request's abort signal alive until the JSON body is decoded. */
export async function fetchJsonWithDeadline(
  url: string,
  timeoutMs: number,
  init: RequestInit = {},
  fetcher: typeof fetch = fetch,
  options?: FetchDeadlineOptions,
): Promise<{ response: Response; data: unknown }> {
  const { response, text } = await fetchTextWithDeadline(
    url,
    init,
    timeoutMs,
    fetcher,
    options,
  );
  const data: unknown = JSON.parse(text);
  return { response, data };
}

async function requestWithTimeout<T>(request: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutResponse = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      controller.abort();
      reject(new Error("Request timed out"));
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      request(controller.signal),
      timeoutResponse,
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}
