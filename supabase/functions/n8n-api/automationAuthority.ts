import type { AgentConfigContext } from "../_shared/agentConfigOps.ts";
import {
  errorRead,
  fetchAllPaged,
  loadOwnedWorkspaceIdsForOwner,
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
    hasNullWorkspace: boolean;
    anchorAccount: { id: string; ctx: AgentConfigContext } | null;
  }
  | { ok: false; result: ReadResult };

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
  const requestedAccountId = rawAccountId === null ? null : rawAccountId.trim().toLowerCase();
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

  const workspacesRes = await loadOwnedWorkspaceIdsForOwner(supabase, userId);
  if (!workspacesRes.ok) {
    console.error(`[n8n-api] ${route}: workspace lookup failed:`, workspacesRes.error.message);
    return {
      ok: false,
      result: errorRead(500, "INTERNAL_ERROR", "Unable to resolve workspace authority."),
    };
  }
  const ownedWorkspaceSet = new Set(workspacesRes.ids);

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
      isOwnedWorkspaceValue(row.workspace_id, ownedWorkspaceSet)
    )
    .map((row) => ({
      id: String(row.id),
      workspaceId: typeof row.workspace_id === "string" && row.workspace_id.length > 0
        ? row.workspace_id
        : null,
    }));

  if (requestedAccountId) {
    const matched = ownedAccounts.find((account) => account.id.toLowerCase() === requestedAccountId);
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
    const ctx: AgentConfigContext = {
      admin: supabase,
      workspaceId: wsId,
      accountIds: [matched.id],
      requestId: crypto.randomUUID(),
      platform,
      ...(allowNull ? { allowNullWorkspace: true } : {}),
    };
    return {
      ok: true,
      requestedAccountId: matched.id,
      accountWorkspaceIds: matched.workspaceId ? [matched.workspaceId] : [],
      hasNullWorkspace: allowNull,
      anchorAccount: { id: matched.id, ctx },
      ctx,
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
  const singleAccount = ownedAccounts.length === 1 ? ownedAccounts[0] : null;
  const primaryWorkspaceId = singleAccount
    ? (singleAccount.workspaceId ?? "")
    : (accountWorkspaceIds[0] ?? workspacesRes.ids[0] ?? "");

  const anchor = ownedAccounts[0] ?? null;
  const anchorAccount = anchor
    ? {
      id: anchor.id,
      ctx: {
        admin: supabase,
        workspaceId: anchor.workspaceId ?? "",
        accountIds: [anchor.id],
        requestId: crypto.randomUUID(),
        platform,
        ...(anchor.workspaceId === null ? { allowNullWorkspace: true } : {}),
      },
    }
    : null;

  return {
    ok: true,
    requestedAccountId: null,
    accountWorkspaceIds,
    hasNullWorkspace,
    anchorAccount,
    ctx: {
      admin: supabase,
      workspaceId: primaryWorkspaceId,
      accountIds,
      requestId: crypto.randomUUID(),
      platform,
      ...(singleAccount
        ? (singleAccount.workspaceId === null ? { allowNullWorkspace: true } : {})
        : (ownedAccounts.length > 1 || hasNullWorkspace
          ? { workspaceIds: accountWorkspaceIds, allowNullWorkspace: hasNullWorkspace }
          : {})),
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
  const accountId = rawAccountId.trim().toLowerCase();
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

  const workspacesRes = await loadOwnedWorkspaceIdsForOwner(supabase, userId);
  if (!workspacesRes.ok) {
    console.error(`[n8n-api] ${route}: workspace lookup failed:`, workspacesRes.error.message);
    return {
      ok: false,
      result: errorRead(500, "INTERNAL_ERROR", "Unable to resolve workspace authority."),
    };
  }
  const ownedWorkspaceSet = new Set(workspacesRes.ids);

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

  if (!account || !isOwnedWorkspaceValue(account.workspace_id, ownedWorkspaceSet)) {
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

  return {
    ok: true,
    accountId: typeof account.id === "string" && account.id.length > 0 ? account.id : accountId,
  };
}
