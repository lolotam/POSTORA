import type { AgentConfigContext } from "../_shared/agentConfigOps.ts";
import {
  errorRead,
  fetchAllPaged,
  refuseRead,
  type ReadResult,
  type ReadSupabaseClient,
} from "./readRouteHelpers.ts";
import { isValidUuid } from "./requestGuards.ts";

export type AutomationAuthorityOutcome =
  | {
    ok: true;
    ctx: AgentConfigContext;
    requestedAccountId: string | null;
    accountWorkspaceIds: string[];
  }
  | { ok: false; result: ReadResult };

async function loadOwnedWorkspaceIds(
  supabase: ReadSupabaseClient,
  userId: string,
): Promise<{ ok: true; ids: Set<string>; ordered: string[] } | { ok: false; message: string }> {
  const { rows, error } = await fetchAllPaged(() =>
    supabase
      .from("workspaces")
      .select("id")
      .eq("owner_id", userId)
      .order("is_personal", { ascending: false })
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
  );
  if (error) {
    return { ok: false, message: error.message };
  }
  const ordered = rows
    .map((row) => row.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  return { ok: true, ids: new Set(ordered), ordered };
}

function isOwnedWorkspaceValue(workspaceId: unknown, ownedIds: ReadonlySet<string>): boolean {
  if (workspaceId === null || workspaceId === undefined || workspaceId === "") return true;
  return typeof workspaceId === "string" && ownedIds.has(workspaceId);
}

/**
 * Resolves the caller's owned workspaces and active owned accounts for
 * `platform` on the server.
 *
 * - An account in a workspace the caller does not own is excluded.
 * - Legacy accounts with `workspace_id = null` are preserved.
 * - An account visible via `workspace_members` without owning it is excluded
 *   by `.eq("user_id", userId)`.
 * - Any requested `account_id` outside that derived set is refused with a
 *   non-enumerable 404 before any shared operation runs.
 */
export async function resolveOwnedAutomationContext(
  supabase: ReadSupabaseClient,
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

  const workspacesRes = await loadOwnedWorkspaceIds(supabase, userId);
  if (!workspacesRes.ok) {
    console.error(`[n8n-api] ${route}: workspace lookup failed:`, workspacesRes.message);
    return {
      ok: false,
      result: errorRead(500, "INTERNAL_ERROR", "Unable to resolve workspace authority."),
    };
  }

  const accountsRes = await fetchAllPaged(() =>
    supabase
      .from("social_accounts")
      .select("id, workspace_id")
      .eq("user_id", userId)
      .eq("platform", platform)
      .eq("is_active", true)
      .order("id", { ascending: true })
  );

  if (accountsRes.error) {
    console.error(`[n8n-api] ${route}: owned accounts lookup failed:`, accountsRes.error.message);
    return {
      ok: false,
      result: errorRead(500, "INTERNAL_ERROR", "Unable to resolve owned social accounts."),
    };
  }

  const ownedAccounts = accountsRes.rows
    .filter((row) =>
      typeof row.id === "string" &&
      row.id.length > 0 &&
      isOwnedWorkspaceValue(row.workspace_id, workspacesRes.ids)
    )
    .map((row) => ({
      id: String(row.id),
      workspaceId: typeof row.workspace_id === "string" && row.workspace_id.length > 0
        ? row.workspace_id
        : null,
    }));

  if (requestedAccountId) {
    const matched = ownedAccounts.find((account) => account.id === requestedAccountId);
    if (!matched) {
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

    const wsId = matched.workspaceId ?? "";
    const allowNull = matched.workspaceId === null;
    return {
      ok: true,
      requestedAccountId,
      accountWorkspaceIds: matched.workspaceId ? [matched.workspaceId] : [],
      ctx: {
        admin: supabase,
        workspaceId: wsId,
        accountIds: [matched.id],
        requestId: crypto.randomUUID(),
        platform,
        ...(allowNull ? { allowNullWorkspace: true } : {}),
      },
    };
  }

  const accountIds = ownedAccounts.map((account) => account.id);
  const accountWorkspaceIds = [
    ...new Set(
      ownedAccounts
        .map((account) => account.workspaceId)
        .filter((id): id is string => id !== null),
    ),
  ];
  const hasNullWorkspace = ownedAccounts.some((account) => account.workspaceId === null);
  const primaryWorkspaceId = accountWorkspaceIds.length === 1 && !hasNullWorkspace
    ? accountWorkspaceIds[0]
    : (accountWorkspaceIds[0] ?? workspacesRes.ordered[0] ?? "");

  return {
    ok: true,
    requestedAccountId: null,
    accountWorkspaceIds,
    ctx: {
      admin: supabase,
      workspaceId: primaryWorkspaceId,
      accountIds,
      requestId: crypto.randomUUID(),
      platform,
      ...(ownedAccounts.length > 1 || hasNullWorkspace
        ? { workspaceIds: accountWorkspaceIds, allowNullWorkspace: hasNullWorkspace }
        : {}),
    },
  };
}

/**
 * Verifies ownership and workspace membership for an optional platform-agnostic
 * `account_id` filter (e.g. `list_knowledge_sources`).
 */
export async function verifyOwnedActiveAccountId(
  supabase: ReadSupabaseClient,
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

  const workspacesRes = await loadOwnedWorkspaceIds(supabase, userId);
  if (!workspacesRes.ok) {
    console.error(`[n8n-api] ${route}: workspace lookup failed:`, workspacesRes.message);
    return {
      ok: false,
      result: errorRead(500, "INTERNAL_ERROR", "Unable to resolve workspace authority."),
    };
  }

  const { data: account, error: accountError } = await supabase
    .from("social_accounts")
    .select("id, workspace_id")
    .eq("id", accountId)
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

  if (!account || !isOwnedWorkspaceValue(account.workspace_id, workspacesRes.ids)) {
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
