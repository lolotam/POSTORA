import {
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

/**
 * Minimal duplex byte socket the pinned HTTP/1.1 client speaks. `Deno.TcpConn` and
 * `Deno.TlsConn` already satisfy it, so production and hermetic tests share one seam.
 */
export interface PinnedSocket {
  read(p: Uint8Array): Promise<number | null>;
  write(p: Uint8Array): Promise<number>;
  close(): void;
}

/**
 * Injectable transport seam for the IP-pinned client.
 *
 * The default dials `Deno.connect` straight at the DNS-validated IP and upgrades with
 * `Deno.startTls` against the ORIGINAL destination hostname, so the certificate (SAN/SNI)
 * is verified before a single HTTP request byte is written. Both APIs exist unchanged in
 * Deno 1.45.2 (`supabase/edge-runtime:v1.67.4`) and Deno 2.9.8.
 */
export interface PinnedDialer {
  connectTcp(options: { hostname: string; port: number }): Promise<PinnedSocket>;
  startTls(
    conn: PinnedSocket,
    options: { hostname: string; alpnProtocols?: string[]; caCerts?: string[] },
  ): Promise<PinnedSocket>;
}

export type MediaFetcher = (
  input: RequestInfo | URL,
  init?: RequestInit & { client?: HttpClientLike },
) => Promise<Response>;

export interface ProbeMediaUrlOptions {
  fetcher?: MediaFetcher;
  /**
   * Optional DNS resolver dependency. Defaults to `Deno.resolveDns` whenever
   * omitted, even when a custom `fetcher` is supplied. Pass `null` to run a pure
   * static test with no DNS and no pinning.
   */
  resolveDns?: DnsResolver | null;
  /**
   * Optional transport seam used to bind each hop to its validated IP. Defaults to
   * `defaultPinnedDialer`; only consulted when no `fetcher` is injected.
   */
  dialer?: PinnedDialer | null;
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
  /** Validated public IP addresses this hop may connect to (never empty in production). */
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

  if (isIpLiteral(hostname)) {
    // An IP literal is already its own pin. Only a pure static test (`resolveDns: null`)
    // opts out, and such a caller must also inject a `fetcher`.
    return { url: check.url, resolvedIps: options.resolveDns === null ? [] : [hostname] };
  }
  if (!dnsResolver) {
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

/** Response header block ceiling, per hop. */
const MAX_RESPONSE_HEADER_BYTES = 64 * 1024;
const PINNED_USER_AGENT = "PostoraMediaFetch/1.0";
const PINNED_READ_CHUNK_BYTES = 16 * 1024;
const LATIN1_DECODE_CHUNK_BYTES = 4096;
const HTTP_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;
const HTTP_OWS_EDGE_RE = /^[ \t]+|[ \t]+$/g;

/** Trims only SP/HTAB (HTTP OWS); JS `trim()` also strips NBSP and other non-OWS. */
function trimHttpOws(value: string): string {
  return value.replace(HTTP_OWS_EDGE_RE, "");
}

/**
 * Decodes HTTP wire bytes 1-to-1 as ISO-8859-1 code units (`0x00..0xFF`).
 * `TextDecoder("latin1")` maps via windows-1252 (`0x80` -> `U+20AC`), which crashes
 * `Headers.append`'s WebIDL `ByteString` check.
 */
function decodeLatin1Bytes(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += LATIN1_DECODE_CHUNK_BYTES) {
    const end = Math.min(i + LATIN1_DECODE_CHUNK_BYTES, bytes.byteLength);
    out += String.fromCharCode(...bytes.subarray(i, end));
  }
  return out;
}

/** Production transport: a plain TCP socket to the validated IP, TLS-upgraded per hop. */
const defaultPinnedDialer: PinnedDialer = {
  async connectTcp({ hostname, port }): Promise<PinnedSocket> {
    const conn = await Deno.connect({ hostname, port });
    return conn as unknown as PinnedSocket;
  },
  async startTls(conn, { hostname, alpnProtocols, caCerts }): Promise<PinnedSocket> {
    const tls = await Deno.startTls(conn as unknown as Deno.TcpConn, {
      hostname,
      alpnProtocols,
      caCerts,
    });
    return tls as unknown as PinnedSocket;
  },
};

function closeSocketQuietly(socket: PinnedSocket | null): void {
  if (!socket) return;
  try {
    socket.close();
  } catch {
    // Best-effort cleanup.
  }
}

function abortReasonError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return new MediaUrlSecurityError(MEDIA_URL_TIMEOUT, "Media URL request aborted");
}

function indexOfCrlf(bytes: Uint8Array): number {
  for (let i = 0; i + 1 < bytes.byteLength; i++) {
    if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a) return i;
  }
  return -1;
}

/**
 * Buffered byte source over a `PinnedSocket`. Keeps whatever arrived past the response
 * header block so body framing never loses bytes across arbitrary TCP read boundaries.
 */
class PinnedByteSource {
  private pending: Uint8Array;
  private ended = false;

  constructor(private readonly socket: PinnedSocket, initial: Uint8Array) {
    this.pending = initial;
  }

  private async fill(signal: AbortSignal): Promise<boolean> {
    if (this.ended) return false;
    if (signal.aborted) throw abortReasonError(signal);
    const chunk = new Uint8Array(PINNED_READ_CHUNK_BYTES);
    const read = await this.socket.read(chunk);
    if (read === null || typeof read !== "number" || !Number.isFinite(read) || read <= 0) {
      this.ended = true;
      return false;
    }
    const next = new Uint8Array(this.pending.byteLength + read);
    next.set(this.pending, 0);
    next.set(chunk.subarray(0, read), this.pending.byteLength);
    this.pending = next;
    return true;
  }

  private take(count: number): Uint8Array {
    const out = this.pending.subarray(0, count);
    this.pending = this.pending.subarray(count);
    return out;
  }

  /** One CRLF-terminated line without its terminator; `null` on a clean EOF. */
  async readLine(signal: AbortSignal): Promise<string | null> {
    for (;;) {
      const idx = indexOfCrlf(this.pending);
      if (idx >= 0) {
        const line = decodeLatin1Bytes(this.pending.subarray(0, idx));
        this.pending = this.pending.subarray(idx + 2);
        return line;
      }
      if (this.pending.byteLength > MAX_RESPONSE_HEADER_BYTES) {
        throw new MediaUrlSecurityError(
          MEDIA_URL_NOT_ALLOWED,
          "Media URL response line exceeds the 64 KiB limit",
        );
      }
      if (!(await this.fill(signal))) {
        if (this.pending.byteLength === 0) return null;
        throw new MediaUrlSecurityError(
          MEDIA_URL_NOT_ALLOWED,
          "Media URL response ended in the middle of a line",
        );
      }
    }
  }

  /** At least one byte, at most `count`; `null` only on a clean EOF with nothing buffered. */
  async readUpTo(count: number, signal: AbortSignal): Promise<Uint8Array | null> {
    while (this.pending.byteLength === 0) {
      if (!(await this.fill(signal))) return null;
    }
    return this.take(Math.min(count, this.pending.byteLength));
  }

  /** Exactly `count` bytes; throws on a premature EOF. */
  async readExact(count: number, signal: AbortSignal): Promise<Uint8Array> {
    while (this.pending.byteLength < count) {
      if (!(await this.fill(signal))) {
        throw new MediaUrlSecurityError(
          MEDIA_URL_NOT_ALLOWED,
          "Media URL response ended before the declared bytes arrived",
        );
      }
    }
    return this.take(count);
  }
}

async function writeAll(socket: PinnedSocket, bytes: Uint8Array, signal: AbortSignal): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    if (signal.aborted) throw abortReasonError(signal);
    const written = await socket.write(bytes.subarray(offset));
    if (typeof written !== "number" || !Number.isFinite(written) || written <= 0) {
      throw new MediaUrlSecurityError(
        MEDIA_URL_NOT_ALLOWED,
        "Media URL connection closed while sending the request",
      );
    }
    offset += written;
  }
}

interface ParsedResponseHead {
  status: number;
  statusText: string;
  headers: Headers;
  contentLengthValues: string[];
  transferEncodingValues: string[];
}

async function readResponseHead(
  source: PinnedByteSource,
  signal: AbortSignal,
): Promise<ParsedResponseHead> {
  const statusLine = await source.readLine(signal);
  if (statusLine === null) {
    throw new MediaUrlSecurityError(MEDIA_URL_NOT_ALLOWED, "Media URL closed before sending a response");
  }
  const match = /^HTTP\/1\.[01] (\d{3})(?:[ \t](.*))?$/.exec(statusLine);
  if (!match || statusLine.includes("\0")) {
    throw new MediaUrlSecurityError(MEDIA_URL_NOT_ALLOWED, "Media URL returned a malformed status line");
  }

  const headers = new Headers();
  const contentLengthValues: string[] = [];
  const transferEncodingValues: string[] = [];
  let headerBytes = statusLine.length;
  for (;;) {
    const line = await source.readLine(signal);
    if (line === null) {
      throw new MediaUrlSecurityError(MEDIA_URL_NOT_ALLOWED, "Media URL response headers ended early");
    }
    if (line === "") break;
    headerBytes += line.length;
    if (headerBytes > MAX_RESPONSE_HEADER_BYTES) {
      throw new MediaUrlSecurityError(
        MEDIA_URL_NOT_ALLOWED,
        "Media URL response headers exceed the 64 KiB limit",
      );
    }
    const colon = line.indexOf(":");
    if (colon <= 0) {
      throw new MediaUrlSecurityError(MEDIA_URL_NOT_ALLOWED, "Media URL returned a malformed response header");
    }
    const name = line.slice(0, colon).toLowerCase();
    const rawValue = line.slice(colon + 1);
    if (!HTTP_TOKEN_RE.test(name) || rawValue.includes("\0")) {
      throw new MediaUrlSecurityError(MEDIA_URL_NOT_ALLOWED, "Media URL returned a malformed response header");
    }
    const value = trimHttpOws(rawValue);
    if (name === "content-length") contentLengthValues.push(value);
    if (name === "transfer-encoding") transferEncodingValues.push(value);
    try {
      headers.append(name, value);
    } catch {
      throw new MediaUrlSecurityError(MEDIA_URL_NOT_ALLOWED, "Media URL returned a malformed response header");
    }
  }

  // Identical repeated Content-Length values are one length, not a comma-joined header.
  if (contentLengthValues.length > 1 && new Set(contentLengthValues).size === 1) {
    headers.set("content-length", contentLengthValues[0]);
  }

  return {
    status: Number(match[1]),
    statusText: match[2] ?? "",
    headers,
    contentLengthValues,
    transferEncodingValues,
  };
}

type ResponseFraming =
  | { kind: "none" }
  | { kind: "eof" }
  | { kind: "chunked" }
  | { kind: "length"; length: number };

function parseTransferEncodingTokens(transferEncodingValues: string[]): string[] {
  const tokens: string[] = [];
  for (const value of transferEncodingValues) {
    for (const rawToken of value.split(",")) {
      const token = trimHttpOws(rawToken).toLowerCase();
      if (!HTTP_TOKEN_RE.test(token)) {
        throw new MediaUrlSecurityError(
          MEDIA_URL_NOT_ALLOWED,
          "Media URL returned an invalid Transfer-Encoding",
        );
      }
      tokens.push(token);
    }
  }
  return tokens;
}

function resolveResponseFraming(
  method: "HEAD" | "GET",
  status: number,
  contentLengthValues: string[],
  transferEncodingValues: string[],
): ResponseFraming {
  // Framing syntax is validated even for HEAD/204/304: probeMediaUrl relies on the
  // Content-Length header, so a malformed or conflicting one must never pass through.
  const teTokens = parseTransferEncodingTokens(transferEncodingValues);
  const clValues = contentLengthValues.map(trimHttpOws);
  for (const declared of clValues) {
    if (!/^\d+$/.test(declared) || !Number.isSafeInteger(Number(declared))) {
      throw new MediaUrlSecurityError(MEDIA_URL_NOT_ALLOWED, "Media URL returned an invalid Content-Length");
    }
  }
  if (new Set(clValues).size > 1) {
    throw new MediaUrlSecurityError(
      MEDIA_URL_NOT_ALLOWED,
      "Media URL returned conflicting Content-Length headers",
    );
  }
  if (teTokens.length > 0) {
    if (teTokens.length > 1 || teTokens[0] !== "chunked") {
      throw new MediaUrlSecurityError(
        MEDIA_URL_NOT_ALLOWED,
        "Media URL returned an unsupported Transfer-Encoding",
      );
    }
    if (clValues.length > 0) {
      throw new MediaUrlSecurityError(
        MEDIA_URL_NOT_ALLOWED,
        "Media URL returned conflicting framing headers",
      );
    }
  }

  if (method === "HEAD" || status === 204 || status === 304) return { kind: "none" };
  if (teTokens.length > 0) return { kind: "chunked" };
  if (clValues.length > 0) return { kind: "length", length: Number(clValues[0]) };
  return { kind: "eof" };
}

/** RFC 9112 chunked transfer-coding, one body step per call. */
class ChunkedBodyDecoder {
  private state: "size" | "data" | "crlf" | "trailers" = "size";
  private remaining = 0;

  /** Next body bytes, or null once the terminating chunk and trailers were consumed. */
  async next(source: PinnedByteSource, signal: AbortSignal): Promise<Uint8Array | null> {
    for (;;) {
      if (this.state === "size") {
        await this.readChunkSize(source, signal);
        continue;
      }
      if (this.state === "data") return await this.readChunkData(source, signal);
      if (this.state === "crlf") {
        await this.readChunkTerminator(source, signal);
        continue;
      }
      if (await this.readTrailerLine(source, signal)) return null;
    }
  }

  private async readChunkSize(source: PinnedByteSource, signal: AbortSignal): Promise<void> {
    const line = await source.readLine(signal);
    if (line === null) {
      throw new MediaUrlSecurityError(
        MEDIA_URL_NOT_ALLOWED,
        "Media URL chunked response ended before the terminating chunk",
      );
    }
    const semicolon = line.indexOf(";");
    const hex = trimHttpOws(semicolon >= 0 ? line.slice(0, semicolon) : line);
    if (!/^[0-9a-fA-F]{1,15}$/.test(hex)) {
      throw new MediaUrlSecurityError(MEDIA_URL_NOT_ALLOWED, "Media URL returned an invalid chunk size");
    }
    this.remaining = Number.parseInt(hex, 16);
    this.state = this.remaining === 0 ? "trailers" : "data";
  }

  private async readChunkData(source: PinnedByteSource, signal: AbortSignal): Promise<Uint8Array> {
    const chunk = await source.readUpTo(this.remaining, signal);
    if (chunk === null) {
      throw new MediaUrlSecurityError(
        MEDIA_URL_NOT_ALLOWED,
        "Media URL chunked response ended inside a chunk",
      );
    }
    this.remaining -= chunk.byteLength;
    if (this.remaining === 0) this.state = "crlf";
    return chunk;
  }

  private async readChunkTerminator(source: PinnedByteSource, signal: AbortSignal): Promise<void> {
    const terminator = await source.readExact(2, signal);
    if (terminator[0] !== 0x0d || terminator[1] !== 0x0a) {
      throw new MediaUrlSecurityError(
        MEDIA_URL_NOT_ALLOWED,
        "Media URL chunked response is missing a chunk terminator",
      );
    }
    this.state = "size";
  }

  /** True once the empty line closing the trailer section was read. */
  private async readTrailerLine(source: PinnedByteSource, signal: AbortSignal): Promise<boolean> {
    const trailer = await source.readLine(signal);
    if (trailer === null) {
      throw new MediaUrlSecurityError(
        MEDIA_URL_NOT_ALLOWED,
        "Media URL chunked response is missing its terminating CRLF",
      );
    }
    return trailer === "";
  }
}

function createFramedBodyStream(
  source: PinnedByteSource,
  framing: Exclude<ResponseFraming, { kind: "none" }>,
  socket: PinnedSocket,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    closeSocketQuietly(socket);
  };
  const chunked = framing.kind === "chunked" ? new ChunkedBodyDecoder() : null;
  let remaining = framing.kind === "length" ? framing.length : 0;

  const nextBodyChunk = async (): Promise<Uint8Array | null> => {
    if (framing.kind === "eof") return await source.readUpTo(PINNED_READ_CHUNK_BYTES, signal);
    if (chunked) return await chunked.next(source, signal);
    if (remaining === 0) return null;
    const chunk = await source.readUpTo(remaining, signal);
    if (chunk === null) {
      throw new MediaUrlSecurityError(
        MEDIA_URL_NOT_ALLOWED,
        "Media URL response ended before the declared bytes arrived",
      );
    }
    remaining -= chunk.byteLength;
    return chunk;
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) return;
      try {
        const chunk = await nextBodyChunk();
        if (chunk !== null) controller.enqueue(chunk);
        if (chunk === null || (framing.kind === "length" && remaining === 0)) {
          finish();
          controller.close();
        }
      } catch (err) {
        finish();
        controller.error(err);
      }
    },
    cancel() {
      finish();
    },
  });
}

function buildPinnedRequestBytes(method: "HEAD" | "GET", url: URL): Uint8Array {
  const target = `${url.pathname || "/"}${url.search}`;
  return new TextEncoder().encode(
    [
      `${method} ${target} HTTP/1.1`,
      `Host: ${url.host}`,
      `User-Agent: ${PINNED_USER_AGENT}`,
      "Accept: */*",
      "Accept-Encoding: identity",
      "Connection: close",
      "",
      "",
    ].join("\r\n"),
  );
}

/**
 * An origin may ignore `Accept-Encoding: identity`. Decompress the readable encodings so
 * downstream magic-byte sniffing and byte caps see media bytes; reject anything else.
 */
function applyContentEncoding(
  body: ReadableStream<Uint8Array>,
  headers: Headers,
  socket: PinnedSocket,
): { body: ReadableStream<Uint8Array>; headers: Headers } {
  const contentEncoding = (headers.get("content-encoding") ?? "").trim().toLowerCase();
  if (!contentEncoding || contentEncoding === "identity") return { body, headers };
  if (contentEncoding !== "gzip" && contentEncoding !== "deflate") {
    closeSocketQuietly(socket);
    throw new MediaUrlSecurityError(
      MEDIA_URL_NOT_ALLOWED,
      `Media URL returned an unsupported Content-Encoding (${contentEncoding})`,
    );
  }
  const decompressor = new DecompressionStream(contentEncoding as "gzip" | "deflate");
  const decodedHeaders = new Headers(headers);
  decodedHeaders.delete("content-encoding");
  decodedHeaders.delete("content-length");
  return {
    body: body.pipeThrough(
      decompressor as unknown as {
        readable: ReadableStream<Uint8Array>;
        writable: WritableStream<Uint8Array>;
      },
    ),
    headers: decodedHeaders,
  };
}

async function pinnedHttpExchange(socket: PinnedSocket, request: PinnedFetchRequest): Promise<Response> {
  await writeAll(socket, buildPinnedRequestBytes(request.method, request.url), request.signal);

  const source = new PinnedByteSource(socket, new Uint8Array(0));
  let head = await readResponseHead(source, request.signal);
  // RFC 9112: 1xx interim responses carry no body and are followed by the real one.
  while (head.status >= 100 && head.status < 200 && head.status !== 101) {
    head = await readResponseHead(source, request.signal);
  }
  if (head.status === 101) {
    throw new MediaUrlSecurityError(MEDIA_URL_NOT_ALLOWED, "Media URL tried to switch protocols");
  }

  const framing = resolveResponseFraming(
    request.method,
    head.status,
    head.contentLengthValues,
    head.transferEncodingValues,
  );
  const init = { status: head.status, statusText: head.statusText } as const;

  if (framing.kind === "none") {
    closeSocketQuietly(socket);
    return new Response(null, { ...init, headers: head.headers });
  }

  const framed = createFramedBodyStream(source, framing, socket, request.signal);
  const decoded = applyContentEncoding(framed, head.headers, socket);
  return new Response(decoded.body, { ...init, headers: decoded.headers });
}

export interface PinnedFetchRequest {
  url: URL;
  resolvedIps: string[];
  method: "HEAD" | "GET";
  signal: AbortSignal;
  fetcher: MediaFetcher;
  useDefaultFetch: boolean;
  dialer?: PinnedDialer | null;
}

export interface PinnedFetchResult {
  response: Response;
  client: HttpClientLike | null;
}

/**
 * Races an un-abortable socket setup call (`Deno.connect` / `Deno.startTls`) against
 * `signal`. Any socket that settles after abort is closed quietly so no FD leaks.
 */
async function raceSocketStepWithAbort<T extends PinnedSocket>(
  step: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    throw abortReasonError(signal);
  }
  const pending = Promise.resolve().then(step);
  let abandoned = false;
  pending.then(
    (sock) => {
      if (abandoned) closeSocketQuietly(sock);
    },
    () => {},
  );

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      abandoned = true;
      reject(abortReasonError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([pending, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Executes a single HTTP hop bound to the DNS-validated IP(s).
 *
 * With no injected `fetcher` the connection is dialed straight at a validated IP and,
 * for `https:`, TLS is verified against the ORIGINAL destination hostname before any
 * request bytes are written. Missing pinning is a hard failure: there is no unpinned
 * `fetch` fallback.
 */
export async function fetchWithPinnedDestination(
  request: PinnedFetchRequest,
): Promise<PinnedFetchResult> {
  if (!request.useDefaultFetch) {
    // Only an explicitly injected fetcher may bypass the pinned transport.
    const response = await request.fetcher(request.url.toString(), {
      method: request.method,
      redirect: "manual",
      signal: request.signal,
    });
    return { response, client: null };
  }

  if (request.resolvedIps.length === 0) {
    throw new MediaUrlSecurityError(
      MEDIA_URL_NOT_ALLOWED,
      "Media URL destination IP pinning is required",
    );
  }

  const dialer = request.dialer ?? defaultPinnedDialer;
  const port = effectivePort(request.url);
  const sniHostname = normalizeHostname(request.url.hostname);
  const isHttps = request.url.protocol === "https:";

  let lastError: unknown;
  for (const ip of request.resolvedIps) {
    if (request.signal.aborted) throw abortReasonError(request.signal);
    let socket: PinnedSocket | null = null;
    let handedOff = false;
    const onAbort = () => closeSocketQuietly(socket);
    request.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const tcpSocket = await raceSocketStepWithAbort(
        () => dialer.connectTcp({ hostname: ip, port }),
        request.signal,
      );
      socket = tcpSocket;
      if (isHttps) {
        socket = await raceSocketStepWithAbort(
          () => dialer.startTls(tcpSocket, { hostname: sniHostname, alpnProtocols: ["http/1.1"] }),
          request.signal,
        );
      }
      if (request.signal.aborted) {
        throw abortReasonError(request.signal);
      }
      const response = await pinnedHttpExchange(socket, request);
      handedOff = true;
      const owned = socket;
      return { response, client: { close: () => closeSocketQuietly(owned) } };
    } catch (err) {
      closeSocketQuietly(socket);
      if (request.signal.aborted) throw abortReasonError(request.signal);
      if (err instanceof MediaUrlSecurityError) throw err;
      lastError = err;
    } finally {
      // Keep the abort listener alive once the body stream owns the socket.
      if (!handedOff) request.signal.removeEventListener("abort", onAbort);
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
    dialer?: PinnedDialer | null;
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
      dialer: options.dialer,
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
  dialer?: PinnedDialer | null;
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
  if (contentLengthHeader === null) return true;
  const normalized = trimHttpOws(contentLengthHeader);
  if (normalized === "") return true;
  const declared = Number(normalized);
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
    dialer: options.dialer,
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
    dialer: options.dialer,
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
