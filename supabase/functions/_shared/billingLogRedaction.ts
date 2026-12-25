const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const STRIPE_CUSTOMER_PATTERN = /\bcus_[A-Za-z0-9]+\b/g;
const STRIPE_SESSION_PATTERN = /\bcs_(?:test_|live_)?[A-Za-z0-9]+\b/g;
const STRIPE_CHECKOUT_URL_PATTERN = /\bhttps?:\/\/checkout\.stripe\.com\/[^\s"'`]+/gi;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

const REDACTED_LOG_KEYS = new Set([
  "customerid",
  "customer_id",
  "sessionid",
  "session_id",
  "checkouturl",
  "url",
  "token",
  "access_token",
  "refresh_token",
  "authorization",
  "apikey",
  "api_key",
  "secret",
  "password",
  "cookie",
]);

/**
 * Masks an email address before writing to logs so full emails never appear in logs.
 */
export function maskEmail(email: string): string {
  const trimmed = email.trim();
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0) return "***";
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  const prefix = local.length > 1 ? local[0] : "*";
  return `${prefix}***@${domain || "***"}`;
}

export function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null && "message" in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === "string") return msg;
  }
  return String(error);
}

/**
 * Scrubs all email addresses (plus any known caller email regardless of format)
 * from a message before logging or sanitizing for the client response.
 */
export function scrubEmailsFromMessage(
  message: string,
  knownEmail?: string,
): string {
  let scrubbed = message.replace(EMAIL_PATTERN, (match) => maskEmail(match));
  if (knownEmail) {
    const escaped = knownEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    scrubbed = scrubbed.replace(new RegExp(escaped, "gi"), maskEmail(knownEmail));
  }
  return scrubbed;
}

/**
 * Scrubs emails as well as Stripe customer/session IDs, checkout URLs, and bearer/JWT tokens
 * from arbitrary strings before logging or returning safe error text.
 */
export function scrubBillingText(
  message: string,
  knownEmail?: string,
): string {
  return scrubEmailsFromMessage(message, knownEmail)
    .replace(STRIPE_CHECKOUT_URL_PATTERN, "[REDACTED_URL]")
    .replace(STRIPE_SESSION_PATTERN, "[REDACTED_SESSION]")
    .replace(STRIPE_CUSTOMER_PATTERN, "[REDACTED_CUSTOMER]")
    .replace(BEARER_TOKEN_PATTERN, "Bearer [REDACTED]")
    .replace(JWT_PATTERN, "[REDACTED_TOKEN]");
}

/**
 * Recursively scrubs billing PII (emails, customer/session IDs, URLs, tokens)
 * from structured log payloads.
 */
export function scrubBillingLogDetails(
  value: unknown,
  knownEmail?: string,
  depth = 0,
): unknown {
  if (depth > 8) return "[REDACTED]";
  if (value instanceof Error) {
    return buildSafeErrorDiagnostics(value);
  }
  if (typeof value === "string") {
    return scrubBillingText(value, knownEmail);
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubBillingLogDetails(item, knownEmail, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (REDACTED_LOG_KEYS.has(key.toLowerCase())) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = scrubBillingLogDetails(entry, knownEmail, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function isTimeoutError(error: unknown, message: string): boolean {
  if (error && typeof error === "object") {
    const err = error as { name?: unknown; code?: unknown; timedOut?: unknown };
    if (err.timedOut === true) return true;
    if (err.name === "AbortError" || err.name === "TimeoutError") return true;
    if (err.code === "57014" || err.code === "ETIMEDOUT" || err.code === "ECONNABORTED") {
      return true;
    }
  }
  return /\b(timeout|timed out|deadline)\b/i.test(message);
}

/**
 * Extracts non-PII diagnostic fields from an error for safe structured logging.
 */
export function buildSafeErrorDiagnostics(error: unknown): {
  code?: string;
  name?: string;
  timedOut: boolean;
} {
  const code =
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined;
  const name = error instanceof Error
    ? error.name
    : error &&
        typeof error === "object" &&
        "name" in error &&
        typeof (error as { name?: unknown }).name === "string"
      ? (error as { name: string }).name
      : undefined;
  return {
    ...(code ? { code } : {}),
    ...(name ? { name } : {}),
    timedOut: isTimeoutError(error, extractErrorMessage(error)),
  };
}

/**
 * Wraps a structured `logStep` callback so emails, customer/session/token
 * identifiers, and checkout URLs in step names or detail payloads are scrubbed
 * before reaching stdout/logs.
 */
export function createEmailScrubbedLogStep(
  logStep: (step: string, details?: unknown) => void,
  getKnownEmail?: () => string | undefined,
): (step: string, details?: unknown) => void {
  return (step: string, details?: unknown) => {
    const knownEmail = getKnownEmail?.();
    const safeStep = scrubBillingText(step, knownEmail);
    if (details === undefined) {
      logStep(safeStep);
      return;
    }
    logStep(safeStep, scrubBillingLogDetails(details, knownEmail));
  };
}
