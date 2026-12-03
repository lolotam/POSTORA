import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "./useAuth";
import { useSocialAccounts } from "./useSocialAccounts";
import { useRealtimeQueryInvalidation } from "./useRealtimeQueryInvalidation";

export interface MessagingAccount {
  id: string;
  platform: string;
  platform_user_id: string;
  platform_username: string | null;
  avatar_url: string | null;
  connection_mode?: "cloud_api" | "coexistence" | "evolution_qr" | null;
  account_metadata?: Record<string, unknown> | null;
  // Fetched by useSocialAccounts and needed by pages that pick "the most
  // recently connected" account; optional so partial shapes keep compiling.
  connected_at?: string | null;
  updated_at?: string | null;
}

export interface Conversation {
  id: string;
  participant_name: string;
  participant_id: string;
  participant_avatar: string | null;
  // Present for Facebook/Instagram conversations only: a stable key for agent-assignment and
  // auto-reply lookups, since Meta's own conversation id (`id` above) never appears in webhook
  // payloads and can't be matched against there.
  assignment_key?: string;
  // WhatsApp only. `cache_id` is messaging_cache.id — the stable conversation key
  // that deal links point at, unlike `id` (the external conversation string, which
  // is not durable across reconnects). Optional so Facebook and Instagram
  // conversations, which supply none of these, keep working unchanged.
  cache_id?: string;
  workspace_id?: string;
  contact_id?: string | null;
  last_message: string;
  last_message_time: string;
  last_message_from: string;
  unread_count: number;
  updated_time: string;
}

export interface Message {
  id: string;
  message: string;
  from: { name: string; id: string };
  to: Array<{ name: string; id: string }>;
  created_time: string;
  attachments: Array<{
    mime_type?: string;
    name?: string;
    image_data?: { url: string; width: number; height: number };
    video_data?: { url: string };
    file_url?: string;
  }>;
}

function readMessagingErrorMessage(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const root = payload as Record<string, unknown>;
  for (const candidate of [root, root.data]) {
    if (!candidate || typeof candidate !== "object") continue;
    const obj = candidate as Record<string, unknown>;
    if (typeof obj.error === "string" && obj.error) return obj.error;
    if (obj.error && typeof obj.error === "object") {
      const msg = (obj.error as Record<string, unknown>).message;
      if (typeof msg === "string" && msg) return msg;
    }
    if (typeof obj.message === "string" && obj.message) return obj.message;
  }
  return undefined;
}

async function callMessagingApi(action: string, body: Record<string, unknown>) {
  // Always try to refresh session first to avoid stale tokens
  let { data: { session } } = await supabase.auth.getSession();
  if (!session?.access_token) {
    const { data: refreshed } = await supabase.auth.refreshSession();
    session = refreshed.session;
    if (!session?.access_token) throw new Error("Not authenticated");
  }

  const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
  const anonKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  // Retry on transient edge-runtime errors (cold-start 502/503/504)
  const url = `${supabaseUrl}/functions/v1/messaging-api`;
  const init: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.access_token}`,
      apikey: anonKey,
    },
    body: JSON.stringify({ action, ...body }),
  };

  let res: Response | null = null;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      res = await fetch(url, init);
      if (res.status !== 502 && res.status !== 503 && res.status !== 504) break;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
  }
  if (!res) throw (lastErr instanceof Error ? lastErr : new Error("Network error"));

  const data = await res.json().catch(() => ({ error: res!.statusText }));
  
  // Handle graceful error responses (returned as 200 with error field)
  if (data.error_type) {
    const msg = String(data.error || "");
    const isIgNotProfessional =
      data.error_type === "GRAPH_ERROR" &&
      /not linked to an Instagram account|not professional account/i.test(msg);
    if (!isIgNotProfessional) {
      console.warn("Messaging API:", data.error_type, data.error);
    }
    const err = new Error(msg) as Error & { errorType?: string };
    err.errorType = data.error_type;
    throw err;
  }
  
  if (!res.ok) {
    throw new Error(data.error || `API error ${res.status}`);
  }
  if (data && typeof data === "object" && data.success === false) {
    throw new Error(readMessagingErrorMessage(data) || "Request failed");
  }
  return data;
}

export function useMessagingAccounts() {
  const { data: allAccounts = [], isLoading, isError = false, refetch } = useSocialAccounts();
  const accounts = allAccounts.filter(
    (a) => (a.platform === "facebook" || a.platform === "instagram" || a.platform === "whatsapp") && a.is_active
  ) as MessagingAccount[];
  return { accounts, isLoading, isError, refetch };
}

/**
 * Default cadence for an inbox the user is looking at. Callers that only need a
 * badge — the notification bell, which mounts on every authenticated route —
 * should pass something far longer while their UI is closed: MESSENGER and
 * INSTAGRAM `list_conversations` are Graph API round trips, so this interval is
 * paid to Meta on every open tab. WhatsApp reads Postora's own cache.
 */
export const CONVERSATIONS_REFETCH_MS = 30_000;

export function useConversations(
  socialAccountId: string | null,
  messagingPlatform: string,
  options?: { silent?: boolean; search?: string; refetchInterval?: number },
) {
  const { session } = useAuth();
  // Server-side search exists only for the WhatsApp cache; Graph conversations keep the
  // client-side name filter in ConversationList.
  const search = messagingPlatform === "WHATSAPP" ? (options?.search ?? "").trim() : "";
  const query = useQuery({
    queryKey: ["messaging-conversations", socialAccountId, messagingPlatform, search],
    queryFn: async () => {
      if (!socialAccountId) return [];
      try {
        // WhatsApp uses cached conversations from webhook data
        const action = messagingPlatform === "WHATSAPP" ? "whatsapp_list_conversations" : "list_conversations";
        const data = await callMessagingApi(action, {
          social_account_id: socialAccountId,
          messaging_platform: messagingPlatform,
          ...(search ? { q: search } : {}),
        });
        return (data.conversations || []) as Conversation[];
      } catch (err) {
        if (options?.silent) {
          const msg = err instanceof Error ? err.message : String(err);
          const isIgNotProfessional = /not linked to an Instagram account|not professional account/i.test(msg);
          if (!isIgNotProfessional) {
            console.warn("Messaging conversations fetch failed silently:", err);
          }
          return [];
        }
        throw err;
      }
    },
    enabled: !!socialAccountId,
    refetchInterval: options?.refetchInterval ?? CONVERSATIONS_REFETCH_MS,
    retry: options?.silent ? false : 1,
  });
  useRealtimeQueryInvalidation({
    table: messagingPlatform === "WHATSAPP" ? "messaging_cache" : "social_inbox_events",
    userId: session?.user?.id,
    socialAccountId,
    queryKey: ["messaging-conversations", socialAccountId, messagingPlatform],
  });
  return query;
}

export function useMessages(conversationId: string | null, socialAccountId: string | null, platform?: string) {
  const { session } = useAuth();
  const query = useQuery({
    queryKey: ["messaging-messages", socialAccountId, conversationId],
    queryFn: async () => {
      if (!conversationId || !socialAccountId) return [];
      // WhatsApp messages come from webhooks, not Graph API
      const action = platform === "whatsapp" ? "whatsapp_get_messages" : "get_messages";
      const data = await callMessagingApi(action, {
        social_account_id: socialAccountId,
        conversation_id: conversationId,
      });
      return (data.messages || []) as Message[];
    },
    enabled: !!conversationId && !!socialAccountId,
    refetchInterval: 15000,
  });
  useRealtimeQueryInvalidation({
    table: platform === "whatsapp" ? "whatsapp_messages" : "social_inbox_events",
    userId: session?.user?.id,
    socialAccountId,
    queryKey: ["messaging-messages", socialAccountId, conversationId],
  });
  return query;
}

export function useSendMessage(options?: {
  notifySuccess?: () => void;
  notifyError?: (error: Error) => void;
}) {
  const { t } = useTranslation("inbox");
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (params: {
      socialAccountId: string;
      conversationId: string;
      message: string;
      platform?: string;
      recipientPhone?: string;
      recipientId?: string;
    }) => {
      // WhatsApp uses a different action and requires recipient phone
      if (params.platform === "whatsapp" && params.recipientPhone) {
        return callMessagingApi("whatsapp_send_message", {
          social_account_id: params.socialAccountId,
          recipient_phone: params.recipientPhone,
          message: params.message,
        });
      }
      // Instagram Login accounts cannot send to a conversation id, so the participant is
      // passed along; the backend falls back to looking it up when an older client omits it.
      return callMessagingApi("send_message", {
        social_account_id: params.socialAccountId,
        conversation_id: params.conversationId,
        message: params.message,
        recipient_id: params.recipientId,
      });
    },
    onSuccess: (_, vars) => {
      qc.invalidateQueries({ queryKey: ["messaging-messages", vars.socialAccountId, vars.conversationId] });
      qc.invalidateQueries({ queryKey: ["messaging-conversations", vars.socialAccountId] });
      if (options?.notifySuccess) {
        options.notifySuccess();
      } else {
        toast.success(
          t("conversation.messageSent", "Message sent") || "Message sent",
        );
      }
    },
    onError: (err) => {
      const error = err instanceof Error ? err : new Error(String(err));
      if (options?.notifyError) {
        options.notifyError(error);
      } else {
        toast.error(error.message);
      }
    },
  });
}

export function useWhatsAppSendTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (params: {
      socialAccountId: string;
      recipientPhone: string;
      templateName: string;
      templateLanguage?: string;
      templateComponents?: unknown[];
    }) => {
      return callMessagingApi("whatsapp_send_template", {
        social_account_id: params.socialAccountId,
        recipient_phone: params.recipientPhone,
        template_name: params.templateName,
        template_language: params.templateLanguage || "en_US",
        template_components: params.templateComponents || [],
      });
    },
    onSuccess: (_, vars) => {
      qc.invalidateQueries({ queryKey: ["messaging-conversations", vars.socialAccountId] });
    },
  });
}

export function useSendMedia() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (params: { socialAccountId: string; recipientId: string; mediaUrl: string; mediaType?: string }) => {
      return callMessagingApi("send_media", {
        social_account_id: params.socialAccountId,
        recipient_id: params.recipientId,
        media_url: params.mediaUrl,
        media_type: params.mediaType || "image",
      });
    },
    onSuccess: (_, vars) => {
      qc.invalidateQueries({ queryKey: ["messaging-messages", vars.socialAccountId] });
    },
  });
}

export function useDeleteMessage() {
  const { t } = useTranslation("inbox");
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (params: { socialAccountId: string; messageId: string }) => {
      return callMessagingApi("delete_message", {
        social_account_id: params.socialAccountId,
        message_id: params.messageId,
      });
    },
    onSuccess: (_, vars) => {
      qc.invalidateQueries({ queryKey: ["messaging-messages", vars.socialAccountId] });
      toast.success(t("conversation.messageDeleted", "Message deleted") || "Message deleted");
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });
}

export function useMarkConversationRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (params: { socialAccountId: string; conversationId: string }) => {
      return callMessagingApi("whatsapp_mark_read", {
        social_account_id: params.socialAccountId,
        conversation_id: params.conversationId,
      });
    },
    // The unread badge belongs to the list, which is a different query from the thread that
    // was just opened. Clearing it in the cache up front makes the badge disappear the moment
    // a chat is selected instead of one server round-trip later; the refetch below settles it.
    onMutate: async (params) => {
      await qc.cancelQueries({ queryKey: ["messaging-conversations", params.socialAccountId] });
      qc.setQueriesData<Conversation[]>(
        { queryKey: ["messaging-conversations", params.socialAccountId] },
        (conversations) =>
          conversations?.map((conversation) =>
            conversation.id === params.conversationId && conversation.unread_count > 0
              ? { ...conversation, unread_count: 0 }
              : conversation,
          ),
      );
    },
    onSettled: (_data, _error, params) => {
      qc.invalidateQueries({ queryKey: ["messaging-conversations", params.socialAccountId] });
    },
  });
}

export function useWhatsAppRegisterPhone() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (params: { socialAccountId: string }) => {
      return callMessagingApi("whatsapp_register_phone", {
        social_account_id: params.socialAccountId,
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["social-accounts"] });
    },
  });
}
