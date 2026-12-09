import { FunctionsHttpError } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { parsePostQuotaResponse, type PostQuota } from "@/features/post-quota/domain/postQuota";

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
  | "SCHEDULED_AT_IN_PAST";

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
  };

function isRecord(payload: unknown): payload is Record<string, unknown> {
  return typeof payload === "object" && payload !== null;
}

function isRefusal(reason: unknown): reason is RefusalReason {
  return reason === "not_found" || reason === "not_publishable" ||
    reason === "not_retryable" || reason === "no_targets" ||
    reason === "invalid_media" || reason === "quota_exceeded" ||
    reason === "schedule_in_past" || reason === "POST_RETRY_PENDING" ||
    reason === "SCHEDULED_AT_IN_PAST";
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
      const refusal: unknown = await error.context.json();
      if (isRecord(refusal) && isRefusal(refusal.error)) {
        // The quota is carried only when the server sent one: a refusal that
        // is not about the quota has no quota to carry.
        const quota = parsePostQuotaResponse(refusal)?.quota ?? null;
        return {
          accepted: false,
          reason: refusal.error,
          ...(quota ? { quota } : {}),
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
