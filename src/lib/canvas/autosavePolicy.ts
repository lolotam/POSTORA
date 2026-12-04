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
    return status >= 400 && status < 500 && status !== 408 && status !== 429;
  }

  const code = errorRecord && typeof errorRecord.code === "string" ? errorRecord.code : undefined;
  if (!code) {
    return false;
  }
  return (
    PERMANENT_PG_CODES.has(code) ||
    (/^4\d\d$/.test(code) && code !== "408" && code !== "429") ||
    /^PGRST[123]\d\d$/.test(code)
  );
}
