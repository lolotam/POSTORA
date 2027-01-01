import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { useAdminInbox } from "@/hooks/useAdminInbox";
import { supabase } from "@/integrations/supabase/client";

export function useContentRecovery(refetch: ReturnType<typeof useAdminInbox>["refetch"]) {
  const { t } = useTranslation("inbox");
  return useMutation({
    retry: false,
    mutationFn: async (messageId: string) => {
      const { data, error } = await supabase.functions.invoke("fetch-email-content", { body: { messageId } });
      if (error || data?.success !== true || !data.fetched) throw new Error("recovery_failed");
      const fresh = await refetch();
      const message = fresh.data?.find(row => row.id === messageId);
      if (fresh.error || !message) throw new Error("refresh_failed");
      if (!message.body?.trim() && !message.html_body?.trim()) {
        if (data.fetched.attachments_failed > 0) return data.fetched.attachments > 0 ? "someAttachments" : "noneRecovered";
        return data.fetched.attachments > 0 ? "attachmentsOnly" : "empty";
      }
      return data.fetched.attachments_failed > 0 ? "partial" : "complete";
    },
    onSuccess: outcome => {
      if (outcome === "empty") toast.warning(t("recovery.empty", "No message body was recovered."));
      else if (outcome === "someAttachments") toast.warning(t("recovery.someAttachments", "Some attachments were recovered. Others failed, and no message body was available."));
      else if (outcome === "noneRecovered") toast.warning(t("recovery.noneRecovered", "No message body was available and attachment recovery failed."));
      else if (outcome === "attachmentsOnly") toast.warning(t("recovery.attachmentsOnly", "Attachments retrieved, but no message body was available."));
      else if (outcome === "partial") toast.warning(t("recovery.partial", "Message recovered. Some attachments could not be retrieved."));
      else toast.success(t("recovery.complete", "Message content recovered."));
    },
    onError: () => toast.error(t("recovery.failed", "Could not confirm message recovery. Refresh the inbox before retrying.")),
  });
}
