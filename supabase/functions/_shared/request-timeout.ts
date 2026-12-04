export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  return requestWithTimeout((signal) => fetcher(url, { ...init, signal }), timeoutMs);
}

async function readResponseText(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body || typeof response.body.getReader !== "function") {
    return await response.text();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    let text = "";
    while (true) {
      if (signal.aborted) {
        throw new Error("Request timed out");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value) text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Fetch a response and decode its text body under a single shared deadline
 * spanning headers AND body reading. Cancels stalled streams on timeout.
 */
export async function fetchTextWithDeadline(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetcher: typeof fetch = fetch,
): Promise<{ response: Response; text: string }> {
  return requestWithTimeout(async (signal) => {
    const response = await fetcher(url, { ...init, signal });
    const text = await readResponseText(response, signal);
    return { response, text };
  }, timeoutMs);
}

/** Keep the request's abort signal alive until the JSON body is decoded. */
export async function fetchJsonWithDeadline(
  url: string,
  timeoutMs: number,
  init: RequestInit = {},
  fetcher: typeof fetch = fetch,
): Promise<{ response: Response; data: unknown }> {
  const { response, text } = await fetchTextWithDeadline(url, init, timeoutMs, fetcher);
  const data: unknown = JSON.parse(text);
  return { response, data };
}

/** Keep the request's abort signal alive until the response body text is read. */
export function fetchTextWithDeadline(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetcher: typeof fetch = fetch,
): Promise<{ response: Response; text: string }> {
  return requestWithTimeout(async (signal) => {
    const response = await fetcher(url, { ...init, signal });
    const text = await response.text();
    return { response, text };
  }, timeoutMs);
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
