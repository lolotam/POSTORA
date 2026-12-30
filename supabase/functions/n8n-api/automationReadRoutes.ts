import {
  agentConfigFailure,
  getAgentConfig,
  getAutomationHandlers,
  listAgentTools,
} from "../_shared/agentConfigOps.ts";
import {
  AGENT_GOALS,
  AGENT_RESPONSE_LENGTHS,
  AGENT_TONES,
} from "../_shared/agentBehavior.ts";
import {
  BUSINESS_INDUSTRIES,
  POLICY_KEYS,
} from "../_shared/businessProfileText.ts";
import { isEventProcedureKey, PROCEDURE_KEYS, TEMPLATES } from "../_shared/procedures/templates.ts";
import { listAutoReplies } from "../partner-api/v1/autoReplies.ts";
import { listConversationModes } from "../partner-api/v1/conversationModes.ts";
import {
  type CursorPosition,
  decodeCursor,
  encodeCursor,
  keysetFilter,
  LIMIT_DEFAULT,
  LIMIT_MAX,
  LIMIT_MIN,
  paginate,
  type PageRequest,
} from "../partner-api/v1/pagination.ts";
import { resolveOwnedAutomationContext, verifyOwnedActiveAccountId } from "./automationAuthority.ts";
import {
  errorRead,
  fetchAllPaged,
  okRead,
  parseBoundedPagination,
  refuseRead,
  toReadResponse,
  type ReadResult,
  type ReadSupabaseClient,
} from "./readRouteHelpers.ts";

const AI_AGENT_PLATFORMS = new Set(["whatsapp", "facebook", "instagram", "threads", "youtube"]);
const CONVERSATION_MODE_PLATFORMS = new Set(["whatsapp", "facebook", "instagram"]);
const AUTO_REPLY_PLATFORMS = new Set(["whatsapp", "facebook", "instagram"]);
const COMMENT_WORKFLOW_PLATFORMS = new Set(["facebook", "instagram", "threads", "youtube"]);
const KNOWLEDGE_STATUSES = new Set(["pending", "processing", "ready", "failed"]);
const BUSINESS_INDUSTRY_SET = new Set<string>(BUSINESS_INDUSTRIES);
const AGENT_TONE_SET = new Set<string>(AGENT_TONES);
const AGENT_RESPONSE_LENGTH_SET = new Set<string>(AGENT_RESPONSE_LENGTHS);
const AGENT_GOAL_SET = new Set<string>(AGENT_GOALS);
const PROCEDURE_PROMPT_FIELDS: Record<string, ReadonlySet<string>> = Object.fromEntries(
  PROCEDURE_KEYS.map((key) => [key, new Set(TEMPLATES[key].fields.map((f) => f.name))]),
);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function projectBusinessProfile(raw: unknown): Record<string, unknown> | null {
  const src = asRecord(raw);
  if (!src) return null;

  const projected: Record<string, unknown> = {};
  if (typeof src.industry === "string" && BUSINESS_INDUSTRY_SET.has(src.industry)) {
    projected.industry = src.industry;
  }
  if (typeof src.products === "string") {
    projected.products = src.products;
  }
  if (typeof src.notes === "string") {
    projected.notes = src.notes;
  }

  const rawPolicies = asRecord(src.policies);
  if (rawPolicies) {
    const policies: Record<string, string> = {};
    for (const key of POLICY_KEYS) {
      if (typeof rawPolicies[key] === "string") {
        policies[key] = rawPolicies[key] as string;
      }
    }
    projected.policies = policies;
  }

  if (Array.isArray(src.faqs)) {
    const faqs: Array<{ q: string; a: string }> = [];
    for (const item of src.faqs) {
      const entry = asRecord(item);
      if (!entry || typeof entry.q !== "string" || typeof entry.a !== "string") continue;
      faqs.push({ q: entry.q, a: entry.a });
    }
    projected.faqs = faqs;
  }

  return projected;
}

function projectProcedureSettings(
  procKey: string,
  rawProc: unknown,
): Record<string, unknown> | null {
  const src = asRecord(rawProc);
  if (!src) return null;

  const projected: Record<string, unknown> = {
    enabled: src.enabled === true,
    closing: typeof src.closing === "string" ? src.closing : "",
  };

  const allowedPrompts = PROCEDURE_PROMPT_FIELDS[procKey] ?? new Set<string>();
  const rawPrompts = asRecord(src.prompts);
  const prompts: Record<string, string> = {};
  if (rawPrompts) {
    for (const field of allowedPrompts) {
      if (typeof rawPrompts[field] === "string") {
        prompts[field] = rawPrompts[field] as string;
      }
    }
  }
  projected.prompts = prompts;

  if (procKey === "product_finder" && Array.isArray(src.questions)) {
    projected.questions = src.questions.filter((q): q is string => typeof q === "string");
  }
  if (procKey === "booking" && Array.isArray(src.services)) {
    projected.services = src.services.filter((s): s is string => typeof s === "string");
  }
  if (isEventProcedureKey(procKey) && typeof src.consent_attested_at === "string") {
    projected.consent_attested_at = src.consent_attested_at;
  }
  if (isEventProcedureKey(procKey) && typeof src.qr_risk_acknowledged_at === "string") {
    projected.qr_risk_acknowledged_at = src.qr_risk_acknowledged_at;
  }
  if (procKey === "review_request") {
    if (typeof src.delay_days === "number" && Number.isFinite(src.delay_days)) {
      projected.delay_days = src.delay_days;
    }
    if (typeof src.review_url === "string") {
      projected.review_url = src.review_url;
    }
  }

  return projected;
}

function projectAgentBehavior(raw: unknown): Record<string, unknown> | null {
  const src = asRecord(raw);
  if (!src) return null;

  const projected: Record<string, unknown> = {};
  if (typeof src.tone === "string" && AGENT_TONE_SET.has(src.tone)) {
    projected.tone = src.tone;
  }
  if (
    typeof src.response_length === "string" &&
    AGENT_RESPONSE_LENGTH_SET.has(src.response_length)
  ) {
    projected.response_length = src.response_length;
  }
  if (Array.isArray(src.goals)) {
    projected.goals = src.goals.filter(
      (g): g is string => typeof g === "string" && AGENT_GOAL_SET.has(g),
    );
  }
  if (typeof src.greeting === "string") {
    projected.greeting = src.greeting;
  }
  if (Array.isArray(src.instruction_blocks)) {
    const blocks: Array<{ title: string; body: string }> = [];
    for (const item of src.instruction_blocks) {
      const block = asRecord(item);
      if (!block || typeof block.title !== "string" || typeof block.body !== "string") continue;
      blocks.push({ title: block.title, body: block.body });
    }
    projected.instruction_blocks = blocks;
  }

  const rawProcedures = asRecord(src.procedures);
  if (rawProcedures) {
    const procedures: Record<string, unknown> = {};
    for (const key of PROCEDURE_KEYS) {
      if (key in rawProcedures && rawProcedures[key] !== undefined) {
        const proc = projectProcedureSettings(key, rawProcedures[key]);
        if (proc) procedures[key] = proc;
      }
    }
    projected.procedures = procedures;
  }

  return projected;
}

function parseKeysetLimit(url: URL): { ok: true; limit: number } | { ok: false; result: ReadResult } {
  let limit = LIMIT_DEFAULT;
  const rawLimit = url.searchParams.get("limit");
  if (rawLimit !== null) {
    const parsed = Number(rawLimit);
    if (rawLimit.trim() === "" || !Number.isInteger(parsed) || parsed < LIMIT_MIN || parsed > LIMIT_MAX) {
      return {
        ok: false,
        result: errorRead(400, "INVALID_REQUEST", `limit must be an integer between ${LIMIT_MIN} and ${LIMIT_MAX}.`),
      };
    }
    limit = parsed;
  }
  return { ok: true, limit };
}

function parseKeysetPage(url: URL): { ok: true; page: PageRequest } | { ok: false; result: ReadResult } {
  const limitRes = parseKeysetLimit(url);
  if (!limitRes.ok) return limitRes;

  const rawCursor = url.searchParams.get("cursor");
  let cursor = null;
  if (rawCursor !== null) {
    const trimmed = rawCursor.trim();
    cursor = trimmed.length > 0 ? decodeCursor(trimmed) : null;
    if (!cursor) {
      return {
        ok: false,
        result: errorRead(400, "INVALID_CURSOR", "cursor is invalid or malformed."),
      };
    }
  }

  return { ok: true, page: { limit: limitRes.limit, cursor } };
}

function validateWireCursorPosition(value: unknown): CursorPosition | null | "invalid" {
  if (value === null) return null;
  const obj = asRecord(value);
  if (!obj || typeof obj.t !== "string" || typeof obj.i !== "string") return "invalid";
  try {
    const roundtrip = decodeCursor(encodeCursor({ timestamp: obj.t, id: obj.i }));
    return roundtrip ?? "invalid";
  } catch {
    return "invalid";
  }
}

function encodeCompositeAutoReplyCursor(
  ar: CursorPosition | null,
  cw: CursorPosition | null,
): string | null {
  if (!ar && !cw) return null;
  const json = JSON.stringify({
    ar: ar ? { t: ar.timestamp, i: ar.id } : null,
    cw: cw ? { t: cw.timestamp, i: cw.id } : null,
  });
  return btoa(json).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

interface AutoReplyCursorState {
  runAr: boolean;
  arCursor: CursorPosition | null;
  runCw: boolean;
  cwCursor: CursorPosition | null;
}

function parseAutoReplyCursor(
  rawCursor: string | null,
  includeAutoReply: boolean,
  includeCommentWorkflow: boolean,
): { ok: true; state: AutoReplyCursorState } | { ok: false; result: ReadResult } {
  if (rawCursor === null) {
    return {
      ok: true,
      state: {
        runAr: includeAutoReply,
        arCursor: null,
        runCw: includeCommentWorkflow,
        cwCursor: null,
      },
    };
  }

  const trimmed = rawCursor.trim();
  if (!trimmed) {
    return { ok: false, result: errorRead(400, "INVALID_CURSOR", "cursor is invalid or malformed.") };
  }

  let parsed: unknown;
  try {
    const padded = trimmed.replaceAll("-", "+").replaceAll("_", "/");
    const json = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
    parsed = JSON.parse(json);
  } catch {
    return { ok: false, result: errorRead(400, "INVALID_CURSOR", "cursor is invalid or malformed.") };
  }

  const obj = asRecord(parsed);
  if (!obj) {
    return { ok: false, result: errorRead(400, "INVALID_CURSOR", "cursor is invalid or malformed.") };
  }

  if ("ar" in obj || "cw" in obj) {
    if (!("ar" in obj && "cw" in obj)) {
      return { ok: false, result: errorRead(400, "INVALID_CURSOR", "cursor is invalid or malformed.") };
    }
    const ar = validateWireCursorPosition(obj.ar);
    const cw = validateWireCursorPosition(obj.cw);
    if (ar === "invalid" || cw === "invalid" || (!ar && !cw)) {
      return { ok: false, result: errorRead(400, "INVALID_CURSOR", "cursor is invalid or malformed.") };
    }
    if ((ar !== null && !includeAutoReply) || (cw !== null && !includeCommentWorkflow)) {
      return {
        ok: false,
        result: errorRead(400, "INVALID_CURSOR", "cursor is not compatible with this rule_kind or platform."),
      };
    }
    return {
      ok: true,
      state: {
        runAr: includeAutoReply && ar !== null,
        arCursor: ar,
        runCw: includeCommentWorkflow && cw !== null,
        cwCursor: cw,
      },
    };
  }

  const single = decodeCursor(trimmed);
  if (!single) {
    return { ok: false, result: errorRead(400, "INVALID_CURSOR", "cursor is invalid or malformed.") };
  }

  if (includeAutoReply) {
    return {
      ok: true,
      state: {
        runAr: true,
        arCursor: single,
        runCw: includeCommentWorkflow,
        cwCursor: null,
      },
    };
  }

  return {
    ok: true,
    state: {
      runAr: false,
      arCursor: null,
      runCw: includeCommentWorkflow,
      cwCursor: single,
    },
  };
}

function mapAgentOpFailure(error: unknown): ReadResult {
  const known = agentConfigFailure(error);
  if (!known) {
    return errorRead(500, "INTERNAL_ERROR", "Unable to read automation settings.");
  }
  if (known.code === "resource_not_found") {
    return errorRead(404, "ACCOUNT_NOT_FOUND", "Social account not found or not owned by the authenticated user.");
  }
  if (known.code === "invalid_request") {
    return errorRead(known.status ?? 400, "INVALID_REQUEST", known.message);
  }
  return errorRead(500, "INTERNAL_ERROR", known.message);
}

function maskAdminPhoneNumbers(raw: unknown): { count: number; last_two_digits: string[] } {
  if (!Array.isArray(raw)) return { count: 0, last_two_digits: [] };
  const digits = raw
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((phone) => phone.trim().slice(-2));
  return {
    count: digits.length,
    last_two_digits: digits,
  };
}

function sanitizeAgentConfigRow(raw: Record<string, unknown> | null) {
  if (!raw) return null;
  return {
    id: String(raw.id),
    social_account_id: typeof raw.social_account_id === "string" ? raw.social_account_id : null,
    platform: String(raw.platform ?? ""),
    is_enabled: raw.is_enabled === true,
    default_mode: typeof raw.default_mode === "string" ? raw.default_mode : "ai_first",
    persona_instructions: typeof raw.persona_instructions === "string" ? raw.persona_instructions : null,
    business_profile_text: typeof raw.business_profile_text === "string" ? raw.business_profile_text : null,
    language_mode: typeof raw.language_mode === "string" ? raw.language_mode : "auto",
    model: typeof raw.model === "string" ? raw.model : null,
    fallback_model_1: typeof raw.fallback_model_1 === "string" ? raw.fallback_model_1 : null,
    fallback_model_2: typeof raw.fallback_model_2 === "string" ? raw.fallback_model_2 : null,
    temperature: typeof raw.temperature === "number" ? raw.temperature : null,
    admin_phone_numbers: maskAdminPhoneNumbers(raw.admin_phone_numbers),
    daily_message_cap: typeof raw.daily_message_cap === "number" ? raw.daily_message_cap : null,
    reply_cooldown_seconds: typeof raw.reply_cooldown_seconds === "number" ? raw.reply_cooldown_seconds : null,
    max_tool_iterations: typeof raw.max_tool_iterations === "number" ? raw.max_tool_iterations : null,
    handoff_on_request: raw.handoff_on_request === true,
    handoff_on_low_confidence: raw.handoff_on_low_confidence === true,
    business_profile: projectBusinessProfile(raw.business_profile),
    agent_behavior: projectAgentBehavior(raw.agent_behavior),
    escalation_timeout_minutes: typeof raw.escalation_timeout_minutes === "number"
      ? raw.escalation_timeout_minutes
      : null,
    web_search_enabled: raw.web_search_enabled === true,
    created_at: typeof raw.created_at === "string" ? raw.created_at : null,
    updated_at: typeof raw.updated_at === "string" ? raw.updated_at : null,
  };
}

export async function getAgentConfigForOwner(
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<ReadResult> {
  const route = "/api/v1/automation/agent";
  const platform = url.searchParams.get("platform")?.trim() ?? "";
  if (!AI_AGENT_PLATFORMS.has(platform)) {
    return await refuseRead(
      supabase,
      route,
      { userId },
      errorRead(400, "INVALID_PLATFORM", "platform must be one of whatsapp, facebook, instagram, threads, youtube."),
    );
  }

  const authority = await resolveOwnedAutomationContext(
    supabase,
    userId,
    route,
    platform,
    url.searchParams.get("account_id"),
  );
  if (!authority.ok) return authority.result;

  try {
    const result = await getAgentConfig(authority.ctx, authority.requestedAccountId);
    return okRead({
      account_id: result.account_id,
      config: sanitizeAgentConfigRow(result.config),
    });
  } catch (error) {
    const mapped = mapAgentOpFailure(error);
    if (mapped.status < 500) {
      await refuseRead(supabase, route, { userId, accountId: authority.requestedAccountId }, mapped);
    }
    return mapped;
  }
}

export async function listAgentToolsForOwner(
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<ReadResult> {
  const route = "/api/v1/automation/tools";
  const platform = url.searchParams.get("platform")?.trim() ?? "";
  if (!AI_AGENT_PLATFORMS.has(platform)) {
    return await refuseRead(
      supabase,
      route,
      { userId },
      errorRead(400, "INVALID_PLATFORM", "platform must be one of whatsapp, facebook, instagram, threads, youtube."),
    );
  }

  const page = parseKeysetPage(url);
  if (!page.ok) {
    return await refuseRead(supabase, route, { userId }, page.result);
  }

  const authority = await resolveOwnedAutomationContext(
    supabase,
    userId,
    route,
    platform,
    url.searchParams.get("account_id"),
  );
  if (!authority.ok) return authority.result;

  try {
    const result = await listAgentTools(authority.ctx, authority.requestedAccountId, page.page);
    const tools = (result.data ?? []).map((row: Record<string, unknown>) => ({
      name: String(row.name ?? ""),
      type: String(row.connector_type ?? row.tool_type ?? "custom_rest"),
    }));
    return okRead({
      tools,
      next_cursor: result.next_cursor ?? null,
    });
  } catch (error) {
    const mapped = mapAgentOpFailure(error);
    if (mapped.status < 500) {
      await refuseRead(supabase, route, { userId, accountId: authority.requestedAccountId }, mapped);
    }
    return mapped;
  }
}

export async function listConversationModesForOwner(
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<ReadResult> {
  const route = "/api/v1/automation/conversation-modes";
  const platform = url.searchParams.get("platform")?.trim() ?? "";
  if (!CONVERSATION_MODE_PLATFORMS.has(platform)) {
    return await refuseRead(
      supabase,
      route,
      { userId },
      errorRead(400, "INVALID_PLATFORM", "platform must be one of whatsapp, facebook, instagram."),
    );
  }

  const page = parseKeysetPage(url);
  if (!page.ok) {
    return await refuseRead(supabase, route, { userId }, page.result);
  }

  const authority = await resolveOwnedAutomationContext(
    supabase,
    userId,
    route,
    platform,
    url.searchParams.get("account_id"),
  );
  if (!authority.ok) return authority.result;

  const targetAccountIds = authority.requestedAccountId
    ? [authority.requestedAccountId]
    : authority.ctx.accountIds;
  if (targetAccountIds.length === 0) {
    return okRead({ modes: [], next_cursor: null });
  }

  try {
    const result = await listConversationModes(
      authority.ctx,
      targetAccountIds,
      page.page,
      {
        activeOnly: true,
        ownerUserId: userId,
        workspaceIds: authority.accountWorkspaceIds,
        allowNullWorkspace: authority.hasNullWorkspace,
      },
    );
    return okRead({
      modes: result.data,
      next_cursor: result.next_cursor ?? null,
    });
  } catch (error) {
    const mapped = mapAgentOpFailure(error);
    if (mapped.status < 500) {
      await refuseRead(supabase, route, { userId, accountId: authority.requestedAccountId }, mapped);
    }
    return mapped;
  }
}

export async function listAutoReplyRulesForOwner(
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<ReadResult> {
  const route = "/api/v1/automation/auto-replies";
  const platform = url.searchParams.get("platform")?.trim() ?? "";
  if (!AI_AGENT_PLATFORMS.has(platform)) {
    return await refuseRead(
      supabase,
      route,
      { userId },
      errorRead(400, "INVALID_PLATFORM", "platform must be one of whatsapp, facebook, instagram, threads, youtube."),
    );
  }

  const ruleKind = (url.searchParams.get("rule_kind")?.trim() || "all");
  if (!["all", "auto_reply", "comment_workflow"].includes(ruleKind)) {
    return await refuseRead(
      supabase,
      route,
      { userId },
      errorRead(400, "INVALID_REQUEST", "rule_kind must be one of all, auto_reply, comment_workflow."),
    );
  }

  if (ruleKind === "auto_reply" && !AUTO_REPLY_PLATFORMS.has(platform)) {
    return await refuseRead(
      supabase,
      route,
      { userId },
      errorRead(400, "INVALID_PLATFORM", "Away/keyword auto-reply rules are only supported on whatsapp, facebook, instagram."),
    );
  }
  if (ruleKind === "comment_workflow" && !COMMENT_WORKFLOW_PLATFORMS.has(platform)) {
    return await refuseRead(
      supabase,
      route,
      { userId },
      errorRead(400, "INVALID_PLATFORM", "Comment workflow rules are only supported on facebook, instagram, threads, youtube."),
    );
  }

  const limitRes = parseKeysetLimit(url);
  if (!limitRes.ok) {
    return await refuseRead(supabase, route, { userId }, limitRes.result);
  }
  const pageLimit = limitRes.limit;

  const includeAutoReply = (ruleKind === "all" || ruleKind === "auto_reply") && AUTO_REPLY_PLATFORMS.has(platform);
  const includeCommentWorkflow = (ruleKind === "all" || ruleKind === "comment_workflow") &&
    COMMENT_WORKFLOW_PLATFORMS.has(platform);

  const cursorRes = parseAutoReplyCursor(
    url.searchParams.get("cursor"),
    includeAutoReply,
    includeCommentWorkflow,
  );
  if (!cursorRes.ok) {
    return await refuseRead(supabase, route, { userId }, cursorRes.result);
  }
  const cursorState = cursorRes.state;

  const authority = await resolveOwnedAutomationContext(
    supabase,
    userId,
    route,
    platform,
    url.searchParams.get("account_id"),
  );
  if (!authority.ok) return authority.result;

  if (authority.ctx.accountIds.length === 0 || !authority.anchorAccount) {
    return okRead({
      auto_reply_rules: [],
      comment_workflow_rules: [],
      next_cursor: null,
    });
  }

  let autoReplyRules: Array<Record<string, unknown>> = [];
  let nextArCursor: CursorPosition | null = null;
  if (cursorState.runAr) {
    try {
      const autoReplyRes = await listAutoReplies(
        authority.anchorAccount.ctx,
        authority.anchorAccount.id,
        { limit: pageLimit, cursor: cursorState.arCursor },
      );
      autoReplyRules = autoReplyRes.data;
      nextArCursor = autoReplyRes.next_cursor ? decodeCursor(autoReplyRes.next_cursor) : null;
    } catch (error) {
      const mapped = mapAgentOpFailure(error);
      if (mapped.status < 500) {
        await refuseRead(supabase, route, { userId, accountId: authority.requestedAccountId }, mapped);
      }
      return mapped;
    }
  }

  let commentWorkflowRules: Array<Record<string, unknown>> = [];
  let nextCwCursor: CursorPosition | null = null;
  if (cursorState.runCw) {
    const targetAccountIds = authority.requestedAccountId
      ? [authority.requestedAccountId]
      : authority.ctx.accountIds;

    let cwQuery = supabase
      .from("comment_workflow_rules")
      .select(
        "id, social_account_id, platform, name, is_active, match_type, keywords, public_replies, dm_message, media_file_id, target_post_id, send_once_per_user, created_at, updated_at",
      )
      .eq("user_id", userId)
      .eq("platform", platform)
      .in("social_account_id", targetAccountIds)
      .not("created_at", "is", null);

    if (cursorState.cwCursor) {
      cwQuery = cwQuery.or(keysetFilter("created_at", cursorState.cwCursor));
    }

    const { data: cwRows, error: cwError } = await cwQuery
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(pageLimit + 1);

    if (cwError) {
      console.error("[n8n-api] comment_workflow_rules read failed:", cwError.message);
      return errorRead(500, "INTERNAL_ERROR", "Unable to read comment workflow rules.");
    }

    const { page: cwPage, nextCursor: cwNextEncoded } = paginate(
      Array.isArray(cwRows) ? cwRows : [],
      pageLimit,
      (row) => ({ timestamp: String(row.created_at), id: String(row.id) }),
    );
    nextCwCursor = cwNextEncoded ? decodeCursor(cwNextEncoded) : null;

    commentWorkflowRules = cwPage.map((row: Record<string, unknown>) => ({
      id: String(row.id),
      social_account_id: String(row.social_account_id),
      platform: String(row.platform ?? platform),
      name: String(row.name ?? ""),
      is_active: row.is_active === true,
      match_type: String(row.match_type ?? ""),
      keywords: Array.isArray(row.keywords) ? row.keywords : [],
      public_replies: Array.isArray(row.public_replies) ? row.public_replies : [],
      dm_message: typeof row.dm_message === "string" ? row.dm_message : null,
      media_file_id: typeof row.media_file_id === "string" ? row.media_file_id : null,
      target_post_id: typeof row.target_post_id === "string" ? row.target_post_id : null,
      send_once_per_user: row.send_once_per_user === true,
      created_at: typeof row.created_at === "string" ? row.created_at : null,
      updated_at: typeof row.updated_at === "string" ? row.updated_at : null,
    }));
  }

  let nextCursor: string | null = null;
  if (includeAutoReply && includeCommentWorkflow) {
    nextCursor = encodeCompositeAutoReplyCursor(nextArCursor, nextCwCursor);
  } else if (nextArCursor) {
    nextCursor = encodeCursor(nextArCursor);
  } else if (nextCwCursor) {
    nextCursor = encodeCursor(nextCwCursor);
  }

  return okRead({
    auto_reply_rules: autoReplyRules,
    comment_workflow_rules: commentWorkflowRules,
    next_cursor: nextCursor,
  });
}

export async function getAutomationHandlersForOwner(
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<ReadResult> {
  const route = "/api/v1/automation/handlers";
  const platform = url.searchParams.get("platform")?.trim() ?? "";
  if (!AI_AGENT_PLATFORMS.has(platform)) {
    return await refuseRead(
      supabase,
      route,
      { userId },
      errorRead(400, "INVALID_PLATFORM", "platform must be one of whatsapp, facebook, instagram, threads, youtube."),
    );
  }

  const authority = await resolveOwnedAutomationContext(
    supabase,
    userId,
    route,
    platform,
    url.searchParams.get("account_id"),
  );
  if (!authority.ok) return authority.result;

  try {
    const handlers = await getAutomationHandlers(authority.ctx, authority.requestedAccountId);
    return okRead({
      account_id: handlers.account_id,
      platform: handlers.platform,
      automation_handler: handlers.automation_handler,
      comment_automation_handler: handlers.comment_automation_handler,
      media_understanding: handlers.media_understanding,
    });
  } catch (error) {
    const mapped = mapAgentOpFailure(error);
    if (mapped.status < 500) {
      await refuseRead(supabase, route, { userId, accountId: authority.requestedAccountId }, mapped);
    }
    return mapped;
  }
}

export async function listKnowledgeSourcesForOwner(
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<ReadResult> {
  const route = "/api/v1/automation/knowledge-sources";
  const paging = parseBoundedPagination(url, 50, 100);
  if (!paging.ok) {
    return await refuseRead(supabase, route, { userId }, paging.result);
  }

  const statusFilter = url.searchParams.get("status")?.trim() || null;
  if (statusFilter !== null && !KNOWLEDGE_STATUSES.has(statusFilter)) {
    return await refuseRead(
      supabase,
      route,
      { userId },
      errorRead(400, "INVALID_REQUEST", "status must be one of pending, processing, ready, failed."),
    );
  }

  const rawAccountId = url.searchParams.get("account_id");
  let linkedSourceIds: string[] | null = null;
  if (rawAccountId !== null) {
    const verified = await verifyOwnedActiveAccountId(supabase, userId, route, rawAccountId);
    if (!verified.ok) return verified.result;

    const { rows: linkRows, error: linkError } = await fetchAllPaged(() =>
      supabase
        .from("ai_knowledge_source_accounts")
        .select("source_id")
        .eq("social_account_id", verified.accountId)
        .order("source_id", { ascending: true })
    );
    if (linkError) {
      console.error("[n8n-api] list knowledge source links failed:", linkError.message);
      return errorRead(500, "INTERNAL_ERROR", "Unable to read knowledge source account links.");
    }
    linkedSourceIds = Array.from(
      new Set(
        linkRows
          .map((row) => row.source_id)
          .filter((id): id is string => typeof id === "string" && /^[A-Za-z0-9-]+$/.test(id)),
      ),
    );
  }

  // Never select file_path, error, metadata, or chunk content.
  const buildBaseQuery = () => {
    let query = supabase
      .from("ai_knowledge_sources")
      .select("id, file_name, source_type, status, visibility, chunk_count, created_at, updated_at")
      .eq("user_id", userId);
    if (statusFilter) {
      query = query.eq("status", statusFilter);
    }
    return query;
  };

  let sliceRows: Array<Record<string, unknown>> = [];
  if (linkedSourceIds === null || linkedSourceIds.length <= 100) {
    let query = buildBaseQuery();
    if (linkedSourceIds !== null) {
      if (linkedSourceIds.length === 0) {
        query = query.eq("visibility", "shared");
      } else {
        query = query.or(`visibility.eq.shared,id.in.(${linkedSourceIds.join(",")})`);
      }
    }
    const { data, error } = await query
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(paging.offset, paging.offset + paging.limit);

    if (error) {
      console.error("[n8n-api] list knowledge sources failed:", error.message);
      return errorRead(500, "INTERNAL_ERROR", "Failed to list knowledge sources.");
    }
    sliceRows = Array.isArray(data) ? data : [];
  } else {
    const linkedSet = new Set(linkedSourceIds);
    const matched: Array<Record<string, unknown>> = [];
    const targetCount = paging.offset + paging.limit + 1;
    const batchSize = 500;
    const maxPages = 250;
    let from = 0;
    let reachedEnd = false;

    for (let page = 0; page < maxPages && matched.length < targetCount; page++) {
      const { data, error } = await buildBaseQuery()
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, from + batchSize - 1);

      if (error) {
        console.error("[n8n-api] list knowledge sources failed:", error.message);
        return errorRead(500, "INTERNAL_ERROR", "Failed to list knowledge sources.");
      }

      const batch = Array.isArray(data) ? data : [];
      if (batch.length === 0) {
        reachedEnd = true;
        break;
      }
      from += batch.length;

      for (const row of batch) {
        if (row.visibility === "shared" || (typeof row.id === "string" && linkedSet.has(row.id))) {
          matched.push(row);
          if (matched.length >= targetCount) break;
        }
      }
    }

    if (matched.length < targetCount && !reachedEnd) {
      const { data: probeData, error: probeError } = await buildBaseQuery()
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, from);

      if (probeError) {
        console.error("[n8n-api] list knowledge sources probe failed:", probeError.message);
        return errorRead(500, "INTERNAL_ERROR", "Failed to list knowledge sources.");
      }
      if (Array.isArray(probeData) && probeData.length > 0) {
        console.error("[n8n-api] list knowledge sources exceeded scan budget");
        return errorRead(500, "INTERNAL_ERROR", "Failed to list knowledge sources.");
      }
    }

    sliceRows = matched.slice(paging.offset, targetCount);
  }

  const hasMore = sliceRows.length > paging.limit;
  const sources = sliceRows.slice(0, paging.limit).map((row) => ({
    id: String(row.id),
    name: typeof row.file_name === "string" ? row.file_name : "",
    source_type: typeof row.source_type === "string" ? row.source_type : null,
    status: String(row.status ?? ""),
    visibility: row.visibility === "restricted" ? "restricted" : "shared",
    chunk_count: typeof row.chunk_count === "number" ? row.chunk_count : 0,
    created_at: typeof row.created_at === "string" ? row.created_at : null,
    updated_at: typeof row.updated_at === "string" ? row.updated_at : null,
  }));

  return okRead({
    limit: paging.limit,
    offset: paging.offset,
    has_more: hasMore,
    sources,
  });
}

export async function handleGetAgentConfig(
  req: Request,
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await getAgentConfigForOwner(supabase, userId, url));
}

export async function handleListAgentTools(
  req: Request,
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await listAgentToolsForOwner(supabase, userId, url));
}

export async function handleListConversationModes(
  req: Request,
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await listConversationModesForOwner(supabase, userId, url));
}

export async function handleListAutoReplyRules(
  req: Request,
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await listAutoReplyRulesForOwner(supabase, userId, url));
}

export async function handleGetAutomationHandlers(
  req: Request,
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await getAutomationHandlersForOwner(supabase, userId, url));
}

export async function handleListKnowledgeSources(
  req: Request,
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await listKnowledgeSourcesForOwner(supabase, userId, url));
}
