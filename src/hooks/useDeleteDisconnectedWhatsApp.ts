import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/useAuth";
import { supabase } from "@/integrations/supabase/client";

/**
 * Permanently deletes a WhatsApp number the owner already disconnected.
 *
 * The row is the root of the account's conversations, messages, connectors and agent
 * setup (they all cascade from it), so there is no way back. The filters are the
 * guardrails: only an inactive WhatsApp row of the signed-in owner can match, so a live
 * connection can never be deleted through this path even if a stale list still shows it.
 * RLS ("Users can delete own social accounts") enforces the owner boundary as well; the
 * user_id term repeats it in the query so it cannot widen if that policy changes.
 *
 * A delete that matches no row is an error, not a success: the list would otherwise
 * report a deletion that never happened.
 */
export function useDeleteDisconnectedWhatsApp() {
  const { user } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (socialAccountId: string) => {
      if (!user) throw new Error("not_signed_in");
      const { data, error } = await supabase
        .from("social_accounts")
        .delete()
        .eq("id", socialAccountId)
        .eq("user_id", user.id)
        .eq("platform", "whatsapp")
        .eq("is_active", false)
        .select("id");
      if (error) throw error;
      if (!data || data.length === 0) throw new Error("not_deleted");
      return socialAccountId;
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["whatsapp-reconnectable"] });
      queryClient.invalidateQueries({ queryKey: ["whatsapp-reconnectable-qr"] });
      queryClient.invalidateQueries({ queryKey: ["social_accounts"] });
      queryClient.invalidateQueries({ queryKey: ["messaging_accounts"] });
      queryClient.invalidateQueries({ queryKey: ["messaging-conversations"] });
      queryClient.invalidateQueries({ queryKey: ["accounts-needing-reauth"] });
    },
  });
}
