import {
  errorRead,
  okRead,
  parseBoundedPagination,
  refuseRead,
  toReadResponse,
  type ReadResult,
} from "./readRouteHelpers.ts";

const VALID_FILE_TYPES = new Set(["image", "video"]);

/**
 * Extracts a safe display filename from `file_path`, stripping any URL origin,
 * directory prefix, query string, or fragment so a signed URL or token query
 * parameter can never surface in `list_media`.
 */
function safeFilename(rawPath: unknown): string {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) return "";
  const withoutQuery = rawPath.split("?")[0].split("#")[0];
  const segments = withoutQuery.split("/").filter(Boolean);
  return segments.at(-1) ?? "";
}

export async function listMediaForOwner(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  url: URL,
): Promise<ReadResult> {
  const route = "/api/v1/media";
  const paging = parseBoundedPagination(url, 50, 100);
  if (!paging.ok) {
    return await refuseRead(supabase, route, { userId }, paging.result);
  }

  const fileType = url.searchParams.get("file_type");
  if (fileType !== null && !VALID_FILE_TYPES.has(fileType)) {
    return await refuseRead(
      supabase,
      route,
      { userId },
      errorRead(400, "INVALID_REQUEST", "file_type must be 'image' or 'video'."),
    );
  }

  const folderPath = url.searchParams.get("folder_path");
  if (folderPath !== null && folderPath.length > 500) {
    return await refuseRead(
      supabase,
      route,
      { userId },
      errorRead(400, "INVALID_REQUEST", "folder_path must be at most 500 characters."),
    );
  }

  // Never select metadata or return raw file_path URLs: signed URLs and
  // provider metadata blobs must stay off `read` tool responses.
  let query = supabase
    .from("media_files")
    .select(
      "id, file_path, file_type, mime_type, file_size, storage_bucket, folder_path, platforms, keep_forever, created_at, expires_at",
    )
    .eq("user_id", userId);

  if (fileType) {
    query = query.eq("file_type", fileType);
  }
  if (folderPath !== null && folderPath.trim().length > 0) {
    query = query.eq("folder_path", folderPath.trim());
  }

  const { data, error } = await query
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range(paging.offset, paging.offset + paging.limit);

  if (error) {
    console.error("[n8n-api] list media failed:", error.message);
    return errorRead(500, "INTERNAL_ERROR", "Failed to list media files.");
  }

  const rows = Array.isArray(data) ? data as Array<Record<string, unknown>> : [];
  const hasMore = rows.length > paging.limit;
  const page = rows.slice(0, paging.limit).map((row) => ({
    id: String(row.id),
    filename: safeFilename(row.file_path),
    file_type: String(row.file_type ?? ""),
    mime_type: typeof row.mime_type === "string" ? row.mime_type : null,
    file_size: typeof row.file_size === "number" ? row.file_size : null,
    storage_bucket: typeof row.storage_bucket === "string" ? row.storage_bucket : null,
    folder_path: typeof row.folder_path === "string" ? row.folder_path : null,
    platforms: Array.isArray(row.platforms) ? row.platforms.filter((p): p is string => typeof p === "string") : [],
    keep_forever: row.keep_forever === true,
    created_at: typeof row.created_at === "string" ? row.created_at : null,
    expires_at: typeof row.expires_at === "string" ? row.expires_at : null,
  }));

  return okRead({
    limit: paging.limit,
    offset: paging.offset,
    has_more: hasMore,
    media: page,
  });
}

export async function handleListMedia(
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  url: URL,
): Promise<Response> {
  return toReadResponse(req, await listMediaForOwner(supabase, userId, url));
}
