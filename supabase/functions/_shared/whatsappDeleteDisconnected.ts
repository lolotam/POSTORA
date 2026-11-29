import {
  requireWhatsAppWorkspaceAccess,
  WhatsAppAccessError,
  type WhatsAppWorkspaceAccessClient,
} from "./whatsappWorkspaceAccess.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOREIGN_KEY_VIOLATION = "23503";

export type WhatsAppDeleteCode =
  | "invalid_request"
  | "requires_admin"
  | "requires_connector"
  | "not_found"
  | "not_deleted"
  | "blocked_by_records";

// Structural types, like whatsappDisconnect.ts: the module needs the one query it
// issues, and a hand-written fake of exactly this shape keeps the tests dependency-free.
export interface WhatsAppDeleteFilter {
  eq(column: string, value: unknown): WhatsAppDeleteFilter;
  select(columns: string): PromiseLike<{ data: unknown; error: unknown }>;
}

export interface WhatsAppDeleteAdmin {
  from(table: string): { delete(): WhatsAppDeleteFilter };
}

export interface WhatsAppDeleteDeps {
  accessClient: WhatsAppWorkspaceAccessClient;
  admin: WhatsAppDeleteAdmin;
}

export interface WhatsAppDeleteInput {
  userId: string;
  socialAccountId: unknown;
  allowActive?: unknown;
}

export type WhatsAppDeleteResult =
  | { status: 200; body: { success: true }; deleted: { accountId: string; workspaceId: string } }
  | { status: 400 | 403 | 404 | 409; body: { error: string; code: WhatsAppDeleteCode } };

function refusal(
  status: 400 | 403 | 404 | 409,
  code: WhatsAppDeleteCode,
  error: string,
): WhatsAppDeleteResult {
  return { status, body: { error, code } };
}

/**
 * Permanently deletes a WhatsApp account.
 *
 * The rule: a signed-in user may delete a WhatsApp social_accounts row only when
 * row.user_id is that user AND that user's role in row.workspace_id is owner or admin.
 * Only the user who connected the number may delete it, and only while they hold
 * workspace role admin or above.
 *
 * By default only a disconnected (inactive) row can match. `allowActive` drops that one
 * filter for the Profiles page, which lists live numbers; authorisation is the same.
 * A Direct QR (evolution_qr) row is never matched while it is active: the Profiles flow
 * disconnects it first, which deactivates it, so `allowActive` stays valid only for
 * cloud_api and coexistence. A row whose connection mode is unknown (null) is treated
 * like a Direct QR row, because an unknown mode proves nothing about the session behind
 * an active row.
 *
 * The delete repeats every condition in its own filter (id, connector, platform,
 * workspace, and inactive unless allowed), so a row that changed after the access check
 * matches nothing instead of being removed. When an active row is unlocked, the filter
 * also pins the connection mode observed at read time: a row that turned into a Direct QR
 * number in between is not the row the caller proved they may delete.
 * Zero rows is a refusal, never a success.
 * A WhatsApp row always has a workspace (social_accounts_whatsapp_needs_workspace); a
 * row without one cannot match the workspace filter and is refused, not deleted.
 * Unexpected errors are thrown for the entrypoint to sanitise.
 */
export async function deleteDisconnectedWhatsAppAccount(
  input: WhatsAppDeleteInput,
  deps: WhatsAppDeleteDeps,
): Promise<WhatsAppDeleteResult> {
  const { socialAccountId, allowActive } = input;
  if (typeof socialAccountId !== "string" || !UUID_PATTERN.test(socialAccountId)) {
    return refusal(400, "invalid_request", "Invalid social_account_id");
  }
  if (allowActive !== undefined && typeof allowActive !== "boolean") {
    return refusal(400, "invalid_request", "Invalid allow_active");
  }

  let workspaceId: string;
  let connectionMode: "cloud_api" | "coexistence" | "evolution_qr" | null;
  try {
    const access = await requireWhatsAppWorkspaceAccess(
      deps.accessClient, input.userId, socialAccountId, "admin",
    );
    if (access.ownerId !== input.userId) {
      return refusal(403, "requires_connector", "Only the user who connected this WhatsApp account can delete it");
    }
    workspaceId = access.workspaceId;
    connectionMode = access.connectionMode;
  } catch (err) {
    if (!(err instanceof WhatsAppAccessError)) throw err;
    return err.status === 403
      ? refusal(403, "requires_admin", "WhatsApp workspace role 'admin' or above required")
      : refusal(404, "not_found", "WhatsApp account not found");
  }

  // A Direct QR number is deleted only after it is disconnected: its session is logged out
  // first, which deactivates the row. `allowActive` unlocks an active row only for the two
  // modes the Profiles page lists as live numbers -- cloud_api and coexistence -- and for
  // no other mode, including one that is not known at all.
  //
  // The unlocked mode is also part of the delete filter: the read proved the caller may
  // delete a cloud_api (or coexistence) number, so a row that changed mode in between --
  // a Direct QR number that went live, say -- is not that row and must match nothing.
  const unlockedMode =
    allowActive === true && (connectionMode === "cloud_api" || connectionMode === "coexistence")
      ? connectionMode
      : null;

  let filter = deps.admin
    .from("social_accounts")
    .delete()
    .eq("id", socialAccountId)
    .eq("user_id", input.userId)
    .eq("platform", "whatsapp")
    .eq("workspace_id", workspaceId);
  if (unlockedMode) {
    filter = filter.eq("connection_mode", unlockedMode);
  } else {
    filter = filter.eq("is_active", false);
  }
  const { data, error } = await filter.select("id");

  if (error) {
    // A record Postora has to keep still points at the account. Retrying cannot clear it.
    if ((error as { code?: unknown }).code === FOREIGN_KEY_VIOLATION) {
      return refusal(409, "blocked_by_records", "Records that must be kept or removed first still reference this WhatsApp account");
    }
    throw error;
  }
  if (!Array.isArray(data) || data.length === 0) {
    return refusal(404, "not_deleted", "WhatsApp account is not disconnected or no longer exists");
  }

  return { status: 200, body: { success: true }, deleted: { accountId: socialAccountId, workspaceId } };
}
