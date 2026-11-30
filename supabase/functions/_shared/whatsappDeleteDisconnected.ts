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
  | "remote_logout_unconfirmed";

// Structural types, like whatsappDisconnect.ts: the module needs the one query it
// issues, and a hand-written fake of exactly this shape keeps the tests dependency-free.
export interface WhatsAppDeleteFilter {
  eq(column: string, value: unknown): WhatsAppDeleteFilter;
  select(columns: string): PromiseLike<{ data: unknown; error: unknown }>;
}

/** The pairing row lookup: one row of the table that names the Evolution instance. */
export interface WhatsAppDeleteInstanceSelect {
  eq(column: string, value: unknown): WhatsAppDeleteInstanceSelect;
  maybeSingle(): PromiseLike<{ data: unknown; error: unknown }>;
}

export interface WhatsAppDeleteAdmin {
  from(table: string): {
    delete(): WhatsAppDeleteFilter;
    select(columns: string): WhatsAppDeleteInstanceSelect;
  };
}

export interface WhatsAppDeleteDeps {
  accessClient: WhatsAppWorkspaceAccessClient;
  admin: WhatsAppDeleteAdmin;
  // Only the two calls the logout confirmation needs, so a test double (or a lighter
  // client) does not have to satisfy the whole Evolution surface. Absent when the
  // deployment has no Evolution configured: a Direct QR delete is then refused,
  // because nothing could confirm the session is closed.
  evolution?: Pick<EvolutionApi, "logout" | "connectionState">;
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
): Promise<EvolutionSessionState> {
  try {
    const state = readEvolutionConnectionState(await evolution.connectionState(instanceName));
    // The states the disconnect watcher already treats as terminal (whatsapp-disconnect-watch/run.ts):
    // none of them has a phone linked, and "qrcode" is a pairing screen waiting for a
    // scan, so a number that never finished pairing stays deletable. "connecting" is
    // transient and proves nothing, so it stays unconfirmed.
    if (state !== null && LOGGED_OUT_STATES.has(state)) return { kind: "logged_out" };
    return { kind: "still_live", reason: state === "open" ? "open" : "unknown_state" };
  } catch (error) {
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
): Promise<"logged_out" | "still_live"> {
  try {
    await evolution.logout(instanceName);
  } catch (error) {
    if (isMissingEvolutionInstance(error)) return "logged_out";
    console.warn(`[whatsapp-delete] account ${accountId}: the Evolution logout call failed`);
  }
  await new Promise((resolve) => setTimeout(resolve, EVOLUTION_SETTLE_MS));
  const state = await readEvolutionSessionState(instanceName, evolution);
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
  deps: WhatsAppDeleteDeps,
): Promise<boolean> {
  const instance = await readEvolutionInstanceName(accountId, deps);
  // No pairing row means there is no remote session tracked for this account.
  if (instance.kind === "absent") return true;
  // A pairing row that cannot be read, and a deployment without Evolution, prove
  // nothing: the delete waits for a confirmation that never came.
  if (instance.kind === "unreadable") return false;
  if (!deps.evolution) return false;
  for (let attempt = 1; attempt <= EVOLUTION_LOGOUT_ATTEMPTS; attempt += 1) {
    const outcome = await attemptEvolutionLogout(accountId, instance.instanceName, deps.evolution);
    if (outcome === "logged_out") return true;
  }
  return false;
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
 *
 * A Direct QR row carries a phone session on the owner's device, and this row is the
 * only record of it. A disconnect that could not confirm the remote logout leaves that
 * session live, so the delete confirms it first: the logout is retried once, and a
 * session that is still linked refuses the delete with 409 and leaves the row (and
 * everything that cascades with it) untouched. Meta-hosted rows have no Evolution
 * instance and are unaffected.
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

  // The authorisation above is settled first; the remote logout is confirmed next and
  // the row is deleted last. A Direct QR row whose phone session is still linked is
  // refused, so the row, its connectors and everything else that cascades with it stay
  // exactly as they were.
  if (connectionMode === "evolution_qr") {
    // The delete filter only matches a disconnected row, but it runs after the logout.
    // A number reconnected in another tab since this request was prepared is live, and a
    // refused delete must not end its working session, so the row is checked first.
    const { data: statusRow, error: statusError } = await deps.admin
      .from("social_accounts")
      .select("is_active")
      .eq("id", socialAccountId)
      .eq("user_id", input.userId)
      .eq("workspace_id", workspaceId)
      .eq("connection_mode", "evolution_qr")
      .maybeSingle();
    if (statusError) throw statusError;
    if ((statusRow as { is_active?: unknown } | null)?.is_active !== false) {
      return refusal(404, "not_deleted", "WhatsApp account is not disconnected or no longer exists");
    }
    const sessionClosed = await confirmEvolutionSessionLoggedOut(socialAccountId, deps);
    if (!sessionClosed) {
      return refusal(
        409,
        "remote_logout_unconfirmed",
        "The WhatsApp session on the phone is still linked; remove the linked device from WhatsApp on your phone and try again",
      );
    }
  }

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
    // The logout was confirmed for a Direct QR row, so the delete matches only that mode.
    if (connectionMode === "evolution_qr") filter = filter.eq("connection_mode", "evolution_qr");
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
