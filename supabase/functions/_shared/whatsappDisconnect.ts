// One teardown for every WhatsApp connection mode. Before this module existed the
// product's only disconnect path (whatsapp-oauth) spoke solely to the Meta Graph
// API, so an Evolution QR account was deactivated in Postora while its Baileys
// session stayed linked and kept receiving (and auto-replying to) messages.
import { clearUndeliveredSafely } from "./evolutionQrAccount.ts";
import type { EvolutionApi } from "./evolutionApi.ts";
import {
  createWhatsAppAccountOperationClaim,
  WhatsAppClaimDeadlineError,
  WHATSAPP_CLAIM_TTL_SECONDS,
} from "./whatsappAccountOperationClaim.ts";

const GRAPH_API = "https://graph.facebook.com/v22.0";
/** Every Graph call carries an explicit timeout (ARCHITECTURE.md section 13). */
const GRAPH_TIMEOUT_MS = 10_000;

export type WhatsAppDisconnectStep = "ok" | "failed" | "skipped";

/**
 * A refusal with a stable code, so the entrypoint answers 409 instead of a 500.
 *
 * The reconnect's refusals are facts about the account's state, not defects:
 * the user's next step is to wait and try again.
 */
export class WhatsAppReconnectRefusal extends Error {
  constructor(
    message: string,
    public readonly code: "account_operation_in_progress" | "not_found" | "workspace_missing",
    public readonly status: 404 | 409,
    /**
     * Why the refusal happened and what the live holder owns, for the operator's
     * log. Never a claim token.
     */
    public readonly refusal?: { reason: string; heldOperation: string | null },
  ) {
    super(message);
    this.name = "WhatsAppReconnectRefusal";
  }
}

export interface WhatsAppDisconnectResult {
  /** true once the local social_accounts row is deactivated — the only mandatory step. */
  deactivated: boolean;
  evolution: WhatsAppDisconnectStep;
  graph: WhatsAppDisconnectStep;
  warnings: string[];
}

export interface WhatsAppDisconnectInput {
  accountId: string;
  /** Scopes the deactivation the same way whatsapp-oauth always has. Legacy bridge
   *  rows may carry null, in which case the account id (a UUID primary key) is the
   *  scope on its own. */
  workspaceId: string | null;
  connectionMode: "cloud_api" | "coexistence" | "evolution_qr" | null;
  wabaId?: string | null;
  accessToken?: string | null;
}

// Structural types, not supabase-js generics: the module never needs the client,
// only the queries it issues, and a hand-written fake implementing exactly these
// shapes is what keeps the tests dependency-free.
export interface WhatsAppDisconnectSelect {
  eq(column: string, value: unknown): WhatsAppDisconnectSelect;
  maybeSingle(): Promise<{ data: unknown; error: unknown }>;
}

export interface WhatsAppDisconnectUpdate extends PromiseLike<{ error: unknown }> {
  eq(column: string, value: unknown): WhatsAppDisconnectUpdate;
  /** The reactivation reads the rows it wrote, so a row that did not match is visible. */
  select(columns: string): PromiseLike<{ data?: unknown; error: unknown }>;
}

export interface WhatsAppDisconnectAdmin {
  from(table: string): {
    select(columns: string): WhatsAppDisconnectSelect;
    update(values: Record<string, unknown>): WhatsAppDisconnectUpdate;
  };
  /** Optional for a Meta-mode disconnect. An Evolution QR disconnect requires it: without
   *  the deliberate-disconnect marker the teardown refuses to start. The Meta
   *  RECONNECT requires it too: the operation claim lives behind these RPCs. */
  rpc?(
    fn: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ error: unknown; data?: unknown }>;
}

export interface WhatsAppDisconnectDeps {
  admin: WhatsAppDisconnectAdmin;
  // Only the two calls the teardown needs, so a test double (or a future lighter
  // client) does not have to satisfy the whole Evolution surface. Optional because
  // a Meta-only disconnect must not require Evolution env vars to exist.
  evolution?: Pick<EvolutionApi, "logout" | "deleteInstance">;
  fetcher?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** The clock the claim deadline is measured against. Defaults to Date.now. */
  now?: () => number;
}

function warningText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** One Graph call with an explicit timeout, so no call can hang the request. */
async function graphCall(
  fetcher: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GRAPH_TIMEOUT_MS);
  try {
    return await fetcher(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}


/** What one remote teardown attempt produced. Returned rather than written through a
 *  shared array so neither helper takes an output argument. */
interface StepOutcome {
  step: WhatsAppDisconnectStep;
  warnings: string[];
}

async function logoutEvolutionSession(
  input: WhatsAppDisconnectInput,
  deps: WhatsAppDisconnectDeps,
): Promise<StepOutcome> {
  // The instance name is stored, not derived: it embeds the account id today, but
  // deriving it here would break the moment provisioning changes the convention.
  const { data: instanceRow, error: instanceError } = await deps.admin
    .from("whatsapp_evolution_instances")
    .select("instance_name")
    .eq("social_account_id", input.accountId)
    .maybeSingle();
  if (instanceError) throw instanceError;

  const instanceName = (instanceRow as { instance_name?: string } | null)?.instance_name;
  if (!instanceName) {
    // No instance row means there is nothing remote to tear down (a provisioning
    // failure or an already-removed instance) — the account must still deactivate.
    return {
      step: "skipped",
      warnings: ["No Evolution instance row found; remote session, if any, was not logged out"],
    };
  }
  if (!deps.evolution) {
    return {
      step: "failed",
      warnings: ["Evolution API client unavailable; remote session may still be live"],
    };
  }

  const warnings: string[] = [];
  // Best effort on purpose: an unreachable Evolution server must never leave the
  // user unable to disconnect locally. The failed steps are reported, not raised.
  try {
    await deps.evolution.logout(instanceName);
  } catch (e) {
    warnings.push(`Evolution logout failed: ${warningText(e)}`);
  }
  try {
    await deps.evolution.deleteInstance(instanceName);
  } catch (e) {
    warnings.push(`Evolution instance delete failed: ${warningText(e)}`);
  }
  const step: WhatsAppDisconnectStep = warnings.length === 0 ? "ok" : "failed";

  // Recorded even when the remote calls failed: 'close' is the truth about the
  // session from this point on, and a stale 'open' would keep the QR screen polling
  // a session nothing will ever report on again. A failure to record it is a
  // warning, not a blocker — the deactivation is what matters.
  const { error: stateError } = await deps.admin
    .from("whatsapp_evolution_instances")
    .update({ last_connection_state: "close", last_qr: null })
    .eq("social_account_id", input.accountId);
  if (stateError) {
    warnings.push(`Evolution instance row not updated: ${warningText(stateError)}`);
  }

  return { step, warnings };
}

async function unsubscribeWabaWebhook(
  input: WhatsAppDisconnectInput,
  deps: WhatsAppDisconnectDeps,
): Promise<StepOutcome> {
  // Historical behaviour: the Graph call was always conditional on both ids, and its
  // absence never blocked the deactivation.
  if (!input.wabaId || !input.accessToken) return { step: "skipped", warnings: [] };

  try {
    const fetcher = deps.fetcher ?? fetch;
    const res = await graphCall(fetcher, `${GRAPH_API}/${input.wabaId}/subscribed_apps`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${input.accessToken}` },
    });
    if (res.ok) return { step: "ok", warnings: [] };
    return { step: "failed", warnings: [`Graph unsubscribe returned status ${res.status}`] };
  } catch (e) {
    return { step: "failed", warnings: [`Graph unsubscribe failed: ${warningText(e)}`] };
  }
}

/** Resubscribes this app to the WABA.
 *
 * Unlike the teardown, this step is NOT best effort: an account whose webhook
 * subscription is missing looks connected and silently receives nothing. */
async function resubscribeTheWaba(
  input: WhatsAppDisconnectInput,
  deps: WhatsAppDisconnectDeps,
  beforeProviderCall: () => void,
): Promise<{ ok: true } | { ok: false; warnings: string[] }> {
  const warnings: string[] = [];
  try {
    beforeProviderCall();
    const fetcher = deps.fetcher ?? fetch;
    const res = await graphCall(fetcher, `${GRAPH_API}/${input.wabaId}/subscribed_apps`, {
      method: "POST",
      headers: { Authorization: `Bearer ${input.accessToken}` },
    });
    if (res.ok) return { ok: true };
    warnings.push(`Graph resubscribe returned status ${res.status}`);
  } catch (e) {
    if (e instanceof WhatsAppClaimDeadlineError) throw e;
    warnings.push(`Graph resubscribe failed: ${warningText(e)}`);
  }
  return { ok: false, warnings };
}

/** Reactivates the row, and proves that a row was actually written.
 *
 * The rows it wrote are read back: a reactivation that matched no row would
 * otherwise be reported as a success for an account that is still
 * disconnected. */
async function reactivateTheAccount(
  input: WhatsAppDisconnectInput,
  workspaceId: string,
  deps: WhatsAppDisconnectDeps,
): Promise<void> {
  const reactivation = deps.admin.from("social_accounts").update({ is_active: true })
    .eq("id", input.accountId)
    .eq("workspace_id", workspaceId);
  const { data: reactivated, error: reactivateError } = await reactivation.select("id");
  if (reactivateError) throw reactivateError;
  if (!Array.isArray(reactivated) || reactivated.length === 0) {
    // The row is gone, or its scope no longer matches. The WABA is still
    // subscribed, so the remote side is undone before the error leaves.
    await unsubscribeWabaWebhook(input, deps);
    throw new Error("The WhatsApp account could not be reactivated; it no longer exists");
  }
}

/**
 * Puts a Meta-hosted account back the way `disconnectWhatsAppAccount` found it:
 * re-subscribe this app to the WABA, then reactivate the row.
 *
 * Disconnecting deletes the WABA webhook subscription, and nothing restored it.
 * The only reconnect the product offered was Embedded Signup, which cannot help
 * an already-onboarded number — Meta lists numbers *available to onboard*, so a
 * number already owned by a WABA simply never appears and the operator is left
 * staring at an empty picker with a live, healthy number and no messages.
 *
 * Evolution QR accounts are not reconnectable this way: their session is gone
 * once logged out and the operator has to scan a new QR.
 *
 * The reconnect holds the account's operation claim: it resubscribes the WABA and
 * then writes the row, so a delete or a reconnect of the same account must not
 * interleave with it. The claim is released in a finally, whatever the outcome.
 */
export async function reconnectWhatsAppAccount(
  input: WhatsAppDisconnectInput,
  deps: WhatsAppDisconnectDeps,
): Promise<WhatsAppDisconnectResult> {
  if (input.connectionMode === "evolution_qr") {
    throw new Error("Direct QR accounts reconnect by scanning a new QR code, not by resubscribing");
  }
  if (!input.wabaId || !input.accessToken) {
    throw new Error("Reconnect needs the account's WABA id and access token");
  }
  if (input.workspaceId === null) {
    // The reconnect scopes both the claim and the reactivation by workspace, so
    // an account without one cannot be reconnected. The production path always
    // has one: whatsapp-oauth resolves the personal workspace before it calls.
    throw new WhatsAppReconnectRefusal(
      "This WhatsApp account has no workspace and cannot be reconnected",
      "workspace_missing",
      409,
    );
  }
  const workspaceId = input.workspaceId;
  const adminRpc = deps.admin.rpc;
  if (!adminRpc) {
    throw new Error("The admin client cannot reach the WhatsApp account operation claim RPCs");
  }
  const claim = createWhatsAppAccountOperationClaim(
    { rpc: (name, args) => adminRpc.call(deps.admin, name, args) },
    {
      now: deps.now,
      scope: {
        userId: null,
        workspaceId,
        holderUserId: null,
        holderSource: "whatsapp-oauth",
      },
    },
  );
  const acquired = await claim.acquire({
    accountId: input.accountId,
    operation: "meta_reconnect",
    ttlSeconds: WHATSAPP_CLAIM_TTL_SECONDS.short,
  });
  if (!acquired.ok) {
    if (acquired.reason === "claim_held") {
      throw new WhatsAppReconnectRefusal(
        "This WhatsApp number is busy with another action right now. Wait a minute and try again",
        "account_operation_in_progress",
        409,
        { reason: acquired.reason, heldOperation: acquired.heldOperation },
      );
    }
    if (acquired.reason === "account_not_found") {
      throw new WhatsAppReconnectRefusal(
        "WhatsApp account not found",
        "not_found",
        404,
      );
    }
    console.error("[whatsapp-disconnect] the operation claim request was refused as invalid");
    throw new Error("The WhatsApp account operation claim request was invalid");
  }
  const handle = acquired.handle;

  try {
    const subscribed = await resubscribeTheWaba(
      input,
      deps,
      () => claim.beforeProviderCall(handle),
    );
    if (!subscribed.ok) {
      throw new Error(
        `Could not resubscribe to WhatsApp webhooks; account left disconnected. ${subscribed.warnings.join(" ")}`,
      );
    }
    await reactivateTheAccount(input, workspaceId, deps);
    // The reconnect already succeeded, so a held store-order flag can now be released.
    // Best effort: this module's admin contract predates rpc, and a failed clear must
    // never turn a completed reconnect into an error for the user.
    try {
      await clearUndeliveredSafely(deps.admin, input.accountId);
    } catch {
      console.error(`[whatsapp-disconnect] account ${input.accountId}: undelivered flag clear failed`);
    }
    return { deactivated: false, evolution: "skipped", graph: "ok", warnings: [] };
  } catch (error) {
    // The holder's own window closed: the same answer as losing the race.
    if (error instanceof WhatsAppClaimDeadlineError) {
      throw new WhatsAppReconnectRefusal(
        "This WhatsApp number is busy with another action right now. Wait a minute and try again",
        "account_operation_in_progress",
        409,
      );
    }
    throw error;
  } finally {
    await claim.release(handle);
  }
}

/**
 * Stamps the deliberate-disconnect marker. Raised, never downgraded to a warning: a teardown
 * without it would let the watcher alert the owner about the session they closed on purpose.
 */
async function deactivateEvolutionAccount(
  input: WhatsAppDisconnectInput,
  deps: WhatsAppDisconnectDeps,
): Promise<void> {
  if (!deps.admin.rpc) {
    throw new Error("Deliberate disconnect marker cannot be recorded: the admin client has no rpc");
  }
  const { data, error } = await deps.admin.rpc("deactivate_whatsapp_deliberately", {
    p_account_id: input.accountId,
    p_workspace_id: input.workspaceId,
  });
  if (error) throw error;
  // `false` means the row did not match the predicate the marker is written under: the
  // row is gone, it is not an evolution_qr WhatsApp row, or its workspace does not match. Nothing was written, so the watcher would still read the session as an
  // outage and alert the owner about a disconnect they asked for. A teardown without a
  // marker is the exact false alert the rule exists to prevent.
  if (data !== true) {
    throw new Error(
      "Deliberate disconnect marker was not recorded for this account",
    );
  }
}

/**
 * Disconnects a WhatsApp account.
 *
 * A disconnect takes NO operation claim, and that is deliberate: it is the safety
 * action, it must work even when Evolution is down, and it only moves the
 * account toward "logged out, inactive" -- the same direction as the delete. A
 * claim here would refuse a disconnect because some other operation held the
 * account, which is exactly the situation in which the user needs the teardown.
 */
export async function disconnectWhatsAppAccount(
  input: WhatsAppDisconnectInput,
  deps: WhatsAppDisconnectDeps,
): Promise<WhatsAppDisconnectResult> {
  if (input.connectionMode === "evolution_qr") {
    // Intent and local deactivation commit together before any remote side effect. A failed
    // local write leaves the old episode/banner intact, even on an already-inactive row.
    await deactivateEvolutionAccount(input, deps);
    let remote: StepOutcome;
    try {
      remote = await logoutEvolutionSession(input, deps);
    } catch {
      // Local disconnection already committed. A lookup/transport failure is partial remote
      // cleanup, never a reason to undo the owner's intent or resurrect their outage alert.
      remote = { step: "failed", warnings: ["Evolution cleanup failed; local account is disconnected"] };
    }
    return { deactivated: true, evolution: remote.step, graph: "skipped", warnings: remote.warnings };
  }

  const remote = await unsubscribeWabaWebhook(input, deps);

  // The one mandatory step. Everything above can fail without blocking it, and its
  // own failure is the only one raised: a silent no-op here is exactly the
  // half-disconnect this module exists to make impossible.
  const deactivation = input.workspaceId !== null
    ? deps.admin.from("social_accounts").update({ is_active: false })
      .eq("id", input.accountId)
      .eq("workspace_id", input.workspaceId)
    : deps.admin.from("social_accounts").update({ is_active: false })
      .eq("id", input.accountId);

  let deactivateError: unknown = null;
  try {
    const { error } = await deactivation;
    deactivateError = error;
  } catch (e) {
    deactivateError = e;
  }
  if (deactivateError) {
    throw deactivateError;
  }

  return {
    deactivated: true,
    evolution: "skipped",
    graph: remote.step,
    warnings: remote.warnings,
  };
}
