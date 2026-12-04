export const AUTOSAVE_BASE_DELAY_MS = 5_000;
export const AUTOSAVE_MAX_DELAY_MS = 60_000;

export interface SaveFailureInfo {
  message: string;
  permanent: boolean;
  status?: number;
  code?: string;
}

const PERMANENT_PG_CODES = new Set([
  "42501", // insufficient_privilege / RLS violation
  "22P02", // invalid_text_representation
  "23502", // not_null_violation
  "23503", // foreign_key_violation
  "23505", // unique_violation
  "23514", // check_violation
]);

// Explicit PostgREST error-code to HTTP-status map so server/config codes (e.g.
// PGRST111, PGRST112, PGRST121, PGRST300 -> 500) stay retryable.
const PGRST_HTTP_STATUS: Readonly<Record<string, number>> = {
  PGRST100: 400,
  PGRST101: 405,
  PGRST102: 400,
  PGRST103: 416,
  PGRST105: 405,
  PGRST106: 406,
  PGRST107: 415,
  PGRST108: 400,
  PGRST109: 400,
  PGRST110: 400,
  PGRST111: 500,
  PGRST112: 500,
  PGRST114: 400,
  PGRST115: 400,
  PGRST116: 406,
  PGRST117: 405,
  PGRST118: 400,
  PGRST119: 400,
  PGRST120: 400,
  PGRST121: 500,
  PGRST122: 400,
  PGRST123: 400,
  PGRST124: 400,
  PGRST125: 400,
  PGRST126: 400,
  PGRST127: 400,
  PGRST200: 400,
  PGRST201: 300,
  PGRST202: 404,
  PGRST203: 300,
  PGRST204: 400,
  PGRST205: 404,
  PGRST300: 500,
  PGRST301: 401,
  PGRST302: 401,
  PGRST303: 401,
};

function isPermanentHttpStatus(status: number): boolean {
  // PostgREST returns HTTP 300 for deterministic ambiguity errors (PGRST201, PGRST203)
  // that retrying the same request will never resolve.
  return status === 300 || (status >= 400 && status < 500 && status !== 408 && status !== 429);
}

/**
 * Computes exponential autosave retry delay after consecutive transient failures,
 * capped at `AUTOSAVE_MAX_DELAY_MS`.
 */
export function getAutosaveDelayMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) {
    return AUTOSAVE_BASE_DELAY_MS;
  }
  return Math.min(AUTOSAVE_MAX_DELAY_MS, AUTOSAVE_BASE_DELAY_MS * 2 ** consecutiveFailures);
}

function extractHttpStatus(errorRecord: Record<string, unknown> | null, httpStatus?: number | null): number | undefined {
  if (typeof httpStatus === "number" && Number.isFinite(httpStatus)) {
    return httpStatus;
  }
  if (errorRecord && typeof errorRecord.status === "number" && Number.isFinite(errorRecord.status)) {
    return errorRecord.status;
  }
  if (errorRecord && typeof errorRecord.statusCode === "number" && Number.isFinite(errorRecord.statusCode)) {
    return errorRecord.statusCode;
  }
  return undefined;
}

/**
 * Returns true for client/permission/payload errors (4xx HTTP status or equivalent
 * Postgres/PostgREST codes) where retrying the same snapshot will never succeed.
 */
export function isPermanentSaveFailure(error: unknown, httpStatus?: number | null): boolean {
  const errorRecord =
    error !== null && typeof error === "object" ? (error as Record<string, unknown>) : null;
  const status = extractHttpStatus(errorRecord, httpStatus);
  if (status !== undefined) {
    return isPermanentHttpStatus(status);
  }

  const code = errorRecord && typeof errorRecord.code === "string" ? errorRecord.code : undefined;
  if (!code) {
    return false;
  }
  if (PERMANENT_PG_CODES.has(code)) {
    return true;
  }
  if (/^\d{3}$/.test(code)) {
    return isPermanentHttpStatus(Number(code));
  }
  const pgrstStatus = PGRST_HTTP_STATUS[code];
  return pgrstStatus !== undefined ? isPermanentHttpStatus(pgrstStatus) : false;
}
