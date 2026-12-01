/**
 * Hosts Postora is willing to read a media file from.
 *
 * The list is built from the running configuration rather than hard-coded, so
 * a deployment that moves its storage or CDN keeps working. The storage host
 * comes from the public Supabase origin; the CDN origin comes from the
 * admin-configured `cdn_storage` setting.
 *
 * The browser and the worker use the same list: a media URL that the worker
 * refuses to fetch is a media URL the browser never offers either.
 */
export function approvedMediaHosts(args: {
  supabaseUrl?: string | null;
  cdnOrigins?: Array<string | null | undefined>;
}): Set<string> {
  const hosts = new Set<string>();

  const addFromUrl = (value: string | null | undefined) => {
    if (typeof value !== "string" || value.trim().length === 0) return;
    try {
      const parsed = new URL(value.trim());
      if (parsed.protocol !== "https:") return;
      hosts.add(parsed.host.toLowerCase());
    } catch {
      // A malformed origin is not an origin.
    }
  };

  addFromUrl(args.supabaseUrl);
  for (const origin of args.cdnOrigins ?? []) addFromUrl(origin);

  // Cloudinary serves every delivery URL from one host.
  hosts.add("res.cloudinary.com");

  return hosts;
}

/**
 * Whether a media URL may be fetched.
 *
 * The check runs before any network I/O, so an unapproved host never receives
 * a request. Only HTTPS is allowed: a plain HTTP read could be redirected
 * into the private network from outside.
 */
export function isApprovedMediaUrl(url: string, hosts: Set<string>): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username.length > 0 || parsed.password.length > 0) return false;
  return hosts.has(parsed.host.toLowerCase());
}
