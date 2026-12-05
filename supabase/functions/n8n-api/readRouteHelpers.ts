import { restrictedCorsHeaders } from "../_shared/cors.ts";
import { recordApiRefusal } from "./refusalLog.ts";
import { isValidUuid } from "./requestGuards.ts";

export const MAX_PAGINATION_OFFSET = 100_000;

export interface ReadQueryError {
  message: string;
  code?: string;
}

export interface ReadQueryResult<T = Record<string, unknown>> {
  data: T[] | null;
  error: ReadQueryError | null;
  count?: number | null;
}

export interface ReadSingleResult<T = Record<string, unknown>> {
  data: T | null;
  error: ReadQueryError | null;
}

export interface ReadQueryBuilder extends PromiseLike<ReadQueryResult> {
  eq(column: string, value: unknown): ReadQueryBuilder;
  in(column: string, values: readonly unknown[]): ReadQueryBuilder;
  gt(column: string, value: unknown): ReadQueryBuilder;
  gte(column: string, value: unknown): ReadQueryBuilder;
  lte(column: string, value: unknown): ReadQueryBuilder;
  is(column: string, value: unknown): ReadQueryBuilder;
  not(column: string, operator: string, value: unknown): ReadQueryBuilder;
  or(filters: string): ReadQueryBuilder;
  contains(column: string, value: readonly unknown[]): ReadQueryBuilder;
  order(column: string, options?: { ascending?: boolean }): ReadQueryBuilder;
  limit(count: number): ReadQueryBuilder;
  range(from: number, to: number): ReadQueryBuilder;
  maybeSingle(): PromiseLike<ReadSingleResult>;
}

export interface ReadTableClient {
  select(
    columns?: string,
    options?: { count?: "exact" | "planned" | "estimated"; head?: boolean },
  ): ReadQueryBuilder;
  insert(
    values: Record<string, unknown> | Array<Record<string, unknown>>,
  ): PromiseLike<{ error: ReadQueryError | null }>;
}

export interface ReadSupabaseClient {
  from(table: string): ReadTableClient;
}

/** Adapts the generated Supabase admin client to the structural read seam once at the boundary. */
export function asReadSupabase(
  client: { from: (...args: never[]) => unknown },
): ReadSupabaseClient {
  return client as unknown as ReadSupabaseClient;
}

export interface ReadResult {
  status: number;
  body: Record<string, unknown>;
}

export function okRead(body: Record<string, unknown>, status = 200): ReadResult {
  return { status, body: { success: true, ...body } };
}

export function errorRead(
  status: number,
  code: string,
  message: string,
): ReadResult {
  return {
    status,
    body: {
      success: false,
      error: { code, message },
    },
  };
}

export async function refuseRead(
  supabase: ReadSupabaseClient,
  route: string,
  meta: { userId: string; accountId?: string | null },
  result: ReadResult,
): Promise<ReadResult> {
  const errObj = result.body.error as { code?: unknown } | undefined;
  const code = typeof errObj?.code === "string" ? errObj.code : "REFUSED";
  await recordApiRefusal(supabase, {
    userId: meta.userId,
    route,
    code,
    status: result.status,
    accountId: meta.accountId ?? undefined,
  });
  return result;
}

export function toReadResponse(req: Request, result: ReadResult): Response {
  return new Response(JSON.stringify(result.body), {
    status: result.status,
    headers: { ...restrictedCorsHeaders(req), "Content-Type": "application/json" },
  });
}

export function parseBoundedPagination(
  url: URL,
  defaultLimit = 50,
  maxLimit = 100,
): { ok: true; limit: number; offset: number } | { ok: false; result: ReadResult } {
  let limit = defaultLimit;
  const rawLimit = url.searchParams.get("limit");
  if (rawLimit !== null) {
    const parsed = Number(rawLimit);
    if (rawLimit.trim() === "" || !Number.isInteger(parsed) || parsed < 1 || parsed > maxLimit) {
      return {
        ok: false,
        result: errorRead(400, "INVALID_REQUEST", `limit must be an integer between 1 and ${maxLimit}.`),
      };
    }
    limit = parsed;
  }

  let offset = 0;
  const rawOffset = url.searchParams.get("offset");
  if (rawOffset !== null) {
    const parsed = Number(rawOffset);
    if (
      rawOffset.trim() === "" ||
      !Number.isSafeInteger(parsed) ||
      parsed < 0 ||
      parsed > MAX_PAGINATION_OFFSET
    ) {
      return {
        ok: false,
        result: errorRead(
          400,
          "INVALID_REQUEST",
          `offset must be an integer between 0 and ${MAX_PAGINATION_OFFSET}.`,
        ),
      };
    }
    offset = parsed;
  }

  return { ok: true, limit, offset };
}

/**
 * Fetches all rows for a deterministic ordered query across PostgREST page caps.
 * `buildQuery` must include a stable unique tie-breaker in its `.order(...)` chain.
 */
export async function fetchAllPaged(
  buildQuery: () => ReadQueryBuilder,
  pageSize = 500,
  maxPages = 100,
): Promise<{ rows: Array<Record<string, unknown>>; error: ReadQueryError | null }> {
  const rows: Array<Record<string, unknown>> = [];
  let offset = 0;
  let reachedEnd = false;

  for (let page = 0; page < maxPages; page++) {
    const { data, error } = await buildQuery().range(offset, offset + pageSize - 1);
    if (error) {
      return { rows: [], error };
    }
    const batch = Array.isArray(data) ? data : [];
    if (batch.length === 0) {
      reachedEnd = true;
      break;
    }
    rows.push(...batch);
    offset += batch.length;
  }

  if (!reachedEnd) {
    const { data: probeData, error: probeError } = await buildQuery().range(offset, offset);
    if (probeError) {
      return { rows: [], error: probeError };
    }
    if (Array.isArray(probeData) && probeData.length > 0) {
      return {
        rows: [],
        error: {
          message: "Query exceeded maximum scan budget.",
          code: "SCAN_BUDGET_EXCEEDED",
        },
      };
    }
  }

  return { rows, error: null };
}

export async function loadOwnedWorkspaceIdsForOwner(
  supabase: ReadSupabaseClient,
  userId: string,
): Promise<{ ok: true; ids: string[] } | { ok: false; error: ReadQueryError }> {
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
    return { ok: false, error };
  }
  const ids = [
    ...new Set(
      rows
        .map((row) => row.id)
        .filter((id): id is string => typeof id === "string" && /^[A-Za-z0-9-]+$/.test(id)),
    ),
  ];
  return { ok: true, ids };
}

export function applyOwnedWorkspaceFilter(
  query: ReadQueryBuilder,
  ownedWorkspaceIds: readonly string[],
): ReadQueryBuilder {
  if (ownedWorkspaceIds.length === 0) {
    return query.is("workspace_id", null);
  }
  return query.or(`workspace_id.in.(${ownedWorkspaceIds.join(",")}),workspace_id.is.null`);
}

export interface OwnedPlatformAccount {
  id: string;
  user_id: string;
  workspace_id?: string | null;
  platform: string;
  platform_username: string | null;
  avatar_url: string | null;
  access_token: string | null;
  token_expires_at: string | null;
  needs_reauth: boolean | null;
  is_active: boolean;
  connection_mode?: string | null;
  account_metadata?: Record<string, unknown> | null;
}

export function accountNeedsReauth(
  account: OwnedPlatformAccount,
  options: { requireToken?: boolean; checkExpiry?: boolean; checkNeedsReauth?: boolean } = {},
): boolean {
  const requireToken = options.requireToken ?? true;
  const checkExpiry = options.checkExpiry ?? false;
  const checkNeedsReauth = options.checkNeedsReauth ?? requireToken;
  const tokenExpired = checkExpiry &&
    typeof account.token_expires_at === "string" &&
    Number.isFinite(Date.parse(account.token_expires_at)) &&
    Date.parse(account.token_expires_at) <= Date.now();

  return (checkNeedsReauth && account.needs_reauth === true) ||
    tokenExpired ||
    (requireToken && !account.access_token);
}

/**
 * Resolves a single active social account owned directly by `userId` on
 * `platform`. Foreign owners, foreign workspaces, inactive accounts,
 * wrong-platform accounts, and non-owning workspace members all receive the
 * same non-enumerable 404.
 */
export async function resolveOwnedSingleAccount(
  supabase: ReadSupabaseClient,
  userId: string,
  route: string,
  platform: string,
  rawAccountId: string | null,
  options: { requireToken?: boolean; checkExpiry?: boolean; checkNeedsReauth?: boolean } = {},
): Promise<{ ok: true; account: OwnedPlatformAccount } | { ok: false; result: ReadResult }> {
  const trimmed = typeof rawAccountId === "string" ? rawAccountId.trim().toLowerCase() : "";

  if (rawAccountId !== null) {
    if (!trimmed || !isValidUuid(trimmed)) {
      return {
        ok: false,
        result: await refuseRead(
          supabase,
          route,
          { userId },
          errorRead(
            400,
            "INVALID_ACCOUNT_ID",
            "social_account_id must be a valid Postora account UUID.",
          ),
        ),
      };
    }
  }

  const buildAccountQuery = () => {
    let query = supabase
      .from("social_accounts")
      .select(
        "id, user_id, workspace_id, platform, platform_username, avatar_url, access_token, token_expires_at, needs_reauth, is_active, connection_mode, account_metadata",
      )
      .eq("user_id", userId)
      .eq("platform", platform)
      .eq("is_active", true);

    if (trimmed) {
      query = query.eq("id", trimmed);
    }
    return query.order("connected_at", { ascending: true }).order("id", { ascending: true });
  };

  let rows: OwnedPlatformAccount[];
  if (trimmed) {
    const { data, error } = await buildAccountQuery();
    if (error) {
      console.error(`[n8n-api] ${route}: account lookup failed:`, error.message);
      return {
        ok: false,
        result: errorRead(500, "INTERNAL_ERROR", "Failed to look up social account."),
      };
    }
    rows = (Array.isArray(data) ? data : []) as unknown as OwnedPlatformAccount[];
  } else {
    const paged = await fetchAllPaged(buildAccountQuery);
    if (paged.error) {
      console.error(`[n8n-api] ${route}: account lookup failed:`, paged.error.message);
      return {
        ok: false,
        result: errorRead(500, "INTERNAL_ERROR", "Failed to look up social account."),
      };
    }
    rows = paged.rows as unknown as OwnedPlatformAccount[];
  }

  const needsWorkspaceCheck = rows.some(
    (row) => typeof row.workspace_id === "string" && row.workspace_id.length > 0,
  );
  let ownedWorkspaceIds = new Set<string>();
  if (needsWorkspaceCheck) {
    const wsRes = await loadOwnedWorkspaceIdsForOwner(supabase, userId);
    if (!wsRes.ok) {
      console.error(`[n8n-api] ${route}: workspace ownership lookup failed:`, wsRes.error.message);
      return {
        ok: false,
        result: errorRead(500, "INTERNAL_ERROR", "Failed to verify account workspace ownership."),
      };
    }
    ownedWorkspaceIds = new Set(wsRes.ids);
  }

  const ownedRows = rows.filter((row) => {
    const wsId = row.workspace_id;
    if (wsId === null || wsId === undefined || wsId === "") return true;
    return typeof wsId === "string" && ownedWorkspaceIds.has(wsId);
  });

  if (ownedRows.length === 0) {
    return {
      ok: false,
      result: await refuseRead(
        supabase,
        route,
        { userId, accountId: trimmed || null },
        errorRead(
          404,
          "ACCOUNT_NOT_FOUND",
          "Social account not found or not owned by the authenticated user.",
        ),
      ),
    };
  }

  if (!trimmed && ownedRows.length > 1) {
    return {
      ok: false,
      result: await refuseRead(
        supabase,
        route,
        { userId },
        errorRead(
          400,
          "AMBIGUOUS_ACCOUNT",
          `Multiple active ${platform} accounts are connected. Pass social_account_id to select one.`,
        ),
      ),
    };
  }

  const account = ownedRows[0];
  if (accountNeedsReauth(account, options)) {
    return {
      ok: false,
      result: await refuseRead(
        supabase,
        route,
        { userId, accountId: account.id },
        errorRead(
          401,
          "ACCOUNT_REAUTH_REQUIRED",
          `Your ${platform} connection needs to be re-authenticated in Postora.`,
        ),
      ),
    };
  }

  return { ok: true, account };
}
