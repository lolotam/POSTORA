/**
 * The error contract of the generate-image edge function.
 *
 * supabase-js reduces every non-2xx reply to a generic "non-2xx status code"
 * message and keeps the function's own answer in the Response on
 * error.context. The old readers looked at context.body as a STRING, which
 * never matches: context is a Response and its body is a stream. So every
 * stable code the server sends (ai_image_trial_exhausted, ai_rate_limited,
 * ai_byo_not_connected, ...) was lost, and the UI could not tell a spent trial
 * from a rate limit from a broken session.
 *
 * One reader for every caller, so the same code always means the same thing.
 *
 * This module is pure: it holds no React and no UI, so an infrastructure
 * adapter may read a failure with it.
 */

/** The Free lifetime trial is used up: the only way on is an upgrade. */
export const AI_IMAGE_TRIAL_EXHAUSTED = "ai_image_trial_exhausted";

/** Where the upgrade CTA points. The server sends the same path. */
export const AI_IMAGE_UPGRADE_URL = "/pricing";

/**
 * The Free lifetime trial is spent. Typed, because the UI must react to it
 * (offer the upgrade) instead of parsing a provider message.
 */
export class AiImageTrialExhaustedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiImageTrialExhaustedError";
  }
}

/** Whether a failure is the spent Free lifetime trial. */
export function isAiImageTrialExhaustedError(error: unknown): boolean {
  return error instanceof AiImageTrialExhaustedError;
}

export interface AiImageInvokeError {
  /** The HTTP status, or null when the call never reached the function. */
  status: number | null;
  /** The stable error_code the server sent, or null. */
  code: string | null;
  /** The human message, never supabase-js's generic text. */
  message: string;
  /** The parsed body, when it was JSON. */
  body: Record<string, unknown> | null;
}

const GENERIC_HTTP_ERROR = /non-2xx status code/i;

/** The HTTP status of a failed call, or null when there was no response. */
export function aiImageErrorStatus(error: unknown): number | null {
  const record = error as { status?: unknown; context?: { status?: unknown } } | null;
  const fromContext = record?.context?.status;
  if (typeof fromContext === "number") return fromContext;
  if (typeof record?.status === "number") return record.status;
  return null;
}

/**
 * True when the call never reached the function (a network failure or a
 * timeout). Such a call was never charged and never admitted, so the client
 * may retry it with the same request id.
 */
export function aiImageErrorHadNoResponse(error: unknown): boolean {
  return aiImageErrorStatus(error) === null;
}

async function readErrorBody(context: unknown): Promise<Record<string, unknown> | null> {
  if (!context || typeof context !== "object") return null;

  // Older shapes put the raw JSON on context.body.
  const raw = (context as { body?: unknown }).body;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  // The current shape: a Response. Its body is a stream, so it is read once,
  // on a clone, so another reader can still have it.
  const response = context as Response;
  if (typeof response.json !== "function") return null;
  try {
    const payload = await (typeof response.clone === "function" ? response.clone().json() : response.json());
    return payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Read a failed generate-image call into its stable, typed shape. */
export async function readAiImageInvokeError(error: unknown): Promise<AiImageInvokeError> {
  const status = aiImageErrorStatus(error);
  const body = await readErrorBody((error as { context?: unknown } | null)?.context);

  const code = typeof body?.error_code === "string" ? body.error_code : null;

  let message = "";
  if (typeof body?.message === "string" && body.message.trim()) message = body.message;
  else if (typeof body?.error === "string" && body.error.trim()) message = body.error;
  else if (error instanceof Error && error.message && !GENERIC_HTTP_ERROR.test(error.message)) message = error.message;

  return { status, code, message, body };
}

/** Whether a failed call was the spent Free lifetime trial. */
export function isAiImageTrialExhausted(error: AiImageInvokeError): boolean {
  return error.code === AI_IMAGE_TRIAL_EXHAUSTED;
}
