/** The real ports: the claim and sweep RPCs, and process-post in resume mode. */

import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  CANDIDATE_LESS_RETRY_KEY,
  isCandidateLessNotificationPostEligible,
  isCandidateLessNotificationRetryDue,
  readCandidateLessNotificationRetry,
} from "../_shared/candidateLessNotification.ts";
import { logToDatabase } from "../_shared/logging.ts";
import { isWellFormedClaimRow, resumePayload, type ClaimedRow, type ReconcilePorts } from "./run.ts";

/** Under this function's own 60 s, so a slow resume cannot take the whole run down with it. */
const RESUME_TIMEOUT_MS = 50_000;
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
  is(column: string, value: null): QueryBuilderLike;
  in(column: string, values: string[]): QueryBuilderLike;
  not(column: string, operator: string, value: unknown): QueryBuilderLike;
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
): Promise<ClaimedRow[]> {
  const deferredIds = rows
    .map((row) => deferredPlatformPostId(row))
    .filter((id): id is string => typeof id === "string");
  if (deferredIds.length === 0) return rows;
  const db = admin as ReconcileAdmin;
  const { data, error } = await db.from("platform_posts").select("id, response_data").in("id", deferredIds).limit(deferredIds.length);
  if (error) throw new Error(`platform_posts lease read failed: ${error.message}`);
  const leases = new Map<string, string | null>();
  for (const entry of (Array.isArray(data) ? data : []) as Array<{ id?: unknown; response_data?: unknown }>) {
    if (!entry || typeof entry.id !== "string") continue;
    leases.set(entry.id, deferredLeaseClaimedUntil(entry.response_data));
  }
  return rows.map((row) => {
    const platformPostId = deferredPlatformPostId(row);
    if (platformPostId === null) return row;
    return { ...row, claimed_until: leases.get(platformPostId) ?? null };
  });
}

/** A terminal platform_posts row that carries a candidate-less notification retry. */
interface RetryCandidate {
  id: string;
  post_id: string;
  status: string;
  response_data: unknown;
}

/**
 * Leases one due retry row under its own stored state.
 *
 * The lease is conditional on the state the row still holds, so two passes
 * cannot both take it: the second one's update matches no row.
 */
async function leaseCandidateLessRetry(
  db: ReconcileAdmin,
  row: RetryCandidate,
  leaseUntil: string,
): Promise<boolean> {
  const retry = readCandidateLessNotificationRetry(row.response_data);
  if (!retry) return false;
  const responseData = (row.response_data ?? {}) as Record<string, unknown>;
  let lease = db
    .from("platform_posts")
    .update({
      response_data: {
        ...responseData,
        [CANDIDATE_LESS_RETRY_KEY]: { ...retry, claimed_until: leaseUntil },
      },
    })
    .eq("id", row.id)
    .in("status", ["success", "failed"])
    .eq(`response_data->${CANDIDATE_LESS_RETRY_KEY}->>attempts`, String(retry.attempts));
  lease = retry.claimed_until
    ? lease.eq(`response_data->${CANDIDATE_LESS_RETRY_KEY}->>claimed_until`, retry.claimed_until)
    : lease.is(`response_data->${CANDIDATE_LESS_RETRY_KEY}->>claimed_until`, null);
  const { data: leased, error } = await lease.select("id");
  if (error) throw new Error(`candidate-less notification retry lease failed: ${error.message}`);
  return Array.isArray(leased) && leased.length === 1;
}

/**
 * Finds the terminal rows whose withheld notification nobody else will retry.
 *
 * These are the rows the claim RPC skips: they are terminal, so no deferred
 * container is pending, and they carry no managed recovery path. Each one is
 * leased under its stored retry state, so two passes cannot claim it twice.
 */
export async function discoverCandidateLessNotificationRetries(
  admin: unknown,
  options: { limit: number; excludedPostIds?: string[]; nowMs: number },
): Promise<ClaimedRow[]> {
  const limit = options.limit;
  if (limit <= 0) return [];
  const db = admin as ReconcileAdmin;
  const excluded = new Set(options.excludedPostIds ?? []);
  const { data, error } = await db
    .from("platform_posts")
    .select("id, post_id, status, response_data")
    .in("status", ["success", "failed"])
    .not(`response_data->${CANDIDATE_LESS_RETRY_KEY}`, "is", null)
    .limit(limit * CANDIDATE_SCAN_FACTOR);
  if (error) throw new Error(`candidate-less notification retry discovery failed: ${error.message}`);

  const rows = (Array.isArray(data) ? data : []) as RetryCandidate[];
  const due = rows.filter((row) => {
    if (excluded.has(row.post_id)) return false;
    const retry = readCandidateLessNotificationRetry(row.response_data);
    return retry !== null && isCandidateLessNotificationRetryDue(retry, options.nowMs);
  });
  if (due.length === 0) return [];

  const postIds = Array.from(new Set(due.map((row) => row.post_id)));
  const { data: postRows, error: postError } = await db
    .from("posts")
    .select("id, status, processing_started_at, metadata")
    .in("id", postIds)
    .limit(postIds.length);
  if (postError) throw new Error(`candidate-less notification retry post read failed: ${postError.message}`);
  const eligiblePosts = new Set(
    (Array.isArray(postRows) ? postRows : [])
      .filter((post) => isCandidateLessNotificationPostEligible(post as {
        status?: string | null;
        processing_started_at?: string | null;
        metadata?: Record<string, unknown> | null;
      }))
      .map((post) => (post as { id: string }).id),
  );
  if (eligiblePosts.size === 0) return [];

  const leaseUntil = new Date(options.nowMs + NOTIFICATION_RETRY_LEASE_MS).toISOString();
  const claimed: ClaimedRow[] = [];
  for (const row of due) {
    if (claimed.length >= limit) break;
    if (!eligiblePosts.has(row.post_id)) continue;
    if (await leaseCandidateLessRetry(db, row, leaseUntil)) {
      claimed.push({ kind: "deferred_publish", platform_post_id: row.id, post_id: row.post_id });
    }
  }
  return claimed;
}

export function createReconcilePorts(): ReconcilePorts {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) throw new Error("reconcile backend unavailable");
  const admin: SupabaseClient = createClient(supabaseUrl, serviceRoleKey);

  return {
    async claim(limit) {
      const { data, error } = await admin.rpc("claim_post_completion_work", { p_limit: limit });
      if (error) {
        throw new Error(`claim_post_completion_work failed: ${error.message}`);
      }
      if (!Array.isArray(data) || !data.every(isWellFormedClaimRow)) {
        throw new Error("claim_post_completion_work returned malformed work");
      }
      const rows = await hydrateDeferredClaimLeases(admin, data as ClaimedRow[]);
      if (rows.length >= limit) return rows;
      // A terminal row nobody else will retry is still work this pass owes.
      const retries = await discoverCandidateLessNotificationRetries(admin, {
        limit: limit - rows.length,
        excludedPostIds: rows.map((row) => row.post_id),
        nowMs: Date.now(),
      });
      return [...rows, ...retries];
    },
    async resume(row) {
      const payload = resumePayload(row);
      const response = await fetch(`${supabaseUrl}/functions/v1/process-post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${serviceRoleKey}` },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(RESUME_TIMEOUT_MS),
      });
      const body = await response.json().catch(() => null) as { status?: string; error?: string } | null;
      return response.ok
        ? { ok: true, status: body?.status }
        : { ok: false, error: `process-post HTTP ${response.status}: ${body?.error ?? "no body"}` };
    },
    async sweep() {
      const { data, error } = await admin.rpc("sweep_stale_processing_posts");
      if (error) throw new Error(`sweep_stale_processing_posts failed: ${error.message}`);
      const result = (data ?? {}) as { posts?: number; rows_failed?: number };
      return { posts: result.posts ?? 0, rows_failed: result.rows_failed ?? 0 };
    },
    log(level, message, metadata) {
      return logToDatabase(admin, { level, category: "post", source: "reconcile-deferred-publishes", message, metadata });
    },
  };
}
