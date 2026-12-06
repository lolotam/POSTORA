import { useState } from 'react';
import { RefreshCw, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { supabase } from '@/integrations/supabase/client';

/**
 * The Higgsfield catalogue does not come from a provider endpoint.
 *
 * It comes from the platform's OAuth connection, so the sync is the
 * higgsfield-oauth function's own action (admin only) and not the ai-config
 * model sync. Without a connected account the action refuses with
 * HIGGSFIELD_NOT_CONNECTED, which the card shows as the reason.
 */
export function HiggsfieldSyncModelsButton({ compact = false }: { compact?: boolean }) {
  const [pending, setPending] = useState(false);
  const run = async () => {
    setPending(true);
    try {
      const { data, error } = await supabase.functions.invoke('higgsfield-oauth', {
        body: { action: 'sync_models', scope_kind: 'platform' },
      });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      toast.success(`Synced: ${data?.activated ?? 0} model(s) available.`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Higgsfield model sync failed');
    } finally {
      setPending(false);
    }
  };
  if (compact) {
    return (
      <Button size="sm" variant="outline" disabled={pending} className="h-5 px-1.5 text-[10px] gap-0.5"
        onClick={(e) => { e.stopPropagation(); void run(); }}>
        {pending ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
        Sync
      </Button>
    );
  }
  return (
    <Button size="sm" variant="outline" onClick={() => void run()} disabled={pending} className="gap-1">
      {pending ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
      Sync models
    </Button>
  );
}
