export interface DuplicateMediaRow {
  id: string;
  platforms?: unknown;
  social_account_ids?: unknown;
  /** Absent when the caller did not select the column; then the CAS is not version-fenced. */
  current_object_version?: unknown;
  retention_state?: unknown;
}

export interface DuplicateUpdateFilterChain {
  eq(column: string, value: unknown): DuplicateUpdateFilterChain;
  is(column: string, value: null): DuplicateUpdateFilterChain;
  or(expression: string): DuplicateUpdateFilterChain;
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

export type DuplicateMergeFailureReason = "object_changed" | "db_error" | "merge_conflict";

export type DuplicateMergeResult =
  | { ok: true }
  | { ok: false; status: 409 | 500; error: string; reason: DuplicateMergeFailureReason };

const MAX_MERGE_ATTEMPTS = 4;

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string");
}

/** `undefined` when the column was not selected, otherwise the observed integer or null. */
function normalizeObjectVersion(raw: unknown): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  return typeof raw === "number" && Number.isInteger(raw) ? raw : null;
}

function isBeingDeleted(row: { retention_state?: unknown }): boolean {
  return row.retention_state === "deleting";
}

function objectChanged(): DuplicateMergeResult {
  return {
    ok: false,
    status: 409,
    reason: "object_changed",
    error: "Duplicate media row was replaced or deleted concurrently",
  };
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
 * using optimistic concurrency (conditional update against the observed array snapshot AND
 * the observed `current_object_version`, plus retry), preventing concurrent duplicate
 * uploads from overwriting each other's associations or attaching to an object that was
 * replaced or is being deleted underneath them.
 *
 * `reason: "object_changed"` tells the caller the row itself is gone or replaced, so it may
 * fall through to a fresh upload; `db_error` / `merge_conflict` are real failures.
 */
export async function mergeDuplicateAssociations(
  dbClient: DuplicateMergeClient,
  userId: string,
  existingFile: DuplicateMediaRow,
  platforms: string[],
  socialAccountIds: string[],
): Promise<DuplicateMergeResult> {
  let current = existingFile;
  if (isBeingDeleted(current)) return objectChanged();

  if (platforms.length === 0 && socialAccountIds.length === 0) {
    return { ok: true };
  }

  for (let attempt = 0; attempt < MAX_MERGE_ATTEMPTS; attempt++) {
    if (isBeingDeleted(current)) return objectChanged();
    const observedVersion = normalizeObjectVersion(current.current_object_version);
    const existingPlatforms = normalizeStringArray(current.platforms);
    const existingAccountIds = normalizeStringArray(current.social_account_ids);
    const existingPlatformSet = new Set(existingPlatforms);
    const existingAccountSet = new Set(existingAccountIds);

    // Subset membership, not array length: a legacy row may already hold duplicates.
    if (
      platforms.every((platform) => existingPlatformSet.has(platform)) &&
      socialAccountIds.every((accountId) => existingAccountSet.has(accountId))
    ) {
      return { ok: true };
    }

    const mergedPlatforms = [...new Set([...existingPlatforms, ...platforms])];
    const mergedAccountIds = [...new Set([...existingAccountIds, ...socialAccountIds])];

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
    if (observedVersion !== undefined) {
      updateQuery = observedVersion === null
        ? updateQuery.is("current_object_version", null)
        : updateQuery.eq("current_object_version", observedVersion);
    }

    const { data: updatedRows, error: updateError } = await updateQuery
      .or("retention_state.is.null,retention_state.neq.deleting")
      .select("id, retention_state");
    if (updateError) {
      return {
        ok: false,
        status: 500,
        reason: "db_error",
        error: updateError.message || "Failed to merge media associations",
      };
    }
    if (Array.isArray(updatedRows) && updatedRows.length > 0) {
      return { ok: true };
    }

    const { data: latest, error: refetchError } = await dbClient
      .from("media_files")
      .select("id, platforms, social_account_ids, current_object_version, retention_state")
      .eq("id", current.id)
      .eq("user_id", userId)
      .maybeSingle();
    if (refetchError) {
      return {
        ok: false,
        status: 500,
        reason: "db_error",
        error: refetchError.message || "Failed to reload duplicate media row",
      };
    }
    if (!latest || isBeingDeleted(latest)) return objectChanged();
    if (
      observedVersion !== undefined &&
      normalizeObjectVersion(latest.current_object_version) !== observedVersion
    ) {
      return objectChanged();
    }
    current = latest;
  }

  return {
    ok: false,
    status: 409,
    reason: "merge_conflict",
    error: "Concurrent duplicate update conflict",
  };
}
