import { useMutation, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { supabase } from '@/integrations/supabase/client';
import { CHAT_LIST_POLICY_QUERY_KEY } from '@/features/ai-providers/infrastructure/chatListGateway';

/**
 * The refusal the function answers with, read out of the response envelope.
 *
 * A sync that has no connected account is refused with a 409 and a body of
 * `{ error: "HIGGSFIELD_NOT_CONNECTED" }`. supabase-js hands an HTTP
 * failure back as a generic FunctionsHttpError, so the code is read out of
 * the response envelope instead of the error message.
 */
async function refusalCode(error: unknown): Promise<string | null> {
  const context = (error as { context?: unknown } | null)?.context;
  if (context instanceof Response) {
    const envelope = await context.clone().json().catch(() => null);
    const code = (envelope as { error?: unknown } | null)?.error;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  return null;
}

/**
 * The Higgsfield catalogue does not come from a provider endpoint.
 *
 * It comes from the platform's OAuth connection, so the sync is the
 * higgsfield-oauth function's own action (admin only) and not the ai-config
 * model sync. Without a connected account the action refuses with
 * HIGGSFIELD_NOT_CONNECTED, which the card shows as the reason.
 *
 * The sync runs as a mutation, so the model list it changes is read again
 * afterwards instead of staying stale on the screen.
 */
export function HiggsfieldSyncModelsButton({ compact = false }: { compact?: boolean }) {
  const queryClient = useQueryClient();
  const sync = useMutation({
    mutationFn: async (): Promise<number> => {
      const { data, error } = await supabase.functions.invoke('higgsfield-oauth', {
        body: { action: 'sync_models', scope_kind: 'platform' },
      });
      if (error) {
        const code = await refusalCode(error);
        throw new Error(code ?? error.message ?? 'Higgsfield model sync failed');
      }
      if (data?.error) throw new Error(data.error);
      return typeof data?.activated === 'number' ? data.activated : 0;
    },
    onSuccess: (activated) => {
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: ['ai-config'] }),
        queryClient.invalidateQueries({ queryKey: CHAT_LIST_POLICY_QUERY_KEY }),
      ]);
      toast.success(`Synced: ${activated} model(s) available.`);
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : 'Higgsfield model sync failed');
    },
  });
  const pending = sync.isPending;
  const run = () => sync.mutate();
  if (compact) {
    return (
      <Button size="sm" variant="outline" disabled={pending} className="h-5 px-1.5 text-[10px] gap-0.5"
        onClick={(e) => { e.stopPropagation(); run(); }}>
        {pending ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
        Sync
      </Button>
    );
  }
  return (
    <Button size="sm" variant="outline" onClick={run} disabled={pending} className="gap-1">
      {pending ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
      Sync models
    </Button>
  );
}
