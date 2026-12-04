import { validateWebhookTarget } from "./webhookSecurity.ts";

export const MEDIA_URL_NOT_ALLOWED = "MEDIA_URL_NOT_ALLOWED";
export const MEDIA_URL_TIMEOUT = "MEDIA_URL_TIMEOUT";
export const MEDIA_URL_TOO_LARGE = "MEDIA_URL_TOO_LARGE";
export const INVALID_MEDIA_URL = "INVALID_MEDIA_URL";

export const DEFAULT_MEDIA_PROBE_TIMEOUT_MS = 10_000;
export const DEFAULT_MEDIA_MAX_REDIRECTS = 5;
export const DEFAULT_MEDIA_PROBE_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MEDIA_PROBE_PREFIX_BYTES = 64 * 1024;

export type MediaUrlErrorCode =
  | typeof MEDIA_URL_NOT_ALLOWED
  | typeof MEDIA_URL_TIMEOUT
  | typeof MEDIA_URL_TOO_LARGE;

export type DnsResolver = (
  hostname: string,
  recordType: "A" | "AAAA",
) => Promise<string[]>;

export type MediaFetcher = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface ProbeMediaUrlOptions {
  fetcher?: MediaFetcher;
  /**
   * Optional DNS resolver dependency. Defaults to `Deno.resolveDns` whenever
   * omitted, even when a custom `fetcher` is supplied.
   *
   * Known platform limitation (same check-then-fetch DNS constraint as webhooks):
   * DNS records are resolved and validated before each hop's `fetch`, but Deno's
   * `fetch` API does not let us pin the validated IP onto the underlying socket, so
   * a short-TTL DNS-rebinding race between validation and connect is not eliminated.
   */
  resolveDns?: DnsResolver | null;
  timeoutMs?: number;
  maxRedirects?: number;
  maxBytes?: number;
  /**
   * When true, enforces `maxBytes` against `Content-Length` (on both `HEAD`
   * and `GET`) and streamed `GET` bytes. When false, leaves upload size limits
   * to the downstream uploader and only reads a bounded `64 KiB` prefix on
   * `GET` fallback to confirm stream reachability.
   * Defaults to `options.maxBytes !== undefined`.
   */
  enforceMaxBytes?: boolean;
}

export type ProbeMediaUrlResult =
  | { ok: true; contentType: string | null; finalUrl: string }
  | { ok: false; status: number; error: string };

export class MediaUrlSecurityError extends Error {
  readonly code: MediaUrlErrorCode;

  constructor(code: MediaUrlErrorCode, message: string) {
    super(message);
    this.name = "MediaUrlSecurityError";
    this.code = code;
  }
}

function normalizeHostname(rawHostname: string): string {
  return rawHostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function isIpv4Literal(hostname: string): boolean {
  const parts = hostname.split(".");
  return parts.length === 4 && parts.every((part) => {
    const n = Number(part);
    return part.length > 0 && /^\d+$/.test(part) && Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function isIpLiteral(hostname: string): boolean {
  const bare = normalizeHostname(hostname);
  return bare.includes(":") || isIpv4Literal(bare);
}

function expandMixedIpv6(address: string): string {
  const lastColon = address.lastIndexOf(":");
  if (lastColon === -1) return address;
  const tail = address.slice(lastColon + 1);
  if (!tail.includes(".")) return address;
  if (!isIpv4Literal(tail)) return address;
  const octets = tail.split(".").map(Number);
  const hi = ((octets[0] << 8) | octets[1]).toString(16);
  const lo = ((octets[2] << 8) | octets[3]).toString(16);
  return `${address.slice(0, lastColon + 1)}${hi}:${lo}`;
}

function parseIpv6Groups(hostname: string): number[] | null {
  const address = expandMixedIpv6(normalizeHostname(hostname));
  if (!address.includes(":")) return null;
  const segments = address.split("::");
  if (segments.length > 2) return null;
  const left = segments[0] ? segments[0].split(":") : [];
  const right = segments[1] ? segments[1].split(":") : [];
  if (left.concat(right).some((part) => !/^[\da-f]{1,4}$/i.test(part))) {
    return null;
  }
  const missing = 8 - left.length - right.length;
  if (segments.length === 2 && missing < 0) return null;
  const groups = segments.length === 2
    ? [...left, ...Array(missing).fill("0"), ...right]
    : left;
  if (groups.length !== 8) return null;
  return groups.map((group) => Number.parseInt(group, 16));
}

function embeddedIpv4IsUnsafe(hiWord: number, loWord: number): boolean {
  const ipv4 = `${hiWord >> 8}.${hiWord & 255}.${loWord >> 8}.${loWord & 255}`;
  return validateWebhookTarget(`https://${ipv4}/`) !== null;
}

/**
 * Additional reserved/transition IPv6 checks complementing `validateWebhookTarget`
 * so IPv6 edge cases fail closed regardless of webhookSecurity version.
 */
function isAdditionalUnsafeIpv6(hostname: string): boolean {
  const bare = normalizeHostname(hostname);
  if (!bare.includes(":")) return false;
  const values = parseIpv6Groups(bare);
  if (!values) return true;
  const nat64WellKnown = values[0] === 0x0064 && values[1] === 0xff9b &&
    values.slice(2, 6).every((value) => value === 0);
  if (nat64WellKnown) return embeddedIpv4IsUnsafe(values[6], values[7]);
  if (values[0] === 0x2002) return embeddedIpv4IsUnsafe(values[1], values[2]);
  return (values[0] & 0xffc0) === 0xfec0 ||
    (values[0] === 0x0100 && values[1] === 0 && values[2] === 0 && values[3] === 0) ||
    (values[0] === 0x0064 && values[1] === 0xff9b && values[2] === 0x0001) ||
    (values[0] === 0x2001 && values[1] === 0x0000);
}

/**
 * Validates static destination rules for a media URL (http/https only, no
 * credentials, no internal hostnames or private/reserved/IPv6 addresses).
 */
export function validateMediaUrlDestination(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; code: typeof MEDIA_URL_NOT_ALLOWED; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(trimmed)) {
    return {
      ok: false,
      code: MEDIA_URL_NOT_ALLOWED,
      error: "media_url must be a public HTTP(S) URL without embedded credentials",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      code: MEDIA_URL_NOT_ALLOWED,
      error: "media_url must be a valid public HTTP(S) URL",
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      code: MEDIA_URL_NOT_ALLOWED,
      error: "media_url must use http or https",
    };
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return {
      ok: false,
      code: MEDIA_URL_NOT_ALLOWED,
      error: "media_url must not contain embedded credentials",
    };
  }

  const probe = new URL(parsed.toString());
  probe.protocol = "https:";
  if (
    validateWebhookTarget(probe.toString()) !== null ||
    isAdditionalUnsafeIpv6(parsed.hostname)
  ) {
    return {
      ok: false,
      code: MEDIA_URL_NOT_ALLOWED,
      error: "media_url must target a public host",
    };
  }

  return { ok: true, url: parsed };
}

function isPublicResolvedIp(rawIp: string): boolean {
  const clean = normalizeHostname(rawIp);
  if (!isIpLiteral(clean)) return false;
  const probeUrl = clean.includes(":") ? `https://[${clean}]/` : `https://${clean}/`;
  try {
    new URL(probeUrl);
  } catch {
    return false;
  }
  return validateWebhookTarget(probeUrl) === null && !isAdditionalUnsafeIpv6(clean);
}

async function resolveDnsWithTimeout(
  hostname: string,
  recordType: "A" | "AAAA",
  resolveDns: DnsResolver,
  deadline: number,
): Promise<string[]> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    throw new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Media URL DNS lookup timed out");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lookup = Promise.resolve().then(() => resolveDns(hostname, recordType));
  lookup.catch(() => {});
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Media URL DNS lookup timed out")),
      Math.max(1, remainingMs),
    );
  });
  try {
    return await Promise.race([lookup, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function isDnsNotFoundError(err: unknown): boolean {
  if (typeof Deno !== "undefined" && Deno.errors?.NotFound && err instanceof Deno.errors.NotFound) {
    return true;
  }
  if (!err || typeof err !== "object") return false;
  const record = err as { name?: unknown; code?: unknown; message?: unknown };
  if (record.name === "NotFound") return true;
  if (record.code === "ENOTFOUND" || record.code === "ENODATA") return true;
  if (typeof record.message === "string") {
    return /\b(NXDOMAIN|ENOTFOUND|ENODATA|NODATA)\b/i.test(record.message);
  }
  return false;
}

/**
 * Validates a media URL and resolves its hostname via DNS before any connection.
 * Throws `MediaUrlSecurityError` on blocked schemes, credentials, private/reserved
 * IPs, failed DNS resolution, or DNS timeout.
 *
 * Known platform limitation (same check-then-fetch DNS constraint as webhooks):
 * DNS records are checked before `fetch`, without pinning the resolved IP on the socket.
 */
export async function assertPublicMediaUrl(
  rawUrl: string,
  options: { resolveDns?: DnsResolver | null; deadline?: number } = {},
): Promise<URL> {
  const check = validateMediaUrlDestination(rawUrl);
  if (!check.ok) {
    throw new MediaUrlSecurityError(check.code, check.error);
  }

  const hostname = normalizeHostname(check.url.hostname);
  const dnsResolver = options.resolveDns !== undefined
    ? options.resolveDns
    : ((host: string, recordType: "A" | "AAAA") => Deno.resolveDns(host, recordType));

  if (!dnsResolver || isIpLiteral(hostname)) {
    return check.url;
  }

  const deadline = options.deadline ?? Date.now() + DEFAULT_MEDIA_PROBE_TIMEOUT_MS;
  const [ipv4Result, ipv6Result] = await Promise.allSettled([
    resolveDnsWithTimeout(hostname, "A", dnsResolver, deadline),
    resolveDnsWithTimeout(hostname, "AAAA", dnsResolver, deadline),
  ]);

  for (const result of [ipv4Result, ipv6Result]) {
    if (result.status !== "rejected") continue;
    if (result.reason instanceof MediaUrlSecurityError) {
      throw result.reason;
    }
    if (!isDnsNotFoundError(result.reason)) {
      throw new MediaUrlSecurityError(
        MEDIA_URL_NOT_ALLOWED,
        "Unable to resolve media URL hostname",
      );
    }
  }

  const ips = [
    ...(ipv4Result.status === "fulfilled" ? ipv4Result.value : []),
    ...(ipv6Result.status === "fulfilled" ? ipv6Result.value : []),
  ];

  if (ips.length === 0) {
    throw new MediaUrlSecurityError(
      MEDIA_URL_NOT_ALLOWED,
      "Unable to resolve media URL hostname",
    );
  }

  if (ips.some((ip) => !isPublicResolvedIp(ip))) {
    throw new MediaUrlSecurityError(
      MEDIA_URL_NOT_ALLOWED,
      "media_url resolves to a non-public address",
    );
  }

  return check.url;
}

async function fetchHopWithDeadline(
  url: URL,
  method: "HEAD" | "GET",
  fetcher: MediaFetcher,
  deadline: number,
): Promise<Response> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    throw new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Media URL probe timed out");
  }
  const controller = new AbortController();
  const timeout = setTimeout(
    () =>
      controller.abort(
        new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Media URL probe timed out"),
      ),
    Math.max(1, remainingMs),
  );
  try {
    return await fetcher(url.toString(), {
      method,
      redirect: "manual",
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof MediaUrlSecurityError) throw err;
    if (controller.signal.aborted || (err instanceof DOMException && err.name === "TimeoutError")) {
      throw new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Media URL probe timed out");
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

interface RedirectFetchOptions {
  method: "HEAD" | "GET";
  fetcher: MediaFetcher;
  resolveDns?: DnsResolver | null;
  deadline: number;
  maxRedirects: number;
}

async function fetchValidatedRedirects(
  initialUrl: string,
  options: RedirectFetchOptions,
): Promise<{ response: Response; finalUrl: string }> {
  let target = initialUrl;
  for (let redirects = 0; redirects <= options.maxRedirects; redirects++) {
    const validatedUrl = await assertPublicMediaUrl(target, {
      resolveDns: options.resolveDns,
      deadline: options.deadline,
    });
    const response = await fetchHopWithDeadline(
      validatedUrl,
      options.method,
      options.fetcher,
      options.deadline,
    );
    if (response.status < 300 || response.status >= 400) {
      return { response, finalUrl: validatedUrl.toString() };
    }
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => {});
    if (!location) {
      return { response, finalUrl: validatedUrl.toString() };
    }
    if (redirects >= options.maxRedirects) {
      throw new MediaUrlSecurityError(MEDIA_URL_NOT_ALLOWED, "Media URL redirect limit exceeded");
    }
    target = new URL(location, validatedUrl).toString();
  }
  throw new MediaUrlSecurityError(MEDIA_URL_NOT_ALLOWED, "Media URL redirect limit exceeded");
}

/**
 * Strips query parameters, fragments, and embedded credentials from a media URL
 * before logging or formatting diagnostic messages.
 */
export function redactMediaUrlForDiagnostics(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return "[invalid-url]";
  }
}

/** Redacts any URL substrings embedded inside an error or diagnostic message. */
export function redactUrlsInMessage(message: string): string {
  return message.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s)"'<>]+/gi, (match) =>
    redactMediaUrlForDiagnostics(match)
  );
}

function isDeclaredContentLengthWithinLimit(
  contentLengthHeader: string | null,
  maxBytes: number,
): boolean {
  if (contentLengthHeader === null || contentLengthHeader.trim() === "") return true;
  const declared = Number(contentLengthHeader);
  return !Number.isFinite(declared) || declared <= maxBytes;
}

async function probeResponseBody(
  response: Response,
  options: {
    enforceMaxBytes: boolean;
    maxBytes: number;
    prefixBytes: number;
    deadline: number;
  },
): Promise<void> {
  if (
    options.enforceMaxBytes &&
    !isDeclaredContentLengthWithinLimit(response.headers.get("content-length"), options.maxBytes)
  ) {
    await response.body?.cancel().catch(() => {});
    throw new MediaUrlSecurityError(
      MEDIA_URL_TOO_LARGE,
      `Media URL response exceeds ${options.maxBytes} bytes`,
    );
  }
  if (!response.body) return;
  const reader = response.body.getReader();
  let total = 0;
  try {
    for (;;) {
      const remainingMs = options.deadline - Date.now();
      if (remainingMs <= 0) {
        throw new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Media URL probe timed out");
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const readPromise = reader.read();
      readPromise.catch(() => {});
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Media URL probe timed out")),
          Math.max(1, remainingMs),
        );
      });
      const { done, value } = await Promise.race([readPromise, timeoutPromise]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (options.enforceMaxBytes) {
          if (total > options.maxBytes) {
            throw new MediaUrlSecurityError(
              MEDIA_URL_TOO_LARGE,
              `Media URL response exceeds ${options.maxBytes} bytes`,
            );
          }
        } else if (total >= options.prefixBytes) {
          // Stream reachability confirmed; leave large-file size enforcement to the uploader.
          break;
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * Safely probes a caller-supplied media URL (`HEAD` with `GET` fallback),
 * validating scheme, credentials, public IP / DNS, every redirect hop, timeout,
 * and optional size cap or bounded GET prefix before returning.
 */
export async function probeMediaUrl(
  rawUrl: string,
  options: ProbeMediaUrlOptions = {},
): Promise<ProbeMediaUrlResult> {
  const fetcher: MediaFetcher = options.fetcher ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_MEDIA_PROBE_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MEDIA_MAX_REDIRECTS;
  const maxBytes = options.maxBytes ?? DEFAULT_MEDIA_PROBE_MAX_BYTES;
  const enforceMaxBytes = options.enforceMaxBytes ?? (options.maxBytes !== undefined);
  const deadline = Date.now() + timeoutMs;

  const head = await fetchValidatedRedirects(rawUrl, {
    method: "HEAD",
    fetcher,
    resolveDns: options.resolveDns,
    deadline,
    maxRedirects,
  });
  const headType = head.response.headers.get("content-type");
  const headContentLength = head.response.headers.get("content-length");
  await head.response.body?.cancel().catch(() => {});

  if (head.response.ok) {
    if (enforceMaxBytes && !isDeclaredContentLengthWithinLimit(headContentLength, maxBytes)) {
      throw new MediaUrlSecurityError(
        MEDIA_URL_TOO_LARGE,
        `Media URL response exceeds ${maxBytes} bytes`,
      );
    }
    return { ok: true, contentType: headType, finalUrl: head.finalUrl };
  }

  const get = await fetchValidatedRedirects(rawUrl, {
    method: "GET",
    fetcher,
    resolveDns: options.resolveDns,
    deadline,
    maxRedirects,
  });
  const getType = get.response.headers.get("content-type") || headType;
  if (!get.response.ok) {
    await get.response.body?.cancel().catch(() => {});
    return {
      ok: false,
      status: get.response.status,
      error: `URL not accessible (HTTP ${get.response.status}). Ensure it is a direct, public link to a media file.`,
    };
  }

  await probeResponseBody(get.response, {
    enforceMaxBytes,
    maxBytes,
    prefixBytes: DEFAULT_MEDIA_PROBE_PREFIX_BYTES,
    deadline,
  });
  return { ok: true, contentType: getType, finalUrl: get.finalUrl };
}
