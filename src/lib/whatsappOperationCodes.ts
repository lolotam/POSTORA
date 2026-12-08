/**
 * The stable codes of the WhatsApp account operation claim.
 *
 * One operation owns a WhatsApp number at a time. The loser of that race is refused with a
 * code instead of free text, so the app can say what to do next instead of showing the
 * server's wording. The codes are the server's contract (see
 * supabase/functions/_shared/whatsappDeleteDisconnected.ts and whatsappDisconnect.ts) and
 * must not be renamed here.
 */

/** Another operation holds the number. The same request succeeds once that one is done. */
export const WHATSAPP_OPERATION_IN_PROGRESS = "account_operation_in_progress";

/** The phone session was closed, but the provider's instance could not be removed. */
export const WHATSAPP_INSTANCE_REMOVAL_FAILED = "instance_removal_failed";

/** The number is already connected in Direct QR mode and cannot be converted in place. */
export const WHATSAPP_DIRECT_QR_CONNECTION_CONFLICT = "direct_qr_connection_conflict";

/** The account has no workspace, so it cannot be reconnected. */
export const WHATSAPP_WORKSPACE_MISSING = "workspace_missing";

/**
 * The Direct QR account row is gone.
 *
 * The bridge answers a poll for a deleted Direct QR account with HTTP 404 and
 * this text, so the text is the only thing that tells that refusal apart from
 * another 404 (a gateway's HTML page, a route that does not exist).
 */
export const WHATSAPP_DIRECT_QR_ACCOUNT_NOT_FOUND = "WhatsApp Direct QR account not found";

/**
 * Postgres' SQLSTATE for a row it could not lock: another transaction holds it. The
 * browser sees it as a 500, so only the code in the body says the row was locked.
 *
 * It is not a WhatsApp marker of its own. The account operation claim raises it, and so
 * does a lock timeout on any row, so a caller that shows a message for it must stay true
 * for any lock wait.
 */
export const POSTGREST_LOCK_NOT_AVAILABLE = "55P03";

/**
 * Upper bound on reading a tiny JSON refusal body once HTTP headers have arrived.
 * Refusal payloads are under a kilobyte; 3 seconds tolerates slow mobile or proxy
 * buffering while ensuring a stalled response stream cannot wedge the shared
 * reconnect lock indefinitely.
 */
export const REFUSAL_BODY_TIMEOUT_MS = 3_000;

/** Upper bound on refusal JSON payload bytes; real refusal responses are <1 KB. */
const MAX_REFUSAL_BODY_BYTES = 64 * 1024;

/** Creates a deadline promise that resolves to null on REFUSAL_BODY_TIMEOUT_MS or caller abort. */
function createRefusalDeadline(
  onDeadline?: () => void,
  signal?: AbortSignal,
): { promise: Promise<null>; cleanup: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let fired = false;
  const promise = new Promise<null>((resolve) => {
    const stop = () => {
      if (fired) return;
      fired = true;
      onDeadline?.();
      resolve(null);
    };
    timer = setTimeout(stop, REFUSAL_BODY_TIMEOUT_MS);
    if (signal) {
      onAbort = stop;
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  return {
    promise,
    cleanup: () => {
      fired = true;
      if (timer !== undefined) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    },
  };
}

/** Reads UTF-8 JSON chunks from a stream reader up to MAX_REFUSAL_BODY_BYTES. */
async function readBoundedJsonFromReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  isCancelled: () => boolean,
): Promise<Record<string, unknown> | null> {
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let totalBytes = 0;
  while (!isCancelled()) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_REFUSAL_BODY_BYTES) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(decoder.decode(value, { stream: true }));
  }
  if (isCancelled()) return null;
  chunks.push(decoder.decode());
  const text = chunks.join("");
  if (!text) return null;
  const parsed: unknown = JSON.parse(text);
  return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
}

/**
 * Reads and parses a Response's ReadableStream directly without clone()/tee() so a
 * timeout or caller abort can cancel the underlying stream instead of leaving a
 * teed branch reading in the background.
 */
async function readJsonStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  if (signal?.aborted || body.locked) return null;
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = body.getReader();
  } catch {
    return null;
  }

  let settled = false;
  const deadline = createRefusalDeadline(() => {
    settled = true;
    void reader.cancel().catch(() => {});
  }, signal);

  const readPromise = readBoundedJsonFromReader(reader, () => settled)
    .catch(() => null)
    .finally(() => {
      settled = true;
    });

  try {
    return await Promise.race([readPromise, deadline.promise]);
  } finally {
    settled = true;
    deadline.cleanup();
    try {
      reader.releaseLock();
    } catch {
      // A stalled reader whose read() never settled stays locked until cancelled/closed.
    }
  }
}

/** The JSON body of a refused edge function call, or null when there is none or reading stalls. */
async function refusalBody(
  error: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  if (signal?.aborted) return null;
  const context = (error as { context?: unknown } | null)?.context;
  if (!context || typeof context !== "object") return null;

  const response = context as Response;
  if (response.bodyUsed) return null;
  if (response.body && typeof response.body.getReader === "function") {
    return readJsonStream(response.body, signal);
  }

  if (typeof response.clone !== "function") return null;
  let cloned: Response;
  try {
    cloned = response.clone();
  } catch {
    return null;
  }
  const jsonPromise = Promise.resolve(cloned.json()).catch(() => null);
  const deadline = createRefusalDeadline(undefined, signal);
  try {
    const body = await Promise.race([jsonPromise, deadline.promise]);
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } finally {
    deadline.cleanup();
  }
}

/**
 * The stable code of a refused whatsapp-oauth call.
 *
 * Only the `code` field counts: the `error` field of that function is a sentence written
 * for the reader, not a value to branch on.
 */
export async function readEdgeRefusalCode(
  error: unknown,
  options?: { signal?: AbortSignal },
): Promise<string | null> {
  const code = (await refusalBody(error, options?.signal))?.code;
  return typeof code === "string" && code ? code : null;
}

/**
 * The stable code of a refused whatsapp-evolution-bridge call.
 *
 * That function answers a refusal with `{ error }` only, with the code as the message, so
 * the message is read when the body carries no `code`. The same body can also arrive in a
 * 200, which is why the body of a successful call is passed in as well.
 */
export async function readBridgeRefusalCode(
  outcome: {
    data?: unknown;
    error?: unknown;
  },
  options?: { signal?: AbortSignal },
): Promise<string | null> {
  const body = await refusalBody(outcome.error, options?.signal);
  const code = body?.code;
  if (typeof code === "string" && code) return code;
  const message = body?.error;
  if (typeof message === "string" && message) return message;
  const bodyError = (outcome.data as { error?: unknown } | null | undefined)?.error;
  return typeof bodyError === "string" && bodyError ? bodyError : null;
}

/**
 * Whether a refused bridge call says the Direct QR account is gone.
 *
 * The status alone is never enough: a gateway and a proxy answer 404 as well,
 * and their bodies say nothing about the account. Only a 404 whose body carries
 * the bridge's own text is the missing account.
 */
export async function isDirectQrAccountNotFoundError(
  outcome: {
    data?: unknown;
    error?: unknown;
  },
  options?: { signal?: AbortSignal },
): Promise<boolean> {
  const status = (outcome.error as { context?: { status?: unknown } } | null)?.context?.status;
  if (status !== 404) return false;
  return (await readBridgeRefusalCode(outcome, options)) === WHATSAPP_DIRECT_QR_ACCOUNT_NOT_FOUND;
}
