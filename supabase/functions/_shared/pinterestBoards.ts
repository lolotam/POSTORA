/**
 * Shared Pinterest v5 boards fetcher used by both post validation in
 * `n8n-api/index.ts` and the `GET /api/v1/pinterest/boards` lookup route.
 */

import { fetchTextWithDeadline } from "./request-timeout.ts";

export interface PinterestBoardItem {
  id: string;
  name: string;
  privacy: string | null;
  pin_count: number | null;
  owner_username: string | null;
}

export type PinterestBoardsFetchResult =
  | { ok: true; boards: PinterestBoardItem[]; nextBookmark: string | null }
  | { ok: false; status?: number };

export interface FetchPinterestBoardsOptions {
  bookmark?: string | null;
  stopOnBoardId?: string | null;
  maxPages?: number;
  deadlineMs?: number;
  fetcher?: typeof fetch;
}

function normalizeBoardItem(raw: unknown): PinterestBoardItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "string" || row.id.trim().length === 0) return null;
  const rawOwner = row.owner && typeof row.owner === "object" && !Array.isArray(row.owner)
    ? (row.owner as Record<string, unknown>)
    : null;
  const ownerUsername =
    rawOwner && typeof rawOwner.username === "string" && rawOwner.username.trim().length > 0
      ? rawOwner.username.trim()
      : null;
  return {
    id: row.id,
    name: typeof row.name === "string" ? row.name : "",
    privacy: typeof row.privacy === "string" ? row.privacy : null,
    pin_count: typeof row.pin_count === "number" && Number.isFinite(row.pin_count)
      ? row.pin_count
      : null,
    owner_username: ownerUsername,
  };
}

/**
 * Page through `https://api.pinterest.com/v5/boards` within `deadlineMs`.
 * Returns `{ ok: false, status }` on non-2xx responses, malformed payloads,
 * or timeout without forwarding raw upstream error bodies.
 */
export async function fetchPinterestBoards(
  accessToken: string,
  options: FetchPinterestBoardsOptions = {},
): Promise<PinterestBoardsFetchResult> {
  const fetcher = options.fetcher ?? fetch;
  const boards: PinterestBoardItem[] = [];
  const maxPages = options.maxPages ?? 20;
  const deadlineMs = options.deadlineMs ?? Date.now() + 15_000;
  let bookmark: string | null =
    typeof options.bookmark === "string" && options.bookmark.trim().length > 0
      ? options.bookmark.trim()
      : null;
  const seenBookmarks = new Set<string>(bookmark ? [bookmark] : []);

  for (let page = 0; page < maxPages; page++) {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      return { ok: false };
    }

    const url = new URL("https://api.pinterest.com/v5/boards");
    url.searchParams.set("page_size", "250");
    if (bookmark) url.searchParams.set("bookmark", bookmark);

    let res: Response;
    let text: string;
    try {
      ({ response: res, text } = await fetchTextWithDeadline(
        url.toString(),
        { headers: { Authorization: `Bearer ${accessToken}` } },
        Math.max(1, remainingMs),
        fetcher,
      ));
    } catch {
      return { ok: false };
    }

    if (!res.ok) {
      return { ok: false, status: res.status };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false };
    }

    const data = parsed as { items?: unknown; bookmark?: unknown };
    if (!Array.isArray(data.items)) {
      return { ok: false };
    }

    for (const item of data.items) {
      const normalized = normalizeBoardItem(item);
      if (normalized) boards.push(normalized);
    }

    const nextBookmark =
      typeof data.bookmark === "string" && data.bookmark.trim().length > 0
        ? data.bookmark.trim()
        : null;
    if (nextBookmark && seenBookmarks.has(nextBookmark)) {
      return { ok: false };
    }
    if (nextBookmark) {
      seenBookmarks.add(nextBookmark);
    }
    bookmark = nextBookmark;

    if (!bookmark || (options.stopOnBoardId && boards.some((b) => b.id === options.stopOnBoardId))) {
      break;
    }
  }

  return { ok: true, boards, nextBookmark: bookmark };
}
