/**
 * The protected grant alert: authorization, payload validation and the
 * admin email.
 *
 * WHY THIS MODULE EXISTS
 *
 *   The payload is CALLER-SUPPLIED content that the route turns into an
 *   operational admin email. Three things must hold before any of it is
 *   trusted:
 *
 *     1. the caller is the refresh service, not a signed-in user: the
 *        service-role bearer check is the repository's own idiom (the same
 *        comparison `process-post` uses);
 *     2. the payload is validated at runtime: the count is derived from the
 *        validated accounts, never trusted;
 *     3. every value that reaches the admin's mailbox is escaped, including
 *        the platform label.
 *
 *   Nothing here reads, returns or logs a token.
 */

/** One protected account in the grant alert. */
export interface ProtectedGrantAlertAccount {
  accountId: string;
  platform: string;
  username?: string | null;
  userId: string;
  userEmail?: string | null;
  /** The bound Facebook User grant expiry, when it is known. */
  grantExpiresAt?: string | null;
}

/** Maximum number of accounts included in a single grant alert payload. */
export const PROTECTED_GRANT_ALERT_MAX_ACCOUNTS = 1000;

/**
 * The validated protected grant alert.
 *
 * `count` is derived from `accounts`, never taken from the caller.
 * `totalCount` records the full count of expiring accounts when the list is
 * capped at `PROTECTED_GRANT_ALERT_MAX_ACCOUNTS`.
 */
export interface ProtectedGrantAlert {
  count: number;
  totalCount: number;
  accounts: ProtectedGrantAlertAccount[];
  scanTruncated: boolean;
  timestamp: string;
}

/**
 * Whether the caller holds the service role.
 *
 * The idiom of the repository: the bearer token IS the service role key.
 * Gateway JWT verification alone cannot tell a signed-in user from the
 * refresh service, and this branch sends operational email with server
 * credentials, so the raw comparison is the check.
 */
export function isServiceRoleAuthorization(
  authHeader: string | null,
  serviceRoleKey: string,
): boolean {
  if (typeof authHeader !== 'string' || serviceRoleKey === '') return false;
  if (!authHeader.startsWith('Bearer ')) return false;
  return authHeader.slice('Bearer '.length).trim() === serviceRoleKey;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/**
 * Validates the caller-supplied grant alert.
 *
 * Every account must carry its identifiers as non-empty strings; an account
 * that does not is refused WITH THE WHOLE PAYLOAD, never silently dropped.
 * The count is derived from the validated accounts. A malformed payload
 * sends nothing.
 */
export function parseProtectedGrantAlert(raw: unknown): ProtectedGrantAlert | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const accounts = candidate.accounts;
  if (!Array.isArray(accounts) || accounts.length === 0) return null;
  if (accounts.length > PROTECTED_GRANT_ALERT_MAX_ACCOUNTS) return null;

  const parsed: ProtectedGrantAlertAccount[] = [];
  for (const entry of accounts) {
    if (typeof entry !== 'object' || entry === null) return null;
    const account = entry as Record<string, unknown>;
    if (!isNonEmptyString(account.accountId)) return null;
    if (!isNonEmptyString(account.platform)) return null;
    if (!isNonEmptyString(account.userId)) return null;
    parsed.push({
      accountId: account.accountId,
      platform: account.platform,
      username: optionalString(account.username),
      userId: account.userId,
      userEmail: optionalString(account.userEmail),
      grantExpiresAt: optionalString(account.grantExpiresAt),
    });
  }

  let totalCount = parsed.length;
  if (candidate.totalCount !== undefined) {
    if (!isNonNegativeInteger(candidate.totalCount) || candidate.totalCount < parsed.length) {
      return null;
    }
    totalCount = candidate.totalCount;
  }

  if (candidate.scanTruncated !== undefined && typeof candidate.scanTruncated !== 'boolean') {
    return null;
  }
  const scanTruncated = candidate.scanTruncated === true;

  return {
    count: parsed.length,
    totalCount,
    accounts: parsed,
    scanTruncated,
    timestamp: optionalString(candidate.timestamp) ?? new Date().toISOString(),
  };
}

/** Escapes the text of an admin email cell. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const PLATFORM_DISPLAY_NAMES: Record<string, string> = {
  youtube: 'YouTube',
  twitter: 'Twitter/X',
  facebook: 'Facebook',
  instagram: 'Instagram',
  tiktok: 'TikTok',
  linkedin: 'LinkedIn',
  pinterest: 'Pinterest',
  threads: 'Threads',
  bluesky: 'Bluesky',
  reddit: 'Reddit',
};

/** The display label of a platform, escaped: an unknown platform is shown verbatim but escaped. */
function platformLabel(platform: string): string {
  const key = platform.toLowerCase();
  // An own-property check: an inherited key such as `constructor` must
  // resolve to "unknown platform", never to an inherited function value.
  const name = Object.prototype.hasOwnProperty.call(PLATFORM_DISPLAY_NAMES, key)
    ? PLATFORM_DISPLAY_NAMES[key]
    : platform;
  return escapeHtml(name);
}

export interface HealthAlert {
  healthPercentage: number;
  threshold: number;
  totalAccounts: number;
  healthyCount: number;
  expiredCount: number;
  needsReauthCount: number;
  /**
   * The protected Meta accounts with an unknown token expiry that have no
   * recent evidence of a successful reconciliation. Optional: an older
   * caller does not send it.
   */
  protectedStaleCount?: number;
  /**
   * The protected Meta accounts the cadence is responsible for that have no
   * successful reconciliation yet. Optional: an older caller does not send
   * it.
   */
  protectedUnreconciledCount?: number;
  /**
   * The protected Meta accounts whose bound Facebook User grant expires
   * inside the warning window, or that has already expired. Optional: an
   * older caller does not send it. A grant is REPORTED, never latched.
   */
  grantExpiringCount?: number;
  timestamp: string;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Validates the caller-supplied health alert.
 *
 * Every rendered number must be a non-negative safe integer; anything else
 * refuses the whole payload, so caller-supplied content can never reach the
 * admin's mailbox unvalidated.
 */
export function parseHealthAlert(raw: unknown): HealthAlert | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  for (const key of [
    'healthPercentage',
    'threshold',
    'totalAccounts',
    'healthyCount',
    'expiredCount',
    'needsReauthCount',
  ] as const) {
    if (!isNonNegativeInteger(candidate[key])) return null;
  }
  const parsed: HealthAlert = {
    healthPercentage: candidate.healthPercentage as number,
    threshold: candidate.threshold as number,
    totalAccounts: candidate.totalAccounts as number,
    healthyCount: candidate.healthyCount as number,
    expiredCount: candidate.expiredCount as number,
    needsReauthCount: candidate.needsReauthCount as number,
    timestamp: typeof candidate.timestamp === 'string' && candidate.timestamp.trim().length > 0
      ? candidate.timestamp
      : new Date().toISOString(),
  };
  if (candidate.protectedStaleCount !== undefined) {
    if (!isNonNegativeInteger(candidate.protectedStaleCount)) return null;
    parsed.protectedStaleCount = candidate.protectedStaleCount;
  }
  if (candidate.protectedUnreconciledCount !== undefined) {
    if (!isNonNegativeInteger(candidate.protectedUnreconciledCount)) return null;
    parsed.protectedUnreconciledCount = candidate.protectedUnreconciledCount;
  }
  if (candidate.grantExpiringCount !== undefined) {
    if (!isNonNegativeInteger(candidate.grantExpiringCount)) return null;
    parsed.grantExpiringCount = candidate.grantExpiringCount;
  }
  return parsed;
}

/**
 * The admin email of the protected grant alert.
 *
 * It names the accounts, their owners and the grant expiry. It never carries
 * a token: the admin needs to know WHICH account to ask about, not how to
 * renew it.
 */
export function generateProtectedGrantEmail(alert: ProtectedGrantAlert): string {
  const rows = alert.accounts.map((account) => {
    let expiry = 'Unknown';
    if (account.grantExpiresAt) {
      const parsed = Date.parse(account.grantExpiresAt);
      expiry = Number.isFinite(parsed) ? new Date(parsed).toISOString() : account.grantExpiresAt;
    }
    return `
      <tr>
        <td style="padding: 12px; border-bottom: 1px solid #e5e7eb;">${platformLabel(account.platform)}</td>
        <td style="padding: 12px; border-bottom: 1px solid #e5e7eb;">${escapeHtml(account.username ?? account.accountId)}</td>
        <td style="padding: 12px; border-bottom: 1px solid #e5e7eb;">${escapeHtml(account.userEmail ?? account.userId)}</td>
        <td style="padding: 12px; border-bottom: 1px solid #e5e7eb;">${escapeHtml(expiry)}</td>
        <td style="padding: 12px; border-bottom: 1px solid #e5e7eb;">${escapeHtml(account.accountId)}</td>
      </tr>`;
  }).join('');

  const countLabel = alert.scanTruncated
    ? `At least ${alert.totalCount} protected account(s)`
    : `${alert.totalCount} protected account(s)`;

  const scanTruncationNotice = alert.scanTruncated
    ? `<p style="margin: 0 0 16px 0; font-size: 13px; color: #b45309;">
              Scan truncated: the active account scan reached the page cap, so additional affected accounts may exist beyond the scanned rows.
            </p>`
    : '';

  const truncationNotice = alert.totalCount > alert.accounts.length
    ? `<p style="margin: 0 0 16px 0; font-size: 13px; color: #6b7280;">
              Showing the first ${alert.accounts.length} of ${alert.totalCount} affected accounts.
            </p>`
    : '';

  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
    </head>
    <body style="margin: 0; padding: 0; background-color: #f3f4f6; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;">
      <table cellpadding="0" cellspacing="0" width="100%" style="max-width: 720px; margin: 0 auto; background-color: #ffffff;">
        <tr>
          <td style="padding: 24px;">
            <h1 style="margin: 0 0 16px 0; font-size: 20px; color: #111827;">Protected Meta accounts need a reconnect</h1>
            <p style="margin: 0 0 16px 0; font-size: 14px; color: #374151;">
              ${countLabel} hold a Facebook User grant that has expired, or that expires soon.
              Their Page token keeps publishing, but the grant can no longer be renewed automatically:
              the owner has to reconnect the account from the profiles page.
            </p>
            ${scanTruncationNotice}
            ${truncationNotice}
            <table cellpadding="0" cellspacing="0" width="100%" style="border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden;">
              <tr style="background-color: #f9fafb;">
                <th style="padding: 12px; text-align: left; font-size: 12px; text-transform: uppercase; color: #6b7280; font-weight: 600;">Platform</th>
                <th style="padding: 12px; text-align: left; font-size: 12px; text-transform: uppercase; color: #6b7280; font-weight: 600;">Account</th>
                <th style="padding: 12px; text-align: left; font-size: 12px; text-transform: uppercase; color: #6b7280; font-weight: 600;">Owner</th>
                <th style="padding: 12px; text-align: left; font-size: 12px; text-transform: uppercase; color: #6b7280; font-weight: 600;">Grant expiry</th>
                <th style="padding: 12px; text-align: left; font-size: 12px; text-transform: uppercase; color: #6b7280; font-weight: 600;">Account id</th>
              </tr>
              ${rows}
            </table>
            <p style="margin: 24px 0 0 0; font-size: 12px; color: #6b7280;">
              Reported at ${escapeHtml(alert.timestamp)}. This alert is sent on its own schedule and does not
              depend on the overall token health.
            </p>
          </td>
        </tr>
      </table>
    </body>
    </html>`;
}
