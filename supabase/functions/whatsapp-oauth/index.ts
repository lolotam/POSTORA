import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { handleRestrictedCorsOptions, restrictedJsonResponse, restrictedErrorResponse } from "../_shared/cors.ts";
import { createEvolutionApi } from "../_shared/evolutionApi.ts";
import {
  disconnectWhatsAppAccount,
  reconnectWhatsAppAccount,
  WhatsAppReconnectRefusal,
  type WhatsAppDisconnectAdmin,
} from "../_shared/whatsappDisconnect.ts";
import { logToDatabase } from "../_shared/logging.ts";
import { logTheAccountOperationRefusal } from "../_shared/whatsappOperationRefusalLog.ts";
import { deleteDisconnectedWhatsAppAccount, type WhatsAppDeleteAdmin } from "../_shared/whatsappDeleteDisconnected.ts";
import { requireWhatsAppWorkspaceAccess, roleAtLeast, WhatsAppAccessError, type WhatsAppWorkspaceAccessClient, type WorkspaceRole } from "../_shared/whatsappWorkspaceAccess.ts";

const GRAPH_API = "https://graph.facebook.com/v22.0";

interface ExchangeBody {
  action: "exchange_signup";
  code: string;
  waba_id: string;
  phone_number_id: string;
  business_id?: string;
  mode: "cloud_api" | "coexistence";
  workspace_id?: string;
}

interface DisconnectBody {
  action: "disconnect";
  social_account_id: string;
}

interface ReconnectBody {
  action: "reconnect";
  social_account_id: string;
}

interface RequestSyncBody {
  action: "request_sync";
  social_account_id: string;
}

interface DeleteDisconnectedBody {
  action: "delete_disconnected";
  social_account_id: string;
  allow_active?: boolean;
}

type SmbSyncType = "smb_app_state_sync" | "history";

interface SmbSyncResult {
  sync_type: SmbSyncType;
  success: boolean;
  request_id?: string;
  error?: string;
}

// Coexistence numbers never push phone data on their own: Meta only sends
// history / contact webhooks after an explicit smb_app_data request, and only
// within 24h of onboarding. If the business declined history sharing, the
// request still succeeds but Meta answers with a history webhook carrying
// error 2593109 instead of messages.
async function requestSmbAppDataSync(
  phoneNumberId: string,
  accessToken: string,
  syncType: SmbSyncType,
): Promise<SmbSyncResult> {
  try {
    const res = await fetch(`${GRAPH_API}/${phoneNumberId}/smb_app_data`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ messaging_product: "whatsapp", sync_type: syncType }),
    });
    const data = await res.json();
    if (res.ok && data.success) {
      return { sync_type: syncType, success: true, request_id: data.request_id };
    }
    console.warn(`[whatsapp-oauth] ${syncType} sync request failed:`, data);
    return {
      sync_type: syncType,
      success: false,
      error: data.error?.message || JSON.stringify(data),
    };
  } catch (e) {
    console.warn(`[whatsapp-oauth] ${syncType} sync request threw:`, e);
    return { sync_type: syncType, success: false, error: (e as Error).message };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return handleRestrictedCorsOptions(req);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const appId = Deno.env.get("FACEBOOK_APP_ID");
    const appSecret = Deno.env.get("FACEBOOK_APP_SECRET");

    // Auth: identify caller
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return restrictedErrorResponse(req, "Missing authorization header", 401);
    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData, error: userErr } = await userClient.auth.getUser();
    if (userErr || !userData?.user) return restrictedErrorResponse(req, "Invalid session", 401);
    const userId = userData.user.id;

    const admin = createClient(supabaseUrl, serviceRoleKey);
    const whatsappAccessClient = admin as unknown as WhatsAppWorkspaceAccessClient;
    const body = (await req.json()) as ExchangeBody | DisconnectBody | ReconnectBody | RequestSyncBody | DeleteDisconnectedBody;

    async function requireWorkspaceAdmin(workspaceId: string): Promise<void> {
      const { data: member, error } = await admin
        .from("workspace_members")
        .select("role")
        .eq("workspace_id", workspaceId)
        .eq("user_id", userId)
        .maybeSingle();
      if (error) throw error;
      if (!member) throw new WhatsAppAccessError("Workspace not found", 404);
      const role = member.role as WorkspaceRole;
      if (!roleAtLeast(role, "admin")) {
        throw new WhatsAppAccessError("WhatsApp workspace role 'admin' or above required", 403);
      }
    }

    async function resolveNewAccountWorkspace(explicitWorkspaceId?: string): Promise<string> {
      if (explicitWorkspaceId) {
        await requireWorkspaceAdmin(explicitWorkspaceId);
        return explicitWorkspaceId;
      }

      const { data, error } = await userClient.rpc("ensure_personal_workspace", { p_user_id: userId });
      if (error || !data) throw error || new Error("Unable to resolve personal workspace");
      return data as string;
    }

    // ============ DISCONNECT ============
    if (body.action === "disconnect") {
      const { social_account_id } = body;
      const account = await requireWhatsAppWorkspaceAccess(
        whatsappAccessClient, userId, social_account_id, "admin",
      );

      const meta = (account.accountMetadata || {}) as Record<string, unknown>;
      // Built only for Evolution accounts, and inside its own try: a deployment
      // without Evolution env vars must still be able to disconnect a cloud/coexistence
      // account, and a misconfigured one must still be able to deactivate an Evolution
      // account locally.
      let evolution;
      if (account.connectionMode === "evolution_qr") {
        try {
          evolution = createEvolutionApi();
        } catch (e) {
          console.warn("[whatsapp-oauth] Evolution client unavailable for disconnect:", e);
        }
      }

      const teardown = await disconnectWhatsAppAccount(
        {
          accountId: account.accountId,
          workspaceId: account.workspaceId,
          connectionMode: account.connectionMode,
          wabaId: typeof meta.waba_id === "string" ? meta.waba_id : null,
          accessToken: account.accessToken || null,
        },
        { admin: admin as unknown as WhatsAppDisconnectAdmin, evolution, fetcher: fetch },
      );

      return restrictedJsonResponse(req, { success: true, teardown });
    }

    // ============ RECONNECT (restore a Meta account disconnected in-product) ============
    // Embedded Signup cannot do this: it lists numbers available to ONBOARD, so a
    // number already owned by a WABA never appears there. Without this action an
    // operator who disconnects a healthy coexistence number has no way back.
    if (body.action === "reconnect") {
      const account = await requireWhatsAppWorkspaceAccess(
        whatsappAccessClient, userId, body.social_account_id, "admin",
      );
      if (account.connectionMode === "evolution_qr") {
        return restrictedErrorResponse(req, "Direct QR accounts reconnect by scanning a new QR code", 400);
      }

      const reconnectMeta = (account.accountMetadata || {}) as Record<string, unknown>;
      try {
        const teardown = await reconnectWhatsAppAccount(
          {
            accountId: account.accountId,
            workspaceId: account.workspaceId,
            connectionMode: account.connectionMode,
            wabaId: typeof reconnectMeta.waba_id === "string" ? reconnectMeta.waba_id : null,
            accessToken: account.accessToken || null,
          },
          { admin: admin as unknown as WhatsAppDisconnectAdmin, fetcher: fetch },
        );

        return restrictedJsonResponse(req, { success: true, teardown });
      } catch (error) {
        // A refusal with a stable code: another operation holds the account, or
        // the account is gone. The user retries, so it is not a 500.
        if (error instanceof WhatsAppReconnectRefusal) {
          // The refusal is recorded like a deletion: the account id, the
          // operation, the reason and what the live holder owns. No token and
          // no user identity ever reach the row.
          await logTheAccountOperationRefusal(admin, "whatsapp-oauth", {
            accountId: account.accountId,
            operation: "meta_reconnect",
            reason: error.refusal?.reason ?? error.code,
            heldOperation: error.refusal?.heldOperation ?? null,
            actorId: userId,
          });
          return restrictedJsonResponse(req, { error: error.message, code: error.code }, error.status);
        }
        throw error;
      }
    }

    // ============ DELETE_DISCONNECTED (permanent) ============
    // Only the user who connected the number may delete it, and only while they hold
    // workspace role admin or above. The browser does not delete the row itself: this is
    // where the rule is checked and where the deletion is recorded.
    if (body.action === "delete_disconnected") {
      // Built inside its own try: a deployment without Evolution env vars must still be
      // able to delete a Meta-hosted number, and a Direct QR delete is refused when the
      // logout cannot be confirmed.
      let evolution;
      try {
        evolution = createEvolutionApi();
      } catch (e) {
        console.warn("[whatsapp-oauth] Evolution client unavailable for delete:", e);
      }
      const result = await deleteDisconnectedWhatsAppAccount(
        { userId, socialAccountId: body.social_account_id, allowActive: body.allow_active },
        {
          accessClient: whatsappAccessClient,
          admin: admin as unknown as WhatsAppDeleteAdmin,
          evolution,
        },
      );
      if (result.status === 200) {
        console.log("[whatsapp-oauth] account deleted", {
          event: "whatsapp_account_deleted",
          user_id: userId,
          account_id: result.deleted.accountId,
          workspace_id: result.deleted.workspaceId,
        });
      } else if (result.status === 403 || result.status === 404 || result.status === 409) {
        // A refusal is recorded like a deletion, with the ids and the stable code only:
        // no token, no request body, no account metadata.
        console.log("[whatsapp-oauth] account delete refused", {
          event: "whatsapp_account_delete_refused",
          user_id: userId,
          account_id: body.social_account_id,
          code: result.body.code,
        });
        // The console line is not where operators look: AdminLogs reads system_logs. Only
        // the refusal that needs an operator is persisted, so a stream of unknown ids
        // cannot fill the table. user_id stays out of the entry on purpose: logToDatabase
        // would enrich it with the caller's email, name and plan, and the ids are enough.
        if (result.body.code === "remote_logout_unconfirmed" ||
          result.body.code === "instance_removal_failed" ||
          result.body.code === "account_operation_in_progress") {
          await logToDatabase(admin, {
            level: "warn",
            category: "edge",
            source: "whatsapp-oauth",
            message: result.body.code === "remote_logout_unconfirmed"
              ? "WhatsApp account delete refused: remote logout not confirmed"
              : result.body.code === "instance_removal_failed"
              ? "WhatsApp account delete refused: the Evolution instance could not be removed"
              : "WhatsApp account delete refused: another operation is in progress on this number",
            metadata: {
              event: "whatsapp_account_delete_refused",
              actor_id: userId,
              account_id: body.social_account_id,
              code: result.body.code,
              operation: "delete",
              // The reason and the operation the other holder owns, so an
              // operator can tell a live claim from a lost one. Never a token.
              ...(result.refusal
                ? { refusal_reason: result.refusal.reason, held_operation: result.refusal.heldOperation }
                : {}),
            },
          });
        }
      }
      return restrictedJsonResponse(req, result.body, result.status);
    }

    // ============ REQUEST_SYNC (coexistence chat history + contacts) ============
    if (body.action === "request_sync") {
      const account = await requireWhatsAppWorkspaceAccess(
        whatsappAccessClient, userId, body.social_account_id, "admin",
      );

      if (account.connectionMode !== "coexistence") {
        return restrictedErrorResponse(req, "Chat sync is only available for coexistence connections", 400);
      }
      if (!account.accessToken) {
        return restrictedErrorResponse(req, "Account has no access token — reconnect first", 400);
      }

      const results = [
        await requestSmbAppDataSync(account.platformUserId, account.accessToken, "smb_app_state_sync"),
        await requestSmbAppDataSync(account.platformUserId, account.accessToken, "history"),
      ];
      return restrictedJsonResponse(req, {
        success: results.every((r) => r.success),
        results,
      });
    }

    // ============ EXCHANGE_SIGNUP ============
    if (body.action !== "exchange_signup") {
      return restrictedErrorResponse(req, "Unknown action", 400);
    }

    if (!appId || !appSecret) {
      return restrictedErrorResponse(req, "FACEBOOK_APP_ID / FACEBOOK_APP_SECRET not configured.", 500);
    }

    const { code, waba_id, phone_number_id, business_id, mode, workspace_id } = body;
    if (!code || !waba_id || !phone_number_id || !mode) {
      return restrictedErrorResponse(req, "Missing required fields: code, waba_id, phone_number_id, mode", 400);
    }
    if (mode !== "cloud_api" && mode !== "coexistence") {
      return restrictedErrorResponse(req, "Invalid mode: must be cloud_api or coexistence", 400);
    }

    // Server-side feature flag guard: block Cloud API connections when disabled
    if (mode === "cloud_api") {
      const { data: flagRow } = await admin
        .from("app_settings")
        .select("value")
        .eq("key", "feature_wa_cloud_api_enabled")
        .maybeSingle();
      let cloudApiEnabled = false;
      if (flagRow?.value !== undefined && flagRow?.value !== null) {
        let val: unknown = flagRow.value;
        if (typeof val === "string") {
          try { val = JSON.parse(val); } catch { /* keep string */ }
        }
        cloudApiEnabled = val === true || val === "true";
      }
      if (!cloudApiEnabled) {
        return restrictedErrorResponse(req, 
          "Cloud API connections are disabled. Please use Coexistence mode instead.",
          403,
        );
      }
    }

    const { data: existingAccount, error: existingAccountError } = await admin
      .from("social_accounts")
      .select("id, workspace_id, account_metadata, connection_mode")
      .eq("platform", "whatsapp")
      .eq("platform_user_id", phone_number_id)
      .maybeSingle();
    if (existingAccountError) throw existingAccountError;

    let targetWorkspaceId: string;
    if (existingAccount) {
      const existingAccess = await requireWhatsAppWorkspaceAccess(
        whatsappAccessClient, userId, existingAccount.id, "admin",
      );
      if (workspace_id && workspace_id !== existingAccess.workspaceId) {
        throw new WhatsAppAccessError(
          "An existing WhatsApp account cannot be moved between workspaces during reconnect", 403,
        );
      }
      // A Direct QR row carries a phone session on the owner's device. Converting
      // it to a Meta row in place would leave the Evolution pairing row behind
      // and the session unmanageable, so the conversion is refused BEFORE the
      // token is exchanged: nothing at Meta happens for a refused signup.
      if (existingAccount.connection_mode === "evolution_qr") {
        return restrictedJsonResponse(req, {
          error: "This WhatsApp number is connected in Direct QR mode; disconnect it before connecting it through Meta",
          code: "direct_qr_connection_conflict",
        }, 409);
      }
      targetWorkspaceId = existingAccess.workspaceId;
    } else {
      targetWorkspaceId = await resolveNewAccountWorkspace(workspace_id);
    }

    // 1. Exchange code for system user access token (no redirect_uri for Embedded Signup)
    const tokenUrl =
      `${GRAPH_API}/oauth/access_token` +
      `?client_id=${encodeURIComponent(appId)}` +
      `&client_secret=${encodeURIComponent(appSecret)}` +
      `&code=${encodeURIComponent(code)}`;

    let tokenRes: Response;
    let tokenData: { access_token?: string; expires_in?: number; error?: { message?: string } };
    try {
      tokenRes = await fetch(tokenUrl);
      tokenData = await tokenRes.json();
    } catch {
      console.error("[whatsapp-oauth] Token exchange request failed");
      return restrictedErrorResponse(req, "Token exchange failed", 502);
    }
    if (!tokenRes.ok || !tokenData.access_token) {
      console.error("[whatsapp-oauth] Token exchange failed:", tokenData);
      return restrictedErrorResponse(req, 
        `Token exchange failed: ${tokenData.error?.message || JSON.stringify(tokenData)}`,
        400,
      );
    }
    const accessToken: string = tokenData.access_token;
    const expiresIn: number | undefined = tokenData.expires_in;

    // 2. Subscribe Postora to the WABA's webhooks
    const subscribeRes = await fetch(`${GRAPH_API}/${waba_id}/subscribed_apps`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const subscribeData = await subscribeRes.json();
    if (!subscribeRes.ok) {
      console.warn("[whatsapp-oauth] Subscribe failed:", subscribeData);
      // Don't fail hard — user can still send messages even if webhook isn't subscribed
    }

    // App-level webhook fields (history/smb_*) are NOT subscribed here:
    // POST /{app-id}/subscriptions needs an APP access token (not this WABA
    // user token) and would overwrite the dashboard-configured callback URL.
    // They are configured once in the Meta App Dashboard and verified by
    // whatsapp-config-test's webhook_fields check.

    // Coexistence: ask Meta to push the phone's contacts and chat history.
    let syncRequests: SmbSyncResult[] | null = null;
    if (mode === "coexistence") {
      syncRequests = [
        await requestSmbAppDataSync(phone_number_id, accessToken, "smb_app_state_sync"),
        await requestSmbAppDataSync(phone_number_id, accessToken, "history"),
      ];
    }

    // 3. For Cloud API mode, register the phone number. Skip for Coexistence.
    let registrationStatus: "registered" | "skipped_coexistence" | "failed" = "skipped_coexistence";
    if (mode === "cloud_api") {
      try {
        const pin = Deno.env.get("WHATSAPP_VERIFY_PIN") || "000000";
        const regRes = await fetch(`${GRAPH_API}/${phone_number_id}/register`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ messaging_product: "whatsapp", pin }),
        });
        const regData = await regRes.json();
        if (regRes.ok) {
          registrationStatus = "registered";
        } else {
          console.warn("[whatsapp-oauth] Registration failed:", regData);
          registrationStatus = "failed";
        }
      } catch (e) {
        console.error("[whatsapp-oauth] Register threw:", e);
        registrationStatus = "failed";
      }
    }

    // 4. Fetch phone number display details
    let displayPhone = "";
    let verifiedName = "";
    try {
      const infoRes = await fetch(
        `${GRAPH_API}/${phone_number_id}?fields=display_phone_number,verified_name`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      const infoData = await infoRes.json();
      displayPhone = infoData.display_phone_number || "";
      verifiedName = infoData.verified_name || "";
    } catch (e) {
      console.warn("[whatsapp-oauth] Phone info fetch failed (non-fatal):", e);
    }

    // 5. Upsert social_accounts row
    const tokenExpiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null;


    const accountMetadata = {
      ...((existingAccount?.account_metadata as Record<string, unknown> | null) || {}),
      waba_id,
      phone_number_id,
      business_id: business_id || null,
      business_name: verifiedName || null,
      display_phone_number: displayPhone || null,
      connection_mode: mode,
      registration_status: registrationStatus,
      subscribed: subscribeRes.ok,
      sync_requests: syncRequests,
    };

    if (existingAccount) {
      const updateBuilder = admin
        .from("social_accounts")
        .update({
          platform_username: displayPhone || verifiedName || phone_number_id,
          workspace_id: targetWorkspaceId,
          access_token: accessToken,
          token_expires_at: tokenExpiresAt,
          connection_mode: mode,
          account_metadata: accountMetadata,
          is_active: true,
          needs_reauth: false,
          updated_at: new Date().toISOString(),
        })
        .eq("id", existingAccount.id);
      const scopedUpdate = existingAccount.workspace_id
        ? updateBuilder.eq("workspace_id", existingAccount.workspace_id)
        : updateBuilder.is("workspace_id", null);
      // The mode read at the match is pinned, so a row that changed under this
      // request matches nothing and is never overwritten with a Meta mode.
      const modePinned = existingAccount.connection_mode === null
        ? scopedUpdate.is("connection_mode", null)
        : scopedUpdate.eq("connection_mode", existingAccount.connection_mode);
      const { error: saveError } = await modePinned.select("id").single();
      if (saveError) {
        console.error("[whatsapp-oauth] Account update failed:", { code: saveError.code ?? "unknown" });
        return restrictedErrorResponse(req, "Failed to save WhatsApp account", 500);
      }
    } else {
      const { error: saveError } = await admin.from("social_accounts").insert({
        user_id: userId,
        workspace_id: targetWorkspaceId,
        platform: "whatsapp",
        platform_user_id: phone_number_id,
        platform_username: displayPhone || verifiedName || phone_number_id,
        access_token: accessToken,
        token_expires_at: tokenExpiresAt,
        connection_mode: mode,
        account_metadata: accountMetadata,
        is_active: true,
      });
      if (saveError) {
        console.error("[whatsapp-oauth] Account insert failed:", { code: saveError.code ?? "unknown" });
        return restrictedErrorResponse(req, "Failed to save WhatsApp account", 500);
      }
    }

    return restrictedJsonResponse(req, {
      success: true,
      mode,
      registration_status: registrationStatus,
      display_phone_number: displayPhone,
      verified_name: verifiedName,
      sync_requests: syncRequests,
    });
  } catch (err) {
    if (err instanceof WhatsAppAccessError) return restrictedErrorResponse(req, err.message, err.status);
    console.error("[whatsapp-oauth] Unexpected error:", {
      name: err instanceof Error ? err.name : "unknown",
      code: typeof err === "object" && err !== null && "code" in err ? (err as { code?: unknown }).code : undefined,
    });
    return restrictedErrorResponse(req, "An unexpected error occurred", 500);
  }
});
