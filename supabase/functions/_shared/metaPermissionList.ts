/**
 * The Meta permission list, read strictly.
 *
 * WHY THIS IS STRICT
 *
 * The permission list decides what the capability record claims about the
 * grant. A list that was never validated can turn two different facts into
 * one:
 *
 *  - an error answer that happens to carry an array, or a list whose entries
 *    are all filtered out, would be published as "Meta granted nothing",
 *    which is a claim about the grant that nobody made;
 *  - a granted entry without a usable permission name would be written into
 *    the capability record as a granted scope, and the record would then name
 *    a scope that does not exist.
 *
 * So a permission read is authoritative only when the answer is a successful
 * response whose `data` is a list of entries that each name a permission and
 * carry a status. A valid but empty list is an authoritative empty grant, and
 * it is kept apart from a failed read.
 */

/** The outcome of one permission read. */
export interface MetaPermissionList {
  /**
   * The permissions Meta granted, when the answer was a valid list.
   *
   * `null` means the read was not authoritative. It is never an empty list:
   * "nothing was granted" and "we do not know" are different facts.
   */
  grantedScopes: string[] | null;
  /** The reason the read was not authoritative, when it was not. */
  errorCode: string | null;
}

/**
 * The status values Meta answers with.
 *
 * A status outside this list means the answer is not a permission list.
 */
const PERMISSION_STATUSES = ["granted", "declined", "expired"];

/**
 * Reads a Meta permission answer.
 *
 * The answer is authoritative only when the response succeeded, the body
 * carries no error and every entry of `data` names a permission and carries
 * one of the known statuses.
 */
export function readMetaPermissionList(responseOk: boolean, body: unknown): MetaPermissionList {
  if (!responseOk) return { grantedScopes: null, errorCode: "permissions_http_error" };
  if (!isRecord(body)) return { grantedScopes: null, errorCode: "permissions_response_invalid" };
  if (body.error !== null && body.error !== undefined) {
    return { grantedScopes: null, errorCode: "permissions_response_invalid" };
  }
  const data = body.data;
  if (!Array.isArray(data)) return { grantedScopes: null, errorCode: "permissions_list_invalid" };

  const granted: string[] = [];
  for (const entry of data) {
    if (!isRecord(entry)) return { grantedScopes: null, errorCode: "permissions_entry_invalid" };
    const permission = entry.permission;
    const status = entry.status;
    if (typeof permission !== "string" || permission.length === 0) {
      return { grantedScopes: null, errorCode: "permissions_entry_invalid" };
    }
    if (typeof status !== "string" || !PERMISSION_STATUSES.includes(status)) {
      return { grantedScopes: null, errorCode: "permissions_entry_invalid" };
    }
    if (status === "granted") granted.push(permission);
  }
  granted.sort();
  return { grantedScopes: granted, errorCode: null };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
