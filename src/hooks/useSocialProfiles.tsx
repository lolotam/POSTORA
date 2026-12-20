import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "./useAuth";
import { Platform } from "@/lib/types";
import {
  DELETE_REQUIRES_ADMIN,
  WhatsAppDeleteError,
  requestWhatsAppAccountDelete,
  whatsappBrowserDeleteError,
} from "@/lib/whatsappAccountDelete";

export interface SocialProfile {
  id: string;
  user_id: string;
  name: string;
  share_token: string | null;
  is_public: boolean;
  created_at: string;
  updated_at: string;
}

export interface SocialAccountWithProfile {
  id: string;
  user_id: string;
  platform: Platform;
  platform_user_id: string;
  platform_username: string | null;
  avatar_url: string | null;
  is_active: boolean;
  connected_at: string;
  updated_at: string;
  social_profile_id: string | null;
  token_expires_at: string | null;
  account_metadata: Record<string, unknown> | null;
  ig_auth_type: string | null;
  needs_reauth?: boolean;
  last_refresh_error?: string;
}

export function useSocialProfiles() {
  const { user } = useAuth();

  return useQuery({
    queryKey: ["social_profiles", user?.id],
    queryFn: async () => {
      if (!user) return [];

      const { data, error } = await supabase
        .from("social_profiles")
        .select("*")
        .eq("user_id", user.id)
        .order("created_at", { ascending: true });

      if (error) throw error;
      return (data || []) as SocialProfile[];
    },
    enabled: !!user,
  });
}

export function useSocialAccountsByProfile(profileId: string) {
  const { user } = useAuth();

  return useQuery({
    queryKey: ["social_accounts", profileId],
    queryFn: async () => {
      if (!user) return [];

      const { data, error } = await supabase
        .from("social_accounts")
        .select("id, user_id, platform, platform_user_id, platform_username, avatar_url, is_active, connected_at, updated_at, social_profile_id, token_expires_at, account_metadata, ig_auth_type, needs_reauth, last_refresh_error")
        .eq("social_profile_id", profileId)
        .eq("is_active", true);

      if (error) throw error;
      return (data || []) as SocialAccountWithProfile[];
    },
    enabled: !!user && !!profileId,
  });
}

export function useCreateProfile() {
  const queryClient = useQueryClient();
  const { user } = useAuth();

  return useMutation({
    mutationFn: async (name: string) => {
      if (!user) throw new Error("User not authenticated");

      const { data, error } = await supabase
        .from("social_profiles")
        .insert({ user_id: user.id, name })
        .select()
        .single();

      if (error) throw error;
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["social_profiles"] });
    },
  });
}

export function useRenameProfile() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ profileId, name }: { profileId: string; name: string }) => {
      const { data, error } = await supabase
        .from("social_profiles")
        .update({ name })
        .eq("id", profileId)
        .select()
        .single();

      if (error) throw error;
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["social_profiles"] });
      // A rename changes the profile name joined into every social_accounts-derived
      // display cache (e.g. History results), so refresh that prefix too.
      queryClient.invalidateQueries({ queryKey: ["social_accounts"] });
    },
  });
}

export function useAllSocialAccounts() {
  const { user } = useAuth();

  return useQuery({
    queryKey: ["all_social_accounts", user?.id],
    queryFn: async () => {
      if (!user) return [];

      const { data, error } = await supabase
        .from("social_accounts")
        .select("id, user_id, platform, platform_user_id, platform_username, avatar_url, is_active, connected_at, updated_at, social_profile_id, token_expires_at, account_metadata, ig_auth_type, needs_reauth, last_refresh_error")
        .eq("user_id", user.id)
        .eq("is_active", true);

      if (error) throw error;
      return (data || []) as SocialAccountWithProfile[];
    },
    enabled: !!user,
  });
}

export function useEnsureDefaultProfile() {
  const { user } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async () => {
      if (!user) throw new Error("Not authenticated");

      // Check if a default profile already exists
      const { data: existing, error: fetchError } = await supabase
        .from("social_profiles")
        .select("id")
        .eq("user_id", user.id)
        .order("created_at", { ascending: true })
        .limit(1);

      if (fetchError) throw fetchError;
      if (existing && existing.length > 0) return existing[0].id;

      // Create default profile
      const { data, error } = await supabase
        .from("social_profiles")
        .insert({ user_id: user.id, name: "default" })
        .select("id")
        .single();

      if (error) throw error;
      return data.id;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["social_profiles"] });
    },
  });
}

async function readInvokeErrorMessage(
  data: unknown,
  error: unknown,
  fallback: string,
): Promise<string> {
  if (data && typeof data === "object" && "error" in data && typeof (data as { error?: unknown }).error === "string") {
    return (data as { error: string }).error;
  }
  if (error && typeof error === "object" && "context" in error) {
    const context = (error as { context?: unknown }).context;
    if (context && typeof (context as Response).clone === "function") {
      const body = await (context as Response).clone().json().catch(() => null);
      if (body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string") {
        return (body as { error: string }).error;
      }
    }
  }
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

// A refused edge call carries the HTTP status on the error's Response. The status says
// who refused; the body only says why.
function invokeStatusCode(error: unknown): number | null {
  const context = (error as { context?: unknown } | null)?.context;
  const status = (context as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
}

// WhatsApp rows are never deleted from the browser: whatsapp-oauth checks that the caller
// connected the number and is a workspace admin, then deletes it. The account's connectors
// are not removed first: ai_agent_tools.social_account_id is a single-column FK with
// ON DELETE CASCADE (supabase/migrations/20260831130000_connector_scope_and_sharing.sql),
// so the account delete cascades its connectors, and a refused delete therefore never
// leaves them orphaned.
async function deleteWhatsAppAccount(accountId: string, connectionMode: string | null): Promise<void> {
  if (connectionMode === "evolution_qr") {
    // Fail closed for Evolution QR teardown so workspace authorization and local deactivation
    // commit before the account row is removed; remote logout failures inside whatsapp-oauth
    // still succeed with warnings.
    const { data: disconnectData, error: revokeError } = await supabase.functions.invoke("whatsapp-oauth", {
      body: { action: "disconnect", social_account_id: accountId },
    });
    if (revokeError || !disconnectData?.success) {
      // The disconnect needs workspace admin; the permanent delete needs admin AND the
      // connector, so this is not the same gate as the delete. A caller below admin is
      // refused here first and the refusal carries no code, so it is mapped to the same
      // answer the delete path gives. A non-connector admin is refused by the delete
      // itself; in the browser the confirm button is out of reach because the setup
      // summary the dialog reads is owner-only.
      if (invokeStatusCode(revokeError) === 403) {
        throw new WhatsAppDeleteError(DELETE_REQUIRES_ADMIN);
      }
      throw new Error(await readInvokeErrorMessage(
        disconnectData,
        revokeError,
        "Failed to disconnect WhatsApp account. Please try again.",
      ));
    }
  }
  // The Profiles page lists live numbers, so the delete must be allowed to match an active row.
  await requestWhatsAppAccountDelete(accountId, { allowActive: true });
}

export function useDisconnectAccountFromProfile() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (accountId: string) => {
      const { data: account, error: lookupError } = await supabase
        .from("social_accounts")
        .select("platform, auth_provider, connection_mode")
        .eq("id", accountId)
        .maybeSingle();
      if (lookupError) throw lookupError;
      if (account?.platform === "whatsapp") {
        await deleteWhatsAppAccount(accountId, account.connection_mode);
        return;
      }
      if (account?.platform === "tiktok") {
        // Withdraw Postora's TikTok authorization first, so reconnecting shows TikTok's permission screen.
        const { error: revokeError } = await supabase.functions.invoke("tiktok-oauth", { body: { action: "disconnect", social_account_id: accountId } });
        // Best effort, like the revoke itself: removing the account must not depend on TikTok being reachable.
        if (revokeError) console.warn("TikTok revoke before account removal failed:", revokeError);
      }
      if (account?.platform === "facebook" || account?.platform === "instagram") {
        // Withdraw the Facebook user grant when this account is its last member, so reconnecting shows Meta's permission screen.
        const { error: revokeError } = await supabase.functions.invoke("facebook-oauth", { body: { action: "disconnect", social_account_id: accountId } });
        // Best effort, like TikTok: removing the account must not depend on Meta being reachable.
        if (revokeError) console.warn("Meta grant withdrawal before account removal failed:", revokeError);
      }
      if (account?.platform === "youtube" && account.auth_provider !== "composio") {
        // Fail closed for native YouTube: if Google revoke fails on the last active channel
        // of a grant, abort so local credentials and UI state do not claim a false disconnect.
        const { data: disconnectData, error: revokeError } = await supabase.functions.invoke("youtube-oauth", {
          body: { action: "disconnect", account_id: accountId },
        });
        if (revokeError || !disconnectData?.success) {
          throw new Error(await readInvokeErrorMessage(
            disconnectData,
            revokeError,
            "Failed to disconnect YouTube account. Please try again.",
          ));
        }
      }

      // The account delete cascades its account-scoped connectors: ai_agent_tools.social_account_id
      // is a single-column FK with ON DELETE CASCADE
      // (supabase/migrations/20260831130000_connector_scope_and_sharing.sql), and the cascade
      // runs inside the same statement, so the composite owner+platform FK never blocks the
      // delete. A separate connector delete first was not atomic: it removed the connectors of
      // an account whose delete could still fail afterwards, and it only ever reached the rows
      // the browser's own RLS lets it see.
      const { error } = await supabase
        .from("social_accounts")
        .delete()
        .eq("id", accountId);

      // A WhatsApp row never reaches this delete: the branch above sends those to
      // whatsapp-oauth, which enforces the rule and takes the claim.
      if (error) throw error;
    },
    // A Direct QR account is disconnected before it is deleted, so a failed delete can
    // leave the row deactivated. Refetching on every outcome keeps the list from showing
    // a row that is no longer there.
    onSettled: async () => {
      await queryClient.refetchQueries({ queryKey: ["social_accounts"] });
      await queryClient.refetchQueries({ queryKey: ["social_accounts_by_profile"] });
      await queryClient.refetchQueries({ queryKey: ["social_profiles"] });
      await queryClient.refetchQueries({ queryKey: ["all_social_accounts"] });
    },
  });
}

export function useDeleteProfile() {
  const { t } = useTranslation("accounts");
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase
        .from("social_profiles")
        .delete()
        .eq("id", id);

      // Deleting a profile cascades onto its accounts, and one of them can be locked by
      // another change. The database refuses that cascade with 55P03. The lock is not a
      // WhatsApp claim of its own, and it does not say which record was locked, so the
      // message names neither.
      if (error) {
        throw whatsappBrowserDeleteError(
          error,
          t(
            "errors.profileDeleteBusy",
            "Deleting this profile is blocked by another change. Try again in a moment.",
          ),
        );
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["social_profiles"] });
      // Deleting a profile changes (or removes) the profile name joined into
      // every social_accounts-derived display cache, so refresh that prefix too.
      queryClient.invalidateQueries({ queryKey: ["social_accounts"] });
    },
  });
}

export function useToggleProfilePublic() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ profileId, isPublic }: { profileId: string; isPublic: boolean }) => {
      // First, check if share_token exists. If not and we're making it public, generate one.
      if (isPublic) {
        const { data: profile } = await supabase
          .from("social_profiles")
          .select("share_token")
          .eq("id", profileId)
          .single();
          
        if (!profile?.share_token) {
          const bytes = new Uint8Array(16);
          crypto.getRandomValues(bytes);
          const shareToken = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
          await supabase
            .from("social_profiles")
            .update({ share_token: shareToken })
            .eq("id", profileId);
        }
      }

      const { data, error } = await supabase
        .from("social_profiles")
        .update({ is_public: isPublic })
        .eq("id", profileId)
        .select()
        .single();

      if (error) throw error;
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["social_profiles"] });
    },
  });
}
