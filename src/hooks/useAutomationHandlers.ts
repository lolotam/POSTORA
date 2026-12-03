import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useAuth } from "@/hooks/useAuth";
import { callMessagingApi } from "@/lib/messagingApi";

export type MessageAutomationHandler = "internal" | "n8n" | "off";
export type CommentAutomationHandler = "off" | "internal" | "n8n";
/** What the agent does with inbound audio, images and documents. Mirrors
 *  MEDIA_UNDERSTANDING_MODES in supabase/functions/_shared/mediaUnderstandingMode.ts. */
export type MediaUnderstandingMode = "off" | "audio" | "audio+image" | "audio+image+document";

export interface AutomationHandlers {
  social_account_id: string;
  platform: string;
  automation_handler: MessageAutomationHandler;
  comment_automation_handler: CommentAutomationHandler;
  media_understanding: MediaUnderstandingMode;
}

export type AutomationHandlersPatch = Partial<
  Pick<AutomationHandlers, "automation_handler" | "comment_automation_handler" | "media_understanding">
>;

// Which agent answers this account: the Postora AI agent ("internal"), an n8n workflow
// ("n8n"), or nobody ("off"). Messages and comments are chosen separately because a common
// setup is the AI agent on DMs and an n8n workflow on public comments.
export function useAutomationHandlers(socialAccountId: string | null) {
  const { t } = useTranslation("inbox");
  const { session } = useAuth();
  const queryClient = useQueryClient();
  const queryKey = ["automation-handlers", socialAccountId];

  const query = useQuery({
    queryKey,
    queryFn: async () =>
      (await callMessagingApi("get_automation_handlers", {
        social_account_id: socialAccountId,
      })) as AutomationHandlers,
    enabled: !!session && !!socialAccountId,
  });

  const save = useMutation({
    mutationFn: async (patch: AutomationHandlersPatch) =>
      (await callMessagingApi("set_automation_handlers", {
        social_account_id: socialAccountId,
        ...patch,
      })) as AutomationHandlers,
    onSuccess: () => queryClient.invalidateQueries({ queryKey }),
    onError: (error) => {
      // Keep failure feedback on the mutation itself so a keyed remount of
      // AutomationHandlerCard (on account fallback) never drops the toast.
      toast.error(
        t("handler.changeFailed", "Could not change the automation handler") || "Could not change the automation handler",
        {
          description:
            error instanceof Error
              ? error.message
              : t("errors.unknown", "Unknown error") || "Unknown error",
        },
      );
    },
  });

  return { handlers: query.data, isLoading: query.isLoading, error: query.error, save };
}
