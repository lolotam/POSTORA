import { FunctionsHttpError } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import {
  parsePostQuotaResponse,
  POST_QUOTA_DAILY_EXCEEDED,
  POST_RETRY_PENDING,
  POST_SCHEDULE_IN_PAST,
  POST_TRANSITION_NOT_ALLOWED,
  type PostQuota,
  type PostQuotaError,
} from "@/features/post-quota/domain/postQuota";

interface PublishRequest {
  postId: string;
  mode: "publish_now" | "retry" | "retry_story";
  accountIds?: string[];
  resultId?: string;
  replacementMediaIds?: string[];
}

type RefusalReason =
  | "not_found"
  | "not_publishable"
  | "not_retryable"
  | "no_targets"
  | "invalid_media"
  | "quota_exceeded"
  | "schedule_in_past"
  | "POST_RETRY_PENDING"
  | "SCHEDULED_AT_IN_PAST"
  | "POST_TRANSITION_NOT_ALLOWED"
  | "POST_QUOTA_LOCK_UNAVAILABLE";

export type PublishAcceptance =
  | { accepted: true; alreadyRunning: boolean }
  | {
    accepted: false;
    reason: RefusalReason | "error";
    /**
     * The quota of the refusal, when the server sent one.
     *
     * A refusal of the quota carries the quota of the day that is full, so
     * the caller can show the customer the limit they reached instead of a
     * sentence about "could not confirm the publish request".
     */
    quota?: PostQuota | null;
    /**
     * The refusal, read as the code of the contract.
     *
     * A deterministic refusal carries the code that names it, so the caller
     * can tell a daily limit from a monthly one and from the TikTok cap of
     * one account without guessing. It is absent on a fault whose outcome is
     * genuinely unknown.
     */
    refusal?: PostQuotaError;
    /**
     * Set only on the confirmed post quota lock conflict (#760): a retry
     * whose quota row could not be locked, so nothing was admitted and the
     * same retry may be submitted again later. It carries no quota object
     * and never relays raw upstream diagnostics.
     */
    retryable?: true;
  };

function isRecord(payload: unknown): payload is Record<string, unknown> {
  return typeof payload === "object" && payload !== null;
}

function isRefusal(reason: unknown): reason is RefusalReason {
  return reason === "not_found" || reason === "not_publishable" ||
    reason === "not_retryable" || reason === "no_targets" ||
    reason === "invalid_media" || reason === "quota_exceeded" ||
    reason === "schedule_in_past" || reason === "POST_RETRY_PENDING" ||
    reason === "SCHEDULED_AT_IN_PAST" || reason === "POST_TRANSITION_NOT_ALLOWED";
}

/**
 * The refusal of a reason that names no code of the contract.
 *
 * The server sends the code beside the reason, so this is the shape of a
 * refusal that predates it or of one that names a state of the post rather
 * than a limit. The reasons that name a LIMIT get a refusal the customer can
 * read; the others keep the handling of a fault the browser does not know.
 */
function fallbackRefusal(reason: RefusalReason): PostQuotaError | null {
  if (reason === "quota_exceeded") {
    return { code: POST_QUOTA_DAILY_EXCEEDED, message: null, quota: null };
  }
  if (reason === "POST_RETRY_PENDING") {
    return { code: POST_RETRY_PENDING, message: null, quota: null };
  }
  if (reason === "SCHEDULED_AT_IN_PAST" || reason === "schedule_in_past") {
    return { code: POST_SCHEDULE_IN_PAST, message: null, quota: null };
  }
  if (reason === "POST_TRANSITION_NOT_ALLOWED") {
    return { code: POST_TRANSITION_NOT_ALLOWED, message: null, quota: null };
  }
  return null;
}

export async function enqueuePostPublish({ postId, mode, accountIds, resultId, replacementMediaIds }: PublishRequest): Promise<PublishAcceptance> {
  try {
    const { data: acknowledgement, error } = await supabase.functions.invoke<unknown>("enqueue-post-publish", {
      body: {
        post_id: postId, mode,
        ...(accountIds ? { account_ids: accountIds } : {}),
        ...(resultId ? { result_id: resultId } : {}),
        ...(replacementMediaIds ? { replacement_media_ids: replacementMediaIds } : {}),
      },
    });
    if (error instanceof FunctionsHttpError) {
      const failure = error.context as Response;
      const refusal: unknown = await failure.json();
      // Only a confirmed pre-dispatch refusal is safe to retry.
      if (
        mode === "retry" && failure.status === 409 && isRecord(refusal) &&
        refusal.code === "POST_QUOTA_LOCK_UNAVAILABLE" && refusal.retryable === true
      ) {
        return { accepted: false, reason: "POST_QUOTA_LOCK_UNAVAILABLE", retryable: true };
      }
      if (isRecord(refusal) && isRefusal(refusal.error)) {
        // The typed refusal carries the code of the contract and the quota
        // beside it, when the server sent them. Both are kept, so the caller
        // can show the customer the limit they reached instead of a sentence
        // about "could not confirm the publish request".
        const parsed = parsePostQuotaResponse(refusal);
        const quota = parsed?.quota ?? null;
        // The server names the refusal beside the reason. A refusal that
        // carries no name is still a refusal the browser knows: the reason
        // says which one it is, so the customer reads a sentence they can act
        // on instead of "could not confirm the publish request".
        const typed = parsed ?? fallbackRefusal(refusal.error);
        return {
          accepted: false,
          reason: refusal.error,
          ...(quota ? { quota } : {}),
          ...(typed ? { refusal: typed } : {}),
        };
      }
    }
    if (error || !isRecord(acknowledgement) || acknowledgement.accepted !== true ||
      acknowledgement.post_id !== postId || acknowledgement.status !== "processing") {
      // The outcome is genuinely unknown: the request may still be running.
      // The caller keeps its "could not confirm" wording for this case, and
      // only the typed refusals above carry a reason the customer can act on.
      return { accepted: false, reason: "error" };
    }
    return { accepted: true, alreadyRunning: acknowledgement.already === true };
  } catch {
    // A lost acknowledgement is not proof of rejection: the durable request may still run.
    return { accepted: false, reason: "error" };
  }
}
