/**
 * What the server says about this user's AI image access.
 *
 * One RPC (get_my_ai_image_access) is the single source of truth: it is the
 * same SQL the admission transaction uses, so the screen and the server can
 * never disagree about the plan, the Free trial or the hourly/daily window.
 *
 * A failed read locks nothing. The server is the authority; the UI only
 * mirrors what it was told.
 */
import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";

export type AiImageAccessMode = "admin" | "paid" | "trial";

export interface AiImageTrialState {
  limit: number;
  used: number;
  remaining: number;
}

export interface AiImageWindowState {
  limitHour: number | null;
  limitDay: number | null;
  usedHour: number | null;
  usedDay: number | null;
  /** "hourly" or "daily" when the window is closed, else null. */
  blockReason: string | null;
  retryAfterSeconds: number | null;
}

export interface AiImageAccessData {
  mode: AiImageAccessMode | null;
  planSlug: string | null;
  trial: AiImageTrialState | null;
  window: AiImageWindowState | null;
  /** The Free lifetime trial is spent: the generator stays visible but locked. */
  isTrialLocked: boolean;
  /** When the closed window opens again, or null when it is open. */
  retryAt: Date | null;
}

export interface AiImageAccess extends AiImageAccessData {
  isLoading: boolean;
  refresh: () => Promise<void>;
}

const EMPTY_DATA: AiImageAccessData = {
  mode: null,
  planSlug: null,
  trial: null,
  window: null,
  isTrialLocked: false,
  retryAt: null,
};

interface AccessRow {
  mode: string;
  plan_slug: string;
  trial_limit: number | null;
  trial_used: number | null;
  trial_remaining: number | null;
  limit_hour: number | null;
  limit_day: number | null;
  used_hour: number | null;
  used_day: number | null;
  block_reason: string | null;
  retry_after_seconds: number | null;
}

const asMode = (value: string): AiImageAccessMode | null =>
  value === "admin" || value === "paid" || value === "trial" ? value : null;

// The window opens again on its own, but the screen only learns that from a
// fresh read. The margin covers the clock difference between the browser and
// the server, so the read happens just after the window reopened.
const RETRY_MARGIN_MS = 1_000;

export function useAiImageAccess(): AiImageAccess {
  const [data, setData] = useState<AiImageAccessData>(EMPTY_DATA);
  const [isLoading, setIsLoading] = useState(true);

  const refresh = useCallback(async () => {
    const { data: rows, error } = await supabase.rpc("get_my_ai_image_access");
    if (error) {
      // A failed read locks nothing: the server decides, not the screen.
      setIsLoading(false);
      return;
    }

    const row = (rows as AccessRow[] | null)?.[0];
    if (!row) {
      setIsLoading(false);
      return;
    }

    const mode = asMode(row.mode);
    const trial =
      row.trial_limit !== null && row.trial_used !== null && row.trial_remaining !== null
        ? { limit: row.trial_limit, used: row.trial_used, remaining: row.trial_remaining }
        : null;

    const windowState: AiImageWindowState = {
      limitHour: row.limit_hour,
      limitDay: row.limit_day,
      usedHour: row.used_hour,
      usedDay: row.used_day,
      blockReason: row.block_reason,
      retryAfterSeconds: row.retry_after_seconds,
    };

    setData({
      mode,
      planSlug: row.plan_slug ?? null,
      trial,
      window: windowState,
      isTrialLocked: mode === "trial" && trial !== null && trial.remaining <= 0,
      retryAt:
        windowState.blockReason !== null && windowState.retryAfterSeconds !== null
          ? new Date(Date.now() + windowState.retryAfterSeconds * 1000)
          : null,
    });
    setIsLoading(false);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // A closed window blocks the generator until it opens again. The hook is
  // mounted for as long as the page is, and the dialog does not remount it,
  // so without this timer the button stayed disabled until the user reloaded
  // the page. The read that follows re-arms the timer when the window is
  // still closed.
  useEffect(() => {
    if (!data.retryAt) return;
    const delay = Math.max(0, data.retryAt.getTime() - Date.now()) + RETRY_MARGIN_MS;
    const timer = setTimeout(() => {
      void refresh();
    }, delay);
    return () => clearTimeout(timer);
  }, [data.retryAt, refresh]);

  return { ...data, isLoading, refresh };
}
