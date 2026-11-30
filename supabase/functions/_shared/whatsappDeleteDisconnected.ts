import {
  requireWhatsAppWorkspaceAccess,
  WhatsAppAccessError,
  type WhatsAppWorkspaceAccessClient,
} from "./whatsappWorkspaceAccess.ts";
import {
  EvolutionApiError,
  readEvolutionConnectionState,
  type EvolutionApi,
} from "./evolutionApi.ts";
import {
  createWhatsAppAccountOperationClaim,
  WhatsAppClaimDeadlineError,
  WHATSAPP_CLAIM_TTL_SECONDS,
  type WhatsAppAccountOperationClaim,
  type WhatsAppClaimHandle,
} from "./whatsappAccountOperationClaim.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOREIGN_KEY_VIOLATION = "23503";
// The first logout attempt plus one retry. A session that is still linked after both
// is not provably logged out, and the delete is refused rather than assumed safe.
const EVOLUTION_LOGOUT_ATTEMPTS = 2;
// Evolution answers a logout before its state endpoint settles, so the state is read a
// short while after the logout rather than in the same instant.
const EVOLUTION_SETTLE_MS = 600;
const LOGGED_OUT_STATES = new Set(["close", "timeout", "unpaired", "logged_out", "qr", "qrcode"]);

export type WhatsAppDeleteCode =
  | "invalid_request"
  | "requires_admin"
  | "requires_connector"
  | "not_found"
  | "not_deleted"
  | "blocked_by_records"
  | "remote_logout_unconfirmed"
  | "account_operation_in_progress";

// Structural types, like whatsappDisconnect.ts: the module needs the one query it
// issues, and a hand-written fake of exactly this shape keeps the tests dependency-free.

/** The pairing row lookup: one row of the table that names the Evolution instance. */
export interface WhatsAppDeleteInstanceSelect {
  eq(column: string, value: unknown): WhatsAppDeleteInstanceSelect;
  maybeSingle(): PromiseLike<{ data: unknown; error: unknown }>;
}

export interface WhatsAppDeleteAdmin {
  from(table: string): {
    select(columns: string): WhatsAppDeleteInstanceSelect;
  };
  /** The claim RPCs. Service-only, and the only way this module removes a row. */
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ error: unknown; data?: unknown }>;
}

export interface WhatsAppDeleteDeps {
  accessClient: WhatsAppWorkspaceAccessClient;
  admin: WhatsAppDeleteAdmin;
  // Only the three calls the teardown needs, so a test double (or a lighter
  // client) does not have to satisfy the whole Evolution surface. Absent when the
  // deployment has no Evolution configured: a Direct QR delete is then refused,
  // because nothing could confirm the session is closed.
  evolution?: Pick<EvolutionApi, "logout" | "connectionState" | "deleteInstance">;
  /** The clock the claim deadline is measured against. Defaults to Date.now. */
  now?: () => number;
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

// One message for the two answers the caller acts on the same way: the number is
// busy with another action, and the next step is to wait and retry.
const OPERATION_IN_PROGRESS_MESSAGE =
  "This WhatsApp number is busy with another action right now. Wait a minute and try again";

/** What the pairing table says about the remote session behind an account. */
type EvolutionInstanceLookup =
  | { kind: "found"; instanceName: string }
  | { kind: "absent" }
  | { kind: "unreadable" };

async function readEvolutionInstanceName(
  accountId: string,
  deps: WhatsAppDeleteDeps,
): Promise<EvolutionInstanceLookup> {
  const { data, error } = await deps.admin
    .from("whatsapp_evolution_instances")
    .select("instance_name")
    .eq("social_account_id", accountId)
    .maybeSingle();
  // A read that failed proves nothing about the session, and must not read as an
  // account that never had one.
  if (error) return { kind: "unreadable" };
  if (data === null) return { kind: "absent" };
  const instanceName = (data as { instance_name?: unknown } | null)?.instance_name;
  if (typeof instanceName !== "string" || !instanceName) return { kind: "unreadable" };
  return { kind: "found", instanceName };
}

/** An instance the provider no longer knows cannot hold a linked phone. */
function isMissingEvolutionInstance(error: unknown): boolean {
  return error instanceof EvolutionApiError && error.status === 404;
}

/** What the provider says about the session behind an instance. */
type EvolutionSessionState =
  | { kind: "logged_out" }
  | { kind: "still_live"; reason: "open" | "unknown_state" | "unreadable" };

/** The provider's own answer about the session. Only a closed session counts as
 *  logged out: every other state leaves the question open. */
async function readEvolutionSessionState(
  instanceName: string,
  evolution: Pick<EvolutionApi, "connectionState">,
  beforeProviderCall: () => void,
): Promise<EvolutionSessionState> {
  try {
    beforeProviderCall();
    const state = readEvolutionConnectionState(await evolution.connectionState(instanceName));
    // The states the disconnect watcher already treats as terminal (whatsapp-disconnect-watch/run.ts):
    // none of them has a phone linked, and "qrcode" is a pairing screen waiting for a
    // scan, so a number that never finished pairing stays deletable. "connecting" is
    // transient and proves nothing, so it stays unconfirmed.
    if (state !== null && LOGGED_OUT_STATES.has(state)) return { kind: "logged_out" };
    return { kind: "still_live", reason: state === "open" ? "open" : "unknown_state" };
  } catch (error) {
    if (error instanceof WhatsAppClaimDeadlineError) throw error;
    if (isMissingEvolutionInstance(error)) return { kind: "logged_out" };
    return { kind: "still_live", reason: "unreadable" };
  }
}

/** One attempt at the remote logout.
 *
 * The provider call is best effort and the state read is the authority: a logout
 * that errors can still have ended the session, and a logout that succeeds can
 * still be reported as open for a moment. */
async function attemptEvolutionLogout(
  accountId: string,
  instanceName: string,
  evolution: Pick<EvolutionApi, "logout" | "connectionState">,
  beforeProviderCall: () => void,
): Promise<"logged_out" | "still_live"> {
  try {
    beforeProviderCall();
    await evolution.logout(instanceName);
  } catch (error) {
    if (isMissingEvolutionInstance(error)) return "logged_out";
    if (error instanceof WhatsAppClaimDeadlineError) throw error;
    console.warn(`[whatsapp-delete] account ${accountId}: the Evolution logout call failed`);
  }
  await new Promise((resolve) => setTimeout(resolve, EVOLUTION_SETTLE_MS));
  const state = await readEvolutionSessionState(instanceName, evolution, beforeProviderCall);
  if (state.kind === "logged_out") return "logged_out";
  console.warn(
    state.reason === "open"
      ? `[whatsapp-delete] account ${accountId}: Evolution still reports the session as open`
      : state.reason === "unreadable"
      ? `[whatsapp-delete] account ${accountId}: the Evolution session state could not be read`
      : `[whatsapp-delete] account ${accountId}: Evolution reported an unconfirmed session state`,
  );
  return "still_live";
}

/** Confirms that the phone session behind a Direct QR account is no longer linked.
 *
 * A Direct QR account keeps a WhatsApp session on the owner's device, and the row
 * this delete removes is the only record of it. Dropping that row while the session
 * is live leaves the owner unable to revoke the session from Postora, so the logout
 * is confirmed first and the delete is refused when it cannot be. */
async function confirmEvolutionSessionLoggedOut(
  accountId: string,
  instanceName: string,
  deps: WhatsAppDeleteDeps,
  beforeProviderCall: () => void,
): Promise<boolean> {
  if (!deps.evolution) return false;
  for (let attempt = 1; attempt <= EVOLUTION_LOGOUT_ATTEMPTS; attempt += 1) {
    const outcome = await attemptEvolutionLogout(
      accountId,
      instanceName,
      deps.evolution,
      beforeProviderCall,
    );
    if (outcome === "logged_out") return true;
  }
  return false;
}

/** Removes the Evolution instance behind a deleted account.
 *
 * An instance the provider no longer knows cannot hold a linked phone, so a 404 is
 * the same answer as a removal that worked. */
async function removeEvolutionInstance(
  accountId: string,
  instanceName: string,
  evolution: Pick<EvolutionApi, "deleteInstance">,
  beforeProviderCall: () => void,
): Promise<"removed" | "failed"> {
  try {
    beforeProviderCall();
    await evolution.deleteInstance(instanceName);
    return "removed";
  } catch (error) {
    if (isMissingEvolutionInstance(error)) return "removed";
    console.warn(`[whatsapp-delete] account ${accountId}: the Evolution instance could not be removed`);
    return "failed";
  }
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
 * The whole delete rule now lives in SQL, in delete_whatsapp_account_with_claim, and
 * this module holds the account's operation claim while it runs: the rule is stricter
 * than the filters this module used to send, not looser, and the connection mode read
 * at authorisation is pinned there (null included), so a row that changed under us
 * matches nothing. Zero rows is a refusal, never a success.
 * A WhatsApp row always has a workspace (social_accounts_whatsapp_needs_workspace); a
 * row without one cannot match the workspace scope and is refused, not deleted.
 *
 * A Direct QR row carries a phone session on the owner's device, and this row is the
 * only record of it. A disconnect that could not confirm the remote logout leaves that
 * session live, so the delete confirms it first: the logout is retried once, and a
 * session that is still linked refuses the delete with 409 and leaves the row (and
 * everything that cascades with it) untouched. The Evolution instance is removed
 * between the confirmation and the delete, so an on-screen QR cannot link a session
 * nobody can manage any more. Meta-hosted rows have no Evolution session to confirm:
 * the delete proceeds without Evolution and removes the instance on a best-effort
 * basis, where a failure is logged and never a refusal.
 *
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

  // The unlocked mode is the one the Profiles page may delete while it is still
  // live: only cloud_api and coexistence. Every other mode, and every other
  // allowActive value, keeps the inactive rule.
  const unlockedMode =
    allowActive === true && (connectionMode === "cloud_api" || connectionMode === "coexistence")
      ? connectionMode
      : null;
  const requireInactive = unlockedMode === null;

  // The claim: one exclusive, expiring hold on this account, taken before the
  // first provider call and released after the last database write. A claim held
  // by another operation is a refusal, not a wait.
  const claim = createWhatsAppAccountOperationClaim(
    { rpc: (name, args) => deps.admin.rpc(name, args) },
    {
      now: deps.now,
      scope: {
        userId: input.userId,
        workspaceId,
        holderUserId: input.userId,
        holderSource: "whatsapp-oauth",
      },
    },
  );
  const acquired = await claim.acquire({
    accountId: socialAccountId,
    operation: "delete",
    ttlSeconds: WHATSAPP_CLAIM_TTL_SECONDS.long,
  });
  if (!acquired.ok) {
    if (acquired.reason === "claim_held") {
      return refusal(409, "account_operation_in_progress", OPERATION_IN_PROGRESS_MESSAGE);
    }
    if (acquired.reason === "account_not_found") {
      return refusal(404, "not_deleted", "WhatsApp account is not disconnected or no longer exists");
    }
    // invalid_request means the arguments were refused, which is a defect here
    // and not a fact about the account. It is logged and thrown.
    console.error("[whatsapp-delete] the operation claim request was refused as invalid");
    throw new Error("The WhatsApp account operation claim request was invalid");
  }
  const handle = acquired.handle;
  const beforeProviderCall = () => claim.beforeProviderCall(handle);

  try {
    // A Direct QR number is deleted only after it is disconnected: its session is
    // logged out first, which deactivates the row. A number reconnected in another
    // tab since this request was prepared is live, and a refused delete must not
    // end its working session, so the row is checked first.
    if (requireInactive && (connectionMode === "evolution_qr" || connectionMode === null)) {
      const { data: statusRow, error: statusError } = await deps.admin
        .from("social_accounts")
        .select("is_active, connection_mode")
        .eq("id", socialAccountId)
        .eq("user_id", input.userId)
        .eq("workspace_id", workspaceId)
        .maybeSingle();
      if (statusError) throw statusError;
      const status = statusRow as { is_active?: unknown; connection_mode?: unknown } | null;
      // The mode is checked as well: the row must still be the row the access
      // read proved, or the delete matches nothing.
      if (!status || status.is_active !== false || status.connection_mode !== connectionMode) {
        return refusal(404, "not_deleted", "WhatsApp account is not disconnected or no longer exists");
      }
    }

    if (connectionMode === "evolution_qr") {
      const instance = await readEvolutionInstanceName(socialAccountId, deps);
      // A pairing row that cannot be read proves nothing about the session, so
      // the delete waits for a confirmation that never came.
      if (instance.kind === "unreadable") {
        return refusal(
          409,
          "remote_logout_unconfirmed",
          "The WhatsApp session on the phone is still linked; remove the linked device from WhatsApp on your phone and try again",
        );
      }
      // No pairing row means there is no remote session tracked for this account.
      if (instance.kind === "found") {
        const sessionClosed = await confirmEvolutionSessionLoggedOut(
          socialAccountId,
          instance.instanceName,
          deps,
          beforeProviderCall,
        );
        if (!sessionClosed) {
          return refusal(
            409,
            "remote_logout_unconfirmed",
            "The WhatsApp session on the phone is still linked; remove the linked device from WhatsApp on your phone and try again",
          );
        }
        // The instance goes with the row: an on-screen QR must not be able to
        // link a session nobody can manage any more.
        if (!deps.evolution) {
          return refusal(
            409,
            "remote_logout_unconfirmed",
            "The WhatsApp session on the phone could not be confirmed closed; remove the linked device from WhatsApp on your phone and try again",
          );
        }
        const removed = await removeEvolutionInstance(
          socialAccountId,
          instance.instanceName,
          deps.evolution,
          beforeProviderCall,
        );
        if (removed === "failed") {
          return refusal(
            409,
            "remote_logout_unconfirmed",
            "The WhatsApp session on the phone could not be confirmed closed; remove the linked device from WhatsApp on your phone and try again",
          );
        }
      }
    } else {
      // Any other mode has no Evolution session to confirm. A leftover pairing
      // row is cleaned up on a best-effort basis: the instance removal failing
      // is logged, never a refusal, because there is no phone session here that
      // the refusal would protect.
      const instance = await readEvolutionInstanceName(socialAccountId, deps);
      if (instance.kind === "unreadable") {
        console.warn(`[whatsapp-delete] account ${socialAccountId}: the Evolution instance row could not be read`);
      } else if (instance.kind === "found" && deps.evolution) {
        try {
          await removeEvolutionInstance(
            socialAccountId,
            instance.instanceName,
            deps.evolution,
            beforeProviderCall,
          );
        } catch (error) {
          // The removal is best effort here, so a lapsed deadline is logged
          // with it instead of refusing a delete that has no session to protect.
          if (!(error instanceof WhatsAppClaimDeadlineError)) throw error;
          console.warn(`[whatsapp-delete] account ${socialAccountId}: the Evolution instance was not removed in time`);
        }
      }
    }

    // The delete itself: the whole rule repeated in SQL, fenced on the claim.
    let deleted;
    try {
      deleted = await claim.deleteAccount(handle, {
        userId: input.userId,
        workspaceId,
        connectionMode,
        requireInactive,
      });
    } catch (error) {
      // A record Postora has to keep still points at the account. Retrying
      // cannot clear it.
      if ((error as { code?: unknown })?.code === FOREIGN_KEY_VIOLATION) {
        return refusal(409, "blocked_by_records", "Records that must be kept or removed first still reference this WhatsApp account");
      }
      throw error;
    }
    if (deleted.ok) {
      return { status: 200, body: { success: true }, deleted: { accountId: socialAccountId, workspaceId } };
    }
    if (deleted.reason === "not_deleted") {
      return refusal(404, "not_deleted", "WhatsApp account is not disconnected or no longer exists");
    }
    if (deleted.reason === "not_authorised") {
      return refusal(403, "requires_admin", "WhatsApp workspace role 'admin' or above required");
    }
    if (deleted.reason === "claim_lost") {
      return refusal(409, "account_operation_in_progress", OPERATION_IN_PROGRESS_MESSAGE);
    }
    console.error("[whatsapp-delete] the fenced delete was refused as invalid");
    throw new Error("The WhatsApp account operation claim delete request was invalid");
  } catch (error) {
    // The deadline is the one provider-side refusal with its own code: the
    // holder's own window closed, so the next step is the same as for a lost
    // race.
    if (error instanceof WhatsAppClaimDeadlineError) {
      return refusal(409, "account_operation_in_progress", OPERATION_IN_PROGRESS_MESSAGE);
    }
    throw error;
  } finally {
    await claim.release(handle);
  }
}

/** The claim type is exported so a caller can build one and hand it to this module. */
export type { WhatsAppAccountOperationClaim, WhatsAppClaimHandle };
