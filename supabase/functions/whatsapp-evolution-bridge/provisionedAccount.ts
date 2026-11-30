// The cleanup of a WhatsApp account that a new-connection request provisioned.
//
// WHY IT IS ITS OWN MODULE
// ------------------------
// The removal is the only place where two claims meet, and the rule is easy to
// get wrong: delete_whatsapp_account_with_claim refuses a claim that is not a
// `delete` claim (migration 20261130120000), so the `pairing` claim the new
// connection holds cannot remove the row. The removal therefore releases the
// pairing claim and takes a `delete` claim of its own.
//
// The window between the two claims is harmless: the row is a `pending_`
// attempt nobody can see, and the only other operation that could take that
// account is the pending sweep, which removes the same row.

import {
  claimClientFrom,
  createWhatsAppAccountOperationClaim,
  WHATSAPP_CLAIM_TTL_SECONDS,
  type WhatsAppClaimClient,
} from "../_shared/whatsappAccountOperationClaim.ts";

/** The account a new connection request provisioned. */
export interface ProvisionedAccount {
  socialAccountId: string;
  userId: string;
  workspaceId: string;
}

export interface ProvisionedAccountRemoval {
  /** The service client, for the claim RPCs. */
  admin: WhatsAppClaimClient;
  account: ProvisionedAccount;
  /**
   * Releases the pairing claim this request holds, when it holds one. The
   * fenced delete refuses a `pairing` claim, so it must go first.
   */
  releasePairingClaim?: () => Promise<void>;
}

/**
 * Removes the pending attempt a new connection request left behind.
 *
 * True when the row is gone. False when it could not be removed, so the
 * caller can log it and leave the attempt for the pending sweep.
 */
export async function removeProvisionedAccount(
  removal: ProvisionedAccountRemoval,
): Promise<boolean> {
  await removal.releasePairingClaim?.();
  const claim = createWhatsAppAccountOperationClaim(
    claimClientFrom(removal.admin),
    {
      scope: {
        userId: removal.account.userId,
        workspaceId: removal.account.workspaceId,
        holderUserId: removal.account.userId,
        holderSource: "whatsapp-evolution-bridge",
      },
    },
  );
  const acquired = await claim.acquire({
    accountId: removal.account.socialAccountId,
    operation: "delete",
    ttlSeconds: WHATSAPP_CLAIM_TTL_SECONDS.short,
  });
  // Another operation holds the account, or the arguments were refused. The
  // attempt stays for the pending sweep.
  if (!acquired.ok) return false;
  try {
    const deleted = await claim.deleteAccount(acquired.handle, {
      userId: removal.account.userId,
      workspaceId: removal.account.workspaceId,
      connectionMode: "evolution_qr",
      requireInactive: true,
    });
    // The instance row goes with the account: the pairing row's foreign key
    // cascades, so nothing is left pointing at a removed account.
    return deleted.ok;
  } finally {
    await claim.release(acquired.handle);
  }
}
