import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { handleRestrictedCorsOptions, restrictedErrorResponse, restrictedJsonResponse } from "../_shared/cors.ts";
import { createEvolutionApi } from "../_shared/evolutionApi.ts";
import {
  findOwnedEvolutionAccount,
  mergeDisplayName,
  normalizeConnectionName,
} from "../_shared/evolutionQrAccount.ts";
import { importEvolutionHistory } from "../_shared/whatsappSyncEngine.ts";
import { runInBackground } from "../_shared/background.ts";
import { disconnectWhatsAppAccount, type WhatsAppDisconnectAdmin } from "../_shared/whatsappDisconnect.ts";
import { resolveMaxSocialAccounts, type SocialAccountQuotaClient } from "../_shared/socialAccountQuota.ts";
import { discardPendingQrAccount } from "../_shared/pendingQrCleanup.ts";
import { createPendingQrCleanupPorts } from "../_shared/pendingQrCleanupPorts.ts";
import {
  claimClientFrom,
  createWhatsAppAccountOperationClaim,
  WhatsAppClaimDeadlineError,
  WHATSAPP_CLAIM_TTL_SECONDS,
} from "../_shared/whatsappAccountOperationClaim.ts";
import { logToDatabase } from "../_shared/logging.ts";
import { logTheAccountOperationRefusal } from "../_shared/whatsappOperationRefusalLog.ts";
import { removeProvisionedAccount } from "./provisionedAccount.ts";
import { extractQr, extractState } from "./qr.ts";
import { buildQrStatusDeps, getQrStatusResult, QrStatusError } from "./qrStatus.ts";
import { reconnectQr, ReconnectError } from "./reconnect.ts";
import { buildReconnectDeps, EVOLUTION_EVENTS } from "./reconnectDeps.ts";
import {
  dismissSetupMove,
  moveSetup,
  MoveSetupError,
  type MoveSetupDeps,
} from "./moveSetup.ts";

class BridgeError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = "BridgeError";
  }
}

interface BridgeBody {
  action:
    | "create_and_get_qr"
    | "get_qr_status"
    | "reconnect_qr"
    | "logout_instance"
    | "sync_past_chats"
    | "get_sync_status"
    | "resubscribe_webhook"
    | "move_setup"
    | "dismiss_setup_move"
    | "discard_pending_qr";
  social_account_id?: string;
  workspace_id?: string;
  risk_consent?: boolean;
  refresh_qr?: boolean;
  connection_name?: string;
  from?: string;
  to?: string;
  choices?: Record<string, unknown>;
}

interface EvolutionInstanceRow {
  social_account_id: string;
  instance_name: string;
  jwt_key: string;
  last_qr: string | null;
  last_sync_at: string | null;
  sync_started_at: string | null;
  last_sync_outcome: Record<string, unknown> | null;
}

function clientIp(req: Request): string | null {
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || req.headers.get("x-real-ip");
}

// Evolution runs in its own stack and can only reach the public gateway, while
// SUPABASE_URL is the internal Kong hostname inside the edge runtime.
function evolutionWebhookBaseUrl(internalUrl: string): string {
  const base = Deno.env.get("SUPABASE_PUBLIC_URL") || internalUrl;
  return base.endsWith("/") ? base.slice(0, -1) : base;
}

async function authenticateRequest(req: Request) {
  const authorization = req.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) throw new BridgeError("Invalid session", 401);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !anonKey || !serviceRoleKey) throw new BridgeError("Supabase auth is not configured", 503);

  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
  });
  const { data, error } = await userClient.auth.getUser();
  if (error || !data.user) throw new BridgeError("Invalid session", 401);

  return {
    user: data.user,
    userClient,
    admin: createClient(supabaseUrl, serviceRoleKey),
    webhookBaseUrl: evolutionWebhookBaseUrl(supabaseUrl),
  };
}

async function requireWorkspaceAdmin(admin: any, userId: string, workspaceId: string): Promise<void> {
  const { data, error } = await admin
    .from("workspace_members")
    .select("role")
    .eq("workspace_id", workspaceId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new BridgeError("Workspace not found", 404);
  if (!['owner', 'admin'].includes(data.role)) throw new BridgeError("WhatsApp workspace admin role required", 403);
}

async function resolveWorkspaceId(
  admin: any,
  userClient: any,
  userId: string,
  requestedWorkspaceId?: string,
): Promise<string> {
  if (requestedWorkspaceId) {
    await requireWorkspaceAdmin(admin, userId, requestedWorkspaceId);
    return requestedWorkspaceId;
  }

  const { data, error } = await userClient.rpc("ensure_personal_workspace", { p_user_id: userId });
  if (error || !data) throw error || new BridgeError("Unable to resolve personal workspace", 500);
  return data as string;
}

async function enforceAccountQuota(admin: any, userId: string): Promise<void> {
  const { data: role } = await admin
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .eq("role", "admin")
    .maybeSingle();
  if (role) return;

  const maximum = await resolveMaxSocialAccounts(admin as SocialAccountQuotaClient, userId);
  if (maximum < 0) return;

  const { count, error: countError } = await admin
    .from("social_accounts")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("is_active", true);
  if (countError) throw countError;
  if ((count || 0) >= maximum) {
    throw new BridgeError("Social account quota reached. Upgrade your plan to connect another account.", 402);
  }
}

async function findOwnedAccount(admin: any, userId: string, socialAccountId: string) {
  // Owner check lives in the shared lookup; this wrapper only maps "not yours (or not
  // a Direct QR account)" to the HTTP error.
  const data = await findOwnedEvolutionAccount(admin, userId, socialAccountId);
  if (!data || data.connection_mode !== "evolution_qr") throw new BridgeError("WhatsApp Direct QR account not found", 404);
  return data;
}

// Setup moves must also work between a Direct QR row and a Meta (Cloud API) row, so
// unlike findOwnedAccount this accepts any WhatsApp connection mode. moveSetup.ts
// turns the null into its own 404, so this stays a raw lookup like the reconnect one.
async function findOwnedWhatsAppAccount(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- service-role client has no generated type here, matching every other lookup in this file
  admin: any,
  userId: string,
  socialAccountId: string,
): Promise<{ id: string } | null> {
  const { data, error } = await admin
    .from("social_accounts")
    .select("id")
    .eq("id", socialAccountId)
    .eq("user_id", userId)
    .eq("platform", "whatsapp")
    .maybeSingle();
  if (error) throw error;
  return data ? { id: data.id } : null;
}

/** The service-role slice the pairing-row lookup uses. */
interface InstanceLookupAdmin {
  from(table: string): {
    select(columns: string): {
      eq(column: string, value: string): {
        maybeSingle(): PromiseLike<{ data: unknown; error: unknown }>;
      };
    };
  };
}

// A missing pairing row is null; a failed read still throws, so it can never read
// as "no instance" (AGENTS.md rule 3).
async function findInstanceOrNull(
  admin: InstanceLookupAdmin,
  socialAccountId: string,
): Promise<EvolutionInstanceRow | null> {
  const { data, error } = await admin
    .from("whatsapp_evolution_instances")
    .select("social_account_id, instance_name, jwt_key, last_qr, last_sync_at, sync_started_at, last_sync_outcome")
    .eq("social_account_id", socialAccountId)
    .maybeSingle();
  if (error) throw error;
  return (data as EvolutionInstanceRow | null) ?? null;
}

async function findInstance(admin: InstanceLookupAdmin, socialAccountId: string): Promise<EvolutionInstanceRow> {
  const data = await findInstanceOrNull(admin, socialAccountId);
  if (!data) throw new BridgeError("Direct QR instance not found", 404);
  return data;
}

/**
 * Removes an account this request has just provisioned.
 *
 * The cleanup lives in its own module because the fenced delete refuses a
 * claim that is not a `delete` claim, and the new connection holds a `pairing`
 * claim: the removal releases that one and takes a delete claim of its own.
 */
async function createAndGetQr(context: Awaited<ReturnType<typeof authenticateRequest>>, body: BridgeBody, req: Request) {
  const workspaceId = await resolveWorkspaceId(
    context.admin,
    context.userClient,
    context.user.id,
    body.workspace_id,
  );
  await enforceAccountQuota(context.admin, context.user.id);
  if (body.risk_consent !== true) throw new BridgeError("Risk consent is required before connecting Direct QR mode", 400);
  // Collected before the QR flow starts, not in the scanner that mounts afterwards: the
  // webhook can activate the account while the scanner is still polling, which would
  // make the name arrive after activation has already run. Invalid input is rejected,
  // never silently substituted.
  const connectionName = normalizeConnectionName(body.connection_name);
  if (!connectionName) throw new BridgeError("A connection name of 1 to 60 characters is required", 400);

  const socialAccountId = crypto.randomUUID();
  const instanceName = `postora_${socialAccountId}`;
  const jwtKeyBytes = crypto.getRandomValues(new Uint8Array(32));
  const jwtKey = btoa(String.fromCharCode(...jwtKeyBytes))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const consentAcceptedAt = new Date().toISOString();
  // The name is persisted to BOTH platform_username (what the UI renders) and a merged
  // account_metadata.display_name (the durable marker that keeps a later reconnect's
  // profileName from clobbering the user's choice). platform_user_id stays on the
  // pending_ placeholder until activation resolves it to the linked number.
  const metadata = mergeDisplayName({
    connection_mode: "evolution_qr",
    risk_consent_accepted_at: consentAcceptedAt,
    risk_consent_user_ip: clientIp(req),
  }, connectionName);

  const { error: accountError } = await context.admin.from("social_accounts").insert({
    id: socialAccountId,
    user_id: context.user.id,
    workspace_id: workspaceId,
    platform: "whatsapp",
    platform_user_id: `pending_${socialAccountId}`,
    platform_username: connectionName,
    access_token: "",
    connection_mode: "evolution_qr",
    account_metadata: metadata,
    is_active: false,
  });
  if (accountError) throw accountError;

  // The claim is taken right after the row exists, so nothing else can remove
  // or take over the account while this request provisions it.
  const claim = createWhatsAppAccountOperationClaim(claimClientFrom(context.admin), {
    scope: {
      userId: context.user.id,
      workspaceId,
      holderUserId: context.user.id,
      holderSource: "whatsapp-evolution-bridge",
    },
  });
  const account = { socialAccountId, userId: context.user.id, workspaceId };
  const acquired = await claim.acquire({
    accountId: socialAccountId,
    operation: "pairing",
    ttlSeconds: WHATSAPP_CLAIM_TTL_SECONDS.long,
  });
  if (!acquired.ok) {
    // The row this request inserted has no instance yet, and no claim covers
    // it, so the removal takes a delete claim of its own.
    const removed = await removeProvisionedAccount({ admin: context.admin, account });
    if (!removed) {
      console.error(`[whatsapp-evolution-bridge] account ${socialAccountId}: the provisioned account was not removed`);
    }
    await logTheAccountOperationRefusal(context.admin, "whatsapp-evolution-bridge", {
      accountId: socialAccountId,
      operation: "pairing",
      reason: acquired.reason,
      heldOperation: acquired.heldOperation,
    });
    if (acquired.reason === "account_not_found") {
      throw new BridgeError("WhatsApp Direct QR account not found", 404);
    }
    if (acquired.reason === "claim_held") {
      // Another operation owns the account: the user's next step is to wait and
      // try again, which is a 409 and not a 500.
      throw new BridgeError("account_operation_in_progress", 409);
    }
    // invalid_request means the arguments were refused, which is a defect here
    // and not a fact about the account.
    throw new BridgeError("Direct QR connection failed", 500);
  }
  const handle = acquired.handle;

  try {
    const { error: instanceError } = await context.admin.from("whatsapp_evolution_instances").insert({
      social_account_id: socialAccountId,
      instance_name: instanceName,
      jwt_key: jwtKey,
    });
    if (instanceError) {
      await removeProvisionedAccount({
        admin: context.admin,
        account,
        releasePairingClaim: () => claim.release(handle),
      });
      throw instanceError;
    }

    const api = createEvolutionApi();
    let evolutionCreated = false;
    try {
      // No provider call may start after the holder's own deadline: the claim
      // would then expire while the call is still changing remote state.
      claim.beforeProviderCall(handle);
      await api.createInstance({
        instanceName,
        webhook: {
          url: `${context.webhookBaseUrl}/functions/v1/whatsapp-evolution-webhook`,
          headers: { jwt_key: jwtKey },
          events: EVOLUTION_EVENTS,
        },
      });
      evolutionCreated = true;
      claim.beforeProviderCall(handle);
      const connection = await api.connect(instanceName);
      const qr = extractQr(connection);
      const state = extractState(connection);
      // The fenced save: the QR is written only while this request still holds
      // the claim, and the claim is released in the same transaction.
      const saved = await claim.savePairing(handle, qr, state);
      if (!saved.ok) {
        throw new Error(`the QR could not be stored (${saved.reason})`);
      }
      return { success: true, social_account_id: socialAccountId, qr, state };
    } catch (error) {
      if (evolutionCreated) {
        await api.deleteInstance(instanceName).catch(() => undefined);
      }
      // The cleanup is best effort: a failure in it must not replace the error
      // that decides the answer.
      try {
        const removed = await removeProvisionedAccount({
          admin: context.admin,
          account,
          releasePairingClaim: () => claim.release(handle),
        });
        if (!removed) {
          console.error(`[whatsapp-evolution-bridge] account ${socialAccountId}: the provisioned account was not removed`);
        }
      } catch (cleanupError) {
        console.error(
          `[whatsapp-evolution-bridge] account ${socialAccountId}: the provisioned account was not removed:`,
          cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        );
      }
      // The holder's own window closed: the user's next step is the same as for
      // a lost race, so it is a 409 and not a 500.
      if (error instanceof WhatsAppClaimDeadlineError) {
        throw new BridgeError("account_operation_in_progress", 409);
      }
      throw error;
    }
  } finally {
    await claim.release(handle);
  }
}

function importHistory(admin: any, account: any, instanceName: string): ReturnType<typeof importEvolutionHistory> {
  return importEvolutionHistory({ admin, api: createEvolutionApi(), account, instanceName });
}

// Auto-import runs until one sweep succeeds and then stops, so the 2s status poll does not
// re-import 300 chats forever. A retry is still possible while last_sync_at is unset, which
// is what makes an early sweep against a half-warmed Baileys session recoverable.
async function autoImportHistory(admin: any, account: any, instance: EvolutionInstanceRow): Promise<void> {
  if (instance.last_sync_at) return;
  await importHistory(admin, account, instance.instance_name);
}

async function syncPastChats(admin: any, userId: string, body: BridgeBody) {
  if (!body.social_account_id) throw new BridgeError("social_account_id is required", 400);
  const account = await findOwnedAccount(admin, userId, body.social_account_id);
  const instance = await findInstance(admin, body.social_account_id);
  await runInBackground("whatsapp history sync", () => importHistory(admin, account, instance.instance_name));
  return { success: true, message: "Importing your WhatsApp conversations" };
}

// The sweep outlives the request that started it, so the setup page polls this until
// finished_at moves past the value it saw before pressing the button.
async function getSyncStatus(admin: any, userId: string, body: BridgeBody) {
  if (!body.social_account_id) throw new BridgeError("social_account_id is required", 400);
  await findOwnedAccount(admin, userId, body.social_account_id);
  const instance = await findInstance(admin, body.social_account_id);
  return {
    success: true,
    social_account_id: body.social_account_id,
    sync_running: instance.sync_started_at !== null,
    last_sync_at: instance.last_sync_at,
    last_sync_outcome: instance.last_sync_outcome,
  };
}

// One-time repair for instances paired before MESSAGES_UPDATE was subscribed: same URL,
// same jwt_key header, the full current event list.
async function resubscribeWebhook(context: Awaited<ReturnType<typeof authenticateRequest>>, body: BridgeBody) {
  if (!body.social_account_id) throw new BridgeError("social_account_id is required", 400);
  await findOwnedAccount(context.admin, context.user.id, body.social_account_id);
  const instance = await findInstance(context.admin, body.social_account_id);
  await createEvolutionApi().setWebhook(instance.instance_name, {
    url: `${context.webhookBaseUrl}/functions/v1/whatsapp-evolution-webhook`,
    headers: { jwt_key: instance.jwt_key },
    events: EVOLUTION_EVENTS,
  });
  return { success: true, social_account_id: body.social_account_id, events: EVOLUTION_EVENTS };
}

// get_qr_status is the primary activation path for pending and disconnected
// (is_active = false) QR accounts: whatsapp-evolution-webhook filters is_active = true
// to ignore events from deactivated sessions, so initial and reconnect activation
// happens here. The decision tree itself lives in qrStatus.ts so the mismatch contract
// stays in one place.
async function getQrStatus(admin: any, userId: string, body: BridgeBody) {
  if (!body.social_account_id) throw new BridgeError("social_account_id is required", 400);
  const account = await findOwnedAccount(admin, userId, body.social_account_id);
  // Ownership first: an unknown or foreign account is still a 404. A missing pairing
  // row is answered by getQrStatusResult as instance_not_found (issue #663).
  const instance = await findInstanceOrNull(admin, body.social_account_id);
  const api = createEvolutionApi();
  try {
    return await getQrStatusResult({
      ...buildQrStatusDeps(admin, { userId }, api),
      autoImport: (linked, instanceRow) =>
        // instanceRow is the same row passed in as input; qrStatus only narrows its type.
        runInBackground("whatsapp history sync", () => autoImportHistory(admin, linked, instanceRow as EvolutionInstanceRow)),
    }, { account, instance, refreshQr: body.refresh_qr === true });
  } catch (error) {
    // A refusal the poll must answer with a status, not a 500: the account the
    // poll was watching is gone.
    if (error instanceof QrStatusError) throw new BridgeError(error.message, error.status);
    throw error;
  }
}

// Deps for the setup-move actions. Ownership uses the any-mode WhatsApp lookup and
// the RPCs run through the service-role client: both owner-bound functions are SECURITY
// DEFINER and service_role-only, and they enforce owner/same-workspace in SQL.
function moveSetupDeps(context: Awaited<ReturnType<typeof authenticateRequest>>): MoveSetupDeps {
  return {
    findOwnedWhatsAppAccount: (userId, id) => findOwnedWhatsAppAccount(context.admin, userId, id),
    rpc: async (name, args) => {
      const { data, error } = await context.admin.rpc(name, args);
      return { data, error };
    },
    // Refusals go to system_logs so /admin/logs can explain a move the owner saw do nothing.
    logRefusal: async (refusal) => {
      const { error } = await context.admin.from("system_logs").insert({
        level: "info",
        category: "system",
        source: "whatsapp-evolution-bridge",
        message: "WhatsApp setup move refused",
        user_id: refusal.userId,
        metadata: { action: refusal.action, from: refusal.from, to: refusal.to, code: refusal.code },
      });
      if (error) throw new Error(error.message ?? "system_logs insert failed");
    },
  };
}

// Delegates to the shared teardown: whatsapp-oauth's "disconnect" action and this
// action must not grow two different notions of what disconnecting an Evolution
// account means. Nothing in the frontend calls this anymore, but a deployed n8n
// workflow or an external caller could still be hitting it, so the action stays.
async function logoutInstance(admin: any, userId: string, body: BridgeBody) {
  if (!body.social_account_id) throw new BridgeError("social_account_id is required", 400);
  const account = await findOwnedAccount(admin, userId, body.social_account_id);
  const teardown = await disconnectWhatsAppAccount(
    {
      accountId: account.id,
      // Legacy rows may predate workspace scoping; the module tolerates null there.
      workspaceId: account.workspace_id,
      connectionMode: "evolution_qr",
    },
    { admin: admin as unknown as WhatsAppDisconnectAdmin, evolution: createEvolutionApi() },
  );
  return { success: true, teardown };
}

// The owner closed the QR popup without pairing. Only a never-paired attempt is removed;
// for a reconnect of a paired account (real number) this deletes nothing and says so.
async function discardPendingQr(admin: SupabaseClient, userId: string, body: BridgeBody) {
  if (!body.social_account_id) throw new BridgeError("social_account_id is required", 400);
  const result = await discardPendingQrAccount(
    createPendingQrCleanupPorts(admin, createEvolutionApi(), "whatsapp-evolution-bridge"),
    { accountId: body.social_account_id, ownerId: userId, reason: "abandoned" },
  );
  return { success: true, social_account_id: body.social_account_id, deleted: result.deleted };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return handleRestrictedCorsOptions(req);
  try {
    if (req.method !== "POST") return restrictedErrorResponse(req, "Method not allowed", 405);
    const context = await authenticateRequest(req);
    const body = await req.json() as BridgeBody;
    if (body.action === "create_and_get_qr") {
      return restrictedJsonResponse(req, await createAndGetQr(context, body, req));
    }
    if (body.action === "get_qr_status") {
      return restrictedJsonResponse(req, await getQrStatus(context.admin, context.user.id, body));
    }
    if (body.action === "reconnect_qr") {
      if (!body.social_account_id) throw new BridgeError("social_account_id is required", 400);
      try {
        return restrictedJsonResponse(req, await reconnectQr(
          buildReconnectDeps(
            context.admin,
            { userId: context.user.id, webhookBaseUrl: context.webhookBaseUrl },
            createEvolutionApi(),
          ),
          context.user.id,
          body.social_account_id,
        ));
      } catch (error) {
        if (error instanceof ReconnectError) throw new BridgeError(error.message, error.status);
        throw error;
      }
    }
    if (body.action === "sync_past_chats") {
      return restrictedJsonResponse(req, await syncPastChats(context.admin, context.user.id, body));
    }
    if (body.action === "get_sync_status") {
      return restrictedJsonResponse(req, await getSyncStatus(context.admin, context.user.id, body));
    }
    if (body.action === "resubscribe_webhook") {
      return restrictedJsonResponse(req, await resubscribeWebhook(context, body));
    }
    if (body.action === "move_setup") {
      try {
        return restrictedJsonResponse(req, await moveSetup(moveSetupDeps(context), context.user.id, {
          from: body.from ?? "",
          to: body.to ?? "",
          choices: body.choices,
        }));
      } catch (error) {
        if (error instanceof MoveSetupError) throw new BridgeError(error.code, error.status);
        throw error;
      }
    }
    if (body.action === "dismiss_setup_move") {
      try {
        return restrictedJsonResponse(req, await dismissSetupMove(moveSetupDeps(context), context.user.id, {
          from: body.from ?? "",
          to: body.to ?? "",
        }));
      } catch (error) {
        if (error instanceof MoveSetupError) throw new BridgeError(error.code, error.status);
        throw error;
      }
    }
    if (body.action === "discard_pending_qr") {
      return restrictedJsonResponse(req, await discardPendingQr(context.admin, context.user.id, body));
    }
    if (body.action === "logout_instance") {
      return restrictedJsonResponse(req, await logoutInstance(context.admin, context.user.id, body));
    }
    throw new BridgeError("Unknown action", 400);
  } catch (error) {
    if (error instanceof BridgeError) return restrictedErrorResponse(req, error.message, error.status);
    console.error("[whatsapp-evolution-bridge] Request failed:", error instanceof Error ? error.message : "unknown error");
    return restrictedErrorResponse(req, "Direct QR connection failed", 500);
  }
});
