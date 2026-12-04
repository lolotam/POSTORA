import {
  formatTcpProxyHost,
  isInternalHostname,
  isIpLiteral,
  isPublicIpAddress,
  normalizeHostname,
} from "./publicIpPolicy.ts";

export const MEDIA_URL_NOT_ALLOWED = "MEDIA_URL_NOT_ALLOWED";
export const MEDIA_URL_TIMEOUT = "MEDIA_URL_TIMEOUT";
export const MEDIA_URL_TOO_LARGE = "MEDIA_URL_TOO_LARGE";
export const INVALID_MEDIA_URL = "INVALID_MEDIA_URL";

export const DEFAULT_MEDIA_PROBE_TIMEOUT_MS = 10_000;
export const DEFAULT_MEDIA_MAX_REDIRECTS = 5;
export const DEFAULT_MEDIA_PROBE_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MEDIA_PROBE_PREFIX_BYTES = 64 * 1024;
const STREAM_CANCEL_SETTLE_MS = 25;

export type MediaUrlErrorCode =
  | typeof MEDIA_URL_NOT_ALLOWED
  | typeof MEDIA_URL_TIMEOUT
  | typeof MEDIA_URL_TOO_LARGE;

export type DnsResolver = (
  hostname: string,
  recordType: "A" | "AAAA",
) => Promise<string[]>;

export interface HttpClientLike {
  close(): void;
}

export interface TcpProxyHttpClientOptions {
  proxy: {
    transport: "tcp";
    hostname: string;
    port: number;
  };
  poolMaxIdlePerHost?: number;
}

export type HttpClientFactory = (options: TcpProxyHttpClientOptions) => HttpClientLike;

export type MediaFetcher = (
  input: RequestInfo | URL,
  init?: RequestInit & { client?: HttpClientLike },
) => Promise<Response>;

export interface ProbeMediaUrlOptions {
  fetcher?: MediaFetcher;
  /**
   * Optional DNS resolver dependency. Defaults to `Deno.resolveDns` whenever
   * omitted, even when a custom `fetcher` is supplied.
   */
  resolveDns?: DnsResolver | null;
  /**
   * Optional HTTP client factory used to bind each hop's TCP connection to its
   * validated DNS IP (`Deno.createHttpClient` with TCP proxy transport).
   * Pass `null` in tests to skip client construction.
   */
  createHttpClient?: HttpClientFactory | null;
  timeoutMs?: number;
  maxRedirects?: number;
  maxBytes?: number;
  /**
   * When true, enforces `maxBytes` against `Content-Length` (on both `HEAD`
   * and `GET`) and streamed `GET` bytes. When false, leaves upload size limits
   * to the downstream uploader and only reads a bounded `64 KiB` prefix on
   * `GET` fallback to confirm stream reachability.
   * Defaults to `true`.
   */
  enforceMaxBytes?: boolean;
}

export type ProbeMediaUrlResult =
  | { ok: true; contentType: string | null; finalUrl: string }
  | { ok: false; status: number; error: string };

export interface ResolvedMediaDestination {
  url: URL;
  /** Validated public IP addresses returned by DNS for this hop (empty for IP literals). */
  resolvedIps: string[];
}

export class MediaUrlSecurityError extends Error {
  readonly code: MediaUrlErrorCode;

  constructor(code: MediaUrlErrorCode, message: string) {
    super(message);
    this.name = "MediaUrlSecurityError";
    this.code = code;
  }
}

/**
 * Cancels a stream/reader without letting an unresponsive underlying `cancel()`
 * promise block timeout, byte-cap, or redirect errors indefinitely.
 */
export async function cancelStreamBestEffort(
  cancelFn?: (() => Promise<unknown> | undefined) | null,
  settleMs = STREAM_CANCEL_SETTLE_MS,
): Promise<void> {
  if (!cancelFn) return;
  let pending: Promise<unknown> | undefined;
  try {
    pending = cancelFn();
  } catch {
    return;
  }
  if (!pending) return;
  const settled = Promise.resolve(pending).then(() => undefined, () => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const boundedWait = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(1, settleMs));
  });
  try {
    await Promise.race([settled, boundedWait]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Validates static destination rules for a media URL (http/https only, no
 * credentials, no internal hostnames or non-global/private/reserved IP literals).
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

  const hostname = normalizeHostname(parsed.hostname);
  if (
    isInternalHostname(hostname) ||
    (isIpLiteral(hostname) && !isPublicIpAddress(hostname))
  ) {
    return {
      ok: false,
      code: MEDIA_URL_NOT_ALLOWED,
      error: "media_url must target a public host",
    };
  }

  return { ok: true, url: parsed };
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
 * Validates a media URL, resolves its hostname via DNS, verifies every returned
 * address is globally routable, and returns the parsed URL together with the
 * validated IP list so callers can bind the socket to those exact addresses.
 */
export async function resolvePublicMediaUrl(
  rawUrl: string,
  options: { resolveDns?: DnsResolver | null; deadline?: number } = {},
): Promise<ResolvedMediaDestination> {
  const check = validateMediaUrlDestination(rawUrl);
  if (!check.ok) {
    throw new MediaUrlSecurityError(check.code, check.error);
  }

  const hostname = normalizeHostname(check.url.hostname);
  const dnsResolver = options.resolveDns !== undefined
    ? options.resolveDns
    : ((host: string, recordType: "A" | "AAAA") => Deno.resolveDns(host, recordType));

  if (!dnsResolver || isIpLiteral(hostname)) {
    return { url: check.url, resolvedIps: [] };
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

  const ipv4s = ipv4Result.status === "fulfilled" ? ipv4Result.value : [];
  const ipv6s = ipv6Result.status === "fulfilled" ? ipv6Result.value : [];
  const ips = [...ipv4s, ...ipv6s];

  if (ips.length === 0) {
    throw new MediaUrlSecurityError(
      MEDIA_URL_NOT_ALLOWED,
      "Unable to resolve media URL hostname",
    );
  }

  if (ips.some((ip) => !isPublicIpAddress(ip))) {
    throw new MediaUrlSecurityError(
      MEDIA_URL_NOT_ALLOWED,
      "media_url resolves to a non-public address",
    );
  }

  const uniqueIps = [...new Set(ips.map((ip) => normalizeHostname(ip)))];
  return { url: check.url, resolvedIps: uniqueIps };
}

/**
 * Validates a media URL and resolves its hostname via DNS before any connection.
 * Throws `MediaUrlSecurityError` on blocked schemes, credentials, private/reserved
 * IPs, failed DNS resolution, or DNS timeout.
 */
export async function assertPublicMediaUrl(
  rawUrl: string,
  options: { resolveDns?: DnsResolver | null; deadline?: number } = {},
): Promise<URL> {
  const resolved = await resolvePublicMediaUrl(rawUrl, options);
  return resolved.url;
}

function effectivePort(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === "http:" ? 80 : 443;
}

function hasNetPermissionForTarget(host: string, port: number): boolean {
  if (typeof Deno === "undefined" || typeof Deno.permissions?.querySync !== "function") {
    return false;
  }
  try {
    return Deno.permissions.querySync({ name: "net", host: `${host}:${port}` }).state === "granted";
  } catch {
    return false;
  }
}

function pickClientFactory(
  options: {
    resolvedIps: string[];
    port: number;
    useDefaultFetch: boolean;
    createHttpClient?: HttpClientFactory | null;
  },
): HttpClientFactory | null {
  if (options.resolvedIps.length === 0 || options.createHttpClient === null) return null;
  if (typeof options.createHttpClient === "function") return options.createHttpClient;
  if (!options.useDefaultFetch) return null;
  if (typeof Deno === "undefined" || typeof Deno.createHttpClient !== "function") return null;

  // In hermetic unit tests (--allow-env without --allow-net) globalThis.fetch is mocked
  // and Deno.createHttpClient would reject with NotCapable; skip client creation when net
  // access is not granted (real network calls cannot succeed without net permission either).
  const firstProxyHost = formatTcpProxyHost(options.resolvedIps[0]);
  if (!hasNetPermissionForTarget(firstProxyHost, options.port)) return null;
  return (clientOpts) => Deno.createHttpClient(clientOpts) as unknown as HttpClientLike;
}

export interface PinnedFetchRequest {
  url: URL;
  resolvedIps: string[];
  method: "HEAD" | "GET";
  signal: AbortSignal;
  fetcher: MediaFetcher;
  useDefaultFetch: boolean;
  createHttpClient?: HttpClientFactory | null;
}

export interface PinnedFetchResult {
  response: Response;
  client: HttpClientLike | null;
}

/**
 * Executes a single HTTP hop bound to the DNS-validated IP(s) via a TCP-pinned
 * `HttpClient` when available, preserving `Host` header, TLS SNI, and certificate validation.
 */
export async function fetchWithPinnedDestination(
  request: PinnedFetchRequest,
): Promise<PinnedFetchResult> {
  const port = effectivePort(request.url);
  const clientFactory = pickClientFactory({
    resolvedIps: request.resolvedIps,
    port,
    useDefaultFetch: request.useDefaultFetch,
    createHttpClient: request.createHttpClient,
  });

  if (!clientFactory) {
    const response = await request.fetcher(request.url.toString(), {
      method: request.method,
      redirect: "manual",
      signal: request.signal,
    });
    return { response, client: null };
  }

  let lastError: unknown;
  for (const ip of request.resolvedIps) {
    if (request.signal.aborted) {
      throw request.signal.reason ??
        new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Media URL request timed out");
    }
    const client = clientFactory({
      proxy: {
        transport: "tcp",
        hostname: formatTcpProxyHost(ip),
        port,
      },
      poolMaxIdlePerHost: 0,
    });
    try {
      const response = await request.fetcher(request.url.toString(), {
        method: request.method,
        redirect: "manual",
        signal: request.signal,
        client,
      });
      return { response, client };
    } catch (err) {
      try {
        client.close();
      } catch {
        // Best-effort cleanup of failed pinned client.
      }
      if (err instanceof MediaUrlSecurityError || request.signal.aborted) {
        throw err;
      }
      lastError = err;
    }
  }

  throw lastError ?? new MediaUrlSecurityError(MEDIA_URL_NOT_ALLOWED, "Unable to connect to media URL");
}

async function fetchHopWithDeadline(
  destination: ResolvedMediaDestination,
  method: "HEAD" | "GET",
  options: {
    fetcher: MediaFetcher;
    useDefaultFetch: boolean;
    createHttpClient?: HttpClientFactory | null;
    deadline: number;
  },
): Promise<PinnedFetchResult> {
  const remainingMs = options.deadline - Date.now();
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
    return await fetchWithPinnedDestination({
      url: destination.url,
      resolvedIps: destination.resolvedIps,
      method,
      signal: controller.signal,
      fetcher: options.fetcher,
      useDefaultFetch: options.useDefaultFetch,
      createHttpClient: options.createHttpClient,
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
  useDefaultFetch: boolean;
  resolveDns?: DnsResolver | null;
  createHttpClient?: HttpClientFactory | null;
  deadline: number;
  maxRedirects: number;
}

function closeHttpClientQuietly(client: HttpClientLike | null): void {
  if (!client) return;
  try {
    client.close();
  } catch {
    // Best-effort cleanup.
  }
}

async function fetchValidatedRedirects(
  initialUrl: string,
  options: RedirectFetchOptions,
): Promise<{ response: Response; finalUrl: string; client: HttpClientLike | null }> {
  let target = initialUrl;
  for (let redirects = 0; redirects <= options.maxRedirects; redirects++) {
    const destination = await resolvePublicMediaUrl(target, {
      resolveDns: options.resolveDns,
      deadline: options.deadline,
    });
    const { response, client } = await fetchHopWithDeadline(
      destination,
      options.method,
      options,
    );
    if (response.status < 300 || response.status >= 400) {
      return { response, finalUrl: destination.url.toString(), client };
    }
    const location = response.headers.get("location");
    await cancelStreamBestEffort(() => response.body?.cancel());
    closeHttpClientQuietly(client);
    if (!location) {
      return { response, finalUrl: destination.url.toString(), client: null };
    }
    if (redirects >= options.maxRedirects) {
      throw new MediaUrlSecurityError(MEDIA_URL_NOT_ALLOWED, "Media URL redirect limit exceeded");
    }
    try {
      target = new URL(location, destination.url).toString();
    } catch {
      throw new MediaUrlSecurityError(
        MEDIA_URL_NOT_ALLOWED,
        "Media URL returned an invalid redirect location",
      );
    }
  }
  throw new MediaUrlSecurityError(MEDIA_URL_NOT_ALLOWED, "Media URL redirect limit exceeded");
}

/**
 * Redacts credentials, path segments, query parameters, and fragments from a media URL
 * before logging or formatting diagnostic messages, retaining only the origin.
 */
export function redactMediaUrlForDiagnostics(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin !== "null") return parsed.origin;
    if (parsed.host) return `${parsed.protocol}//${parsed.host}`;
    return `${parsed.protocol}[redacted]`;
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
    await cancelStreamBestEffort(() => response.body?.cancel());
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
    await cancelStreamBestEffort(() => reader.cancel());
  }
}

/**
 * Safely probes a caller-supplied media URL (`HEAD` with `GET` fallback),
 * validating scheme, credentials, public IP / DNS, connection-bound IP pinning,
 * every redirect hop, timeout, and size cap (default 10 MiB) before returning.
 */
export async function probeMediaUrl(
  rawUrl: string,
  options: ProbeMediaUrlOptions = {},
): Promise<ProbeMediaUrlResult> {
  const useDefaultFetch = options.fetcher === undefined;
  const fetcher: MediaFetcher = options.fetcher ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_MEDIA_PROBE_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MEDIA_MAX_REDIRECTS;
  const maxBytes = options.maxBytes ?? DEFAULT_MEDIA_PROBE_MAX_BYTES;
  const enforceMaxBytes = options.enforceMaxBytes ?? true;
  const deadline = Date.now() + timeoutMs;

  const head = await fetchValidatedRedirects(rawUrl, {
    method: "HEAD",
    fetcher,
    useDefaultFetch,
    resolveDns: options.resolveDns,
    createHttpClient: options.createHttpClient,
    deadline,
    maxRedirects,
  });
  const headType = head.response.headers.get("content-type");
  const headContentLength = head.response.headers.get("content-length");
  await cancelStreamBestEffort(() => head.response.body?.cancel());
  closeHttpClientQuietly(head.client);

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
    useDefaultFetch,
    resolveDns: options.resolveDns,
    createHttpClient: options.createHttpClient,
    deadline,
    maxRedirects,
  });
  try {
    const getType = get.response.headers.get("content-type") || headType;
    if (!get.response.ok) {
      await cancelStreamBestEffort(() => get.response.body?.cancel());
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
  } finally {
    closeHttpClientQuietly(get.client);
  }
}
