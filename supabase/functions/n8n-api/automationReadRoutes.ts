import {
  agentConfigFailure,
  getAgentConfig,
  getAutomationHandlers,
  listAgentTools,
} from "../_shared/agentConfigOps.ts";
import { listAutoReplies } from "../partner-api/v1/autoReplies.ts";
import { listConversationModes } from "../partner-api/v1/conversationModes.ts";
import { decodeCursor, LIMIT_DEFAULT, LIMIT_MAX, LIMIT_MIN, type PageRequest } from "../partner-api/v1/pagination.ts";
import { resolveOwnedAutomationContext, verifyOwnedActiveAccountId } from "./automationAuthority.ts";
import {
  errorRead,
  okRead,
  parseBoundedPagination,
  refuseRead,
  toReadResponse,
  type ReadResult,
} from "./readRouteHelpers.ts";

const AI_AGENT_PLATFORMS = new Set(["whatsapp", "facebook", "instagram", "threads", "youtube"]);
const CONVERSATION_MODE_PLATFORMS = new Set(["whatsapp", "facebook", "instagram"]);
const AUTO_REPLY_PLATFORMS = new Set(["whatsapp", "facebook", "instagram"]);
const COMMENT_WORKFLOW_PLATFORMS = new Set(["facebook", "instagram", "threads", "youtube"]);
const KNOWLEDGE_STATUSES = new Set(["pending", "processing", "ready", "failed"]);

function parseKeysetPage(url: URL): { ok: true; page: PageRequest } | { ok: false; result: ReadResult } {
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

  const rawCursor = url.searchParams.get("cursor");
  let cursor = null;
  if (rawCursor !== null && rawCursor.trim().length > 0) {
    cursor = decodeCursor(rawCursor.trim());
    if (!cursor) {
      return {
        ok: false,
        result: errorRead(400, "INVALID_CURSOR", "cursor is invalid or malformed."),
      };
    }
  }

  return { ok: true, page: { limit, cursor } };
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
    business_profile: raw.business_profile ?? null,
    agent_behavior: raw.agent_behavior ?? null,
    escalation_timeout_minutes: typeof raw.escalation_timeout_minutes === "number"
      ? raw.escalation_timeout_minutes
      : null,
    web_search_enabled: raw.web_search_enabled === true,
    created_at: typeof raw.created_at === "string" ? raw.created_at : null,
    updated_at: typeof raw.updated_at === "string" ? raw.updated_at : null,
  };
}

export async function getAgentConfigForOwner(
  // deno-lint-ignore no-explicit-any
  supabase: any,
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
  // deno-lint-ignore no-explicit-any
  supabase: any,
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
  // deno-lint-ignore no-explicit-any
  supabase: any,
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

  try {
    const result = await listConversationModes(authority.ctx, targetAccountIds, page.page);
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
  // deno-lint-ignore no-explicit-any
  supabase: any,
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

  const includeAutoReply = (ruleKind === "all" || ruleKind === "auto_reply") && AUTO_REPLY_PLATFORMS.has(platform);
  const includeCommentWorkflow = (ruleKind === "all" || ruleKind === "comment_workflow") &&
    COMMENT_WORKFLOW_PLATFORMS.has(platform);

  if (authority.ctx.accountIds.length === 0) {
    return okRead({
      auto_reply_rules: [],
      comment_workflow_rules: [],
      next_cursor: null,
    });
  }

  let autoReplyRules: Array<Record<string, unknown>> = [];
  let nextCursor: string | null = null;
  if (includeAutoReply) {
    try {
      const autoReplyRes = await listAutoReplies(authority.ctx, authority.requestedAccountId, page.page);
      autoReplyRules = autoReplyRes.data;
      nextCursor = autoReplyRes.next_cursor ?? null;
    } catch (error) {
      const mapped = mapAgentOpFailure(error);
      if (mapped.status < 500) {
        await refuseRead(supabase, route, { userId, accountId: authority.requestedAccountId }, mapped);
      }
      return mapped;
    }
  }

  let commentWorkflowRules: Array<Record<string, unknown>> = [];
  if (includeCommentWorkflow) {
    const targetAccountIds = authority.requestedAccountId
      ? [authority.requestedAccountId]
      : authority.ctx.accountIds;
    const { data: cwRows, error: cwError } = await supabase
      .from("comment_workflow_rules")
      .select(
        "id, social_account_id, platform, name, is_active, match_type, keywords, public_replies, dm_message, media_file_id, target_post_id, send_once_per_user, created_at, updated_at",
      )
      .eq("user_id", userId)
      .eq("platform", platform)
      .in("social_account_id", targetAccountIds)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(page.page.limit);

    if (cwError) {
      console.error("[n8n-api] comment_workflow_rules read failed:", cwError.message);
      return errorRead(500, "INTERNAL_ERROR", "Unable to read comment workflow rules.");
    }

    commentWorkflowRules = (Array.isArray(cwRows) ? cwRows : []).map((row: Record<string, unknown>) => ({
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

  return okRead({
    auto_reply_rules: autoReplyRules,
    comment_workflow_rules: commentWorkflowRules,
    next_cursor: nextCursor,
  });
}

export async function getAutomationHandlersForOwner(
  // deno-lint-ignore no-explicit-any
  supabase: any,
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
  // deno-lint-ignore no-explicit-any
  supabase: any,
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
  let linkedSourceIds: Set<string> | null = null;
  if (rawAccountId !== null) {
    const verified = await verifyOwnedActiveAccountId(supabase, userId, route, rawAccountId);
    if (!verified.ok) return verified.result;

    const { data: linkRows, error: linkError } = await supabase
      .from("ai_knowledge_source_accounts")
      .select("source_id")
      .eq("social_account_id", verified.accountId);
    if (linkError) {
      console.error("[n8n-api] list knowledge source links failed:", linkError.message);
      return errorRead(500, "INTERNAL_ERROR", "Unable to read knowledge source account links.");
    }
    linkedSourceIds = new Set(
      (Array.isArray(linkRows) ? linkRows : [])
        .map((row: Record<string, unknown>) => row.source_id)
        .filter((id): id is string => typeof id === "string"),
    );
  }

  // Never select file_path, error, metadata, or chunk content.
  let query = supabase
    .from("ai_knowledge_sources")
    .select("id, file_name, source_type, status, visibility, chunk_count, created_at, updated_at")
    .eq("user_id", userId);

  if (statusFilter) {
    query = query.eq("status", statusFilter);
  }

  const { data, error } = await query
    .order("created_at", { ascending: false })
    .order("id", { ascending: false });

  if (error) {
    console.error("[n8n-api] list knowledge sources failed:", error.message);
    return errorRead(500, "INTERNAL_ERROR", "Failed to list knowledge sources.");
  }

  const allRows = (Array.isArray(data) ? data : []) as Array<Record<string, unknown>>;
  const filteredRows = linkedSourceIds
    ? allRows.filter((row) =>
      row.visibility === "shared" || (typeof row.id === "string" && linkedSourceIds!.has(row.id))
    )
    : allRows;

  const sliced = filteredRows.slice(paging.offset, paging.offset + paging.limit + 1);
  const hasMore = sliced.length > paging.limit;
  const sources = sliced.slice(0, paging.limit).map((row) => ({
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
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await getAgentConfigForOwner(supabase, userId, url));
}

export async function handleListAgentTools(
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await listAgentToolsForOwner(supabase, userId, url));
}

export async function handleListConversationModes(
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await listConversationModesForOwner(supabase, userId, url));
}

export async function handleListAutoReplyRules(
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await listAutoReplyRulesForOwner(supabase, userId, url));
}

export async function handleGetAutomationHandlers(
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await getAutomationHandlersForOwner(supabase, userId, url));
}

export async function handleListKnowledgeSources(
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await listKnowledgeSourcesForOwner(supabase, userId, url));
}
