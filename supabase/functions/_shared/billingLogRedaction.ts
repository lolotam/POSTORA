const EMAIL_PATTERN = /(?<![A-Z0-9._%+-])[A-Z0-9._%+-]+@(?:[A-Z0-9-]+\.)+[A-Z]{2,}/gi;
const STRIPE_CUSTOMER_PATTERN = /(?<![A-Za-z0-9])cus_[A-Za-z0-9_]+/g;
const STRIPE_SESSION_PATTERN = /(?<![A-Za-z0-9])cs_(?:test_|live_)?[A-Za-z0-9_]+/g;
const STRIPE_CHECKOUT_URL_PATTERN = /\bhttps?:\/\/checkout\.stripe\.com\/[^\s"'`]+/gi;
const STRIPE_PORTAL_URL_PATTERN = /\bhttps?:\/\/billing\.stripe\.com\/[^\s"'`]+/gi;
const STRIPE_SECRET_KEY_PATTERN = /(?<![A-Za-z0-9])(?:sk|rk)_(?:live|test)_[A-Za-z0-9_]+/g;
const STRIPE_WEBHOOK_SECRET_PATTERN = /(?<![A-Za-z0-9])whsec_[A-Za-z0-9_]+/g;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT_RUN_PATTERN = /[A-Za-z0-9_.-]+/g;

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

function findJwtPrefixEnd(segment: string): number | null {
  if (segment.startsWith("eyJ") && segment.length >= 13) {
    return 0;
  }
  const underscoreIdx = segment.indexOf("_eyJ");
  const hyphenIdx = segment.indexOf("-eyJ");
  let candidate = -1;
  if (underscoreIdx >= 0 && hyphenIdx >= 0) {
    candidate = Math.min(underscoreIdx, hyphenIdx);
  } else if (underscoreIdx >= 0) {
    candidate = underscoreIdx;
  } else if (hyphenIdx >= 0) {
    candidate = hyphenIdx;
  }
  if (candidate < 0) {
    return null;
  }
  const jwtStart = candidate + 1;
  return segment.length - jwtStart >= 13 ? jwtStart : null;
}

function findNextJwtDelimiterInSignature(segment: string): number | null {
  if (segment.length < 24) {
    return null;
  }
  const underscoreIdx = segment.indexOf("_eyJ", 10);
  const hyphenIdx = segment.indexOf("-eyJ", 10);
  let candidate = -1;
  if (underscoreIdx >= 0 && hyphenIdx >= 0) {
    candidate = Math.min(underscoreIdx, hyphenIdx);
  } else if (underscoreIdx >= 0) {
    candidate = underscoreIdx;
  } else if (hyphenIdx >= 0) {
    candidate = hyphenIdx;
  }
  if (candidate < 0) {
    return null;
  }
  return segment.length - (candidate + 1) >= 13 ? candidate : null;
}

function redactJwtsInText(text: string): string {
  return text.replace(JWT_RUN_PATTERN, (run) => {
    if (!run.includes("eyJ")) return run;
    const segments = run.split(".");
    if (segments.length < 3) return run;
    const out: string[] = [];
    let changed = false;
    for (let i = 0; i < segments.length; ) {
      if (
        i + 2 < segments.length &&
        segments[i + 1].length >= 10 &&
        segments[i + 2].length >= 10
      ) {
        const jwtStart = findJwtPrefixEnd(segments[i]);
        if (jwtStart !== null) {
          const chainParts = [`${segments[i].slice(0, jwtStart)}[REDACTED_TOKEN]`];
          while (
            i + 4 < segments.length &&
            segments[i + 3].length >= 10 &&
            segments[i + 4].length >= 10
          ) {
            const delimIdx = findNextJwtDelimiterInSignature(segments[i + 2]);
            if (delimIdx === null) break;
            chainParts.push(`${segments[i + 2][delimIdx]}[REDACTED_TOKEN]`);
            i += 2;
          }
          out.push(chainParts.length === 1 ? chainParts[0] : chainParts.join(""));
          changed = true;
          i += 3;
          continue;
        }
      }
      out.push(segments[i]);
      i += 1;
    }
    return changed ? out.join(".") : run;
  });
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
  const afterBearerAndUrls = scrubEmailsFromMessage(message, knownEmail)
    .replace(STRIPE_CHECKOUT_URL_PATTERN, "[REDACTED_URL]")
    .replace(STRIPE_PORTAL_URL_PATTERN, "[REDACTED_URL]")
    .replace(BEARER_TOKEN_PATTERN, "Bearer [REDACTED]");
  return redactJwtsInText(afterBearerAndUrls)
    .replace(STRIPE_SESSION_PATTERN, "[REDACTED_SESSION]")
    .replace(STRIPE_CUSTOMER_PATTERN, "[REDACTED_CUSTOMER]")
    .replace(STRIPE_SECRET_KEY_PATTERN, "[REDACTED_KEY]")
    .replace(STRIPE_WEBHOOK_SECRET_PATTERN, "[REDACTED_SECRET]");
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
