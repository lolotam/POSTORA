const EMAIL_PATTERN = /(?<![A-Z0-9._%+-])[A-Z0-9._%+-]+@(?:[A-Z0-9-]+\.)+[A-Z]{2,}/gi;
const STRIPE_CUSTOMER_PATTERN = /(?<![A-Za-z0-9])cus_[A-Za-z0-9_]+/g;
const STRIPE_SESSION_PATTERN = /(?<![A-Za-z0-9])cs_(?:test_|live_)?[A-Za-z0-9_]+/g;
const STRIPE_CHECKOUT_URL_PATTERN = /\bhttps?:\/\/checkout\.stripe\.com\/[^\s"'`]+/gi;
const STRIPE_PORTAL_URL_PATTERN = /\bhttps?:\/\/billing\.stripe\.com\/[^\s"'`]+/gi;
const STRIPE_SECRET_KEY_PATTERN = /(?<![A-Za-z0-9])(?:sk|rk)_(?:live|test)_[A-Za-z0-9_]+/g;
const STRIPE_WEBHOOK_SECRET_PATTERN = /(?<![A-Za-z0-9])whsec_[A-Za-z0-9_]+/g;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT_CANDIDATE_PATTERN = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g;

const MAX_DIAGNOSTIC_FIELD_LENGTH = 120;

const REDACTED_LOG_KEYS = new Set([
  "customerid",
  "stripecustomerid",
  "sessionid",
  "checkouturl",
  "url",
  "token",
  "accesstoken",
  "refreshtoken",
  "authorization",
  "apikey",
  "xapikey",
  "secret",
  "webhooksecret",
  "clientsecret",
  "privatekey",
  "password",
  "cookie",
  "setcookie",
]);

function normalizeLogKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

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
  try {
    if (typeof error === "object" && error !== null && "message" in error) {
      const msg = (error as { message?: unknown }).message;
      if (typeof msg === "string") return msg;
    }
    return String(error);
  } catch {
    return "[Unserializable Error]";
  }
}

/**
 * Scrubs all email addresses (plus any known caller email regardless of format)
 * from a message before logging or sanitizing for the client response.
 */
export function scrubEmailsFromMessage(
  message: string,
  knownEmail?: string,
): string {
  let scrubbed = message;
  const trimmedKnown = knownEmail?.trim();
  if (trimmedKnown) {
    const escaped = trimmedKnown.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    scrubbed = scrubbed.replace(new RegExp(escaped, "gi"), () => maskEmail(trimmedKnown));
  }
  return scrubbed.replace(EMAIL_PATTERN, (match) => maskEmail(match));
}

/**
 * Scrubs emails as well as Stripe customer/session IDs, secret keys, webhook secrets,
 * checkout/portal URLs, and bearer/JWT tokens from arbitrary strings before logging
 * or returning safe error text.
 */
export function scrubBillingText(
  message: string,
  knownEmail?: string,
): string {
  return scrubEmailsFromMessage(message, knownEmail)
    .replace(STRIPE_CHECKOUT_URL_PATTERN, "[REDACTED_URL]")
    .replace(STRIPE_PORTAL_URL_PATTERN, "[REDACTED_URL]")
    .replace(STRIPE_SESSION_PATTERN, "[REDACTED_SESSION]")
    .replace(STRIPE_CUSTOMER_PATTERN, "[REDACTED_CUSTOMER]")
    .replace(STRIPE_SECRET_KEY_PATTERN, "[REDACTED_KEY]")
    .replace(STRIPE_WEBHOOK_SECRET_PATTERN, "[REDACTED_SECRET]")
    .replace(BEARER_TOKEN_PATTERN, "Bearer [REDACTED]")
    .replace(JWT_CANDIDATE_PATTERN, (match) => {
      const firstDot = match.indexOf(".");
      const firstSeg = match.slice(0, firstDot);
      if (firstSeg.startsWith("eyJ") && firstSeg.length >= 13) {
        return "[REDACTED_TOKEN]";
      }
      const idx = firstSeg.lastIndexOf("_eyJ");
      if (idx >= 0 && firstSeg.length - (idx + 1) >= 13) {
        return `${firstSeg.slice(0, idx + 1)}[REDACTED_TOKEN]`;
      }
      return match;
    });
}

/**
 * Recursively scrubs billing PII (emails, customer/session IDs, URLs, keys, tokens)
 * from structured log payloads.
 */
export function scrubBillingLogDetails(
  value: unknown,
  knownEmail?: string,
  depth = 0,
): unknown {
  if (depth > 8) return "[REDACTED]";
  if (value instanceof Error) {
    return buildSafeErrorDiagnostics(value, knownEmail);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "[Invalid Date]" : value.toISOString();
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
      const safeKey = scrubBillingText(key, knownEmail);
      if (REDACTED_LOG_KEYS.has(normalizeLogKey(key))) {
        out[safeKey] = "[REDACTED]";
      } else {
        out[safeKey] = scrubBillingLogDetails(entry, knownEmail, depth + 1);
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

function sanitizeDiagnosticField(
  raw: string | undefined,
  knownEmail?: string,
): string | undefined {
  if (!raw) return undefined;
  const scrubbed = scrubBillingText(raw, knownEmail);
  return scrubbed.length > MAX_DIAGNOSTIC_FIELD_LENGTH
    ? scrubbed.slice(0, MAX_DIAGNOSTIC_FIELD_LENGTH)
    : scrubbed;
}

/**
 * Extracts scrubbed, bounded non-PII diagnostic fields from an error for safe structured logging.
 */
export function buildSafeErrorDiagnostics(
  error: unknown,
  knownEmail?: string,
): {
  code?: string;
  name?: string;
  timedOut: boolean;
} {
  const rawCode =
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined;
  const rawName = error instanceof Error
    ? error.name
    : error &&
        typeof error === "object" &&
        "name" in error &&
        typeof (error as { name?: unknown }).name === "string"
      ? (error as { name: string }).name
      : undefined;
  const code = sanitizeDiagnosticField(rawCode, knownEmail);
  const name = sanitizeDiagnosticField(rawName, knownEmail);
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
