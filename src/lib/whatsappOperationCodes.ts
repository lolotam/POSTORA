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

/** The JSON body of a refused edge function call, or null when there is none or reading stalls. */
async function refusalBody(error: unknown): Promise<Record<string, unknown> | null> {
  const context = (error as { context?: unknown } | null)?.context;
  if (!context || typeof (context as Response).clone !== "function") return null;
  let cloned: Response;
  try {
    cloned = (context as Response).clone();
  } catch {
    return null;
  }
  const jsonPromise = Promise.resolve(cloned.json()).catch(() => null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), REFUSAL_BODY_TIMEOUT_MS);
  });
  try {
    const body = await Promise.race([jsonPromise, timeoutPromise]);
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * The stable code of a refused whatsapp-oauth call.
 *
 * Only the `code` field counts: the `error` field of that function is a sentence written
 * for the reader, not a value to branch on.
 */
export async function readEdgeRefusalCode(error: unknown): Promise<string | null> {
  const code = (await refusalBody(error))?.code;
  return typeof code === "string" && code ? code : null;
}

/**
 * The stable code of a refused whatsapp-evolution-bridge call.
 *
 * That function answers a refusal with `{ error }` only, with the code as the message, so
 * the message is read when the body carries no `code`. The same body can also arrive in a
 * 200, which is why the body of a successful call is passed in as well.
 */
export async function readBridgeRefusalCode(outcome: {
  data?: unknown;
  error?: unknown;
}): Promise<string | null> {
  const body = await refusalBody(outcome.error);
  const code = body?.code;
  if (typeof code === "string" && code) return code;
  const message = body?.error;
  if (typeof message === "string" && message) return message;
  const bodyError = (outcome.data as { error?: unknown } | null | undefined)?.error;
  return typeof bodyError === "string" && bodyError ? bodyError : null;
}
