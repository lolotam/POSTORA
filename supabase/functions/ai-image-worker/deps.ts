import { reserveByo } from "../_shared/higgsfield-rate-limit.ts";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.7.1";
import { defaultImageRunDeps, runImageGeneration } from "../generate-image/runImageGeneration.ts";
import { resolveHiggsfieldCredential } from "../_shared/higgsfield-oauth.ts";
import { findOwnHiggsfieldImageModel } from "../_shared/higgsfieldImageModels.ts";
import type { AiImageWorkerPorts, ClaimedImageJob } from "./worker.ts";

export function createAiImageWorkerPorts(admin: SupabaseClient, workerStartedAtMs: number): AiImageWorkerPorts {
  const nowIso = () => new Date().toISOString();
  return {
    now: () => Date.now(),
    workerStartedAtMs,
    async claim(limit, lease, maxPerUser) {
      const { data, error } = await admin.rpc("claim_ai_image_jobs", { p_limit: limit, p_lease: lease, p_max_per_user: maxPerUser });
      if (error) throw new Error(`claim_ai_image_jobs: ${error.message}`);
      return (data ?? []) as ClaimedImageJob[];
    },
    async loadReferences(jobId) {
      const { data, error } = await admin.from("ai_image_job_payloads").select("reference_images").eq("job_id", jobId).maybeSingle();
      if (error) throw new Error(`load payload: ${error.message}`);
      if (!data) throw new Error(`payload missing for ${jobId}`);
      return data.reference_images ?? [];
    },
    async markDispatched(jobId, claimToken) {
      const { data, error } = await admin.from("ai_generation_jobs")
        .update({ dispatched_at: nowIso(), updated_at: nowIso() })
        .eq("id", jobId).eq("claim_token", claimToken).eq("status", "running").is("dispatched_at", null)
        .select("id");
      return !error && (data?.length ?? 0) === 1;
    },
    run: (job, onDispatch, claim) => runImageGeneration(defaultImageRunDeps(admin, {
      onDispatch, recordHiggsfieldSuccess: async () => {},
      checkByoLimits: async (userId, modelId) => {
        const grant = await reserveByo(admin, { userId, modelId, kind: "worker", params: {},
          jobId: claim.id, claimToken: claim.claim_token });
        return grant.outcome === "reserved" ? { allowed: true } : { allowed: false,
          error: grant.outcome === "limited" ? grant.error : "Reservation unavailable" };
      },
    }), job),
    async resolveByoModel(userId, modelId) {
      // The own-account credential only: an own-account model must never be
      // looked up with the platform's token.
      try {
        const credential = await resolveHiggsfieldCredential(admin, userId, { require: "byo" });
        const model = await findOwnHiggsfieldImageModel(admin, userId, credential, modelId);
        return model ? { modelId: model.id, metadata: model.metadata } : null;
      } catch (err) {
        console.error(
          "[ai-image-worker] own-account model lookup failed:",
          err instanceof Error ? err.message : String(err),
        );
        return null;
      }
    },
    async complete(c, signal) {
      const { data, error } = await admin.rpc("complete_ai_image_job", {
        p_job_id: c.jobId, p_claim_token: c.claimToken, p_status: c.status, p_result_url: c.resultUrl,
        p_result_data_url: c.resultDataUrl, p_error: c.error, p_provider: c.provider, p_model_id: c.modelId,
        p_credential_source: c.credentialSource, p_params: c.params,
      }).abortSignal(signal);
      if (error) throw new Error(`complete_ai_image_job: ${error.message}`);
      return data === true;
    },
    async log(level, userId, message, metadata) {
      const { error } = await admin.from("system_logs").insert({ level, category: "ai", source: "generate-image", message, user_id: userId, metadata });
      if (error) console.error("[ai-image-worker] system_logs insert failed:", error.message);
    },
  };
}
