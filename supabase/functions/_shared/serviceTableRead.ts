/**
 * The read seam of the service-role tables.
 *
 * The edge functions have no generated database types, so the query builder
 * stays `unknown` on purpose: the driver envelope is validated here and not by
 * the type system. A typed builder port would make the compiler walk the whole
 * generic query builder of every caller.
 *
 * A failed read is NEVER an empty result. The two are different facts and only
 * one of them may be used: an empty list of capability fences looks exactly
 * like the expected absence and would let a stale writer through.
 */

/** The narrow client the service reads go through. */
export interface ServiceTableClient {
  from(table: string): unknown;
}

/**
 * The most rows one service read accepts.
 *
 * It is the row limit of the API itself, so a read that hits it is a read
 * that the API would have cut short.
 */
export const SERVICE_ROW_LIMIT = 1000;

/** One service read. */
export interface ServiceRowRead {
  /** The table the rows are read from. */
  table: string;
  /** The columns the rows answer with. */
  columns: string;
  /** The exact-match filters the rows have to satisfy. */
  filters: ReadonlyArray<readonly [string, string]>;
  /**
   * A PostgREST `or` filter, e.g. `a.eq.1,b.eq.2`.
   *
   * It is how one read reaches two columns of the same table. Two reads of one
   * column each would order the answers in the edge process, where the
   * timestamp precision of the database is already lost.
   */
  or?: string;
  /**
   * The column the newest matching row is picked by.
   *
   * A table whose key is the account alone answers exactly one row. A table
   * that holds one row per CONNECTION answers one row per connection, and a
   * single-row read of it fails for the accounts that were connected more
   * than once. The newest row is the one that describes the account now, so
   * the read is bounded to it.
   */
  orderBy?: string;
  /**
   * The tie-breaker applied after `orderBy`.
   *
   * Two rows may share a timestamp down to the microsecond. Without a second
   * column the database would pick an arbitrary one of them, so the order
   * would not be reproducible.
   */
  orderByTieBreak?: string;
  /**
   * The most rows the read accepts.
   *
   * A list that reaches the limit is treated as a failed read, because the
   * caller cannot know what it did not see.
   */
  limit?: number;
}

/** True when the value is a plain object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The rows of a service-only table.
 *
 * `failed` is a failed read and never an empty list.
 */
export async function readServiceRows(
  client: ServiceTableClient,
  read: ServiceRowRead,
): Promise<{ rows: unknown[]; failed: boolean }> {
  const from = client.from(read.table);
  if (!isRecord(from)) return { rows: [], failed: true };
  const select = from.select;
  if (typeof select !== "function") return { rows: [], failed: true };
  const selected = (select as (columns: string) => unknown).call(from, read.columns);
  if (!isRecord(selected)) return { rows: [], failed: true };

  let filtered: unknown = selected;
  for (const [column, value] of read.filters) {
    const eq = (filtered as { eq?: unknown }).eq;
    if (typeof eq !== "function") return { rows: [], failed: true };
    filtered = (eq as (column: string, value: string) => unknown).call(filtered, column, value);
    if (!isRecord(filtered)) return { rows: [], failed: true };
  }

  if (read.or) {
    const or = (filtered as { or?: unknown }).or;
    if (typeof or !== "function") return { rows: [], failed: true };
    filtered = (or as (filter: string) => unknown).call(filtered, read.or);
    if (!isRecord(filtered)) return { rows: [], failed: true };
  }

  const limit = (filtered as { limit?: unknown }).limit;
  if (typeof limit !== "function") return { rows: [], failed: true };
  filtered = (limit as (count: number) => unknown).call(filtered, read.limit ?? SERVICE_ROW_LIMIT);
  if (!isRecord(filtered)) return { rows: [], failed: true };

  const answer = await (filtered as unknown as PromiseLike<unknown>);
  if (!isRecord(answer)) return { rows: [], failed: true };
  if (answer.error !== null && answer.error !== undefined) return { rows: [], failed: true };
  const data = answer.data;
  if (!Array.isArray(data)) return { rows: [], failed: true };
  // A list that reached the limit is a list that may have more rows than the
  // caller saw, so it is a failed read and not a short list.
  if (data.length >= (read.limit ?? SERVICE_ROW_LIMIT)) return { rows: [], failed: true };
  return { rows: data, failed: false };
}

/**
 * One row of a service-only table.
 *
 * `failed` is a failed read and never an absent row.
 */
export async function readServiceRow(
  client: ServiceTableClient,
  read: ServiceRowRead,
): Promise<{ row: unknown; failed: boolean }> {
  const from = client.from(read.table);
  if (!isRecord(from)) return { row: null, failed: true };
  const select = from.select;
  if (typeof select !== "function") return { row: null, failed: true };
  const selected = (select as (columns: string) => unknown).call(from, read.columns);
  if (!isRecord(selected)) return { row: null, failed: true };

  let filtered: unknown = selected;
  for (const [column, value] of read.filters) {
    const eq = (filtered as { eq?: unknown }).eq;
    if (typeof eq !== "function") return { row: null, failed: true };
    filtered = (eq as (column: string, value: string) => unknown).call(filtered, column, value);
    if (!isRecord(filtered)) return { row: null, failed: true };
  }

  if (read.or) {
    const or = (filtered as { or?: unknown }).or;
    if (typeof or !== "function") return { row: null, failed: true };
    filtered = (or as (filter: string) => unknown).call(filtered, read.or);
    if (!isRecord(filtered)) return { row: null, failed: true };
  }

  if (read.orderBy) {
    const order = (filtered as { order?: unknown }).order;
    if (typeof order !== "function") return { row: null, failed: true };
    filtered = (order as (column: string, options: { ascending: boolean }) => unknown)
      .call(filtered, read.orderBy, { ascending: false });
    if (!isRecord(filtered)) return { row: null, failed: true };

    if (read.orderByTieBreak) {
      const tieBreak = (filtered as { order?: unknown }).order;
      if (typeof tieBreak !== "function") return { row: null, failed: true };
      filtered = (tieBreak as (column: string, options: { ascending: boolean }) => unknown)
        .call(filtered, read.orderByTieBreak, { ascending: false });
      if (!isRecord(filtered)) return { row: null, failed: true };
    }

    const limit = (filtered as { limit?: unknown }).limit;
    if (typeof limit !== "function") return { row: null, failed: true };
    filtered = (limit as (count: number) => unknown).call(filtered, 1);
    if (!isRecord(filtered)) return { row: null, failed: true };
  }

  const maybeSingle = (filtered as { maybeSingle?: unknown }).maybeSingle;
  if (typeof maybeSingle !== "function") return { row: null, failed: true };
  const answer = await (maybeSingle as () => PromiseLike<unknown>).call(filtered);
  if (!isRecord(answer)) return { row: null, failed: true };
  if (answer.error !== null && answer.error !== undefined) return { row: null, failed: true };
  return { row: answer.data, failed: false };
}
