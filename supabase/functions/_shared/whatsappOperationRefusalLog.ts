// The operator-facing record of a refused WhatsApp account operation.
//
// AGENTS.md rule 4: every refusal that answers its caller writes a row, so an
// operator can see why a delete, a pairing or a reconnect did not happen. The
// row carries the account, the operation, the reason and what the live holder
// owns -- and never a claim token, and never the caller's identity: logToDatabase
// enriches a row with the caller's email, name and plan when it is given a
// user_id, and the ids are enough.
//
// The two silent skips of the plan -- the QR refresh and the pairing poll's
// activation -- deliberately write NO row: a scanner polls every two seconds,
// and a second tab would write a row per poll.

import { logToDatabase } from "./logging.ts";

export type WhatsAppOperationName = "pairing" | "delete" | "meta_reconnect";

export interface WhatsAppOperationRefusal {
  /** The WhatsApp account the operation was refused for. */
  accountId: string;
  /** The operation that was refused. */
  operation: WhatsAppOperationName;
  /** Why it was refused: claim_held, claim_lost, account_not_found. */
  reason: string;
  /** The operation the live holder owns, when one holds the claim. */
  heldOperation?: string | null;
  /** The acting user, recorded as an id only. */
  actorId?: string;
}

/** Writes the refusal row. Best effort: a failed log must never change the refusal. */
export async function logTheAccountOperationRefusal(
  admin: unknown,
  source: string,
  refusal: WhatsAppOperationRefusal,
): Promise<void> {
  await logToDatabase(admin, {
    level: "warn",
    category: "edge",
    source,
    message:
      `WhatsApp ${refusal.operation} refused: the account operation was not granted`,
    metadata: {
      event: "whatsapp_account_operation_refused",
      account_id: refusal.accountId,
      operation: refusal.operation,
      reason: refusal.reason,
      held_operation: refusal.heldOperation ?? null,
      ...(refusal.actorId ? { actor_id: refusal.actorId } : {}),
    },
  });
}
