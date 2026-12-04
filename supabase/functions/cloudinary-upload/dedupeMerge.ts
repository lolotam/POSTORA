export interface DuplicateMediaRow {
  id: string;
  platforms?: unknown;
  social_account_ids?: unknown;
}

export interface DuplicateUpdateFilterChain {
  eq(column: string, value: unknown): DuplicateUpdateFilterChain;
  is(column: string, value: null): DuplicateUpdateFilterChain;
  select(columns: string): Promise<{
    data: Array<{ id: string }> | null;
    error: { message?: string } | null;
  }>;
}

export interface DuplicateSelectFilterChain {
  eq(column: string, value: unknown): DuplicateSelectFilterChain;
  maybeSingle(): Promise<{
    data: DuplicateMediaRow | null;
    error: { message?: string } | null;
  }>;
}

export interface DuplicateMergeTable {
  update(values: {
    platforms: string[];
    social_account_ids: string[];
  }): DuplicateUpdateFilterChain;
  select(columns: string): DuplicateSelectFilterChain;
}

export interface DuplicateMergeClient {
  from(table: string): DuplicateMergeTable;
}

export type DuplicateMergeResult =
  | { ok: true }
  | { ok: false; status: 409 | 500; error: string };

const MAX_MERGE_ATTEMPTS = 4;

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string");
}

/**
 * Formats a JS string array as a PostgreSQL `text[]` literal (`{"a","b"}`)
 * because `@supabase/postgrest-js` `.eq(col, array)` stringifies arrays with
 * commas without braces, which PostgREST rejects on `text[]` columns.
 */
export function formatPgTextArray(items: string[]): string {
  const escaped = items.map((item) => {
    const safe = item.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${safe}"`;
  });
  return `{${escaped.join(",")}}`;
}

/**
 * Merges `platforms` and `socialAccountIds` onto an existing deduplicated `media_files` row
 * using optimistic concurrency (conditional update against the observed array snapshot + retry),
 * preventing concurrent duplicate uploads from overwriting each other's associations.
 */
export async function mergeDuplicateAssociations(
  dbClient: DuplicateMergeClient,
  userId: string,
  existingFile: DuplicateMediaRow,
  platforms: string[],
  socialAccountIds: string[],
): Promise<DuplicateMergeResult> {
  if (platforms.length === 0 && socialAccountIds.length === 0) {
    return { ok: true };
  }

  let current = existingFile;
  for (let attempt = 0; attempt < MAX_MERGE_ATTEMPTS; attempt++) {
    const existingPlatforms = normalizeStringArray(current.platforms);
    const existingAccountIds = normalizeStringArray(current.social_account_ids);
    const mergedPlatforms = [...new Set([...existingPlatforms, ...platforms])];
    const mergedAccountIds = [...new Set([...existingAccountIds, ...socialAccountIds])];

    if (
      mergedPlatforms.length === existingPlatforms.length &&
      mergedAccountIds.length === existingAccountIds.length
    ) {
      return { ok: true };
    }

    let updateQuery = dbClient
      .from("media_files")
      .update({
        platforms: mergedPlatforms,
        social_account_ids: mergedAccountIds,
      })
      .eq("id", current.id)
      .eq("user_id", userId);

    updateQuery = current.platforms == null
      ? updateQuery.is("platforms", null)
      : updateQuery.eq("platforms", formatPgTextArray(existingPlatforms));
    updateQuery = current.social_account_ids == null
      ? updateQuery.is("social_account_ids", null)
      : updateQuery.eq("social_account_ids", formatPgTextArray(existingAccountIds));

    const { data: updatedRows, error: updateError } = await updateQuery.select("id");
    if (updateError) {
      return { ok: false, status: 500, error: updateError.message || "Failed to merge media associations" };
    }
    if (Array.isArray(updatedRows) && updatedRows.length > 0) {
      return { ok: true };
    }

    const { data: latest, error: refetchError } = await dbClient
      .from("media_files")
      .select("id, platforms, social_account_ids")
      .eq("id", current.id)
      .eq("user_id", userId)
      .maybeSingle();
    if (refetchError) {
      return { ok: false, status: 500, error: refetchError.message || "Failed to reload duplicate media row" };
    }
    if (!latest) {
      return { ok: false, status: 409, error: "Duplicate media row changed concurrently" };
    }
    current = latest;
  }

  return { ok: false, status: 409, error: "Concurrent duplicate update conflict" };
}
