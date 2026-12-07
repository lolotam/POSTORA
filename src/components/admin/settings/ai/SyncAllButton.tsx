import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Loader2, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SYNCABLE_PROVIDER_CODES, useSyncAllModels, type SyncAllResult, type SyncAllTarget } from '@/hooks/ai-config/useSyncModels';
import { useAiProviderAuthCapabilities } from '@/hooks/ai-config/useAiProviderAuth';
import { useAIConfiguration } from '@/hooks/useAIConfiguration';

/**
 * Syncs every catalogue the admin can reach: the API-key catalogues, the
 * connected subscriptions and Higgsfield.
 *
 * The per-provider sync actions are admin-gated on the server, so this button
 * cannot reach further than the admin already can. It runs the targets one
 * after another and shows what each one answered.
 */
export function SyncAllButton() {
  const { t } = useTranslation(['adminai']);
  const syncAll = useSyncAllModels();
  const { data: capabilities } = useAiProviderAuthCapabilities();
  const { data: aiConfig } = useAIConfiguration();
  const [results, setResults] = useState<SyncAllResult[] | null>(null);

  const targets: SyncAllTarget[] = [
    ...SYNCABLE_PROVIDER_CODES.map(code => ({ code, kind: 'api_key' as const })),
    ...(capabilities?.providers ?? [])
      .filter(provider => provider.status === 'connected')
      .map(provider => ({ code: provider.provider_code, kind: 'oauth' as const, oauthProvider: provider.oauth_provider })),
    ...((aiConfig?.providers ?? []).some(provider => provider.provider_code === 'higgsfield')
      ? [{ code: 'higgsfield', kind: 'higgsfield' as const }]
      : []),
  ];

  const run = () => syncAll.mutate(targets, {
    onSuccess: (done) => {
      setResults(done);
      const failed = done.filter(result => result.status === 'error');
      if (failed.length) {
        toast.error(t('adminai:syncAllFailed', 'Synced {{ok}} of {{total}}. Failed: {{failed}}', {
          ok: done.length - failed.length,
          total: done.length,
          failed: failed.map(result => result.code).join(', '),
        }));
        return;
      }
      toast.success(t('adminai:syncAllDone', 'Synced {{total}} providers.', { total: done.length }));
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <div className="space-y-2">
      <Button size="sm" variant="outline" className="gap-1" disabled={syncAll.isPending || targets.length === 0} onClick={run}>
        {syncAll.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
        {t('adminai:syncAll', 'Sync all models')}
      </Button>
      {results && (
        <ul className="space-y-0.5 text-[10px] text-muted-foreground" aria-label={t('adminai:syncAllResults', 'Sync all results')}>
          {results.map(result => (
            <li key={`${result.kind}:${result.code}`} data-status={result.status}>
              <span aria-hidden="true">{result.status === 'ok' ? '🟢' : '🔴'}</span>
              {' '}{result.code}{result.message ? ` — ${result.message}` : ''}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
