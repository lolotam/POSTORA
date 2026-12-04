/**
 * Shared Pinterest v5 boards fetcher used by both post validation in
 * `n8n-api/index.ts` and the `GET /api/v1/pinterest/boards` lookup route.
 */

export interface PinterestBoardItem {
  id: string;
  name: string;
  privacy: string | null;
  pin_count: number | null;
}

export type PinterestBoardsFetchResult =
  | { ok: true; boards: PinterestBoardItem[] }
  | { ok: false; status?: number };

export interface FetchPinterestBoardsOptions {
  stopOnBoardId?: string | null;
  maxPages?: number;
  deadlineMs?: number;
  fetcher?: typeof fetch;
}

function normalizeBoardItem(raw: unknown): PinterestBoardItem | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "string" || row.id.trim().length === 0) return null;
  return {
    id: row.id,
    name: typeof row.name === "string" ? row.name : "",
    privacy: typeof row.privacy === "string" ? row.privacy : null,
    pin_count: typeof row.pin_count === "number" && Number.isFinite(row.pin_count)
      ? row.pin_count
      : null,
  };
}

/**
 * Page through `https://api.pinterest.com/v5/boards` within `deadlineMs`.
 * Returns `{ ok: false, status }` on non-2xx responses or timeout without
 * forwarding raw upstream error bodies.
 */
export async function fetchPinterestBoards(
  accessToken: string,
  options: FetchPinterestBoardsOptions = {},
): Promise<PinterestBoardsFetchResult> {
  const fetcher = options.fetcher ?? fetch;
  const boards: PinterestBoardItem[] = [];
  const maxPages = options.maxPages ?? 20;
  const deadlineMs = options.deadlineMs ?? Date.now() + 15_000;
  let bookmark: string | null = null;

  for (let page = 0; page < maxPages; page++) {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      return { ok: false };
    }

    const url = new URL("https://api.pinterest.com/v5/boards");
    url.searchParams.set("page_size", "250");
    if (bookmark) url.searchParams.set("bookmark", bookmark);

    let res: Response;
    try {
      res = await fetcher(url.toString(), {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(Math.max(1, remainingMs)),
      });
    } catch {
      return { ok: false };
    }

    if (!res.ok) {
      return { ok: false, status: res.status };
    }

    let data: { items?: unknown[]; bookmark?: string | null };
    try {
      data = await res.json() as { items?: unknown[]; bookmark?: string | null };
    } catch {
      return { ok: false };
    }

    const rawItems = Array.isArray(data.items) ? data.items : [];
    for (const item of rawItems) {
      const normalized = normalizeBoardItem(item);
      if (normalized) boards.push(normalized);
    }

    bookmark = typeof data.bookmark === "string" && data.bookmark.length > 0
      ? data.bookmark
      : null;
    if (!bookmark || (options.stopOnBoardId && boards.some((b) => b.id === options.stopOnBoardId))) {
      break;
    }
  }

  return { ok: true, boards };
}
