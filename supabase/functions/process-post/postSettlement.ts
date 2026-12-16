/**
 * What a post looks like once a deferred account has been settled, for notifications.
 *
 * A resumed run settles one account's row. Legacy settlement rolls the post up when the last
 * pending row becomes terminal; a managed Threads image instead uses its fenced attempt
 * finalizer before this read. That run then has to tell the user about the whole post, not
 * just its own account, and has to do it even if the read that finds out hits a database
 * hiccup: the row is already settled, the reconciler will never come back to it, so a
 * notification dropped here is dropped for good.
 *
 * Review follow-up F7/F8: docs/superpowers/specs/2026-10-30-hardening-review-followups-design.md.
 */

export interface PlatformResultSummary {
  platform: string;
  status: string;
  platform_post_url?: string;
  error_message?: string;
}

/** A platform_posts row as the notification reads it. */
export interface PlatformRow {
  platform: string;
  status: string;
  platform_post_url: string | null;
  error_message: string | null;
  /** Set on a reel row that was settled as the account's live story (storyOnReelRowData). */
  story_on_reel?: unknown;
}

type Read<T> = PromiseLike<{ data: T | null; error: { message: string } | null }>;

/** The two reads the outcome needs; index.ts backs them with the service-role client. */
export interface PostReader {
  postStatus(postId: string): Read<{ status: string }>;
  platformRows(postId: string): Read<PlatformRow[]>;
}

export interface ResultsSummary {
  results: PlatformResultSummary[];
  hasSuccess: boolean;
  hasFailed: boolean;
}

export type PostOutcome =
  | ({ kind: "terminal"; status: "completed" | "failed"; degraded: string | null; usedFallbackResults: boolean } & ResultsSummary)
  | { kind: "in_progress" }
  | { kind: "unknown"; error: string };

/**
 * One result per platform_posts row, so an Instagram story and reel are both reported. A reel
 * row that holds the account's live story stands for both: the live story and the given-up
 * reel, so the failure still reaches the notifications.
 */
export function summarizeRows(rows: PlatformRow[]): ResultsSummary {
  const results = rows.flatMap((row): PlatformResultSummary[] => {
    if (row.story_on_reel === true && row.status === "success") {
      return [
        { platform: row.platform, status: "success", ...(row.platform_post_url ? { platform_post_url: row.platform_post_url } : {}) },
        { platform: row.platform, status: "failed", ...(row.error_message ? { error_message: row.error_message } : {}) },
      ];
    }
    return [{
      platform: row.platform,
      status: row.status,
      ...(row.platform_post_url ? { platform_post_url: row.platform_post_url } : {}),
      ...(row.error_message ? { error_message: row.error_message } : {}),
    }];
  });
  return {
    results,
    hasSuccess: results.some((result) => result.status === "success"),
    hasFailed: results.some((result) => result.status === "failed"),
  };
}

/**
 * The destinations whose result row is gone with a disconnected account, read
 * from the database's receipt snapshot (`tiktok_detached_results`).
 *
 * Strict by design: anything that is not exactly `[{platform: "tiktok",
 * status: "success" | "failed"}]` entries is `null`, and a `null` is never read
 * as "none" - the caller refuses and retries instead of announcing a post
 * without a destination that exists. Only platform and status survive: the
 * receipt holds no URL and none is ever invented.
 */
export function parseDetachedResults(value: unknown): PlatformResultSummary[] | null {
  if (!Array.isArray(value)) return null;
  const results: PlatformResultSummary[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) return null;
    const { platform, status } = entry as { platform?: unknown; status?: unknown };
    if (platform !== "tiktok" || (status !== "success" && status !== "failed")) return null;
    results.push({ platform, status });
  }
  return results;
}

/** Whether two detached snapshots describe the same destinations. */
export function sameDetachedResults(a: PlatformResultSummary[], b: PlatformResultSummary[]): boolean {
  const key = (rows: PlatformResultSummary[]) => rows.map((row) => `${row.platform}:${row.status}`).sort().join("|");
  return key(a) === key(b);
}

function resultFlags(results: PlatformResultSummary[]): { hasSuccess: boolean; hasFailed: boolean } {
  return {
    hasSuccess: results.some((result) => result.status === "success"),
    hasFailed: results.some((result) => result.status === "failed"),
  };
}

/**
 * The outcome of a post whose ONLY destination is a detached receipt: there is
 * no result row to read, so the status is the parent's own, and the summary is
 * the receipt's. A parent that is not terminal yet is still in progress.
 */
export function detachedOnlyOutcome(status: string | null | undefined, detached: PlatformResultSummary[]): PostOutcome {
  if (status !== "completed" && status !== "failed") return { kind: "in_progress" };
  return {
    kind: "terminal",
    status,
    degraded: null,
    usedFallbackResults: false,
    results: detached,
    ...resultFlags(detached),
  };
}

/** A terminal outcome that also tells the user about the destinations their rows no longer show. */
export function withDetachedResults(outcome: PostOutcome, detached: PlatformResultSummary[]): PostOutcome {
  if (outcome.kind !== "terminal" || detached.length === 0) return outcome;
  const results = [...outcome.results, ...detached];
  return { ...outcome, results, ...resultFlags(results) };
}

/**
 * The status of a post, from the destinations it has.
 *
 * A destination that left its row open is neither a success nor a failure: the
 * post stays PROCESSING until the destination that owns the row settles it.
 *
 * Rolling the post up to a terminal state while a row under it is still open
 * is how a post ends up "failed" with a publication that was never refused --
 * and how the customer is offered a retry that publishes a second video.
 *
 * The caller uses this where it KNOWS that a destination of OURS is open: a
 * container that the provider is still processing is not an open row of ours,
 * and the post may roll up without it.
 */
export function parentStatusForDestinations(
  results: PlatformResultSummary[],
): "processing" | "completed" | "failed" {
  if (results.some((result) => result.status === "pending")) return "processing";
  const hasSuccess = results.some((result) => result.status === "success");
  const hasFailed = results.some((result) => result.status === "failed");
  return hasSuccess && !hasFailed ? "completed" : hasFailed && !hasSuccess ? "failed" : "completed";
}

export interface WebhookResultEntry {
  status: string;
  post_url: string | null;
}

export interface WebhookResultListEntry extends WebhookResultEntry {
  platform: string;
  error_message: string | null;
}

/** Which of several rows for one platform speaks for it in the legacy map. */
const STATUS_RANK: Record<string, number> = { success: 3, pending: 2, failed: 1 };

/**
 * The results part of the post.completed / post.failed webhook.
 *
 * `platform_results` is the legacy map, one entry per platform, which every existing consumer
 * (the n8n alert templates, Make) reads with Object.entries. Instagram can have several rows
 * (story, reel, feed), so the entry must not be whichever row came last: a live story would be
 * overwritten by a failed reel. A success speaks for the platform, then a pending row, then a
 * failure, and the link is the speaking row's own.
 *
 * `platform_results_list` is additive: one entry per row, nothing collapsed, for consumers that
 * need the story and the reel apart.
 */
export function buildWebhookResults(results: PlatformResultSummary[]): {
  platform_results: Record<string, WebhookResultEntry>;
  platform_results_list: WebhookResultListEntry[];
} {
  const legacy: Record<string, WebhookResultEntry> = {};
  const rank: Record<string, number> = {};
  for (const result of results) {
    const thisRank = STATUS_RANK[result.status] ?? 0;
    const current = legacy[result.platform];
    if (!current || thisRank > rank[result.platform]) {
      legacy[result.platform] = { status: result.status, post_url: result.platform_post_url || null };
      rank[result.platform] = thisRank;
    } else if (thisRank === rank[result.platform] && !current.post_url && result.platform_post_url) {
      current.post_url = result.platform_post_url;
    }
  }
  return {
    platform_results: legacy,
    platform_results_list: results.map((result) => ({
      platform: result.platform,
      status: result.status,
      post_url: result.platform_post_url || null,
      error_message: result.error_message || null,
    })),
  };
}

const RETRY_DELAY_MS = 250;

/** Reads once and, on an error or a throw, once more. Returns the last answer. */
async function readWithOneRetry<T>(
  read: () => Read<T>,
  sleep: (ms: number) => Promise<void>,
): Promise<{ data: T | null; error: string | null }> {
  let last: { data: T | null; error: string | null } = { data: null, error: "not read" };
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { data, error } = await read();
      last = { data, error: error?.message ?? null };
    } catch (caught) {
      last = { data: null, error: caught instanceof Error ? caught.message : String(caught) };
    }
    if (!last.error) return last;
    if (attempt === 1) await sleep(RETRY_DELAY_MS);
  }
  return last;
}

/**
 * Where a post stands after a deferred account was settled, and the results to tell the user
 * about. Each read is retried once. A read that still fails is never read as "not finished":
 *   - the post row unreadable but its rows readable: terminal when no row is pending, with
 *     the status derived as the stale-post sweeper derives it (any success is completed);
 *   - the rows unreadable but the post terminal: terminal, reporting `fallback` (this run's
 *     own account) and saying so in `degraded`;
 *   - neither readable: `unknown`, which the caller must log, not swallow.
 */
export async function readPostOutcome(
  reader: PostReader,
  postId: string,
  fallback: ResultsSummary,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<PostOutcome> {
  const post = await readWithOneRetry(() => reader.postStatus(postId), sleep);
  const rows = await readWithOneRetry(() => reader.platformRows(postId), sleep);
  const rowSummary = rows.data && rows.data.length > 0 ? summarizeRows(rows.data) : null;

  if (!post.error && post.data) {
    if (post.data.status !== "completed" && post.data.status !== "failed") return { kind: "in_progress" };
    const status = post.data.status;
    return rowSummary
      ? { kind: "terminal", status, degraded: null, usedFallbackResults: false, ...rowSummary }
      : {
        kind: "terminal",
        status,
        degraded: `platform rows unreadable (${rows.error ?? "none found"}); reporting this run's account only`,
        usedFallbackResults: true,
        ...fallback,
      };
  }

  const postProblem = post.error ?? "post not found";
  if (rowSummary && rows.data) {
    if (rows.data.some((row) => row.status === "pending")) return { kind: "in_progress" };
    return {
      kind: "terminal",
      status: rowSummary.hasSuccess ? "completed" : "failed",
      degraded: `post status unreadable (${postProblem}); derived from its platform rows`,
      usedFallbackResults: false,
      ...rowSummary,
    };
  }
  return { kind: "unknown", error: `post: ${postProblem}; platform rows: ${rows.error ?? "none found"}` };
}

/** The system_logs row for a run that refused to give up a reel because its live story could not be recorded. */
export function unrecordedStoryLog(userId: string, postId: string, platformPostId: string, error: string) {
  return {
    level: "error",
    category: "post",
    source: "process-post",
    message: "A deferred reel was NOT given up because its live Instagram story could not be recorded; the reconciler will retry",
    user_id: userId,
    metadata: { post_id: postId, platform_post_id: platformPostId, error },
  };
}

/** The system_logs row for a live reel settled while its live Instagram story still has no row of its own. */
export function liveReelUnrecordedStoryLog(userId: string, postId: string, platformPostId: string | null, story: { id: string; url: string }) {
  return {
    level: "error",
    category: "post",
    source: "process-post",
    message: "A live reel was recorded while its live Instagram story still could not be recorded; the story is kept on the reel's row",
    user_id: userId,
    metadata: { post_id: postId, platform_post_id: platformPostId, story_id: story.id, story_url: story.url },
  };
}

/** The system_logs row when the grace window ran out and the live story was recorded on the reel's row. */
export function storyRecordedOnReelRowLog(userId: string, postId: string, platformPostId: string, error: string) {
  return {
    level: "error",
    category: "post",
    source: "process-post",
    message: "A deferred reel was given up and its live Instagram story, which could not get a row of its own, was recorded on the reel's row",
    user_id: userId,
    metadata: { post_id: postId, platform_post_id: platformPostId, error },
  };
}

/** The system_logs row when settling a deferred platform_posts row fails and the run returns 503. */
export function deferredRowSettleFailedLog(userId: string, postId: string, platformPostId: string, error: string) {
  return {
    level: "error",
    category: "post",
    source: "process-post",
    message: "Could not settle the deferred platform_posts row; returning 503 so reconciliation can retry",
    user_id: userId,
    metadata: { event: "deferred_row_settle_failed", post_id: postId, platform_post_id: platformPostId, error },
  };
}

/** The system_logs row when deferred row ownership changed before settlement and the run returns 503. */
export function deferredSettlementOwnershipLostLog(
  userId: string,
  postId: string,
  platformPostId: string,
  details?: { platform?: string; phase?: string },
) {
  return {
    level: "warn",
    category: "post",
    source: "process-post",
    message: "Deferred platform_posts row ownership changed before settlement; returning 503 so the owning worker can finish",
    user_id: userId,
    metadata: {
      event: "deferred_settlement_ownership_lost",
      post_id: postId,
      platform_post_id: platformPostId,
      ...(details?.platform ? { platform: details.platform } : {}),
      ...(details?.phase ? { phase: details.phase } : {}),
    },
  };
}

/** The system_logs row for a settled deferred account whose post could not be read afterwards. */
export function unreadableOutcomeLog(userId: string, postId: string, platformPostId: string | null, error: string) {
  return {
    level: "error",
    category: "post",
    source: "process-post",
    message: "A deferred account was settled but the post could not be read afterwards; its completion notifications were NOT sent",
    user_id: userId,
    metadata: { post_id: postId, platform_post_id: platformPostId, error },
  };
}

interface LogWriter {
  from(table: "system_logs"): { insert(row: Record<string, unknown>): PromiseLike<{ error: { message: string } | null }> };
}

/**
 * Writes a system_logs row and says whether it landed: the client resolves with `{ error }`
 * rather than throwing, so a bare `await insert(...)` inside a try/catch would take a failed
 * write for a successful one. Returns the error text, or null.
 */
export async function writeLogRow(db: LogWriter, row: Record<string, unknown>): Promise<string | null> {
  try {
    const { error } = await db.from("system_logs").insert(row);
    return error?.message ?? null;
  } catch (caught) {
    return caught instanceof Error ? caught.message : String(caught);
  }
}
