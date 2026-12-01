import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/useAuth";
import { requestWhatsAppAccountDelete } from "@/lib/whatsappAccountDelete";

export {
  DELETE_ACCOUNT_BUSY,
  DELETE_BLOCKED_BY_RECORDS,
  DELETE_INSTANCE_REMOVAL_FAILED,
  DELETE_REQUIRES_ADMIN,
  DELETE_REQUIRES_CONNECTOR,
  DELETE_REMOTE_LOGOUT_UNCONFIRMED,
} from "@/lib/whatsappAccountDelete";

/**
 * Permanently deletes a WhatsApp number that was already disconnected.
 *
 * The row is the root of the account's conversations, messages and agent setup (they
 * cascade from it), so there is no way back. The delete runs in whatsapp-oauth, which
 * allows it only for the user who connected the number while they are a workspace admin
 * or above, and only removes an inactive WhatsApp row.
 *
 * A request that deleted nothing rejects: the list would otherwise report a deletion
 * that never happened. The rejection carries one of the stable DELETE_* codes, and the
 * app turns that code into the sentence the owner reads.
 */
export function useDeleteDisconnectedWhatsApp() {
  const { user } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (socialAccountId: string) => {
      if (!user) throw new Error("not_signed_in");
      await requestWhatsAppAccountDelete(socialAccountId);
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
