import { supabase } from "@/integrations/supabase/client";
import {
  POSTGREST_LOCK_NOT_AVAILABLE,
  WHATSAPP_INSTANCE_REMOVAL_FAILED,
  WHATSAPP_OPERATION_IN_PROGRESS,
  readEdgeRefusalCode,
} from "@/lib/whatsappOperationCodes";

export const DELETE_BLOCKED_BY_RECORDS = "blocked_by_records";
export const DELETE_REQUIRES_ADMIN = "requires_admin";
export const DELETE_REQUIRES_CONNECTOR = "requires_connector";
export const DELETE_NOT_DELETED = "not_deleted";
export const DELETE_FAILED = "delete_failed";
export const DELETE_REMOTE_LOGOUT_UNCONFIRMED = "remote_logout_unconfirmed";
/** Another operation owns the number right now. The same delete succeeds later. */
export const DELETE_ACCOUNT_BUSY = "account_busy";
/** The phone session was closed, but the provider's instance could not be removed. */
export const DELETE_INSTANCE_REMOVAL_FAILED = "instance_removal_failed";

export type WhatsAppDeleteFailure =
  | typeof DELETE_BLOCKED_BY_RECORDS
  | typeof DELETE_REQUIRES_ADMIN
  | typeof DELETE_REQUIRES_CONNECTOR
  | typeof DELETE_NOT_DELETED
  | typeof DELETE_FAILED
  | typeof DELETE_REMOTE_LOGOUT_UNCONFIRMED
  | typeof DELETE_ACCOUNT_BUSY
  | typeof DELETE_INSTANCE_REMOVAL_FAILED;

// What each server code means to the client. `not_found` and `not_deleted` are the same
// outcome for the user: nothing was deleted.
const FAILURE_BY_SERVER_CODE: Record<string, WhatsAppDeleteFailure> = {
  blocked_by_records: DELETE_BLOCKED_BY_RECORDS,
  requires_admin: DELETE_REQUIRES_ADMIN,
  requires_connector: DELETE_REQUIRES_CONNECTOR,
  not_deleted: DELETE_NOT_DELETED,
  not_found: DELETE_NOT_DELETED,
  remote_logout_unconfirmed: DELETE_REMOTE_LOGOUT_UNCONFIRMED,
  [WHATSAPP_OPERATION_IN_PROGRESS]: DELETE_ACCOUNT_BUSY,
  [WHATSAPP_INSTANCE_REMOVAL_FAILED]: DELETE_INSTANCE_REMOVAL_FAILED,
};

/**
 * A refused or failed delete.
 *
 * `code` is the stable value the app branches on. `message` is what a caller that shows
 * the error directly reads, so it is the copy the caller passed in and not the code.
 */
export class WhatsAppDeleteError extends Error {
  constructor(public readonly code: WhatsAppDeleteFailure, message?: string) {
    super(message ?? code);
    this.name = "WhatsAppDeleteError";
  }
}

// A non-2xx answer arrives as an error whose `context` is the Response. Only the `code`
// field of its JSON body is read: no status fallback and no message parsing.
async function readFailure(error: unknown): Promise<WhatsAppDeleteFailure> {
  const code = await readEdgeRefusalCode(error);
  // Own-property check, so a code such as "constructor" cannot match an inherited property.
  // (Object.hasOwn is not in this project's TypeScript lib.)
  if (!code || !Object.prototype.hasOwnProperty.call(FAILURE_BY_SERVER_CODE, code)) return DELETE_FAILED;
  return FAILURE_BY_SERVER_CODE[code];
}

/**
 * The busy failure a browser-side delete was refused with, or null when the delete
 * failed for another reason.
 *
 * The database refuses a delete of a locked row with SQLSTATE 55P03, which PostgREST
 * reports as a 500: only the code in the body says the row was locked, so the status is
 * never read. The lock is not a WhatsApp claim of its own, so the message a caller shows
 * for it has to stay true for any lock wait.
 */
export function whatsappBrowserDeleteFailure(error: unknown): WhatsAppDeleteFailure | null {
  const code = (error as { code?: unknown } | null)?.code;
  return code === POSTGREST_LOCK_NOT_AVAILABLE ? DELETE_ACCOUNT_BUSY : null;
}

/**
 * The error a browser-side delete should report for a locked WhatsApp row.
 *
 * The same race refuses the edge function's delete with `account_operation_in_progress`,
 * so a direct delete answers with the same stable failure. `message` is the copy the
 * caller shows, so the raw code never reaches the reader.
 */
export function whatsappBrowserDeleteError(error: unknown, message: string): unknown {
  const failure = whatsappBrowserDeleteFailure(error);
  return failure ? new WhatsAppDeleteError(failure, message) : error;
}

/**
 * Asks whatsapp-oauth to permanently delete a WhatsApp account. The server allows it only
 * for the user who connected the number while they are a workspace admin or above.
 * `allowActive` is for the Profiles page, which lists live numbers.
 * A Direct QR number whose phone session is still linked is refused by the server
 * (`remote_logout_unconfirmed`) and nothing is deleted. A number another operation holds
 * claimed is refused as busy (`account_operation_in_progress`) and nothing is deleted.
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
