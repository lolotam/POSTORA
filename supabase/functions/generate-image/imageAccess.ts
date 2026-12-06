/**
 * The admission contract of the generate-image handler.
 *
 * One SQL transaction decides whether a Postora-paid generation may start
 * (Migration A). The handler only reads that answer, so the plan windows and
 * the Free lifetime trial are never checked twice, nor checked differently by
 * two code paths.
 */
import { corsHeaders, jsonResponse } from "../_shared/cors.ts";

/** How a generation ended, for the refund rule. */
export type GenerationKind =
  | "succeeded"
  | "refused"
  | "outcome_unknown"
  | "failed"
  | "lease_lost"
  | "threw";

export interface TrialInfo {
  limit: number;
  used: number;
  remaining: number;
}

export type Admission =
  | {
    outcome: "admitted";
    admissionId: string;
    jobId: string | null;
    accessMode: string;
    planSlug: string;
    limitHour: number | null;
    limitDay: number | null;
    remainingHour: number | null;
    remainingDay: number | null;
    trial: TrialInfo | null;
  }
  | {
    outcome: "replayed";
    admissionId: string;
    jobId: string | null;
    accessMode: string;
    state: string;
  }
  | { outcome: "trial_exhausted"; trialLimit: number; trialUsed: number }
  | {
    outcome: "rate_limited";
    blockReason: string;
    limitHour: number;
    limitDay: number;
    remainingHour: number;
    remainingDay: number;
    retryAfterSeconds: number;
  };

const asInt = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const asText = (value: unknown): string | null =>
  typeof value === "string" && value ? value : null;

function parseTrial(raw: unknown): TrialInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const limit = asInt(row.limit);
  const used = asInt(row.used);
  const remaining = asInt(row.remaining);
  if (limit === null || used === null || remaining === null) return null;
  return { limit, used, remaining };
}

/**
 * Read the admission RPC's answer.
 *
 * A malformed answer is null, and the caller fails closed: nothing runs when
 * the server cannot say whether the request may start.
 */
export function parseAdmission(raw: unknown): Admission | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;

  if (row.outcome === "admitted") {
    const admissionId = asText(row.admission_id);
    if (!admissionId) return null;
    return {
      outcome: "admitted",
      admissionId,
      jobId: asText(row.job_id),
      accessMode: asText(row.access_mode) ?? "unknown",
      planSlug: asText(row.plan_slug) ?? "unknown",
      limitHour: asInt(row.limit_hour),
      limitDay: asInt(row.limit_day),
      remainingHour: asInt(row.remaining_hour),
      remainingDay: asInt(row.remaining_day),
      trial: parseTrial(row.trial),
    };
  }
  if (row.outcome === "replayed") {
    const admissionId = asText(row.admission_id);
    if (!admissionId) return null;
    return {
      outcome: "replayed",
      admissionId,
      jobId: asText(row.job_id),
      accessMode: asText(row.access_mode) ?? "unknown",
      state: asText(row.state) ?? "reserved",
    };
  }
  if (row.outcome === "trial_exhausted") {
    const trialLimit = asInt(row.trial_limit);
    const trialUsed = asInt(row.trial_used);
    if (trialLimit === null || trialUsed === null) return null;
    return { outcome: "trial_exhausted", trialLimit, trialUsed };
  }
  if (row.outcome === "rate_limited") {
    const limitHour = asInt(row.limit_hour);
    const limitDay = asInt(row.limit_day);
    const retryAfterSeconds = asInt(row.retry_after_seconds);
    if (limitHour === null || limitDay === null || retryAfterSeconds === null) return null;
    return {
      outcome: "rate_limited",
      blockReason: asText(row.block_reason) ?? "hourly",
      limitHour,
      limitDay,
      remainingHour: asInt(row.remaining_hour) ?? 0,
      remainingDay: asInt(row.remaining_day) ?? 0,
      retryAfterSeconds,
    };
  }
  return null;
}

/**
 * Whether a finished generation gives its trial unit back.
 *
 * A refusal and a definite failure are refunds; an unknown outcome is not
 * (the provider may have been billed). Nothing that was never dispatched is
 * ever billed, so it is always refunded.
 */
export function refundsTrial(kind: GenerationKind, dispatched: boolean): boolean {
  if (kind === "succeeded") return false;
  if (!dispatched) return true;
  return kind === "refused" || kind === "failed";
}

/** The rate-limit headers today's clients read. */
export function rateLimitHeaders(admission: Admission | null): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!admission) return headers;
  if (admission.outcome === "admitted") {
    if (admission.limitHour !== null) headers["X-RateLimit-Limit-Hour"] = String(admission.limitHour);
    if (admission.limitDay !== null) headers["X-RateLimit-Limit-Day"] = String(admission.limitDay);
    if (admission.remainingHour !== null) {
      headers["X-RateLimit-Remaining-Hour"] = String(admission.remainingHour);
    }
    if (admission.remainingDay !== null) {
      headers["X-RateLimit-Remaining-Day"] = String(admission.remainingDay);
    }
  } else if (admission.outcome === "rate_limited") {
    headers["X-RateLimit-Limit-Hour"] = String(admission.limitHour);
    headers["X-RateLimit-Limit-Day"] = String(admission.limitDay);
    headers["X-RateLimit-Remaining-Hour"] = String(admission.remainingHour);
    headers["X-RateLimit-Remaining-Day"] = String(admission.remainingDay);
    headers["Retry-After"] = String(admission.retryAfterSeconds);
  }
  return headers;
}

/** The server could not say whether the request may start: nothing ran. */
export function admissionUnavailableResponse(): Response {
  return jsonResponse(
    {
      success: false,
      error_code: "ai_admission_unavailable",
      message: "Image generation is temporarily unavailable. Please try again.",
    },
    503,
  );
}

/** The Free lifetime trial is used up: the upgrade path is the only way on. */
export function trialExhaustedResponse(admission: Extract<Admission, { outcome: "trial_exhausted" }>): Response {
  return jsonResponse(
    {
      success: false,
      error_code: "ai_image_trial_exhausted",
      message: "You have used all of your free AI images. Upgrade to keep generating images.",
      upgrade_url: "/pricing",
      trial: { limit: admission.trialLimit, used: admission.trialUsed, remaining: 0 },
    },
    403,
  );
}

/** The plan window is closed. It carries no upgrade path: it opens again. */
export function rateLimitedResponse(admission: Extract<Admission, { outcome: "rate_limited" }>): Response {
  return new Response(
    JSON.stringify({
      error: "Rate limit exceeded",
      error_code: "ai_rate_limited",
      message: "You have reached your image generation limit. Try again shortly.",
      block_reason: admission.blockReason,
      retry_after_seconds: admission.retryAfterSeconds,
      remainingHour: admission.remainingHour,
      remainingDay: admission.remainingDay,
    }),
    {
      status: 429,
      headers: { ...corsHeaders, "Content-Type": "application/json", ...rateLimitHeaders(admission) },
    },
  );
}

/** The same request id was already admitted. */
export function duplicateRequestResponse(): Response {
  return jsonResponse(
    {
      success: false,
      error_code: "ai_duplicate_request",
      message: "This request was already submitted.",
    },
    409,
  );
}

/** The user asked for their own account, but has none connected. */
export function byoNotConnectedResponse(message: string): Response {
  return jsonResponse({ success: false, error_code: "ai_byo_not_connected", message }, 409);
}

/** The own-account request named no model. */
export function modelRequiredResponse(): Response {
  return jsonResponse(
    {
      success: false,
      error_code: "ai_model_required",
      message: "Pick a model from your own Higgsfield account.",
    },
    400,
  );
}

/** The own-account request named a model the account does not offer. */
export function modelNotAvailableResponse(): Response {
  return jsonResponse(
    {
      success: false,
      error_code: "ai_model_not_available",
      message: "That model is not available in your Higgsfield account.",
    },
    400,
  );
}

/**
 * The request id could not be reserved.
 *
 * The own-account path refuses to run without a reservation: running
 * anyway is what let two concurrent attempts pay the user's own account
 * twice.
 */
export function byoReservationUnavailableResponse(): Response {
  return jsonResponse(
    {
      success: false,
      error_code: "ai_reservation_unavailable",
      message: "Image generation is temporarily unavailable. Please try again.",
    },
    503,
  );
}

/** The own-account rate limit is closed. */
export function byoRateLimitedResponse(message: string): Response {
  return jsonResponse({ success: false, error_code: "ai_rate_limited", message }, 429);
}
