import {
  isInternalHostname,
  isIpLiteral,
  isPublicIpAddress,
  normalizeHostname,
} from "./publicIpPolicy.ts";

export const UNSAFE_WEBHOOK_URL = "webhook_url must be a public HTTPS URL";
export const WEBHOOK_REDIRECT_BLOCKED =
  "Webhook redirects are only allowed within the same origin";
export const WEBHOOK_REDIRECT_LIMIT = "Webhook redirect limit exceeded";
export const WEBHOOK_DNS_UNAVAILABLE = "Unable to resolve webhook hostname";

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
    url.protocol !== "https:" ||
    isInternalHostname(hostname) ||
    (isIpLiteral(hostname) && !isPublicIpAddress(hostname))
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
   * Defaults to `defaultResolveDns` whenever omitted, regardless of whether a
   * custom or wrapped `fetcher` is passed. Tests inject a stub resolver (or `null`
   * only when explicitly opting out of DNS resolution in a unit test).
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
    if (!isPublicIpAddress(ip)) {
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
    : defaultResolveDns;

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
