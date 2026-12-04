import { fetchPinterestBoards } from "../_shared/pinterestBoards.ts";
import { fetchNormalizedTikTokCreatorInfo } from "../_shared/tiktokCreatorInfo.ts";
import {
  errorRead,
  okRead,
  refuseRead,
  resolveOwnedSingleAccount,
  toReadResponse,
  type ReadResult,
} from "./readRouteHelpers.ts";

export interface PlatformLookupDeps {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  fetcher?: typeof fetch;
}

export async function listPinterestBoardsForOwner(
  deps: PlatformLookupDeps,
  userId: string,
  url: URL,
): Promise<ReadResult> {
  const route = "/api/v1/pinterest/boards";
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
  const boardsResult = await fetchPinterestBoards(account.access_token!, {
    fetcher: deps.fetcher ?? fetch,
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

  return okRead({
    social_account_id: account.id,
    boards: boardsResult.boards.map((board) => ({
      id: board.id,
      name: board.name,
      privacy: board.privacy,
      pin_count: board.pin_count,
    })),
  });
}

export async function handleListPinterestBoards(
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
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
  return okRead({
    social_account_id: account.id,
    creator_username: creator.username,
    creator_nickname: creator.nickname,
    privacy_level_options: [...creator.privacyLevelOptions],
    comment_disabled: creator.commentDisabled,
    duet_disabled: creator.duetDisabled,
    stitch_disabled: creator.stitchDisabled,
    max_video_post_duration_sec: creator.maxVideoPostDurationSec,
    creator_posting_blocked: creator.postingBlocked,
    posting_blocked_reason: creator.postingBlockedReason,
  });
}

export async function handleGetTikTokCreatorInfo(
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  url: URL,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  return toReadResponse(req, await getTikTokCreatorInfoForOwner({ supabase, fetcher }, userId, url));
}
