// Connection reconciliation for the bridge poll path. Extracted from index.ts so the
// mismatch contract is importable and testable on its own: every caller must observe a
// refused phone as the same durable state, never as "still connected".
import { NumberMismatchError, syncEvolutionAccountConnection } from "../_shared/evolutionQrAccount.ts";
import { handleNumberMismatch } from "../_shared/numberMismatch.ts";
import type { EvolutionApi } from "../_shared/evolutionApi.ts";
import {
  claimClientFrom,
  createWhatsAppAccountOperationClaim,
  WhatsAppClaimDeadlineError,
  WHATSAPP_CLAIM_TTL_SECONDS,
  type WhatsAppAccountOperationClaim,
} from "../_shared/whatsappAccountOperationClaim.ts";

// The admin seam is exactly what syncEvolutionAccountConnection accepts (the Supabase
// service client); spelled through that signature so this module adds no new explicit-any.
export type ReconcileAdmin = Parameters<typeof syncEvolutionAccountConnection>[0];

/**
 * The outcome of a reconciliation.
 *
 * `skipped: "claim_held"` means the activation was not attempted because another
 * operation holds the account's claim. The caller must then report the account as
 * still connecting and must not store a state or start an import: the session the
 * poll saw belongs to an operation that is replacing it.
 *
 * `skipped: "account_not_found"` means the row is gone, which is a different
 * fact: the caller answers 404 rather than reporting a number as connecting.
 */
export type ReconcileResult = {
  ownerNumber: string;
  mismatch: boolean;
  skipped?: "claim_held" | "account_not_found" | "claim_deadline";
};

// A refused phone is a state the owner must see, not an error to swallow. The flag lives
// in account_metadata because getQrStatus checks it BEFORE any provider call, so a stale
// poll cannot resurrect the mismatched session between webhooks.
export function mismatchStatus(account: {
  id: string;
  platform_user_id: string;
  account_metadata?: Record<string, unknown> | null;
}): {
  success: true;
  social_account_id: string;
  qr: null;
  state: "number_mismatch";
  expected_last4: string;
} | null {
  if (account.account_metadata?.number_mismatch !== true) return null;
  // Only the last four digits cross the API: the owner needs to tell which phone is the
  // right one, and the logs and responses carry no more than that.
  return {
    success: true,
    social_account_id: account.id,
    qr: null,
    state: "number_mismatch",
    expected_last4: account.platform_user_id.slice(-4),
  };
}

export async function reconcileAccountConnection(reconciliation: {
  admin: ReconcileAdmin;
  api: EvolutionApi;
  account: { id: string; platform_user_id: string; is_active: boolean };
  instanceName: string;
  state: string;
  userId?: string;
  /** The account's operation claim. Built from the admin client when it is absent. */
  claim?: WhatsAppAccountOperationClaim;
  /** The clock the claim deadline is measured against. Defaults to Date.now. */
  now?: () => number;
}): Promise<ReconcileResult> {
  const { admin, api, account, instanceName } = reconciliation;
  const connection = reconciliation.state.toLowerCase();
  if (connection === "open") {
    if (account.is_active && !account.platform_user_id.startsWith("pending_")) {
      return { ownerNumber: account.platform_user_id, mismatch: false };
    }
    // The activation writes the account row, so it holds the claim: a delete or a
    // reconnect of the same account must not interleave with it. The claim is
    // scoped to the caller's user id, so a guessed account id creates nothing.
    const claim = reconciliation.claim ?? createWhatsAppAccountOperationClaim(
      claimClientFrom(admin),
      {
        now: reconciliation.now,
        scope: {
          userId: reconciliation.userId ?? null,
          workspaceId: null,
          holderUserId: reconciliation.userId ?? null,
          holderSource: "whatsapp-evolution-bridge",
        },
      },
    );
    const acquired = await claim.acquire({
      accountId: account.id,
      operation: "pairing",
      ttlSeconds: WHATSAPP_CLAIM_TTL_SECONDS.short,
    });
    if (!acquired.ok) {
      if (acquired.reason === "account_not_found") {
        // The row is gone. Reporting it as still connecting would be a lie, so
        // the caller answers 404 instead.
        console.log(`[whatsapp-evolution-bridge] account ${account.id}: the activation found no account`);
        return { ownerNumber: account.platform_user_id, mismatch: false, skipped: "account_not_found" };
      }
      if (acquired.reason === "claim_held") {
        // The activation is skipped: the next poll two seconds later either
        // activates the account or finds the row gone. Writing a state here
        // would report a session that another operation is still replacing.
        console.log(
          `[whatsapp-evolution-bridge] account ${account.id}: the activation was skipped (claim_held)`,
        );
        return { ownerNumber: account.platform_user_id, mismatch: false, skipped: "claim_held" };
      }
      // invalid_request means the arguments were refused, which is a defect here
      // and not a fact about the account.
      console.error("[whatsapp-evolution-bridge] the activation claim request was refused as invalid");
      throw new Error("The WhatsApp account operation claim request was invalid");
    }
    const handle = acquired.handle;
    // No provider call and no write may start after the holder's own deadline:
    // the claim would then expire while the activation is still changing the
    // account, and the activation's write is not fenced by the claim.
    const beforeProviderCall = () => claim.beforeProviderCall(handle);
    try {
      try {
        // The bridge runs behind an authenticated user session, so the caller's user id is
        // the tenant scope the mismatch flag requires.
        beforeProviderCall();
        const identity = await api.fetchInstance(instanceName);
        beforeProviderCall();
        const ownerNumber = await syncEvolutionAccountConnection(
          admin,
          account,
          connection,
          identity,
          { userId: reconciliation.userId },
        );
        return { ownerNumber, mismatch: false };
      } catch (error) {
        if (!(error instanceof NumberMismatchError)) throw error;
        // The linked phone is not the stored one: the flag RPC inside the sync already
        // recorded the refusal on the account row and its instance state. The shared
        // handler kills the remote session so it stops answering polls -- a logout
        // failure must not hide the mismatch, the flag is the durable record.
        beforeProviderCall();
        await handleNumberMismatch(api, { instanceName });
        return { ownerNumber: account.platform_user_id, mismatch: true };
      }
    } catch (error) {
      // The holder's own window closed: the activation did not happen, and the
      // next poll either activates the account or finds the row gone. The poll
      // answers 200 by design, so this is a skip and not an error.
      if (error instanceof WhatsAppClaimDeadlineError) {
        console.log(`[whatsapp-evolution-bridge] account ${account.id}: the activation was skipped (claim_deadline)`);
        return { ownerNumber: account.platform_user_id, mismatch: false, skipped: "claim_deadline" };
      }
      throw error;
    } finally {
      await claim.release(handle);
    }
  }
  if (connection === "close" && account.is_active) {
    // Deactivating is always safe, so the close branch takes no claim.
    await syncEvolutionAccountConnection(admin, account, connection, null);
  }
  return { ownerNumber: account.platform_user_id, mismatch: false };
}
