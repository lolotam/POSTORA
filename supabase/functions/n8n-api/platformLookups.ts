import {
  fetchPinterestBoards,
  PINTEREST_BOOKMARK_MAX_LENGTH,
  PINTEREST_BOOKMARK_RE,
} from "../_shared/pinterestBoards.ts";
import { fetchTextWithDeadline } from "../_shared/request-timeout.ts";
import { fetchNormalizedTikTokCreatorInfo } from "../_shared/tiktokCreatorInfo.ts";
import { TIKTOK_PRIVACY_VALUES } from "../_shared/tiktokPublishOptions.ts";
import {
  errorRead,
  okRead,
  refuseRead,
  resolveOwnedSingleAccount,
  toReadResponse,
  type ReadResult,
  type ReadSupabaseClient,
} from "./readRouteHelpers.ts";

const PINTEREST_USER_URL = "https://api.pinterest.com/v5/user_account";
const PINTEREST_USER_TIMEOUT_MS = 10_000;
const ALLOWED_TIKTOK_PRIVACY = new Set<string>(TIKTOK_PRIVACY_VALUES);

export interface PlatformLookupDeps {
  supabase: ReadSupabaseClient;
  fetcher?: typeof fetch;
}

async function resolveVerifiedPinterestUsername(
  fetcher: typeof fetch,
  accessToken: string,
): Promise<{ ok: true; username: string } | { ok: false; status: number }> {
  let response: Response;
  let text: string;
  try {
    ({ response, text } = await fetchTextWithDeadline(
      PINTEREST_USER_URL,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      PINTEREST_USER_TIMEOUT_MS,
      fetcher,
    ));
  } catch {
    return { ok: false, status: 502 };
  }

  if (response.status === 401) {
    return { ok: false, status: 401 };
  }
  if (!response.ok) {
    return { ok: false, status: 502 };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, status: 502 };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 502 };
  }

  const username = (parsed as { username?: unknown }).username;
  if (typeof username !== "string" || username.trim().length === 0) {
    return { ok: false, status: 502 };
  }
  return { ok: true, username: username.trim().toLowerCase() };
}

export async function listPinterestBoardsForOwner(
  deps: PlatformLookupDeps,
  userId: string,
  url: URL,
): Promise<ReadResult> {
  const route = "/api/v1/pinterest/boards";
  const rawBookmark = url.searchParams.get("bookmark");
  let requestedBookmark: string | null = null;
  if (rawBookmark !== null) {
    if (!PINTEREST_BOOKMARK_RE.test(rawBookmark)) {
      return await refuseRead(
        deps.supabase,
        route,
        { userId },
        errorRead(
          400,
          "INVALID_REQUEST",
          `bookmark must be 1-${PINTEREST_BOOKMARK_MAX_LENGTH} non-whitespace characters.`,
        ),
      );
    }
    requestedBookmark = rawBookmark;
  }

  const resolved = await resolveOwnedSingleAccount(
    deps.supabase,
    userId,
    route,
    "pinterest",
    url.searchParams.get("social_account_id"),
    { requireToken: true },
  );
  if (!resolved.ok) return resolved.result;

  const account = resolved.account;
  const fetcher = deps.fetcher ?? fetch;
  const ownerIdentity = await resolveVerifiedPinterestUsername(
    fetcher,
    account.access_token!,
  );
  if (!ownerIdentity.ok) {
    return await refuseRead(
      deps.supabase,
      route,
      { userId, accountId: account.id },
      ownerIdentity.status === 401
        ? errorRead(401, "ACCOUNT_REAUTH_REQUIRED", "Pinterest token expired. Please reconnect your account.")
        : errorRead(502, "PINTEREST_UNAVAILABLE", "Unable to retrieve Pinterest boards right now."),
    );
  }

  const boardsResult = await fetchPinterestBoards(account.access_token!, {
    bookmark: requestedBookmark,
    maxPages: 1,
    fetcher,
  });

  if (!boardsResult.ok) {
    if (boardsResult.status === 401) {
      return await refuseRead(
        deps.supabase,
        route,
        { userId, accountId: account.id },
        errorRead(401, "ACCOUNT_REAUTH_REQUIRED", "Pinterest token expired. Please reconnect your account."),
      );
    }
    return await refuseRead(
      deps.supabase,
      route,
      { userId, accountId: account.id },
      errorRead(502, "PINTEREST_UNAVAILABLE", "Unable to retrieve Pinterest boards right now."),
    );
  }

  const ownedBoards = boardsResult.boards.filter(
    (board) =>
      board.owner_username !== null &&
      board.owner_username.trim().toLowerCase() === ownerIdentity.username,
  );

  return okRead({
    social_account_id: account.id,
    boards: ownedBoards.map((board) => ({
      id: board.id,
      name: board.name,
      privacy: board.privacy,
      pin_count: board.pin_count,
    })),
    next_bookmark: boardsResult.nextBookmark,
  });
}

export async function handleListPinterestBoards(
  req: Request,
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  return toReadResponse(req, await listPinterestBoardsForOwner({ supabase, fetcher }, userId, url));
}

export async function getTikTokCreatorInfoForOwner(
  deps: PlatformLookupDeps,
  userId: string,
  url: URL,
): Promise<ReadResult> {
  const route = "/api/v1/tiktok/creator-info";
  const resolved = await resolveOwnedSingleAccount(
    deps.supabase,
    userId,
    route,
    "tiktok",
    url.searchParams.get("social_account_id"),
    { requireToken: true },
  );
  if (!resolved.ok) return resolved.result;

  const account = resolved.account;
  const lookup = await fetchNormalizedTikTokCreatorInfo(
    deps.fetcher ?? fetch,
    account.access_token!,
    account.platform_username,
    null,
  );

  if (lookup.kind === "token_invalid") {
    return await refuseRead(
      deps.supabase,
      route,
      { userId, accountId: account.id },
      errorRead(401, "ACCOUNT_REAUTH_REQUIRED", "TikTok token expired or revoked. Please reconnect your account."),
    );
  }

  if (lookup.kind === "unavailable") {
    return await refuseRead(
      deps.supabase,
      route,
      { userId, accountId: account.id },
      errorRead(502, "TIKTOK_CREATOR_INFO_UNAVAILABLE", "Unable to retrieve TikTok creator info right now."),
    );
  }

  const creator = lookup.creator;
  const filteredPrivacy = creator.privacyLevelOptions.filter((option) =>
    ALLOWED_TIKTOK_PRIVACY.has(option)
  );
  if (lookup.kind === "ok" && filteredPrivacy.length === 0) {
    return await refuseRead(
      deps.supabase,
      route,
      { userId, accountId: account.id },
      errorRead(502, "TIKTOK_CREATOR_INFO_UNAVAILABLE", "Unable to retrieve TikTok creator info right now."),
    );
  }

  const known = lookup.interactionFlagsKnown;
  const maxDuration =
    lookup.kind === "blocked" && (lookup.capabilities === null || creator.maxVideoPostDurationSec <= 0)
      ? null
      : creator.maxVideoPostDurationSec;

  return okRead({
    social_account_id: account.id,
    privacy_level_options: filteredPrivacy,
    comment_disabled: known?.comment === true ? creator.commentDisabled : null,
    duet_disabled: known?.duet === true ? creator.duetDisabled : null,
    stitch_disabled: known?.stitch === true ? creator.stitchDisabled : null,
    max_video_post_duration_sec: maxDuration,
    creator_posting_blocked: creator.postingBlocked,
    posting_blocked_reason: creator.postingBlockedReason,
  });
}

export async function handleGetTikTokCreatorInfo(
  req: Request,
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  return toReadResponse(req, await getTikTokCreatorInfoForOwner({ supabase, fetcher }, userId, url));
}
