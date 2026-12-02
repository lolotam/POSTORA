import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { redactProviderError, sanitizeErrorCode } from "../_shared/ai-routing-errors.ts";
import { callOAuthTier, type OAuthChainDeps } from "../_shared/aiOAuth/chainTier.ts";
import { raceSignal } from "../_shared/aiOAuth/piCall.ts";
import { completionFailure } from "./logic.ts";

export class AgentOAuthRefusal extends Error {
  constructor(
    readonly code: string,
    readonly detail?: string,
    readonly upstreamStatus?: number,
    readonly upstreamCode?: string,
  ) {
    super(code);
  }
}

async function readHttpErrorDetail(response: Response): Promise<{
  detail?: string;
  upstreamStatus?: number;
  upstreamCode?: string;
}> {
  const raw = await response.text().catch(() => "");
  let detail: string | undefined;
  let upstreamStatus = response.status;
  let upstreamCode: string | undefined;
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown; code?: unknown; status?: unknown } };
    if (typeof parsed.error?.message === "string" && parsed.error.message.trim()) {
      detail = parsed.error.message.trim();
    }
    if (typeof parsed.error?.code === "string" && parsed.error.code.trim()) {
      upstreamCode = sanitizeErrorCode(parsed.error.code);
    }
    if (typeof parsed.error?.status === "number") {
      upstreamStatus = parsed.error.status;
    }
  } catch {
    if (raw.trim()) detail = raw.trim();
  }
  return {
    detail: detail ? redactProviderError(detail, "", 300) : undefined,
    upstreamStatus,
    upstreamCode,
  };
}

/** Auth dispatch has no dependency on endpoint or API-key resolution. */
export async function agentOAuthCompletion(admin: SupabaseClient | undefined, tier: { provider: string; model: string },
  payload: Record<string, unknown>, timeoutMs: number, deps?: OAuthChainDeps, outerSignal?: AbortSignal): Promise<unknown> {
  const signal = outerSignal ? AbortSignal.any([outerSignal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  try {
    const result = await raceSignal(callOAuthTier(admin, tier, payload, timeoutMs, { ...deps, requireTools: true }, signal), signal);
    if ("error" in result) {
      throw new AgentOAuthRefusal(result.error, result.detail, result.upstreamStatus, result.upstreamCode);
    }
    if (!result.response.ok) {
      const info = await readHttpErrorDetail(result.response);
      throw new AgentOAuthRefusal(`oauth_http_${result.response.status}`, info.detail, info.upstreamStatus, info.upstreamCode);
    }
    const body: unknown = await raceSignal(result.response.json(), signal);
    const failure = completionFailure(body);
    if (failure) {
      throw new AgentOAuthRefusal("oauth_response_invalid", typeof failure === "string" ? failure : "completion envelope invalid");
    }
    return body;
  } catch (cause) {
    if (cause instanceof AgentOAuthRefusal) throw cause;
    throw new AgentOAuthRefusal(
      signal.aborted ? "oauth_request_timeout" : "oauth_configuration_read_failed",
      cause instanceof Error ? redactProviderError(cause.message, "", 300) : undefined,
    );
  }
}
