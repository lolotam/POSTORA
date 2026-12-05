export const AI_CONNECTION_REQUIRED = "AI_CONNECTION_REQUIRED";
export const AI_USER_KEY_INVALID = "AI_USER_KEY_INVALID";
export const AI_PROVIDER_UNREACHABLE = "AI_PROVIDER_UNREACHABLE";

export class ProviderHttpError extends Error {
  status: number;
  provider: string;
  credentialSource: "user" | "platform";

  constructor(message: string, details: {
    status: number;
    provider: string;
    credentialSource: "user" | "platform";
  }) {
    super(message);
    this.name = "ProviderHttpError";
    this.status = details.status;
    this.provider = details.provider;
    this.credentialSource = details.credentialSource;
  }
}

/**
 * Strips the query string out of every URL in a message and redacts a parameter
 * that names a credential, whether or not it sits inside a URL.
 *
 * WHY this exists
 * A provider request that carries its credential in the URL puts that credential in
 * every error message about the request: a fetch rejection embeds the URL, a proxy
 * log line embeds it, an access log embeds it. The query string is the part that
 * holds the secret, so it goes; the origin and the path stay, because they say
 * which provider was reached and carry nothing secret.
 */
export function redactProviderUrl(message: string): string {
  return message
    // A whole URL: keep the origin and the path, drop the query string.
    .replace(/(https?:\/\/[^\s"'<>?]+)\?[^\s"'<>]*/g, "$1?[REDACTED]")
    // A credential-named parameter on its own, with or without a URL around it.
    .replace(
      /((?:^|[?&\s])(?:key|api[_-]?key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|device[_-]?code|code[_-]?verifier|poll[_-]?token|secret|password|auth)=)[^&\s"'<>]*/gi,
      "$1[REDACTED]",
    );
}

function expandKnownSecretVariants(secret: string): string[] {
  const variants = new Set<string>([secret]);
  const urlEncoded = encodeURIComponent(secret);
  variants.add(urlEncoded);
  variants.add(urlEncoded.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()));
  variants.add(new URLSearchParams([["k", secret]]).toString().slice(2));
  const jsonEscaped = JSON.stringify(secret).slice(1, -1);
  variants.add(jsonEscaped);
  variants.add(jsonEscaped.replace(/\//g, "\\/"));
  return Array.from(variants).filter((v) => v.length > 0);
}

function normalizeKnownSecrets(knownSecrets?: string | readonly string[]): string[] {
  const raw = typeof knownSecrets === "string"
    ? (knownSecrets ? [knownSecrets] : [])
    : (knownSecrets ?? []).filter((s) => typeof s === "string" && s.length > 0);
  const expanded = raw.flatMap(expandKnownSecretVariants);
  return Array.from(new Set(expanded)).sort((a, b) => b.length - a.length);
}

/**
 * Redacts explicit secrets, URL query strings, key/value credentials, Bearer/Basic
 * headers, JWTs, known API token prefixes, and long hex/base64 opaque tokens
 * BEFORE truncating so a boundary slice never leaves a secret prefix intact.
 */
export function redactSensitiveTokens(message: string, knownSecrets?: string | readonly string[]): string {
  let out = message;
  for (const secret of normalizeKnownSecrets(knownSecrets)) {
    out = out.split(secret).join("[REDACTED]");
  }
  out = redactProviderUrl(out)
    .replace(/["']?(authorization|x-api-key)["']?\s*[:=]\s*[^\r\n,}]+/gi, "$1: [REDACTED]")
    .replace(
      /["']?(access_token|refresh_token|client_secret|api_key|api-key|id_token|device_code|code_verifier|poll_token|secret|password)["']?\s*:\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,}\r\n]+)/gi,
      "$1: [REDACTED]",
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, "[REDACTED]")
    .replace(/\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
    .replace(/\b(?:sk|pk|rk|xoxb|xoxp)-[A-Za-z0-9_-]{10,}\b/gi, "[REDACTED]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{10,}\b/g, "[REDACTED]")
    .replace(/\b[0-9a-f]{24,}\b/gi, "[REDACTED]")
    .replace(/\b(?=[A-Za-z0-9+/]*[A-Za-z])(?=[A-Za-z0-9+/]*[0-9])[A-Za-z0-9+/]{32,}={0,2}\b/g, "[REDACTED]")
    .replace(/\b(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{28,}\b/g, "[REDACTED]");
  return out;
}

export function redactProviderError(
  message: string,
  knownSecrets: string | readonly string[],
  maxLen = 500,
): string {
  return redactSensitiveTokens(message, knownSecrets).slice(0, maxLen);
}

/**
 * Accepts only short, token-free error codes matching `[a-z0-9_.-]{1,64}`.
 * Redaction runs first so known credentials and embedded tokens (JWTs, sk-*,
 * long hex/base64) become `[REDACTED]` and are rejected instead of being
 * forwarded to logs or responses.
 */
export function sanitizeErrorCode(
  raw: unknown,
  knownSecrets?: string | readonly string[],
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const secrets = normalizeKnownSecrets(knownSecrets);
  const redacted = redactSensitiveTokens(trimmed, secrets);
  if (redacted !== trimmed) return undefined;
  const normalized = redacted.toLowerCase();
  if (secrets.some((s) => s.length >= 4 && normalized.includes(s.toLowerCase()))) {
    return undefined;
  }
  return /^[a-z0-9_.-]{1,64}$/.test(normalized) ? normalized : undefined;
}

/** Strips CR/LF and non-ASCII bytes so Response header construction cannot throw. */
export function sanitizeHeaderValue(value: string, maxLen = 300): string {
  return value.replace(/[\r\n]+/g, " ").replace(/[^\x20-\x7E]/g, "").trim().slice(0, maxLen);
}
