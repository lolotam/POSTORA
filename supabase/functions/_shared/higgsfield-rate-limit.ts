type Kind = "lookup" | "image_sync" | "image_async" | "worker" | "video";
export interface ByoDatabase {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}
interface Request {
  userId: string;
  kind: Kind;
  modelId: string;
  params: Record<string, unknown>;
  requestId?: string;
  references?: unknown[];
  jobId?: string;
  claimToken?: string;
}
type Admission = { outcome: "reserved" | "queued" | "replayed"; jobId: string }
  | { outcome: "new" } | { outcome: "limited"; error: string } | { outcome: "unavailable" };

/** A missing or unexpected grant must never reach a billable provider. */
export async function reserveByo(db: ByoDatabase, request: Request): Promise<Admission> {
  const { kind, userId, modelId, params, requestId, references, jobId, claimToken } = request;
  const unavailable = { outcome: "unavailable" } as const;
  try {
    const { data, error } = await db.rpc("reserve_byo_generation_697", {
      p_user_id: userId, p_kind: kind, p_model_id: modelId, p_params: params,
      p_request_id: requestId ?? null, p_references: references ?? [],
      p_job_id: jobId ?? null, p_claim_token: claimToken ?? null,
    });
    if (error || !data || typeof data !== "object") return unavailable;
    const answer = data as { outcome?: unknown; job_id?: unknown; reason?: unknown };
    if (answer.outcome === "limited") return { outcome: "limited", error: answer.reason === "hourly"
      ? "BYO generation hourly limit reached" : "Too many concurrent generations" };
    if (kind === "lookup" && answer.outcome === "new") return { outcome: "new" };
    if (typeof answer.job_id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(answer.job_id)) {
      return unavailable;
    }
    if (answer.outcome === "replayed" && requestId) return { outcome: "replayed", jobId: answer.job_id };
    const expected = kind === "image_async" ? "queued" : "reserved";
    if (kind === "lookup" || answer.outcome !== expected || (kind === "worker" && answer.job_id !== jobId)) return unavailable;
    return { outcome: expected, jobId: answer.job_id };
  } catch {
    return unavailable;
  }
}
