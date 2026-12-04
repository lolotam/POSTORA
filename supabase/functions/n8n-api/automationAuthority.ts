import type { AgentConfigContext } from "../_shared/agentConfigOps.ts";
import { errorRead, refuseRead, type ReadResult } from "./readRouteHelpers.ts";
import { isValidUuid } from "./requestGuards.ts";

export type AutomationAuthorityOutcome =
  | { ok: true; ctx: AgentConfigContext; requestedAccountId: string | null }
  | { ok: false; result: ReadResult };

/**
 * Resolves the caller's owned workspace and active owned accounts for
 * `platform` on the server.
 *
 * - A foreign workspace account is excluded by `.eq("workspace_id", workspace.id)`.
 * - An account visible via `workspace_members` without owning it is excluded
 *   by `.eq("user_id", userId)`.
 * - Any requested `account_id` outside that derived set is refused with a
 *   non-enumerable 404 before any shared operation runs.
 */
export async function resolveOwnedAutomationContext(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  route: string,
  platform: string,
  rawAccountId: string | null,
): Promise<AutomationAuthorityOutcome> {
  const requestedAccountId = rawAccountId === null ? null : rawAccountId.trim();
  if (rawAccountId !== null && (!requestedAccountId || !isValidUuid(requestedAccountId))) {
    return {
      ok: false,
      result: await refuseRead(
        supabase,
        route,
        { userId },
        errorRead(400, "INVALID_ACCOUNT_ID", "account_id must be a valid Postora account UUID."),
      ),
    };
  }

  const { data: workspace, error: workspaceError } = await supabase
    .from("workspaces")
    .select("id")
    .eq("owner_id", userId)
    .order("is_personal", { ascending: false })
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (workspaceError) {
    console.error(`[n8n-api] ${route}: workspace lookup failed:`, workspaceError.message);
    return {
      ok: false,
      result: errorRead(500, "INTERNAL_ERROR", "Unable to resolve workspace authority."),
    };
  }

  if (!workspace || typeof workspace.id !== "string") {
    if (requestedAccountId) {
      return {
        ok: false,
        result: await refuseRead(
          supabase,
          route,
          { userId, accountId: requestedAccountId },
          errorRead(404, "ACCOUNT_NOT_FOUND", "Social account not found or not owned by the authenticated user."),
        ),
      };
    }
    return {
      ok: true,
      requestedAccountId: null,
      ctx: {
        admin: supabase,
        workspaceId: "",
        accountIds: [],
        requestId: crypto.randomUUID(),
        platform,
      },
    };
  }

  const workspaceId = workspace.id;
  const { data: accountRows, error: accountsError } = await supabase
    .from("social_accounts")
    .select("id")
    .eq("workspace_id", workspaceId)
    .eq("user_id", userId)
    .eq("platform", platform)
    .eq("is_active", true)
    .order("id", { ascending: true });

  if (accountsError) {
    console.error(`[n8n-api] ${route}: owned accounts lookup failed:`, accountsError.message);
    return {
      ok: false,
      result: errorRead(500, "INTERNAL_ERROR", "Unable to resolve owned social accounts."),
    };
  }

  const accountIds = Array.isArray(accountRows)
    ? accountRows
      .map((row: Record<string, unknown>) => row.id)
      .filter((id): id is string => typeof id === "string")
    : [];

  if (requestedAccountId && !accountIds.includes(requestedAccountId)) {
    return {
      ok: false,
      result: await refuseRead(
        supabase,
        route,
        { userId, accountId: requestedAccountId },
        errorRead(404, "ACCOUNT_NOT_FOUND", "Social account not found or not owned by the authenticated user."),
      ),
    };
  }

  return {
    ok: true,
    requestedAccountId,
    ctx: {
      admin: supabase,
      workspaceId,
      accountIds,
      requestId: crypto.randomUUID(),
      platform,
    },
  };
}

/**
 * Verifies ownership and workspace membership for an optional platform-agnostic
 * `account_id` filter (e.g. `list_knowledge_sources`).
 */
export async function verifyOwnedActiveAccountId(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  route: string,
  rawAccountId: string,
): Promise<{ ok: true; accountId: string } | { ok: false; result: ReadResult }> {
  const accountId = rawAccountId.trim();
  if (!accountId || !isValidUuid(accountId)) {
    return {
      ok: false,
      result: await refuseRead(
        supabase,
        route,
        { userId },
        errorRead(400, "INVALID_ACCOUNT_ID", "account_id must be a valid Postora account UUID."),
      ),
    };
  }

  const { data: workspace, error: workspaceError } = await supabase
    .from("workspaces")
    .select("id")
    .eq("owner_id", userId)
    .order("is_personal", { ascending: false })
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (workspaceError) {
    console.error(`[n8n-api] ${route}: workspace lookup failed:`, workspaceError.message);
    return {
      ok: false,
      result: errorRead(500, "INTERNAL_ERROR", "Unable to resolve workspace authority."),
    };
  }

  if (!workspace || typeof workspace.id !== "string") {
    return {
      ok: false,
      result: await refuseRead(
        supabase,
        route,
        { userId, accountId },
        errorRead(404, "ACCOUNT_NOT_FOUND", "Social account not found or not owned by the authenticated user."),
      ),
    };
  }

  const { data: account, error: accountError } = await supabase
    .from("social_accounts")
    .select("id")
    .eq("id", accountId)
    .eq("workspace_id", workspace.id)
    .eq("user_id", userId)
    .eq("is_active", true)
    .maybeSingle();

  if (accountError) {
    console.error(`[n8n-api] ${route}: account lookup failed:`, accountError.message);
    return {
      ok: false,
      result: errorRead(500, "INTERNAL_ERROR", "Unable to verify social account ownership."),
    };
  }

  if (!account) {
    return {
      ok: false,
      result: await refuseRead(
        supabase,
        route,
        { userId, accountId },
        errorRead(404, "ACCOUNT_NOT_FOUND", "Social account not found or not owned by the authenticated user."),
      ),
    };
  }

  return { ok: true, accountId };
}
