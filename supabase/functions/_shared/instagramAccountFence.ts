/**
 * The fence of the Instagram ACCOUNT ROW of one owner.
 *
 * WHY THIS EXISTS
 *
 * A legacy OAuth writer overwrites `public.social_accounts` with the token the
 * provider just handed out. The capability record fences the GENERATION of the
 * account, but the token itself was written before that fence was checked: a
 * callback that resumed after a newer commit could replace the newer token
 * with its own stale one, and only afterwards was the database asked whether
 * the generation was still the one it had seen.
 *
 * This module fences the row itself:
 *
 *  - a row that existed when the capture was taken is UPDATED under a guard
 *    (`id` and `updated_at`), so a row that moved in the meantime is refused
 *    instead of overwritten;
 *  - an account that did not exist yet is INSERTED and never upserted, so a
 *    callback that created the same account in the meantime is refused
 *    instead of overwritten.
 *
 * A failed read is a refusal and never an empty capture.
 */

import { isRecord, readServiceRows, type ServiceTableClient } from "./serviceTableRead.ts";

/** One Instagram account row of the owner, as it was at the time of the capture. */
export interface InstagramAccountBaselineRow {
  /** The account id. */
  socialAccountId: string;
  /** The platform user id the row carried. */
  platformUserId: string | null;
  /** The normalized platform username the row carried. */
  normalizedUsername: string | null;
  /**
   * The `updated_at` of the row, exactly as the database reported it.
   *
   * The value is sent back to the database as the guard of the update, so it
   * must not be re-formatted: a reformatted timestamp would carry a different
   * precision and would never match.
   */
  updatedAt: string | null;
}

/** The Instagram account rows of one owner, captured at one moment. */
export interface InstagramAccountBaseline {
  rows: readonly InstagramAccountBaselineRow[];
}

/** The account a flow is about to write. */
export interface InstagramAccountTarget {
  /** The platform user id the row carries. */
  platformUserId: string;
  /** The normalized platform username the row carries. */
  normalizedUsername: string;
}

/** The outcome of one fenced account write. */
export type InstagramAccountWrite =
  | { status: "updated"; socialAccountId: string }
  | { status: "created"; socialAccountId: string }
  | { status: "superseded" }
  | { status: "failed" };

/**
 * The SQLSTATE of a unique violation.
 *
 * A plain INSERT that collides with the unique key of the account is not a
 * failure of the write: it is the proof that another callback created the
 * same account in the meantime, and this callback is the superseded one.
 */
const UNIQUE_VIOLATION = "23505";

/**
 * The username the fence matches on.
 *
 * The row may carry the handle with or without the `@`, and the case of a
 * handle is not part of its identity. Both the captured row and the account
 * the flow writes are normalized the same way, so the fence always resolves
 * the account the writer would have overwritten.
 */
export function normalizeInstagramUsername(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.toLowerCase().replace(/^@/, "").trim();
}

/**
 * Captures the Instagram account rows of the owner.
 *
 * The capture happens BEFORE the provider is called, because until the
 * provider answers the writer does not know which of the owner's accounts it
 * is about to write.
 *
 * The rows are read without the `is_active` filter on purpose. A connection
 * that was deactivated is still the account the owner is reconnecting, and the
 * writer reactivates it; the fence has to see that row to guard it.
 */
export async function captureOwnerAccountBaseline(
  client: ServiceTableClient,
  userId: string,
): Promise<InstagramAccountBaseline | null> {
  const answer = await readServiceRows(client, {
    table: "social_accounts",
    columns: "id, platform_user_id, platform_username, updated_at",
    filters: [["user_id", userId], ["platform", "instagram"]],
  });
  if (answer.failed) {
    console.error("instagram account fence refused:", {
      event: "instagram_account_fence_refused",
    });
    return null;
  }

  const rows: InstagramAccountBaselineRow[] = [];
  for (const row of answer.rows) {
    if (!isRecord(row)) continue;
    const socialAccountId = row.id;
    if (typeof socialAccountId !== "string" || socialAccountId.length === 0) continue;
    rows.push({
      socialAccountId,
      platformUserId: typeof row.platform_user_id === "string" ? row.platform_user_id : null,
      normalizedUsername: typeof row.platform_username === "string"
        ? normalizeInstagramUsername(row.platform_username)
        : null,
      updatedAt: typeof row.updated_at === "string" ? row.updated_at : null,
    });
  }
  // The database does not promise an order for a list read, and the fence has
  // to resolve the same account every time it is asked.
  rows.sort((left, right) => left.socialAccountId.localeCompare(right.socialAccountId));
  return { rows };
}

/**
 * The baseline row of the account a flow is about to write.
 *
 * The username is the match the legacy writers used, so the fence guards the
 * row they would have overwritten. The platform user id is the fallback for
 * the account that was renamed between the capture and the provider answer.
 */
export function baselineAccountFor(
  baseline: InstagramAccountBaseline,
  target: InstagramAccountTarget,
): InstagramAccountBaselineRow | null {
  const byUsername = baseline.rows.find((row) => row.normalizedUsername === target.normalizedUsername);
  if (byUsername) return byUsername;
  const byPlatformUserId = baseline.rows.find((row) => row.platformUserId === target.platformUserId);
  return byPlatformUserId ?? null;
}

/**
 * Writes the account row under the fence of the baseline.
 *
 * The row that existed at the baseline is updated under a guard, and an
 * account that did not exist is inserted. Neither write overwrites a row that
 * another callback changed in the meantime.
 */
export async function writeFencedInstagramAccount(input: {
  client: ServiceTableClient;
  baseline: InstagramAccountBaseline;
  target: InstagramAccountTarget;
  /** The complete row the flow writes. */
  data: Record<string, unknown>;
}): Promise<InstagramAccountWrite> {
  const from = input.client.from("social_accounts");
  if (!isRecord(from)) return { status: "failed" };

  const existing = baselineAccountFor(input.baseline, input.target);
  if (!existing) return await insertInstagramAccount(from, input.data);
  return await updateGuardedInstagramAccount(from, existing, input.data);
}

/**
 * The guarded update of a row that existed at the baseline.
 *
 * The guard is the `updated_at` the row carried at the baseline. A row that
 * moved in the meantime no longer matches it, and the update touches no row:
 * the write is refused instead of overwriting the newer token.
 */
async function updateGuardedInstagramAccount(
  from: Record<string, unknown>,
  existing: InstagramAccountBaselineRow,
  data: Record<string, unknown>,
): Promise<InstagramAccountWrite> {
  const update = from.update;
  if (typeof update !== "function") return { status: "failed" };
  let query = (update as (values: Record<string, unknown>) => unknown).call(from, data);
  if (!isRecord(query)) return { status: "failed" };

  const eq = query.eq;
  if (typeof eq !== "function") return { status: "failed" };
  query = (eq as (column: string, value: string) => unknown).call(query, "id", existing.socialAccountId);
  if (!isRecord(query)) return { status: "failed" };
  if (existing.updatedAt) {
    query = (eq as (column: string, value: string) => unknown).call(query, "updated_at", existing.updatedAt);
    if (!isRecord(query)) return { status: "failed" };
  }

  const answer = await readOneRow(query);
  if (!answer.ok) return { status: "failed" };
  if (!answer.row) return { status: "superseded" };
  const socialAccountId = answer.row.id;
  if (typeof socialAccountId !== "string" || socialAccountId.length === 0) return { status: "failed" };
  return { status: "updated", socialAccountId };
}

/**
 * The insert of an account that did not exist at the baseline.
 *
 * The insert is never an upsert: an upsert would overwrite the account that a
 * concurrent callback created in the meantime, and the older callback would
 * win with its own token.
 */
async function insertInstagramAccount(
  from: Record<string, unknown>,
  data: Record<string, unknown>,
): Promise<InstagramAccountWrite> {
  const insert = from.insert;
  if (typeof insert !== "function") return { status: "failed" };
  const query = (insert as (values: Record<string, unknown>) => unknown).call(from, data);
  if (!isRecord(query)) return { status: "failed" };

  const answer = await readOneRow(query);
  if (!answer.ok) {
    if (answer.uniqueViolation) return { status: "superseded" };
    return { status: "failed" };
  }
  if (!answer.row) return { status: "failed" };
  const socialAccountId = answer.row.id;
  if (typeof socialAccountId !== "string" || socialAccountId.length === 0) return { status: "failed" };
  return { status: "created", socialAccountId };
}

/**
 * Reads the one row a write returns.
 *
 * A write that returns no row touched nothing: the guard did not match, so
 * the row was moved by another callback and this write is the superseded one.
 */
async function readOneRow(
  query: Record<string, unknown>,
): Promise<{ ok: boolean; row: Record<string, unknown> | null; uniqueViolation: boolean }> {
  const select = query.select;
  if (typeof select !== "function") return { ok: false, row: null, uniqueViolation: false };
  const selected = (select as (columns: string) => unknown).call(query, "id");
  if (!isRecord(selected)) return { ok: false, row: null, uniqueViolation: false };

  const maybeSingle = selected.maybeSingle;
  if (typeof maybeSingle !== "function") return { ok: false, row: null, uniqueViolation: false };
  const answer = await (maybeSingle as () => PromiseLike<unknown>).call(selected);
  if (!isRecord(answer)) return { ok: false, row: null, uniqueViolation: false };

  const error = answer.error;
  if (error !== null && error !== undefined) {
    const code = isRecord(error) && typeof error.code === "string" ? error.code : null;
    return { ok: false, row: null, uniqueViolation: code === UNIQUE_VIOLATION };
  }
  const data = answer.data;
  if (!isRecord(data)) return { ok: true, row: null, uniqueViolation: false };
  return { ok: true, row: data, uniqueViolation: false };
}
