import {
  applyOwnedWorkspaceFilter,
  errorRead,
  fetchAllPaged,
  loadOwnedWorkspaceIdsForOwner,
  okRead,
  parseBoundedPagination,
  refuseRead,
  toReadResponse,
  type ReadResult,
  type ReadSupabaseClient,
} from "./readRouteHelpers.ts";

interface ProfileAccountSummary {
  id: string;
  platform: string;
  is_active: boolean;
  needs_reauth: boolean;
  connected_at: string | null;
}

export async function listBrandProfilesForOwner(
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<ReadResult> {
  const route = "/api/v1/profiles";
  const rawIncludeInactive = url.searchParams.get("include_inactive_accounts");
  if (rawIncludeInactive !== null && rawIncludeInactive !== "true" && rawIncludeInactive !== "false") {
    return await refuseRead(
      supabase,
      route,
      { userId },
      errorRead(400, "INVALID_REQUEST", "include_inactive_accounts must be 'true' or 'false'."),
    );
  }
  const includeInactive = rawIncludeInactive === "true";

  // Explicitly exclude `share_token` from social_profiles.
  const { rows: profilesData, error: profilesError } = await fetchAllPaged(() =>
    supabase
      .from("social_profiles")
      .select("id, name, is_public, created_at, updated_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
  );

  if (profilesError) {
    console.error("[n8n-api] list profiles failed:", profilesError.message);
    return errorRead(500, "INTERNAL_ERROR", "Failed to list brand profiles.");
  }

  const wsRes = await loadOwnedWorkspaceIdsForOwner(supabase, userId);
  if (!wsRes.ok) {
    console.error("[n8n-api] list profile workspaces failed:", wsRes.error.message);
    return errorRead(500, "INTERNAL_ERROR", "Failed to verify workspace ownership.");
  }

  const { rows: accountsData, error: accountsError } = await fetchAllPaged(() => {
    let accountsQuery = supabase
      .from("social_accounts")
      .select("id, platform, is_active, needs_reauth, connected_at, social_profile_id")
      .eq("user_id", userId);

    accountsQuery = applyOwnedWorkspaceFilter(accountsQuery, wsRes.ids);

    if (!includeInactive) {
      accountsQuery = accountsQuery.eq("is_active", true);
    }

    return accountsQuery
      .order("connected_at", { ascending: true })
      .order("id", { ascending: true });
  });

  if (accountsError) {
    console.error("[n8n-api] list profile accounts failed:", accountsError.message);
    return errorRead(500, "INTERNAL_ERROR", "Failed to list profile accounts.");
  }

  const byProfile = new Map<string, ProfileAccountSummary[]>();
  const unassigned: ProfileAccountSummary[] = [];

  for (const raw of accountsData) {
    const summary: ProfileAccountSummary = {
      id: String(raw.id),
      platform: String(raw.platform ?? ""),
      is_active: raw.is_active === true,
      needs_reauth: raw.needs_reauth === true,
      connected_at: typeof raw.connected_at === "string" ? raw.connected_at : null,
    };
    const profileId = typeof raw.social_profile_id === "string" ? raw.social_profile_id : null;
    if (!profileId) {
      unassigned.push(summary);
      continue;
    }
    const bucket = byProfile.get(profileId) ?? [];
    bucket.push(summary);
    byProfile.set(profileId, bucket);
  }

  const profiles = profilesData.map((row) => {
    const id = String(row.id);
    const accounts = byProfile.get(id) ?? [];
    return {
      id,
      name: String(row.name ?? ""),
      is_public: row.is_public === true,
      created_at: typeof row.created_at === "string" ? row.created_at : null,
      updated_at: typeof row.updated_at === "string" ? row.updated_at : null,
      account_count: accounts.length,
      accounts,
    };
  });

  return okRead({
    profiles,
    unassigned_accounts: unassigned,
  });
}

export async function handleListBrandProfiles(
  req: Request,
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await listBrandProfilesForOwner(supabase, userId, url));
}

export async function listPostTemplatesForOwner(
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<ReadResult> {
  const route = "/api/v1/templates";
  const paging = parseBoundedPagination(url, 50, 100);
  if (!paging.ok) {
    return await refuseRead(supabase, route, { userId }, paging.result);
  }

  const platform = url.searchParams.get("platform")?.trim() || null;

  let query = supabase
    .from("post_templates")
    .select("id, name, caption, platforms, hashtags, created_at, updated_at")
    .eq("user_id", userId);

  if (platform) {
    query = query.contains("platforms", [platform]);
  }

  const { data, error } = await query
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range(paging.offset, paging.offset + paging.limit);

  if (error) {
    console.error("[n8n-api] list templates failed:", error.message);
    return errorRead(500, "INTERNAL_ERROR", "Failed to list post templates.");
  }

  const rows = Array.isArray(data) ? data as Array<Record<string, unknown>> : [];
  const hasMore = rows.length > paging.limit;
  const templates = rows.slice(0, paging.limit).map((row) => ({
    id: String(row.id),
    name: String(row.name ?? ""),
    caption: String(row.caption ?? ""),
    platforms: Array.isArray(row.platforms) ? row.platforms.filter((p): p is string => typeof p === "string") : [],
    hashtags: Array.isArray(row.hashtags) ? row.hashtags.filter((h): h is string => typeof h === "string") : [],
    created_at: typeof row.created_at === "string" ? row.created_at : null,
    updated_at: typeof row.updated_at === "string" ? row.updated_at : null,
  }));

  return okRead({
    limit: paging.limit,
    offset: paging.offset,
    has_more: hasMore,
    templates,
  });
}

export async function handleListPostTemplates(
  req: Request,
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await listPostTemplatesForOwner(supabase, userId, url));
}
