import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";
import { applyTikTokPublishOutcome, replayPendingWebhookEvents } from "../_shared/tiktokPublishOutcome.ts";
import { fetchPublishStatus, type PublishFetch } from "../_shared/tiktokContentPostingApi.ts";
import {
  type AdminClient,
  type Dependencies,
  type OwnedAccount,
  type Result,
  type Row,
  assertRead,
  findAccount,
  isRow,
  readFailed,
  readNullableString,
  readString,
  safeLog,
  success,
} from "./context.ts";
import { ReviewError } from "./errors.ts";
import { mapPublishStatus, type PlatformPostSnapshot, type PostSnapshot, type SubmissionSnapshot } from "./status.ts";

const STATUS_REFRESH_MS = 15_000;
const ORPHAN_STALE_MS = 3 * 60 * 1000;

type StoredSubmission = SubmissionSnapshot & {
  id: string;
  draftId: string;
  postId: string;
  socialAccountId: string;
  providerPublishId: string | null;
  lastStatusCheckAt: string | null;
};

/**
 * The runtime supplies the SDK client through the narrow review database port.
 * Only the shared outcome functions require its full SupabaseClient type.
 */
function asServiceRole(admin: AdminClient): SupabaseClient {
  return admin as unknown as SupabaseClient;
}

function mapPost(row: Row): PostSnapshot {
  const status = row.status;
  if (status !== null && status !== undefined && typeof status !== "string") {
    throw readFailed(new Error("Expected a post status."));
  }
  return {
    status: typeof status === "string" ? status : null,
    createdAt: readNullableString(row.created_at),
    postedAt: readNullableString(row.posted_at),
    scheduledAt: readNullableString(row.scheduled_at),
  };
}

type PlatformRow = PlatformPostSnapshot & { responseData: unknown };

function mapPlatform(row: Row): PlatformPostSnapshot {
  const status = row.status;
  if (status !== null && status !== undefined && typeof status !== "string") {
    throw readFailed(new Error("Expected a platform status."));
  }
  return {
    status: typeof status === "string" ? status : null,
    platformPostUrl: readNullableString(row.platform_post_url),
    errorMessage: readNullableString(row.error_message),
    createdAt: readNullableString(row.created_at),
    postedAt: readNullableString(row.posted_at),
  };
}

async function loadSubmission(admin: AdminClient, userId: string, submissionId: string): Promise<StoredSubmission> {
  const result = await admin.from("tiktok_review_submissions")
    .select(
      "id, draft_id, post_id, social_account_id, dispatch_state, provider_publish_id, last_status_check_at, updated_at",
    )
    .eq("id", submissionId)
    .eq("user_id", userId)
    .maybeSingle();
  await assertRead(result);
  if (!isRow(result.data)) {
    throw new ReviewError(404, "NOT_FOUND", "That submission could not be found.");
  }
  const row = result.data;
  const id = readString(row.id);
  const draftId = readString(row.draft_id);
  const postId = readString(row.post_id);
  const socialAccountId = readString(row.social_account_id);
  const dispatchState = readString(row.dispatch_state);
  const updatedAt = readString(row.updated_at);
  if (!id || !draftId || !postId || !socialAccountId || !dispatchState || !updatedAt) {
    throw readFailed(new Error("Submission row is incomplete."));
  }
  return {
    id,
    draftId,
    postId,
    socialAccountId,
    dispatchState,
    updatedAt,
    providerPublishId: readNullableString(row.provider_publish_id),
    lastStatusCheckAt: readNullableString(row.last_status_check_at),
  };
}

async function loadOwnedPost(admin: AdminClient, userId: string, postId: string): Promise<PostSnapshot> {
  const result = await admin.from("posts")
    .select("status, created_at, posted_at, scheduled_at")
    .eq("id", postId)
    .eq("user_id", userId)
    .maybeSingle();
  await assertRead(result);
  if (!isRow(result.data)) throw readFailed(new Error("Post row is missing."));
  return mapPost(result.data);
}

async function loadPlatformPost(admin: AdminClient, postId: string): Promise<PlatformRow | null> {
  const result = await admin.from("platform_posts")
    .select("status, platform_post_url, error_message, response_data, created_at, posted_at")
    .eq("post_id", postId)
    .eq("platform", "tiktok")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  await assertRead(result);
  if (!isRow(result.data)) return null;
  return { ...mapPlatform(result.data), responseData: result.data.response_data };
}

function publishIdOf(platform: PlatformRow | null, submission: StoredSubmission): string | null {
  if (platform && isRow(platform.responseData)) {
    const fromRow = platform.responseData.tiktok_publish_id;
    if (typeof fromRow === "string" && fromRow.length > 0) return fromRow;
  }
  if (submission.providerPublishId && submission.providerPublishId.length > 0) {
    return submission.providerPublishId;
  }
  return null;
}

/** Whether the row carries the durable attempt of migration 20261216120000. */
function carriesDurableAttempt(platform: PlatformRow | null): boolean {
  if (!platform || !isRow(platform.responseData)) return false;
  const attempt = platform.responseData.tiktok_attempt;
  return isRow(attempt);
}

/**
 * Whether the account has been re-bound to another TikTok identity since the
 * attempt was recorded. The token this reader holds answers for the CURRENT
 * identity, so polling it would read a publish id that belongs to the old one.
 */
function identityChanged(platform: PlatformRow | null, account: OwnedAccount): boolean {
  if (!platform || !isRow(platform.responseData)) return false;
  const attempt = platform.responseData.tiktok_attempt;
  if (!isRow(attempt)) return false;
  const frozen = attempt.account_platform_user_id;
  if (typeof frozen !== "string" || frozen.length === 0) return false;
  return frozen !== account.platformUserId;
}

/**
 * One slot of the shared per-token status budget (D6).
 *
 * `unavailable` is a failed read, never an exhausted budget: the caller must
 * not call the provider when it cannot prove it has a slot, and it must not
 * report a budget it could not read as exhausted either.
 */
async function reserveStatusQuery(
  admin: AdminClient,
  socialAccountId: string,
): Promise<"reserved" | "exhausted" | "unavailable"> {
  const result = await admin.rpc("reserve_tiktok_status_query", {
    p_social_account_id: socialAccountId,
    p_limit: 30,
  });
  if (result.error) return "unavailable";
  if (result.data === true) return "reserved";
  if (result.data === false) return "exhausted";
  return "unavailable";
}

function checkIsStale(lastStatusCheckAt: string | null, nowMs: number): boolean {
  if (lastStatusCheckAt === null) return true;
  const checkedMs = Date.parse(lastStatusCheckAt);
  if (!Number.isFinite(checkedMs)) return true;
  return nowMs - checkedMs > STATUS_REFRESH_MS;
}

async function claimStatusCheck(
  admin: AdminClient,
  userId: string,
  submission: StoredSubmission,
  nowIso: string,
): Promise<boolean> {
  let query = admin.from("tiktok_review_submissions")
    .update({ last_status_check_at: nowIso })
    .eq("id", submission.id)
    .eq("user_id", userId);
  query = submission.lastStatusCheckAt === null
    ? query.is("last_status_check_at", null)
    : query.eq("last_status_check_at", submission.lastStatusCheckAt);
  const result = await query.select("id");
  await assertRead(result);
  if (Array.isArray(result.data)) return result.data.length > 0;
  return isRow(result.data);
}

async function refreshStatus(
  deps: Dependencies,
  userId: string,
  submission: StoredSubmission,
  platform: PlatformRow | null,
): Promise<boolean> {
  const orphaned = !platform && submission.providerPublishId !== null &&
    ["publishing", "dispatched", "unknown", "needs_attention"].includes(submission.dispatchState) &&
    deps.now() - Date.parse(submission.updatedAt) > ORPHAN_STALE_MS;
  if (platform ? platform.status !== "pending" : !orphaned) return false;
  const publishId = publishIdOf(platform, submission);
  if (!publishId || !checkIsStale(submission.lastStatusCheckAt, deps.now())) return false;
  const claimed = await claimStatusCheck(
    deps.admin,
    userId,
    submission,
    new Date(deps.now()).toISOString(),
  );
  if (!claimed) return false;

  const logProvider = (code: string) =>
    safeLog(deps, {
      event: "tiktok_review_provider_failed",
      action: "status",
      code,
      user_id: userId,
      draft_id: null,
      submission_id: submission.id,
      level: "error",
    });

  /**
   * An outcome this reader cannot act on is never silent: an unmatched event,
   * an ambiguous match and a contradiction are all states an operator has to
   * see, and each is logged under its own stable code.
   */
  const logIgnoredOutcome = (stage: string, outcome: string) => {
    if (outcome === "applied" || outcome === "already_terminal" || outcome === "none") return;
    return safeLog(deps, {
      event: "tiktok_review_outcome_ignored",
      action: "status",
      code: `${stage}:${outcome}`.toUpperCase(),
      user_id: userId,
      draft_id: null,
      submission_id: submission.id,
      level: "error",
    });
  };

  if (platform) {
    try {
      const replay = await replayPendingWebhookEvents(asServiceRole(deps.admin), publishId);
      await logIgnoredOutcome("replay", replay.outcome);
    } catch {
      await logProvider("PROVIDER_UNAVAILABLE");
    }
  }

  const current = await loadPlatformPost(deps.admin, submission.postId);
  if (current ? current.status !== "pending" : !orphaned) return true;

  const account = await findAccount(deps.admin, userId, submission.socialAccountId);
  if (!account?.accessToken) {
    await logProvider(account ? "TOKEN_INVALID" : "ACCOUNT_NOT_FOUND");
    return true;
  }
  // A durable attempt froze the TikTok identity it was admitted with. When the
  // account has been re-bound to another identity since, this token answers for
  // a different account: polling it would read a publish id that is not its.
  if (identityChanged(current, account)) {
    await logProvider("IDENTITY_CHANGED");
    return true;
  }
  // D6: a durable attempt row shares the per-token status budget with the
  // publishing worker and the recovery pass, so the three cannot together
  // exceed what the provider allows. A failed read of the budget is not an
  // exhausted budget: the provider is not called and the reason is logged.
  if (carriesDurableAttempt(current)) {
    const budget = await reserveStatusQuery(deps.admin, submission.socialAccountId);
    if (budget === "unavailable") {
      await logProvider("BUDGET_UNAVAILABLE");
      return true;
    }
    if (budget === "exhausted") {
      await logProvider("BUDGET_EXHAUSTED");
      return true;
    }
  }
  const fetched = await fetchPublishStatus(deps.fetch, account.accessToken, publishId);
  if (fetched.kind === "unavailable") {
    await logProvider(fetched.code);
    return true;
  }
  if (fetched.kind === "pending") return true;
  if (!current) {
    const orphan = await settleOrphan(deps.admin, { submission, publishId, account, fetched });
    if (!orphan.settled) {
      // The guard refused. The reason it gave is the one an operator needs -
      // a destination that already has a row, a submission that was superseded
      // or re-pointed - so it is logged as it is, never as a single code.
      await safeLog(deps, {
        event: "tiktok_review_orphan_refused",
        action: "status",
        code: orphan.reason,
        user_id: userId,
        draft_id: null,
        submission_id: submission.id,
        level: "error",
      });
    }
    try {
      const replay = await replayPendingWebhookEvents(asServiceRole(deps.admin), publishId);
      await logIgnoredOutcome("replay", replay.outcome);
    } catch {
      await logProvider("WEBHOOK_REPLAY_FAILED");
    }
    return true;
  }
  try {
    const outcome = fetched.kind === "complete"
      ? { kind: "published" as const, providerPostId: fetched.providerPostId }
      : { kind: "failed" as const, reason: fetched.reason };
    const applied = await applyTikTokPublishOutcome(asServiceRole(deps.admin), {
      publishId,
      userOpenId: account.platformUserId,
      outcome,
    });
    await logIgnoredOutcome("outcome", applied);
  } catch {
    await logProvider("PROVIDER_UNAVAILABLE");
  }
  return true;
}

/**
 * Settles a submission that recorded a publish id but never wrote a platform row.
 *
 * The SQL of migration 20261216120000 takes the parent lock, checks the account
 * against the post's owner and refuses when a TikTok row for that destination
 * already exists, so an orphan can never create a second row and a race with an
 * attempt registration serialises on the same lock. Reopen behaviour is
 * unchanged: it still reads the settled row.
 */
async function settleOrphan(
  admin: AdminClient,
  input: {
    submission: StoredSubmission;
    publishId: string;
    account: OwnedAccount;
    fetched: Extract<PublishFetch, { kind: "complete" | "failed" }>;
  },
): Promise<{ settled: boolean; reason: string }> {
  const { submission, publishId, account, fetched } = input;
  const providerPostId = fetched.providerPostId;
  const handle = (account.platformUsername ?? "").replace(/^@/, "");
  const { data, error } = await admin.rpc("settle_tiktok_orphan_publish", {
    p_submission_id: submission.id,
    p_post_id: submission.postId,
    p_social_account_id: submission.socialAccountId,
    p_publish_id: publishId,
    p_status: fetched.kind === "complete" ? "success" : "failed",
    p_provider_post_id: providerPostId,
    p_provider_post_url: providerPostId ? `https://www.tiktok.com/@${handle}/video/${providerPostId}` : null,
    p_error_message: fetched.kind === "failed" ? `TikTok publish failed: ${fetched.reason}` : null,
  });
  if (error) throw readFailed(error);
  if (isRow(data) && data.settled === true) return { settled: true, reason: "SETTLED" };
  // The reason is read from the answer and narrowed to the codes the SQL can
  // return, so a log row can never carry anything else.
  const raw = isRow(data) && typeof data.reason === "string" ? data.reason : "";
  const reason = ORPHAN_REFUSAL_REASONS.has(raw) ? raw.toUpperCase() : "ORPHAN_REFUSED";
  return { settled: false, reason };
}

/** The stable reasons settle_tiktok_orphan_publish can refuse with. */
const ORPHAN_REFUSAL_REASONS = new Set([
  "target_exists",
  "submission_not_found",
  "submission_superseded",
  "submission_publish_id_mismatch",
]);

/**
 * Asked of the database rather than derived from the publish state: a failed attempt
 * with a publish id reopens only after TikTok's own FAILED event, and offering "Edit and
 * resubmit" on anything less sent the user into a refusal (#246).
 */
async function reopenAllowed(admin: AdminClient, userId: string, draftId: string): Promise<boolean> {
  const { data, error } = await admin.rpc("tiktok_review_reopen_allowed", {
    p_user_id: userId,
    p_draft_id: draftId,
  });
  if (error) throw readFailed(error);
  if (typeof data !== "boolean") throw readFailed(new Error("Reopen check returned no answer."));
  return data;
}

export async function readStatus(deps: Dependencies, userId: string, submissionId: string): Promise<Result> {
  const submission = await loadSubmission(deps.admin, userId, submissionId);
  const post = await loadOwnedPost(deps.admin, userId, submission.postId);
  const platform = await loadPlatformPost(deps.admin, submission.postId);
  const refreshed = await refreshStatus(deps, userId, submission, platform);
  const currentSubmission = refreshed ? await loadSubmission(deps.admin, userId, submissionId) : submission;
  const currentPost = refreshed ? await loadOwnedPost(deps.admin, userId, submission.postId) : post;
  const currentPlatform = refreshed ? await loadPlatformPost(deps.admin, submission.postId) : platform;
  const status = mapPublishStatus({
    platformPost: currentPlatform,
    post: currentPost,
    submission: {
      dispatchState: currentSubmission.dispatchState,
      updatedAt: currentSubmission.updatedAt,
      providerPublishId: currentSubmission.providerPublishId,
    },
    nowMs: deps.now(),
  });
  return success({ ...status, reopenable: await reopenAllowed(deps.admin, userId, currentSubmission.draftId) });
}
