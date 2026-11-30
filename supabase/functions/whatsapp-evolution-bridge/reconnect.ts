// Reconnect-in-place for a Direct QR connection: same account row, same Evolution
// instance name and webhook credential, fresh QR. The alternative -- create a new
// account -- would orphan the AI agent setup, store bindings and conversation history
// attached to the row this reuses.
import { EvolutionApiError, type EvolutionApi, type EvolutionEvent } from "../_shared/evolutionApi.ts";
import {
  WhatsAppClaimDeadlineError,
  WHATSAPP_CLAIM_TTL_SECONDS,
  type WhatsAppAccountOperationClaim,
  type WhatsAppClaimHandle,
} from "../_shared/whatsappAccountOperationClaim.ts";
import { extractQr, extractState } from "./qr.ts";

export class ReconnectError extends Error {
  constructor(message: string, public readonly status: 404 | 409 | 502) {
    super(message);
    this.name = "ReconnectError";
  }
}

export type ReconnectRefusalReason =
  | "not_found"
  | "already_connected"
  | "not_reconnectable"
  | "operation_in_progress";

export interface ReconnectDeps {
  findAccount(userId: string, id: string): Promise<{ id: string; platform_user_id: string; connection_mode: string | null; is_active?: boolean } | null>;
  findInstance(id: string): Promise<{ instance_name: string; jwt_key: string } | null>;
  api: Pick<EvolutionApi, "fetchInstance" | "connectionState" | "createInstance" | "connect" | "logout" | "setWebhook" | "deleteInstance">;
  webhook: { url: string; events: EvolutionEvent[] };
  /** The flag is cleared when a new QR is issued, before any scan: pairing the right phone is what lifts the block. */
  clearMismatch(id: string): Promise<void>;
  /** Called before every refusal throw so /admin/logs can explain why a reconnect did not happen. Best effort by contract. */
  logRefusal(refusal: { userId: string; accountId: string; reason: ReconnectRefusalReason }): Promise<void> | void;
  /** The account's operation claim. The reconnect holds it from before its first read until its QR is written. */
  claim: WhatsAppAccountOperationClaim;
}

/** One reconnect request, with everything the helpers below need. */
interface ReconnectContext {
  deps: ReconnectDeps;
  userId: string;
  socialAccountId: string;
  handle: WhatsAppClaimHandle;
}

// Best effort on purpose: a failed refusal log must never change the refusal
// itself -- the caller still gets the original 404/409.
async function logRefusalSafely(deps: ReconnectDeps, userId: string, accountId: string, reason: ReconnectRefusalReason): Promise<void> {
  try {
    await deps.logRefusal({ userId, accountId, reason });
  } catch {
    // The index.ts wiring reports its own insert failures; nothing further here.
  }
}

/** Removes an Evolution instance that nothing manages any more.
 *
 * The account row is already gone when this runs, so the instance is orphaned: a
 * failed removal is logged, never raised, because the account itself is the fact
 * the caller needs. */
async function deleteInstanceBestEffort(
  context: ReconnectContext,
  instanceName: string,
): Promise<void> {
  try {
    await context.deps.api.deleteInstance(instanceName);
  } catch {
    console.error(`[whatsapp-evolution-bridge] account ${context.socialAccountId}: the orphaned Evolution instance could not be removed`);
  }
}

/** The claim, taken before the account is read.
 *
 * Every check below reads the row under the claim, and no other operation can
 * change the account while this one is rebuilding its session. */
async function acquireTheReconnectClaim(
  deps: ReconnectDeps,
  userId: string,
  socialAccountId: string,
): Promise<WhatsAppClaimHandle> {
  const acquired = await deps.claim.acquire({
    accountId: socialAccountId,
    operation: "pairing",
    ttlSeconds: WHATSAPP_CLAIM_TTL_SECONDS.long,
  });
  if (acquired.ok) return acquired.handle;
  if (acquired.reason === "claim_held") {
    await logRefusalSafely(deps, userId, socialAccountId, "operation_in_progress");
    throw new ReconnectError("account_operation_in_progress", 409);
  }
  if (acquired.reason === "account_not_found") {
    // The same answer as a missing account: the row is not there for this
    // user, which a probe must not be able to tell apart from a wrong id.
    await logRefusalSafely(deps, userId, socialAccountId, "not_found");
    throw new ReconnectError("WhatsApp Direct QR account not found", 404);
  }
  // invalid_request means the arguments were refused, which is a defect here and
  // not a fact about the account.
  console.error("[whatsapp-evolution-bridge] the reconnect claim request was refused as invalid");
  throw new ReconnectError("reconnect_failed", 502);
}

/** The refusals that read the account, each logged before it is thrown. */
async function refuseTheReconnect(
  context: ReconnectContext,
  account: { platform_user_id: string; connection_mode: string | null; is_active?: boolean } | null,
): Promise<void> {
  if (!account) {
    await logRefusalSafely(context.deps, context.userId, context.socialAccountId, "not_found");
    throw new ReconnectError("WhatsApp Direct QR account not found", 404);
  }
  // Placeholder ids never finished pairing and retired rows were merged away;
  // neither has a live session to reconnect, so the user is sent to the
  // new-connection flow.
  if (account.connection_mode !== "evolution_qr"
    || account.platform_user_id.startsWith("pending_")
    || account.platform_user_id.startsWith("retired_")) {
    await logRefusalSafely(context.deps, context.userId, context.socialAccountId, "not_reconnectable");
    throw new ReconnectError("This connection can't be reconnected; connect a new one instead", 409);
  }
  // An active row has a live session: reconnecting would log the owner out
  // mid-use. Refused before any Evolution call so no provider state changes.
  if (account.is_active) {
    await logRefusalSafely(context.deps, context.userId, context.socialAccountId, "already_connected");
    throw new ReconnectError("This connection is already connected", 409);
  }
}

/** Recreates the instance if it is gone and asks Evolution for a fresh QR.
 *
 * No provider call may start after the holder's own deadline: the claim would
 * then expire while the call is still changing remote state. */
async function issueTheFreshQr(
  context: ReconnectContext,
  instance: { instance_name: string; jwt_key: string },
): Promise<{ qr: string | null; state: string | null }> {
  const { deps } = context;
  const name = instance.instance_name;
  const beforeProviderCall = () => deps.claim.beforeProviderCall(context.handle);
  // The remote instance may be gone (Evolution restart, manual delete). Both
  // shapes of "missing" -- an empty list and a 404 -- mean recreate; anything
  // else is a failure.
  let exists: boolean;
  try {
    beforeProviderCall();
    exists = (await deps.api.fetchInstance(name)) !== null;
  } catch (error) {
    if (error instanceof EvolutionApiError && error.status === 404) exists = false;
    else throw error;
  }
  if (!exists) {
    beforeProviderCall();
    await deps.api.createInstance({
      instanceName: name,
      webhook: { url: deps.webhook.url, headers: { jwt_key: instance.jwt_key }, events: deps.webhook.events },
    });
  } else {
    beforeProviderCall();
    const state = extractState(await deps.api.connectionState(name));
    if (state === "open") {
      // A still-linked session must be logged out before connect, or Evolution
      // answers with the live session instead of a fresh QR.
      beforeProviderCall();
      await deps.api.logout(name);
    }
  }
  // Re-asserted on every reconnect: the stored credential is the single source
  // of truth for which webhook receives this instance's events.
  beforeProviderCall();
  await deps.api.setWebhook(name, {
    url: deps.webhook.url,
    headers: { jwt_key: instance.jwt_key },
    events: deps.webhook.events,
  });
  beforeProviderCall();
  const connection = await deps.api.connect(name);
  return { qr: extractQr(connection), state: extractState(connection) };
}

/** The fenced save: it writes the QR only while this request still holds the
 * claim, and it releases the claim in the same transaction. */
async function saveTheFreshQr(
  context: ReconnectContext,
  instance: { instance_name: string },
  qr: string | null,
  state: string | null,
): Promise<void> {
  const saved = await context.deps.claim.savePairing(context.handle, qr, state);
  if (saved.ok) return;
  if (saved.reason === "account_not_found") {
    // The row was deleted during this request. The instance this request may
    // have created is now orphaned, and nothing else manages it any more.
    await deleteInstanceBestEffort(context, instance.instance_name);
    throw new ReconnectError("WhatsApp Direct QR account not found", 404);
  }
  if (saved.reason === "claim_lost") {
    // Another operation owns the account now. No provider call follows.
    throw new ReconnectError("account_operation_in_progress", 409);
  }
  console.error(`[whatsapp-evolution-bridge] account ${context.socialAccountId}: the QR save was refused as ${saved.reason}`);
  throw new ReconnectError("reconnect_failed", 502);
}

export async function reconnectQr(deps: ReconnectDeps, userId: string, socialAccountId: string) {
  const handle = await acquireTheReconnectClaim(deps, userId, socialAccountId);
  const context: ReconnectContext = { deps, userId, socialAccountId, handle };
  try {
    await refuseTheReconnect(context, await deps.findAccount(userId, socialAccountId));
    const instance = await deps.findInstance(socialAccountId);
    // Without the stored jwt_key the recreated instance would be unreachable by
    // our webhook.
    if (!instance) {
      await logRefusalSafely(deps, userId, socialAccountId, "not_reconnectable");
      throw new ReconnectError("reconnect_unavailable", 409);
    }
    const { qr, state } = await issueTheFreshQr(context, instance);
    await deps.clearMismatch(socialAccountId);
    await saveTheFreshQr(context, instance, qr, state);
    return { success: true as const, social_account_id: socialAccountId, qr, state };
  } catch (error) {
    if (error instanceof ReconnectError) throw error;
    // The holder's own window closed. The user's next step is the same as for a
    // lost race: wait a minute and try again.
    if (error instanceof WhatsAppClaimDeadlineError) {
      throw new ReconnectError("account_operation_in_progress", 409);
    }
    // The Evolution error text can carry internal hosts; only the account id goes out.
    console.error(`[whatsapp-evolution-bridge] reconnect failed for ${socialAccountId}`);
    throw new ReconnectError("reconnect_failed", 502);
  } finally {
    await deps.claim.release(handle);
  }
}
