import { supabase } from "@/integrations/supabase/client";

export const DELETE_BLOCKED_BY_RECORDS = "blocked_by_records";
export const DELETE_REQUIRES_ADMIN = "requires_admin";
export const DELETE_REQUIRES_CONNECTOR = "requires_connector";
export const DELETE_NOT_DELETED = "not_deleted";
export const DELETE_FAILED = "delete_failed";
export const DELETE_REMOTE_LOGOUT_UNCONFIRMED = "remote_logout_unconfirmed";

export type WhatsAppDeleteFailure =
  | typeof DELETE_BLOCKED_BY_RECORDS
  | typeof DELETE_REQUIRES_ADMIN
  | typeof DELETE_REQUIRES_CONNECTOR
  | typeof DELETE_NOT_DELETED
  | typeof DELETE_FAILED
  | typeof DELETE_REMOTE_LOGOUT_UNCONFIRMED;

// What each server code means to the client. `not_found` and `not_deleted` are the same
// outcome for the user: nothing was deleted.
const FAILURE_BY_SERVER_CODE: Record<string, WhatsAppDeleteFailure> = {
  blocked_by_records: DELETE_BLOCKED_BY_RECORDS,
  requires_admin: DELETE_REQUIRES_ADMIN,
  requires_connector: DELETE_REQUIRES_CONNECTOR,
  not_deleted: DELETE_NOT_DELETED,
  not_found: DELETE_NOT_DELETED,
  remote_logout_unconfirmed: DELETE_REMOTE_LOGOUT_UNCONFIRMED,
};

/** A refused or failed delete. `message` and `code` are the same stable value. */
export class WhatsAppDeleteError extends Error {
  constructor(public readonly code: WhatsAppDeleteFailure) {
    super(code);
    this.name = "WhatsAppDeleteError";
  }
}

// A non-2xx answer arrives as an error whose `context` is the Response. Only the `code`
// field of its JSON body is read: no status fallback and no message parsing.
async function readFailure(error: unknown): Promise<WhatsAppDeleteFailure> {
  const context = (error as { context?: unknown } | null)?.context;
  if (!context || typeof (context as Response).clone !== "function") return DELETE_FAILED;
  const body = await (context as Response).clone().json().catch(() => null);
  const code = body && typeof body === "object" ? (body as { code?: unknown }).code : null;
  // Own-property check, so a code such as "constructor" cannot match an inherited property.
  // (Object.hasOwn is not in this project's TypeScript lib.)
  if (typeof code !== "string" || !Object.prototype.hasOwnProperty.call(FAILURE_BY_SERVER_CODE, code)) return DELETE_FAILED;
  return FAILURE_BY_SERVER_CODE[code];
}

/**
 * Asks whatsapp-oauth to permanently delete a WhatsApp account. The server allows it only
 * for the user who connected the number while they are a workspace admin or above.
 * `allowActive` is for the Profiles page, which lists live numbers.
 * A Direct QR number whose phone session is still linked is refused by the server
 * (`remote_logout_unconfirmed`) and nothing is deleted.
 * Resolves on a confirmed delete; every other outcome rejects with WhatsAppDeleteError.
 */
export async function requestWhatsAppAccountDelete(
  socialAccountId: string,
  options: { allowActive?: boolean } = {},
): Promise<void> {
  const { data, error } = await supabase.functions.invoke("whatsapp-oauth", {
    body: {
      action: "delete_disconnected",
      social_account_id: socialAccountId,
      ...(options.allowActive ? { allow_active: true } : {}),
    },
  });
  if (error) throw new WhatsAppDeleteError(await readFailure(error));
  if (!data?.success) throw new WhatsAppDeleteError(DELETE_NOT_DELETED);
}
