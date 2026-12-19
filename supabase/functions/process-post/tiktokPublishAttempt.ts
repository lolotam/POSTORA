/**
 * The producer side of the durable TikTok publish attempt.
 *
 * PR A (the settler) is deployed: the migrations of 2026-12-16 record, lease
 * and settle a durable TikTok publish attempt, and the recovery pass drains the
 * rows a dead worker leaves behind. This module is the producer: it decides
 * whether a dispatch may happen at all, records the attempt BEFORE the first
 * upload byte, and hands every outcome to the settler instead of inventing one.
 *
 * THE INVARIANT. A TikTok upload may only start after the database has
 * recorded the attempt. Every other path - a replay, a refusal, a superseded
 * claim, an unknown commit state - allows zero PUT calls and writes no second
 * row. A failed read is never treated as an empty one (AGENTS.md, rule 3): a
 * read that cannot be answered stops the destination before any provider call.
 *
 * WHY IT IS A MODULE. `index.ts` is legacy-critical and must shrink
 * (ARCHITECTURE.md §41). The decisions here are pure functions, the adapters
 * are thin, and nothing here reaches a provider: the status reader is a port,
 * so the suite runs without a network.
 *
 * WHAT THE SQL REFUSES, AND WHY IT REFUSES IT. `record_tiktok_publish_attempt`
 * compares, under the parent lock, the account, the platform, the frozen
 * identity, the content the worker read before `video/init`, the target scope
 * and the processing attempt. A refusal is not a failure of the publish: it is
 * a proof that this worker must not upload. The reasons are stable codes, and
 * this module never turns one of them into a generic failure.
 *
 * Spec: docs/superpowers/plans/2026-12-16-tiktok-false-failure-durable-publish-id.md
 */

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";
import { writeLogRow } from "./postSettlement.ts";
import { applyPendingWebhookEvents } from "../_shared/tiktokPublishOutcome.ts";

/**
 * One status read, in the shape `_shared/tiktokContentPostingApi.ts` answers.
 *
 * The reader is a port here so this module never imports a provider, but the
 * shape is the provider's own: an error envelope is `unavailable`, never
 * `failed`.
 */
export type PublishStatusRead =
  | { kind: "pending" }
  | { kind: "complete"; providerPostId: string | null }
  | { kind: "failed"; reason: string; providerPostId: string | null }
  | { kind: "unavailable"; code: "TOKEN_INVALID" | "PROVIDER_UNAVAILABLE" };

/**
 * What the admission answered, and what the worker may do about it.
 *
 * - `upload`: only a fresh registration authorizes a PUT.
 * - `adopt`: an OPEN attempt of this destination already exists. The upload
 *   must NOT start; the open row is handed over as this run's pending row.
 * - `already_published`: the destination already holds a published result. No
 *   upload, and no second row.
 * - `refuse`: the database refused this dispatch. Nothing is written and
 *   nothing is uploaded.
 * - `unknown`: the commit state of the registration could not be read. The
 *   worker writes nothing and uploads nothing.
 */
export type AttemptAdmission =
  | { kind: "upload"; platformPostId: string }
  | { kind: "adopt"; platformPostId: string }
  | { kind: "already_published"; platformPostId: string }
  | { kind: "refuse"; reason: string }
  | { kind: "unknown" };

/**
 * A refusal that must not produce a row of its own.
 *
 * `selfWroteRows` tells the fan-out loop that the handler owns the row of this
 * destination, so the catch writes no second row and no generic failure.
 */
export class TikTokAttemptRefused extends Error {
  readonly selfWroteRows = true;
  readonly reason: string;

  constructor(reason: string) {
    super(`TIKTOK_ATTEMPT_REFUSED:${reason}`);
    this.name = "TikTokAttemptRefused";
    this.reason = reason;
  }
}

/**
 * How a failed upload is classified.
 *
 * `proven_non_send` means the bytes never reached TikTok, so the row may be
 * settled as a plain, retryable failure. `ambiguous` means the server may have
 * stored the bytes and lost the answer, so the row stays pending and the
 * recovery pass decides.
 */
export type UploadFailure = {
  kind: "proven_non_send" | "ambiguous";
  /** A stable code. It never carries a provider body. */
  code: string;
};

type AttemptEvent =
  | "tiktok_status_budget_exhausted"
  | "tiktok_status_budget_unavailable"
  | "tiktok_status_token_invalid"
  | "tiktok_attempt_settlement_unavailable"
  | "tiktok_attempt_settlement_refused"
  | "tiktok_attempt_settlement_conflict"
  | "tiktok_attempt_row_read_failed"
  | "tiktok_attempt_replay_failed"
  | "tiktok_fanout_candidate_read_failed"
  | "tiktok_fanout_reclose_refused"
  | "tiktok_fanout_reclose_unconfirmed"
  | "tiktok_fanout_reclose_unavailable";

type ReportRefusal = (event: AttemptEvent) => Promise<void>;

/** Only stable event names and internal identifiers cross the logging boundary. */
export function createAttemptReporter(
  admin: SupabaseClient,
  scope: { userId: string; postId: string; socialAccountId: string; platformPostId: string },
): ReportRefusal {
  return async (event) => {
    const error = await writeLogRow(admin, {
      level: event === "tiktok_status_budget_exhausted" ? "warn" : "error",
      category: "post",
      source: "process-post",
      user_id: scope.userId,
      message: "TikTok publish attempt requires reconciliation",
      metadata: {
        event,
        post_id: scope.postId,
        social_account_id: scope.socialAccountId,
        platform_post_id: scope.platformPostId,
      },
    });
    if (error) console.error("tiktok_attempt_log_failed", { event });
  };
}

/**
 * Whether a failed upload proves that nothing was sent.
 *
 * A chunk BEFORE the last one failed, so the remaining bytes never left and
 * the video can never be complete: that is a proof, and the row may be
 * settled as a plain failure.
 *
 * The LAST chunk is different. Its bytes were sent, and the answer may have
 * been lost on the way back: a 4xx (a 416 says the range was not what the
 * server expected, not that it stored nothing), a 5xx, a transport error and a
 * timeout are all ambiguous. Only the provider itself may close such a row,
 * through the status endpoint or a signed webhook.
 */
export function classifyUploadFailure(input: {
  /** The zero-based index of the chunk that failed. */
  chunkIndex: number;
  /** How many chunks the upload had. */
  totalChunks: number;
  /** The HTTP status of the answer, when there was one. */
  status: number | null;
  /** The answer never arrived. */
  transportError: boolean;
}): UploadFailure {
  const isLastChunk = input.chunkIndex >= input.totalChunks - 1;
  if (!isLastChunk) {
    return { kind: "proven_non_send", code: "chunk_before_last_failed" };
  }
  if (input.transportError) {
    return { kind: "ambiguous", code: "final_chunk_no_answer" };
  }
  if (input.status !== null && input.status >= 400 && input.status < 500) {
    return { kind: "ambiguous", code: `final_chunk_rejected_${input.status}` };
  }
  return { kind: "ambiguous", code: "final_chunk_failed" };
}

/**
 * What the admission answer means for this dispatch.
 *
 * The answer is a JSON document the database wrote, so every field is read
 * defensively: a missing field is a refusal, never a permission.
 *
 * A REPLAY GRANTS NO DISPATCH AUTHORITY. A row that already carries this
 * publish id may have been created by a dispatch whose bytes were already
 * sent, and nothing here can tell that apart from a lost acknowledgement. So
 * a replay is ADOPTED for the recovery: the row is handed over and no upload
 * starts. Only a fresh `recorded` answer authorizes the upload.
 */
export function decideRegistration(answer: Record<string, unknown>): AttemptAdmission {
  const platformPostId = typeof answer.platform_post_id === "string" && answer.platform_post_id.length > 0
    ? answer.platform_post_id
    : null;
  const status = typeof answer.status === "string" && answer.status.length > 0 ? answer.status : null;

  if (answer.recorded === true) {
    // A recorded attempt without its row identity is a malformed answer: the
    // worker must not upload against a row it cannot name.
    if (!platformPostId) return { kind: "refuse", reason: "registration_malformed" };
    return { kind: "upload", platformPostId };
  }

  const reason = typeof answer.reason === "string" && answer.reason.length > 0
    ? answer.reason
    : "unrecorded";

  if (reason === "replay") {
    // The row of THIS publish id already exists. It is adopted, never
    // uploaded: the attempt may already have sent its bytes.
    if (platformPostId && status === "pending") {
      return { kind: "adopt", platformPostId };
    }
    if (platformPostId && status === "success") {
      return { kind: "already_published", platformPostId };
    }
    return { kind: "refuse", reason: `replay_${status ?? "unknown"}` };
  }
  if (reason === "attempt_open" && platformPostId) {
    return { kind: "adopt", platformPostId };
  }
  if (reason === "already_published" && platformPostId) {
    return { kind: "already_published", platformPostId };
  }
  return { kind: "refuse", reason };
}

/** One TikTok result row of a destination, as the pre-upload read finds it. */
export interface ExistingAttempt {
  registrationId?: string;
  id: string;
  status: string;
  /** The stored outcome marker, when the row carries one. */
  publishOutcome: string | null;
  /** The provider publish id the row carries, when it carries one. */
  publishId: string | null;
}

/** What the rows already on the destination mean for this dispatch. */
export type ExistingAttemptDecision =
  | { kind: "none" }
  /** An open row of an earlier run: it is adopted, and nothing is uploaded. */
  | { kind: "adopt"; platformPostId: string }
  /** A protected outcome: the destination must not be published to again. */
  | { kind: "protected"; platformPostId: string }
  /** More than one candidate: nothing is guessed. */
  | { kind: "ambiguous" };

/** The outcomes that protect a destination from a second upload. */
const PROTECTED_OUTCOMES = new Set(["uncertain", "cancelled"]);

/**
 * What the rows already on the destination mean.
 *
 * An open row is adopted: the worker makes no provider call and hands the row
 * over, so the run reports the destination as still pending and the recovery
 * keeps reconciling it. A protected outcome stops the destination. More than
 * one candidate is never guessed.
 */
export function decideExistingAttempt(rows: ExistingAttempt[]): ExistingAttemptDecision {
  const open = rows.filter((row) => row.status === "pending");
  const protectedRows = rows.filter(
    (row) => row.status !== "pending" && PROTECTED_OUTCOMES.has(row.publishOutcome ?? ""),
  );
  if (open.length > 1 || protectedRows.length > 1) return { kind: "ambiguous" };
  if (open.length === 1) return { kind: "adopt", platformPostId: open[0].id };
  if (protectedRows.length === 1) {
    return { kind: "protected", platformPostId: protectedRows[0].id };
  }
  return { kind: "none" };
}

/**
 * The TikTok result rows of one destination.
 *
 * A read that fails is an error and not an empty list: an unreadable row must
 * never look like a destination with no attempt (AGENTS.md, rule 3).
 */
export async function readExistingAttempts(
  admin: SupabaseClient,
  input: { postId: string; socialAccountId: string },
): Promise<ExistingAttempt[]> {
  const { data, error } = await admin
    .from("platform_posts")
    .select("id, status, response_data")
    .eq("post_id", input.postId)
    .eq("social_account_id", input.socialAccountId)
    .eq("platform", "tiktok");

  if (error) throw new Error("tiktok_attempt_read_failed");

  const rows = (data ?? []) as Array<{
    id?: unknown;
    status?: unknown;
    response_data?: unknown;
  }>;

  const attempts: ExistingAttempt[] = [];
  for (const row of rows) {
    if (typeof row.id !== "string" || row.id.length === 0) continue;
    const responseData = typeof row.response_data === "object" && row.response_data !== null &&
        !Array.isArray(row.response_data)
      ? (row.response_data as Record<string, unknown>)
      : null;
    const publishOutcome = typeof responseData?.publish_outcome === "string"
      ? responseData.publish_outcome
      : null;
    const publishId = typeof responseData?.tiktok_publish_id === "string"
      ? responseData.tiktok_publish_id
      : null;
    attempts.push({
      registrationId: typeof responseData?.tiktok_registration_id === "string"
        ? responseData.tiktok_registration_id
        : undefined,
      id: row.id,
      status: typeof row.status === "string" ? row.status : "pending",
      publishOutcome,
      publishId,
    });
  }
  return attempts;
}

/**
 * A replay grants no upload permission. Only the worker that generated the
 * registration ID can attest, here before its first PUT, that it sent no bytes.
 * An older worker's row or an unverified outcome stays with recovery.
 */
export async function resolveUnacknowledgedRegistration(
  admin: SupabaseClient,
  admission: Extract<AttemptAdmission, { kind: "unknown" | "adopt" }>,
  input: { userId: string; postId: string; socialAccountId: string; publishId: string; registrationId: string },
): Promise<{ kind: "unsent"; platformPostId: string } | { kind: "pending"; platformPostId?: string }> {
  let recorded: ExistingAttempt | undefined;
  let readFailed = false;
  try {
    const rows = await readExistingAttempts(admin, input);
    const matching = rows.filter((row) => row.publishId === input.publishId);
    if (matching.length === 1) recorded = matching[0];
  } catch {
    readFailed = true;
  }
  const rowId = admission.kind === "adopt" ? admission.platformPostId : recorded?.id;
  if (recorded && recorded.id === rowId && recorded.status === "pending" &&
      recorded.registrationId === input.registrationId) {
    return { kind: "unsent", platformPostId: recorded.id };
  }
  if (readFailed || admission.kind === "unknown") {
    const logError = await writeLogRow(admin, {
      level: "error", category: "post", source: "process-post", user_id: input.userId,
      message: "TikTok registration could not be confirmed. No upload was started.",
      metadata: {
        event: "tiktok_attempt_registration_state_unknown", post_id: input.postId,
        social_account_id: input.socialAccountId, read_failed: readFailed,
      },
    });
    if (logError) console.error("tiktok_registration_diagnostic_unavailable");
  }
  return { kind: "pending", platformPostId: rowId };
}

/** The arguments of the registration, as the SQL reads them. */
export interface AttemptRegistrationInput {
  postId: string;
  socialAccountId: string;
  /** The processing attempt of this claim. */
  processingStartedAt: string;
  /** The provider publish id of this init. */
  publishId: string;
  /** The canonical content the worker read BEFORE `video/init`. */
  content: Record<string, unknown>;
  /** The TikTok identity the attempt is admitted with. */
  accountPlatformUserId: string;
  /** The review submission, when the post is a review post. */
  reviewSubmissionId: string | null;
  /** The legacy keys of the result row, as today's pending insert writes them. */
  responseData: Record<string, unknown>;
}

type RpcAnswer = { data: unknown; error: { message: string } | null };

/**
 * The registration, with ONE transport retry.
 *
 * The call is idempotent on the publish id, so a lost acknowledgement is
 * answered by the row that already exists instead of a second row. A second
 * transport failure leaves the commit state unknown: the destination is then
 * INDETERMINATE, never a failure, and nothing is uploaded, because a row that
 * may exist must never be doubled and a publish that may have started must
 * never be started twice.
 */
export async function recordPublishAttempt(
  admin: SupabaseClient,
  input: AttemptRegistrationInput,
): Promise<AttemptAdmission> {
  const args: Record<string, unknown> = {
    p_post_id: input.postId,
    p_social_account_id: input.socialAccountId,
    p_expected_processing_started_at: input.processingStartedAt,
    p_publish_id: input.publishId,
    p_response_data: input.responseData,
    p_expected_content: input.content,
    p_expected_content_hash: null,
    p_expected_target_account_ids: null,
    p_expected_account_platform_user_id: input.accountPlatformUserId,
  };

  const rpc = input.reviewSubmissionId
    ? "record_tiktok_review_publish_attempt"
    : "record_tiktok_publish_attempt";
  const callArgs = input.reviewSubmissionId
    ? { p_submission_id: input.reviewSubmissionId, ...args }
    : args;

  const first = await callRegistration(admin, rpc, callArgs);
  if (!first.transportFailed) {
    return decideRegistration(first.answer);
  }

  const second = await callRegistration(admin, rpc, callArgs);
  if (second.transportFailed) return { kind: "unknown" };
  return decideRegistration(second.answer);
}

async function callRegistration(
  admin: SupabaseClient,
  rpc: string,
  args: Record<string, unknown>,
): Promise<{ answer: Record<string, unknown>; transportFailed: boolean }> {
  try {
    const result = await admin.rpc(rpc, args) as RpcAnswer;
    if (result.error) {
      if (isTransportFailure(result.error)) {
        // The call never reached the database: the commit state of this call
        // is unknown, exactly as if it had thrown.
        return { answer: {}, transportFailed: true };
      }
      // The database answered and refused. That is a refusal, not a lost
      // acknowledgement: a retry would ask the same question again. The
      // refusal is reported; its text never reaches a log.
      return { answer: { recorded: false, reason: "registration_failed" }, transportFailed: false };
    }
    const data = result.data;
    return {
      answer: typeof data === "object" && data !== null && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : { recorded: false, reason: "registration_malformed" },
      transportFailed: false,
    };
  } catch {
    // A transport failure: the commit state of this call is unknown.
    return { answer: {}, transportFailed: true };
  }
}

/**
 * Whether an error envelope is a transport failure.
 *
 * The Supabase client answers a call that never reached the database with an
 * error envelope instead of throwing: a `status` of zero, or a message that
 * names the fetch that failed. Such an envelope leaves the commit state of the
 * call unknown, exactly like a thrown error does, and it is retried once.
 *
 * A refusal that came FROM the database always carries a PostgREST error
 * code, so an envelope without one never reached it either.
 */
export function isTransportFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const envelope = error as { message?: unknown; code?: unknown; status?: unknown };
  if (typeof envelope.status === "number" && envelope.status === 0) return true;
  const message = typeof envelope.message === "string" ? envelope.message : "";
  if (/failed to fetch|networkerror|load failed|fetch failed|terminated|connection (refused|reset)|socket hang up/i.test(message)) {
    return true;
  }
  return typeof envelope.code !== "string" || envelope.code.length === 0;
}

/**
 * One slot of the shared per-token status budget.
 *
 * The worker, the review refresh and the recovery pass draw from the same
 * counter, so a worker that polls without a slot would spend the budget the
 * recovery needs. An exhausted budget stops the poll and leaves the row
 * pending; it is never a failure.
 */
export async function reserveStatusQuery(
  admin: SupabaseClient,
  socialAccountId: string,
): Promise<"reserved" | "exhausted" | "unavailable"> {
  try {
    const result = await admin.rpc("reserve_tiktok_status_query", {
      p_social_account_id: socialAccountId,
      p_limit: 30,
    }) as RpcAnswer;
    if (result.error || typeof result.data !== "boolean") return "unavailable";
    return result.data ? "reserved" : "exhausted";
  } catch {
    return "unavailable";
  }
}

/** What the attempt settlement answered. */
export interface SettlementAnswer {
  settled: boolean;
  /** The stored status of the row, terminal or not. */
  status: string | null;
  /** The row was already terminal and the stored winner was read back. */
  alreadyTerminal: boolean;
  /** The stored winner contradicts this evidence. */
  conflict: boolean;
  /** The stored public post id of the winner. */
  providerPostId: string | null;
  /** The stored public URL of the winner. */
  providerPostUrl: string | null;
  /** The stored message of the winner. */
  errorMessage: string | null;
  error: string | null;
}

/**
 * The terminal settlement of an attempt row.
 *
 * The SQL answers the stored winner of an already-terminal row instead of
 * overwriting it, so a row the webhook settled first is never settled twice
 * and a contradicting outcome never overwrites a published result.
 */
export async function settlePublishAttempt(
  admin: SupabaseClient,
  input: {
    platformPostId: string;
    publishId: string;
    socialAccountId: string;
    status: "success" | "failed";
    providerPostId: string | null;
    providerPostUrl: string | null;
    errorMessage: string | null;
  },
): Promise<SettlementAnswer> {
  let result: RpcAnswer;
  try {
    result = await admin.rpc("settle_tiktok_publish_attempt", {
      p_platform_post_id: input.platformPostId,
      p_publish_id: input.publishId,
      p_social_account_id: input.socialAccountId,
      p_status: input.status,
      p_provider_post_id: input.providerPostId,
      p_provider_post_url: input.providerPostUrl,
      p_error_message: input.errorMessage,
      p_response_data: null,
    }) as RpcAnswer;
  } catch {
    return {
      settled: false,
      status: null,
      alreadyTerminal: false,
      conflict: false,
      providerPostId: null,
      providerPostUrl: null,
      errorMessage: null,
      error: "settlement_unavailable",
    };
  }
  if (result.error) {
    return {
      settled: false,
      status: null,
      alreadyTerminal: false,
      conflict: false,
      providerPostId: null,
      providerPostUrl: null,
      errorMessage: null,
      error: "settlement_unavailable",
    };
  }

  const answer = (result.data ?? {}) as {
    settled?: unknown;
    reason?: unknown;
    status?: unknown;
    provider_post_id?: unknown;
    provider_post_url?: unknown;
    error_message?: unknown;
  };
  const status = typeof answer.status === "string" ? answer.status : null;
  const reason = typeof answer.reason === "string" ? answer.reason : null;
  const providerPostId = typeof answer.provider_post_id === "string" ? answer.provider_post_id : null;
  const providerPostUrl = typeof answer.provider_post_url === "string" ? answer.provider_post_url : null;
  const errorMessage = typeof answer.error_message === "string" ? answer.error_message : null;

  if (answer.settled === true) {
    return {
      settled: true,
      status,
      alreadyTerminal: false,
      conflict: false,
      providerPostId,
      providerPostUrl,
      errorMessage,
      error: null,
    };
  }
  if (reason === "already_terminal" || reason === "already terminal") {
    // The stored winner is read back, never re-derived.
    const conflict = input.status === "success" ? status === "failed" : status === "success";
    return {
      settled: false,
      status,
      alreadyTerminal: true,
      conflict,
      providerPostId,
      providerPostUrl,
      errorMessage,
      error: null,
    };
  }
  return {
    settled: false,
    status,
    alreadyTerminal: false,
    conflict: false,
    providerPostId: null,
    providerPostUrl: null,
    errorMessage: null,
    error: "settlement_refused",
  };
}

/** The terminal state of an attempt row, as the worker reads it back. */
export interface AttemptRowState {
  status: string;
  /** The provider's public post id, when the row carries one. */
  providerPostId: string | null;
  providerPostUrl: string | null;
  errorMessage: string | null;
}

/**
 * The attempt row, read back.
 *
 * A read that fails is an error and not an empty row: the worker may not
 * report a destination as pending because it could not read it (AGENTS.md,
 * rule 3).
 */
export async function readAttemptRow(
  admin: SupabaseClient,
  platformPostId: string,
): Promise<AttemptRowState | null> {
  const { data, error } = await admin
    .from("platform_posts")
    .select("status, platform_post_id, platform_post_url, error_message")
    .eq("id", platformPostId)
    .maybeSingle();

  if (error) throw new Error("tiktok_attempt_row_read_failed");
  if (!data || typeof data !== "object") return null;

  const row = data as {
    status?: unknown;
    platform_post_id?: unknown;
    platform_post_url?: unknown;
    error_message?: unknown;
  };
  return {
    status: typeof row.status === "string" ? row.status : "pending",
    providerPostId: typeof row.platform_post_id === "string" ? row.platform_post_id : null,
    providerPostUrl: typeof row.platform_post_url === "string" ? row.platform_post_url : null,
    errorMessage: typeof row.error_message === "string" ? row.error_message : null,
  };
}

/**
 * The fan-out is closed again after a restore put the parent back into
 * `processing`.
 *
 * A webhook that lands between the worker's last read and the restore settles
 * an attempt row, and the restore then rolls the parent back to `processing`.
 * Without this the parent waits for the sweep, and the notice it owes stays
 * unready.
 *
 * THE SCOPE IS THIS ATTEMPT'S. The scope of the run is used, and the frozen
 * scope of the notification candidate is used only when the candidate belongs
 * to THIS attempt: the metadata of another attempt is never borrowed.
 *
 * Returns the closed status, or null when there was nothing to close.
 */
export async function recloseFanoutAfterRestore(
  admin: SupabaseClient,
  input: {
    postId: string;
    processingStartedAt: string;
    content: Record<string, unknown>;
    /** The attempt rows of this run's TikTok destinations. */
    userId: string;
    attempts: Array<{ platformPostId: string; socialAccountId: string }>;
    /** The scope this run produced. */
    exactPlatformPostIds: string[];
    retainedPlatformPostIds: string[];
  },
): Promise<{ status: string; authorizedIds: string[] } | null> {
  for (const attempt of input.attempts) {
    const reportRefusal = createAttemptReporter(admin, {
      userId: input.userId, postId: input.postId, ...attempt,
    });
    let row: AttemptRowState | null;
    try {
      row = await readAttemptRow(admin, attempt.platformPostId);
    } catch {
      // The row could not be read: the fan-out stays as it is and the sweep
      // remains the backstop. The read failure is reported.
      await reportRefusal("tiktok_attempt_row_read_failed");
      continue;
    }
    if (row && (row.status === "success" || row.status === "failed")) {
      return await closeFanoutAgain(admin, input, reportRefusal);
    }
  }
  return null;
}

/**
 * The second closure of the fan-out, from the scope of this attempt.
 */
async function closeFanoutAgain(
  admin: SupabaseClient,
  input: {
    postId: string;
    processingStartedAt: string;
    content: Record<string, unknown>;
    exactPlatformPostIds: string[];
    retainedPlatformPostIds: string[];
  },
  reportRefusal: ReportRefusal,
): Promise<{ status: string; authorizedIds: string[] } | null> {
  let frozenExact = input.exactPlatformPostIds;
  let frozenRetained = input.retainedPlatformPostIds;
  try {
    const { data, error } = await admin
      .from("posts")
      .select("metadata")
      .eq("id", input.postId)
      .maybeSingle();
    if (error) {
      await reportRefusal("tiktok_fanout_candidate_read_failed");
    } else if (data && typeof data === "object") {
      const candidate = (data as { metadata?: unknown }).metadata;
      const metadata = typeof candidate === "object" && candidate !== null && !Array.isArray(candidate)
        ? (candidate as Record<string, unknown>)
        : null;
      const candidateDoc = typeof metadata?.legacy_notification_candidate === "object" &&
          metadata.legacy_notification_candidate !== null &&
          !Array.isArray(metadata.legacy_notification_candidate)
        ? (metadata.legacy_notification_candidate as Record<string, unknown>)
        : null;
      // The frozen scope belongs to the candidate, and the candidate belongs
      // to an attempt. Only the scope of THIS attempt may be used.
      const candidateAttempt = candidateDoc?.attempt_started_at;
      if (typeof candidateAttempt === "string" && sameInstant(candidateAttempt, input.processingStartedAt)) {
        const exact = uuidList(candidateDoc?.exact_platform_post_ids);
        const retained = uuidList(candidateDoc?.retained_platform_post_ids);
        if (exact.length > 0) frozenExact = exact;
        if (retained.length > 0) frozenRetained = retained;
      }
    }
  } catch {
    // The frozen scope could not be read: the run's own scope is used.
    await reportRefusal("tiktok_fanout_candidate_read_failed");
  }

  try {
    const { data, error } = await admin.rpc("close_post_fanout", {
      p_post_id: input.postId,
      p_expected_processing_started_at: input.processingStartedAt,
      p_expected_content: input.content,
      p_exact_platform_post_ids: frozenExact,
      p_retained_platform_post_ids: frozenRetained,
    }) as RpcAnswer;
    if (error) {
      await reportRefusal("tiktok_fanout_reclose_refused");
      return null;
    }
    const answer = (data ?? {}) as { closed?: unknown; status?: unknown; authorized_platform_post_ids?: unknown };
    if (answer.closed !== true || typeof answer.status !== "string") {
      await reportRefusal("tiktok_fanout_reclose_unconfirmed");
      return null;
    }
    return { status: answer.status, authorizedIds: uuidList(answer.authorized_platform_post_ids) };
  } catch {
    await reportRefusal("tiktok_fanout_reclose_unavailable");
    return null;
  }
}

function uuidList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

/**
 * Whether two attempt stamps name the same instant.
 *
 * The stamp is written by the database and read back as text, so the two
 * spellings of one instant may differ. A stamp of another attempt is never
 * the same instant.
 */
export function sameInstant(left: string, right: string): boolean {
  if (left === right) return true;
  const parsedLeft = Date.parse(left);
  const parsedRight = Date.parse(right);
  return Number.isFinite(parsedLeft) && Number.isFinite(parsedRight) && parsedLeft === parsedRight;
}

/**
 * What one attempt ended up as.
 *
 * The three answers are the only ones the settler knows: published, failed by
 * the provider, or still open.
 */
export type AttemptOutcome =
  | { kind: "published"; platformPostId: string; providerPostId: string | null; url: string | null }
  | { kind: "failed"; platformPostId: string; message: string }
  | { kind: "pending"; platformPostId: string };

/** The answer of one chunk write. The provider call stays with the caller. */
export interface ChunkUploadResult {
  ok: boolean;
  status: number | null;
  transportError: boolean;
}

/**
 * The chunk writes of one video, and their classification.
 *
 * A chunk before the last one proves that the bytes never reached TikTok, so
 * the video can never be complete and the row may be settled as a plain,
 * retryable failure. The last chunk may have been stored with its answer
 * lost, so its row stays pending and the recovery pass decides.
 */
export async function uploadTikTokChunks(input: {
  /** The provider call of one chunk. */
  uploadChunk: (chunk: {
    chunk: Uint8Array<ArrayBuffer>;
    startByte: number;
    endByte: number;
    totalBytes: number;
  }) => Promise<ChunkUploadResult>;
  bytes: Uint8Array;
  chunkSize: number;
  totalChunks: number;
}): Promise<
  | { kind: "uploaded" }
  | { kind: "proven_non_send"; code: string }
  | { kind: "ambiguous"; code: string }
> {
  let offset = 0;
  for (let index = 0; index < input.totalChunks; index++) {
    const isLastChunk = index === input.totalChunks - 1;
    const endExclusive = isLastChunk
      ? input.bytes.byteLength
      : Math.min(offset + input.chunkSize, input.bytes.byteLength);
    const chunk = input.bytes.slice(offset, endExclusive);

    let answer: ChunkUploadResult;
    try {
      answer = await input.uploadChunk({
        chunk,
        startByte: offset,
        endByte: endExclusive - 1,
        totalBytes: input.bytes.byteLength,
      });
    } catch {
      answer = { ok: false, status: null, transportError: true };
    }

    if (!answer.ok) {
      const classification = classifyUploadFailure({
        chunkIndex: index,
        totalChunks: input.totalChunks,
        status: answer.status,
        transportError: answer.transportError,
      });
      return classification.kind === "proven_non_send"
        ? { kind: "proven_non_send", code: classification.code }
        : { kind: "ambiguous", code: classification.code };
    }

    offset = endExclusive;
  }
  return { kind: "uploaded" };
}

/**
 * The terminal settlement of one attempt.
 *
 * The outcome that reaches the database is the one the evidence supports, and
 * the outcome that comes back is the one the ROW STORES: a row a webhook
 * settled first answers with its stored winner, so a race never reports the
 * losing outcome and never turns into a generic failure.
 */
export async function settleAttemptOutcome(input: {
  reportRefusal: ReportRefusal;
  admin: SupabaseClient;
  platformPostId: string;
  publishId: string;
  socialAccountId: string;
  status: "success" | "failed";
  providerPostId: string | null;
  providerPostUrl: string | null;
  errorMessage: string | null;
}): Promise<AttemptOutcome> {
  const settled = await settlePublishAttempt(input.admin, {
    platformPostId: input.platformPostId,
    publishId: input.publishId,
    socialAccountId: input.socialAccountId,
    status: input.status,
    providerPostId: input.providerPostId,
    providerPostUrl: input.providerPostUrl,
    errorMessage: input.errorMessage,
  });

  if (settled.error) {
    // The settlement could not be completed. The row stays OPEN: the recovery
    // pass settles it from authoritative evidence. A destination whose row is
    // open is never reported as a failure.
    await input.reportRefusal(settled.error === "settlement_unavailable"
      ? "tiktok_attempt_settlement_unavailable"
      : "tiktok_attempt_settlement_refused");
    return { kind: "pending", platformPostId: input.platformPostId };
  }

  // A RACE. The stored winner decides, never the outcome this worker wanted.
  if (settled.alreadyTerminal) {
    if (settled.conflict) await input.reportRefusal("tiktok_attempt_settlement_conflict");
    if (settled.status === "success") {
      return {
        kind: "published",
        platformPostId: input.platformPostId,
        providerPostId: settled.providerPostId ?? input.providerPostId,
        url: settled.providerPostUrl ?? input.providerPostUrl,
      };
    }
    if (settled.status === "failed") {
      return {
        kind: "failed",
        platformPostId: input.platformPostId,
        message: settled.errorMessage ?? input.errorMessage ?? "TikTok publish failed",
      };
    }
  }

  if (!settled.settled) {
    await input.reportRefusal("tiktok_attempt_settlement_refused");
    return { kind: "pending", platformPostId: input.platformPostId };
  }

  if (input.status === "success") {
    return {
      kind: "published",
      platformPostId: input.platformPostId,
      providerPostId: input.providerPostId,
      url: input.providerPostUrl,
    };
  }
  return {
    kind: "failed",
    platformPostId: input.platformPostId,
    message: input.errorMessage ?? "TikTok publish failed",
  };
}

/**
 * The outcome one status read asks for.
 *
 * Only `PUBLISH_COMPLETE` and `FAILED` are outcomes. Everything else leaves
 * the row open.
 */
export function outcomeOfRead(
  read: PublishStatusRead,
  handle: string,
): { status: "success" | "failed"; providerPostId: string | null; providerPostUrl: string | null; errorMessage: string | null } | null {
  if (read.kind === "complete") {
    const providerPostId = read.providerPostId;
    return {
      status: "success",
      providerPostId,
      providerPostUrl: providerPostId
        ? `https://www.tiktok.com/@${handle}/video/${providerPostId}`
        : null,
      errorMessage: null,
    };
  }
  if (read.kind === "failed") {
    return {
      status: "failed",
      providerPostId: read.providerPostId,
      providerPostUrl: null,
      errorMessage: read.reason === "picture_size_check_failed"
        ? `TikTok rejected this upload because the video dimensions/resolution aren't supported. ` +
          `Please upload a vertical 9:16 MP4 (recommended 720×1280 or higher) and try again.`
        : `TikTok publish failed: ${read.reason}`,
    };
  }
  return null;
}

/**
 * What the row stores once the saved evidence was replayed.
 *
 * A row that is still open has no stored outcome, so the type has none
 * either.
 */
export type StoredAttemptOutcome =
  | { kind: "published"; platformPostId: string; providerPostId: string | null; url: string | null }
  | { kind: "failed"; platformPostId: string; message: string };

/**
 * What the row stores, after the saved evidence was replayed.
 *
 * The replay answers a webhook that landed while the worker polled, and the
 * row is read again because the replay may have settled it. A read that fails
 * is not an empty answer: the destination stays pending.
 */
export async function readStoredAttemptOutcome(input: {
  reportRefusal: ReportRefusal;
  admin: SupabaseClient;
  platformPostId: string;
  publishId: string;
}): Promise<StoredAttemptOutcome | null> {
  try {
    await applyPendingWebhookEvents(input.admin, input.publishId);
  } catch {
    // The saved evidence could not be replayed. That is an observation, not an
    // outcome: the row is read again below.
    await input.reportRefusal("tiktok_attempt_replay_failed");
  }

  let row: AttemptRowState | null;
  try {
    row = await readAttemptRow(input.admin, input.platformPostId);
  } catch {
    row = null;
  }
  if (!row) {
    await input.reportRefusal("tiktok_attempt_row_read_failed");
    return null;
  }

  if (row.status === "success") {
    return {
      kind: "published",
      platformPostId: input.platformPostId,
      providerPostId: row.providerPostId,
      url: row.providerPostUrl,
    };
  }
  if (row.status === "failed") {
    return {
      kind: "failed",
      platformPostId: input.platformPostId,
      message: row.errorMessage ?? "TikTok publish failed",
    };
  }
  return null;
}

/**
 * The outcome of one attempt, from the poll to the stored row.
 *
 * The poll is bounded and budgeted, the settlement only accepts an
 * authoritative answer, and a destination that is still open is reported as
 * open: the saved evidence is replayed and the row read again first, so a
 * webhook that landed while the worker polled is never reported as pending.
 */
export async function publishAttemptOutcome(input: {
  admin: SupabaseClient;
  platformPostId: string;
  publishId: string;
  socialAccountId: string;
  /** The handle the public URL is built from. */
  handle: string;
  poll: StatusPollInput;
}): Promise<AttemptOutcome> {
  const read = await pollPublishStatus(input.poll);
  const wanted = outcomeOfRead(read, input.handle);
  if (!wanted) {
    // Nothing authoritative was answered. The saved evidence is replayed and
    // the row read again, so a webhook that landed while the worker polled is
    // never reported as pending.
    const stored = await readStoredAttemptOutcome({
      reportRefusal: input.poll.reportRefusal,
      admin: input.admin,
      platformPostId: input.platformPostId,
      publishId: input.publishId,
    });
    return stored ?? { kind: "pending", platformPostId: input.platformPostId };
  }

  return await settleAttemptOutcome({
    reportRefusal: input.poll.reportRefusal,
    admin: input.admin,
    platformPostId: input.platformPostId,
    publishId: input.publishId,
    socialAccountId: input.socialAccountId,
    status: wanted.status,
    providerPostId: wanted.providerPostId,
    providerPostUrl: wanted.providerPostUrl,
    errorMessage: wanted.errorMessage,
  });
}

/** The bounded poll of one attempt. */
export interface StatusPollInput {
  /** The one status reader. */
  fetchStatus: (token: string, publishId: string) => Promise<PublishStatusRead>;
  /** One slot of the shared budget. */
  reserveStatusQuery: (socialAccountId: string) => ReturnType<typeof reserveStatusQuery>;
  reportRefusal: ReportRefusal;
  token: string;
  socialAccountId: string;
  publishId: string;
  /** The most checks this poll may spend. */
  maxChecks: number;
  /** The pause between two checks. */
  delayMs: number;
  /** The deadline of this worker, when it has one. */
  deadlineMs?: number;
  /** The clock and the pause, injected so the suite needs no wall time. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/**
 * The inline status poll, bounded and budgeted.
 *
 * Every read is paid for out of the shared per-token budget first, so the
 * worker and the recovery pass can never spend more than the provider allows.
 * The deadline is checked again AFTER the reservation, so a slot is never
 * spent on a read that would start past it.
 *
 * An exhausted budget, an invalid token, a timeout and a malformed answer all
 * end the poll with the row PENDING: only `PUBLISH_COMPLETE` and `FAILED` are
 * outcomes, and a failed read is never one of them. A token that answers
 * invalid is not polled again (D6): the account row has to change first.
 */
export async function pollPublishStatus(input: StatusPollInput): Promise<PublishStatusRead> {
  let checks = 0;
  let last: PublishStatusRead = { kind: "pending" };

  while (checks < input.maxChecks) {
    if (input.deadlineMs !== undefined && input.now() >= input.deadlineMs) break;

    const slot = await input.reserveStatusQuery(input.socialAccountId);
    if (slot !== "reserved") {
      await input.reportRefusal(slot === "exhausted" ? "tiktok_status_budget_exhausted" : "tiktok_status_budget_unavailable");
      break;
    }
    if (input.deadlineMs !== undefined && input.now() >= input.deadlineMs) {
      // The slot is reserved, but the read would start past the deadline of
      // this worker: the row stays pending for the recovery pass.
      break;
    }
    checks++;

    last = await input.fetchStatus(input.token, input.publishId);
    if (last.kind === "complete" || last.kind === "failed") return last;
    if (last.kind === "unavailable" && last.code === "TOKEN_INVALID") {
      // The token is invalid. Polling it again would spend the budget of the
      // recovery pass on an answer that cannot change until the account row
      // changes, so the poll stops here.
      await input.reportRefusal("tiktok_status_token_invalid");
      break;
    }

    if (checks >= input.maxChecks) break;
    if (input.deadlineMs !== undefined) {
      const left = input.deadlineMs - input.now();
      if (left <= 0) break;
      await input.sleep(Math.min(input.delayMs, left));
    } else {
      await input.sleep(input.delayMs);
    }
  }

  return last;
}
