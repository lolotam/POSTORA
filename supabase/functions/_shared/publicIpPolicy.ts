/**
 * Shared allowlist-based public IP and hostname classifier used across SSRF guards
 * (external media ingestion and outbound webhooks) for both URL literals and DNS answers.
 */

export function normalizeHostname(rawHostname: string): string {
  return rawHostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

export function isCanonicalIpv4(hostname: string): boolean {
  const parts = hostname.split(".");
  return parts.length === 4 && parts.every((part) => {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false;
    const n = Number(part);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

export function isIpLiteral(hostname: string): boolean {
  const clean = normalizeHostname(hostname);
  return clean.includes(":") || isCanonicalIpv4(clean);
}

/**
 * Returns true only when `rawIp` is a canonical, globally routable public IPv4 address.
 * Rejects RFC 1918, loopback, link-local/metadata, CGNAT, benchmarking, TEST-NETs,
 * multicast, broadcast, and "this network" allocations.
 */
export function isPublicIpv4(rawIp: string): boolean {
  const clean = normalizeHostname(rawIp);
  if (!isCanonicalIpv4(clean)) return false;
  const [first, second, third] = clean.split(".").map(Number);

  const isNonGlobal = first === 0 ||
    first === 10 ||
    first === 127 ||
    first >= 224 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 &&
      (second === 0 ||
        second === 168 ||
        (second === 31 && third === 196) ||
        (second === 52 && third === 193) ||
        (second === 88 && third === 99) ||
        (second === 175 && third === 48))) ||
    (first === 198 &&
      (second === 18 || second === 19 || (second === 51 && third === 100))) ||
    (first === 203 && second === 0 && third === 113);

  return !isNonGlobal;
}

function expandMixedIpv6(address: string): string | null {
  const lastColon = address.lastIndexOf(":");
  if (lastColon === -1) return address;
  const tail = address.slice(lastColon + 1);
  if (!tail.includes(".")) return address;
  if (!isCanonicalIpv4(tail)) return null;
  const octets = tail.split(".").map(Number);
  const hi = ((octets[0] << 8) | octets[1]).toString(16);
  const lo = ((octets[2] << 8) | octets[3]).toString(16);
  return `${address.slice(0, lastColon + 1)}${hi}:${lo}`;
}

export function parseIpv6Groups(rawAddress: string): number[] | null {
  const bare = normalizeHostname(rawAddress);
  if (!bare.includes(":") || bare.includes("%")) return null;
  const expanded = expandMixedIpv6(bare);
  if (!expanded) return null;

  const segments = expanded.split("::");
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

/**
 * Allowlist-based global-unicast IPv6 classifier.
 * Permits only IANA Global Unicast (`2000::/3`), minus all non-global,
 * documentation (`2001:db8::/32`, `3fff::/20`), benchmarking (`2001:2::/48`),
 * IETF protocol assignments (`2001::/23`), AS112 (`2620:4f:8000::/48`),
 * and unsupported transition ranges (Teredo `2001::/32`, 6to4 `2002::/16`,
 * IPv4-mapped `::ffff:0:0/96`, NAT64 `64:ff9b::/96`, `64:ff9b:1::/48`).
 */
export function isPublicIpv6(rawIp: string): boolean {
  const values = parseIpv6Groups(rawIp);
  if (!values) return false;

  // Allow only Global Unicast 2000::/3; everything outside is non-global
  // (::/128, ::1/128, ::ffff:0:0/96, 64:ff9b::/96, 100::/64, 5f00::/16, fc00::/7, fe80::/10, fec0::/10, ff00::/8, etc.).
  if ((values[0] & 0xe000) !== 0x2000) return false;

  // 2001:0000::/23: IETF protocol assignments (Teredo, Benchmarking 2001:2::/48, AMT, ORCHID, DRIP, etc.).
  if (values[0] === 0x2001 && (values[1] & 0xfe00) === 0x0000) return false;
  // 2001:db8::/32: Documentation (RFC 3849).
  if (values[0] === 0x2001 && values[1] === 0x0db8) return false;
  // 2002::/16: 6to4 transition (deprecated, RFC 7526).
  if (values[0] === 0x2002) return false;
  // 2620:4f:8000::/48: Direct Delegation AS112 Service (RFC 7534).
  if (values[0] === 0x2620 && values[1] === 0x004f && values[2] === 0x8000) return false;
  // 3fff::/20: Documentation (RFC 9637).
  if (values[0] === 0x3fff && (values[1] & 0xf000) === 0x0000) return false;

  return true;
}

/**
 * Returns true only when `rawIp` parses as a valid IPv4 or IPv6 literal
 * in a globally routable public unicast range.
 */
export function isPublicIpAddress(rawIp: string): boolean {
  const clean = normalizeHostname(rawIp);
  if (clean.includes(":")) return isPublicIpv6(clean);
  return isPublicIpv4(clean);
}

/**
 * Rejects single-label, loopback, mDNS, and reserved internal hostnames.
 * Expects IPv6 brackets/trailing dots to be normalized or raw URL hostname.
 */
export function isInternalHostname(rawHostname: string): boolean {
  const clean = normalizeHostname(rawHostname);
  if (!clean) return true;
  if (clean.includes(":")) return false;
  if (isCanonicalIpv4(clean)) return false;
  return !clean.includes(".") ||
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".localdomain") ||
    clean.endsWith(".internal") ||
    clean.endsWith(".lan") ||
    clean.endsWith(".home") ||
    clean.endsWith(".corp") ||
    clean.endsWith(".arpa");
}

/**
 * Formats an IP literal for Deno's TCP proxy transport (`[::1]` for IPv6, `1.2.3.4` for IPv4).
 */
export function formatTcpProxyHost(rawIp: string): string {
  const clean = normalizeHostname(rawIp);
  return clean.includes(":") ? `[${clean}]` : clean;
}
