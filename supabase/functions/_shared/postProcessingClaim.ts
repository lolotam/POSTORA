/**
 * The compare-and-set that moves a post into `processing`.
 *
 * WHY A CLAIM AND NOT A PLAIN UPDATE
 * ----------------------------------
 * process-scheduled-posts SELECTs the due rows, refreshes tokens, and only
 * then invokes process-post -- tens of seconds later under load. In that
 * window a partner (or the UI) can unschedule the post, or move it to next
 * week, and get a 200. process-post used to write `status = 'processing'`
 * with a bare `.eq("id")`, so the post published anyway: a customer-visible
 * effect after the customer was told it would not happen.
 *
 * The scheduler now passes the `scheduled_at` it selected, and this claim
 * succeeds only if the row STILL carries it. Any change -- to NULL, or to a
 * different instant -- makes the claim match zero rows, and process-post
 * declines without touching a provider.
 *
 * WHY THE CLAIM IS AN RPC AND NOT A POSTGREST UPDATE
 * ---------------------------------------------------
 * A PostgREST update compares the columns it filters on and writes the
 * columns it sets, in one statement. It cannot compare the schedule against
 * the instant the row will be published at, and it cannot read the row back
 * under a lock. The database can: `claim_post_processing` locks the post row,
 * checks the request and the schedule against the state of the row, moves it
 * to `processing` and answers with the row as it is AT THAT MOMENT.
 *
 * That answer is the snapshot. The publisher dispatches from the snapshot and
 * not from the read it did before the claim, so a change that committed
 * between the read and the claim is either inside the snapshot -- and was
 * admitted -- or came after the claim and is refused.
 *
 * The refusals of the strict claim are active when the public guard is on.
 * Before that the function applies exactly today's predicates, so this module
 * ships ahead of the switch.
 */

/** The statuses the scheduler selects; anything else is already taken. */
export const SCHEDULER_CLAIMABLE_STATUSES = ["pending", "scheduled"];

/**
 * The row as the claim saw it.
 *
 * Every field is what the database answered. Nothing here is derived by this
 * module: a field the database did not send stays empty.
 */
export interface PostProcessingClaimSnapshot {
  /** The owner of the post. */
  userId: string | null;
  /** The platforms the post names. */
  platforms: string[];
  /** The metadata of the post, or null when it is not a document. */
  metadata: Record<string, unknown> | null;
  /** The instant the post is scheduled for. */
  scheduledAt: string | null;
  /** The instant the publish request was accepted. */
  publishRequestedAt: string | null;
  /** The attempt identity of a queued retry. */
  retryRequestAt: string | null;
  /** The instant the claim moved the row to `processing`. */
  processingStartedAt: string | null;
  /** The instant the reservation of the row was made. */
  reservationAt: string | null;
  /**
   * The TikTok accounts the row may publish to.
   *
   * `null` means "not proven": the row reserved no TikTok account and no
   * retry added one. An empty array means the row has an allowlist that
   * admits nobody.
   */
  tiktokReservedAccountIds: string[] | null;
  /** Whether the TikTok allowlist is in force. */
  tiktokAllowlistEnforced: boolean;
}

export interface PostProcessingClaim {
  claimed: boolean;
  error: string | null;
  /**
   * Which expectation was malformed, when one was.
   *
   * A malformed expectation is the caller's mistake, not a fault of the
   * service, so it is answered with the 400 the caller can act on and not
   * with the 500 of an unavailable database.
   */
  invalidExpectation: "publish_requested_at" | "scheduled_at" | null;
  /**
   * Why the claim was refused, in the vocabulary of the database.
   *
   * The database writes the refusal row itself, in the same transaction as
   * the refusal, so this reason is the diagnostic of a row that is already on
   * the record.
   */
  reason: string | null;
  /** Returned by the atomic transition; the image checkpoint uses it as the attempt fence. */
  processingStartedAt: string | null;
  /** The row as the claim saw it. Empty when the claim was refused. */
  snapshot: PostProcessingClaimSnapshot | null;
}

/**
 * The message a caller receives when the claim could not be made.
 *
 * The text of the database names tables, columns and types, so it never
 * reaches a response body. The detail stays in the server-side log, where
 * an operator reads it.
 */
export const CLAIM_UNAVAILABLE_MESSAGE = "The post could not be claimed for processing.";

/**
 * The message a caller receives when the expectation it sent is not an
 * instant the database can compare with.
 */
export const CLAIM_INVALID_EXPECTATION_MESSAGE =
  "The publish request timestamp is not a valid instant.";

/**
 * The message a caller receives when the schedule it sent is not an instant
 * the database can compare with.
 */
export const CLAIM_INVALID_SCHEDULE_MESSAGE =
  "The scheduled timestamp is not a valid instant.";

function parseInstantMicros(value: string): readonly [number, number] | null {
  const match = value.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?)(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/);
  if (!match) return null;
  const wholeSecondMs = Date.parse(`${match[1]}${match[3]}`);
  if (Number.isNaN(wholeSecondMs)) return null;
  const micros = Number((match[2] ?? "").padEnd(6, "0"));
  return [Math.trunc(wholeSecondMs / 1000), micros] as const;
}

/**
 * Whether a value is an instant the database can compare with.
 *
 * The expectation reaches the database as a `timestamptz`, so a value that is
 * not an instant is a cast error the database answers with the text of the
 * type it refused. The check happens before the call, so a malformed
 * expectation is refused as what it is: a malformed request.
 */
export function isValidExpectationInstant(value: string): boolean {
  return parseInstantMicros(value) !== null;
}

function sameExpectationInstant(actual: string | null | undefined, expected: string): boolean {
  if (typeof actual !== "string" || actual.length === 0) return false;
  const parsedActual = parseInstantMicros(actual);
  const parsedExpected = parseInstantMicros(expected);
  return parsedActual !== null &&
    parsedExpected !== null &&
    parsedActual[0] === parsedExpected[0] &&
    parsedActual[1] === parsedExpected[1];
}

/**
 * Whether the claimed or read row still matches the expectation the caller passed.
 *
 * When `public_guard` is off, `claim_post_processing` keeps today's non-strict
 * fallthrough for open rows. Checking the expectation on both sides preserves
 * the caller's compare-and-set contract in every rollout mode so a moved or
 * unscheduled post cannot publish on a stale selection or request.
 */
export function snapshotMatchesExpectation(
  row: { scheduledAt: string | null; publishRequestedAt: string | null },
  expectedScheduledAt?: string | null,
  expectedPublishRequestedAt?: string,
): { ok: true } | { ok: false; reason: "request_mismatch" | "schedule_mismatch" } {
  if (typeof expectedPublishRequestedAt === "string") {
    return sameExpectationInstant(row.publishRequestedAt, expectedPublishRequestedAt)
      ? { ok: true }
      : { ok: false, reason: "request_mismatch" };
  }
  if (expectedScheduledAt === null) {
    return row.scheduledAt === null
      ? { ok: true }
      : { ok: false, reason: "schedule_mismatch" };
  }
  if (typeof expectedScheduledAt === "string") {
    return sameExpectationInstant(row.scheduledAt, expectedScheduledAt)
      ? { ok: true }
      : { ok: false, reason: "schedule_mismatch" };
  }
  return { ok: true };
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.length > 0 && !out.includes(entry)) out.push(entry);
  }
  return out;
}

/**
 * The allowlist of the row, read out of the answer.
 *
 * The database answers with `null` for a row with no allowlist and with an
 * empty array for a row whose allowlist admits nobody. The two are different
 * answers and they stay different here.
 */
function readAllowlist(value: unknown): string[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) return null;
  return stringArray(value);
}

/**
 * The snapshot, read out of the answer of the claim.
 *
 * A field the answer did not carry stays empty. A metadata document that is
 * not an object stays `null`, and the publisher refuses to dispatch from it.
 */
export function readClaimSnapshot(result: unknown): PostProcessingClaimSnapshot | null {
  const payload = record(result);
  if (!payload) return null;
  if (payload.status !== "claimed") return null;

  const metadata = record(payload.metadata);

  return {
    userId: stringOrNull(payload.user_id),
    platforms: stringArray(payload.platforms),
    // A metadata that is not an object is kept as null, never coerced: the
    // publisher has to be able to tell "no metadata" from "a document".
    metadata,
    scheduledAt: stringOrNull(payload.scheduled_at),
    publishRequestedAt: stringOrNull(payload.publish_requested_at),
    retryRequestAt: stringOrNull(payload.retry_request_at),
    processingStartedAt: stringOrNull(payload.processing_started_at),
    reservationAt: stringOrNull(payload.reservation_at),
    tiktokReservedAccountIds: readAllowlist(payload.tiktok_reserved_account_ids),
    tiktokAllowlistEnforced: payload.tiktok_allowlist_enforced === true,
  };
}

/**
 * The client this module needs.
 *
 * It is narrowed to the call the claim makes, so the claim can be handed a
 * plain stub in a test and the real client in production.
 */
interface PostRestoreQuery {
  eq(column: string, value: unknown): PostRestoreQuery;
  select(columns: string): PromiseLike<{ error: { message: string } | null }>;
}

interface PostRestoreTable {
  update(values: { status: string }): PostRestoreQuery;
}

interface ClaimRpc {
  rpc(
    name: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: { message: string } | null }>;
  // Optional post-table handle for fenced restore if a guard-off claim raced an edit.
  from?: (table: string) => PostRestoreTable;
}

/**
 * Claims a post for publishing.
 *
 * The expectations are the ones the caller selected the row with:
 *
 *   * `expectedPublishRequestedAt` -- the caller holds an accepted publish
 *     request. It is the strongest expectation: the row must still carry it.
 *   * `expectedScheduledAt` as a string -- the caller selected the row as due
 *     at that instant. The row must still carry that instant.
 *   * `expectedScheduledAt` as null -- the caller expects a row without a
 *     schedule, which is the TikTok review dispatch.
 *   * neither -- the caller holds no expectation. The claim still checks the
 *     status of the row, because a row that has already settled is gone from
 *     the set of claimable rows.
 */
export async function claimPostForProcessing(
  supabase: ClaimRpc,
  postId: string,
  expectedScheduledAt?: string | null,
  expectedPublishRequestedAt?: string,
  options?: { previousStatus?: string | null; previousScheduledAt?: string | null },
): Promise<PostProcessingClaim> {
  // A malformed expectation is refused before the database is asked. The
  // expectation reaches the database as a `timestamptz`, so a value that is
  // not an instant would come back as a cast error carrying the text of the
  // type the database refused.
  if (expectedPublishRequestedAt !== undefined && !isValidExpectationInstant(expectedPublishRequestedAt)) {
    return {
      claimed: false,
      error: CLAIM_INVALID_EXPECTATION_MESSAGE,
      invalidExpectation: "publish_requested_at",
      reason: null,
      processingStartedAt: null,
      snapshot: null,
    };
  }
  // The scheduled instant is the same cast, so it is checked the same way. A
  // null schedule is not a malformed one: it is the expectation of a row that
  // has no schedule.
  if (typeof expectedScheduledAt === "string" && !isValidExpectationInstant(expectedScheduledAt)) {
    return {
      claimed: false,
      error: CLAIM_INVALID_SCHEDULE_MESSAGE,
      invalidExpectation: "scheduled_at",
      reason: null,
      processingStartedAt: null,
      snapshot: null,
    };
  }
  const { data, error } = await supabase.rpc("claim_post_processing", {
    p_post_id: postId,
    p_expected_scheduled_at: expectedScheduledAt ?? null,
    // The explicit null of the expectation is the difference between "the row
    // has no schedule" and "the caller holds no expectation". The database
    // needs to tell them apart.
    p_expect_unscheduled: expectedScheduledAt === null,
    p_expected_publish_requested_at: expectedPublishRequestedAt ?? null,
  });

  if (error) {
    // The detail of the failure belongs to the operator, not to the caller:
    // it is written to the server-side log and the caller is told a fixed
    // sentence.
    console.error("[post-processing-claim] the processing claim failed:", error.message ?? String(error));
    return {
      claimed: false,
      error: CLAIM_UNAVAILABLE_MESSAGE,
      invalidExpectation: null,
      reason: null,
      processingStartedAt: null,
      snapshot: null,
    };
  }

  const snapshot = readClaimSnapshot(data);
  if (!snapshot) {
    const payload = record(data);
    return {
      claimed: false,
      error: null,
      invalidExpectation: null,
      reason: typeof payload?.reason === "string" ? payload.reason : "refused",
      processingStartedAt: null,
      snapshot: null,
    };
  }

  // While `public_guard` is false, SQL can fall through on an open row after
  // a concurrent unschedule/reschedule. Enforce expectations against the locked
  // snapshot too, and fence-restore the post before refusing so it never stays
  // stranded in `processing`.
  const expectationCheck = snapshotMatchesExpectation(
    snapshot,
    expectedScheduledAt,
    expectedPublishRequestedAt,
  );
  if (!expectationCheck.ok) {
    if (typeof supabase.from === "function" && snapshot.processingStartedAt) {
      const restoreStatus = snapshot.scheduledAt === null
        ? "pending"
        : options?.previousStatus === "pending" &&
            options?.previousScheduledAt !== null &&
            options?.previousScheduledAt !== undefined
        ? "pending"
        : "scheduled";
      const { error: restoreError } = await supabase
        .from("posts")
        .update({ status: restoreStatus })
        .eq("id", postId)
        .eq("status", "processing")
        .eq("processing_started_at", snapshot.processingStartedAt)
        .select("id");
      if (restoreError) {
        console.error(
          "[post-processing-claim] could not restore mismatched claim:",
          restoreError.message ?? String(restoreError),
        );
        return {
          claimed: false,
          error: CLAIM_UNAVAILABLE_MESSAGE,
          invalidExpectation: null,
          reason: null,
          processingStartedAt: null,
          snapshot: null,
        };
      }
    }
    return {
      claimed: false,
      error: null,
      invalidExpectation: null,
      reason: expectationCheck.reason,
      processingStartedAt: null,
      snapshot: null,
    };
  }

  return {
    claimed: true,
    error: null,
    invalidExpectation: null,
    reason: null,
    processingStartedAt: snapshot.processingStartedAt,
    snapshot,
  };
}

/**
 * The processing claim of an agent action.
 *
 * WHY THIS IS NOT THE CLAIM ABOVE. The agent route (n8n / MCP) takes a lease
 * on the post it works on and publishes synchronously. The lease says who is
 * working on the post; it never moves the post to `processing`, and the
 * route decides which destinations to publish to from an application-side
 * snapshot of the results.
 *
 * That snapshot goes stale. Between the read and the worker that publishes, a
 * durable writer can mark a destination as one that may already hold the
 * publication. The snapshot cannot see it, so the publish goes out anyway and
 * the customer gets it twice.
 *
 * So the decision is the database's: this claim moves the post to
 * `processing` only while the lease is live AND every destination the caller
 * named is still safe to publish to, read under the lock of the post. A
 * refusal changes nothing, and it happens before any provider is touched.
 */
export interface ActionProcessingClaimRequest {
  postId: string;
  userId: string;
  actionClaimId: string;
  accountIds: string[];
}

export interface ActionProcessingClaim {
  claimed: boolean;
  error: string | null;
  /** Why the claim was refused, in the vocabulary of the database. */
  reason: string | null;
  /** The destinations that refused, and why each of them refused. */
  blocked: Array<{ account_id: string; reason: string }>;
  processingStartedAt: string | null;
  /** The row as the claim saw it. Empty when the claim was refused. */
  snapshot: PostProcessingClaimSnapshot | null;
  /**
   * The refusal of the admission of a retry destination.
   *
   * It is set when the retry would have added a TikTok account whose day is
   * full. The refusal is a quota refusal and it carries the quota object, so
   * the caller can answer with the reason the customer can act on.
   */
  quotaRefusal: { reason: string; quota: unknown } | null;
  /**
   * The refusal of a retry admission whose quota row was locked.
   *
   * It is set only when the database raised the structured lock exception
   * (SQLSTATE PT409 with the POST_QUOTA_LOCK_UNAVAILABLE token), which
   * aborts the admission's own transaction: nothing of this attempt
   * committed, so a new submission is safe. The answer names the conflict
   * and says it is retryable; every other fault stays a generic
   * unavailability and keeps this field null.
   */
  lockRefusal: PostQuotaLockRefusal | null;
}

/**
 * The typed answer to a post quota lock refusal (#760).
 *
 * A lock refusal is a temporary conflict between two admissions, not a fault
 * and not a full quota. The body carries the stable code and the explicit
 * retryable flag, because a 409 alone does not tell a caller whether the
 * refusal was final: only this pair invites a new submission.
 */
export type PostQuotaLockRefusal = {
  error: string;
  code: string;
  retryable: true;
};

/** The token the quota admission raises when its row could not be locked. */
const POST_QUOTA_LOCK_UNAVAILABLE = "POST_QUOTA_LOCK_UNAVAILABLE";

/** The fixed body of the conflict, the same at both retry entry points. */
const POST_QUOTA_LOCK_CONFLICT: PostQuotaLockRefusal = Object.freeze({
  error: "This retry was not accepted. Please try again shortly.",
  code: POST_QUOTA_LOCK_UNAVAILABLE,
  retryable: true,
});

/**
 * Reads the structured lock exception out of an admission error.
 *
 * It matches only the exact pair the database raises: SQLSTATE `PT409` and a
 * message that is the token alone or the token followed by its detail. A
 * lookalike prefix, another SQLSTATE, a missing code, or the token anywhere
 * else (details, free text) is NOT this proof and returns null — a wrong
 * match would tell a caller an unknown outcome had rolled back.
 */
export function readPostQuotaLockRefusal(error: unknown): PostQuotaLockRefusal | null {
  const row = record(error);
  if (!row) return null;
  if (row.code !== "PT409") return null;
  const message = row.message;
  if (typeof message !== "string") return null;
  if (message !== POST_QUOTA_LOCK_UNAVAILABLE &&
      !message.startsWith(`${POST_QUOTA_LOCK_UNAVAILABLE}:`)) {
    return null;
  }
  // Each caller gets its own copy, so a mutation of one answer can never
  // change what a later request is told.
  return { ...POST_QUOTA_LOCK_CONFLICT };
}

/**
 * The reasons the database refuses with, in words the caller can read.
 *
 * The reasons name what happened, never whose: a customer identifier has no
 * place in a message that is written to a log and read by an operator.
 */
const ACTION_CLAIM_REFUSAL_REASON: Record<string, string> = {
  claim_not_live: "the action that asked for this publish no longer holds the post",
  not_terminal: "the post is not finished, so it cannot be published again",
  no_targets: "the accounts this retry named are not the owner's",
  targets_not_admissible: "a destination of this post is not safe to publish to again",
  tiktok_daily_cap: "the TikTok daily limit of one of the accounts is full for that day",
};

const ACTION_CLAIM_BLOCKED_REASON: Record<string, string> = {
  publish_outcome_protected: "the outcome of the last attempt there is unknown or was cancelled",
  threads_deferred_uncertain: "a deferred Threads image of this post may already be on the profile",
  youtube_upload_in_flight: "a YouTube upload of this post may already have created a video",
  publish_in_flight: "a publish of this post is still going out",
  already_published: "that account already published this post",
};

function readBlockedDestinations(value: unknown): Array<{ account_id: string; reason: string }> {
  if (!Array.isArray(value)) return [];
  const blocked: Array<{ account_id: string; reason: string }> = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const row = entry as { account_id?: unknown; reason?: unknown };
    if (typeof row.account_id !== "string" || typeof row.reason !== "string") continue;
    blocked.push({ account_id: row.account_id, reason: row.reason });
  }
  return blocked;
}

/**
 * The one call the agent claim makes.
 */
interface ActionProcessingClaimRpc {
  rpc(
    name: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: { message: string; code?: string } | null }>;
}

/**
 * The claim that an agent action makes before it publishes.
 *
 * The lease the route holds is the identity of the run: the database checks
 * that the lease is the exact claim on the post and that it has not run out,
 * so a run that lost its lease, or a run that never had one, publishes
 * nothing.
 */
export async function claimPostForActionProcessing(
  supabase: ActionProcessingClaimRpc,
  request: ActionProcessingClaimRequest,
): Promise<ActionProcessingClaim> {
  let data: unknown;
  let error: { message: string; code?: string } | null;
  try {
    ({ data, error } = await supabase.rpc("claim_post_action_processing", {
      p_post_id: request.postId,
      p_user_id: request.userId,
      p_action_claim_id: request.actionClaimId,
      p_target_account_ids: request.accountIds,
    }));
  } catch {
    // A rejected transport promise says the answer was lost, never what the
    // answer was: it is not read as a lock refusal here, and it is converted
    // to the generic unavailability so the handler logs it instead of the
    // fault escaping to the route's outer catch.
    // The transport error may carry arbitrary upstream text, so the log
    // carries only a fixed diagnostic.
    console.error("[post-processing-claim] the action claim did not answer");
    return {
      claimed: false,
      error: CLAIM_UNAVAILABLE_MESSAGE,
      reason: null,
      blocked: [],
      processingStartedAt: null,
      snapshot: null,
      quotaRefusal: null,
      lockRefusal: null,
    };
  }
  if (error) {
    // The structured lock exception is the one error that IS an answer: the
    // admission's transaction aborted whole, so the conflict is typed and the
    // handler logs it. The detail of every other failure belongs to the
    // operator, not to the caller: it is written to the server-side log and
    // the caller is told a fixed sentence.
    const lockRefusal = readPostQuotaLockRefusal(error);
    if (lockRefusal) {
      return {
        claimed: false,
        error: null,
        reason: null,
        blocked: [],
        processingStartedAt: null,
        snapshot: null,
        quotaRefusal: null,
        lockRefusal,
      };
    }
    console.error("[post-processing-claim] the action claim failed:", error.message ?? String(error));
    return {
      claimed: false,
      error: CLAIM_UNAVAILABLE_MESSAGE,
      reason: null,
      blocked: [],
      processingStartedAt: null,
      snapshot: null,
      quotaRefusal: null,
      lockRefusal: null,
    };
  }
  const result = (data ?? {}) as {
    status?: unknown;
    reason?: unknown;
    blocked?: unknown;
    processing_started_at?: unknown;
    quota?: unknown;
  };
  if (result.status !== "claimed") {
    const reason = typeof result.reason === "string" ? result.reason : "refused";
    return {
      claimed: false,
      error: null,
      reason,
      blocked: readBlockedDestinations(result.blocked),
      processingStartedAt: null,
      snapshot: null,
      // The admission of a retry destination refuses with a quota object, so
      // the caller can answer with the limit the customer has reached.
      quotaRefusal: reason === "tiktok_daily_cap"
        ? { reason, quota: result.quota ?? null }
        : null,
      lockRefusal: null,
    };
  }
  return {
    claimed: true,
    error: null,
    reason: null,
    blocked: [],
    // The instant is the one the database stored, read back as it was written:
    // rounding it to milliseconds would make it a different instant than the
    // row carries, and the fences that compare the two would not match.
    processingStartedAt: typeof result.processing_started_at === "string"
      ? result.processing_started_at
      : null,
    snapshot: readClaimSnapshot(data),
    quotaRefusal: null,
    lockRefusal: null,
  };
}

/** The sentence a refusal is reported with. */
export function actionProcessingRefusalMessage(claim: ActionProcessingClaim): string {
  const blocked = claim.blocked
    .map((entry) => ACTION_CLAIM_BLOCKED_REASON[entry.reason] ?? entry.reason)
    .join("; ");
  if (blocked) {
    return `The post was not published: ${blocked}.`;
  }
  const reason = claim.reason ? ACTION_CLAIM_REFUSAL_REASON[claim.reason] ?? claim.reason : "the claim was refused";
  return `The post was not published: ${reason}.`;
}
