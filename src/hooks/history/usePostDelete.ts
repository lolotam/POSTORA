import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import type { PlatformPost } from "../usePosts";
import type { HistoryAccountsCache } from "./useHistoryAccounts";
import { removeThreads, targetsFor, type HistoryPost, type Progress } from "./historyDeletion";

function recordLabel({ id, caption }: HistoryPost) {
  return { id, caption: caption?.trim().slice(0, 100) };
}

type Confirmation = {
  records: ReturnType<typeof recordLabel>[];
  bulk: boolean;
  remote: boolean;
  row?: string;
  targets: ReturnType<typeof targetsFor>;
};

export function usePostDelete(owner?: string, posts: HistoryPost[] = [], accounts: HistoryAccountsCache = {}) {
  const { toast } = useToast();
  const { t } = useTranslation("history");
  const queryClient = useQueryClient();
  const [selectedPosts, setSelectedPosts] = useState<Set<string>>(new Set());
  const [intent, setIntent] = useState<Confirmation | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const active = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    setIntent(null);
    setSelectedPosts(new Set());
    setBusy(false);
    setProgress(null);
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [owner]);

  // Stable identity keeps React.memo(HistoryTable) and the memoized deps
  // fed from these callbacks from re-rendering on unrelated state changes.
  const togglePostSelection = useCallback((postId: string) => {
    setSelectedPosts((prev) => {
      const newSelection = new Set(prev);
      if (newSelection.has(postId)) newSelection.delete(postId);
      else newSelection.add(postId);
      return newSelection;
    });
  }, []);

  const selectAllPosts = useCallback((postIds: string[]) => setSelectedPosts(prev => new Set([...prev, ...postIds])), []);
  const deselectAllPosts = useCallback(() => setSelectedPosts(new Set()), []);

  const setDeletePost = useCallback((post: HistoryPost) => {
    if (!owner || post.user_id !== owner) return;
    setIntent({ records: [recordLabel(post)], bulk: false, remote: false, targets: targetsFor([post], accounts) });
  }, [accounts, owner]);

  function openBulkDelete() {
    if (!owner || !selectedPosts.size) return;
    const selected = posts.filter(post => selectedPosts.has(post.id) && post.user_id === owner);
    if (selected.length !== selectedPosts.size) {
      toast({ title: t("deletion.changed", "Selection changed. Review the posts and try again."), variant: "destructive" });
      deselectAllPosts();
      return;
    }
    setIntent({ records: selected.map(recordLabel), bulk: true, remote: false, targets: targetsFor(selected, accounts) });
  }

  function openThreadsDelete(post: HistoryPost, row: PlatformPost) {
    if (!owner || post.user_id !== owner) return;
    const targets = targetsFor([post], accounts, row.id);
    if (targets.length) setIntent({ records: [recordLabel(post)], bulk: false, remote: true, row: row.id, targets });
  }

  async function confirm() {
    if (!intent || !owner || active.current) return;
    const { records, bulk, remote, targets, row } = intent;
    const ids = records.map(record => record.id);
    const current = posts.filter(post => post.user_id === owner && ids.includes(post.id));
    if (current.length !== ids.length || (bulk && (selectedPosts.size !== ids.length || ids.some(id => !selectedPosts.has(id)))) ||
        (remote && JSON.stringify(targetsFor(current, accounts, row)) !== JSON.stringify(targets))) {
      toast({ title: t("deletion.changed", "Selection changed. Review the posts and try again."), variant: "destructive" });
      setIntent(null);
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setBusy(true);
    try {
      if (remote) {
        const result = await removeThreads(targets, signal, next => { if (!signal.aborted) setProgress(next); });
        if (!signal.aborted) toast({
          title: t("deletion.summary", "Threads: {{deleted}} deleted, {{failed}} failed, {{unconfirmed}} unconfirmed, {{notStarted}} not started.", result),
          description: t("deletion.kept", "History kept. Check Threads before retrying an unconfirmed deletion."),
        });
        return;
      }
      const { data, error } = await supabase.from("posts").delete().eq("user_id", owner)
        .in("id", ids).neq("status", "processing").select("id");
      if (signal.aborted) return;
      if (error || !data) throw new Error("local_delete_failed");
      toast({ title: t("deletion.localResult", "History: {{removed}} removed, {{skipped}} skipped (processing, missing or denied).",
        { removed: data.length, skipped: ids.length - data.length }) });
      if (bulk) deselectAllPosts();
    } catch {
      if (!signal.aborted) toast({ title: t("deletion.failed", "Deletion could not be confirmed. Refresh before retrying."), variant: "destructive" });
    } finally {
      if (!remote) {
        for (const key of ["posts_with_results", "posts", "post_stats"]) {
          void queryClient.invalidateQueries({ queryKey: [key, owner] });
        }
      }
      if (!signal.aborted) {
        active.current = null;
        setBusy(false);
        setIntent(null);
        setProgress(null);
      }
    }
  }

  return {
    selectedPosts, togglePostSelection, selectAllPosts, deselectAllPosts,
    setDeletePost, openBulkDelete, openThreadsDelete,
    deletion: intent && {
      remote: intent.remote, records: intent.records, targets: intent.targets,
      busy, progress, onConfirm: confirm,
      onClose: () => { if (!active.current) setIntent(null); },
      onThreads: () => setIntent({ ...intent, remote: true }),
    },
  };
}
