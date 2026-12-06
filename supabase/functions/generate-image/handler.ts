import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.7.1";
import { buildEnqueueArgs, kickAiImageWorker } from "./asyncJob.ts";
import { runInBackground } from "../_shared/background.ts";
import { AI_IMAGE_OUTCOME_UNKNOWN_MESSAGE, describeImageFailure } from "./imageFailure.ts";
import { defaultImageRunDeps, runImageGeneration, type ImageRunResult } from "./runImageGeneration.ts";
import { UNBOUNDED } from "./callBudget.ts";
import { corsHeaders, handleCorsOptions, jsonResponse, errorResponse, unauthorizedResponse } from "../_shared/cors.ts";
import { redactProviderError } from "../_shared/ai-routing-errors.ts";
import { validateRequestBody, validationErrorResponse } from "../_shared/validate.ts";
import { z } from "npm:zod@3.23.8";
import { collectReferences } from "../_shared/image-references.ts";
import type { ReferenceInput } from "../_shared/image-references.ts";
import { checkByoGenerationLimits } from "../_shared/higgsfield-rate-limit.ts";
import { HiggsfieldAuthError, resolveHiggsfieldCredential } from "../_shared/higgsfield-oauth.ts";
import { findOwnHiggsfieldImageModel } from "../_shared/higgsfieldImageModels.ts";
import { routeFor, type ImageRoute } from "./imageSource.ts";
import {
  admissionUnavailableResponse,
  byoNotConnectedResponse,
  byoRateLimitedResponse,
  duplicateRequestResponse,
  modelNotAvailableResponse,
  modelRequiredResponse,
  parseAdmission,
  rateLimitedResponse,
  rateLimitHeaders,
  refundsTrial,
  trialExhaustedResponse,
  type GenerationKind,
} from "./imageAccess.ts";

// A reference image reaches us either as a `data:` URL — the dialog reads
// uploads with FileReader.readAsDataURL — or as an https URL from the media
// library and stock pickers. Both routinely run to hundreds of kilobytes, so the
// cap is on the decoded size we are willing to forward to a provider, not
// on something URL-shaped.
const MAX_REFERENCE_URL_CHARS = 4_000_000;

const ReferenceImageSchema = z.object({
  url: z.string().min(1).max(MAX_REFERENCE_URL_CHARS),
  // Free-form rather than an enum: the prompt builder already has a default
  // branch for an unrecognised type, so a new UI option must not 400 the call.
  type: z.string().max(40).optional(),
  priority: z.number().int().positive().max(20).optional(),
});

const GenerateImageSchema = z.object({
  async: z.boolean().optional(),
  prompt: z.string().min(1).max(5000),
  model: z.string().max(100).optional(),
  aspectRatio: z.string().max(20).optional(),
  quality: z.string().max(20).optional(),
  referenceImage: z.string().min(1).max(MAX_REFERENCE_URL_CHARS).optional(),
  referenceImages: z.array(ReferenceImageSchema).max(5).optional(),
  // Which account may pay. Absent keeps the legacy routing.
  source: z.enum(["platform", "byo"]).optional(),
  // The client id of this attempt, so a retry is admitted once.
  request_id: z.string().min(8).max(100).optional(),
}).passthrough();

interface GenerationRequest {
  wantsAsync: boolean;
  prompt: string;
  requestedModel?: string;
  aspectRatio?: string;
  quality?: string;
  references: ReferenceInput[];
}

export interface GenerateImageHandlerDeps {
  admin: SupabaseClient;                                   // service-role client
  userClient(authHeader: string): SupabaseClient;           // anon client carrying the caller's JWT
  serviceRoleCallerUserId(req: Request): Promise<string | null>;
}

/** Settle an admission. A failure is logged, never surfaced: the image is already delivered. */
async function settleAdmission(admin: SupabaseClient, admissionId: string, refund: boolean): Promise<void> {
  try {
    const { error } = await admin.rpc("settle_ai_image_admission", {
      p_admission_id: admissionId,
      p_refund: refund,
    });
    if (error) {
      console.error("event: ai_image_admission_settle_failed", error.message);
    }
  } catch (err) {
    console.error(
      "event: ai_image_admission_settle_failed",
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function kickWorker(): Promise<void> {
  await runInBackground("kick ai-image-worker", () =>
    kickAiImageWorker(fetch, Deno.env.get("SUPABASE_URL") ?? "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""));
}

/**
 * A refusal that never reached a provider.
 *
 * AGENTS.md rule 4: every early return that refuses work writes a log row.
 * Without one the refusal exists only in the console, so the database cannot
 * say why a user was turned away.
 */
async function logRefusal(
  supabaseAdmin: SupabaseClient,
  row: { userId: string; reason: string; errorCode: string; source: string; level?: "warn" | "error" },
): Promise<void> {
  try {
    await supabaseAdmin.from("system_logs").insert({
      level: row.level ?? "warn",
      category: "ai",
      source: "generate-image",
      message: `Image generation refused: ${row.reason}`,
      user_id: row.userId,
      metadata: {
        feature: "image_generation",
        error_code: row.errorCode,
        reason: row.reason,
        source: row.source,
        success: false,
      },
    });
  } catch (logErr) {
    console.error("Failed to log image generation refusal:", logErr);
  }
}

/**
 * The job a previous attempt with this request id already created, or null.
 *
 * The own account is paid by the user, so a retry must not start a second
 * generation on it: the request id is the key that says "this attempt already
 * exists".
 */
async function findJobByRequestId(
  supabaseAdmin: SupabaseClient,
  userId: string,
  requestId: string | undefined,
): Promise<string | null> {
  if (!requestId) return null;
  const { data, error } = await supabaseAdmin
    .from("ai_generation_jobs")
    .select("id")
    .eq("user_id", userId)
    .eq("request_id", requestId)
    .eq("modality", "image")
    .maybeSingle();
  if (error) {
    // A read that failed must not be read as "no such job": the request then
    // runs, and the unique index keeps a single job row for the request id.
    console.error("event: ai_image_byo_request_lookup_failed", error.message);
    return null;
  }
  const id = (data as { id?: unknown } | null)?.id;
  return typeof id === "string" ? id : null;
}

/**
 * A generation on the user's own Higgsfield account.
 *
 * Nothing here touches the plan windows or the Free trial: the user pays
 * Higgsfield directly. The only limit that applies is the own-account one.
 *
 * The request id makes the attempt idempotent: a retry of an attempt the
 * server already answered returns the job of that attempt instead of starting
 * a second generation on the user's own account.
 */
async function handleOwnAccount(
  deps: GenerateImageHandlerDeps,
  userId: string,
  request: GenerationRequest,
  requestId: string | undefined,
): Promise<Response> {
  const supabaseAdmin = deps.admin;

  let credential;
  try {
    credential = await resolveHiggsfieldCredential(supabaseAdmin, userId, { require: "byo" });
  } catch (err) {
    if (err instanceof HiggsfieldAuthError) {
      await logRefusal(supabaseAdmin, {
        userId,
        reason: "higgsfield_account_not_connected",
        errorCode: "ai_byo_not_connected",
        source: "byo",
      });
      return byoNotConnectedResponse(err.message);
    }
    throw err;
  }

  if (!request.requestedModel) {
    await logRefusal(supabaseAdmin, {
      userId,
      reason: "own_account_model_missing",
      errorCode: "ai_model_required",
      source: "byo",
    });
    return modelRequiredResponse();
  }
  const ownModel = await findOwnHiggsfieldImageModel(supabaseAdmin, userId, credential, request.requestedModel);
  if (!ownModel) {
    await logRefusal(supabaseAdmin, {
      userId,
      reason: "own_account_model_unavailable",
      errorCode: "ai_model_not_available",
      source: "byo",
    });
    return modelNotAvailableResponse();
  }

  const limits = await checkByoGenerationLimits(supabaseAdmin, userId);
  if (!limits.allowed) {
    await logRefusal(supabaseAdmin, {
      userId,
      reason: "own_account_rate_limited",
      errorCode: "ai_rate_limited",
      source: "byo",
    });
    return byoRateLimitedResponse(limits.error ?? "Rate limit exceeded");
  }

  if (request.wantsAsync) {
    const args = buildEnqueueArgs(userId, {
      prompt: request.prompt,
      requestedModel: request.requestedModel,
      aspectRatio: request.aspectRatio,
      quality: request.quality,
      imageSource: "byo",
    }, request.references);
    // The queueing path carries the request id, so a replay of the same
    // request returns the job of the first attempt instead of queueing a
    // second one.
    const { data, error: queueError } = await supabaseAdmin.rpc("enqueue_ai_image_job_by_request", {
      p_user_id: userId,
      p_model_id: args.p_model_id,
      p_params: args.p_params,
      p_references: args.p_references,
      p_request_id: requestId ?? null,
    });
    if (queueError || !data) {
      throw queueError ?? new Error("could not queue the image job");
    }
    const queued = data as { outcome?: string; job_id?: string | null };
    if (queued.outcome === "replayed") {
      // The attempt was already queued: the same job, never a second one.
      return jsonResponse({ success: true, jobId: queued.job_id ?? null, status: "queued", replayed: true }, 202);
    }
    await kickWorker();
    return jsonResponse({ success: true, jobId: queued.job_id ?? null, status: "queued", source: "byo" }, 202);
  }

  // A synchronous own-account attempt that the server already answered must
  // not run again: the user would pay their own account twice.
  const existingJobId = await findJobByRequestId(supabaseAdmin, userId, requestId);
  if (existingJobId) {
    await logRefusal(supabaseAdmin, {
      userId,
      reason: "own_account_request_replayed",
      errorCode: "ai_duplicate_request",
      source: "byo",
    });
    return duplicateRequestResponse();
  }

  const run = await runImageGeneration(
    defaultImageRunDeps(supabaseAdmin, {
      onDispatch: async () => true,
      recordHiggsfieldSuccess: async (row) => {
        const { error: jobError } = await supabaseAdmin.from("ai_generation_jobs").insert({
          user_id: row.userId, provider: "higgsfield", model_id: row.m.model_id, modality: "image",
          credential_source: row.credentialSource, status: "succeeded", result_url: row.url,
          params: { prompt: row.rawPrompt, ...row.params },
          // The request id makes the attempt idempotent: a replay of this
          // request finds this row instead of creating a second one.
          ...(requestId ? { request_id: requestId } : {}),
        });
        if (jobError) throw jobError;
      },
    }),
    {
      userId,
      prompt: request.prompt,
      requestedModel: request.requestedModel,
      aspectRatio: request.aspectRatio,
      quality: request.quality,
      references: request.references,
      budget: UNBOUNDED(),
      source: "byo",
      // The own-account limit was checked above; the run must not check it again.
      byoLimitsChecked: true,
      byoModel: { modelId: ownModel.id, metadata: ownModel.metadata },
    },
  );
  if (run.kind === "refused") {
    // The run names its own refusal: "no model", "not connected" or "rate
    // limited". A hardcoded code would hide which one it was.
    await logRefusal(supabaseAdmin, {
      userId,
      reason: "own_account_run_refused",
      errorCode: run.errorCode,
      source: "byo",
      level: "error",
    });
    return jsonResponse({ success: false, error_code: run.errorCode, message: run.message }, run.status);
  }
  if (run.kind === "outcome_unknown") {
    return jsonResponse({ success: false, error_code: "ai_outcome_unknown",
      message: AI_IMAGE_OUTCOME_UNKNOWN_MESSAGE }, 200);
  }
  if (run.kind !== "succeeded") throw new Error(run.kind === "failed" ? run.message : "lease lost");

  await logGeneration(supabaseAdmin, {
    userId,
    model: run.usedModel,
    attemptErrors: run.attemptErrors,
    prompt: request.prompt,
    aspectRatio: request.aspectRatio,
    quality: request.quality,
    referenceCount: request.references.length,
    source: "byo",
  });

  return jsonResponse({ imageUrl: run.imageUrl, description: run.description });
}

/**
 * A generation Postora pays for.
 *
 * The admission RPC is the only gate: it counts the window, charges the trial
 * and queues the job in one transaction, so nothing can slip between the
 * check and the work.
 */
async function handlePlatform(
  deps: GenerateImageHandlerDeps,
  userId: string,
  request: GenerationRequest,
  route: ImageRoute,
  requestId: string,
): Promise<Response> {
  const supabaseAdmin = deps.admin;
  const args = buildEnqueueArgs(userId, {
    prompt: request.prompt,
    requestedModel: request.requestedModel,
    aspectRatio: request.aspectRatio,
    quality: request.quality,
    // Only an explicit platform request is tagged; an untagged request keeps
    // the legacy routing in the worker.
    imageSource: route === "platform" ? "platform" : undefined,
  }, request.references);

  const { data, error } = await supabaseAdmin.rpc("admit_ai_image_request", {
    p_user_id: userId,
    p_request_id: requestId,
    p_async: request.wantsAsync,
    p_model_id: request.requestedModel ?? null,
    p_params: args.p_params,
    p_references: args.p_references,
  });

  if (error || !data) {
    console.error("[generate-image] admission failed:", error?.message ?? "no answer");
    await logRefusal(supabaseAdmin, {
      userId,
      reason: "admission_unavailable",
      errorCode: "ai_admission_unavailable",
      source: route,
      level: "error",
    });
    return admissionUnavailableResponse();
  }
  const admission = parseAdmission(data);
  if (!admission) {
    console.error("[generate-image] admission answer unreadable");
    await logRefusal(supabaseAdmin, {
      userId,
      reason: "admission_answer_unreadable",
      errorCode: "ai_admission_unavailable",
      source: route,
      level: "error",
    });
    return admissionUnavailableResponse();
  }

  if (admission.outcome === "trial_exhausted") {
    console.log("[generate-image] trial exhausted for user:", userId);
    await logRefusal(supabaseAdmin, {
      userId,
      reason: "free_trial_exhausted",
      errorCode: "ai_image_trial_exhausted",
      source: route,
    });
    return trialExhaustedResponse(admission);
  }
  if (admission.outcome === "rate_limited") {
    console.log("[generate-image] rate limited for user:", userId, "window:", admission.blockReason);
    await logRefusal(supabaseAdmin, {
      userId,
      reason: `plan_window_closed_${admission.blockReason}`,
      errorCode: "ai_rate_limited",
      source: route,
    });
    return rateLimitedResponse(admission);
  }
  if (admission.outcome === "replayed") {
    // The same request id was already admitted: it must not be charged twice.
    if (request.wantsAsync) {
      return jsonResponse({ success: true, jobId: admission.jobId, status: "queued", replayed: true }, 202);
    }
    return duplicateRequestResponse();
  }

  console.log("[generate-image] admitted:", admission.accessMode, admission.planSlug, "outcome: admitted");

  if (request.wantsAsync) {
    await kickWorker();
    return new Response(
      JSON.stringify({
        success: true,
        jobId: admission.jobId,
        status: "queued",
        ...(admission.trial ? { trial: admission.trial } : {}),
      }),
      {
        status: 202,
        headers: { ...corsHeaders, "Content-Type": "application/json", ...rateLimitHeaders(admission) },
      },
    );
  }

  let dispatched = false;
  let kind: GenerationKind = "threw";
  let run: ImageRunResult | null = null;
  try {
    run = await runImageGeneration(
      defaultImageRunDeps(supabaseAdmin, {
        onDispatch: async () => {
          dispatched = true;
          return true;
        },
        recordHiggsfieldSuccess: async (row) => {
          const { error: jobError } = await supabaseAdmin.from("ai_generation_jobs").insert({
            user_id: row.userId, provider: "higgsfield", model_id: row.m.model_id, modality: "image",
            credential_source: row.credentialSource, status: "succeeded", result_url: row.url,
            params: { prompt: row.rawPrompt, ...row.params },
          });
          if (jobError) throw jobError;
        },
      }),
      {
        userId,
        prompt: request.prompt,
        requestedModel: request.requestedModel,
        aspectRatio: request.aspectRatio,
        quality: request.quality,
        references: request.references,
        budget: UNBOUNDED(),
        source: route === "platform" ? "platform" : undefined,
      },
    );
    kind = run.kind;
    if (run.kind === "refused") {
      await logRefusal(supabaseAdmin, {
        userId,
        reason: "no_active_image_model",
        errorCode: "ai_no_active_image_model",
        source: route,
        level: "error",
      });
      return errorResponse(run.message, run.status);
    }
    if (run.kind === "outcome_unknown") {
      return jsonResponse({ success: false, error_code: "ai_outcome_unknown",
        message: AI_IMAGE_OUTCOME_UNKNOWN_MESSAGE }, 200);
    }
    if (run.kind !== "succeeded") throw new Error(run.kind === "failed" ? run.message : "lease lost");

    await logGeneration(supabaseAdmin, {
      userId,
      model: run.usedModel,
      attemptErrors: run.attemptErrors,
      prompt: request.prompt,
      aspectRatio: request.aspectRatio,
      quality: request.quality,
      referenceCount: request.references.length,
      source: route,
      mode: admission.accessMode,
      plan: admission.planSlug,
    });

    return new Response(JSON.stringify({ imageUrl: run.imageUrl, description: run.description }), {
      headers: { ...corsHeaders, "Content-Type": "application/json", ...rateLimitHeaders(admission) },
    });
  } finally {
    // The trial unit is given back when nothing billable happened, and when
    // the user's OWN Higgsfield account paid for the image: an untagged
    // request runs on their own account when they have one, so no Free
    // trial unit may be spent on it. An explicit platform request always
    // spends the unit: the platform was asked to pay.
    //
    // An unknown outcome on the user's own account counts as paid too: the
    // provider may have billed the USER, but Postora paid nothing for that
    // image, so no trial unit may be spent on it.
    const ownAccountPaid =
      run !== null &&
      (run.kind === "succeeded" || run.kind === "outcome_unknown") &&
      run.credentialSource === "byo" &&
      route !== "platform";
    await settleAdmission(supabaseAdmin, admission.admissionId, refundsTrial(kind, dispatched) || ownAccountPaid);
  }
}

/** The generation audit row. It carries the mode and the plan, never a whole row. */
async function logGeneration(
  supabaseAdmin: SupabaseClient,
  row: {
    userId: string;
    model: { provider_code: string; model_id: string; api_type: string; source: string };
    attemptErrors: string[];
    prompt: string;
    aspectRatio?: string;
    quality?: string;
    referenceCount: number;
    source: string;
    mode?: string;
    plan?: string;
  },
): Promise<void> {
  try {
    await supabaseAdmin.from("system_logs").insert({
      level: "info",
      category: "ai",
      source: "generate-image",
      message: `Image generated using ${row.model.provider_code}/${row.model.model_id} (${row.model.source})`,
      user_id: row.userId,
      metadata: {
        feature: "image_generation",
        model_used: row.model.model_id,
        provider_code: row.model.provider_code,
        api_type: row.model.api_type,
        chain_source: row.model.source,
        attempt_errors: row.attemptErrors,
        prompt: row.prompt?.substring(0, 500),
        aspect_ratio: row.aspectRatio,
        quality: row.quality,
        has_reference_image: row.referenceCount > 0,
        reference_image_count: row.referenceCount,
        source: row.source,
        mode: row.mode ?? null,
        plan: row.plan ?? null,
        success: true,
      },
    });
  } catch (logErr) {
    console.error("Failed to log image generation:", logErr);
  }
}

export async function handleGenerateImageRequest(req: Request, deps: GenerateImageHandlerDeps): Promise<Response> {
  if (req.method === "OPTIONS") {
    return handleCorsOptions();
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      console.error("Missing Authorization header");
      return unauthorizedResponse("Missing Authorization header");
    }

    const token = authHeader.replace("Bearer ", "");
    const supabaseClient = deps.userClient(authHeader);
    const supabaseAdmin = deps.admin;

    let serviceUserId: string | null;
    try {
      serviceUserId = await deps.serviceRoleCallerUserId(req);
    } catch {
      return unauthorizedResponse();
    }
    let user: { id: string };
    if (serviceUserId) {
      user = { id: serviceUserId };
    } else {
      const { data: { user: authUser }, error: userError } = await supabaseClient.auth.getUser(token);
      if (userError || !authUser) {
        console.error("Auth User Error:", userError);
        return unauthorizedResponse();
      }
      user = authUser;
    }

    const rawBody = await req.json();
    const validation = validateRequestBody(GenerateImageSchema, rawBody);
    if (!validation.success) {
      return validationErrorResponse(validation, corsHeaders);
    }
    const {
      async: wantsAsync,
      prompt,
      model: requestedModel,
      aspectRatio,
      quality,
      referenceImage,
      referenceImages,
      source,
      request_id: requestId,
    } = validation.data;

    const request: GenerationRequest = {
      wantsAsync: wantsAsync === true,
      prompt,
      requestedModel,
      aspectRatio,
      quality,
      references: collectReferences(referenceImage, referenceImages),
    };

    const route = routeFor(source);
    if (route === "byo") {
      return await handleOwnAccount(deps, user.id, request, requestId);
    }
    // A request that names no source is never deduplicated: the id only
    // exists when the client sent one.
    return await handlePlatform(deps, user.id, request, route, requestId ?? crypto.randomUUID());
  } catch (error: unknown) {
    const errMsg = error instanceof Error ? error.message : String(error);
    // The provider's own words go to the log, redacted: a failure body can
    // echo a key or a token back.
    const loggedError = redactProviderError(errMsg, "");
    console.error("Error generating image:", loggedError);

    try {
      const supabaseAdmin = deps.admin;
      const authHeader = req.headers.get("Authorization");
      const token = authHeader?.replace("Bearer ", "") || "";
      const supabaseClient = deps.userClient(`Bearer ${token}`);
      const { data: { user: errUser } } = await supabaseClient.auth.getUser(token);
      if (errUser) {
        await supabaseAdmin.from("system_logs").insert({
          level: "error",
          category: "ai",
          source: "generate-image",
          message: `Image generation failed: ${loggedError}`,
          user_id: errUser.id,
          metadata: { feature: "image_generation", error: loggedError, success: false },
        });
      }
    } catch (logErr) {
      console.error("Failed to log image generation error:", logErr);
    }

    // Map known failures to readable codes and ALWAYS return CORS headers.
    const { code: error_code, message } = describeImageFailure(errMsg);
    return jsonResponse({ success: false, error_code, message }, 200);
  }
}
