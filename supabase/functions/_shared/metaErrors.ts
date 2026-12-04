/**
 * Meta's structured error payload, reduced to the fields that are safe to log.
 *
 * Never widen this to carry the request URL or the raw fetch error: Meta passes the
 * credential in the request, and Deno embeds the full URL in network error messages.
 */
export interface MetaProviderError {
  type?: string;
  code?: number;
  error_subcode?: number;
  message?: string;
  /** Timeout, network failure or 5xx — retryable, and never a reason to force reauth. */
  transient: boolean;
}

export type MetaRefreshOutcome =
  | { ok: true; access_token: string; expires_in: number }
  | { ok: false; error: MetaProviderError };

/** Subcodes Meta documents as "the user must re-authorize". */
const META_PERMANENT_SUBCODES = new Set([458, 460, 463, 467]);

/**
 * Whether this failure means the grant is dead and no retry will help.
 *
 * Deliberately typed, not string-matched: PERMANENT_AUTH_ERRORS in refresh-tokens is a
 * substring matcher, and putting a bare `190` in it would match any message containing
 * those digits — an object id, a timestamp — and permanently flag a healthy account.
 */
export function isPermanentMetaError(error: MetaProviderError): boolean {
  if (error.transient) return false;
  if (error.type === "OAuthException" && error.code === 190) return true;
  return error.error_subcode !== undefined && META_PERMANENT_SUBCODES.has(error.error_subcode);
}

/**
 * Meta rate-limit codes. Not invented here — `_shared/threads-debug.ts` already
 * classifies exactly these, and duplicating that knowledge incompletely is how a rate
 * limit ends up counted as an auth failure.
 */
const META_RATE_LIMIT_CODES = new Set([4, 17, 32, 613]);

/** Meta's documented "unknown error" and "service unavailable" codes: asking again later can succeed. */
const META_TRANSIENT_CODES = new Set([1, 2]);

/**
 * Meta's session and permission codes (10 permission denied, 102 API session,
 * 190 token, 200 Graph permission error).
 *
 * The `type` is deliberately not used here: Meta labels ordinary request refusals, such as
 * code 100 "Invalid parameter", as `OAuthException` too, so the type alone cannot tell an
 * auth failure from a refused field. Code 210 is intentionally excluded because Meta uses
 * it for collaborator visibility refusals.
 */
const META_AUTH_CODES = new Set([10, 102, 190, 200]);

/** HTTP statuses that mean "ask again later", not "this grant is dead". */
export const META_RETRYABLE_STATUSES = new Set([408, 425, 429]);

/**
 * Reduce a Meta response to the sanitized fields worth logging, and decide whether the
 * failure is retryable.
 *
 * `transient` is NOT simply `status >= 500`. That naive rule is wrong in both directions:
 *   - HTTP 429 with code 4/17/32/613 is a rate limit, but would read as non-transient and,
 *     after three of them, latch a perfectly healthy account red.
 *   - HTTP 500 carrying {type:"OAuthException", code:190} is definitive evidence the grant
 *     is dead, but would read as transient and be retried forever.
 * Structured provider evidence therefore wins over the HTTP status.
 */
export function parseMetaError(status: number, body: unknown): MetaProviderError {
  const raw = (body as { error?: Record<string, unknown> } | null)?.error;
  const code = typeof raw?.code === "number" ? raw.code : undefined;
  const subcode = typeof raw?.error_subcode === "number" ? raw.error_subcode : undefined;
  const type = typeof raw?.type === "string" ? raw.type : undefined;

  // 1. A structured permanent code outranks any status.
  const structurallyPermanent =
    (type === "OAuthException" && code === 190) ||
    (subcode !== undefined && META_PERMANENT_SUBCODES.has(subcode));

  // 2. A structured rate limit is retryable however the status reads.
  const structurallyRetryable =
    (code !== undefined && META_RATE_LIMIT_CODES.has(code)) ||
    raw?.is_transient === true;

  const transient = structurallyPermanent
    ? false
    : structurallyRetryable || META_RETRYABLE_STATUSES.has(status) || status >= 500;

  return {
    type,
    code,
    error_subcode: subcode,
    message: typeof raw?.message === "string" ? raw.message : undefined,
    transient,
  };
}

/**
 * What a failed Meta request says about the request itself.
 *
 * - `auth`: a dead or under-privileged credential. No retry helps, and the failure says
 *   nothing about the request's fields.
 * - `rate_limit`: Meta's documented rate-limit codes. Asking again at once only spends more
 *   of the limit.
 * - `transient`: a timeout, a 5xx, a 408/425/429 or Meta's own transient flag or code 1/2.
 *   Asking again shortly can succeed, and the failure says nothing about the fields.
 * - `request`: anything else. Only these can mean that a field of the request was refused.
 */
export type MetaFailureKind = "auth" | "rate_limit" | "transient" | "request";

/**
 * Classify a Meta error object as Meta sent it.
 *
 * `status` is the HTTP status of the reply. It defaults to 200 only when the caller did not
 * keep it, so a 5xx or 429 carrying an ordinary-looking code (such as 100) is still seen
 * as transient. Structured evidence outranks the status, as in `parseMetaError`.
 */
export function classifyMetaFailure(
  error: { type?: string; code?: number; error_subcode?: number; is_transient?: boolean },
  status = 200,
): MetaFailureKind {
  const parsed = parseMetaError(status, { error });
  const code = parsed.code;
  if (isPermanentMetaError(parsed) || (code !== undefined && META_AUTH_CODES.has(code))) return "auth";
  if (code !== undefined && META_RATE_LIMIT_CODES.has(code)) return "rate_limit";
  if (parsed.transient || (code !== undefined && META_TRANSIENT_CODES.has(code))) return "transient";
  // HTTP 401 is always an auth failure after rate-limit/transient checks, even when Meta
  // attaches a non-auth Graph code such as 100; only HTTP 403 distinguishes structured request codes.
  if (status === 401 || (status === 403 && code === undefined)) return "auth";
  return "request";
}
