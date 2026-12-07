import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import {
  Card, CardContent, CardDescription, CardHeader, CardTitle,
} from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription,
} from '@/components/ui/dialog';
import {
  Activity, CheckCircle2, XCircle, Layers, Loader2, Eye, EyeOff, KeyRound,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  useAIConfiguration, useToggleProvider, useToggleModel, useTestConnection,
  useSetServiceKey, useTestService, useCheckServiceKey,
} from '@/hooks/useAIConfiguration';
import type { AIProvider, SystemSettingRow, TestConnectionResult } from '@/hooks/useAIConfiguration';
import { SyncModelsButton } from './SyncModelsButton';
import { HiggsfieldSyncModelsButton } from './HiggsfieldSyncModelsButton';
import { SyncAllButton } from './SyncAllButton';
import { ProviderHealthButton } from './ProviderHealthButton';
import { SubscriptionLoginSection } from './SubscriptionLoginSection';
import { SubscriptionLoginsStrip } from './SubscriptionLoginsStrip';
import { SYNCABLE_PROVIDER_CODES } from '@/hooks/ai-config/useSyncModels';
import { AI_PROVIDER_AUTH_QUERY_KEY, useAiProviderAuthCapabilities } from '@/hooks/ai-config/useAiProviderAuth';

function isOAuthProvider(provider: AIProvider | null) {
  return !!provider && (provider.auth_type === 'oauth' || provider.provider_code === 'higgsfield' || provider.api_type === 'higgsfield');
}

// The providers that have a subscription login. The API key section above
// stays exactly as it was for them; the subscription is a second way in, not a
// replacement. OpenRouter signs in through its own OAuth flow, pi-ai has only
// the API-key provider for it.
const SUBSCRIPTION_PROVIDER_CODES = ['claude', 'openai', 'openrouter', 'moonshot', 'minimax', 'zai'] as const;
type SubscriptionProviderCode = (typeof SUBSCRIPTION_PROVIDER_CODES)[number];

function subscriptionProviderCode(provider: AIProvider | null): SubscriptionProviderCode | null {
  if (!provider) return null;
  return (SUBSCRIPTION_PROVIDER_CODES as readonly string[]).includes(provider.provider_code)
    ? (provider.provider_code as SubscriptionProviderCode)
    : null;
}

/**
 * How a provider is reached: with an API key, through the admin's own
 * subscription, or not at all. A provider connected by subscription needs no
 * API key, so a missing key is not a broken setup for it.
 */
function providerAuthState(hasKey: boolean, viaSubscription: boolean): 'api_key' | 'auth' | 'none' {
  if (hasKey) return 'api_key';
  return viaSubscription ? 'auth' : 'none';
}

/**
 * When the API-key catalogue of one provider was last synced.
 *
 * The stamp key carries the credential kind, so an API-key sync writes
 * `model_catalog_synced_at_<code>_api_key`. The rows that were written before the
 * suffix existed live under the unsuffixed key, so that key is still read.
 */
function lastCatalogSyncedAt(settings: SystemSettingRow[], providerCode: string): string | null {
  const stamp = (key: string) => {
    const stored = settings.find(s => s.key === key)?.value;
    return stored && typeof stored === 'object' && typeof stored.at === 'string' ? stored.at : null;
  };
  const current = stamp(`model_catalog_synced_at_${providerCode}_api_key`);
  if (current) return current;
  return stamp(`model_catalog_synced_at_${providerCode}`);
}

/**
 * Providers, their API keys, and the two non-model scraping services.
 *
 * These live in one panel rather than one per provider because they share state that
 * cannot be split: the dialog holds whichever provider was clicked, and the key-status
 * badge on every tile comes from a single `useCheckServiceKey` call over all codes.
 */
export function AiProvidersCard() {
  const { t } = useTranslation(['adminai']);
  const queryClient = useQueryClient();
  const { data: aiConfig, isLoading, isError, refetch } = useAIConfiguration();
  const toggleProvider = useToggleProvider();
  const toggleModel = useToggleModel();
  const testConnection = useTestConnection();
  const setServiceKey = useSetServiceKey();
  const testService = useTestService();

  // The subscription logins the admin already connected. A provider reached
  // through one of them is an Auth provider, so the card says so instead of
  // reporting a missing API key as a broken setup.
  const { data: oauthCapabilities } = useAiProviderAuthCapabilities();
  const subscriptionProviders = new Set<string>(
    (oauthCapabilities?.providers ?? [])
      .filter(p => p.status === 'connected' || p.status === 'reauth_required')
      .map(p => p.provider_code),
  );

  const allProviderCodes = [...new Set([
    'firecrawl', 'apify',
    ...(aiConfig?.providers?.map(p => p.provider_code) || []),
  ])];
  const { data: serviceKeyStatus } = useCheckServiceKey(allProviderCodes);
  // Providers whose only credential is the subscription, so the tile's API key
  // test has nothing to use. The capability's own `has_api_key` decides; `null`
  // (unreadable) is not proof of subscription-only. The separate key-status read
  // stands in only for an older edge function that does not send the field.
  const subscriptionOnlyProviders = new Set<string>(
    (oauthCapabilities?.providers ?? [])
      .filter(p => p.status === 'connected' || p.status === 'reauth_required')
      .filter(p => p.has_api_key === false
        || (p.has_api_key === undefined && serviceKeyStatus?.[p.provider_code] === false))
      .map(p => p.provider_code),
  );

  const [selectedProvider, setSelectedProvider] = useState<AIProvider | null>(null);
  const selectedAuthState = selectedProvider
    ? providerAuthState(
      serviceKeyStatus?.[selectedProvider.provider_code] ?? false,
      subscriptionProviders.has(selectedProvider.provider_code),
    )
    : 'none';
  const [testResults, setTestResults] = useState<Record<string, TestConnectionResult>>({});
  const [serviceTestResults, setServiceTestResults] = useState<Record<string, { success: boolean; latency?: number; error?: string } | null>>({});

  const [providerApiKey, setProviderApiKey] = useState('');
  const [showProviderKey, setShowProviderKey] = useState(false);
  const [savingProviderKey, setSavingProviderKey] = useState(false);

  const handleToggleProvider = async (providerId: string, isActive: boolean) => {
    try {
      await toggleProvider.mutateAsync({ provider_id: providerId, is_active: !isActive });
      toast.success('Provider updated');
    } catch {
      toast.error('Failed to update provider');
    }
  };

  const handleToggleModel = async (modelId: string, isActive: boolean) => {
    try {
      await toggleModel.mutateAsync({ model_id: modelId, is_active: !isActive });
      toast.success('Model updated');
    } catch {
      toast.error('Failed to update model');
    }
  };

  const handleTestConnection = async (providerId: string) => {
    try {
      setTestResults(prev => ({ ...prev, [providerId]: { success: false } }));
      const result = await testConnection.mutateAsync({ provider_id: providerId });
      setTestResults(prev => ({ ...prev, [providerId]: result }));
      if (result.success) toast.success(`Connection successful (${result.latency}ms)`);
      else toast.error(`Connection failed: ${result.error}`);
    } catch {
      toast.error('Connection test failed');
    }
  };

  const handleSaveProviderKey = async (providerCode: string) => {
    if (!providerApiKey.trim()) return;
    setSavingProviderKey(true);
    try {
      const r = await setServiceKey.mutateAsync({ provider_code: providerCode, api_key: providerApiKey.trim() });
      if (r.success) {
        if (r.warning) toast.warning(`API key saved. ${r.warning}`);
        else toast.success(`API key saved & validated (${r.latency}ms)`);
        setProviderApiKey('');
        setShowProviderKey(false);
        // Optimistically update badge to "Configured" immediately
        queryClient.setQueryData(
          ['service-keys', ...allProviderCodes],
          (old: Record<string, boolean> | undefined) => ({ ...old, [providerCode]: true })
        );
        queryClient.refetchQueries({ queryKey: ['service-keys'] });
        // The model selector reads each provider's key status from the
        // subscription capabilities, so they are read again too.
        queryClient.invalidateQueries({ queryKey: AI_PROVIDER_AUTH_QUERY_KEY });
      } else {
        toast.error(r.error || 'Invalid API key');
      }
    } catch {
      toast.error('Failed to save API key');
    } finally {
      setSavingProviderKey(false);
    }
  };

  if (isError) {
    return <Card><CardContent className="pt-6" role="alert">
      <p>{t('configurationReadFailed', 'AI configuration could not be read. Try again.')}</p>
      <Button variant="outline" onClick={() => void refetch()}>{t('retryConfiguration', 'Retry')}</Button>
    </CardContent></Card>;
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  // Standalone services have dedicated cards below; their health FK identities
  // must not create a second tile in the model-provider grid.
  const providers = (aiConfig?.providers || []).filter(p => p.provider_code !== 'firecrawl' && p.provider_code !== 'apify');
  const models = aiConfig?.models || [];
  const oauthModels = aiConfig?.oauthModels || [];

  if (providers.length === 0) {
    return (
      <Card>
        <CardContent className="pt-6">
          <div className="text-center py-8">
            <p className="text-muted-foreground mb-4">AI configuration not set up. Apply the database migration.</p>
          </div>
        </CardContent>
      </Card>
    );
  }

  const modelsByProvider: Record<string, typeof models> = {};
  models.forEach(model => {
    if (!modelsByProvider[model.provider_id]) modelsByProvider[model.provider_id] = [];
    modelsByProvider[model.provider_id].push(model);
  });

  // The subscription catalogue: the same model_id exists once per credential kind,
  // so the OAuth rows live in their own list.
  const oauthModelsByProvider: Record<string, typeof oauthModels> = {};
  oauthModels.forEach(model => {
    if (!oauthModelsByProvider[model.provider_id]) oauthModelsByProvider[model.provider_id] = [];
    oauthModelsByProvider[model.provider_id].push(model);
  });

  const defaultModel = aiConfig?.defaultModel;
  const selectedProviderModels = selectedProvider
    ? [
        ...(modelsByProvider[selectedProvider.id] || []),
        ...(oauthModelsByProvider[selectedProvider.id] || []),
      ]
    : [];
  const subscriptionProvider = subscriptionProviderCode(selectedProvider);
  const openProviderByCode = (code: string) => {
    const provider = providers.find((p) => p.provider_code === code);
    if (!provider) return;
    setSelectedProvider(provider); setProviderApiKey(''); setShowProviderKey(false);
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="space-y-0">
          <div className="flex items-start justify-between gap-2">
            <div>
              <CardTitle>AI Providers</CardTitle>
              <CardDescription>Manage AI providers and their connection status</CardDescription>
            </div>
            <SyncAllButton />
          </div>
        </CardHeader>
        <CardContent className="space-y-6">
          {/* The one button: it tests every provider and syncs the ones that answer.
              It renders its own result table, so it sits in the body, not the header. */}
          <ProviderHealthButton />
          <SubscriptionLoginsStrip onOpen={openProviderByCode} />
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-2">
            {providers.map(provider => {
              const providerModels = [
                ...(modelsByProvider[provider.id] || []),
                ...(oauthModelsByProvider[provider.id] || []),
              ];
              const activeModels = providerModels.filter(m => m.is_active).length;
              const testResult = testResults[provider.id];
              const subscriptionOnly = subscriptionOnlyProviders.has(provider.provider_code);
              const authState = providerAuthState(
                serviceKeyStatus?.[provider.provider_code] ?? false,
                subscriptionProviders.has(provider.provider_code),
              );

              return (
                <Card key={provider.id}
                  className={`cursor-pointer transition-all hover:shadow-md ${provider.is_active ? 'border-primary/30' : 'border-muted opacity-60'}`}
                  onClick={() => { setSelectedProvider(provider); setProviderApiKey(''); setShowProviderKey(false); }}>
                  <CardContent className="p-2.5 space-y-1.5">
                    <div className="flex items-center justify-between gap-1">
                      <h3 className="font-semibold text-xs truncate">{provider.name}</h3>
                      <div className="flex items-center gap-1 shrink-0">
                        {authState === 'api_key' ? <CheckCircle2 className="w-3 h-3 text-primary" />
                          : authState === 'auth'
                            ? <Badge variant="outline" className="text-[9px] px-1 py-0 text-primary border-primary/30">auth</Badge>
                            : <XCircle className="w-3 h-3 text-destructive" />}
                        <Badge variant={provider.is_active ? 'default' : 'secondary'} className="text-[9px] px-1 py-0">
                          {provider.provider_code}
                        </Badge>
                      </div>
                    </div>
                    <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
                      <Layers className="w-2.5 h-2.5" />
                      <span>{provider.api_type}</span>
                      <span>•</span>
                      <span>{activeModels}/{providerModels.length}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <Button size="sm" variant="outline"
                        // A provider that only has a subscription has no API key
                        // for this test to use; the click opens the dialog, where
                        // the subscription has its own test.
                        onClick={(e) => {
                          if (subscriptionOnly) return;
                          e.stopPropagation();
                          handleTestConnection(provider.id);
                        }}
                        title={subscriptionOnly ? 'Test the subscription in the provider dialog' : undefined}
                        disabled={testConnection.isPending}
                        className="h-5 px-1.5 text-[10px] gap-0.5">
                        {testConnection.isPending && !testResult?.success && !testResult?.error ? (
                          <Activity className="w-3 h-3 animate-pulse" />
                        ) : testResult?.success ? (
                          <CheckCircle2 className="w-3 h-3 text-primary" />
                        ) : testResult?.error ? (
                          <XCircle className="w-3 h-3 text-destructive" />
                        ) : (
                          <Activity className="w-3 h-3" />
                        )}
                        Test
                      </Button>
                      {(SYNCABLE_PROVIDER_CODES as readonly string[]).includes(provider.provider_code) && (
                        <SyncModelsButton providerCode={provider.provider_code} compact />
                      )}
                      {/* Higgsfield's catalogue comes from its OAuth connection, so its
                          sync is the higgsfield-oauth action, not the model sync. */}
                      {provider.provider_code === 'higgsfield' && (
                        <HiggsfieldSyncModelsButton compact />
                      )}
                      <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                        <Switch id={`p-${provider.id}`} checked={provider.is_active}
                          onCheckedChange={() => handleToggleProvider(provider.id, provider.is_active)} className="scale-75" />
                      </div>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        </CardContent>
      </Card>

      {/* Provider Models Dialog */}
      <Dialog open={!!selectedProvider} onOpenChange={(open) => { if (!open) { setSelectedProvider(null); setProviderApiKey(''); setShowProviderKey(false); } }}>
        <DialogContent className="max-w-lg max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {selectedProvider?.name}
              <Badge variant="outline" className="text-xs">{selectedProvider?.provider_code}</Badge>
              {selectedProvider && (selectedAuthState === 'api_key'
                ? <CheckCircle2 className="w-4 h-4 text-primary" />
                : selectedAuthState === 'auth'
                  ? <Badge variant="outline" className="text-[10px] text-primary border-primary/30">subscription</Badge>
                  : <XCircle className="w-4 h-4 text-destructive" />
              )}
            </DialogTitle>
            <DialogDescription>{selectedProvider?.api_type} • {selectedProvider?.api_endpoint}</DialogDescription>
          </DialogHeader>

          {/* API Key Section — OAuth providers (Higgsfield) connect via the Hub card, not a pasted key. */}
          {selectedProvider && isOAuthProvider(selectedProvider) && (
            <div className="space-y-2 p-3 rounded-lg border border-border bg-muted/30">
              <p className="text-xs text-muted-foreground">
                Higgsfield uses OAuth, not an API key. Connect it from the Higgsfield Hub card on this
                page, then use Test and Sync models.
              </p>
            </div>
          )}
          {selectedProvider && !isOAuthProvider(selectedProvider) && (
            <div className="space-y-2 p-3 rounded-lg border border-border bg-muted/30">
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <KeyRound className="w-3.5 h-3.5" />
                <span>API Key ({selectedProvider.api_key_env_var})</span>
                {selectedAuthState === 'api_key'
                  ? <Badge variant="outline" className="text-[10px] text-primary border-primary/30">Configured</Badge>
                  : selectedAuthState === 'auth'
                    ? <Badge variant="outline" className="text-[10px] text-primary border-primary/30">Optional — subscription</Badge>
                    : <Badge variant="outline" className="text-[10px] text-destructive border-destructive/30">Missing</Badge>
                }
              </div>
              <div className="flex gap-2">
                <Input
                  type={showProviderKey ? 'text' : 'password'}
                  autoComplete="new-password"
                  placeholder="Enter API key..."
                  value={providerApiKey}
                  onChange={(e) => setProviderApiKey(e.target.value)}
                  className="h-7 text-xs flex-1"
                />
                <Button size="sm" variant="ghost" className="h-7 px-2 text-[10px]" onClick={() => setShowProviderKey(!showProviderKey)}>
                  {showProviderKey ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                </Button>
              </div>
              <Button size="sm" className="w-full h-7 text-xs" disabled={!providerApiKey.trim() || savingProviderKey}
                onClick={() => handleSaveProviderKey(selectedProvider.provider_code)}>
                {savingProviderKey ? <Loader2 className="w-3 h-3 animate-spin me-1" /> : null}
                Save & Test
              </Button>
            </div>
          )}

          {subscriptionProvider && (
            <SubscriptionLoginSection
              providerCode={subscriptionProvider}
              // The subscription's own catalogue rows: the picker lists what the
              // subscription can run, not what the API key can run.
              models={(oauthModelsByProvider[selectedProvider?.id ?? ''] || []).map(m => m.model_id)}
            />
          )}

          {selectedProvider && (SYNCABLE_PROVIDER_CODES as readonly string[]).includes(selectedProvider.provider_code) && (
            <div className="flex items-center justify-between pt-2">
              <span className="text-xs text-muted-foreground">Pull the provider's current model list</span>
              <SyncModelsButton providerCode={selectedProvider.provider_code}
                lastSyncedAt={lastCatalogSyncedAt(aiConfig?.settings ?? [], selectedProvider.provider_code)} />
            </div>
          )}
          {selectedProvider?.provider_code === 'higgsfield' && (
            <div className="flex items-center justify-between pt-2">
              <span className="text-xs text-muted-foreground">Pull the connected account's model list</span>
              <HiggsfieldSyncModelsButton />
            </div>
          )}

          {/* Models List */}
          <div className="space-y-3 pt-2">
            {selectedProvider && selectedProviderModels.map(model => (
              <div key={model.id}
                className={`flex items-center justify-between p-3 rounded-lg border ${model.is_active ? 'bg-background' : 'bg-muted/50 opacity-60'}`}>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h4 className="font-medium text-sm">{model.name}</h4>
                    <Badge variant="outline" className="text-[10px]">{model.model_id}</Badge>
                    <Badge variant="outline" className="text-[10px]">
                      {model.auth_method === 'oauth' ? t('adminai:credentialOauth', 'Subscription') : t('adminai:credentialApiKey', 'API key')}
                    </Badge>
                    {defaultModel?.provider_code === selectedProvider.provider_code
                      && defaultModel?.model_id === model.model_id
                      && (defaultModel.auth_method ?? 'api_key') === (model.auth_method ?? 'api_key') && (
                      <Badge className="text-[10px] bg-primary">Default</Badge>
                    )}
                  </div>
                  {model.description && <p className="text-xs text-muted-foreground mt-1">{model.description}</p>}
                  <div className="flex items-center gap-2 mt-1.5 flex-wrap">
                    {model.capabilities.map(cap => (
                      <Badge key={cap} variant="secondary" className="text-[10px]">{cap}</Badge>
                    ))}
                    {model.context_limit ? <span className="text-[10px] text-muted-foreground">{model.context_limit.toLocaleString()} tokens</span> : null}
                  </div>
                </div>
                <div className="flex items-center gap-3 shrink-0 ms-2">
                  <div className="text-end text-[10px] text-muted-foreground">
                    {model.cost_per_1m_input_tokens ? <div>In: ${model.cost_per_1m_input_tokens}/1M</div> : null}
                    {model.cost_per_1m_output_tokens ? <div>Out: ${model.cost_per_1m_output_tokens}/1M</div> : null}
                  </div>
                  <Switch checked={model.is_active} onCheckedChange={() => handleToggleModel(model.id, model.is_active)} />
                </div>
              </div>
            ))}
            {selectedProvider && selectedProviderModels.length === 0 && (
              <p className="text-sm text-muted-foreground text-center py-4">No models configured</p>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* External Scraping Services */}
      <Card>
        <CardHeader>
          <CardTitle>External Scraping Services</CardTitle>
          <CardDescription>Firecrawl for websites, Apify for social media scraping</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <ExternalServiceCard name="Firecrawl" description="Website scraping (markdown extraction)"
              hasKey={serviceKeyStatus?.firecrawl ?? false} isSaving={setServiceKey.isPending} isTesting={testService.isPending}
              testResult={serviceTestResults.firecrawl ?? null}
              onTest={async () => {
                try {
                  const r = await testService.mutateAsync({ provider_code: 'firecrawl' });
                  setServiceTestResults(p => ({ ...p, firecrawl: r }));
                  if (r.success) toast.success(`Firecrawl connected (${r.latency}ms)`);
                  else toast.error(r.error || 'Failed');
                } catch { toast.error('Test failed'); }
              }}
              onSaveKey={async (key) => {
                try {
                  const r = await setServiceKey.mutateAsync({ provider_code: 'firecrawl', api_key: key });
                  if (r.success) { toast.success('Firecrawl key saved'); setServiceTestResults(p => ({ ...p, firecrawl: r })); }
                  else toast.error(r.error || 'Invalid key');
                } catch { toast.error('Failed to save key'); }
              }} />
            <ExternalServiceCard name="Apify" description="Social media scraping (LinkedIn, Instagram)"
              hasKey={serviceKeyStatus?.apify ?? false} isSaving={setServiceKey.isPending} isTesting={testService.isPending}
              testResult={serviceTestResults.apify ?? null}
              onTest={async () => {
                try {
                  const r = await testService.mutateAsync({ provider_code: 'apify' });
                  setServiceTestResults(p => ({ ...p, apify: r }));
                  if (r.success) toast.success(`Apify connected (${r.latency}ms)`);
                  else toast.error(r.error || 'Failed');
                } catch { toast.error('Test failed'); }
              }}
              onSaveKey={async (key) => {
                try {
                  const r = await setServiceKey.mutateAsync({ provider_code: 'apify', api_key: key });
                  if (r.success) { toast.success('Apify key saved'); setServiceTestResults(p => ({ ...p, apify: r })); }
                  else toast.error(r.error || 'Invalid key');
                } catch { toast.error('Failed to save key'); }
              }} />
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function ExternalServiceCard({ name, description, hasKey, onSaveKey, onTest, isSaving, isTesting, testResult }: {
  name: string; description: string;
  hasKey: boolean; onSaveKey: (key: string) => void; onTest: () => void;
  isSaving: boolean; isTesting: boolean;
  testResult: { success: boolean; latency?: number; error?: string } | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);

  return (
    <div className="p-3 rounded-lg border bg-card space-y-2">
      <div className="flex items-center justify-between cursor-pointer" onClick={() => setExpanded(!expanded)}>
        <div>
          <div className="flex items-center gap-2">
            <h4 className="font-medium text-sm">{name}</h4>
            {hasKey ? <CheckCircle2 className="w-3.5 h-3.5 text-primary" /> : <XCircle className="w-3.5 h-3.5 text-destructive" />}
          </div>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" disabled={isTesting}
            onClick={(e) => { e.stopPropagation(); onTest(); }}>
            {isTesting ? <Loader2 className="w-3 h-3 animate-spin" /> : <Activity className="w-3 h-3" />}
            Test
          </Button>
        </div>
      </div>
      {testResult && (
        <div className={`text-[10px] px-2 py-1 rounded ${testResult.success ? 'bg-primary/10 text-primary' : 'bg-destructive/10 text-destructive'}`}>
          {testResult.success ? `Connected (${testResult.latency}ms)` : testResult.error || 'Connection failed'}
        </div>
      )}
      {expanded && (
        <div className="space-y-2 pt-1 border-t border-border">
          <div className="flex gap-2">
            <Input type={showKey ? 'text' : 'password'} autoComplete="new-password" placeholder="Enter API key..." value={apiKey}
              onChange={(e) => setApiKey(e.target.value)} className="h-7 text-xs flex-1" />
            <Button size="sm" variant="ghost" className="h-7 px-2 text-[10px]" onClick={() => setShowKey(!showKey)}>
              {showKey ? 'Hide' : 'Show'}
            </Button>
          </div>
          <Button size="sm" className="w-full h-7 text-xs" disabled={!apiKey.trim() || isSaving}
            onClick={() => { onSaveKey(apiKey.trim()); setApiKey(''); }}>
            {isSaving ? <Loader2 className="w-3 h-3 animate-spin me-1" /> : null}
            Save & Test
          </Button>
        </div>
      )}
    </div>
  );
}
