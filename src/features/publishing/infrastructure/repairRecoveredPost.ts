import { supabase } from "@/integrations/supabase/client";
import type { Json } from "@/integrations/supabase/types";
import { canonicalIntentJson } from "@/features/publishing/domain/submissionFingerprint";

export interface RepairRecoveredPostRequest {
  postId: string;
  ownerId: string;
  caption: string | null;
  metadata: Json;
  /** Browser-supplied request stamp carried with the save; the trigger pins server time. */
  publishRequestedAt: string;
  submitId: string;
  submitFingerprint: string;
  expectedMediaFileIds: string[];
}

export interface RepairedPostRow {
  id: string;
  user_id: string;
  status: string | null;
  metadata: Record<string, unknown> | null;
  media_file_ids: string[] | null;
  publish_requested_at: string | null;
}

export type RepairRecoveredPostOutcome =
  | { state: "accepted"; post: RepairedPostRow }
  | { state: "conflict" }
  | { state: "write_failed" };

/**
 * Single-row same-post repair: copy and acceptance stamp are written in ONE
 * conditional UPDATE. The WHERE clause carries the original id, owner,
 * pending status and the unstamped request, so a second writer (or a
 * concurrent acceptance) matches zero rows and loses. Only the writer whose
 * row comes back verified with a non-null server stamp may enqueue.
 */
export async function repairRecoveredPost(
  request: RepairRecoveredPostRequest,
): Promise<RepairRecoveredPostOutcome> {
  let data: RepairedPostRow | null;
  let error: unknown;
  try {
    const result = await supabase
      .from("posts")
      .update({
        caption: request.caption,
        metadata: request.metadata,
        publish_requested_at: request.publishRequestedAt,
      })
      .eq("id", request.postId)
      .eq("user_id", request.ownerId)
      .eq("status", "pending")
      .is("publish_requested_at", null)
      .select("id, user_id, status, metadata, publish_requested_at, media_file_ids")
      .maybeSingle();
    data = result.data as RepairedPostRow | null;
    error = result.error;
  } catch {
    return { state: "write_failed" };
  }
  if (error) return { state: "write_failed" };
  // Zero rows: the row was accepted or changed before our write, or belongs
  // to a different owner/state. Never enqueue a replacement.
  if (!data) return { state: "conflict" };
  const written = data.metadata as Record<string, unknown> | null;
  if (
    typeof data.publish_requested_at !== "string" ||
    data.publish_requested_at.length === 0 ||
    data.id !== request.postId ||
    data.user_id !== request.ownerId ||
    data.status !== "pending" ||
    written?.submit_id !== request.submitId ||
    written?.submit_fingerprint !== request.submitFingerprint ||
    canonicalIntentJson(data.media_file_ids) !== canonicalIntentJson(request.expectedMediaFileIds)
  ) {
    return { state: "write_failed" };
  }
  return { state: "accepted", post: data };
}
