import { type ByoDatabase, reserveByo } from "../_shared/higgsfield-rate-limit.ts";
import { HiggsfieldAuthError } from "../_shared/higgsfield-oauth.ts";
import { McpError } from "../_shared/higgsfield-mcp.ts";

type Update = {
  eq(column: string, value: string): Update;
  select(columns: string): { maybeSingle(): PromiseLike<{ data: unknown; error: unknown }> };
};
type VideoDb = ByoDatabase & { from(table: string): { update(row: Record<string, unknown>): Update } };

export async function submitByoVideo(
  db: VideoDb, userId: string, modelId: string, params: Record<string, unknown>,
  submit: () => Promise<string | null | undefined>,
): Promise<{ jobId: string } | { error: string; status: number }> {
  const grant = await reserveByo(db, { userId, kind: "video", modelId, params });
  if (grant.outcome === "limited") return { error: grant.error, status: 429 };
  if (grant.outcome !== "reserved") return { error: "Video reservation unavailable", status: 503 };

  let providerId: string | null | undefined;
  let rejected = false;
  try {
    providerId = await submit();
  } catch (error) {
    rejected = error instanceof HiggsfieldAuthError || (error instanceof McpError && error.outcome === "rejected");
  }
  // Recording failure is not provider rejection. Never submit twice or refund a missing receipt.
  const patch = providerId ? { provider_job_id: providerId } : {
    status: "failed", error: rejected ? "Video request rejected" : "Video submission unconfirmed",
    params: { ...params, reservation: false, failure_class: rejected ? "definite" : undefined,
      ...(!rejected && { error_code: "ai_outcome_unknown" }) },
  };
  const { data, error } = await db.from("ai_generation_jobs").update(patch)
    .eq("id", grant.jobId).eq("user_id", userId).select("id").maybeSingle();
  if (error || !data) return { error: "Could not record video submission; contact support", status: 500 };
  if (!providerId) return { error: rejected ? "Video request rejected" : "Video submission unconfirmed; do not retry", status: 502 };
  return { jobId: grant.jobId };
}
