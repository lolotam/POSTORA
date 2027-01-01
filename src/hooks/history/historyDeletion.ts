import { supabase } from "@/integrations/supabase/client";
import type { PlatformPost, Post } from "../usePosts";
import type { HistoryAccountsCache } from "./useHistoryAccounts";

export type HistoryPost = Pick<Post, "id" | "user_id" | "caption"> & { platformResults: PlatformPost[] };
type Target = { post_id: string; platform_post_row_id: string; thread_id: string; social_account_id: string };
export type Progress = { deleted: number; failed: number; unconfirmed: number; waiting: number };

export function targetsFor(posts: HistoryPost[], accounts: HistoryAccountsCache, onlyRow?: string) {
  const unique = new Map<string, Target>();
  for (const post of posts) {
    for (const row of post.platformResults) {
      if (onlyRow && row.id !== onlyRow) continue;
      if (row.platform !== "threads" || row.status !== "success" || !row.platform_post_id ||
          !row.social_account_id || accounts[row.social_account_id]?.threadsDeleteBlocked) continue;
      if (!unique.has(row.platform_post_id)) unique.set(row.platform_post_id, {
        post_id: post.id, platform_post_row_id: row.id,
        thread_id: row.platform_post_id, social_account_id: row.social_account_id,
      });
    }
  }
  return [...unique.values()];
}

function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

async function removeTarget(target: Target, signal: AbortSignal, waiting: (seconds: number) => void) {
  for (const delay of [0, 2, 4]) {
    if (signal.aborted) break;
    if (delay) {
      waiting(delay);
      await wait(delay * 1000, signal);
      if (signal.aborted) break;
      waiting(0);
    }
    const request = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    try {
      const { data, error } = await supabase.functions.invoke("threads-delete-post", {
        body: { history_target: target }, signal: request,
      });
      if (error || request.aborted) return "unconfirmed";
      if (data?.ok === true && data.deleted === true && data.thread_id === target.thread_id) return "deleted";
      if (data?.ok !== false || data.reason === "unconfirmed" || !data.reason) return "unconfirmed";
      if (data.reason !== "rate_limited") return "failed";
    } catch {
      return "unconfirmed";
    }
  }
  return signal.aborted ? "unconfirmed" : "failed";
}

export async function removeThreads(targets: Target[], scope: AbortSignal, report: (progress: Progress) => void) {
  const signal = AbortSignal.any([scope, AbortSignal.timeout(120_000)]);
  const result: Progress = { deleted: 0, failed: 0, unconfirmed: 0, waiting: 0 };
  for (const target of targets) {
    if (signal.aborted) break;
    const outcome = await removeTarget(target, signal, waiting => report({ ...result, waiting }));
    result[outcome]++;
    report({ ...result });
  }
  const notStarted = targets.length - result.deleted - result.failed - result.unconfirmed;
  return { ...result, notStarted };
}
