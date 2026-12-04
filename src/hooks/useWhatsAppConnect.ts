import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "@/hooks/use-toast";
import { launchWhatsAppSignup, type WhatsAppConnectionMode } from "@/lib/whatsappEmbeddedSignup";
import {
  WHATSAPP_DIRECT_QR_CONNECTION_CONFLICT,
  WHATSAPP_OPERATION_IN_PROGRESS,
  WHATSAPP_WORKSPACE_MISSING,
  readEdgeRefusalCode,
} from "@/lib/whatsappOperationCodes";

export function useWhatsAppConnect() {
  const { t } = useTranslation("whatsapp");
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (mode: WhatsAppConnectionMode) => {
      const signup = await launchWhatsAppSignup(mode);
      const { data, error } = await supabase.functions.invoke("whatsapp-oauth", {
        body: {
          action: "exchange_signup",
          code: signup.code,
          waba_id: signup.waba_id,
          phone_number_id: signup.phone_number_id,
          business_id: signup.business_id,
          mode: signup.mode,
        },
      });
      if (error) {
        // The server refuses with a stable code, not a sentence to show. A number that
        // is already connected in Direct QR mode has to be removed before it can be
        // connected here, and that is the one refusal the owner can act on.
        const code = await readEdgeRefusalCode(error);
        if (code === WHATSAPP_DIRECT_QR_CONNECTION_CONFLICT) {
          throw new Error(
            t(
              "setup.connectDirectQrConflict",
              "This number is already connected in Direct QR mode. Remove that connection first, then connect it again.",
            ),
          );
        }
        throw new Error(error.message || "Failed to complete WhatsApp connection.");
      }
      if (data?.error) throw new Error(data.error);
      return data;
    },
    onSuccess: (_data, mode) => {
      toast({
        title: "WhatsApp connected",
        description:
          mode === "coexistence"
            ? "Your number is now active in Postora and your mobile WhatsApp Business app."
            : "Your number is now connected via Cloud API.",
      });
      // exchange_signup reactivates the row, so it leaves "Previously connected"; until that
      // list refetches it would still offer a permanent delete that can only fail.
      queryClient.invalidateQueries({ queryKey: ["whatsapp-reconnectable"] });
      queryClient.invalidateQueries({ queryKey: ["social_accounts"] });
      queryClient.invalidateQueries({ queryKey: ["messaging_accounts"] });
      queryClient.invalidateQueries({ queryKey: ["accounts-needing-reauth"] });
    },
    onError: (err: Error) => {
      toast({
        title: "WhatsApp connection failed",
        description: err.message,
        variant: "destructive",
      });
    },
  });
}

export function useWhatsAppRequestSync() {
  return useMutation({
    mutationFn: async (socialAccountId: string) => {
      const { data, error } = await supabase.functions.invoke("whatsapp-oauth", {
        body: { action: "request_sync", social_account_id: socialAccountId },
      });
      if (error) throw new Error(error.message || "Failed to request chat sync.");
      if (data?.error) throw new Error(data.error);
      return data;
    },
    onSuccess: (data) => {
      const failed = (data?.results || []).filter((r: { success: boolean }) => !r.success);
      if (failed.length === 0) {
        toast({
          title: "Chat sync requested",
          description: "Your phone's chats and contacts will appear in the inbox within a few minutes.",
        });
      } else {
        toast({
          title: "Chat sync partially failed",
          description:
            "Meta rejected the sync request. If you connected more than 24 hours ago, or declined " +
            "chat-history sharing during setup, disconnect in the WhatsApp Business app " +
            "(Settings → Account → Business platforms) and reconnect, approving history sharing.",
          variant: "destructive",
        });
      }
    },
    onError: (err: Error) => {
      toast({ title: "Chat sync request failed", description: err.message, variant: "destructive" });
    },
  });
}

/**
 * Restores a Meta-hosted account that was disconnected in-product.
 *
 * Embedded Signup cannot do this: it offers numbers available to *onboard*, so a
 * number already owned by a WABA never appears there and the operator is left
 * with a live, healthy number, an empty picker, and no messages arriving.
 */
export function useWhatsAppReconnect() {
  const { t } = useTranslation("whatsapp");
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (socialAccountId: string) => {
      const { data, error } = await supabase.functions.invoke("whatsapp-oauth", {
        body: { action: "reconnect", social_account_id: socialAccountId },
      });
      if (error) {
        // The server refuses with a stable code, not a sentence to show. Another
        // operation holding the number is a case the owner retries, and an account
        // without a workspace is one the owner has to reconnect from the workspace.
        const code = await readEdgeRefusalCode(error);
        if (code === WHATSAPP_OPERATION_IN_PROGRESS) {
          throw new Error(
            t(
              "setup.reconnectBusy",
              "This number is busy with another action right now. Wait a minute and try again.",
            ),
          );
        }
        if (code === WHATSAPP_WORKSPACE_MISSING) {
          // The account has no workspace, and the server reads the workspace from the
          // account row, so this reconnect cannot be made to work by repeating it. The
          // connection flow cannot either: Embedded Signup offers the numbers that are
          // still to be onboarded, and this one is owned by a WABA already. Only an
          // operator can put the workspace back.
          throw new Error(
            t(
              "setup.reconnectWorkspaceMissing",
              "This WhatsApp number has no workspace, so it cannot be reconnected. Contact support to restore it.",
            ),
          );
        }
        throw new Error(error.message || "Failed to reconnect.");
      }
      if (data?.error) throw new Error(data.error);
      return data;
    },
    onSuccess: () => {
      toast({
        title: "WhatsApp reconnected",
        description: "Webhooks are subscribed again and messages will resume.",
      });
      // The row leaves "Previously connected"; until that list refetches it would still offer
      // a permanent delete that can only fail on a now-active account.
      queryClient.invalidateQueries({ queryKey: ["whatsapp-reconnectable"] });
      queryClient.invalidateQueries({ queryKey: ["social_accounts"] });
      queryClient.invalidateQueries({ queryKey: ["messaging_accounts"] });
      queryClient.invalidateQueries({ queryKey: ["accounts-needing-reauth"] });
    },
    onError: (err: Error) => {
      toast({ title: "Reconnect failed", description: err.message, variant: "destructive" });
    },
  });
}

/**
 * Removes a Direct QR attempt the owner closed before pairing. The server deletes only a
 * never-paired attempt, so calling this when the popup was reconnecting a paired account is
 * harmless. Silent: the owner chose to close, and a failure is left to the server's sweep.
 */
export function useDiscardPendingWhatsAppQr() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (socialAccountId: string) => {
      const { data, error } = await supabase.functions.invoke("whatsapp-evolution-bridge", {
        body: { action: "discard_pending_qr", social_account_id: socialAccountId },
      });
      if (error) throw new Error(error.message || "Failed to discard the QR attempt.");
      return data as { deleted?: boolean } | null;
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["social_accounts"] });
      queryClient.invalidateQueries({ queryKey: ["messaging_accounts"] });
      queryClient.invalidateQueries({ queryKey: ["whatsapp-reconnectable-qr"] });
    },
  });
}

export function useWhatsAppDisconnect() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (socialAccountId: string) => {
      const { data, error } = await supabase.functions.invoke("whatsapp-oauth", {
        body: { action: "disconnect", social_account_id: socialAccountId },
      });
      if (error) throw new Error(error.message || "Failed to disconnect.");
      if (data?.error) throw new Error(data.error);
      return data;
    },
    onSuccess: (data) => {
      const cleanupFailed = data?.teardown?.evolution === "failed";
      toast({
        title: cleanupFailed ? "WhatsApp disconnected locally" : "WhatsApp disconnected",
        ...(cleanupFailed ? {
          description: "Remote logout could not be confirmed. Remove the linked device from WhatsApp on your phone.",
          variant: "destructive" as const,
        } : {}),
      });
      // A disconnect moves the row into "Previously connected". Both lists cache their
      // initial result as fresh for the app-wide 5-minute staleTime, so without these the
      // number stays missing from the reconnect list until the cache goes stale.
      queryClient.invalidateQueries({ queryKey: ["whatsapp-reconnectable"] });
      queryClient.invalidateQueries({ queryKey: ["whatsapp-reconnectable-qr"] });
      queryClient.invalidateQueries({ queryKey: ["social_accounts"] });
      queryClient.invalidateQueries({ queryKey: ["messaging_accounts"] });
      queryClient.invalidateQueries({ queryKey: ["accounts-needing-reauth"] });
    },
    onError: (err: Error) => {
      toast({ title: "Disconnect failed", description: err.message, variant: "destructive" });
    },
  });
}
