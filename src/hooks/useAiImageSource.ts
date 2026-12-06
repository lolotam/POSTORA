/**
 * Which account may pay for an image: the Postora plan or the user's own
 * Higgsfield account.
 *
 * The saved row is a UI preference only. The server trusts `body.source` and
 * never reads the row, so a caller that sends no source keeps the legacy
 * routing whatever is saved.
 */
export type AiImageSourceChoice = "platform" | "byo";

export interface AiImageSourceSaved {
  /** `null` = no row = the automatic routing of today. */
  imageSource: AiImageSourceChoice | null;
  /** The own-account model the user picked last. */
  byoModelId: string | null;
}

export interface AiImageSourceState {
  /** The user's own Higgsfield account is connected. */
  connected: boolean;
  /** The account email, when the account is connected. */
  account: string | null;
  /** The saved choice. */
  saved: AiImageSourceSaved;
  /** Save the choice. `imageSource: null` removes the row. */
  save: (next: { imageSource: AiImageSourceChoice | null; byoModelId?: string | null }) => Promise<boolean>;
  /** The saved row could not be read, so the generator must not guess. */
  loadError: boolean;
  /**
   * The saved source is not resolved yet.
   *
   * Until it is, "no row" and "a row that says byo" look the same, so a
   * request could go out without a source and spend the plan entitlement
   * instead of the user's own account.
   */
  isLoading: boolean;
  /** Read the connection and the saved row again. */
  reload: () => Promise<void>;
}

import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";

const EMPTY: AiImageSourceSaved = { imageSource: null, byoModelId: null };

function readChoice(value: unknown): AiImageSourceChoice | null {
  return value === "platform" || value === "byo" ? value : null;
}

export function useAiImageSource(): AiImageSourceState {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const [connected, setConnected] = useState(false);
  const [account, setAccount] = useState<string | null>(null);
  const [saved, setSaved] = useState<AiImageSourceSaved>(EMPTY);
  const [loadError, setLoadError] = useState(false);
  const [isLoading, setIsLoading] = useState(true);

  const reload = useCallback(async () => {
    setIsLoading(true);
    try {
      // The connection and the saved row are read together: the row says which
      // source the user wants and the connection says whether it can be used.
      const [status, row] = await Promise.all([readConnection(), readSavedRow()]);
      setConnected(status.connected);
      setAccount(status.account);
      if (row.error) {
        // Without the row the generator cannot know what to send, so it stops
        // instead of guessing a source.
        setLoadError(true);
        return;
      }
      setLoadError(false);
      setSaved({ imageSource: readChoice(row.value?.image_source), byoModelId: row.value?.byo_model_id ?? null });
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const save = useCallback(
    async (next: { imageSource: AiImageSourceChoice | null; byoModelId?: string | null }) => {
      if (!userId) return false;
      if (next.imageSource === null) {
        const { error } = await supabase
          .from("ai_image_user_settings")
          .delete()
          .eq("user_id", userId);
        if (error) return false;
        setSaved((current) => ({ ...current, imageSource: null }));
        return true;
      }
      const byoModelId = next.byoModelId === undefined ? saved.byoModelId : next.byoModelId;
      const { error } = await supabase.from("ai_image_user_settings").upsert(
        { user_id: userId, image_source: next.imageSource, byo_model_id: byoModelId },
        { onConflict: "user_id" },
      );
      if (error) return false;
      setSaved({ imageSource: next.imageSource, byoModelId: byoModelId ?? null });
      return true;
    },
    [saved.byoModelId, userId],
  );

  return { connected, account, saved, save, loadError, isLoading, reload };
}

async function readConnection(): Promise<{ connected: boolean; account: string | null }> {
  try {
    const { data, error } = await supabase.functions.invoke("higgsfield-oauth", {
      body: { action: "status", scope_kind: "user" },
    });
    if (error || !data || data.error) return { connected: false, account: null };
    const user = (data.user ?? {}) as { connected?: boolean; account_email?: string | null };
    return {
      connected: Boolean(data.connected ?? user.connected),
      account: user.account_email ?? null,
    };
  } catch {
    // A failed check is not a disconnect: the selector stays hidden and the
    // request keeps the legacy routing.
    return { connected: false, account: null };
  }
}

async function readSavedRow(): Promise<{ value: { image_source?: string; byo_model_id?: string | null } | null; error: unknown }> {
  try {
    const { data, error } = await supabase
      .from("ai_image_user_settings")
      .select("image_source, byo_model_id")
      .maybeSingle();
    return { value: data ?? null, error };
  } catch (error) {
    return { value: null, error };
  }
}

export default useAiImageSource;
