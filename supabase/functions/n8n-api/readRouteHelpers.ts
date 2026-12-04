import { restrictedCorsHeaders } from "../_shared/cors.ts";
import { recordApiRefusal } from "./refusalLog.ts";
import { isValidUuid } from "./requestGuards.ts";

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
  // deno-lint-ignore no-explicit-any
  supabase: any,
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
    if (rawOffset.trim() === "" || !Number.isInteger(parsed) || parsed < 0) {
      return {
        ok: false,
        result: errorRead(400, "INVALID_REQUEST", "offset must be a non-negative integer."),
      };
    }
    offset = parsed;
  }

  return { ok: true, limit, offset };
}

export interface OwnedPlatformAccount {
  id: string;
  user_id: string;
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

/**
 * Resolves a single active social account owned directly by `userId` on
 * `platform`. Foreign owners, inactive accounts, wrong-platform accounts, and
 * non-owning workspace members all receive the same non-enumerable 404.
 */
export async function resolveOwnedSingleAccount(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  route: string,
  platform: string,
  rawAccountId: string | null,
  options: { requireToken?: boolean; checkExpiry?: boolean } = {},
): Promise<{ ok: true; account: OwnedPlatformAccount } | { ok: false; result: ReadResult }> {
  const requireToken = options.requireToken ?? true;
  const checkExpiry = options.checkExpiry ?? false;
  const trimmed = typeof rawAccountId === "string" ? rawAccountId.trim() : "";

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

  let query = supabase
    .from("social_accounts")
    .select(
      "id, user_id, platform, platform_username, avatar_url, access_token, token_expires_at, needs_reauth, is_active, connection_mode, account_metadata",
    )
    .eq("user_id", userId)
    .eq("platform", platform)
    .eq("is_active", true);

  if (trimmed) {
    query = query.eq("id", trimmed);
  } else {
    query = query.order("connected_at", { ascending: true }).order("id", { ascending: true });
  }

  const { data, error } = await query;
  if (error) {
    console.error(`[n8n-api] ${route}: account lookup failed:`, error.message);
    return {
      ok: false,
      result: errorRead(500, "INTERNAL_ERROR", "Failed to look up social account."),
    };
  }

  const rows = (data ?? []) as OwnedPlatformAccount[];
  if (rows.length === 0) {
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

  if (!trimmed && rows.length > 1) {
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

  const account = rows[0];
  const tokenExpired = checkExpiry &&
    typeof account.token_expires_at === "string" &&
    Number.isFinite(Date.parse(account.token_expires_at)) &&
    Date.parse(account.token_expires_at) <= Date.now();

  if (account.needs_reauth === true || tokenExpired || (requireToken && !account.access_token)) {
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
