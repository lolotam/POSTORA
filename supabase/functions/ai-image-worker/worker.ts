// Background image generation worker. Decisions live here; deps.ts adapts them to Postgres.
import { redactProviderError } from "../_shared/ai-routing-errors.ts";
import { describeImageFailure } from "../generate-image/imageFailure.ts";
import { withinCallBudget, type CallBudget } from "../generate-image/callBudget.ts";
import type { ImageJobInput, ImageRunResult } from "../generate-image/runImageGeneration.ts";
import type { ReferenceInput } from "../_shared/image-references.ts";

export const AI_IMAGE_WORKER_LIMITS = {
  // Mirrors claim_ai_image_jobs/sweep_ai_image_jobs in 20261107120000_ai_image_jobs_worker.sql.
  lease: "3 minutes",            // > workerLifetimeMs: a live worker never loses its lease
  tickBudgetMs: 50_000,
  workerLifetimeMs: 150_000,     // edge runtime workerTimeoutMs
  saveReserveMs: 10_000,         // time kept back to write the result
  minRemainingToClaimMs: 100_000,
  maxRunningPerUser: 2,          // enforced atomically by claim_ai_image_jobs
} as const;

export interface ClaimedImageJob { id: string; user_id: string; claim_token: string; params: Record<string, unknown> }
interface ImageJobCompletion { jobId: string; claimToken: string; status: "succeeded" | "failed"; resultUrl: string | null;
  resultDataUrl: string | null; error: string | null; provider: string | null; modelId: string | null; credentialSource: string | null;
  params: Record<string, unknown> }
export interface AiImageWorkerPorts {
  now(): number;
  workerStartedAtMs: number;
  claim(limit: number, lease: string, maxPerUser: number): Promise<ClaimedImageJob[]>;
  loadReferences(jobId: string): Promise<ReferenceInput[]>;          // throws if the payload row is missing
  markDispatched(jobId: string, claimToken: string): Promise<boolean>;
  run(job: ImageJobInput, onDispatch: () => Promise<boolean>): Promise<ImageRunResult>;
  /**
   * Re-read an own-account model from the user's live catalogue.
   *
   * The metadata travels with the job as a fallback, but the live list is the
   * one the picker showed, so the run uses the same model spec.
   */
  resolveByoModel?(userId: string, modelId: string): Promise<{ modelId: string; metadata: unknown } | null>;
  complete(c: ImageJobCompletion, signal: AbortSignal): Promise<boolean>;
  log(level: "info" | "error", userId: string, message: string, metadata: Record<string, unknown>): Promise<void>;
}
interface AiImageWorkerSummary { claimed: number; succeeded: number; failed: number; lost: number; stoppedForLifetime: boolean }


const asText = (v: unknown) => (typeof v === "string" ? v : undefined);

/** The source the job asked for. An absent value means legacy routing. */
function readImageSource(value: unknown): "platform" | "byo" | undefined {
  return value === "platform" || value === "byo" ? value : undefined;
}

export function completionFor(job: ClaimedImageJob, r: ImageRunResult | { kind: "threw"; message: string }): ImageJobCompletion | null {
  const base = { jobId: job.id, claimToken: job.claim_token, resultUrl: null, resultDataUrl: null, provider: null, modelId: null, credentialSource: null };
  switch (r.kind) {
    case "lease_lost":
      return null;
    case "succeeded": {
      const inline = r.imageUrl.startsWith("data:");
      return { ...base, status: "succeeded", error: null, resultUrl: inline ? null : r.imageUrl, resultDataUrl: inline ? r.imageUrl : null,
        provider: r.usedModel.provider_code, modelId: r.usedModel.model_id, credentialSource: r.credentialSource,
        params: { description: r.description, chain_source: r.usedModel.source, error_code: null } };
    }
    case "refused":
      // A refusal is definite: the run stopped on purpose, so the plan window
      // is refunded even though the job was dispatched.
      return { ...base, status: "failed", error: r.message, params: { error_code: r.errorCode, failure_class: "definite" } };
    case "outcome_unknown":
      return { ...base, status: "failed", provider: r.usedModel.provider_code, modelId: r.usedModel.model_id, credentialSource: r.credentialSource,
        error: "The image provider did not confirm the result. Check your Higgsfield history before trying again.",
        params: { error_code: "ai_outcome_unknown" } };
    case "failed": {
      // Every provider refused the request, so the failure is definite and the
      // plan window is refunded.
      const { code, message } = describeImageFailure(r.message);
      return { ...base, status: "failed", error: redactProviderError(message, ""), params: { error_code: code, failure_class: "definite" } };
    }
    default: {
      // A throw says nothing about whether the provider was billed, so no
      // failure class is written and nothing is refunded.
      const { code, message } = describeImageFailure(r.message);
      return { ...base, status: "failed", error: redactProviderError(message, ""), params: { error_code: code } };
    }
  }
}

async function saveCompletion(ports: AiImageWorkerPorts, completion: ImageJobCompletion): Promise<boolean> {
  const deadlineMs = Math.min(ports.now() + AI_IMAGE_WORKER_LIMITS.saveReserveMs,
    ports.workerStartedAtMs + AI_IMAGE_WORKER_LIMITS.workerLifetimeMs);
  // Completion is fenced by claim token in SQL. Retry saving the same result,
  // never re-run a charged generation. A false reply means the lease is gone.
  for (let attempt = 1; attempt <= 3 && ports.now() < deadlineMs; attempt++) {
    const timeoutMs = Math.min(3_000, deadlineMs - ports.now());
    try {
      return await withinCallBudget({ deadlineMs: ports.now() + timeoutMs, now: () => ports.now(), signal: (ms) => AbortSignal.timeout(ms) },
        () => ports.complete(completion, AbortSignal.timeout(timeoutMs)));
    } catch (error) {
      console.error(`[ai-image-worker] job ${completion.jobId}: completion attempt ${attempt} failed:`,
        redactProviderError(error instanceof Error ? error.message : String(error), ""));
    }
  }
  return false;
}

export async function runAiImageWorker(ports: AiImageWorkerPorts): Promise<AiImageWorkerSummary> {
  const L = AI_IMAGE_WORKER_LIMITS;
  const tickStartedAt = ports.now();
  const deadlineMs = ports.workerStartedAtMs + L.workerLifetimeMs - L.saveReserveMs;
  const budget: CallBudget = { deadlineMs, now: () => ports.now(), signal: (ms) => AbortSignal.timeout(ms) };
  const summary: AiImageWorkerSummary = { claimed: 0, succeeded: 0, failed: 0, lost: 0, stoppedForLifetime: false };

  while (ports.now() - tickStartedAt < L.tickBudgetMs) {
    if (ports.workerStartedAtMs + L.workerLifetimeMs - ports.now() < L.minRemainingToClaimMs) {
      summary.stoppedForLifetime = true;
      break;
    }
    const [job] = await ports.claim(1, L.lease, L.maxRunningPerUser);
    if (!job) break;
    summary.claimed++;

    let result: ImageRunResult | { kind: "threw"; message: string };
    try {
      const source = readImageSource(job.params.image_source);
      const requestedModel = asText(job.params.requestedModel);
      const input: ImageJobInput = {
        userId: job.user_id, prompt: asText(job.params.prompt) ?? "", requestedModel,
        aspectRatio: asText(job.params.aspectRatio), quality: asText(job.params.quality),
        references: await ports.loadReferences(job.id), budget,
      };
      // An untagged job keeps today's input exactly: legacy routing and the
      // in-run own-account rate limit.
      if (source) {
        input.source = source;
        if (source === "byo") {
          // The own-account rate limit was checked when the job was admitted,
          // so it is not checked a second time here.
          input.byoLimitsChecked = true;
          // An own-account model is not in the admin catalogue, so the model
          // and the metadata it was picked by travel with the job.
          if (requestedModel) {
            // The live catalogue wins; the job params are the fallback for a
            // model that is no longer listed or an unreachable account.
            const live = ports.resolveByoModel
              ? await ports.resolveByoModel(job.user_id, requestedModel)
              : null;
            input.byoModel = live ?? { modelId: requestedModel, metadata: job.params.byo_model_metadata ?? null };
          }
        }
      }
      result = await ports.run(input, () => ports.markDispatched(job.id, job.claim_token));
    } catch (error) {
      result = { kind: "threw", message: error instanceof Error ? error.message : String(error) };
    }

    const completion = completionFor(job, result);
    if (!completion || !(await saveCompletion(ports, completion))) {
      summary.lost++;
      console.warn(`[ai-image-worker] job ${job.id}: completion not confirmed (lease lost or save failed)`);
      continue;
    }
    if (completion.status === "succeeded") summary.succeeded++; else summary.failed++;
    await ports.log(completion.status === "succeeded" ? "info" : "error", job.user_id,
      completion.status === "succeeded"
        ? `Image generated using ${completion.provider}/${completion.modelId} (background)`
        : `Image generation failed: ${completion.error}`,
      { feature: "image_generation", async: true, job_id: job.id, error_code: completion.params.error_code ?? null,
        success: completion.status === "succeeded" });
  }
  return summary;
}
