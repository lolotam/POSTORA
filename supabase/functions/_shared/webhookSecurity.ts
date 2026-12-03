export const UNSAFE_WEBHOOK_URL = "webhook_url must be a public HTTPS URL";
export const WEBHOOK_REDIRECT_BLOCKED =
  "Webhook redirects are only allowed within the same origin";
export const WEBHOOK_REDIRECT_LIMIT = "Webhook redirect limit exceeded";
export const WEBHOOK_DNS_UNAVAILABLE = "Unable to resolve webhook hostname";

function isUnsafeIpv4(hostname: string): boolean {
  const octets = hostname.split(".").map(Number);
  if (
    octets.length !== 4 ||
    octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
  ) {
    return false;
  }

  const [first, second, third] = octets;
  return first === 0 || first === 10 || first === 127 || first >= 224 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 &&
      (second === 0 || second === 168 ||
        (second === 31 && third === 196) ||
        (second === 52 && third === 193) ||
        (second === 88 && third === 99) ||
        (second === 175 && third === 48))) ||
    (first === 198 &&
      (second === 18 || second === 19 || (second === 51 && third === 100))) ||
    (first === 203 && second === 0 && third === 113);
}

function expandMixedIpv6(address: string): string {
  const lastColon = address.lastIndexOf(":");
  if (lastColon === -1) return address;
  const tail = address.slice(lastColon + 1);
  if (!tail.includes(".")) return address;
  const octets = tail.split(".").map(Number);
  if (
    octets.length !== 4 ||
    octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)
  ) {
    return address;
  }
  const hi = ((octets[0] << 8) | octets[1]).toString(16);
  const lo = ((octets[2] << 8) | octets[3]).toString(16);
  return `${address.slice(0, lastColon + 1)}${hi}:${lo}`;
}

function embeddedIpv4IsUnsafe(hiWord: number, loWord: number): boolean {
  return isUnsafeIpv4(
    `${hiWord >> 8}.${hiWord & 255}.${loWord >> 8}.${loWord & 255}`,
  );
}

function isUnsafeIpv6(hostname: string): boolean {
  const address = expandMixedIpv6(hostname.replace(/^\[|\]$/g, ""));
  if (!address.includes(":")) return false;

  const [before, after] = address.split("::");
  const left = before ? before.split(":") : [];
  const right = after ? after.split(":") : [];
  if (
    address.split("::").length > 2 ||
    left.concat(right).some((part) => !/^[\da-f]{1,4}$/i.test(part))
  ) {
    // Colon-containing literal that failed parsing (e.g. zone ID like %eth0): fail closed
    return true;
  }

  const missing = 8 - left.length - right.length;
  const groups = address.includes("::")
    ? [...left, ...Array(missing).fill("0"), ...right]
    : left;
  if (groups.length !== 8) return true;

  const values = groups.map((group) => Number.parseInt(group, 16));
  const ipv4Compatible = values.slice(0, 6).every((value) => value === 0);
  const ipv4Mapped = values.slice(0, 6).every((value, index) =>
    value === (index === 5 ? 0xffff : 0)
  );
  const ipv4Translated = values.slice(0, 4).every((value) => value === 0) &&
    values[4] === 0xffff && values[5] === 0;
  const nat64WellKnown = values[0] === 0x0064 && values[1] === 0xff9b &&
    values.slice(2, 6).every((value) => value === 0);
  if (ipv4Compatible || ipv4Mapped || ipv4Translated || nat64WellKnown) {
    return embeddedIpv4IsUnsafe(values[6], values[7]);
  }
  if (values[0] === 0x2002) {
    // 6to4 embeds IPv4 in words 1..2; always treat as unsafe if embedded IPv4 is unsafe (or block 6to4 outright for private/relay safety)
    return embeddedIpv4IsUnsafe(values[1], values[2]);
  }
  return values.every((value) => value === 0) ||
    (values.slice(0, 7).every((value) => value === 0) && values[7] === 1) ||
    (values[0] & 0xfe00) === 0xfc00 ||
    (values[0] & 0xffc0) === 0xfe80 ||
    (values[0] & 0xffc0) === 0xfec0 ||
    (values[0] & 0xff00) === 0xff00 ||
    (values[0] === 0x0100 && values[1] === 0 && values[2] === 0 && values[3] === 0) ||
    (values[0] === 0x0064 && values[1] === 0xff9b && values[2] === 0x0001) ||
    (values[0] === 0x2001 && (values[1] === 0x0db8 || values[1] === 0x0000));
}

function isInternalHostname(hostname: string): boolean {
  if (hostname.replace(/^\[|\]$/g, "").includes(":")) return false;
  return !hostname.includes(".") || hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") || hostname.endsWith(".internal") ||
    hostname.endsWith(".lan") ||
    hostname.endsWith(".home") || hostname.endsWith(".corp");
}

function normalizeHostname(rawHostname: string): string {
  return rawHostname.toLowerCase().replace(/\.+$/, "");
}

function isIpLiteral(hostname: string): boolean {
  const unbracketed = hostname.replace(/^\[|\]$/g, "");
  if (unbracketed.includes(":")) return true;
  const parts = unbracketed.split(".");
  return parts.length === 4 &&
    parts.every((part) => {
      const n = Number(part);
      return part.length > 0 && Number.isInteger(n) && n >= 0 && n <= 255;
    });
}

export function validateWebhookTarget(webhookUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(webhookUrl);
  } catch {
    return UNSAFE_WEBHOOK_URL;
  }

  if (url.username !== "" || url.password !== "") {
    return UNSAFE_WEBHOOK_URL;
  }

  const hostname = normalizeHostname(url.hostname);
  if (
    url.protocol !== "https:" || isInternalHostname(hostname) ||
    isUnsafeIpv4(hostname) || isUnsafeIpv6(hostname)
  ) {
    return UNSAFE_WEBHOOK_URL;
  }
  return null;
}

type WebhookFetcher = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export type DnsResolver = (
  hostname: string,
  recordType: "A" | "AAAA",
) => Promise<string[]>;

export interface PostWebhookOptions {
  /** Total ceiling across DNS lookups, the initial request, and any redirects. */
  timeoutMs?: number;
  /**
   * How many redirect hops to follow within the same origin. Every hop is
   * revalidated (URL + DNS when a resolver is active) -- this also bounds total redirect work.
   */
  maxRedirects?: number;
  /**
   * Optional DNS resolver dependency.
   * Passing a custom `fetcher` without `resolveDns` skips implicit DNS lookups so
   * test mocks can isolate HTTP behavior; production callers inject `defaultResolveDns`.
   * Note: check-then-fetch DNS resolution checks the resolved IPs before `fetch`,
   * but does not pin/bind the resolved IP onto the socket (TOCTOU DNS-rebinding remains
   * a follow-up platform limitation).
   */
  resolveDns?: DnsResolver | null;
}

export const defaultResolveDns: DnsResolver = (hostname, recordType) =>
  Deno.resolveDns(hostname, recordType);

async function resolveDnsWithTimeout(
  hostname: string,
  recordType: "A" | "AAAA",
  resolveDns: DnsResolver,
  deadline: number,
): Promise<string[]> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    throw new DOMException("Webhook DNS lookup timed out", "TimeoutError");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lookup = Promise.resolve().then(() => resolveDns(hostname, recordType));
  // Attach a no-op catch so a late rejection after timeout never triggers an unhandled rejection.
  lookup.catch(() => {});
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new DOMException("Webhook DNS lookup timed out", "TimeoutError")),
      Math.max(1, remainingMs),
    );
  });
  try {
    return await Promise.race([lookup, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function assertResolvedHostIsPublic(
  hostname: string,
  resolveDns: DnsResolver,
  deadline: number,
): Promise<void> {
  if (isIpLiteral(hostname)) return;
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    throw new DOMException("Webhook DNS lookup timed out", "TimeoutError");
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const lookups = Promise.allSettled([
    resolveDnsWithTimeout(hostname, "A", resolveDns, deadline),
    resolveDnsWithTimeout(hostname, "AAAA", resolveDns, deadline),
  ]);
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new DOMException("Webhook DNS lookup timed out", "TimeoutError")),
      Math.max(1, remainingMs),
    );
  });
  let ipv4Result: PromiseSettledResult<string[]>;
  let ipv6Result: PromiseSettledResult<string[]>;
  try {
    [ipv4Result, ipv6Result] = await Promise.race([lookups, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  if (
    ipv4Result.status === "rejected" && ipv4Result.reason instanceof DOMException &&
    ipv4Result.reason.name === "TimeoutError"
  ) {
    throw ipv4Result.reason;
  }
  if (
    ipv6Result.status === "rejected" && ipv6Result.reason instanceof DOMException &&
    ipv6Result.reason.name === "TimeoutError"
  ) {
    throw ipv6Result.reason;
  }

  const ips: string[] = [];
  if (ipv4Result.status === "fulfilled") ips.push(...ipv4Result.value);
  if (ipv6Result.status === "fulfilled") ips.push(...ipv6Result.value);

  for (const ip of ips) {
    const clean = normalizeHostname(ip);
    if (isUnsafeIpv4(clean) || isUnsafeIpv6(clean)) {
      throw new Error(UNSAFE_WEBHOOK_URL);
    }
  }
  if (ips.length === 0) {
    // Distinguish lookup outages / unresolvable names from genuinely private/unsafe targets
    // so delivery workers treat DNS unavailability as retryable.
    throw new Error(WEBHOOK_DNS_UNAVAILABLE);
  }
}

export async function postWebhook(
  webhookUrl: string,
  init: RequestInit,
  fetcher: WebhookFetcher = fetch,
  options: PostWebhookOptions = {},
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxRedirects = options.maxRedirects ?? 5;
  const deadline = Date.now() + timeoutMs;
  const dnsResolver = options.resolveDns !== undefined
    ? options.resolveDns
    : fetcher === fetch && typeof fetch === "function" && fetch.name === "fetch"
    ? defaultResolveDns
    : null;

  let target = webhookUrl;
  let initialOrigin: string | null = null;

  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    const validationError = validateWebhookTarget(target);
    if (validationError) throw new Error(validationError);

    const parsedTarget = new URL(target);
    if (initialOrigin === null) {
      initialOrigin = parsedTarget.origin;
    } else if (parsedTarget.origin !== initialOrigin) {
      throw new Error(WEBHOOK_REDIRECT_BLOCKED);
    }

    if (dnsResolver) {
      await assertResolvedHostIsPublic(
        normalizeHostname(parsedTarget.hostname),
        dnsResolver,
        deadline,
      );
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new DOMException("Webhook request timed out", "TimeoutError");
    }

    const controller = new AbortController();
    const timeout = setTimeout(
      () =>
        controller.abort(
          new DOMException("Webhook request timed out", "TimeoutError"),
        ),
      Math.max(1, remainingMs),
    );
    let response: Response;
    try {
      response = await fetcher(target, {
        ...init,
        redirect: "manual",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
    if (response.status < 300 || response.status >= 400) return response;

    const location = response.headers.get("location");
    if (!location) return response;
    await response.body?.cancel().catch(() => {});
    if (redirects >= maxRedirects) {
      throw new Error(WEBHOOK_REDIRECT_LIMIT);
    }
    target = new URL(location, target).toString();
  }
  throw new Error(WEBHOOK_REDIRECT_LIMIT);
}
