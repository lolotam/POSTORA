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

  // A provider the admin switched off is not a target: there is nothing to
  // sync behind the admin's back.
  const inactiveCodes = new Set(
    (aiConfig?.providers ?? []).filter(provider => !provider.is_active).map(provider => provider.provider_code),
  );
  const apiKeyTargets: SyncAllTarget[] = SYNCABLE_PROVIDER_CODES
    .filter(code => !inactiveCodes.has(code))
    .map(code => ({ code, kind: 'api_key' as const }));

  // A subscription is a target only while the flag is on, the provider is
  // switched on and the login is connected. The others are skipped by the
  // hook, and it says why next to the row.
  const oauthTargets: SyncAllTarget[] = capabilities?.enabled
    ? (capabilities.providers ?? [])
        .filter(provider => provider.active && provider.status === 'connected')
        .map(provider => ({ code: provider.provider_code, kind: 'oauth' as const, oauthProvider: provider.oauth_provider }))
    : [];

  // A Higgsfield the admin switched off is listed so the row says why it was
  // left alone, but it is never synced: nothing is fetched behind the admin's
  // back. Whether the platform connection is live is read when the sync runs,
  // so a disconnected Higgsfield is reported as skipped instead of failing.
  const higgsfieldProvider = (aiConfig?.providers ?? [])
    .find(provider => provider.provider_code === 'higgsfield');
  const higgsfieldTargets: SyncAllTarget[] = higgsfieldProvider
    ? [{
        code: 'higgsfield',
        kind: 'higgsfield' as const,
        ...(higgsfieldProvider.is_active ? {} : { skip: 'inactive' as const }),
      }]
    : [];

  const targets: SyncAllTarget[] = [
    ...apiKeyTargets,
    ...oauthTargets,
    ...higgsfieldTargets,
  ];

  const run = () => syncAll.mutate(targets, {
    onSuccess: (done) => {
      setResults(done);
      const failed = done.filter(result => result.status === 'error');
      const synced = done.filter(result => result.status === 'ok').length;
      if (failed.length) {
        toast.error(t('adminai:syncAllFailed', 'Synced {{ok}} of {{total}}. Failed: {{failed}}', {
          ok: synced,
          total: done.length,
          failed: failed.map(result => result.code).join(', '),
        }));
        return;
      }
      toast.success(t('adminai:syncAllDone', 'Synced {{total}} providers.', { total: synced }));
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
              <span aria-hidden="true">{result.status === 'ok' ? '🟢' : result.status === 'skipped' ? '⚪' : '🔴'}</span>
              {' '}{result.label}{result.message ? ` — ${result.message}` : ''}{result.warning ? ` — ${result.warning}` : ''}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
