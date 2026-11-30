// The WhatsApp account operation claim (issue #527 item 3, PR-B).
//
// ONE exclusive, expiring claim per WhatsApp social_accounts row, taken through
// the four SECURITY DEFINER RPCs of migration
// 20261130120000_whatsapp_account_operation_claim.sql, so that two operations on
// the same number cannot overlap: a QR reconnect, a QR refresh, a pairing start,
// the pairing poll's activation, the permanent delete and the Meta reconnect.
//
// WHY A WRAPPER AND NOT FOUR CALL SITES
// ------------------------------------
//   The rules the claim depends on are not obvious and must hold everywhere:
//     - An RPC that ERRORS is thrown. Reading it as "free" would let a second
//       operation start on an account the first one still holds (AGENTS.md
//       rule 3).
//     - A provider call may only START before the local deadline. The deadline
//       is local elapsed time, not the database clock, so clock skew between
//       the edge runtime and Postgres cannot matter.
//     - A release may not follow a write. The release RPC touches the claim row
//       alone, so a write after it would race the next holder.
//     - A fenced save or a fenced delete CONSUMES the claim: both remove the
//       claim row in the same transaction. Releasing afterwards would log a
//       failure for a release that did its job, so the handle records the
//       consumption and the release is skipped.
//
//   Four call sites, each re-deriving those rules, is four places for the next
//   operation to get one of them wrong.

// The RPC names are the contract of migration 20261130120000. They are written
// out here rather than derived, so a rename of an RPC cannot be a silent
// behaviour change on one path.
const WHATSAPP_CLAIM_ACQUIRE_RPC = "acquire_whatsapp_account_operation_claim";
const WHATSAPP_CLAIM_RELEASE_RPC = "release_whatsapp_account_operation_claim";
const WHATSAPP_CLAIM_SAVE_PAIRING_RPC = "save_whatsapp_pairing_with_claim";
const WHATSAPP_CLAIM_DELETE_ACCOUNT_RPC = "delete_whatsapp_account_with_claim";

/** The operations the claim table accepts. */
export type WhatsAppClaimOperation = "pairing" | "delete" | "meta_reconnect";

/**
 * The TTLs the plan fixes per path, in seconds.
 *
 * Each is above the path's worst case (the plan's section 1.3): the permanent
 * delete, the QR reconnect, the partner pairing start and the new QR connection
 * make up to five provider calls and two waits; the QR refresh, the pairing
 * poll's activation and the Meta reconnect make one.
 */
export const WHATSAPP_CLAIM_TTL_SECONDS = {
  /** The permanent delete, the QR reconnect, the partner pairing start, the new QR connection. */
  long: 180,
  /** The QR refresh, the pairing poll's activation, the Meta reconnect. */
  short: 60,
} as const;

/**
 * How far before the claim's own expiry a provider call must have STARTED.
 *
 * One Evolution call can take up to 20 s (a 10 s fetch timeout and a 10 s body
 * read). A call that starts 30 s before the expiry is therefore never still
 * running when the claim expires, so no provider call of a lapsed holder can
 * still be changing remote state when the next holder starts.
 */
const WHATSAPP_CLAIM_PROVIDER_GUARD_SECONDS = 30;

/** The client surface the claim RPCs need. Structural, like every other seam. */
export interface WhatsAppClaimClient {
  rpc(
    name: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data?: unknown; error: unknown }>;
}

/**
 * The scope an acquire is bound to.
 *
 * The RPC matches the account row against the scope, so a guessed account id
 * creates nothing. At least one of `userId` and `workspaceId` must be present:
 * the RPC refuses a scope-less acquire with `invalid_request`.
 */
export interface WhatsAppClaimScope {
  /** The acting user, when the caller has one. */
  userId?: string | null;
  /** The acting workspace, when the caller has one. The partner path has no user. */
  workspaceId?: string | null;
  /** The acting user for diagnosis only. The partner path passes null. */
  holderUserId?: string | null;
  /** The edge function name. Diagnostic only, but it is how an operator reads the row. */
  holderSource: string;
}

/** A held claim. The token never leaves this process. */
export interface WhatsAppClaimHandle {
  readonly accountId: string;
  readonly operation: WhatsAppClaimOperation;
  readonly claimToken: string;
  /** The last instant (epoch ms) at which a provider call may still START. */
  readonly deadlineAt: number;
  /** Set once a fenced write consumed the claim; the release is then skipped. */
  consumed: boolean;
}

/** Why an acquire was refused. */
export type WhatsAppClaimRefusalReason =
  | "claim_held"
  | "account_not_found"
  | "invalid_request";

export interface WhatsAppClaimRefusal {
  ok: false;
  reason: WhatsAppClaimRefusalReason;
  /** The operation the live holder holds. Never the holder's token. */
  heldOperation: string | null;
  /** When the live holder's claim expires. */
  heldExpiresAt: string | null;
}

export type WhatsAppClaimAcquisition =
  | { ok: true; handle: WhatsAppClaimHandle }
  | WhatsAppClaimRefusal;

/** Why a fenced pairing save was refused. */
export type WhatsAppClaimSaveRefusalReason =
  | "claim_lost"
  | "account_not_found"
  | "instance_not_found"
  | "invalid_request";

export type WhatsAppClaimSaveResult =
  | { ok: true }
  | { ok: false; reason: WhatsAppClaimSaveRefusalReason };

/** Why a fenced delete was refused. */
export type WhatsAppClaimDeleteRefusalReason =
  | "claim_lost"
  | "not_deleted"
  | "not_authorised"
  | "invalid_request";

export type WhatsAppClaimDeleteResult =
  | { ok: true }
  | { ok: false; reason: WhatsAppClaimDeleteRefusalReason };

export interface WhatsAppClaimAcquireInput {
  accountId: string;
  operation: WhatsAppClaimOperation;
  ttlSeconds: number;
}

export interface WhatsAppClaimDeleteInput {
  /** The connector, which the RPC checks against the row's own user_id. */
  userId: string;
  /** The row's workspace, which the RPC checks against the row's own workspace_id. */
  workspaceId: string;
  /** The connection mode read at authorisation. The RPC pins it, null included. */
  connectionMode: string | null;
  /** Whether the row must be inactive for the delete to match. */
  requireInactive: boolean;
}

export interface WhatsAppAccountOperationClaim {
  acquire(input: WhatsAppClaimAcquireInput): Promise<WhatsAppClaimAcquisition>;
  /** Best effort. A failed release is logged, never thrown. */
  release(handle: WhatsAppClaimHandle): Promise<void>;
  /** Throws once the holder's deadline has passed. */
  beforeProviderCall(handle: WhatsAppClaimHandle): void;
  /** The fenced QR save: it writes the pairing row and releases the claim together. */
  savePairing(
    handle: WhatsAppClaimHandle,
    qr: string | null,
    state: string | null,
  ): Promise<WhatsAppClaimSaveResult>;
  /** The fenced delete: it repeats the whole delete rule in SQL and removes the row. */
  deleteAccount(
    handle: WhatsAppClaimHandle,
    input: WhatsAppClaimDeleteInput,
  ): Promise<WhatsAppClaimDeleteResult>;
}

/**
 * Thrown when a holder's deadline has passed.
 *
 * A distinct type, because the caller's answer is not "the operation failed"
 * but "this account is busy, try again": the same 409 the loser of a race
 * gets, so the user-facing next step is the same.
 */
export class WhatsAppClaimDeadlineError extends Error {
  constructor(public readonly accountId: string) {
    super("The WhatsApp account operation claim deadline has passed");
    this.name = "WhatsAppClaimDeadlineError";
  }
}

export interface WhatsAppClaimOptions {
  /**
   * The scope every acquire of this wrapper is bound to.
   *
   * The scope belongs to the wrapper and not to the call, because it is a
   * property of the caller: the bridge acts for one user, the partner API for
   * one workspace. At least one of `userId` and `workspaceId` must be present,
   * or the RPC refuses the acquire with `invalid_request`.
   */
  scope: WhatsAppClaimScope;
  /** The injectable clock (epoch ms). Defaults to Date.now. */
  now?: () => number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Adapts a Supabase client to the claim client.
 *
 * The generated rpc builder is typed to its own response union, which no
 * structural interface can match, so the narrowing happens once here instead of
 * at every call site that holds a service-role client.
 */
export function claimClientFrom(admin: unknown): WhatsAppClaimClient {
  const client = admin as {
    rpc(
      name: string,
      args: Record<string, unknown>,
    ): PromiseLike<{ data?: unknown; error: unknown }>;
  };
  return { rpc: (name, args) => client.rpc(name, args) };
}

/**
 * Marks the claim as consumed, so the release is skipped.
 *
 * A write that removed the account row took the claim row with it (the
 * cascade), so there is nothing left to release.
 */
export function consumeTheClaim(handle: WhatsAppClaimHandle): void {
  handle.consumed = true;
}

export function createWhatsAppAccountOperationClaim(
  client: WhatsAppClaimClient,
  options: WhatsAppClaimOptions,
): WhatsAppAccountOperationClaim {
  const now = options.now ?? (() => Date.now());
  const scope = options.scope;

  async function acquire(
    input: WhatsAppClaimAcquireInput,
  ): Promise<WhatsAppClaimAcquisition> {
    // The deadline is measured from just before the acquire, so the wait the
    // acquire itself costs is inside the holder's own budget.
    const startedAt = now();
    const { data, error } = await client.rpc(WHATSAPP_CLAIM_ACQUIRE_RPC, {
      p_account_id: input.accountId,
      p_operation: input.operation,
      p_holder_source: scope.holderSource,
      p_ttl_seconds: input.ttlSeconds,
      p_user_id: scope.userId ?? null,
      p_workspace_id: scope.workspaceId ?? null,
      p_holder_user_id: scope.holderUserId ?? null,
    });
    // A failed acquire proves nothing about the claim. Throwing is the only
    // honest answer: reading it as "free" would start a second operation on an
    // account the first one may still hold.
    if (error) throw error;
    const payload = asRecord(data);
    if (!payload) {
      throw new Error(
        "The WhatsApp account claim acquire answered without a result",
      );
    }
    if (payload.ok === true) {
      const claimToken = payload.claim_token;
      if (typeof claimToken !== "string" || !claimToken) {
        throw new Error(
          "The WhatsApp account claim acquire answered without a claim token",
        );
      }
      return {
        ok: true,
        handle: {
          accountId: input.accountId,
          operation: input.operation,
          claimToken,
          deadlineAt: startedAt +
            (input.ttlSeconds - WHATSAPP_CLAIM_PROVIDER_GUARD_SECONDS) * 1000,
          consumed: false,
        },
      };
    }
    const reason = payload.reason;
    if (
      reason === "claim_held" || reason === "account_not_found" ||
      reason === "invalid_request"
    ) {
      return {
        ok: false,
        reason,
        // The held operation and its expiry are diagnostic only. The live
        // holder's token is never returned by the RPC, and never leaves here.
        heldOperation: typeof payload.operation === "string"
          ? payload.operation
          : null,
        heldExpiresAt: typeof payload.expires_at === "string"
          ? payload.expires_at
          : null,
      };
    }
    throw new Error(
      `The WhatsApp account claim acquire answered an unknown reason: ${
        String(reason)
      }`,
    );
  }

  async function release(handle: WhatsAppClaimHandle): Promise<void> {
    // A fenced save or a fenced delete already removed the claim row in the
    // same transaction that wrote. Releasing again would report a failure for a
    // release that did exactly its job.
    if (handle.consumed) return;
    try {
      const { error } = await client.rpc(WHATSAPP_CLAIM_RELEASE_RPC, {
        p_account_id: handle.accountId,
        p_claim_token: handle.claimToken,
      });
      if (error) {
        console.error(
          `[whatsapp-claim] account ${handle.accountId}: releasing the operation claim failed:`,
          (error as { message?: unknown })?.message ?? error,
        );
      }
    } catch (error) {
      // Best effort by contract: a failed release must never change the answer
      // the caller already has. The claim expires on its own.
      console.error(
        `[whatsapp-claim] account ${handle.accountId}: releasing the operation claim failed:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  function beforeProviderCall(handle: WhatsAppClaimHandle): void {
    if (now() >= handle.deadlineAt) {
      throw new WhatsAppClaimDeadlineError(handle.accountId);
    }
  }

  async function savePairing(
    handle: WhatsAppClaimHandle,
    qr: string | null,
    state: string | null,
  ): Promise<WhatsAppClaimSaveResult> {
    const { data, error } = await client.rpc(WHATSAPP_CLAIM_SAVE_PAIRING_RPC, {
      p_account_id: handle.accountId,
      p_claim_token: handle.claimToken,
      p_qr: qr,
      p_state: state,
    });
    if (error) throw error;
    const payload = asRecord(data);
    if (!payload) {
      throw new Error(
        "The WhatsApp account claim pairing save answered without a result",
      );
    }
    if (payload.ok === true) {
      // The save released the claim in the same transaction.
      handle.consumed = true;
      return { ok: true };
    }
    const reason = payload.reason;
    if (
      reason === "claim_lost" ||
      reason === "account_not_found" ||
      reason === "instance_not_found" ||
      reason === "invalid_request"
    ) {
      // `instance_not_found` keeps the claim: the caller releases it.
      return { ok: false, reason };
    }
    throw new Error(
      `The WhatsApp account claim pairing save answered an unknown reason: ${
        String(reason)
      }`,
    );
  }

  async function deleteAccount(
    handle: WhatsAppClaimHandle,
    input: WhatsAppClaimDeleteInput,
  ): Promise<WhatsAppClaimDeleteResult> {
    const { data, error } = await client.rpc(
      WHATSAPP_CLAIM_DELETE_ACCOUNT_RPC,
      {
        p_account_id: handle.accountId,
        p_claim_token: handle.claimToken,
        p_user_id: input.userId,
        p_workspace_id: input.workspaceId,
        p_connection_mode: input.connectionMode,
        p_require_inactive: input.requireInactive,
      },
    );
    // A foreign-key violation (23503) is raised by the RPC, never caught
    // there, so it arrives here as an error and is the caller's to map.
    if (error) throw error;
    const payload = asRecord(data);
    if (!payload) {
      throw new Error(
        "The WhatsApp account claim delete answered without a result",
      );
    }
    if (payload.ok === true) {
      // The cascade removed the claim row with the account.
      handle.consumed = true;
      return { ok: true };
    }
    const reason = payload.reason;
    if (
      reason === "claim_lost" ||
      reason === "not_deleted" ||
      reason === "not_authorised" ||
      reason === "invalid_request"
    ) {
      return { ok: false, reason };
    }
    throw new Error(
      `The WhatsApp account claim delete answered an unknown reason: ${
        String(reason)
      }`,
    );
  }

  return { acquire, release, beforeProviderCall, savePairing, deleteAccount };
}
