export const AI_CONNECTION_REQUIRED = "AI_CONNECTION_REQUIRED";
export const AI_USER_KEY_INVALID = "AI_USER_KEY_INVALID";
export const AI_USER_OAUTH_REAUTH_REQUIRED = "AI_USER_OAUTH_REAUTH_REQUIRED";
export const AI_USER_PROVIDER_TOOLS_UNSUPPORTED = "AI_USER_PROVIDER_TOOLS_UNSUPPORTED";
export const AI_PROVIDER_UNREACHABLE = "AI_PROVIDER_UNREACHABLE";

export const USER_MODEL_ID_REGEX = /^[A-Za-z0-9._:/@-]{1,200}$/;

export class ProviderHttpError extends Error {
  status: number;
  provider: string;
  credentialSource: "user" | "platform";
  authMethod?: "api_key" | "oauth";
  credentialRevision?: number | null;

  constructor(message: string, details: {
    status: number;
    provider: string;
    credentialSource: "user" | "platform";
    authMethod?: "api_key" | "oauth";
    credentialRevision?: number | null;
  }) {
    super(message);
    this.name = "ProviderHttpError";
    this.status = details.status;
    this.provider = details.provider;
    this.credentialSource = details.credentialSource;
    this.authMethod = details.authMethod;
    this.credentialRevision = details.credentialRevision;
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

type SecretMatcher =
  | { kind: "literal"; length: number; value: string; canonicalLower: string }
  | { kind: "percent"; length: number; regex: RegExp; canonicalLower: string };

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPercentInsensitiveRegex(encoded: string): RegExp {
  const pattern = encoded
    .split(/(%[0-9A-Fa-f]{2})/g)
    .map((part) => {
      if (!/^%[0-9A-Fa-f]{2}$/.test(part)) return escapeRegExp(part);
      const h1 = /[A-Fa-f]/.test(part[1]) ? `[${part[1].toLowerCase()}${part[1].toUpperCase()}]` : part[1];
      const h2 = /[A-Fa-f]/.test(part[2]) ? `[${part[2].toLowerCase()}${part[2].toUpperCase()}]` : part[2];
      return `%${h1}${h2}`;
    })
    .join("");
  return new RegExp(pattern, "g");
}

function addEncodedVariant(
  encoded: string,
  secret: string,
  percentMap: Map<string, SecretMatcher>,
  literalSet: Set<string>,
): void {
  if (!encoded || encoded === secret) return;
  if (/%[0-9A-Fa-f]{2}/.test(encoded)) {
    const key = encoded.replace(/%[0-9A-Fa-f]{2}/g, (hex) => hex.toLowerCase());
    if (!percentMap.has(key)) {
      percentMap.set(key, {
        kind: "percent",
        length: encoded.length,
        regex: buildPercentInsensitiveRegex(encoded),
        canonicalLower: key.toLowerCase(),
      });
    }
    return;
  }
  literalSet.add(encoded);
}

function buildSecretMatchers(knownSecrets?: string | readonly string[]): SecretMatcher[] {
  const raw = typeof knownSecrets === "string"
    ? (knownSecrets ? [knownSecrets] : [])
    : (knownSecrets ?? []).filter((s) => typeof s === "string" && s.length > 0);
  const literalSet = new Set<string>();
  const percentMap = new Map<string, SecretMatcher>();

  for (const secret of raw) {
    literalSet.add(secret);
    // Unpaired UTF-16 surrogates throw URIError in encodeURIComponent; keep literal/JSON variants.
    try {
      addEncodedVariant(encodeURIComponent(secret), secret, percentMap, literalSet);
    } catch {
      // Ignore unencodable malformed UTF-16 sequences; literal secret remains registered.
    }
    try {
      addEncodedVariant(new URLSearchParams([["k", secret]]).toString().slice(2), secret, percentMap, literalSet);
    } catch {
      // Ignore unencodable malformed UTF-16 sequences; literal secret remains registered.
    }
    try {
      const jsonEscaped = JSON.stringify(secret).slice(1, -1);
      if (jsonEscaped) {
        literalSet.add(jsonEscaped);
        literalSet.add(jsonEscaped.replace(/\//g, "\\/"));
      }
    } catch {
      // Ignore unexpected JSON serialization failures.
    }
  }

  const matchers: SecretMatcher[] = [
    ...Array.from(literalSet, (value): SecretMatcher => ({
      kind: "literal",
      length: value.length,
      value,
      canonicalLower: value.toLowerCase(),
    })),
    ...Array.from(percentMap.values()),
  ];
  return matchers.sort((a, b) => b.length - a.length);
}

function applySecretMatchers(message: string, matchers: readonly SecretMatcher[]): string {
  let out = message;
  for (const matcher of matchers) {
    if (matcher.kind === "literal") {
      out = out.split(matcher.value).join("[REDACTED]");
    } else {
      matcher.regex.lastIndex = 0;
      out = out.replace(matcher.regex, "[REDACTED]");
    }
  }
  return out;
}

/**
 * Redacts explicit secrets, URL query strings, key/value credentials, Bearer/Basic
 * headers, JWTs, known API token prefixes, and long hex/base64 opaque tokens
 * BEFORE truncating so a boundary slice never leaves a secret prefix intact.
 */
export function redactSensitiveTokens(message: string, knownSecrets?: string | readonly string[]): string {
  let out = applySecretMatchers(message, buildSecretMatchers(knownSecrets));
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
  const matchers = buildSecretMatchers(knownSecrets);
  const redacted = redactSensitiveTokens(trimmed, knownSecrets);
  if (redacted !== trimmed) return undefined;
  const normalized = redacted.toLowerCase();
  if (matchers.some((m) => m.length >= 4 && normalized.includes(m.canonicalLower))) {
    return undefined;
  }
  return /^[a-z0-9_.-]{1,64}$/.test(normalized) ? normalized : undefined;
}

/** Strips CR/LF and non-ASCII bytes so Response header construction cannot throw. */
export function sanitizeHeaderValue(value: string, maxLen = 300): string {
  return value.replace(/[\r\n]+/g, " ").replace(/[^\x20-\x7E]/g, "").trim().slice(0, maxLen);
}
