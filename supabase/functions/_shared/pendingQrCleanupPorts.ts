/** The real ports for pendingQrCleanup.ts: the service-role client, Evolution and system_logs. */

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { EvolutionApiError, type EvolutionApi } from "./evolutionApi.ts";
import { logToDatabase } from "./logging.ts";
import type { PendingQrCleanupPorts } from "./pendingQrCleanup.ts";
import {
  claimClientFrom,
  consumeTheClaim,
  createWhatsAppAccountOperationClaim,
  WHATSAPP_CLAIM_TTL_SECONDS,
} from "./whatsappAccountOperationClaim.ts";

export function createPendingQrCleanupPorts(
  admin: SupabaseClient,
  evolution: Pick<EvolutionApi, "deleteInstance">,
  source: string,
): PendingQrCleanupPorts {
  return {
    findInstanceName: async (accountId) => {
      const { data, error } = await admin
        .from("whatsapp_evolution_instances")
        .select("instance_name")
        .eq("social_account_id", accountId)
        .maybeSingle();
      if (error) throw new Error(error.message ?? "instance lookup failed");
      return data?.instance_name ?? null;
    },
    deleteIfPending: async (accountId, ownerId) => {
      // The row's own scope, so the claim is bound to the workspace and the
      // connector that own it. A row that is not there is not deleted either.
      const { data: row, error: rowError } = await admin
        .from("social_accounts")
        .select("user_id, workspace_id")
        .eq("id", accountId)
        .eq("platform", "whatsapp")
        .maybeSingle();
      if (rowError) throw new Error(rowError.message ?? "account lookup failed");
      if (!row) return false;

      // The claim: a service-role delete is not stopped by the database's own
      // claim trigger, so the cleanup takes the claim itself and leaves the row
      // alone while another operation holds it. A pending attempt has no live
      // session to protect, so the cleanup keeps its own delete rule (the
      // connector, when one is named) instead of the permanent delete's.
      const claim = createWhatsAppAccountOperationClaim(claimClientFrom(admin), {
        scope: {
          userId: ownerId ?? row.user_id,
          workspaceId: row.workspace_id,
          holderUserId: null,
          holderSource: source,
        },
      });
      const acquired = await claim.acquire({
        accountId,
        operation: "delete",
        ttlSeconds: WHATSAPP_CLAIM_TTL_SECONDS.short,
      });
      if (!acquired.ok) {
        // Another operation owns the account: the attempt is left for the next
        // sweep rather than removed under it.
        return false;
      }
      const handle = acquired.handle;
      try {
        let query = admin
          .from("social_accounts")
          .delete()
          .eq("id", accountId)
          .eq("platform", "whatsapp")
          .eq("connection_mode", "evolution_qr")
          .eq("is_active", false)
          .like("platform_user_id", "pending_%");
        if (ownerId) query = query.eq("user_id", ownerId);
        const { data, error } = await query.select("id");
        if (error) throw new Error(error.message ?? "account delete failed");
        const deleted = Array.isArray(data) && data.length > 0;
        if (deleted) {
          // The account row is gone, so the claim row went with it (the
          // cascade): there is nothing left to release.
          consumeTheClaim(handle);
        }
        return deleted;
      } finally {
        await claim.release(handle);
      }
    },
    deleteEvolutionInstance: async (instanceName) => {
      try {
        await evolution.deleteInstance(instanceName);
      } catch (error) {
        // Already gone on the provider side (restart, earlier cleanup): nothing left to remove.
        if (error instanceof EvolutionApiError && error.status === 404) return;
        throw error;
      }
    },
    log: (level, message, metadata) =>
      logToDatabase(admin, { level, category: "system", source, message, metadata }),
  };
}
