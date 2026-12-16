/** The real ports: the claim and sweep RPCs, and process-post in resume mode. */

import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  CANDIDATE_LESS_RETRY_KEY,
  isCandidateLessNotificationPostEligible,
  isCandidateLessNotificationRetryDue,
  readCandidateLessNotificationRetry,
} from "../_shared/candidateLessNotification.ts";
import { logToDatabase } from "../_shared/logging.ts";
import { fetchPublishStatus } from "../_shared/tiktokContentPostingApi.ts";
import { replayPendingWebhookEvents } from "../_shared/tiktokPublishOutcome.ts";
import { isWellFormedClaimRow, resumePayload, type ClaimedRow, type ReconcilePorts } from "./run.ts";
import {
  type ClaimedAttempt,
  runTikTokPublishRecovery,
  type TikTokRecoveryPorts,
  type TikTokRecoverySummary,
} from "./tiktokPublishRecovery.ts";

/** Under this function's own 60 s, so a slow resume cannot take the whole run down with it. */
const RESUME_TIMEOUT_MS = 50_000;
/** The recovery pass stops taking rows after this long; the leases then expire by themselves. */
const TIKTOK_RECOVERY_DEADLINE_MS = 40_000;
/** How long a discovered notification retry is leased to one reconciler pass. */
export const NOTIFICATION_RETRY_LEASE_MS = 3 * 60 * 1000;
/**
 * How many candidate rows one read may bring back per slot the pass needs.
 *
 * The due rows are picked out of the window in memory, because a row is only
 * due when its parent post has no recovery path of its own.
 */
const CANDIDATE_SCAN_FACTOR = 4;

/** The rows a query answers with, and the error that stopped it. */
interface QueryResult {
  data: unknown;
  error: { message: string } | null;
}

/** The minimum surface this module needs from the service-role client. */
interface QueryBuilderLike {
  eq(column: string, value: string): QueryBuilderLike;
  gt(column: string, value: string): QueryBuilderLike;
  is(column: string, value: null): QueryBuilderLike;
  in(column: string, values: string[]): QueryBuilderLike;
  not(column: string, operator: string, value: unknown): QueryBuilderLike;
  or(filters: string): QueryBuilderLike;
  order(column: string, options: { ascending: boolean }): QueryBuilderLike;
  limit(count: number): PromiseLike<QueryResult>;
  select(columns: string): PromiseLike<QueryResult>;
}

interface ReconcileAdmin {
  from(table: string): {
    select(columns: string, options?: unknown): QueryBuilderLike;
    update(values: Record<string, unknown>): QueryBuilderLike;
  };
}

/** The platform post id a deferred row resumes, or null for a row that resumes no container. */
function deferredPlatformPostId(row: ClaimedRow): string | null {
  if (row.kind === "notification_only" || row.kind === "youtube_upload_continuation") return null;
  return typeof row.platform_post_id === "string" ? row.platform_post_id : null;
}

/**
 * The lease a pending deferred row carries, read straight off its stored JSONB.
 *
 * It is the exact stored string, not a reformatted timestamp: the resume
 * compares it against the live row and the worker's own CAS filter has to
 * match the bytes PostgreSQL holds.
 */
function deferredLeaseClaimedUntil(responseData: unknown): string | null {
  const deferred = (responseData as { deferred?: unknown } | null | undefined)?.deferred;
  const claimedUntil = (deferred as { claimed_until?: unknown } | null | undefined)?.claimed_until;
  return typeof claimedUntil === "string" && claimedUntil.length > 0 ? claimedUntil : null;
}

/**
 * Reads the lease of every claimed deferred row.
 *
 * The claim RPC returns which rows are due, not the lease it took on them, so
 * the lease is read back here. A failed read throws: a resume without its
 * lease would run unguarded, and a second dispatch on the same lease would
 * publish twice.
 */
export async function hydrateDeferredClaimLeases(
  admin: unknown,
  rows: ClaimedRow[],
  options?: {
    onMissingLease?: (dropped: { post_id: string; platform_post_id: string }) => Promise<void> | void;
  },
): Promise<ClaimedRow[]> {
  const deferredIds = Array.from(
    new Set(
      rows
        .map((row) => deferredPlatformPostId(row))
        .filter((id): id is string => typeof id === "string"),
    ),
  );
  if (deferredIds.length === 0) return rows;
  const db = admin as ReconcileAdmin;
  const { data, error } = await db.from("platform_posts").select("id, response_data").in("id", deferredIds).limit(deferredIds.length);
  if (error) throw new Error(`platform_posts lease read failed: ${error.message}`);
  const leases = new Map<string, string | null>();
  for (const entry of (Array.isArray(data) ? data : []) as Array<{ id?: unknown; response_data?: unknown }>) {
    if (!entry || typeof entry.id !== "string") continue;
    leases.set(entry.id, deferredLeaseClaimedUntil(entry.response_data));
  }
  for (const id of deferredIds) {
    if (!leases.has(id)) {
      throw new Error(`platform_posts lease read incomplete: missing row ${id}`);
    }
  }
  const hydrated: ClaimedRow[] = [];
  for (const row of rows) {
    if (row.kind === "notification_only" || row.kind === "youtube_upload_continuation" || typeof row.platform_post_id !== "string") {
      hydrated.push(row);
      continue;
    }
    const claimedUntil = leases.get(row.platform_post_id) ?? null;
    if (!claimedUntil) {
      await options?.onMissingLease?.({
        post_id: row.post_id,
        platform_post_id: row.platform_post_id,
      });
      continue;
    }
    hydrated.push({ ...row, claimed_until: claimedUntil });
  }
  return hydrated;
}

/** A terminal platform_posts row that carries a candidate-less notification retry. */
interface RetryCandidate {
  id: string;
  post_id: string;
  status: string;
  response_data: unknown;
}

/** The JSON path of the retry state inside platform_posts.response_data. */
const CANDIDATE_LESS_RETRY_PATH = `response_data->${CANDIDATE_LESS_RETRY_KEY}`;

/**
 * The canonical UTC `.toISOString()` timestamp shape (24 characters with
 * fixed 3-digit fractional seconds).
 *
 * Only canonical `.toISOString()` strings share chronological and ASCII order
 * with `nowIso`. Any non-canonical form (for example second-only timestamps
 * ending in `Z`, 1–2 or 6 fractional digits, timezone offsets, or garbage)
 * fails `.not.match` so the row fails open into JavaScript `Date.parse()`.
 */
const ISO_INSTANT_PATTERN =
  "^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$";

/**
 * The PostgREST filter that keeps only the rows this pass can act on.
 *
 * A row is actionable when its lease is free (null, expired, or malformed)
 * and it is not still waiting for a future check that has not run out of
 * time. Filtering in the database keeps a backlog of leased or not-yet-due
 * markers from filling every page of the scan and starving the due rows
 * behind them.
 *
 * The values are quoted because a timestamp and the pattern both carry
 * characters PostgREST reserves inside a filter.
 */
function candidateLessActionableFilter(nowIso: string): string {
  const claimedUntil = `${CANDIDATE_LESS_RETRY_PATH}->>claimed_until`;
  const nextCheckAt = `${CANDIDATE_LESS_RETRY_PATH}->>next_check_at`;
  const giveUpAt = `${CANDIDATE_LESS_RETRY_PATH}->>give_up_at`;
  const leaseFree =
    `or(${claimedUntil}.is.null,${claimedUntil}.not.match."${ISO_INSTANT_PATTERN}",${claimedUntil}.lte."${nowIso}")`;
  const notWaiting =
    `or(${nextCheckAt}.is.null,${nextCheckAt}.not.match."${ISO_INSTANT_PATTERN}",${nextCheckAt}.lte."${nowIso}",` +
    `${giveUpAt}.is.null,${giveUpAt}.not.match."${ISO_INSTANT_PATTERN}",${giveUpAt}.lte."${nowIso}")`;
  return `and(${leaseFree},${notWaiting})`;
}

/**
 * The stored retry document, or null when the row carries no plain JSON
 * object.
 *
 * The document is guarded as a whole, so a row whose `response_data` is not
 * an object is refused instead of being spread into an update that would
 * replace whatever the row really holds.
 */
function readRetryResponseObject(responseData: unknown): Record<string, unknown> | null {
  return responseData && typeof responseData === "object" && !Array.isArray(responseData)
    ? responseData as Record<string, unknown>
    : null;
}

/**
 * Binds an optimistic CAS filter onto one scalar `->>` path of the stored
 * `candidate_less_notification_retry` JSON object using its raw stored value.
 *
 * PostgreSQL `->>` returns SQL `NULL` only for absent keys or JSON `null`; an
 * empty string `""` or non-numeric scalar reads back as text rather than SQL
 * `NULL`.
 */
function applyRawRetryFieldCas(
  query: QueryBuilderLike,
  column: string,
  rawValue: unknown,
): QueryBuilderLike {
  if (rawValue === undefined || rawValue === null) {
    return query.is(column, null);
  }
  if (typeof rawValue === "string") {
    return query.eq(column, rawValue);
  }
  if ((typeof rawValue === "number" && Number.isFinite(rawValue)) || typeof rawValue === "boolean") {
    return query.eq(column, String(rawValue));
  }
  return query;
}

/**
 * Leases one due retry row under its own stored state.
 *
 * The lease is conditional on the state the row still holds, so two passes
 * cannot both take it: the second one's update matches no row. The whole
 * stored document and the row's own status are part of that condition, so a
 * pass that read a stale snapshot cannot overwrite a sibling field another
 * writer changed in the meantime.
 */
async function leaseCandidateLessRetry(
  db: ReconcileAdmin,
  row: RetryCandidate,
  leaseUntil: string,
): Promise<boolean> {
  const retry = readCandidateLessNotificationRetry(row.response_data);
  if (!retry) return false;
  const responseData = readRetryResponseObject(row.response_data);
  if (!responseData) return false;
  const rawRetry = readRetryResponseObject(responseData[CANDIDATE_LESS_RETRY_KEY]);
  if (!rawRetry) return false;
  let lease = db
    .from("platform_posts")
    .update({
      response_data: {
        ...responseData,
        [CANDIDATE_LESS_RETRY_KEY]: { ...retry, claimed_until: leaseUntil },
      },
    })
    .eq("id", row.id)
    .eq("status", row.status)
    .in("status", ["success", "failed"])
    .eq("response_data", JSON.stringify(responseData));
  lease = applyRawRetryFieldCas(lease, `response_data->${CANDIDATE_LESS_RETRY_KEY}->>attempts`, rawRetry.attempts);
  lease = applyRawRetryFieldCas(lease, `response_data->${CANDIDATE_LESS_RETRY_KEY}->>claimed_until`, rawRetry.claimed_until);
  const { data: leased, error } = await lease.select("id");
  if (error) throw new Error(`candidate-less notification retry lease failed: ${error.message}`);
  return Array.isArray(leased) && leased.length === 1;
}

const MAX_SCAN_PAGES = 50;

function hasActiveRetryLease(
  retry: ReturnType<typeof readCandidateLessNotificationRetry>,
  nowMs: number,
): boolean {
  if (!retry?.claimed_until) return false;
  const claimedUntil = Date.parse(retry.claimed_until);
  return Number.isFinite(claimedUntil) && claimedUntil > nowMs;
}

function isCandidateLessRetryExpiredOrMalformed(
  retry: ReturnType<typeof readCandidateLessNotificationRetry>,
  nowMs: number,
): boolean {
  if (!retry) return true;
  const giveUpAt = Date.parse(retry.give_up_at);
  const nextCheckAt = Date.parse(retry.next_check_at);
  return !Number.isFinite(giveUpAt) || !Number.isFinite(nextCheckAt) || giveUpAt <= nowMs;
}

/**
 * Retires one retry marker.
 *
 * The whole stored document and the row's own status are part of the
 * condition, so a retirement that read a stale snapshot loses instead of
 * dropping a sibling field another writer changed in the meantime.
 */
async function retireCandidateLessRetry(
  db: ReconcileAdmin,
  row: RetryCandidate,
): Promise<boolean> {
  const responseData = readRetryResponseObject(row.response_data);
  if (!responseData) return false;
  const nextResponseData = { ...responseData };
  delete nextResponseData[CANDIDATE_LESS_RETRY_KEY];

  let retire = db
    .from("platform_posts")
    .update({ response_data: nextResponseData })
    .eq("id", row.id)
    .eq("status", row.status)
    .in("status", ["success", "failed"])
    .eq("response_data", JSON.stringify(responseData))
    .not(`response_data->${CANDIDATE_LESS_RETRY_KEY}`, "is", null);

  const rawRetry = readRetryResponseObject(responseData[CANDIDATE_LESS_RETRY_KEY]);
  if (rawRetry) {
    retire = applyRawRetryFieldCas(retire, `response_data->${CANDIDATE_LESS_RETRY_KEY}->>attempts`, rawRetry.attempts);
    retire = applyRawRetryFieldCas(retire, `response_data->${CANDIDATE_LESS_RETRY_KEY}->>claimed_until`, rawRetry.claimed_until);
  }

  const { data: retired, error } = await retire.select("id");
  if (error) throw new Error(`candidate-less notification retry retire failed: ${error.message}`);
  return Array.isArray(retired) && retired.length === 1;
}

/**
 * Where the scan resumes.
 *
 * A pass that stops before the end of the table leaves the cursor on the last
 * row it read, so the next pass carries on from there instead of reading the
 * same blocked head of the table again.
 */
export interface CandidateLessScanCursor {
  /** The last row id the previous pass read, or null to start at the head. */
  afterId: string | null;
}

/**
 * The cursor every pass in this isolate shares.
 *
 * The reconciler runs once a minute in one isolate, so the cursor lives here
 * rather than in the request: it has to survive from one run to the next.
 */
export const candidateLessScanCursor: CandidateLessScanCursor = { afterId: null };

/**
 * The parent post of a retry row, as the scan reads it.
 */
interface RetryPost {
  id: string;
  status?: string | null;
  processing_started_at?: string | null;
  metadata?: Record<string, unknown> | null;
}

/** What a pass needs to act on the rows it reads. */
interface RetryPass {
  db: ReconcileAdmin;
  limit: number;
  nowMs: number;
  leaseUntil: string;
  excluded: Set<string>;
  claimed: ClaimedRow[];
  reportError: (
    error: unknown,
    context: { stage: string; platform_post_id?: string; post_id?: string },
  ) => Promise<void>;
  onGiveUp?: (entry: { post_id: string; platform_post_id: string; attempts: number }) => Promise<void> | void;
}

/**
 * Retires the rows whose retry marker ran out or cannot be read.
 *
 * A row that fails on its own is reported and skipped: one bad row must not
 * end the pass.
 */
async function retireExpiredRetryRows(pass: RetryPass, rows: RetryCandidate[]): Promise<void> {
  for (const row of rows) {
    const retry = readCandidateLessNotificationRetry(row.response_data);
    if (hasActiveRetryLease(retry, pass.nowMs)) continue;
    if (!isCandidateLessRetryExpiredOrMalformed(retry, pass.nowMs)) continue;
    try {
      if (await retireCandidateLessRetry(pass.db, row)) {
        await pass.onGiveUp?.({
          post_id: row.post_id,
          platform_post_id: row.id,
          attempts: retry?.attempts ?? 0,
        });
      }
    } catch (error) {
      await pass.reportError(error, {
        stage: "retire_candidate_less_retry",
        platform_post_id: row.id,
        post_id: row.post_id,
      });
    }
  }
}

/** The rows of a page whose retry is due again. */
function collectDueRetryRows(pass: RetryPass, rows: RetryCandidate[]): RetryCandidate[] {
  const due: RetryCandidate[] = [];
  for (const row of rows) {
    if (pass.excluded.has(row.post_id)) continue;
    const retry = readCandidateLessNotificationRetry(row.response_data);
    if (!retry || !isCandidateLessNotificationRetryDue(retry, pass.nowMs)) continue;
    due.push(row);
  }
  return due;
}

/** Reads the parent posts of the due rows. */
async function readRetryPosts(db: ReconcileAdmin, postIds: string[]): Promise<Map<string, RetryPost>> {
  const { data, error } = await db
    .from("posts")
    .select("id, status, processing_started_at, metadata")
    .in("id", postIds)
    .limit(postIds.length);
  if (error) throw new Error(`candidate-less notification retry post read failed: ${error.message}`);
  const postsById = new Map<string, RetryPost>();
  for (const rawPost of Array.isArray(data) ? data : []) {
    const post = rawPost as {
      id?: unknown;
      status?: string | null;
      processing_started_at?: string | null;
      metadata?: Record<string, unknown> | null;
    };
    if (typeof post?.id === "string") {
      postsById.set(post.id, {
        id: post.id,
        status: post.status,
        processing_started_at: post.processing_started_at,
        metadata: post.metadata,
      });
    }
  }
  return postsById;
}

/**
 * Leases the due rows whose post still needs this notification.
 *
 * A row that fails on its own is reported and skipped, so one bad row does
 * not cost the pass the rows it already leased.
 */
async function leaseDueRetryRows(
  pass: RetryPass,
  dueRows: RetryCandidate[],
  postsById: Map<string, RetryPost>,
): Promise<void> {
  for (const row of dueRows) {
    if (pass.claimed.length >= pass.limit) break;
    if (pass.excluded.has(row.post_id)) continue;
    const post = postsById.get(row.post_id);
    if (!post) continue;
    if (!isCandidateLessNotificationPostEligible(post)) {
      const retry = readCandidateLessNotificationRetry(row.response_data);
      if ((post.status === "completed" || post.status === "failed") && !hasActiveRetryLease(retry, pass.nowMs)) {
        try {
          await retireCandidateLessRetry(pass.db, row);
        } catch (error) {
          await pass.reportError(error, {
            stage: "retire_obsolete_candidate_less_retry",
            platform_post_id: row.id,
            post_id: row.post_id,
          });
        }
      }
      continue;
    }
    try {
      if (await leaseCandidateLessRetry(pass.db, row, pass.leaseUntil)) {
        pass.claimed.push({ kind: "deferred_publish", platform_post_id: row.id, post_id: row.post_id });
        pass.excluded.add(row.post_id);
      }
    } catch (error) {
      await pass.reportError(error, {
        stage: "lease_candidate_less_retry",
        platform_post_id: row.id,
        post_id: row.post_id,
      });
    }
  }
}

/** Where the scan is in the table. */
interface ScanState {
  /** The id the next page reads after, or null to read from the head. */
  cursorId: string | null;
  /** The id the pass started after, or null when it started at the head. */
  initialAfterId: string | null;
  /** Whether the pass already read the head again. */
  wrapped: boolean;
  /** The id the next pass resumes after, or null to start at the head. */
  nextCursorId: string | null;
}

/** The page the scan just read. */
interface ScanPage {
  rowCount: number;
  pageSize: number;
  lastId: string | null;
}

/** Where the scan goes after a page. */
interface ScanStep {
  /** Whether the scan reads another page. */
  readMore: boolean;
  /** The id the next page reads after, or null to read from the head. */
  cursorId: string | null;
  /** The id the next pass resumes after, or null to start at the head. */
  nextCursorId: string | null;
  /** Whether the pass has read the head again. */
  wrapped: boolean;
}

/**
 * Where the scan goes after a page.
 *
 * The scan reads the table in id order. A pass that starts below the head
 * reads the head once more when it reaches the end of the table, so the rows
 * above the cursor are checked in the same pass. A pass that reads the whole
 * table leaves the next pass at the head, and a pass that stops in the middle
 * leaves the next pass where it stopped.
 */
function scanStepAfterPage(state: ScanState, page: ScanPage): ScanStep {
  if (page.rowCount < page.pageSize) {
    if (!state.wrapped && state.initialAfterId !== null) {
      // The cursor sat past the end of the table: read the head once more so
      // the rows below the cursor are still checked in this pass.
      return { readMore: true, cursorId: null, nextCursorId: null, wrapped: true };
    }
    return { readMore: false, cursorId: state.cursorId, nextCursorId: null, wrapped: state.wrapped };
  }
  const lastId = page.lastId;
  if (!lastId) {
    return { readMore: false, cursorId: state.cursorId, nextCursorId: null, wrapped: state.wrapped };
  }
  if (state.cursorId !== null && lastId <= state.cursorId) {
    // The page did not move forward, so the scan cannot make progress.
    return { readMore: false, cursorId: state.cursorId, nextCursorId: lastId, wrapped: state.wrapped };
  }
  if (state.wrapped && state.initialAfterId !== null && lastId >= state.initialAfterId) {
    // The scan wrapped to the head and reached or passed where it started: the table is covered.
    return { readMore: false, cursorId: lastId, nextCursorId: null, wrapped: state.wrapped };
  }
  return { readMore: true, cursorId: lastId, nextCursorId: lastId, wrapped: state.wrapped };
}

/**
 * Finds the terminal rows whose withheld notification nobody else will retry.
 *
 * These are the rows the claim RPC skips: they are terminal, so no deferred
 * container is pending, and they carry no managed recovery path. Scans in
 * deterministic id order across pages, retires expired/malformed or
 * permanently obsolete markers under CAS, and leases due rows under their
 * stored retry state so two passes cannot claim one twice.
 *
 * The database keeps only the rows this pass can act on, so a backlog of
 * leased or not-yet-due markers cannot fill every page of the scan, and the
 * cursor rotates around the table so the rows behind that backlog are still
 * reached. A row that fails on its own is reported and skipped, and a read
 * that fails mid-scan hands back the rows this pass already leased.
 */
export async function discoverCandidateLessNotificationRetries(
  admin: unknown,
  options: {
    limit: number;
    excludedPostIds?: string[];
    nowMs: number;
    cursor?: CandidateLessScanCursor;
    onError?: (
      error: unknown,
      context: { stage: string; platform_post_id?: string; post_id?: string },
    ) => Promise<void> | void;
    onGiveUp?: (entry: { post_id: string; platform_post_id: string; attempts: number }) => Promise<void> | void;
  },
): Promise<ClaimedRow[]> {
  const limit = options.limit;
  if (limit <= 0) return [];
  const db = admin as ReconcileAdmin;
  const pageSize = Math.max(1, limit * CANDIDATE_SCAN_FACTOR);
  const excluded = new Set(options.excludedPostIds ?? []);
  const seenIds = new Set<string>();
  const claimed: ClaimedRow[] = [];
  const leaseUntil = new Date(options.nowMs + NOTIFICATION_RETRY_LEASE_MS).toISOString();
  const nowIso = new Date(options.nowMs).toISOString();
  const cursor = options.cursor ?? candidateLessScanCursor;
  const scanState: ScanState = {
    cursorId: cursor.afterId,
    initialAfterId: cursor.afterId,
    wrapped: false,
    nextCursorId: null,
  };

  /**
   * Reports a failure without letting it end the pass.
   *
   * A reporter that fails itself must not cost this pass the rows it already
   * leased, so its own failure is swallowed.
   */
  const reportError = async (
    error: unknown,
    context: { stage: string; platform_post_id?: string; post_id?: string },
  ): Promise<void> => {
    try {
      await options.onError?.(error, context);
    } catch {
      // The reporter is best effort: the pass keeps the rows it leased.
    }
  };

  const pass: RetryPass = {
    db,
    limit,
    nowMs: options.nowMs,
    leaseUntil,
    excluded,
    claimed,
    reportError,
    onGiveUp: options.onGiveUp,
  };

  for (let page = 0; page < MAX_SCAN_PAGES && claimed.length < limit; page++) {
    let query = db
      .from("platform_posts")
      .select("id, post_id, status, response_data")
      .in("status", ["success", "failed"])
      .not(`response_data->${CANDIDATE_LESS_RETRY_KEY}`, "is", null)
      .or(candidateLessActionableFilter(nowIso));
    if (scanState.cursorId !== null) query = query.gt("id", scanState.cursorId);

    let rows: RetryCandidate[];
    try {
      const { data, error } = await query.order("id", { ascending: true }).limit(pageSize);
      if (error) throw new Error(`candidate-less notification retry discovery failed: ${error.message}`);
      rows = (Array.isArray(data) ? data : []) as RetryCandidate[];
    } catch (error) {
      // A read that fails before anything was leased is a failed read, not an
      // empty result; one that fails afterwards still owns the rows it leased.
      if (claimed.length === 0) throw error;
      await reportError(error, { stage: "platform_posts_read" });
      break;
    }

    if (rows.length > 0) {
      const unseenRows: RetryCandidate[] = [];
      for (const row of rows) {
        if (typeof row.id !== "string" || !row.id || seenIds.has(row.id)) continue;
        seenIds.add(row.id);
        unseenRows.push(row);
      }
      if (unseenRows.length === 0) {
        // Every row on this page was read before, so the rest of the table was
        // read before too.
        scanState.nextCursorId = scanState.wrapped ? null : scanState.cursorId;
        break;
      }

      await retireExpiredRetryRows(pass, unseenRows);
      const pageDue = collectDueRetryRows(pass, unseenRows);

      if (pageDue.length > 0) {
        const postIds = Array.from(new Set(pageDue.map((row) => row.post_id)));
        let postsById: Map<string, RetryPost>;
        try {
          postsById = await readRetryPosts(db, postIds);
        } catch (error) {
          if (claimed.length === 0) throw error;
          await reportError(error, { stage: "posts_read" });
          break;
        }
        await leaseDueRetryRows(pass, pageDue, postsById);
      }
    }

    const lastId = rows[rows.length - 1]?.id;
    const step = scanStepAfterPage(scanState, {
      rowCount: rows.length,
      pageSize,
      lastId: typeof lastId === "string" && lastId ? lastId : null,
    });
    scanState.cursorId = step.cursorId;
    scanState.wrapped = step.wrapped;
    scanState.nextCursorId = step.nextCursorId;
    if (!step.readMore) break;
  }

  cursor.afterId = scanState.nextCursorId;
  return claimed;
}

/**
 * One claimed attempt, refused when the claim answered with anything else.
 *
 * The claim is the boundary with the database, so a row that does not have the
 * shape its contract promises is refused rather than acted on: a row without a
 * lease token cannot be handed back safely, and a row without a publish id
 * cannot be matched to saved evidence.
 */
function toClaimedAttempt(raw: unknown, kind: "poll" | "event" | "fanout"): ClaimedAttempt {
  const row = (raw ?? {}) as Record<string, unknown>;
  const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
  if (
    !text(row.platform_post_id) || !text(row.post_id) || !text(row.social_account_id) ||
    !text(row.publish_id) || !text(row.lease_token)
  ) {
    throw new Error("claim_tiktok_publish_checks returned malformed work");
  }
  const integer = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  return {
    platformPostId: row.platform_post_id,
    postId: row.post_id,
    socialAccountId: row.social_account_id,
    publishId: row.publish_id,
    leaseToken: row.lease_token,
    checks: integer(row.checks),
    giveUpAt: typeof row.give_up_at === "string" && row.give_up_at !== "" ? row.give_up_at : null,
    eventOnly: kind === "event",
    fanoutOnly: kind === "fanout",
    pollingStoppedAt: typeof row.polling_stopped_at === "string" && row.polling_stopped_at !== ""
      ? row.polling_stopped_at
      : null,
    eventChecks: integer(row.event_checks),
    fanoutChecks: integer(row.fanout_checks),
    postUserId: text(row.post_user_id) ? row.post_user_id : null,
    frozenIdentity: text(row.frozen_identity) ? row.frozen_identity : null,
  };
}

/**
 * The real ports of the TikTok publish-attempt recovery pass.
 *
 * Every write goes through the SQL of migration 20261216120000, which holds the
 * parent lock, validates the exact target and compare-and-sets on the lease.
 * A failed read throws: a status read that failed must never look like an
 * empty one, or a pass would report "nothing to do" for a row that is live.
 */
export function createTikTokRecoveryPorts(admin: SupabaseClient): TikTokRecoveryPorts {
  const outcomeAdmin = admin as unknown as Parameters<typeof replayPendingWebhookEvents>[0];

  return {
    async claim(limit) {
      const { data, error } = await admin.rpc("claim_tiktok_publish_checks", {
        p_limit: limit,
        p_lease: "2 minutes",
      });
      if (error) throw new Error(`claim_tiktok_publish_checks failed: ${error.message}`);
      if (!Array.isArray(data)) throw new Error("claim_tiktok_publish_checks returned malformed work");
      return data.map((row) => toClaimedAttempt(row, "poll"));
    },
    async claimEventWork(limit) {
      const { data, error } = await admin.rpc("claim_tiktok_publish_event_work", {
        p_limit: limit,
        p_lease: "2 minutes",
      });
      if (error) throw new Error(`claim_tiktok_publish_event_work failed: ${error.message}`);
      if (!Array.isArray(data)) throw new Error("claim_tiktok_publish_event_work returned malformed work");
      return data.map((row) => toClaimedAttempt(row, "event"));
    },
    async claimFanoutWork(limit) {
      const { data, error } = await admin.rpc("claim_tiktok_publish_fanout_work", {
        p_limit: limit,
        p_lease: "2 minutes",
      });
      if (error) throw new Error(`claim_tiktok_publish_fanout_work failed: ${error.message}`);
      if (!Array.isArray(data)) throw new Error("claim_tiktok_publish_fanout_work returned malformed work");
      return data.map((row) => toClaimedAttempt(row, "fanout"));
    },
    async claimReceiptEvents(limit) {
      const { data, error } = await admin.rpc("claim_tiktok_publish_receipt_events", {
        p_limit: limit,
      });
      if (error) throw new Error(`claim_tiktok_publish_receipt_events failed: ${error.message}`);
      // A failed read must never look like an empty one: a malformed answer
      // stops the pass instead of silently skipping the saved events.
      if (!Array.isArray(data)) throw new Error("claim_tiktok_publish_receipt_events returned malformed work");
      return data
        .map((row) => (row as { publish_id?: unknown }).publish_id)
        .filter((publishId): publishId is string => typeof publishId === "string" && publishId.length > 0);
    },
    replayEvents(publishId) {
      return replayPendingWebhookEvents(outcomeAdmin, publishId);
    },
    async isTerminal(platformPostId) {
      const { data, error } = await admin
        .from("platform_posts")
        .select("status")
        .eq("id", platformPostId)
        .maybeSingle();
      if (error) throw new Error(`platform_posts status read failed: ${error.message}`);
      if (!data) throw new Error(`platform_posts status read found no row ${platformPostId}`);
      return (data as { status?: unknown }).status !== "pending";
    },
    async readAccount(input) {
      // A claim that carries no owner or no frozen identity proves nothing, so
      // it must not fall through to a token or to a budget reservation.
      if (!input.expectedUserId || !input.expectedPlatformUserId) {
        return { token: null, handle: "", refused: "claim_identity_missing" };
      }
      // ONE read carries the token AND everything that decides whether this
      // account may still be polled for this claim: the owner, the native
      // platform AND the native auth provider, the active flag and the identity
      // the attempt froze. An account that was re-bound, disconnected or handed
      // to another owner between the claim and this read is never queried.
      const { data, error } = await admin
        .from("social_accounts")
        .select(
          "access_token, platform_username, account_metadata, user_id, platform, is_active, platform_user_id, auth_provider",
        )
        .eq("id", input.socialAccountId)
        .maybeSingle();
      if (error) throw new Error(`social_accounts read failed: ${error.message}`);
      if (!data) return { token: null, handle: "", refused: "account_missing" };
      const row = data as {
        access_token?: unknown;
        platform_username?: unknown;
        account_metadata?: unknown;
        user_id?: unknown;
        platform?: unknown;
        is_active?: unknown;
        platform_user_id?: unknown;
        auth_provider?: unknown;
      };
      const metadata = (row.account_metadata ?? null) as Record<string, unknown> | null;
      const fromMetadata = metadata?.tiktok_username;
      const raw = typeof fromMetadata === "string" && fromMetadata.length > 0
        ? fromMetadata
        : (typeof row.platform_username === "string" ? row.platform_username : "");
      const handle = raw.startsWith("@") ? raw.slice(1) : raw;

      let refused: string | null = null;
      if (row.user_id !== input.expectedUserId) {
        refused = "account_foreign";
      } else if (row.platform !== "tiktok") {
        refused = "account_not_native";
      } else if (row.auth_provider !== "native") {
        // A connector-managed account is not a native TikTok identity the
        // frozen fingerprint was taken for.
        refused = "account_not_native_provider";
      } else if (row.is_active !== true) {
        refused = "account_disconnected";
      } else if (row.platform_user_id !== input.expectedPlatformUserId) {
        refused = "account_rebound";
      }

      return {
        token: refused === null && typeof row.access_token === "string" && row.access_token.length > 0
          ? row.access_token
          : null,
        handle,
        refused,
      };
    },
    async reserveStatusQuery(socialAccountId) {
      const { data, error } = await admin.rpc("reserve_tiktok_status_query", {
        p_social_account_id: socialAccountId,
        p_limit: 30,
      });
      if (error) throw new Error(`reserve_tiktok_status_query failed: ${error.message}`);
      return data === true;
    },
    async fetchStatus(token, publishId) {
      const read = await fetchPublishStatus(fetch, token, publishId);
      if (read.kind === "failed") return { kind: "failed", reason: read.reason };
      return read;
    },
    async settle(input) {
      const { data, error } = await admin.rpc("settle_tiktok_publish_attempt", {
        p_platform_post_id: input.platformPostId,
        p_publish_id: input.publishId,
        p_social_account_id: input.socialAccountId,
        p_status: input.status,
        p_provider_post_id: input.providerPostId,
        p_provider_post_url: input.providerPostUrl,
        p_error_message: input.errorMessage,
        p_response_data: null,
        p_lease_token: input.leaseToken,
      });
      if (error) throw new Error(`settle_tiktok_publish_attempt failed: ${error.message}`);
      const answer = (data ?? {}) as { settled?: unknown; reason?: unknown };
      if (answer.settled === true) return "settled";
      if (answer.reason === "already_terminal") return "already_terminal";
      return "refused";
    },
    async reschedule(input) {
      const { data, error } = await admin.rpc("reschedule_tiktok_publish_check", {
        p_platform_post_id: input.platformPostId,
        p_lease_token: input.leaseToken,
        p_next_check_at: input.nextCheckAt,
        p_observation: input.observation,
        p_check_performed: input.checkPerformed,
      });
      if (error) throw new Error(`reschedule_tiktok_publish_check failed: ${error.message}`);
      return data === true;
    },
    async rescheduleEventCheck(input) {
      const { data, error } = await admin.rpc("reschedule_tiktok_publish_event_check", {
        p_platform_post_id: input.platformPostId,
        p_lease_token: input.leaseToken,
        p_next_event_check_at: input.nextEventCheckAt,
        p_observation: input.observation,
      });
      if (error) throw new Error(`reschedule_tiktok_publish_event_check failed: ${error.message}`);
      return data === true;
    },
    async stopPolling(input) {
      const { data, error } = await admin.rpc("stop_tiktok_publish_polling", {
        p_platform_post_id: input.platformPostId,
        p_lease_token: input.leaseToken,
        p_observation: input.observation,
      });
      if (error) throw new Error(`stop_tiktok_publish_polling failed: ${error.message}`);
      return data === true;
    },
    async releaseFanoutClaim(input) {
      const { data, error } = await admin.rpc("release_tiktok_publish_fanout_claim", {
        p_platform_post_id: input.platformPostId,
        p_lease_token: input.leaseToken,
        p_next_check_at: input.nextCheckAt,
        p_reason: input.reason,
      });
      if (error) throw new Error(`release_tiktok_publish_fanout_claim failed: ${error.message}`);
      return data === true;
    },
    async recoverFanout(input) {
      const { data, error } = await admin.rpc("recover_tiktok_publish_fanout", {
        p_post_id: input.postId,
        p_platform_post_id: input.platformPostId,
      });
      if (error) throw new Error(`recover_tiktok_publish_fanout failed: ${error.message}`);
      if (data?.recovered === true) return { recovered: true };
      if (data?.recovered !== false) throw new Error("tiktok_fanout_invalid_result");
      const reason = typeof data.reason === "string" && /^[a-z0-9_]{1,80}$/.test(data.reason)
        ? data.reason
        : "unknown_refusal";
      return { recovered: false, reason };
    },
    log(level, message, metadata) {
      return logToDatabase(admin, {
        level,
        category: "post",
        source: "reconcile-deferred-publishes",
        message,
        metadata,
      });
    },
    now: () => Date.now(),
  };
}

export function createReconcilePorts(
  config?: { supabaseUrl?: string | null; serviceRoleKey?: string | null; retryBackoffMs?: number[] },
): ReconcilePorts {
  const supabaseUrl = config?.supabaseUrl ?? Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = config?.serviceRoleKey ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) throw new Error("reconcile backend unavailable");
  const admin: SupabaseClient = createClient(supabaseUrl, serviceRoleKey);

  const discoverRetriesSafely = async (
    slotLimit: number,
    excludedPostIds: string[],
  ): Promise<ClaimedRow[]> => {
    if (slotLimit <= 0) return [];
    try {
      return await discoverCandidateLessNotificationRetries(admin, {
        limit: slotLimit,
        excludedPostIds,
        nowMs: Date.now(),
        onError: (error, context) =>
          logToDatabase(admin, {
            level: "error",
            category: "post",
            source: "reconcile-deferred-publishes",
            message: "Candidate-less notification retry pass hit an error",
            metadata: {
              event: "candidate_less_notification_scan_error",
              stage: context.stage,
              platform_post_id: context.platform_post_id ?? null,
              post_id: context.post_id ?? null,
              error: error instanceof Error ? error.message : String(error),
            },
          }),
        onGiveUp: ({ post_id, platform_post_id, attempts }) =>
          logToDatabase(admin, {
            level: "error",
            category: "post",
            source: "reconcile-deferred-publishes",
            message: "Terminal notification was withheld for too long and is given up on",
            metadata: {
              event: "candidate_less_notification_given_up",
              post_id,
              platform_post_id,
              attempts,
            },
          }),
      });
    } catch (error) {
      await logToDatabase(admin, {
        level: "error",
        category: "post",
        source: "reconcile-deferred-publishes",
        message: "Candidate-less notification retry discovery failed",
        metadata: {
          event: "candidate_less_notification_discovery_failed",
          error: error instanceof Error ? error.message : String(error),
        },
      });
      return [];
    }
  };

  const claimRowKey = (row: ClaimedRow): string =>
    typeof row.platform_post_id === "string"
      ? `dp:${row.platform_post_id}`
      : `${row.kind}:${row.post_id}:${row.candidate_id}`;

  const claimRpcBatch = async (
    batchLimit: number,
  ): Promise<{ rows: ClaimedRow[]; rawCount: number }> => {
    const { data, error } = await admin.rpc("claim_post_completion_work", { p_limit: batchLimit });
    if (error) {
      throw new Error(`claim_post_completion_work failed: ${error.message}`);
    }
    if (!Array.isArray(data) || !data.every(isWellFormedClaimRow)) {
      throw new Error("claim_post_completion_work returned malformed work");
    }
    const rows = await hydrateDeferredClaimLeases(admin, data as ClaimedRow[], {
      onMissingLease: ({ post_id, platform_post_id }) =>
        logToDatabase(admin, {
          level: "warn",
          category: "post",
          source: "reconcile-deferred-publishes",
          message: "Claimed deferred row had no stored lease and was skipped",
          metadata: {
            event: "deferred_claim_lease_missing",
            post_id,
            platform_post_id,
          },
        }),
    });
    return { rows, rawCount: data.length };
  };

  return {
    async claim(limit) {
      if (limit <= 0) return [];
      // Claim and hydrate primary RPC work first while holding back 1 slot when
      // limit > 1, so candidate-less retries are never leased before a failing
      // RPC or hydration pass and sustained deferred backlogs cannot starve them.
      const primaryRpcLimit = limit > 1 ? limit - 1 : limit;
      const primary = await claimRpcBatch(primaryRpcLimit);
      const combined: ClaimedRow[] = [];
      const seenPostIds = new Set<string>();
      const seenRowKeys = new Set<string>();
      const appendRows = (rows: ClaimedRow[], deduplicateByPostId = false) => {
        for (const row of rows) {
          if (combined.length >= limit) break;
          if (deduplicateByPostId && seenPostIds.has(row.post_id)) continue;
          const key = claimRowKey(row);
          if (seenRowKeys.has(key)) continue;
          combined.push(row);
          seenPostIds.add(row.post_id);
          seenRowKeys.add(key);
        }
      };
      appendRows(primary.rows);
      if (combined.length < limit) {
        const retries = await discoverRetriesSafely(
          limit - combined.length,
          Array.from(seenPostIds),
        );
        appendRows(retries, true);
      }
      if (limit > 1 && combined.length < limit && primary.rawCount >= primaryRpcLimit) {
        try {
          const topUp = await claimRpcBatch(limit - combined.length);
          appendRows(topUp.rows);
        } catch (error) {
          await logToDatabase(admin, {
            level: "warn",
            category: "post",
            source: "reconcile-deferred-publishes",
            message: "Secondary RPC top-up failed after primary claim succeeded",
            metadata: {
              event: "deferred_claim_top_up_failed",
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
      }
      return combined;
    },
    async resume(row) {
      const payload = resumePayload(row);
      const backoffs = config?.retryBackoffMs ?? [250, 750];
      const startedAt = Date.now();
      for (let attempt = 0;; attempt++) {
        const elapsed = Date.now() - startedAt;
        const remainingMs = RESUME_TIMEOUT_MS - elapsed;
        if (remainingMs <= 1_000) {
          return { ok: false, error: "process-post retry budget exhausted before notification persistence" };
        }
        const response = await fetch(`${supabaseUrl}/functions/v1/process-post`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${serviceRoleKey}` },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(remainingMs),
        });
        const body = await response.json().catch(() => null) as {
          status?: string;
          error?: string;
          retryable_notification_unpersisted?: boolean;
        } | null;
        if (response.ok) {
          return { ok: true, status: body?.status };
        }
        const shouldRetryUnpersisted =
          response.status === 503 &&
          body?.retryable_notification_unpersisted === true &&
          attempt < backoffs.length &&
          RESUME_TIMEOUT_MS - (Date.now() - startedAt) > backoffs[attempt] + 1_000;
        if (!shouldRetryUnpersisted) {
          return { ok: false, error: `process-post HTTP ${response.status}: ${body?.error ?? "no body"}` };
        }
        await new Promise((resolve) => setTimeout(resolve, backoffs[attempt]));
      }
    },
    async sweep() {
      const { data, error } = await admin.rpc("sweep_stale_processing_posts");
      if (error) throw new Error(`sweep_stale_processing_posts failed: ${error.message}`);
      const result = (data ?? {}) as { posts?: number; rows_failed?: number };
      return { posts: result.posts ?? 0, rows_failed: result.rows_failed ?? 0 };
    },
    recoverTikTokPublishes(): Promise<TikTokRecoverySummary> {
      return runTikTokPublishRecovery(createTikTokRecoveryPorts(admin), {
        deadlineMs: Date.now() + TIKTOK_RECOVERY_DEADLINE_MS,
      });
    },
    log(level, message, metadata) {
      return logToDatabase(admin, { level, category: "post", source: "reconcile-deferred-publishes", message, metadata });
    },
  };
}
