import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { z } from "npm:zod@3.23.8";
import { authenticateCaller } from "../_shared/auth-helper.ts";
import { runInBackground } from "../_shared/background.ts";
import { handleRestrictedCorsOptions, restrictedJsonResponse } from "../_shared/cors.ts";
import { sanitizeErrorMessage } from "../_shared/errorSanitizer.ts";
import { type EnqueueDependencies, readFailedKickPostStatus, refusalRow, run, STALE_PROCESSING_THRESHOLD_MINUTES } from "./run.ts";

// A missing stamp must never turn a guarded kick into process-post's legacy unconditional claim.
const RequestStampSchema = z.string().datetime({ offset: true });
const RetryResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("accepted"), requested_at: RequestStampSchema,
    account_ids: z.array(z.string().uuid()).min(1), platforms: z.array(z.string().min(1)).min(1),
  }),
  z.object({
    status: z.literal("refused"),
    reason: z.enum(["not_found", "not_retryable", "no_targets", "invalid_media", "tiktok_daily_cap"]),
    // The quota of the refusal, when the database sent one. It is passed
    // through untouched: the browser shows the customer the limit it reached,
    // and the database is the only one that knows it.
    quota: z.record(z.unknown()).nullish(),
  }),
]);

export interface HttpDependencies extends EnqueueDependencies {
  authenticate(req: Request): Promise<{ userId: string }>;
}

export function createDependencies(): HttpDependencies {
  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const admin = createClient(url, serviceRoleKey);
  const logRefusal: EnqueueDependencies["logRefusal"] = async (row) => {
    try {
      const { error } = await admin.from("system_logs").insert(row);
      if (error) console.error("[enqueue-post-publish] log write failed:", sanitizeErrorMessage(error));
    } catch (error) {
      console.error("[enqueue-post-publish] log write failed:", sanitizeErrorMessage(error));
    }
  };
  const readPostStatus: EnqueueDependencies["readPostStatus"] = async (postId, userId, signal) => {
    const query = admin.from("posts").select("status").eq("id", postId).eq("user_id", userId);
    if (signal) query.abortSignal(signal);
    const { data, error } = await query.maybeSingle();
    if (error) throw error;
    return data?.status ?? null;
  };
  return {
    authenticate: (req) => authenticateCaller(req),
    logRefusal,
    requestStoryRetry: async (postId, resultId, userId) => {
      const { data, error } = await admin.rpc("retry_instagram_story", { p_post_id: postId, p_result_id: resultId, p_user_id: userId });
      if (error) throw error;
      return data === true;
    },
    readPublishRequest: async (postId, userId) => {
      const { data, error } = await admin.from("posts")
        .select("status, source, publish_requested_at, metadata")
        .eq("id", postId)
        .eq("user_id", userId)
        .maybeSingle();
      if (error) throw error;
      const stamp = data?.publish_requested_at;
      if (typeof stamp !== "string" || !RequestStampSchema.safeParse(stamp).success) return null;
      const metadata = (data?.metadata ?? {}) as Record<string, unknown>;
      const retry = (metadata.retry_request ?? {}) as Record<string, unknown>;
      return {
        stamp,
        status: String(data?.status ?? ""),
        source: typeof data?.source === "string" ? data.source : null,
        isRetry: retry.requested_at === stamp,
      };
    },
    requestImmediatePublish: async (postId, userId) => {
      const { data, error } = await admin.rpc("request_immediate_publish", { p_post_id: postId, p_user_id: userId });
      if (error) throw error;
      return RequestStampSchema.nullable().parse(data);
    },
    requestPostRetry: async (postId, userId, accountIds, replacementMediaIds) => {
      const args = { p_post_id: postId, p_user_id: userId, ...(accountIds ? { p_account_ids: accountIds } : {}) };
      const { data, error } = replacementMediaIds
        ? await admin.rpc("request_post_retry_with_media", { ...args, p_media_ids: replacementMediaIds })
        : await admin.rpc("request_post_retry", args);
      if (error) throw error;
      return RetryResultSchema.parse(data);
    },
    readPostStatus,
    kick: async (payload, callerId) => {
      await runInBackground("kick process-post", async () => {
        let status: number | null = null;
        try {
          const response = await fetch(`${url}/functions/v1/process-post`, {
            method: "POST",
            headers: { Authorization: `Bearer ${serviceRoleKey}`, "Content-Type": "application/json" },
            body: JSON.stringify(payload), signal: AbortSignal.timeout(150_000),
          });
          status = response.status;
          await response.text();
          // A 409 is not logged as a failed kick: most 409s are a claim refusal
          // (the post was rescheduled or another run owns it), but process-post
          // also answers 409 for an uncertain Threads outcome or a run that was
          // superseded mid-publish; those are reported by process-post itself,
          // not here. A 503 means the worker is stopping and the post stays
          // claimable. Every other non-OK answer is a failed kick, including the
          // 500 process-post returns when it fails after it claimed the post. A
          // 409 or 503 whose body cannot be read is logged as a failed kick too,
          // because the read throws before this check.
          // Nothing retries the kick itself: a post the scheduler still sees as
          // pending is picked up again, and an already claimed post waits for
          // the stale-post sweeper.
          if (response.ok || status === 409 || status === 503) return;
        } catch {
          // No raw network error or response body enters logs: it can carry credentials.
        }
        // Read the post row only after the failure, scoped to its verified
        // owner: the HTTP status alone cannot say whether the scheduler can
        // still select this post. The read is bounded and never throws.
        const postStatus = await readFailedKickPostStatus({ readPostStatus }, payload.post_id, callerId);
        await logRefusal(refusalRow("publish_kick_failed", null, {
          post_id: payload.post_id,
          status,
          post_status: postStatus,
          stale_processing_threshold_minutes: STALE_PROCESSING_THRESHOLD_MINUTES,
        }));
      });
    },
  };
}

export async function handleRequest(req: Request, createDeps: () => HttpDependencies = createDependencies): Promise<Response> {
  if (req.method === "OPTIONS") return handleRestrictedCorsOptions(req);
  const deps = createDeps();
  if (req.method !== "POST") {
    await deps.logRefusal(refusalRow("method_not_allowed", null));
    return restrictedJsonResponse(req, { error: sanitizeErrorMessage("Invalid request method") }, 405);
  }
  let callerId: string;
  try {
    ({ userId: callerId } = await deps.authenticate(req));
  } catch {
    await deps.logRefusal(refusalRow("unauthorized", null));
    return restrictedJsonResponse(req, { error: sanitizeErrorMessage("Unauthorized") }, 401);
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    await deps.logRefusal(refusalRow("invalid_request", callerId));
    return restrictedJsonResponse(req, { error: sanitizeErrorMessage("Invalid request") }, 400);
  }
  const response = await run(deps, { callerId, body });
  return restrictedJsonResponse(req, response.body, response.status);
}

if (import.meta.main) Deno.serve((req) => handleRequest(req));
