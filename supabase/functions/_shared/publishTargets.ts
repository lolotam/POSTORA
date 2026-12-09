/**
 * The targets of a publish, decided from the claim snapshot.
 *
 * WHY THE TARGETS COME FROM THE SNAPSHOT AND NOT FROM A FRESH READ
 * --------------------------------------------------------------
 * The publisher reads the accounts, then claims the post, then publishes. A
 * reader that resolves the targets from a second read of the row has a window
 * in which the row changed, and the publish would go to accounts that the
 * admission never reserved (Appendix A r4805463545, r4805463424).
 *
 * So the claim answers with the snapshot, and the targets are resolved from
 * that snapshot alone. The snapshot is what the database read under the lock
 * of the post, so it is the same set of accounts the admission reserved.
 *
 * WHY THE TIKTOK ALLOWLIST IS APPLIED HERE
 * ---------------------------------------
 * Section 4.8: when the cap is enforced, the accounts a row reserved are the
 * only TikTok accounts it may publish to. A row that reserved none has an
 * EMPTY allowlist, and an empty allowlist means zero TikTok targets -- not
 * "every TikTok account". A new account connected after the post was
 * admitted must not receive it.
 *
 * The allowlist is applied the same way in every path: the sweeps, the TikTok
 * review dispatch, the web and agent retries, the platform and account
 * overrides, and the resume of an interrupted publish.
 */

/** The accounts of a user, as the publisher reads them. */
export interface PublishAccount {
  id: string;
  platform: string;
  is_active?: boolean | null;
}

/** The snapshot the claim answered with. */
export interface PublishClaimSnapshot {
  platforms?: unknown;
  metadata?: unknown;
  /** The accounts the row reserved, or null when the row reserved none. */
  tiktok_reserved_account_ids?: unknown;
  /** Whether the TikTok cap is in force for this row. */
  tiktok_allowlist_enforced?: unknown;
  /**
   * The EFFECTIVE account selection of the caller, when the caller has one.
   *
   * The metadata of the row carries the selection the OWNER made when the post
   * was written. A retry or a platform override carries a DIFFERENT selection,
   * and that selection is the one the caller already narrowed its accounts
   * read with. Without this field the resolver would filter the narrowed
   * accounts against the stale selection of the metadata and drop every
   * account the override had just named.
   *
   * It is not a database column: it is the caller's own decision, passed in
   * explicitly. A caller that omits it keeps the metadata of the row.
   */
  selectedAccountIds?: readonly string[] | null;
}

/** One account to publish to, and why. */
export interface PublishTarget {
  accountId: string;
  platform: string;
}

export interface PublishTargetsResult {
  /** The accounts to publish to. */
  targets: PublishTarget[];
  /**
   * The TikTok accounts of the row that the allowlist dropped.
   *
   * They are reported, not published to: the day's missing-account report
   * needs to say which account was skipped and why.
   */
  droppedTikTokTargets: PublishTarget[];
  /**
   * True when the row has no TikTok target at all because its allowlist is
   * empty, while it still has targets for other platforms.
   */
  tiktokAllowlistEmpty: boolean;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.length > 0 && !out.includes(entry)) out.push(entry);
  }
  return out;
}

/** The selected accounts of the row, from the metadata the owner wrote. */
function selectedAccountIds(metadata: unknown): string[] {
  const meta = record(metadata);
  if (!meta) return [];
  const selected = meta.selected_account_ids;
  if (!Array.isArray(selected)) return [];
  const out: string[] = [];
  for (const entry of selected) {
    if (typeof entry === "string" && entry.length > 0 && !out.includes(entry)) out.push(entry);
  }
  return out;
}

/**
 * The selection that decides which accounts may be used.
 *
 * The caller's own selection wins when it has one: a retry or a platform
 * override names the accounts it admitted, and the accounts it read were
 * narrowed with THAT selection. Falling back to the selection of the metadata
 * in that case would drop every account the override had just named.
 *
 * The metadata of the row stays the fallback for a caller that has no
 * selection of its own, so the callers that never pass one keep the
 * behaviour they had.
 */
function effectiveSelection(snapshot: PublishClaimSnapshot): string[] {
  const explicit = snapshot.selectedAccountIds;
  if (Array.isArray(explicit)) {
    const out: string[] = [];
    for (const entry of explicit) {
      if (typeof entry === "string" && entry.length > 0 && !out.includes(entry)) out.push(entry);
    }
    // A selection that names no account narrows nothing, so the selection of
    // the metadata is the one that narrows. The fallback is therefore also
    // the safe answer for a caller whose own selection turned out to be
    // empty: a row that selected one account is never widened to all of them.
    if (out.length > 0) return out;
  }
  return selectedAccountIds(snapshot.metadata);
}

/**
 * The allowlist of the row.
 *
 * `null` means "not proven": the row reserved no TikTok account and no retry
 * added one, so there is no allowlist and the cap does not narrow the
 * dispatch. An empty ARRAY means the row has an allowlist that admits nobody.
 */
function tiktokAllowlist(snapshot: PublishClaimSnapshot): string[] | null {
  const raw = snapshot.tiktok_reserved_account_ids;
  if (raw === null || raw === undefined) return null;
  if (!Array.isArray(raw)) return null;
  return stringArray(raw);
}

/**
 * The platforms of the row, from the snapshot.
 *
 * The snapshot carries the platforms as the database stored them, so an empty
 * or malformed list means the row names no platform and therefore has no
 * target.
 */
function claimPlatforms(snapshot: PublishClaimSnapshot): string[] {
  return stringArray(snapshot.platforms);
}

/**
 * Resolves the accounts to publish to.
 *
 * The rules, in order:
 *
 *   1. The platforms of the row decide which accounts may be used at all.
 *   2. The account selection of the metadata narrows them further, when the
 *      row names one. A selection of an account of a platform the row does not
 *      name is dropped: the row publishes to its platforms, not to the
 *      platform of the selection.
 *   3. An inactive account is never a target.
 *   4. When the TikTok cap is enforced, a TikTok target outside the
 *      allowlist of the row is dropped, and the dropped ones are reported.
 */
export function resolvePublishTargets(
  snapshot: PublishClaimSnapshot,
  accounts: PublishAccount[],
): PublishTargetsResult {
  const platforms = claimPlatforms(snapshot);
  const selection = effectiveSelection(snapshot);
  const allowlist = tiktokAllowlist(snapshot);
  const enforced = snapshot.tiktok_allowlist_enforced === true;

  const targets: PublishTarget[] = [];
  const droppedTikTokTargets: PublishTarget[] = [];
  const seen = new Set<string>();

  for (const account of accounts) {
    if (!account || typeof account.id !== "string" || account.id.length === 0) continue;
    if (account.is_active === false) continue;
    if (!platforms.includes(account.platform)) continue;
    if (selection.length > 0 && !selection.includes(account.id)) continue;

    const target: PublishTarget = { accountId: account.id, platform: account.platform };

    if (account.platform === "tiktok" && enforced) {
      // The allowlist is the set of accounts the row reserved. A row with no
      // allowlist at all (null) is not narrowed; a row with an empty
      // allowlist publishes to no TikTok account.
      if (allowlist === null) {
        if (!seen.has(account.id)) {
          seen.add(account.id);
          targets.push(target);
        }
        continue;
      }
      if (!allowlist.includes(account.id)) {
        if (!seen.has(account.id)) {
          seen.add(account.id);
          droppedTikTokTargets.push(target);
        }
        continue;
      }
    }

    if (!seen.has(account.id)) {
      seen.add(account.id);
      targets.push(target);
    }
  }

  const tiktokAllowlistEmpty = enforced &&
    allowlist !== null &&
    allowlist.length === 0 &&
    accounts.some((account) =>
      account.platform === "tiktok" &&
      account.is_active !== false &&
      platforms.includes("tiktok") &&
      (selection.length === 0 || selection.includes(account.id))
    );

  return { targets, droppedTikTokTargets, tiktokAllowlistEmpty };
}
